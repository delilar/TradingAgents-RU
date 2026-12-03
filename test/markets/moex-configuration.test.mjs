// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { resolvePaths } from "../../dist/config/paths.js";
import { loadSettings, saveSync } from "../../dist/config/settings.js";
import { resolveMoexConfiguration } from "../../dist/markets/moex/configuration.js";
import { setupMoexProviders } from "../../dist/markets/moex/setup.js";
import { fixture } from "../windows/helpers/stub.mjs";

test("MOEX defaults prioritize quotes and history independently", () => {
  const { config, problems } = resolveMoexConfiguration(undefined);
  assert.deepEqual(problems, []);
  assert.deepEqual(config.providers, { tinvest: "t-invest", market: "market-mcp" });
  assert.deepEqual(config.priorities, { quotes: ["tinvest", "market"], priceHistory: ["market", "tinvest"] });
});

test("legacy server alias survives alongside explicitly configured Market alias and overrides", () => {
  const legacy = resolveMoexConfiguration({ server: "old-reader" }).config;
  assert.equal(legacy.providers.tinvest, "old-reader");
  const { config, problems } = resolveMoexConfiguration({
    server: "old-reader",
    providers: { tinvest: "new-reader", market: "public" },
    priorities: { quotes: ["market"], priceHistory: [] },
  });
  assert.deepEqual(problems, []);
  assert.equal(config.providers.tinvest, "new-reader");
  assert.equal(config.providers.market, "public");
  assert.deepEqual(config.priorities.quotes, ["market"]);
  assert.deepEqual(config.priorities.priceHistory, []);
});

test("explicit null disables a provider, and malformed routes fail closed without repeating values", () => {
  assert.deepEqual(resolveMoexConfiguration({ providers: { tinvest: null } }).config.providers, {
    market: "market-mcp",
  });
  for (const value of [
    null,
    { server: "pasted private token" },
    { priorities: { quotes: ["market", "market"] } },
    { priorities: { priceHistory: ["yahoo"] } },
    { providers: { other: "test" } },
  ]) {
    const result = resolveMoexConfiguration(value);
    assert.deepEqual(result.config.providers, {});
    assert.ok(result.problems.length > 0);
    assert.ok(!result.problems.join(" ").includes("pasted private token"));
  }
});

test("provider setup honors aliases, failed-source fallback order, explicit empty chains and disabled servers", () => {
  const config = resolveMoexConfiguration({ providers: { tinvest: "broker", market: "public" } }).config;
  const service = {
    control: {
      states: () => [
        { name: "broker", status: "error" },
        { name: "public", status: "ready" },
      ],
    },
    caller: {
      call: async () => {
        throw new Error("not called");
      },
    },
  };
  const setup = setupMoexProviders(config, service);
  assert.deepEqual(
    setup.quotes.map((p) => p.name),
    ["tinvest", "market-mcp"],
  );
  assert.deepEqual(
    setup.priceHistory.map((p) => p.name),
    ["market-mcp", "tinvest"],
  );
  service.control.states = () => [
    { name: "broker", status: "disabled" },
    { name: "public", status: "ready" },
  ];
  assert.deepEqual(
    setupMoexProviders(config, service).quotes.map((p) => p.name),
    ["market-mcp"],
  );
  assert.deepEqual(setupMoexProviders({ ...config, priorities: { quotes: [], priceHistory: [] } }, service), {
    quotes: [],
    priceHistory: [],
  });
  assert.deepEqual(setupMoexProviders(config), {});
});

test("settings load legacy and new MOEX routes and preserve them when saving unrelated settings", async () => {
  const f = fixture("ta-moex-config-");
  try {
    const env = { TRADINGAGENTS_HOME: f.home, USERPROFILE: f.userProfile };
    const paths = resolvePaths(env);
    const moex = {
      server: "legacy",
      providers: { market: "public" },
      priorities: { quotes: ["market", "tinvest"] },
    };
    writeFileSync(paths.config, JSON.stringify({ moex, customUserField: { keep: true } }));
    const settings = await loadSettings(env, { paths });
    assert.deepEqual(settings.moex, resolveMoexConfiguration(moex).config);
    assert.equal(settings.moexServer, "legacy");
    await saveSync(false, paths);
    const saved = JSON.parse(readFileSync(paths.config, "utf8"));
    assert.deepEqual(saved.moex, moex);
    assert.deepEqual(saved.customUserField, { keep: true });
  } finally {
    f.cleanup();
  }
});
