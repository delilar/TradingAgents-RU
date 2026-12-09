import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { campaignStatus, createCampaign } from "../../dist/integrations/osengine/arc-core.js";
import { runResearchLoop } from "../../dist/integrations/osengine/arc-loop.js";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import { researchMemory } from "../../dist/integrations/osengine/research-intelligence.js";
import {
  prepareResearchIntent,
  previewResearchIntent,
} from "../../dist/integrations/osengine/research-intent.js";
import {
  listResearchRoleReports,
  runResearchRole,
} from "../../dist/integrations/osengine/research-role-workflow.js";

const datasetVersion = `sha256:${"a".repeat(64)}`;
const sourceVersion = `sha256:${"b".repeat(64)}`;
const discovery = { from: "2021-01-01", to: "2022-12-31" };
const config = {
  name: "TEST_ONLY reviewed archive intent",
  request: "Исследуй EMA и Bollinger, проверь гипотезы",
  mode: "STRATEGY_DISCOVERY",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "TEST_ONLY",
    version: 1,
    discovery,
    development: { from: "2023-01-01", to: "2023-12-31" },
    holdout: null,
    data_source: "TEST_ONLY",
    dataset_version: datasetVersion,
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
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
};
const id = (n) => `ta_${String(n).padStart(32, "0")}`;

