import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { GuardInterrupted } from "../../dist/integrations/osengine/arc-budget.js";
import { arcTools } from "../../dist/integrations/osengine/arc-chat.js";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import {
  addHypothesis,
  campaignStatus,
  createCampaign,
  isolatedArcExecutor,
  planCampaign,
  reconcileLlmReservation,
  recoverCampaign,
  runBudgetedLlm,
  runCampaign,
  transitionCampaign,
} from "../../dist/integrations/osengine/arc-core.js";
import { arcDb } from "../../dist/integrations/osengine/arc-storage.js";
import { runBudgetedChatCompletion } from "../../dist/models/arc-chat-completion.js";

const tariff = {
  provider: "MOCK_ONLY",
  model: "fixture",
  modelVersion: "build-1",
  version: "prices-1",
  currency: "USD",
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 2_000_000,
  reasoningMicrosPerMillion: 3_000_000,
};
const config = (budget = {}) => ({
  name: "Runtime budget fixture",
  request: "Mock-only bounded research runtime verification",
  mode: "HYPOTHESIS_VALIDATION",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "runtime-budget-fixture",
    version: 1,
    discovery: { from: "2021-01-01", to: "2022-12-31" },
    development: { from: "2023-01-01", to: "2023-12-31" },
    holdout: null,
    data_source: "SYNTHETIC_TEST_ONLY",
    dataset_version: "fixture-1",
    engine_version: "fixture",
    commission_percent: 0,
    slippage_steps: 0,
    benchmark: "cash",
    min_closed_trades: 5,
    max_drawdown_percent: 20,
    min_profit_factor: 1.2,
    require_sealed_holdout: false,
    require_cost_stress: true,
    multiple_testing_control: true,
  },
  budget: {
    maxHypotheses: 3,
    maxExperimentRuns: 3,
    maxBacktestPasses: 3,
    maxIterations: 3,
    maxWallTimeHours: 1,
    maxHypothesisDepth: 1,
    maxLlmRequests: 10,
    maxTokens: 1000,
    maxApiCost: 1,
    maxConcurrentLlmRequests: 2,
    maxConcurrentAgents: 2,
    llmTariffs: [tariff],
    ...budget,
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
});
const request = (key, overrides = {}) => ({
  key,
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  tariffVersion: tariff.version,
  prompt: "aЯ",
  framingTokens: 2,
  maxOutputTokens: 4,
  maxReasoningTokens: 3,
  ...overrides,
});
const receipt = (key, usage = {}) => ({
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  providerRequestId: key,
  usage: { inputTokens: 4, outputTokens: 3, reasoningTokens: 1, reasoningIncludedInOutput: true, ...usage },
});
const value = (key, usage) => ({ ...receipt(key, usage), value: { synthetic: true } });
const native = (n = 1) => ({ experimentId: `ta_${"1".repeat(32)}`, actualPasses: n, verdict: "REJECT" });
function deferred() {
  let resolve, reject;
  const promise = new Promise((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}
async function fixture(t, budget = {}) {
  const root = await mkdtemp(join(tmpdir(), "arc-runtime-budget-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "osengine-runs");
  const c = await createCampaign(runs, config(budget));
  return { runs, id: c.id };
}
async function queue(runs, id, kind = "screening", additional = []) {
  const h = await addHypothesis(runs, id, {
    title: "Synthetic mechanism",
    family: "fixture",
    mechanism: "Synthetic observation only",
    features: ["EMA"],
    entryRule: "cross above",
    exitRule: "cross below",
    falsification: "no advantage",
    requiredData: ["OHLCV"],
    author: "TEST_ONLY",
    modelVersion: null,
    promptVersion: null,
    sources: [],
    evidence: "USER_HYPOTHESIS",
  });
  return planCampaign(
    runs,
    id,
    [kind, ...additional].map((kind) => ({
      hypothesisId: h.id,
      kind,
      strategy: "fixture",
      strategyVersion: "fixed",
      ticker: "SBER",
      timeframe: "Day",
      from: kind === "validation" ? "2023-01-01" : "2021-01-01",
      to: kind === "validation" ? "2023-12-31" : "2022-12-31",
      datasetVersion: "fixture-1",
      engineVersion: "fixture",
      parameters: {},
      execution: {},
      commissionPercent: 0,
      slippageSteps: 0,
      estimatedPasses: kind === "validation" ? 3 : 1,
      payload: {},
    })),
  );
}
test("LLM tariff snapshot, UTF-8 bounds, overlap normalization and safe budget status", async (t) => {
  const { runs, id } = await fixture(t);
  await assert.rejects(
    runBudgetedLlm(runs, id, request("bad", { tariffVersion: "unknown" }), async () => {
      assert.fail("Unknown tariff dispatched");
    }),
    /Unknown frozen model\/tariff/,
  );
  let calls = 0;
  const result = await runBudgetedLlm(runs, id, request("ok"), async (ctx) => {
    calls++;
    assert.equal(ctx.maxOutputTokens, 4);
    assert.equal(ctx.maxReasoningTokens, 3);
    assert.equal(ctx.signal.aborted, false);
    const s = await campaignStatus(runs, id);
    assert.equal(s.budget.llm.reservedTokens, 12);
    assert.equal(s.budget.llm.reservedCostMicros, 22);
    return value("provider-1");
  });
  assert.equal(result.value.synthetic, true);
  const status = await runArcCommand({}, runs, { operation: "budget-status", campaign: id });
  assert.equal(status.llm.actualTokens, 7);
  assert.equal(status.llm.actualCostMicros, 11);
  assert.deepEqual(status.llm.actualUsage, { inputTokens: 4, outputTokens: 2, reasoningTokens: 1 });
  assert.equal(status.llm.reservedTokens, 0);
  assert.equal(status.llm.calls[0].tariff.version, "prices-1");
  assert.equal(status.llm.calls[0].receipt.usage.reasoningIncludedInOutput, true);
  assert.ok(!JSON.stringify(status).includes("aЯ"));
  assert.match(status.monitoring.scope, /no OS quota/);
  assert.ok(status.monitoring.observations[0].rss_bytes > 0);
  const chat = arcTools({}, runs).find((tool) => tool.name === "research_budget_status_campaign");
  assert.equal(
    (await chat.run({ campaign: id, format: "json" }, { signal: new AbortController().signal })).payload
      .result.llm.actualTokens,
    7,
  );
  await assert.rejects(
    runBudgetedLlm(runs, id, request("ok"), async () => {
      calls++;
      return value("duplicate");
    }),
    /idempotency key/,
  );
  assert.equal(calls, 1);
  await reconcileLlmReservation(runs, id, "ok", receipt("provider-1"));
  await assert.rejects(
    reconcileLlmReservation(runs, id, "ok", receipt("provider-2")),
    /Conflicting LLM settlement/,
  );
  await reconcileLlmReservation(runs, id, "ok", null);
  assert.equal((await campaignStatus(runs, id)).budget.llm.actualCostMicros, 11);
});

test("atomic concurrent admission counts all reservations and never dispatches beyond token/cost/request limits", async (t) => {
  const { runs, id } = await fixture(t, { maxTokens: 20 });
  const ready = deferred(),
    release = deferred();
  const first = runBudgetedLlm(runs, id, request("first"), async () => {
    ready.resolve();
    await release.promise;
    return value("provider-1");
  });
  await ready.promise;
  await assert.rejects(
    runBudgetedLlm(runs, id, request("second"), async () => {
      assert.fail("Token overcommit dispatched");
    }),
    /BUDGET_EXHAUSTED/,
  );
  const exhausted = await campaignStatus(runs, id);
  assert.equal(exhausted.state, "BUDGET_EXHAUSTED");
  assert.equal(exhausted.budget.llm.requests, 1);
  assert.equal(exhausted.budget.llm.reservedTokens, 12);
  release.resolve();
  await first;
  assert.equal((await campaignStatus(runs, id)).budget.llm.actualTokens, 7);

  for (const limits of [{ maxApiCost: 0.000021 }, { maxLlmRequests: 0 }]) {
    const other = await createCampaign(runs, config(limits));
    await assert.rejects(
      runBudgetedLlm(runs, other.id, request("blocked"), async () => {
        assert.fail("Unaffordable call dispatched");
      }),
      /BUDGET_EXHAUSTED/,
    );
    assert.equal((await campaignStatus(runs, other.id)).budget.llm.requests, 0);
  }
});

test("agent and LLM parallel capacities are distinct from consumable budget; duplicate active key never dispatches", async (t) => {
  const { runs, id } = await fixture(t, { maxConcurrentLlmRequests: 1, maxConcurrentAgents: 1 });
  await queue(runs, id);
  await transitionCampaign(runs, id, "start");
  const ready = deferred(),
    release = deferred();
  const first = runBudgetedLlm(runs, id, request("same"), async () => {
    ready.resolve();
    await release.promise;
    return value("first");
  });
  await ready.promise;
  await assert.rejects(
    runBudgetedLlm(runs, id, request("same"), async () => assert.fail("Duplicate")),
    /idempotency/,
  );
  await assert.rejects(
    runBudgetedLlm(runs, id, request("different"), async () => assert.fail("Concurrent")),
    /capacity unavailable/,
  );
  await assert.rejects(
    runCampaign(runs, id, async () => assert.fail("Native concurrent with agent")),
    /capacity unavailable/,
  );
  assert.equal((await campaignStatus(runs, id)).state, "RUNNING");
  release.resolve();
  await first;
  const complete = await runCampaign(runs, id, async ({ signal }) => {
    assert.ok(signal instanceof AbortSignal);
    return native();
  });
  assert.equal(complete.state, "COMPLETED");
  assert.equal(complete.budget.actualPasses, 1);
  assert.equal(complete.budget.llm.actualTokens, 7);
});

test("unknown LLM usage holds reservation, blocks resume, reconciles idempotently and detects actual overrun", async (t) => {
  const { runs, id } = await fixture(t);
  await queue(runs, id);
  await transitionCampaign(runs, id, "start");
  await assert.rejects(
    runBudgetedLlm(runs, id, request("broken"), async () => ({
      providerRequestId: "broken",
      value: "unknown",
      usage: { inputTokens: 1, outputTokens: 1 },
    })),
  );
  const unknown = await campaignStatus(runs, id);
  assert.equal(unknown.state, "PAUSED");
  assert.equal(unknown.budget.llm.uncertain, 1);
  assert.equal(unknown.budget.llm.reservedTokens, 12);
  await assert.rejects(transitionCampaign(runs, id, "resume"), /Reconcile/);
  await reconcileLlmReservation(runs, id, "broken", null);
  await assert.rejects(transitionCampaign(runs, id, "resume"), /Reconcile/);
  await reconcileLlmReservation(runs, id, "broken", receipt("broken", { inputTokens: 6 }));
  const settled = await campaignStatus(runs, id);
  assert.equal(settled.state, "FAILED");
  assert.equal(settled.budget.llm.uncertain, 0);
  assert.equal(settled.budget.llm.actualTokens, 9);
  assert.equal(settled.budget.llm.reservedTokens, 0);
  assert.equal(settled.budget.llm.actualCostMicros, 13);
});

test("wall time expires while native worker is outstanding; cooperative abort leaves capacity reserved", async (t) => {
  const { runs, id } = await fixture(t, { maxWallTimeHours: 0.0001 });
  await queue(runs, id);
  let aborted = false;
  const final = await runCampaign(runs, id, async ({ signal }) => {
    await new Promise((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve();
        },
        { once: true },
      ),
    );
    throw Error("Mock disconnected");
  });
  assert.equal(aborted, true);
  assert.equal(final.state, "BUDGET_EXHAUSTED");
  assert.equal(final.jobs[0].state, "UNCERTAIN");
  assert.equal(final.budget.reservedPasses, 1);
  assert.equal(final.budget.capacity.activeOrUnknownNative, 1);
  assert.equal(final.budget.monitoring.observations[0].reason, "WALL_TIME");
  await recoverCampaign(runs, id, async () => null);
  assert.equal((await campaignStatus(runs, id)).budget.reservedPasses, 1);
  await recoverCampaign(runs, id, async () => native());
  const settled = await campaignStatus(runs, id);
  assert.equal(settled.state, "BUDGET_EXHAUSTED");
  assert.equal(settled.budget.reservedPasses, 0);
  assert.equal(settled.budget.actualPasses, 1);
});

test("cancel outstanding LLM, keep unknown charge, late verified settlement never revives cancelled campaign", async (t) => {
  const { runs, id } = await fixture(t);
  const ready = deferred();
  let aborted = false;
  const task = runBudgetedLlm(runs, id, request("cancel"), async ({ signal }) => {
    ready.resolve();
    await new Promise((resolve) =>
      signal.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve();
        },
        { once: true },
      ),
    );
    throw Error("mock interrupted");
  });
  const rejected = assert.rejects(task, /CAMPAIGN_CANCELLED/);
  await ready.promise;
  await transitionCampaign(runs, id, "cancel");
  await rejected;
  assert.equal(aborted, true);
  let status = await campaignStatus(runs, id);
  assert.equal(status.state, "CANCELLED");
  assert.equal(status.budget.llm.uncertain, 1);
  await reconcileLlmReservation(runs, id, "cancel", receipt("late", { inputTokens: 8 }));
  status = await campaignStatus(runs, id);
  assert.equal(status.state, "CANCELLED");
  assert.equal(status.budget.llm.actualTokens, 11);
});

test("explicit crash recovery reclassifies durable running LLM as uncertain, and process RSS guard is non-OS", async (t) => {
  const { runs, id } = await fixture(t, { maxProcessRssBytes: 1 });
  await assert.rejects(
    runBudgetedLlm(runs, id, request("rss"), async () => assert.fail("RSS limits exceeded")),
    /PROCESS_RSS/,
  );
  let status = await campaignStatus(runs, id);
  assert.equal(status.state, "BUDGET_EXHAUSTED");
  assert.equal(status.budget.monitoring.observations[0].reason, "PROCESS_RSS");
  assert.equal(status.budget.llm.uncertain, 0);
  assert.equal(status.budget.llm.requests, 0);
  assert.equal(status.budget.llm.notDispatched, 1);
  assert.equal(status.budget.llm.reservedTokens, 0);
  assert.equal(status.budget.llm.calls[0].state, "NOT_DISPATCHED");
  const other = await createCampaign(runs, config());
  // Crash fixture: exactly a durable RUNNING reservation, with no live operation.
  await arcDb(runs, (db) =>
    db
      .prepare(`INSERT INTO arc_llm_ledger(campaign_id,request_key,request_hash,tariff,reservation,reserved_tokens,reserved_micros,state,created_at)
    VALUES(?,?,?,?,?,?,?,'RUNNING',?)`)
      .run(
        other.id,
        "crash",
        "fixture",
        JSON.stringify(tariff),
        JSON.stringify({ inputTokens: 5, outputTokens: 4, reasoningTokens: 3 }),
        12,
        22,
        new Date().toISOString(),
      ),
  );
  await recoverCampaign(runs, other.id, async () => assert.fail("No native job"));
  status = await campaignStatus(runs, other.id);
  assert.equal(status.state, "PAUSED");
  assert.equal(status.budget.llm.uncertain, 1);
  assert.equal(status.budget.llm.reservedTokens, 12);
  assert.equal(status.budget.llm.reservedCostMicros, 22);
});

test("sampled CPU limit stops new dispatch but settles known usage; disjoint reasoning is counted once", async (t) => {
  const { runs, id } = await fixture(t, { maxProcessCpuPercent: 0.001 });
  await runBudgetedLlm(runs, id, request("CPU", { maxOutputTokens: 4 }), async () => {
    const until = process.hrtime.bigint() + 60_000_000n;
    while (process.hrtime.bigint() < until) {
      // Intentionally short mock computation to sample local process CPU.
    }
    return value("cpu", { reasoningIncludedInOutput: false });
  });
  const state = await campaignStatus(runs, id);
  assert.equal(state.state, "BUDGET_EXHAUSTED");
  assert.equal(state.budget.llm.actualTokens, 8);
  assert.deepEqual(state.budget.llm.actualUsage, { inputTokens: 4, outputTokens: 3, reasoningTokens: 1 });
  assert.equal(state.budget.monitoring.observations[0].reason, "PROCESS_CPU");
  assert.ok(state.budget.monitoring.observations[0].cpu_percent > 0.001);
});

test("simultaneous native reconciliation is idempotent and does not double charge", async (t) => {
  const { runs, id } = await fixture(t);
  await queue(runs, id);
  const uncertain = await runCampaign(runs, id, async () => {
    throw Error("Native response lost");
  });
  assert.equal(uncertain.state, "PAUSED");
  const barrier = deferred();
  let arrived = 0;
  const reconcile = async () => {
    if (++arrived === 2) barrier.resolve();
    await barrier.promise;
    return native();
  };
  await Promise.all([recoverCampaign(runs, id, reconcile), recoverCampaign(runs, id, reconcile)]);
  const settled = await campaignStatus(runs, id);
  assert.equal(settled.budget.actualPasses, 1);
  assert.equal(settled.budget.reservedPasses, 0);
  assert.equal(settled.budget.capacity.activeOrUnknownNative, 0);
});

test("nested guard denial is not proof the outer executor never dispatched", async (t) => {
  const { runs, id } = await fixture(t);
  await assert.rejects(
    runBudgetedLlm(runs, id, request("nested"), async () => {
      throw new GuardInterrupted("nested guard", false);
    }),
    /nested guard/,
  );
  const status = await campaignStatus(runs, id);
  assert.equal(status.budget.llm.uncertain, 1);
  assert.equal(status.budget.llm.reservedTokens, 12);
  assert.equal(status.budget.llm.notDispatched, 0);
});

test("frozen served model and unique provider request ID bind usage to one reservation", async (t) => {
  const { runs, id } = await fixture(t);
  await runBudgetedLlm(runs, id, request("unique"), async () => value("external-id"));
  await assert.rejects(
    runBudgetedLlm(runs, id, request("duplicate-receipt"), async () => value("external-id")),
    /Provider request ID already belongs/,
  );
  let state = await campaignStatus(runs, id);
  assert.equal(state.budget.llm.actualRequests, 1);
  assert.equal(state.budget.llm.uncertain, 1);
  await assert.rejects(
    reconcileLlmReservation(runs, id, "duplicate-receipt", {
      ...receipt("different-id"),
      modelVersion: "not-frozen",
    }),
    /Served model identity/,
  );
  await reconcileLlmReservation(runs, id, "duplicate-receipt", receipt("different-id"));
  state = await campaignStatus(runs, id);
  assert.equal(state.budget.llm.actualRequests, 2);
  assert.equal(state.budget.llm.uncertain, 0);
});

test("native pre-dispatch guard releases a proven unused reservation; compound validation reserves three invocations", async (t) => {
  const pre = await fixture(t, { maxProcessRssBytes: 1 });
  await queue(pre.runs, pre.id);
  let stop = await runCampaign(pre.runs, pre.id, async () => assert.fail("must not execute"));
  assert.equal(stop.state, "BUDGET_EXHAUSTED");
  assert.equal(stop.jobs[0].state, "NOT_DISPATCHED");
  assert.equal(stop.budget.reservedPasses, 0);
  assert.equal(stop.budget.capacity.activeOrUnknownNative, 0);
  assert.equal(stop.budget.actualInvocations, 0);
  const low = await fixture(t, { maxExperimentRuns: 2 });
  await queue(low.runs, low.id, "validation");
  stop = await runCampaign(low.runs, low.id, async () => assert.fail("three native calls are unaffordable"));
  assert.equal(stop.state, "BUDGET_EXHAUSTED");
  assert.equal(stop.budget.runs, 0);
  const full = await fixture(t, { maxExperimentRuns: 3 });
  await queue(full.runs, full.id, "validation");
  const complete = await runCampaign(full.runs, full.id, async () => {
    const pending = await campaignStatus(full.runs, full.id);
    assert.equal(pending.budget.runs, 1);
    assert.equal(pending.budget.reservedInvocations, 3);
    return { ...native(3), actualInvocations: 3 };
  });
  assert.equal(complete.state, "COMPLETED");
  assert.equal(complete.budget.actualInvocations, 3);
  assert.equal(complete.budget.runs, 1);
});
test("stage headroom admits development behind blocked screening and protects independent passes", async (t) => {
  const limits = { screening: 0, detailed: 0, development: 3, independent: 2 };
  const { runs, id } = await fixture(t, { maxBacktestPasses: 5, stagePassLimits: limits });
  await queue(runs, id, "screening", ["validation"]);
  const result = await runCampaign(runs, id, async (job) => {
    assert.equal(job.plan.kind, "validation");
    assert.deepEqual((await campaignStatus(runs, id)).budget.stagePasses, { ...limits, independent: 0 });
    return { ...native(3), actualInvocations: 3 };
  });
  assert.equal(result.state, "BUDGET_EXHAUSTED");
  assert.deepEqual(
    result.jobs.map((j) => j.state),
    ["QUEUED", "COMPLETED"],
  );
  assert.deepEqual(result.budget.stagePasses, { ...limits, independent: 0 });
  await assert.rejects(
    createCampaign(runs, config({ maxBacktestPasses: 4, stagePassLimits: limits })),
    /Stage allocations/,
  );
});
test("stage queue admits an affordable screening behind an unaffordable validation", async (t) => {
  const { runs, id } = await fixture(t, {
    maxExperimentRuns: 1,
    maxBacktestPasses: 5,
    stagePassLimits: { screening: 1, detailed: 0, development: 3, independent: 1 },
  });
  await queue(runs, id, "validation", ["screening"]);
  const out = await runCampaign(runs, id, async (job) => {
    assert.equal(job.plan.kind, "screening");
    return native();
  });
  assert.deepEqual(
    out.jobs.map((j) => j.state),
    ["QUEUED", "COMPLETED"],
  );
  assert.equal(out.budget.actualInvocations, 1);
});
test("absolute deadline rejects both native and LLM before dispatch", async (t) => {
  const deadlineUtc = new Date(Date.now() - 1000).toISOString();
  const a = await fixture(t, { deadlineUtc });
  await assert.rejects(
    runBudgetedLlm(a.runs, a.id, request("late"), async () => assert.fail()),
    /BUDGET_EXHAUSTED/,
  );
  assert.equal((await campaignStatus(a.runs, a.id)).budget.llm.requests, 0);
  const b = await fixture(t, { deadlineUtc });
  await queue(b.runs, b.id);
  assert.equal((await runCampaign(b.runs, b.id, async () => assert.fail())).budget.runs, 0);
});
test("controlled wire response settles observed text and reasoning using pinned tariff", async (t) => {
  const identity = { provider: "openai", model: "gpt-fixture", modelVersion: "gpt-fixture-2026-01-01" };
  const { runs, id } = await fixture(t, { llmTariffs: [{ ...tariff, ...identity }] });
  const req = request("wire", { ...identity, framingTokens: 64 });
  const wire = {
    id: "chatcmpl-fixture",
    object: "chat.completion",
    model: identity.modelVersion,
    service_tier: "default",
    choices: [{ message: { role: "assistant", content: "fixture" } }],
    usage: {
      prompt_tokens: 8,
      completion_tokens: 3,
      total_tokens: 11,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 2 },
    },
  };
  const output = await runBudgetedChatCompletion(runs, id, req, async (body, signal) => {
    assert.equal(body.max_completion_tokens, 3);
    assert.equal(body.model, identity.modelVersion);
    assert.equal(signal.aborted, false);
    return wire;
  });
  assert.equal(output.value, "fixture");
  let status = (await campaignStatus(runs, id)).budget.llm;
  assert.equal(status.actualCostMicros, 16);
  assert.equal(status.actualTokens, 11);
  assert.equal(status.calls[0].receipt.providerRequestId, wire.id);
  await assert.rejects(
    runBudgetedChatCompletion(runs, id, { ...req, key: "tier" }, async () => ({
      ...wire,
      usage: { ...wire.usage, prompt_tokens_details: { cached_tokens: 2 } },
    })),
  );
  status = (await campaignStatus(runs, id)).budget.llm;
  assert.equal(status.actualCostMicros, 16);
  assert.equal(status.uncertain, 1);
  const extra = await fixture(t, { llmTariffs: [{ ...tariff, ...identity }] });
  await runBudgetedChatCompletion(extra.runs, extra.id, req, async () => ({
    ...wire,
    usage: { ...wire.usage, completion_tokens: 4, total_tokens: 12 },
  }));
  const overrun = await campaignStatus(extra.runs, extra.id);
  assert.equal(overrun.state, "FAILED");
  assert.equal(overrun.budget.llm.actualTokens, 12);
  assert.equal(overrun.budget.llm.uncertain, 0);
});
test("Windows owned tree reads the OS CPU hard cap, hits committed memory limit and loses descendants on cancellation", {
  skip: process.platform !== "win32",
}, async (t) => {
  const python = spawnSync("python", ["-I", "-S", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).stdout.trim();
  const limits = { machineCpuPercent: 40, committedMemoryBytes: 192 * 1024 * 1024 };
  const { runs, id } = await fixture(t, { localWorkerLimits: limits });
  const marker = join(runs, "..", "worker-ready");
  const escaped = join(runs, "..", "descendant-survived");
  await queue(runs, id);
  const worker = `import ctypes as c, os, subprocess, sys, time
from ctypes import wintypes as w
class Rate(c.Structure):
    _fields_ = [('flags', w.DWORD), ('rate', w.DWORD)]
r=Rate()
assert c.windll.kernel32.QueryInformationJobObject(None,15,c.byref(r),c.sizeof(r),None)
assert r.flags == 5 and r.rate == 4000
try:
    data=bytearray(240*1024*1024)
except MemoryError:
    pass
else:
    raise RuntimeError("memory cap missing")
child=subprocess.Popen([sys.executable,"-I","-c","import sys,time; time.sleep(12); open(sys.argv[1],'w').close()",sys.argv[2]],creationflags=subprocess.DETACHED_PROCESS)
with open(sys.argv[1],"w") as f:
    f.write(str(child.pid))
time.sleep(20)`;
  await assert.rejects(
    runCampaign(runs, id, async () => assert.fail("external executor invoked")),
    /owned Windows Job Object/,
  );
  assert.equal((await campaignStatus(runs, id)).budget.runs, 0);
  const running = runCampaign(
    runs,
    id,
    isolatedArcExecutor(
      () => ({
        pythonExecutable: python,
        executable: python,
        args: ["-I", "-c", worker, marker, escaped],
        cwd: process.cwd(),
      }),
      async () => native(),
    ),
  );
  let pid;
  for (let i = 0; i < 750; i++) {
    try {
      pid = Number(await readFile(marker, "utf8"));
      if (pid) break;
    } catch {}
    await delay(20);
  }
  assert.ok(pid, JSON.stringify((await campaignStatus(runs, id)).jobs));
  await transitionCampaign(runs, id, "cancel");
  const stopped = await running;
  assert.equal(stopped.state, "CANCELLED");
  assert.equal(stopped.budget.capacity.nativeUncertain, 1);
  let alive = true;
  for (let i = 0; i < 100 && alive; i++) {
    try {
      process.kill(pid, 0);
      await delay(20);
    } catch (e) {
      assert.equal(e.code, "ESRCH");
      alive = false;
    }
  }
  assert.equal(alive, false);
  await assert.rejects(stat(escaped), { code: "ENOENT" });
});
test("early compound failure and legacy aggregate cannot credit a stage with negative usage", async (t) => {
  const { runs, id } = await fixture(t);
  const [entry] = await queue(runs, id);
  await runCampaign(runs, id, async () => native());
  for (const [passes, invocations, expected] of [
    [0, 0, [0, 0, 0]],
    [1, 1, [1, 0, 0]],
    [4, 2, [1, 3, 0]],
    [7, 5, [1, 3, 3]],
    [4, null, [1, 3, 3]],
  ]) {
    // Simulate previously persisted aggregate counters. No generation or holdout is executed.
    await arcDb(runs, (db) => {
      db.prepare(
        "UPDATE arc_job SET body=json_set(body,'$.kind','generation_cycle'),result=?,actual_passes=? WHERE id=?",
      ).run(JSON.stringify(invocations === null ? {} : { actualInvocations: invocations }), passes, entry.id);
      db.prepare("UPDATE arc_ledger SET actual_passes=? WHERE job_id=?").run(passes, entry.id);
    });
    const { screening, detailed, development, independent } = (await campaignStatus(runs, id)).budget
      .stagePasses;
    assert.deepEqual([screening, detailed, development, independent], [...expected, 0]);
  }
});
test("independent invocation and queue-iteration reserves constrain discovery separately", async (t) => {
  for (const [runsCap, iterationsCap, reserve, kind] of [
    [4, 9, { nativeInvocations: 3, queueIterations: 1 }, "validation"],
    [9, 1, { nativeInvocations: 3, queueIterations: 1 }, "screening"],
  ]) {
    const f = await fixture(t, {
      maxExperimentRuns: runsCap,
      maxIterations: iterationsCap,
      independentReserve: reserve,
    });
    await queue(f.runs, f.id, kind);
    const stop = await runCampaign(f.runs, f.id, async () => assert.fail("spent protected headroom"));
    assert.equal(stop.state, "BUDGET_EXHAUSTED");
    assert.equal(stop.budget.runs, 0);
    assert.equal(stop.budget.nonFinalUsage.nativeInvocations, 0);
  }
  const f = await fixture(t, {
    maxExperimentRuns: 4,
    maxIterations: 2,
    independentReserve: { nativeInvocations: 3, queueIterations: 1 },
  });
  await queue(f.runs, f.id, "screening", ["validation"]);
  const out = await runCampaign(f.runs, f.id, async (job) => {
    assert.equal(job.plan.kind, "screening");
    return native();
  });
  assert.deepEqual(out.budget.nonFinalUsage, { nativeInvocations: 1, queueIterations: 1 });
  assert.deepEqual(
    out.jobs.map((j) => j.state),
    ["COMPLETED", "QUEUED"],
  );
  await assert.rejects(
    createCampaign(f.runs, config({ independentReserve: { nativeInvocations: 4, queueIterations: 1 } })),
    /reserve exceeds/,
  );
});
