// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// biome-ignore-all lint/suspicious/noTemplateCurlyInString: `${NAME}` in plain strings is the syntax under test
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { resolveMcpServers } from "../../dist/mcp/configuration.js";
import { createMcpManager } from "../../dist/mcp/lifecycle.js";
import { MOCK_CMD, mockServer, SILENT_ARGS, stranded } from "./helpers/servers.mjs";

/** How many tools test/mcp/helpers/mock-server.mjs offers. */
const TOOLS = 7;
/** What manager.states() returns for a server that is up and not saying anything. */
const ready = (name) => ({ name, status: "ready", transport: "stdio", tools: TOOLS });
const echo = (text) => ({ content: [{ type: "text", text }] });

test("start connects every server in parallel: states, listTools and call, same tool names on both", {
  timeout: 60_000,
}, async () => {
  const alpha = mockServer("alpha", { env: { MOCK_ECHO_PREFIX: "alpha: " } });
  const beta = mockServer("beta", { env: { MOCK_ECHO_PREFIX: "beta: " } });
  const manager = createMcpManager({ servers: [alpha, beta] });
  try {
    await manager.start();
    assert.deepEqual(manager.states(), [ready("alpha"), ready("beta")]);
    assert.equal((await manager.listTools("alpha")).length, TOOLS);
    // Both offer `echo`: the call reaches the server it names.
    assert.deepEqual(await manager.call("alpha", "echo", { text: "hi" }), echo("alpha: hi"));
    assert.deepEqual(await manager.call("beta", "echo", { text: "hi" }), echo("beta: hi"));
    await assert.rejects(manager.call("nowhere", "echo", {}), /MCP server "nowhere" is not configured/);
  } finally {
    await manager.close();
  }
  assert.deepEqual(
    manager.states().map((state) => state.status),
    ["closed", "closed"],
  );
  assert.deepEqual([...(await stranded(alpha)), ...(await stranded(beta))], []);
});

test("a server that fails does not take the others down; its error and its log line have the secret masked", {
  timeout: 60_000,
}, async () => {
  const secret = "t-very-secret-token-4f1a";
  // The crash message is the token itself, as a server that dumps its configuration would print it.
  const markered = mockServer("broken");
  const { servers, problems } = resolveMcpServers(
    {
      broken: {
        command: process.execPath,
        args: markered.args,
        env: { MOCK_CLOSE_STDERR: "1", MOCK_STDERR_TEXT: "${SECRET_TOKEN}" },
      },
    },
    { SECRET_TOKEN: secret },
    tmpdir(),
  );
  assert.deepEqual(problems, []);
  const broken = servers[0];
  const fine = mockServer("fine");
  const lines = [];
  const manager = createMcpManager({ servers: [broken, fine], log: (line) => lines.push(line) });
  try {
    await manager.start();
    const [failed, ok] = manager.states();
    assert.equal(failed.status, "error");
    assert.match(failed.error, /MCP server "broken" failed to connect: .*Connection closed; stderr: \*\*\*/);
    assert.ok(!failed.error.includes(secret), "the secret is not in the error");
    assert.deepEqual(lines, ["[broken] ***"]);
    assert.deepEqual(ok, ready("fine"));
    assert.deepEqual(await manager.call("fine", "echo", { text: "ok" }), echo("ok"));
    await assert.rejects(
      manager.call("broken", "echo", {}),
      /MCP server "broken" is not connected \(error\)/,
    );
  } finally {
    await manager.close();
  }
  assert.deepEqual(await stranded(broken), []);
});

test("reconnect brings a server back after it failed, and restarts one that is up", {
  timeout: 60_000,
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ta-mcp-"));
  const flaky = mockServer("flaky", { env: { MOCK_CRASH_ONCE: join(dir, "crashed") } });
  const manager = createMcpManager({ servers: [flaky] });
  try {
    await manager.start();
    assert.equal(manager.states()[0].status, "error");
    assert.deepEqual(await manager.reconnect("flaky"), ready("flaky"));
    assert.deepEqual(await manager.call("flaky", "echo", { text: "back" }), echo("back"));
    assert.deepEqual(await manager.reconnect("flaky"), ready("flaky"));
    assert.deepEqual(await manager.call("flaky", "echo", { text: "again" }), echo("again"));
  } finally {
    await manager.close();
    rmSync(dir, { recursive: true, force: true });
  }
  assert.deepEqual(await stranded(flaky), []);
});

test("a disabled server is not started; enabling starts it, disabling closes it, reconnect leaves it alone", {
  timeout: 60_000,
}, async () => {
  const off = mockServer("off", { enabled: false });
  const manager = createMcpManager({ servers: [off] });
  try {
    await manager.start();
    assert.deepEqual(manager.states(), [{ name: "off", status: "disabled", transport: "stdio", tools: 0 }]);
    await assert.rejects(manager.call("off", "echo", {}), /MCP server "off" is not connected \(disabled\)/);
    assert.deepEqual(await stranded(off), []);
    await manager.setEnabled("off", true);
    assert.deepEqual(manager.states(), [ready("off")]);
    assert.deepEqual(await manager.call("off", "echo", { text: "on" }), echo("on"));
    await manager.setEnabled("off", false);
    assert.deepEqual(manager.states(), [{ name: "off", status: "disabled", transport: "stdio", tools: 0 }]);
    assert.deepEqual(await stranded(off), []);
    assert.equal((await manager.reconnect("off")).status, "disabled");
  } finally {
    await manager.close();
  }
});