async function fixture(fn) {
  const dir = await mkdtemp(join(tmpdir(), "arc-intent-")),
    runs = join(dir, "runs");
  try {
    await listExperiments(runs);
    const db = new DatabaseSync(join(dir, "experiments.sqlite"));
    const rows = db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const name of ["IntersectionOfTwoEma", "CountertrendBollinger"]) {
      db.prepare("INSERT INTO strategy VALUES(?)").run(name);
      db.prepare("INSERT INTO strategy_version VALUES(?,?)").run(name, sourceVersion);
    }
    // Oldest Bollinger evidence is intentionally outside the old 100-row memory cap.
    const insert = (n, name, params, from, to, created, version = sourceVersion) =>
      rows.run(
        id(n),
        "backtest",
        "completed",
        created,
        "SBER",
        "MOEX",
        name,
        version,
        null,
        null,
        from,
        to,
        "Day",
        JSON.stringify(params),
        '{"net_profit":-1}',
        null,
        null,
      );
    insert(
      1,
      "CountertrendBollinger",
      { fast: 10, slow: 2 },
      "2020-01-01",
      "2020-12-31",
      "2020-01-01T00:00:00Z",
    );
    for (let i = 2; i <= 108; i++)
      insert(
        i,
        "IntersectionOfTwoEma",
        { fast: 10, slow: 20 },
        "2020-01-01",
        "2020-12-31",
        "2026-01-01T00:00:00Z",
      );
    // Exact prior discovery experiment cannot be proposed automatically; another observed axis is available.
    insert(
      109,
      "IntersectionOfTwoEma",
      { fast: 10, slow: 20 },
      discovery.from,
      discovery.to,
      "2026-02-01T00:00:00Z",
    );
    insert(
      110,
      "IntersectionOfTwoEma",
      { fast: 11, slow: 20 },
      "2020-01-01",
      "2020-12-31",
      "2020-02-01T00:00:00Z",
    );
    // Unsealed future evidence must not influence earlier research or a declared future holdout.
    insert(
      111,
      "IntersectionOfTwoEma",
      { fast: 12, slow: 20 },
      "2030-01-01",
      "2030-12-31",
      "2030-02-01T00:00:00Z",
    );
    const otherVersion = `sha256:${"c".repeat(64)}`;
    db.prepare("INSERT INTO strategy_version VALUES(?,?)").run("IntersectionOfTwoEma", otherVersion);
    insert(
      112,
      "IntersectionOfTwoEma",
      { fast: 12, slow: 20 },
      "2020-01-01",
      "2020-12-31",
      "2026-03-01T00:00:00Z",
      otherVersion,
    );
    db.close();
    const input = {
      capital: 100000,
      datasets: [
        { ticker: "SBER", timeframe: "Day", path: join(dir, "pinned.csv"), version: datasetVersion },
      ],
      source_versions: ["IntersectionOfTwoEma", "CountertrendBollinger"].map((strategy) => ({
        strategy,
        version: sourceVersion,
      })),
    };
    await fn(runs, input);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("intent director uses old archive memory, rejects duplicates and freezes only the reviewed preview", () =>
  fixture(async (runs, input) => {
    const campaign = await createCampaign(runs, config);
    const memory = await researchMemory(runs);
    assert.equal(memory.count, 112);
    assert.equal(memory.scan_truncated, false);
    const preview = await previewResearchIntent(runs, campaign.id, input);
    assert.equal(preview.status, "READY_FOR_OPERATOR_REVIEW");
    assert.equal(preview.loop.proposals.length, 2);
    assert.equal(preview.loop.proposals[0].plan.parameters.fast, 11);
    assert.equal(preview.loop.proposals[1].evidenceIds[0], id(1));
    assert.ok(preview.critic.some((d) => d.status === "ARCHIVED_DUPLICATE" && d.duplicate_of === id(109)));
    await assert.rejects(prepareResearchIntent(runs, campaign.id, input), /expected_preview_hash/);
    await assert.rejects(
      prepareResearchIntent(runs, campaign.id, { ...input, expected_preview_hash: "0".repeat(64) }),
      /preview changed/,
    );
    assert.equal((await campaignStatus(runs, campaign.id)).jobs.length, 0);
    const prepared = await prepareResearchIntent(runs, campaign.id, {
      ...input,
      expected_preview_hash: preview.preview_hash,
    });
    assert.equal(prepared.status, "FROZEN_REVIEWED_POOL");
    let executions = 0;
    const result = await runResearchLoop(runs, campaign.id, prepared.loop, async () => {
      executions++;
      return {
        experimentId: id(200 + executions),
        actualPasses: 1,
        verdict: "REJECT",
        findings: [{ metrics: { net_profit: -1, trades: 1 } }],
      };
    });
    assert.equal(executions, 2);
    assert.equal(result.campaign.hypotheses[1].parentId, result.campaign.hypotheses[0].id);
    assert.equal(result.campaign.state, "COMPLETED");
    assert.equal(result.campaign.budget.actualPasses, 2);
  }));

test("intent cannot guess data pins, override budget or plan a protected window", () =>
  fixture(async (runs, input) => {
    const c = await createCampaign(runs, config);
    await assert.rejects(
      previewResearchIntent(runs, c.id, { ...input, capital: 0 }),
      /Too small|greater than/,
    );
    await assert.rejects(
      previewResearchIntent(runs, c.id, {
        ...input,
        datasets: [{ ...input.datasets[0], version: sourceVersion }],
      }),
      /frozen campaign/,
    );
    // A fresh isolated window can be reserved; never examine its prices or generate a proposal for it.
    const protectedWindow = { from: "2031-01-01", to: "2031-12-31" };
    await recordDataExposure(runs, {
      campaign: "sealed",
      actor: "final",
      instrument: "SBER",
      ...protectedWindow,
      purpose: "SEALED_FINAL",
      evidence: "TEST_ONLY",
    });
    const cp = await createCampaign(runs, {
      ...config,
      protocol: {
        ...config.protocol,
        discovery: protectedWindow,
        development: { from: "2032-01-01", to: "2032-12-31" },
      },
    });
    const blocked = await previewResearchIntent(runs, cp.id, input);
    assert.equal(blocked.status, "NO_ELIGIBLE_PROPOSALS");
    assert.ok(blocked.critic.some((d) => d.status === "PROTECTED_WINDOW"));
    assert.equal((await campaignStatus(runs, cp.id)).jobs.length, 0);
  }));

test("research roles spend through the budget, disclose only selected archive evidence and cannot create jobs", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, {
      ...config,
      request: "Private user text PRIVATE_USER_INPUT not sent to role",
      protocol: { ...config.protocol, holdout: { from: "2030-01-01", to: "2030-12-31" } },
      budget: {
        ...config.budget,
        maxLlmRequests: 2,
        maxTokens: 50000,
        maxApiCost: 1,
        llmTariffs: [
          {
            provider: "TEST_ONLY",
            model: "role-stub",
            modelVersion: "v1",
            version: "tariff-v1",
            currency: "USD",
            inputMicrosPerMillion: 1000000,
            outputMicrosPerMillion: 2000000,
            reasoningMicrosPerMillion: 2000000,
          },
        ],
      },
    });
    const request = {
      role: "generator",
      key: "one",
      provider: "TEST_ONLY",
      model: "role-stub",
      modelVersion: "v1",
      tariffVersion: "tariff-v1",
      evidenceIds: [id(1)],
      framingTokens: 100,
      maxOutputTokens: 500,
      maxReasoningTokens: 100,
    };
    const usage = {
      inputTokens: 500,
      outputTokens: 100,
      reasoningTokens: 10,
      reasoningIncludedInOutput: true,
    };
    let invoked = 0;
    const adapter = async (prompt, context) => {
      invoked++;
      assert.equal(context.maxOutputTokens, 500);
      assert.ok(!prompt.includes("PRIVATE_USER_INPUT"));
      assert.ok(!prompt.includes(id(2)));
      assert.ok(prompt.includes(id(1)));
      return {
        providerRequestId: `stub-${invoked}`,
        provider: "TEST_ONLY",
        model: "role-stub",
        modelVersion: "v1",
        usage,
        value: {
          summary: "Unconfirmed model interpretation of the selected archive observation",
          evidenceIds: [id(1)],
          proposals: [
            {
              mechanism: "Prior band excursions could exhibit mean reversion after costs",
              refutation: "Development returns fail after documented costs",
              requiredData: ["OHLCV"],
              evidenceIds: [id(1)],
            },
          ],
        },
      };
    };
    const report = await runResearchRole(runs, c.id, request, adapter);
    assert.equal(report.status, "REVIEW_REQUIRED");
    assert.equal(report.classification, "LLM_ASSUMPTION");
    assert.equal(report.permits_execution, false);
    await assert.rejects(runResearchRole(runs, c.id, request, adapter), /idempotency/);
    await assert.rejects(
      runResearchRole(runs, c.id, { ...request, key: "unknown", evidenceIds: [id(999)] }, adapter),
      /unknown or protected/,
    );
    await assert.rejects(
      runResearchRole(runs, c.id, { ...request, key: "future", evidenceIds: [id(111)] }, adapter),
      /unknown or protected/,
    );
    await assert.rejects(
      runResearchRole(
        runs,
        c.id,
        { ...request, key: "unsettled-failure", role: "failure", evidenceIds: [id(109)] },
        adapter,
      ),
      /unknown or protected/,
    );
    assert.equal(invoked, 1);
    const hallucinated = await runResearchRole(
      runs,
      c.id,
      { ...request, key: "two", role: "critic" },
      async () => ({
        providerRequestId: "stub-two",
        provider: "TEST_ONLY",
        model: "role-stub",
        modelVersion: "v1",
        usage,
        value: { summary: "Invented evidence should not pass review", evidenceIds: [id(999)], proposals: [] },
      }),
    );
    assert.equal(hallucinated.status, "REJECTED_MODEL_OUTPUT");
    const status = await campaignStatus(runs, c.id);
    assert.equal(status.jobs.length, 0);
    assert.equal(status.hypotheses.length, 0);
    assert.equal(status.budget.llm.actualTokens, 1200);
    assert.equal(status.budget.llm.requests, 2);
    const reports = await listResearchRoleReports(runs, c.id);
    assert.deepEqual(
      reports.map((r) => r.report.status),
      ["REVIEW_REQUIRED", "REJECTED_MODEL_OUTPUT"],
    );
  }));

