import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { campaignStatus, createCampaign } from "../../dist/integrations/osengine/arc-core.js";
import { arcFingerprint } from "../../dist/integrations/osengine/arc-fingerprint.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import {
  listResearchRoleReports,
  runResearchRoleChatCompletion,
} from "../../dist/integrations/osengine/research-role-workflow.js";

const identity = {
  provider: "openai",
  model: "gpt-fixture",
  modelVersion: "gpt-fixture-2026-01-01",
};
const tariff = {
  ...identity,
  version: "fixture-tariff",
  currency: "USD",
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 2_000_000,
  reasoningMicrosPerMillion: 3_000_000,
};
const id = (n) => `ta_${String(n).padStart(32, "0")}`;
const request = {
  role: "generator",
  key: "one",
  ...identity,
  tariffVersion: tariff.version,
  evidenceIds: [id(1)],
  framingTokens: 64,
  maxOutputTokens: 800,
  maxReasoningTokens: 120,
  maxCombinedCompletionTokens: 100,
};
const valid = {
  summary: "An unconfirmed review of the selected synthetic observation",
  evidenceIds: [id(1)],
  proposals: [
    {
      mechanism: "The mean-reversion mechanism is a hypothesis for development review",
      refutation: "Development results don't survive costs",
      requiredData: ["OHLCV"],
      evidenceIds: [id(1)],
    },
  ],
};

function wire(value = valid, key = "wire-1") {
  return {
    object: "chat.completion",
    id: key,
    model: identity.modelVersion,
    service_tier: "default",
    choices: [
      {
        finish_reason: "stop",
        message: { role: "assistant", content: JSON.stringify(value), refusal: null },
      },
    ],
    usage: {
      prompt_tokens: 50,
      completion_tokens: 40,
      total_tokens: 90,
      prompt_tokens_details: { cached_tokens: 0 },
      completion_tokens_details: { reasoning_tokens: 20 },
    },
  };
}

