// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  TINVEST_PORTFOLIO_TOOLS,
  TINVEST_READ_TOOLS,
  withBuiltinTinvest,
} from "../../dist/mcp/builtin/tinvest-defaults.js";

const token = "fixture-t-invest-read-only-token";
const runtime = { execPath: "C:/app/node.exe", entry: "C:/app/dist/cli/main.js", compiled: false };

test("native T-Invest is added only with a nonempty one-line credential, without changing input", () => {
  const raw = { custom: "keep", mcpServers: { other: { command: "other" } } };
  for (const missing of [undefined, "", " ", "bad\nvalue"])
    assert.equal(withBuiltinTinvest(raw, missing, runtime), raw);
  const result = withBuiltinTinvest(raw, token, runtime);
  assert.equal(raw.mcpServers["t-invest"], undefined);
  assert.equal(result.custom, "keep");
  assert.deepEqual(result.moex.providers, { tinvest: "t-invest" });
  const server = result.mcpServers["t-invest"];
  assert.equal(server.command, runtime.execPath);
  assert.deepEqual(server.args, [runtime.entry, "--internal-tinvest-mcp"]);
  assert.deepEqual(server.env, { TINKOFF_API_TOKEN: token, TINKOFF_ALLOW_TRADING: "false" });
  assert.deepEqual(server.allow, [...TINVEST_READ_TOOLS]);
  assert.equal(server.allow.length, 8);
  assert.ok(!server.allow.includes("place_order"));
});

test("compiled native runtime invokes the same executable without a source entry path", () => {
  const result = withBuiltinTinvest({}, token, { execPath: "C:/app/TradingAgents RU.exe", compiled: true });
  assert.equal(result.mcpServers["t-invest"].command, "C:/app/TradingAgents RU.exe");
  assert.deepEqual(result.mcpServers["t-invest"].args, ["--internal-tinvest-mcp"]);
});

test("explicit provider aliases, null, existing server definitions, legacy aliases and opt-outs stay unchanged", () => {
  for (const raw of [
    { moex: { providers: { tinvest: "custom" } } },
    { moex: { providers: { tinvest: null } } },
    { moex: { server: "legacy" } },
    { moex: { builtin: false } },
    { tinvestSetup: "public" },
    { moex: { builtin: "invalid" } },
    { moex: null },
    { mcpServers: [] },
    { mcpServers: { "t-invest": { enabled: false, command: "custom" } } },
    { moex: { priorities: { quotes: [], priceHistory: [] } } },
  ])
    assert.equal(withBuiltinTinvest(raw, token, runtime), raw);
  const raw = { moex: { server: "old", providers: { tinvest: "t-invest", market: "moex-public" } } };
  assert.equal(withBuiltinTinvest(raw, token, runtime).moex.providers.market, "moex-public");
});

test("public onboarding choice keeps explicit user servers and connected permits injection", () => {
  const explicit = { tinvestSetup: "public", mcpServers: { "t-invest": { command: "custom" } } };
  assert.equal(withBuiltinTinvest(explicit, token, runtime), explicit);
  assert.ok(withBuiltinTinvest({ tinvestSetup: "connected" }, token, runtime).mcpServers["t-invest"]);
});

test("only explicit consent adds the portfolio tools to the native read-only server", () => {
  for (const tinvestPortfolio of [undefined, false, "true", 1]) {
    const policy = withBuiltinTinvest({ tinvestPortfolio, mcpMode: "portfolio" }, token, runtime).mcpServers[
      "t-invest"
    ];
    assert.deepEqual(policy.allow, [...TINVEST_READ_TOOLS]);
    assert.equal(policy.env.TRADINGAGENTS_TINVEST_PORTFOLIO, undefined);
  }
  const accepted = withBuiltinTinvest({ tinvestPortfolio: true }, token, runtime).mcpServers["t-invest"];
  assert.deepEqual(accepted.allow, [...TINVEST_READ_TOOLS, ...TINVEST_PORTFOLIO_TOOLS]);
  assert.equal(accepted.env.TRADINGAGENTS_TINVEST_PORTFOLIO, "1");
  assert.equal(accepted.env.TINKOFF_ALLOW_TRADING, "false");

  const publicMode = { tinvestPortfolio: true, tinvestSetup: "public" };
  assert.equal(withBuiltinTinvest(publicMode, token, runtime), publicMode);
  const explicit = { tinvestPortfolio: true, mcpServers: { "t-invest": { command: "custom" } } };
  assert.equal(withBuiltinTinvest(explicit, token, runtime), explicit);
});
