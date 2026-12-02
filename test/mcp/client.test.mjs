// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { connectMcp } from "../../dist/mcp/client.js";
import { MOCK, mockServer, SILENT_ARGS, stranded } from "./helpers/servers.mjs";

/** The tools of test/mcp/helpers/mock-server.mjs. */
const TOOLS = ["add", "candles", "echo", "fail", "get_time", "place_order", "slow"];
/** A Streamable HTTP server's configuration, with everything `ResolvedMcpServer` names. */
const http = (url, headers = {}) => ({
  name: "http",
  transport: "http",
  url,
  headers,
  env: {},
  args: [],
  command: undefined,
  cwd: undefined,
  enabled: true,
  timeoutMs: 15_000,
  toolTimeoutMs: 15_000,
  allow: [],
  deny: [],
});

async function waitFor(file) {
  for (let i = 0; i < 100; i++) {
    try {
      return readFileSync(file, "utf8");
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  throw new Error(`${file} was not written`);
}

test("stdio: connect, list every tool with its schema and annotations, close without leaving the process", {
  timeout: 30_000,
}, async () => {
  const config = mockServer("client");
  const client = await connectMcp(config);
  try {
    assert.equal(client.server, "client");
    const tools = await client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name).sort(), TOOLS);
    const echo = tools.find((tool) => tool.name === "echo");
    assert.equal(echo.description, "Answers with its text.");
    assert.equal(echo.inputSchema.type, "object");
    assert.equal(echo.inputSchema.properties.text.type, "string");
    assert.deepEqual(echo.inputSchema.required, ["text"]);
    assert.deepEqual(echo.annotations, { readOnlyHint: true });
    assert.deepEqual(tools.find((tool) => tool.name === "place_order").annotations, {
      destructiveHint: true,
    });
  } finally {
    await client.close();
  }
  assert.deepEqual(await stranded(config), []);
});

test("stdio: echo, add and candles answer; fail and place_order reject with the tool's text", {
  timeout: 30_000,
}, async () => {
  const client = await connectMcp(mockServer("calls"));
  try {
    assert.deepEqual(await client.call("echo", { text: "привет" }), {
      content: [{ type: "text", text: "привет" }],
    });
    assert.equal((await client.call("add", { a: 2, b: 3 })).content[0].text, "5");
    const candles = await client.call("candles", { ticker: "SBER", days: 2 });
    assert.deepEqual(candles.structuredContent, {
      candles: [
        { date: "2026-01-01", close: 100 },
        { date: "2026-01-02", close: 101 },
      ],
    });
    await assert.rejects(
      client.call("fail", { message: "the exchange is closed" }),
      /tool "fail" failed: the exchange is closed/,
    );
    await assert.rejects(
      client.call("place_order", { ticker: "SBER", qty: 1 }),
      /trading is disabled in the mock/,
    );
    assert.match(new Date((await client.call("get_time", {})).content[0].text).toISOString(), /^\d{4}-/);
  } finally {
    await client.close();
  }
});

test("invalid arguments reject with the server's reason, and the connection stays", {
  timeout: 30_000,
}, async () => {
  const client = await connectMcp(mockServer("args"));
  try {
    await assert.rejects(
      client.call("add", { a: "two", b: 3 }),
      /tool "add" failed: .*expected number, received string/,
    );
    await assert.rejects(
      client.call("no-such-tool", {}),
      /tool "no-such-tool" failed: .*no-such-tool not found/,
    );
    assert.equal((await client.call("add", { a: 2, b: 3 })).content[0].text, "5");
  } finally {
    await client.close();
  }
});

test("a tool slower than toolTimeoutMs rejects with the limit named, quickly, and the connection stays", {
  timeout: 30_000,
}, async () => {
  const client = await connectMcp(mockServer("timeout", { toolTimeoutMs: 300 }));
  try {
    const started = Date.now();
    await assert.rejects(
      client.call("slow", { ms: 10_000 }),
      /MCP server "timeout" tool "slow" timed out after 300 ms/,
    );
    const taken = Date.now() - started;
    assert.ok(taken < 2000, `rejected after ${taken} ms`);
    assert.equal((await client.call("echo", { text: "still here" })).content[0].text, "still here");
  } finally {
    await client.close();
  }
});

