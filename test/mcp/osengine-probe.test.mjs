// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { probeOsEngine } from "../../dist/integrations/osengine/probe.js";

const key = "synthetic-osengine-key";
const env = { OSENGINE_MCP_API_KEY: key, OSENGINE_MCP_PORT: "6501" };
const schema = { type: "object", properties: {} };
const listed = (name) => ({ name, inputSchema: schema });
test("OsEngine probe negotiates V2 with SDK, discovers pages, consumes SSE and closes the session", async () => {
  const methods = [];
  const calls = [];
  const fetch = async (url, init) => {
    assert.equal(String(url), "http://localhost:6501/api/v2/mcp");
    assert.equal(init.redirect, "error");
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Api-Key"), key);
    const message = init.body ? JSON.parse(init.body) : {};
    methods.push(message.method ?? init.method);
    if (message.method !== "initialize") {
      assert.equal(headers.get("Mcp-Session-Id"), "example-session");
      assert.equal(headers.get("MCP-Protocol-Version"), "2024-11-05");
    }
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    if (init.method === "GET") {
      const event = {
        jsonrpc: "2.0",
        method: "notifications/message",
        params: { level: "info", data: "fixture" },
      };
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(`event: message\ndata: ${JSON.stringify(event)}\n\n`));
          init.signal?.addEventListener("abort", () => controller.close(), { once: true });
        },
      });
      return new Response(body, { headers: { "content-type": "text/event-stream" } });
    }
    if (message.method === "notifications/initialized") return new Response(null, { status: 202 });
    let result;
    if (message.method === "initialize") {
      assert.deepEqual(message.params.capabilities.logging, {});
      result = {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {}, logging: {} },
        serverInfo: { name: "OsEngine fixture", version: "2" },
      };
    } else if (message.method === "tools/list") {
      result = message.params?.cursor
        ? { tools: [listed("wiki_robots_list"), listed("terminal_launch")] }
        : { tools: [listed("ping"), listed("terminal_get_status")], nextCursor: "next" };
    } else {
      assert.equal(message.method, "tools/call");
      calls.push(message.params.name);
      const payloads = { ping: "pong", terminal_get_status: { mode: "IsTester" }, wiki_robots_list: [] };
      result = { content: [{ type: "text", text: JSON.stringify(payloads[message.params.name]) }] };
    }
    return Response.json(
      { jsonrpc: "2.0", id: message.id, result },
      {
        headers: message.method === "initialize" ? { "Mcp-Session-Id": "example-session" } : {},
      },
    );
  };
  const report = await probeOsEngine(env, fetch);
  assert.deepEqual(calls, ["ping", "terminal_get_status", "wiki_robots_list"]);
  assert.equal(report.discovered, 4);
  assert.ok(report.checks.every((check) => check.status === "ok"));
  assert.equal(report.terminalMode, "IsTester");
  assert.equal(report.sseOpened, true);
  assert.equal(report.eventCount, 1);
  assert.equal(methods.at(-1), "DELETE");
});

test("OsEngine probe stops at failed auth without exposing upstream text or keys", async () => {
  await assert.rejects(
    probeOsEngine(env, async () => new Response(key, { status: 401 })),
    (error) => {
      assert.match(error.message, /initialize/);
      assert.ok(!error.message.includes(key));
      return true;
    },
  );
  await assert.rejects(probeOsEngine({ ...env, OSENGINE_MCP_PORT: "6500@host" }), /номер/);
});
