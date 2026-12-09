import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { campaignStatus, createCampaign } from "../../dist/integrations/osengine/arc-core.js";
import {
  checkCodexSubscriptionQuota,
  runBudgetedCodexSubscription,
  subscriptionLimits,
} from "../../dist/models/arc-codex-subscription.js";

const identity = { provider: "codex", model: "gpt-fixture", modelVersion: "gpt-fixture" };
const tariff = {
  ...identity,
  version: "subscription-v1",
  billingMode: "chatgpt_subscription",
  currency: "USD",
  inputMicrosPerMillion: 0,
  outputMicrosPerMillion: 0,
  reasoningMicrosPerMillion: 0,
};
const req = {
  ...identity,
  key: "one",
  tariffVersion: tariff.version,
  reasoningEffort: "low",
  prompt: "TEST_ONLY",
  framingTokens: 1000,
  maxOutputTokens: 100,
  maxReasoningTokens: 100,
};
const schema = { type: "object" };
const rate = (overrides = {}) => ({
  ordinaryUsageAllowed: true,
  rateLimits: {
    limitId: "codex",
    primary: { usedPercent: 20, windowDurationMins: 60, resetsAt: 1000 },
    secondary: null,
    credits: { hasCredits: false, unlimited: false },
    rateLimitReachedType: null,
    spendControlReached: false,
    ...overrides,
  },
});
const flags = Object.fromEntries(
  [
    "shell_tool",
    "unified_exec",
    "apps",
    "plugins",
    "multi_agent",
    "multi_agent_v2",
    "browser_use",
    "computer_use",
    "in_app_browser",
    "goals",
    "hooks",
  ].map((k) => [k, false]),
);
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "arc-codex-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "runs");
  const c = await createCampaign(runs, {
    name: "Subscription fixture",
    request: "TEST_ONLY ARC Codex ledger",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "TEST_ONLY",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: null,
      data_source: "TEST_ONLY",
      dataset_version: "fixture",
      engine_version: "fixture",
      commission_percent: 0.05,
      slippage_steps: 1,
      benchmark: "cash",
      min_closed_trades: 50,
      max_drawdown_percent: 20,
      min_profit_factor: 1.2,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: 2,
      maxExperimentRuns: 2,
      maxBacktestPasses: 2,
      maxIterations: 2,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 1,
      maxLlmRequests: 3,
      maxTokens: 10000,
      maxApiCost: 0,
      llmTariffs: [tariff],
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  });
  return { runs, id: c.id };
}
function wire({
  limits = rate(),
  auth = "chatgpt",
  events,
  model = "gpt-fixture",
  mcp = true,
  activeHook = false,
  after = limits,
} = {}) {
  let requested = 0,
    starts = 0,
    closed = 0;
  const opens = [];
  return {
    stats: () => ({ requested, starts, closed, opens }),
    open: (_cwd, disabledMcp) => {
      opens.push([...disabledMcp]);
      const notifications = events ?? [
        {
          method: "thread/tokenUsage/updated",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            tokenUsage: {
              total: { totalTokens: 40, inputTokens: 30, outputTokens: 10, reasoningOutputTokens: 4 },
            },
          },
        },
        {
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: { type: "agentMessage", text: '{"ok":true}' },
          },
        },
        {
          method: "turn/completed",
          params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
        },
      ];
      const queue = [...notifications];
      return {
        request: async (method, params) => {
          if (method === "initialize") return {};
          if (method === "config/read")
            return {
              config: {
                model_provider: "openai",
                forced_login_method: "chatgpt",
                web_search: "disabled",
                features: flags,
                mcp_servers: mcp ? { fixture: { enabled: !disabledMcp.includes("fixture") } } : {},
              },
            };
          if (method === "hooks/list")
            return { data: [{ hooks: activeHook ? [{ enabled: true }] : [], errors: [] }] };
          if (method === "account/read") return { account: { type: auth, planType: "plus" } };
          if (method === "account/rateLimits/read") return requested ? after : limits;
          if (method === "thread/start") {
            starts++;
            return {
              thread: { id: "thread-1" },
              model,
              modelProvider: "openai",
              approvalPolicy: "never",
              sandbox: { type: "readOnly" },
              instructionSources: [],
              serviceTier: "default",
            };
          }
          if (method === "turn/start") {
            requested++;
            assert.equal(params.effort, "low");
            assert.equal(params.serviceTierForTurn, "default");
            return { turn: { id: "turn-1" } };
          }
          throw Error("Unexpected RPC");
        },
        notify() {},
        nextEvent: async () => {
          if (!queue.length) throw Error("turn disconnected");
          return queue.shift();
        },
        close() {
          closed++;
        },
      };
    },
  };
}
test("subscription gated by confirmed ordinary quota and absent purchased credits", () => {
  assert.equal(subscriptionLimits(rate()).allowed, true);
  for (const x of [
    rate({ credits: null }),
    rate({ credits: { hasCredits: true, unlimited: false } }),
    rate({ primary: { usedPercent: 100, windowDurationMins: null, resetsAt: null } }),
    { ...rate(), ordinaryUsageAllowed: null },
    rate({ rateLimitReachedType: "rate_limit_reached" }),
  ])
    assert.equal(subscriptionLimits(x).allowed, false);
});
test("Codex role uses original SQLite settlement and subscription cost basis, disabling inherited MCP", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire();
  const v = await runBudgetedCodexSubscription(runs, id, req, schema, f.open);
  assert.deepEqual(v.value, { ok: true });
  assert.equal(v.subscription.reasoningEffort, "low");
  const s = await campaignStatus(runs, id);
  assert.equal(s.budget.llm.actualCostMicros, 0);
  assert.equal(s.budget.llm.actualTokens, 40);
  assert.equal(s.budget.llm.costBasis, "CHATGPT_SUBSCRIPTION_NO_INCREMENTAL_API_SPEND");
  assert.equal(s.budget.llm.calls[0].receipt.subscription.authMode, "chatgpt");
  assert.deepEqual(f.stats().opens, [[], ["fixture"]]);
  assert.equal(f.stats().requested, 1);
  await assert.rejects(runBudgetedCodexSubscription(runs, id, req, schema, f.open), /idempotency/);
});
for (const [name, over] of [
  ["API key account", { auth: "apiKey" }],
  ["credits available", { limits: rate({ credits: { hasCredits: true, unlimited: false } }) }],
  ["unknown ordinary usage", { limits: { ...rate(), ordinaryUsageAllowed: null } }],
  ["rerouted model", { model: "gpt-other" }],
]) {
  test(`preflight blocks ${name}, releases unused reservation and pauses`, async (t) => {
    const { runs, id } = await fixture(t);
    const f = wire(over);
    await assert.rejects(runBudgetedCodexSubscription(runs, id, req, schema, f.open), /PREFLIGHT_BLOCKED/);
    const s = await campaignStatus(runs, id);
    assert.equal(s.state, "PAUSED");
    assert.equal(s.budget.llm.calls[0].state, "NOT_DISPATCHED");
    assert.equal(f.stats().requested, 0);
  });
}
test("limited/unknown sent turn keeps reserve and pauses; no fake zero usage", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire({
    events: [
      {
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "failed", error: { codexErrorInfo: "usageLimitExceeded" } },
        },
      },
    ],
  });
  await assert.rejects(runBudgetedCodexSubscription(runs, id, req, schema, f.open), /UNCERTAIN_OR_LIMITED/);
  const s = await campaignStatus(runs, id);
  assert.equal(s.state, "PAUSED");
  assert.equal(s.budget.llm.calls[0].state, "UNCERTAIN");
  assert.ok(s.budget.llm.reservedTokens > 0);
  assert.equal(s.budget.llm.calls[0].actualTokens, null);
});
test("unexpected tool or reroute is never accepted as a role output", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire({
    events: [
      {
        method: "item/started",
        params: { threadId: "thread-1", turnId: "turn-1", item: { type: "commandExecution" } },
      },
    ],
  });
  await assert.rejects(runBudgetedCodexSubscription(runs, id, req, schema, f.open), /UNCERTAIN_OR_LIMITED/);
  const s = await campaignStatus(runs, id);
  assert.equal(s.state, "PAUSED");
  assert.equal(s.budget.llm.calls[0].state, "UNCERTAIN");
});
test("a whole JSON fence is decoded without bypassing the ledger; raw hash recorded", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire({
    events: [
      {
        method: "thread/tokenUsage/updated",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          tokenUsage: {
            total: { totalTokens: 40, inputTokens: 30, outputTokens: 10, reasoningOutputTokens: 4 },
          },
        },
      },
      {
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: { type: "agentMessage", text: '```json\n{"ok":true}\n```' },
        },
      },
      {
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } },
      },
    ],
  });
  const v = await runBudgetedCodexSubscription(runs, id, req, schema, f.open);
  assert.deepEqual(v.value, { ok: true });
  assert.equal(v.subscription.responseFormat, "FENCED_JSON");
  assert.match(v.subscription.responseSha256, /^[a-f0-9]{64}$/);
});

