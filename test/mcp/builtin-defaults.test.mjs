import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import test from "node:test";
import { resolveMoexConfiguration } from "../../dist/markets/moex/configuration.js";
import { BUILTIN_MOEX_SERVER, isCompiledBun, withBuiltinMcp } from "../../dist/mcp/builtin/defaults.js";
import { fixture, run, stubEnv } from "../windows/helpers/stub.mjs";

const runtime = {
  execPath: "C:/Program Files/Node/node.exe",
  entry: "C:/Тест папка/dist/cli/main.js",
  compiled: false,
};

test("compiled Bun detection handles percent-encoded Windows paths and Linux virtual paths", () => {
  assert.equal(isCompiledBun("file:///B:/%7EBUN/root/app.exe", "1.4.5"), true);
  assert.equal(isCompiledBun("file:///B:/~BUN/root/app.exe", "1.4.5"), true);
  assert.equal(isCompiledBun("file:///$bunfs/root/app", "1.4.5"), true);
  assert.equal(isCompiledBun("file:///C:/app/dist/cli/main.js", "1.4.5"), false);
  assert.equal(isCompiledBun("file:///B:/%7EBUN/root/app.exe"), false);
});
const freeze = (value) => {
  if (value && typeof value === "object") {
    for (const nested of Object.values(value)) freeze(nested);
    Object.freeze(value);
  }
  return value;
};

test("empty settings select one public subprocess without changing the input", () => {
  const input = freeze({ mcpMode: "research" });
  const result = withBuiltinMcp(input, runtime);
  assert.deepEqual(input, { mcpMode: "research" });
  assert.equal(BUILTIN_MOEX_SERVER, "moex-public");
  assert.equal(result.moex.providers.market, BUILTIN_MOEX_SERVER);
  assert.equal(result.mcpServers[BUILTIN_MOEX_SERVER].command, runtime.execPath);
  assert.deepEqual(result.mcpServers[BUILTIN_MOEX_SERVER].args, [runtime.entry, "--internal-moex-mcp"]);
  assert.equal(Object.keys(result.mcpServers).length, 1);
  assert.equal(result.mcpServers[BUILTIN_MOEX_SERVER].env, undefined);
  assert.equal(result.mcpServers[BUILTIN_MOEX_SERVER].headers, undefined);
  assert.deepEqual(withBuiltinMcp(result, runtime), result, "bootstrap must be idempotent");
});

test("compiled runtime starts the same exe directly, without a Node entry script", () => {
  const result = withBuiltinMcp({}, { execPath: "C:/Тест папка/tradingagents.exe", compiled: true });
  assert.equal(result.mcpServers[BUILTIN_MOEX_SERVER].command, "C:/Тест папка/tradingagents.exe");
  assert.deepEqual(result.mcpServers[BUILTIN_MOEX_SERVER].args, ["--internal-moex-mcp"]);
});

test("opt-out and explicitly selected external/disabled market providers are preserved", () => {
  for (const moex of [
    { builtin: false },
    { providers: { market: null } },
    { providers: { market: "external-iss" } },
  ]) {
    const input = freeze({
      moex,
      mcpServers: { "external-iss": { command: "custom-server", enabled: false } },
    });
    assert.deepEqual(withBuiltinMcp(input, runtime), input);
  }
  const conventional = freeze({
    mcpServers: { "market-mcp": { command: "uv", args: ["run", "external.py"] } },
  });
  assert.deepEqual(withBuiltinMcp(conventional, runtime), conventional);
});

