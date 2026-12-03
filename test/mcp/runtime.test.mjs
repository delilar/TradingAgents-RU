// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { createEngine } from "../../dist/engine/factory.js";
import { fixture, run, stubEnv } from "../windows/helpers/stub.mjs";
import { MOCK } from "./helpers/servers.mjs";

const model = { provider: "openai-compatible", model: "stub", baseURL: "http://127.0.0.1:1/v1" };

test("native tools and custom agent explicit access survive MCP registration", async () => {
  const custom = {
    name: "external",
    description: "external data",
    prompt: "Analyze data",
    tools: ["srv_echo"],
    skills: [],
    source: "user.md",
  };
  const { mcpTools } = await import("../../dist/mcp/registry.js");
  const tools = mcpTools(
    "srv",
    [{ name: "echo", inputSchema: { type: "object" } }],
    { call: async () => ({}) },
    { mode: "research" },
  ).tools;
  const requests = [];
  const fetch = async (_url, init) => {
    requests.push(JSON.parse(init.body));
    const chunks = [
      { choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ];
    return new Response(
      `${chunks
        .map(
          (c) =>
            `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "stub", ...c })}\n\n`,
        )
        .join("")}data: [DONE]\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    );
  };
  const engine = createEngine({
    model,
    fetch,
    contextWindow: 262144,
    version: "test",
    mcpTools: [...tools, ...tools],
    catalog: { agents: [custom], skills: [], notices: [] },
  });
  assert.deepEqual(engine.offered().agents, ["external"]);
  const turn = engine.ask("hello");
  for await (const _event of turn.events) {
    /* drain */
  }
  const outcome = await turn.outcome;
  assert.equal(outcome.status, "completed", JSON.stringify(outcome.error));
  const names = requests[0].tools.map((t) => t.function.name);
  assert.ok(names.includes("srv_echo"));
  assert.ok(names.includes("quote"));
  assert.equal(names.filter((n) => n === "srv_echo").length, 1);
});

test("headless starts MCP, exposes its tools to the model, and closes on normal exit", async () => {
  const f = fixture("ta-mcp-runtime-");
  const requests = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    const delta = {
      id: "s",
      object: "chat.completion.chunk",
      created: 0,
      model: "stub",
      choices: [
        { index: 0, delta: { role: "assistant", content: "The smoke answer." }, finish_reason: "stop" },
      ],
    };
    res.end(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  try {
    writeFileSync(
      join(f.home, "config.json"),
      JSON.stringify({
        providers: { "openai-compatible": { contextWindow: 262144 } },
        mcpServers: { mock: { command: process.execPath, args: [MOCK], timeoutMs: 15000 } },
      }),
    );
    const result = await run(["-p", "hello"], { env: stubEnv(f, port), cwd: f.cwd });
    assert.equal(result.timedOut, false, result.stderr);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /smoke answer/i);
    assert.ok(requests[0].tools.some((tool) => tool.function.name === "mock_echo"));
    assert.ok(!requests[0].tools.some((tool) => tool.function.name === "mock_place_order"));
    // Failure before the first question must close the same MCP children too.
    const failed = await run(["-p", "hello", "--resume", "missing-session"], {
      env: stubEnv(f, port),
      cwd: f.cwd,
    });
    assert.equal(failed.timedOut, false);
    assert.equal(failed.code, 1);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    f.cleanup();
  }
});