test("inherited enabled hook stops before thread or turn", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire({ activeHook: true });
  await assert.rejects(
    runBudgetedCodexSubscription(runs, id, req, schema, f.open),
    /PREFLIGHT_BLOCKED:hooks/,
  );
  const s = await campaignStatus(runs, id);
  assert.equal(s.state, "PAUSED");
  assert.equal(s.budget.llm.calls[0].state, "NOT_DISPATCHED");
  assert.equal(f.stats().starts, 0);
  assert.equal(f.stats().requested, 0);
});
test("receipt and post-turn quota pause settle atomically; next request refused", async (t) => {
  const { runs, id } = await fixture(t);
  const f = wire({ after: { ...rate(), ordinaryUsageAllowed: false } });
  await runBudgetedCodexSubscription(runs, id, req, schema, f.open);
  const s = await campaignStatus(runs, id);
  assert.equal(s.state, "PAUSED");
  assert.equal(s.budget.llm.calls[0].state, "SETTLED");
  assert.equal(s.budget.llm.actualTokens, 40);
  await assert.rejects(
    runBudgetedCodexSubscription(runs, id, { ...req, key: "next" }, schema, wire().open),
    /not dispatchable/,
  );
});

test("post-turn quota refresh is read-only and fail-closed on unavailable included quota", async () => {
  const ok = wire();
  const quota = await checkCodexSubscriptionQuota(ok.open, AbortSignal.timeout(10000));
  assert.equal(quota.allowed, true);
  assert.equal(quota.authMode, "chatgpt");
  assert.equal(ok.stats().starts, 0);
  assert.equal(ok.stats().requested, 0);
  const exhausted = wire({
    limits: rate({ primary: { usedPercent: 100, windowDurationMins: 60, resetsAt: 1000 } }),
  });
  await assert.rejects(
    () => checkCodexSubscriptionQuota(exhausted.open, AbortSignal.timeout(10000)),
    /PREFLIGHT_BLOCKED/,
  );
  assert.equal(exhausted.stats().starts, 0);
  assert.equal(exhausted.stats().requested, 0);
});
