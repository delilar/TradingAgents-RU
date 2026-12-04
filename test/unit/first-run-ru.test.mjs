// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { dataSourceLabel } from "../../dist/cli/interactive.js";
import { setupFacts } from "../../dist/cli/setup/setup-actions.js";
import { firstRun, loginFlow } from "../../dist/cli/setup/setup-flows.js";

function fixture(provider, facts = {}) {
  const fields = [];
  const picks = [];
  const saved = [];
  const ui = {
    async pick(step) {
      picks.push(step);
      if (step.options.some((option) => option.id === provider)) return provider;
      return step.start ?? step.options[0].id;
    },
    async field(step) {
      fields.push(step);
      const value = provider === "tauric" ? "fixture-key-not-real" : "";
      return { shown: () => ({ text: value }), take: () => value, clear() {} };
    },
  };
  const actions = {
    saveKey: async (name) => saved.push(name),
    saveModel: async (model) => saved.push(model),
    saveServer: async () => {},
    signIn: async () => true,
    planModels: async () => [{ id: "fixture-plan-model", name: "Test plan model" }],
  };
  return {
    ui,
    actions,
    fields,
    picks,
    saved,
    facts: { signedIn: true, keyFrom: {}, connected: [], ...facts },
  };
}
const moex = {
  providers: { market: "moex-public" },
  priorities: { quotes: ["market"], priceHistory: ["market"] },
};

test("ChatGPT first-run finishes without an additional Tauric data-key prompt when public MOEX is configured", async () => {
  const f = fixture("chatgpt", { publicMoex: true });
  await firstRun(f.ui, f.facts, f.actions);
  assert.equal(f.fields.length, 0);
  assert.ok(f.saved.some((value) => value.provider === "chatgpt"));
});

test("another connected LLM also skips the extra data-key prompt, preserving model selection", async () => {
  const f = fixture("openai", { publicMoex: true, keyFrom: { openai: "OPENAI_API_KEY" } });
  await firstRun(f.ui, f.facts, f.actions);
  assert.equal(f.fields.length, 0);
  assert.ok(f.saved.some((value) => value.provider === "openai"));
});

test("legacy first-run without public MOEX keeps its optional Tauric data-key prompt", async () => {
  const f = fixture("chatgpt");
  await firstRun(f.ui, f.facts, f.actions);
  assert.equal(f.fields.length, 1);
  assert.ok(f.fields[0].hint);
});

test("Tauric model credentials and explicit /login Tauric remain available with public MOEX", async () => {
  for (const flow of [firstRun, loginFlow]) {
    const f = fixture("tauric", { publicMoex: true });
    await flow(f.ui, f.facts, f.actions);
    assert.deepEqual(
      f.saved.filter((value) => typeof value === "string"),
      ["tauric"],
    );
    assert.equal(f.fields.length, 1);
    assert.ok(f.picks[0].options.some((option) => option.id === "tauric"));
  }
});

test("setup facts distinguish the configured built-in public source from disabled/custom providers", () => {
  const settings = { keyFrom: {}, connected: [], moex };
  assert.equal(setupFacts(settings, true).publicMoex, true);
  assert.equal(setupFacts({ ...settings, moex: { ...moex, builtin: false } }, true).publicMoex, false);
  assert.equal(
    setupFacts({ ...settings, moex: { ...moex, providers: { market: "custom" } } }, true).publicMoex,
    false,
  );
  assert.equal(setupFacts({ keyFrom: {}, connected: [] }, true).publicMoex, false);
});

test("MOEX banner requires an actual ready matching MCP state, preserving existing data providers", () => {
  const settings = { moex };
  for (const status of ["connecting", "error", "disabled", "closed"]) {
    assert.equal(
      dataSourceLabel(settings, { states: () => [{ name: "moex-public", status }] }),
      "Yahoo prices only",
    );
  }
  assert.equal(dataSourceLabel(settings), "Yahoo prices only");
  assert.equal(
    dataSourceLabel(settings, { states: () => [{ name: "other", status: "ready" }] }),
    "Yahoo prices only",
  );
  const ready = { states: () => [{ name: "moex-public", status: "ready" }] };
  assert.equal(dataSourceLabel(settings, ready), "MOEX public data + Yahoo prices");
  assert.equal(
    dataSourceLabel({ ...settings, tauricKey: "fixture-key" }, ready),
    "Tauric Research + MOEX public data",
  );
  assert.equal(
    dataSourceLabel({ ...settings, moex: { ...moex, builtin: false } }, ready),
    "Yahoo prices only",
  );
});