test("defaults preserve unrelated MCPs and explicit built-in selection fills only its missing entry", () => {
  const input = freeze({
    moex: { providers: { tinvest: null }, context: { finance: "macro" } },
    mcpServers: { macro: { command: "custom-macro", enabled: false } },
  });
  const result = withBuiltinMcp(input, runtime);
  assert.deepEqual(result.mcpServers.macro, input.mcpServers.macro);
  assert.equal(result.moex.providers.tinvest, null);
  assert.equal(result.moex.context.finance, "macro");
  assert.equal(result.moex.providers.market, BUILTIN_MOEX_SERVER);
  const explicit = withBuiltinMcp(freeze({ moex: { providers: { market: BUILTIN_MOEX_SERVER } } }), runtime);
  assert.ok(explicit.mcpServers[BUILTIN_MOEX_SERVER]);
  const collision = freeze({
    moex: { providers: { market: BUILTIN_MOEX_SERVER } },
    mcpServers: {
      [BUILTIN_MOEX_SERVER]: { command: "user-command", enabled: false, env: { MARKER: "keep-me" } },
    },
  });
  assert.deepEqual(withBuiltinMcp(collision, runtime), collision);
});

test("malformed configuration remains available to normal validation and diagnostics", () => {
  for (const input of [
    { moex: "invalid" },
    { moex: [] },
    { moex: { providers: "invalid" } },
    { mcpServers: [] },
    { mcpServers: null },
    { mcpServers: "invalid" },
  ]) {
    freeze(input);
    assert.deepEqual(withBuiltinMcp(input, runtime), input);
  }
});

test("legacy custom T-Invest aliases and intentional empty routes retain their meaning", () => {
  const raw = freeze({
    moex: { server: "custom-tinvest" },
    mcpServers: { "custom-tinvest": { command: "custom-broker", enabled: false } },
  });
  const result = withBuiltinMcp(raw, runtime);
  assert.equal(result.moex.server, "custom-tinvest");
  assert.deepEqual(result.mcpServers["custom-tinvest"], raw.mcpServers["custom-tinvest"]);
  const normalized = resolveMoexConfiguration(result.moex);
  assert.deepEqual(normalized.problems, []);
  assert.equal(normalized.config.providers.tinvest, "custom-tinvest");
  assert.equal(normalized.config.providers.market, BUILTIN_MOEX_SERVER);
  const empty = freeze({ moex: { priorities: { quotes: [], priceHistory: [] } } });
  assert.deepEqual(withBuiltinMcp(empty, runtime), empty);
});

test("an empty first home exposes built-in public MCP at 32k without a config file or Tauric key", async () => {
  const fx = fixture("ta-first-run-mcp-");
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ object: "list", data: [{ id: "stub", max_model_len: 32768 }] }));
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(
      `data: ${JSON.stringify({ id: "builtin-first-run", object: "chat.completion.chunk", created: 0, model: "stub", choices: [{ index: 0, delta: { role: "assistant", content: "Public MCP is ready." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    assert.equal(existsSync(join(fx.home, "config.json")), false);
    const env = stubEnv(fx, server.address().port, {
      HOME: fx.userProfile,
      TAURIC_API_KEY: "",
      TRADINGAGENTS_MODEL_API_KEY: "",
    });
    const result = await run(["-p", "Say that public MCP is ready without calling a data tool."], {
      env,
      cwd: fx.cwd,
    });
    assert.equal(result.timedOut, false, result.stderr);
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Public MCP is ready/);
    assert.ok(requests.length > 0, "the 32k window must permit an actual model request");
    const names = requests[0].tools.map((t) => t.function.name);
    assert.ok(names.includes("moex_public_get_quote"), JSON.stringify(names));
    assert.ok(names.includes("moex_public_get_candles"), JSON.stringify(names));
    assert.ok(names.includes("moex_public_find_instrument"), JSON.stringify(names));
    assert.ok(!names.some((name) => /place_order|cancel_order/.test(name)));
    assert.equal(existsSync(join(fx.home, "config.json")), false, "automatic defaults must remain in memory");
    assert.equal(existsSync(join(fx.home, "credentials.json")), false);
    assert.equal(existsSync(join(fx.home, "chatgpt-auth.json")), false);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fx.cleanup();
  }
});