async function fixture(t, budget = {}) {
  const dir = await mkdtemp(join(tmpdir(), "arc-structured-role-"));
  const runs = join(dir, "runs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await listExperiments(runs);
  const db = new DatabaseSync(join(dir, "experiments.sqlite"));
  const version = `sha256:${"b".repeat(64)}`;
  const strategy = "CountertrendBollinger";
  db.prepare("INSERT INTO strategy VALUES(?)").run(strategy);
  db.prepare("INSERT INTO strategy_version VALUES(?,?)").run(strategy, version);
  const insert = db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
  for (const [n, from, to] of [
    [1, "2020-01-01", "2020-12-31"],
    [2, "2030-01-01", "2030-12-31"],
  ]) {
    insert.run(
      id(n),
      "backtest",
      "completed",
      "2020-01-01T00:00:00Z",
      "SBER",
      "MOEX",
      strategy,
      version,
      null,
      null,
      from,
      to,
      "Day",
      '{"fast":10,"slow":2}',
      '{"net_profit":-1}',
      null,
      null,
    );
  }
  db.close();
  const c = await createCampaign(runs, {
    name: "TEST_ONLY structured role",
    request: "Private user text PRIVATE_REQUEST_NOT_SENT",
    mode: "STRATEGY_DISCOVERY",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "TEST_ONLY",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: { from: "2030-01-01", to: "2030-12-31" },
      data_source: "TEST_ONLY",
      dataset_version: `sha256:${"a".repeat(64)}`,
      engine_version: "TEST_ONLY",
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
      maxLlmRequests: 10,
      maxTokens: 100_000,
      maxApiCost: 1,
      llmTariffs: [tariff],
      ...budget,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  });
  return { runs, campaign: c.id };
}

test("all role transport requests use strict structured output, pinned model, actual usage and one settlement", async (t) => {
  const { runs, campaign } = await fixture(t);
  const roles = ["director", "market", "generator", "critic", "failure"];
  let invoked = 0;
  let firstBody;
  for (const role of roles) {
    const report = await runResearchRoleChatCompletion(
      runs,
      campaign,
      { ...request, role },
      async (body, signal) => {
        invoked++;
        firstBody ??= body;
        assert.equal(signal.aborted, false);
        assert.equal(body.model, identity.modelVersion);
        assert.equal(body.max_completion_tokens, 100);
        assert.equal(body.service_tier, "default");
        assert.equal(body.n, 1);
        assert.equal(body.stream, false);
        assert.equal(body.response_format.type, "json_schema");
        const schema = body.response_format.json_schema;
        assert.equal(schema.name, "arc_research_role_v1");
        assert.equal(schema.strict, true);
        assert.equal(schema.schema.additionalProperties, false);
        assert.equal(schema.schema.properties.proposals.items.additionalProperties, false);
        assert.deepEqual(schema.schema.required, ["summary", "evidenceIds", "proposals"]);
        assert.equal(JSON.parse(body.messages[0].content).role, role);
        assert.ok(body.messages[0].content.includes(id(1)));
        assert.ok(!body.messages[0].content.includes("PRIVATE_REQUEST_NOT_SENT"));
        assert.ok(!body.messages[0].content.includes(id(2)));
        return wire(valid, `wire-${role}`);
      },
    );
    assert.equal(report.status, "REVIEW_REQUIRED");
    assert.equal(report.accounting.receipt.providerRequestId, `wire-${role}`);
    assert.deepEqual(report.accounting.tariff, tariff);
    assert.equal(report.accounting.actual_cost_micros, 150); // 50*1 + 20*2 + 20*3
    assert.equal(report.accounting.actual_tokens, 90);
    assert.equal(report.permits_execution, false);
    assert.equal(report.permits_admission, false);
  }
  await assert.rejects(
    runResearchRoleChatCompletion(runs, campaign, request, async () => assert.fail()),
    /idempotency/,
  );
  await assert.rejects(
    runResearchRoleChatCompletion(
      runs,
      campaign,
      { ...request, key: "future", evidenceIds: [id(2)] },
      async () => assert.fail(),
    ),
    /unknown or protected/,
  );
  await assert.rejects(
    runResearchRoleChatCompletion(
      runs,
      campaign,
      { ...request, key: "wrong-tariff", tariffVersion: "changed" },
      async () => assert.fail(),
    ),
    /frozen model\/tariff/,
  );
  const c = await campaignStatus(runs, campaign);
  assert.equal(c.budget.llm.actualCostMicros, 750);
  assert.deepEqual(c.budget.llm.actualUsage, { inputTokens: 250, outputTokens: 100, reasoningTokens: 100 });
  assert.equal(c.jobs.length, 0);
  assert.equal(c.hypotheses.length, 0);
  assert.equal((await listResearchRoleReports(runs, campaign)).length, 5);
  assert.equal(invoked, 5);
  const expectedSchemaBytes = Buffer.byteLength(
    JSON.stringify({ response_format: firstBody.response_format }),
  );
  const first = c.budget.llm.calls.find((x) => x.key === "role:director:one");
  assert.equal(
    first.reservation.inputTokens,
    Buffer.byteLength(firstBody.messages[0].content) + request.framingTokens + expectedSchemaBytes,
  );
  // The same exact format is fingerprinted in the request; verify the durable hash, not only the wire.
  const db = new DatabaseSync(join(runs, "..", "experiments.sqlite"), { readOnly: true });
  try {
    const row = db
      .prepare("SELECT request_hash FROM arc_llm_ledger WHERE campaign_id=? AND request_key=?")
      .get(campaign, first.key);
    assert.equal(
      row.request_hash,
      arcFingerprint({
        key: first.key,
        ...identity,
        tariffVersion: tariff.version,
        prompt: firstBody.messages[0].content,
        framingTokens: request.framingTokens + expectedSchemaBytes,
        maxOutputTokens: request.maxOutputTokens,
        maxReasoningTokens: request.maxReasoningTokens,
        maxCombinedCompletionTokens: request.maxCombinedCompletionTokens,
        responseSchemaHash: `sha256:${arcFingerprint(firstBody.response_format)}`,
      }),
    );
  } finally {
    db.close();
  }
});

test("malformed, refused, truncated and hallucinated model outputs still settle actual usage but never pass review", async (t) => {
  const { runs, campaign } = await fixture(t);
  const variants = [
    {
      ...wire(valid, "invalid-json"),
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: "{broken!" } }],
    },
    {
      ...wire(valid, "refused"),
      choices: [{ finish_reason: "stop", message: { role: "assistant", content: null, refusal: "refused" } }],
    },
    {
      ...wire(valid, "length"),
      choices: [{ finish_reason: "length", message: { role: "assistant", content: JSON.stringify(valid) } }],
    },
    wire({ ...valid, evidenceIds: [id(999)] }, "invented"),
    wire({ ...valid, permits_execution: true }, "extra-property"),
    wire({ ...valid, summary: "short" }, "bounds"),
  ];
  for (const [index, response] of variants.entries()) {
    const report = await runResearchRoleChatCompletion(
      runs,
      campaign,
      { ...request, key: String(index) },
      async () => response,
    );
    assert.equal(report.status, "REJECTED_MODEL_OUTPUT");
    assert.equal(report.accounting.receipt.providerRequestId, response.id);
    assert.equal(report.accounting.actual_cost_micros, 150);
    assert.equal(report.permits_execution, false);
    assert.equal(report.permits_admission, false);
    assert.equal(report.content, undefined);
  }
  const c = await campaignStatus(runs, campaign);
  assert.equal(c.budget.llm.actualRequests, 6);
  assert.equal(c.budget.llm.actualCostMicros, 900);
  assert.equal(c.budget.llm.uncertain, 0);
  assert.equal(c.jobs.length, 0);
  assert.equal((await listResearchRoleReports(runs, campaign)).length, 6);
});

