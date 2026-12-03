// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fixture, ROOT, run, stubEnv } from "../windows/helpers/stub.mjs";

for (const blocked of [false, true]) {
  test(`headless native quote routes MOEX through a configured MCP alias; allow-list blocked=${blocked}`, async () => {
    const f = fixture("ta-moex-e2e-");
    const requests = [];
    const model = createServer(async (req, res) => {
      let body = "";
      for await (const chunk of req) body += chunk;
      const request = JSON.parse(body);
      requests.push(request);
      const toolReply = request.messages.find((message) => message.role === "tool");
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = toolReply
        ? { role: "assistant", content: "MOEX integration checked." }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "quote-call",
                type: "function",
                function: { name: "quote", arguments: JSON.stringify({ symbols: ["MOEX:SBER"] }) },
              },
            ],
          };
      const chunk = {
        id: "s",
        object: "chat.completion.chunk",
        created: 0,
        model: "stub",
        choices: [{ index: 0, delta, finish_reason: toolReply ? "stop" : "tool_calls" }],
      };
      res.end(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`);
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
    const log = join(f.cwd, "mcp-calls.txt");
    try {
      writeFileSync(
        join(f.home, "config.json"),
        JSON.stringify({
          providers: { "openai-compatible": { contextWindow: 262144 } },
          moex: { server: "broker-reader" },
          mcpServers: {
            "broker-reader": {
              command: process.execPath,
              args: [join(ROOT, "test", "mcp", "helpers", "moex-server.mjs")],
              env: { MOEX_CALL_LOG: log },
              ...(blocked ? { allow: [] } : {}),
            },
          },
        }),
      );
      const result = await run(["-p", "Check MOEX:SBER"], {
        env: stubEnv(f, model.address().port),
        cwd: f.cwd,
      });
      assert.equal(result.timedOut, false, result.stderr);
      assert.equal(result.code, 0, result.stderr);
      assert.match(result.stdout, /MOEX integration checked/);
      const replies = requests.flatMap((request) =>
        request.messages.filter((message) => message.role === "tool"),
      );
      assert.ok(replies.length > 0, "the native quote tool must actually execute");
      const text = JSON.stringify(replies);
      if (blocked) {
        assert.match(text, /allow list/);
        assert.equal(existsSync(log), false, "the adapter cannot bypass the MCP policy");
      } else {
        assert.match(text, /305\.5/);
        assert.match(text, /tinvest/);
        assert.match(text, /MOEX:SBER/);
        assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").sort(), [
          "find_instrument",
          "get_instrument",
          "get_last_prices",
        ]);
      }
    } finally {
      await new Promise((resolve) => model.close(resolve));
      f.cleanup();
    }
  });
}