test("a cancelled call rejects, and the connection stays", { timeout: 30_000 }, async () => {
  const client = await connectMcp(mockServer("cancel"));
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 100);
    await assert.rejects(client.call("slow", { ms: 10_000 }, controller.signal), /aborted/i);
    assert.equal((await client.call("echo", { text: "after" })).content[0].text, "after");
  } finally {
    await client.close();
  }
});

test("a server that exits before initialize rejects with its stderr quoted, and leaves no process", {
  timeout: 30_000,
}, async () => {
  const config = mockServer("crash", {
    env: { MOCK_CLOSE_STDERR: "1", MOCK_STDERR_TEXT: "mock: token rejected" },
  });
  const stderr = [];
  await assert.rejects(connectMcp(config, { stderr: (chunk) => stderr.push(chunk.toString()) }), (error) => {
    assert.match(error.message, /MCP server "crash" failed to connect: .*Connection closed/);
    assert.match(error.message, /stderr: mock: token rejected/);
    return true;
  });
  assert.deepEqual(stderr, ["mock: token rejected\n"]);
  assert.deepEqual(await stranded(config), []);
});

test("a server that never initializes is given up on at timeoutMs, and leaves no process", {
  timeout: 30_000,
}, async () => {
  const config = mockServer("silent", { args: SILENT_ARGS, timeoutMs: 1000 });
  const started = Date.now();
  await assert.rejects(connectMcp(config), /MCP server "silent" timed out after 1000 ms while connecting/);
  assert.ok(Date.now() - started < 10_000);
  assert.deepEqual(await stranded(config), []);
});

test("a command that does not exist rejects with the server named", { timeout: 30_000 }, async () => {
  const config = mockServer("nowhere", { command: "ta-no-such-command-8b1f", args: [] });
  // Windows starts it through cmd.exe, which says so on stderr and exits; elsewhere spawn itself fails.
  await assert.rejects(
    connectMcp(config),
    /MCP server "nowhere" failed to connect: .*(Connection closed|ENOENT)/,
  );
});

test("Streamable HTTP: connect with headers, list tools, call, close", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ta-mcp-http-"));
  const portFile = join(dir, "port");
  const marker = `http-${randomUUID()}`;
  // The mock writes its port to the file and runs until its stdin closes.
  const child = spawn(process.execPath, [MOCK, "--marker", marker], {
    env: { ...process.env, MOCK_HTTP_PORT_FILE: portFile },
    stdio: ["pipe", "inherit", "inherit"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  try {
    const port = await waitFor(portFile);
    const authorizations = [];
    const client = await connectMcp(
      http(`http://127.0.0.1:${port}/mcp`, { Authorization: "Bearer test-token" }),
      {
        fetch: async (url, init) => {
          authorizations.push(new Headers(init?.headers).get("authorization"));
          return fetch(url, init);
        },
      },
    );
    try {
      assert.deepEqual((await client.listTools()).map((tool) => tool.name).sort(), TOOLS);
      assert.equal((await client.call("echo", { text: "over http" })).content[0].text, "over http");
    } finally {
      await client.close();
    }
    assert.ok(authorizations.length > 0, "the stub fetch saw the requests");
    assert.deepEqual([...new Set(authorizations)], ["Bearer test-token"], "every request carried the header");
  } finally {
    child.stdin.end();
    await closed;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Streamable HTTP: a server that is not there rejects with the server named", {
  timeout: 30_000,
}, async () => {
  await assert.rejects(
    connectMcp(http("http://127.0.0.1:9/mcp", { Authorization: "Bearer test-token" })),
    /MCP server "http" failed to connect: /,
  );
});