test("unsupported or incomplete accounting is uncertain; no fallback, zero cost settlement or role report", async (t) => {
  const variants = [
    { ...wire(), usage: undefined },
    { ...wire(), model: "unfrozen" },
    { ...wire(), service_tier: "priority" },
    { ...wire(), usage: { ...wire().usage, total_tokens: 91 } },
    { ...wire(), usage: { ...wire().usage, completion_tokens_details: {} } },
    { ...wire(), usage: { ...wire().usage, prompt_tokens_details: { cached_tokens: 2 } } },
  ];
  for (const response of variants) {
    const { runs, campaign } = await fixture(t);
    let invoked = 0;
    await assert.rejects(
      runResearchRoleChatCompletion(runs, campaign, request, async () => {
        invoked++;
        return response;
      }),
    );
    await assert.rejects(runResearchRoleChatCompletion(runs, campaign, request, async () => assert.fail()));
    const c = await campaignStatus(runs, campaign);
    assert.equal(invoked, 1);
    assert.equal(c.state, "PAUSED");
    assert.equal(c.budget.llm.actualRequests, 0);
    assert.equal(c.budget.llm.uncertain, 1);
    assert.ok(c.budget.llm.reservedCostMicros > 0);
    assert.equal(c.budget.llm.calls[0].receipt, null);
    assert.equal((await listResearchRoleReports(runs, campaign)).length, 0);
  }
});

test("provider ID cannot settle two role reservations; coherent overrun is settled but interpretation rejected", async (t) => {
  const a = await fixture(t);
  await runResearchRoleChatCompletion(a.runs, a.campaign, request, async () => wire());
  await assert.rejects(
    runResearchRoleChatCompletion(a.runs, a.campaign, { ...request, key: "another" }, async () => wire()),
    /Provider request ID/,
  );
  const duplicate = await campaignStatus(a.runs, a.campaign);
  assert.equal(duplicate.budget.llm.actualRequests, 1);
  assert.equal(duplicate.budget.llm.pending, 1);
  assert.equal((await listResearchRoleReports(a.runs, a.campaign)).length, 1);
  const b = await fixture(t);
  const report = await runResearchRoleChatCompletion(b.runs, b.campaign, request, async () => ({
    ...wire(),
    usage: { ...wire().usage, completion_tokens: 101, total_tokens: 151 },
  }));
  const overrun = await campaignStatus(b.runs, b.campaign);
  assert.equal(overrun.state, "FAILED");
  assert.equal(overrun.budget.llm.actualTokens, 151);
  assert.equal(overrun.budget.llm.uncertain, 0);
  assert.equal(report.status, "REJECTED_MODEL_OUTPUT");
  assert.equal(report.reason, "CAMPAIGN_NOT_DISPATCHABLE_AFTER_SETTLEMENT");
});

test("unsupported provider, missing conservative cap and schema reservation exhaustion never call transport", async (t) => {
  const a = await fixture(t);
  await assert.rejects(
    runResearchRoleChatCompletion(a.runs, a.campaign, { ...request, provider: "other" }, async () =>
      assert.fail(),
    ),
    /dated OpenAI/,
  );
  await assert.rejects(
    runResearchRoleChatCompletion(a.runs, a.campaign, { ...request, maxReasoningTokens: 0 }, async () =>
      assert.fail(),
    ),
    /combined cap/,
  );
  await assert.rejects(
    runResearchRoleChatCompletion(a.runs, a.campaign, { ...request, framingTokens: 0 }, async () =>
      assert.fail(),
    ),
    /framing allowance/,
  );
  assert.equal((await campaignStatus(a.runs, a.campaign)).budget.llm.requests, 0);
  const b = await fixture(t, { maxTokens: 100 });
  await assert.rejects(
    runResearchRoleChatCompletion(b.runs, b.campaign, request, async () => assert.fail()),
    /BUDGET_EXHAUSTED/,
  );
  assert.equal((await campaignStatus(b.runs, b.campaign)).budget.llm.requests, 0);
});
