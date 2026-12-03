// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { fixture, ROOT, run, stubEnv } from "../windows/helpers/stub.mjs";

for (const tool of ["quote", "price_history"]) {
  test(`headless ${tool} uses configured Market alias and records T-Invest fallback when selected`, async () => {
    const f = fixture("ta-market-runtime-");
    const requests = [];
    const model = createServer(async (req, res) => {
      let text = "";
      for await (const chunk of req) text += chunk;
      const request = JSON.parse(text);
      requests.push(request);
      const answered = request.messages.some((message) => message.role === "tool");
      const args =
        tool === "quote"
          ? { symbols: ["MOEX:SBER"] }
          : { symbol: "MOEX:SBER", period: "1mo", end: "2026-12-02" };
      const delta = answered
        ? { role: "assistant", content: "Market route verified." }
        : {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "data-call",
                type: "function",
                function: { name: tool, arguments: JSON.stringify(args) },
              },
            ],
          };
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(
        `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta, finish_reason: answered ? "stop" : "tool_calls" }] })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
    try {
      writeFileSync(
        join(f.home, "config.json"),
        JSON.stringify({
          providers: { "openai-compatible": { contextWindow: 262144 } },
          moex: {
            providers: { tinvest: "broker", market: "public" },
            priorities: { quotes: ["tinvest", "market"], priceHistory: ["market", "tinvest"] },
          },
          mcpServers: {
            broker: {
              command: process.execPath,
              args: [join(ROOT, "test/mcp/helpers/mock-server.mjs")],
              env: { MOCK_CRASH: "1" },
            },
            public: {
              command: process.execPath,
              args: [join(ROOT, "test/mcp/helpers/market-server.mjs")],
              allow: ["find_instrument", "get_quote", "get_candles"],
            },
          },
        }),
      );
      const answer = await run(["-p", `Read ${tool} MOEX:SBER`], {
        env: stubEnv(f, model.address().port),
        cwd: f.cwd,
      });
      assert.equal(answer.timedOut, false, answer.stderr);
      assert.equal(answer.code, 0, answer.stderr);
      const replies = JSON.stringify(
        requests.flatMap((request) => request.messages.filter((message) => message.role === "tool")),
      );
      assert.match(replies, /305\.5/);
      assert.match(replies, /market-mcp/);
      assert.match(replies, /MOEX:SBER/);
      assert.match(replies, /source=moex/);
      if (tool === "quote") {
        assert.match(replies, /MOEX fallback/);
        assert.match(replies, /15 minutes/);
      } else {
        assert.match(replies, /2026-12-02/);
        assert.doesNotMatch(replies, /MOEX fallback/);
      }
    } finally {
      await new Promise((resolve) => model.close(resolve));
      f.cleanup();
    }
  });
}