test("a server missing a variable is an error with missingEnv, and nothing is started for it", {
  timeout: 30_000,
}, async () => {
  const never = mockServer("needs-token");
  const { servers, problems } = resolveMcpServers(
    {
      "needs-token": {
        command: process.execPath,
        args: never.args,
        env: { TOKEN: "${TA_MOCK_MISSING_TOKEN}" },
      },
    },
    process.env,
    tmpdir(),
  );
  assert.deepEqual(servers, []);
  const manager = createMcpManager({ servers, problems });
  await manager.start();
  assert.deepEqual(manager.states(), [
    {
      name: "needs-token",
      status: "error",
      transport: "stdio",
      tools: 0,
      error: 'MCP server "needs-token": needs TA_MOCK_MISSING_TOKEN set in the environment',
      missingEnv: ["TA_MOCK_MISSING_TOKEN"],
    },
  ]);
  assert.deepEqual(await stranded(never), []);
  await manager.close();
  // A server with a configuration problem cannot be enabled: the configuration has to be fixed.
  await assert.rejects(manager.setEnabled("needs-token", true), /cannot be enabled/);
});

test("a server behind a .cmd file starts, as npx servers do on Windows", {
  skip: process.platform !== "win32" && "Windows only",
  timeout: 60_000,
}, async () => {
  const wrapped = mockServer("wrapped", { command: MOCK_CMD, args: [] });
  const manager = createMcpManager({ servers: [wrapped] });
  try {
    await manager.start();
    assert.deepEqual(manager.states(), [ready("wrapped")]);
    assert.deepEqual(await manager.call("wrapped", "echo", { text: "via cmd" }), echo("via cmd"));
  } finally {
    await manager.close();
  }
  assert.deepEqual(await stranded(wrapped), []);
});

test("close while a server is still connecting ends the attempt at once, and leaves no process", {
  timeout: 60_000,
}, async () => {
  const silent = mockServer("silent", { args: SILENT_ARGS, timeoutMs: 60_000 });
  const manager = createMcpManager({ servers: [silent] });
  const started = manager.start();
  await new Promise((resolve) => setTimeout(resolve, 1000));
  assert.equal(manager.states()[0].status, "connecting");
  const closedAt = Date.now();
  await manager.close();
  await started;
  assert.ok(Date.now() - closedAt < 10_000, "close did not wait for timeoutMs");
  assert.deepEqual(manager.states(), [{ name: "silent", status: "closed", transport: "stdio", tools: 0 }]);
  assert.deepEqual(await stranded(silent), []);
});

test("runtime call/list failures mask env and bare Bearer tokens without retaining unsafe causes", async () => {
  const envSecret = "t-env-secret-473810";
  const bearerSecret = "t-header-secret-839101";
  let listings = 0;
  const manager = createMcpManager({
    servers: [
      mockServer("private", {
        env: { TOKEN: envSecret },
        headers: { Authorization: `Bearer ${bearerSecret}` },
      }),
    ],
    connect: async () => ({
      listTools: async () => {
        if (listings++ === 0) return [];
        throw new Error(`list failed: ${envSecret}; header token ${bearerSecret}`);
      },
      call: async () => {
        throw new Error(`call failed: ${envSecret}; Bearer ${bearerSecret}`, { cause: new Error(envSecret) });
      },
      close: async () => {},
    }),
  });
  try {
    await manager.start();
    for (const result of [manager.call("private", "get_quote", {}), manager.listTools("private")]) {
      await assert.rejects(result, (error) => {
        assert.match(error.message, /failed/);
        assert.match(error.message, /\*\*\*/);
        assert.ok(!String(error.stack).includes(envSecret));
        assert.ok(!String(error.stack).includes(bearerSecret));
        assert.equal(error.cause, undefined);
        return true;
      });
    }
  } finally {
    await manager.close();
  }
});

test("runtime cancellation preserves AbortError identity when the caller's signal is aborted", async () => {
  const stop = new AbortController();
  const reason = new DOMException("cancelled", "AbortError");
  const manager = createMcpManager({
    servers: [mockServer("cancel")],
    connect: async () => ({
      listTools: async () => [],
      call: async () => {
        throw reason;
      },
      close: async () => {},
    }),
  });
  try {
    await manager.start();
    stop.abort(reason);
    await assert.rejects(manager.call("cancel", "get_quote", {}, stop.signal), (error) => error === reason);
  } finally {
    await manager.close();
  }
});
