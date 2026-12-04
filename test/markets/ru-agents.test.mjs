import assert from "node:assert/strict";
import test from "node:test";
import { METHODS } from "../../dist/data/capabilities.js";
import { createEngine } from "../../dist/engine/factory.js";

const model = { provider: "openai-compatible", model: "stub", baseURL: "http://127.0.0.1:1/v1" };
const caller = {
  call: async () => {
    throw new Error("No data calls expected");
  },
};
const provider = {
  name: "fixture",
  capabilities: Object.fromEntries(
    Object.entries(METHODS).map(([capability, methods]) => [
      capability,
      Object.fromEntries(methods.map((method) => [method, async () => ({ data: null })])),
    ]),
  ),
};
const engine = (extra = {}) => createEngine({ model, providers: {}, version: "test", ...extra });

test("all four original agents remain available without Russian MCP configuration", () => {
  const offered = engine({ providers: { tauric: provider, polymarket: provider } }).offered();
  assert.deepEqual(offered.agents.slice().sort(), ["equity", "macro", "quant", "risk"]);
});

test("Market alone enables Russian equity, quant and risk without requiring macro subscription", () => {
  const offered = engine({
    moexProvider: {
      name: "market",
      capabilities: {
        quotes: provider.capabilities.quotes,
        priceHistory: provider.capabilities.priceHistory,
      },
    },
    ruResearch: { caller, marketServer: "public-market" },
  }).offered();
  assert.deepEqual(offered.agents.slice().sort(), ["ru-equity", "ru-quant", "ru-risk"]);
  assert.ok(offered.skills.includes("ru-equity-research"));
  assert.deepEqual(offered.skills.slice().sort(), ["ru-equity-research", "ru-market-risk"]);
});

test("macro-only configuration enables its independent Russian agent", () => {
  assert.deepEqual(engine({ ruContext: { caller, financeServer: "cbr" } }).offered().agents, ["ru-macro"]);
  assert.deepEqual(engine().offered().agents, []);
});
