import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  addHypothesis,
  arcConfig,
  campaignStatus,
  createCampaign,
  planCampaign,
} from "../../dist/integrations/osengine/arc-core.js";

const discoveryHash = `sha256:${"1".repeat(64)}`,
  developmentHash = `sha256:${"2".repeat(64)}`;
function config() {
  return {
    name: "TEST_ONLY pinned partitions",
    request: "Test independent frozen candle partitions",
    mode: "HYPOTHESIS_VALIDATION",
    market: "MOEX",
    instruments: ["SBER"],
    timeframes: ["Day"],
    protocol: {
      id: "frozen-partitions",
      version: 1,
      discovery: { from: "2021-01-01", to: "2022-12-31" },
      development: { from: "2023-01-01", to: "2023-12-31" },
      holdout: null,
      data_source: "TEST_ONLY",
      dataset_version: "collection-v1",
      engine_version: "fixture",
      dataset_pins: [
        {
          ticker: "SBER",
          timeframe: "Day",
          from: "2021-01-01",
          to: "2022-12-31",
          dataset_version: discoveryHash,
        },
        {
          ticker: "SBER",
          timeframe: "Day",
          from: "2023-01-01",
          to: "2023-12-31",
          dataset_version: developmentHash,
        },
      ],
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
      maxHypotheses: 4,
      maxExperimentRuns: 4,
      maxBacktestPasses: 8,
      maxIterations: 4,
      maxWallTimeHours: 1,
      maxHypothesisDepth: 2,
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}
const hypothesis = {
  title: "Reviewed momentum",
  family: "momentum",
  mechanism: "Persistence may survive execution costs",
  features: ["EMA"],
  entryRule: "cross above",
  exitRule: "cross below",
  falsification: "No independent advantage after costs",
  requiredData: ["OHLCV"],
  author: "TEST_ONLY",
  modelVersion: null,
  promptVersion: null,
  sources: [],
  evidence: "USER_HYPOTHESIS",
};
function plan(hypothesisId, validation = false) {
  return {
    hypothesisId,
    kind: validation ? "validation" : "screening",
    strategy: "IntersectionOfTwoEma",
    strategyVersion: "fixture",
    ticker: "SBER",
    timeframe: "Day",
    from: validation ? "2023-01-01" : "2021-01-01",
    to: validation ? "2023-12-31" : "2022-12-31",
    datasetVersion: validation ? developmentHash : discoveryHash,
    engineVersion: "fixture",
    parameters: { fast: 5, slow: 20 },
    execution: {},
    commissionPercent: 0.05,
    slippageSteps: 1,
    estimatedPasses: validation ? 3 : 1,
    payload: {},
  };
}
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-partitions-"));
  try {
    await fn(join(folder, "runs"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

test("one campaign preregisters distinct exact discovery/development candle identities", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis);
    assert.equal((await planCampaign(runs, c.id, [plan(h.id), plan(h.id, true)])).length, 2);
    const saved = await campaignStatus(runs, c.id);
    assert.equal(saved.config.protocol.dataset_pins[0].dataset_version, discoveryHash);
    assert.equal(saved.config.protocol.dataset_pins[1].dataset_version, developmentHash);
  }));

test("pinned protocol refuses wrong dataset hash, unpinned subwindow and shifted interval", () =>
  fixture(async (runs) => {
    const c = await createCampaign(runs, config()),
      h = await addHypothesis(runs, c.id, hypothesis);
    await assert.rejects(
      planCampaign(runs, c.id, [{ ...plan(h.id, true), datasetVersion: discoveryHash }]),
      /frozen protocol/,
    );
    await assert.rejects(
      planCampaign(runs, c.id, [{ ...plan(h.id), from: "2021-01-02" }]),
      /frozen protocol/,
    );
    await assert.rejects(
      planCampaign(runs, c.id, [{ ...plan(h.id), datasetVersion: "collection-v1" }]),
      /frozen protocol/,
    );
    assert.equal((await campaignStatus(runs, c.id)).jobs.length, 0);
  }));

test("dataset pin schema rejects duplicate/overlapping intervals, malformed hashes and undeclared instruments", () => {
  const cfg = config();
  for (const p of [
    { ...cfg.protocol.dataset_pins[0] },
    { ...cfg.protocol.dataset_pins[0], from: "2021-02-01" },
    { ...cfg.protocol.dataset_pins[0], ticker: "GAZP" },
    { ...cfg.protocol.dataset_pins[0], dataset_version: "unknown" },
    { ...cfg.protocol.dataset_pins[0], from: "2025-01-01" },
  ]) {
    assert.equal(
      arcConfig.safeParse({
        ...cfg,
        protocol: { ...cfg.protocol, dataset_pins: [...cfg.protocol.dataset_pins, p] },
      }).success,
      false,
    );
  }
});

test("legacy single dataset protocol stays compatible when pins are absent", () =>
  fixture(async (runs) => {
    const cfg = config();
    delete cfg.protocol.dataset_pins;
    cfg.protocol.dataset_version = discoveryHash;
    const c = await createCampaign(runs, cfg),
      h = await addHypothesis(runs, c.id, hypothesis);
    assert.equal((await planCampaign(runs, c.id, [plan(h.id)])).length, 1);
  }));