test("operator binds free-text goal and constraints to a frozen protocol and restricts the generated family", () =>
  fixture(async (runs, input) => {
    const request = "Evaluate exhaustion after price excursions; require fifty closed positions.";
    const c = await createCampaign(runs, { ...config, request });
    const interpretation = {
      goal_quote: "Evaluate exhaustion after price excursions",
      instruments: ["SBER"],
      timeframes: ["Day"],
      strategies: ["CountertrendBollinger"],
      constraints: [{ quote: "fifty closed positions", field: "min_closed_trades", value: 50 }],
    };
    const preview = await previewResearchIntent(runs, c.id, { ...input, interpretation });
    assert.equal(preview.director.interpretation_basis, "REVIEWED_BINDINGS_TO_FROZEN_PROTOCOL");
    assert.deepEqual(
      preview.generator.candidates.map((x) => x.strategy),
      ["CountertrendBollinger"],
    );
    assert.deepEqual(preview.director.evidence_ids, [id(1)]);
    const changed = structuredClone(interpretation);
    changed.constraints[0].value = 1;
    await assert.rejects(
      previewResearchIntent(runs, c.id, { ...input, interpretation: changed }),
      /frozen protocol/,
    );
    await assert.rejects(
      previewResearchIntent(runs, c.id, {
        ...input,
        interpretation: { ...interpretation, goal_quote: "not in the request" },
      }),
      /request quote/,
    );
  }));

test("contradictory explicit ticker, timeframe and drawdown block the frozen preview", () =>
  fixture(async (runs, input) => {
    const c = await createCampaign(runs, {
      ...config,
      request: "Research MOEX:LKOH hourly with drawdown <= 5% and at least 75 closed trades",
    });
    const preview = await previewResearchIntent(runs, c.id, input);
    assert.equal(preview.status, "REQUEST_SCOPE_REVIEW_REQUIRED");
    assert.equal(preview.loop, null);
    assert.equal(preview.director.unresolved.length, 4);
  }));
