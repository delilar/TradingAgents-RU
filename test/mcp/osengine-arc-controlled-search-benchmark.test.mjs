import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const built = process.env.ARC_BENCHMARK_DIST
  ? pathToFileURL(
      resolve(process.env.ARC_BENCHMARK_DIST, "integrations/osengine/arc-controlled-search-benchmark.js"),
    )
  : new URL("../../dist/integrations/osengine/arc-controlled-search-benchmark.js", import.meta.url);
const { runControlledSearchBenchmark } = await import(built);
const { arcFingerprint } = await import(new URL("./arc-fingerprint.js", built));
const digest = (value) => `sha256:${arcFingerprint(value)}`;

// Reconstruct the envelope rather than trusting the stored resultHash or a
// production helper which might repeat the same omission as the writer.
function canonical(report) {
  const { resultHash: _hash, runtime: _runtime, elapsedMs: _elapsed, results, summary, ...metadata } = report;
  return {
    ...metadata,
    results: results.map(({ outcomes, ...task }) => ({
      ...task,
      outcomes: outcomes.map(({ elapsedMs: _elapsed, ...outcome }) => outcome),
    })),
    summary: summary.map(({ elapsedMs: _elapsed, ...row }) => row),
  };
}

function verifyObservation(observation, task) {
  const raw = task.corpus.find((row) => row.candidate === observation.candidate)[observation.window];
  assert.deepEqual(
    observation.returns,
    raw.map((r) => r - observation.cost),
  );
  let equity = 1,
    profit = 0,
    loss = 0;
  for (const r of observation.returns) {
    const pnl = equity * r;
    profit += Math.max(0, pnl);
    loss += Math.max(0, -pnl);
    equity *= 1 + r;
  }
  assert.equal(observation.gross_positive_cash_pnl, profit);
  assert.equal(observation.gross_negative_cash_pnl_absolute, loss);
  assert.equal(observation.profit_factor, loss === 0 ? null : profit / loss);
  assert.equal(observation.net_profit, equity - 1);
  assert.ok(Math.abs(profit - loss - observation.net_profit) < 1e-12);
}

test("E/F four-arm benchmark is isolated, deterministic, bounded, prior-only and explicitly TEST_ONLY", async () => {
  const report = await runControlledSearchBenchmark();
  const bytes = await readFile(
    new URL("../../docs/evidence/arc-controlled-search-ef-v2.json", import.meta.url),
  );
  const replay = JSON.parse(bytes.toString("utf8"));
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    "394d236c03090cc15d9912e4ab6f50de2fe58757eb07fc8d91883337a8fdfa33",
  );
  assert.equal(report.protocol, "TEST_ONLY_ARC_EF_V2");
  assert.equal(report.classification, "TEST_ONLY_NOT_NATIVE_NOT_REAL_LLM");
  assert.equal(report.resultHash, replay.resultHash, "replay must preserve all scientific/fixture evidence");
  assert.equal(digest(canonical(report)), report.resultHash);
  assert.equal(digest(canonical(replay)), replay.resultHash, "verify full archived content");
  assert.deepEqual(
    canonical(report),
    canonical(replay),
    "archive is the same scientific evidence, not just a matching stored string",
  );
  for (const task of replay.results) {
    assert.equal(
      digest({
        specification: replay.specification,
        task: task.task,
        candidates: replay.candidates,
        corpus: task.corpus,
      }),
      task.datasetFingerprint,
    );
  }
  assert.equal(report.independentTrialCount, null);
  assert.equal(report.permitsAdmission, false);
  assert.equal(report.permitsLiveTrading, false);
  assert.equal(report.results.length, 12);
  assert.equal(report.candidates.length, 8);

  for (const task of report.results) {
    const [grid, random, arc, controlled] = task.outcomes;
    assert.equal(task.corpus.length, 8);
    assert.equal(
      digest({
        specification: report.specification,
        task: task.task,
        candidates: report.candidates,
        corpus: task.corpus,
      }),
      task.datasetFingerprint,
    );
    for (const row of task.corpus) {
      assert.equal(row.prior.length, 128);
      assert.equal(row.discovery.length, task.task.regime === "TRADE_SCARCITY" ? 32 : 128);
      assert.equal(row.development.length, 128);
    }
    for (const prior of task.prior) verifyObservation(prior, task);
    assert.equal(task.prior.length, 8);
    assert.ok(task.prior.every((observation) => observation.window === "prior"));
    assert.deepEqual(
      task.outcomes.map((o) => o.arm),
      ["GRID", "RANDOM", "ARC_DETERMINISTIC", "ARC_LLM_CONTROLLED"],
    );
    assert.deepEqual(
      grid.observations.map((o) => o.candidate),
      [0, 1, 2, 3, 4, 5, 6, 7],
    );
    assert.notDeepEqual(
      random.observations.map((o) => o.candidate),
      grid.observations.map((o) => o.candidate),
    );
    assert.equal(random.observations.length, 8);
    assert.equal(grid.selection, random.selection); // exhaustive baselines differ in anytime order, not final winner
    assert.equal(arc.observations[0].candidate, 0);
    const priorBest = [...task.prior].sort(
      (a, b) => b.net_profit - a.net_profit || a.candidate - b.candidate,
    )[0];
    assert.equal(controlled.proposal.anchor, priorBest.candidate);
    assert.equal(controlled.observations[0].candidate, controlled.proposal.anchor);
    assert.deepEqual(controlled.proposal.exposure, {
      window: "prior",
      ids: report.candidates.map((c) => c.evidenceId),
    });
    assert.equal(controlled.proposal.permitsExecution, false);
    assert.equal(controlled.proposal.permitsAdmission, false);
    assert.equal(controlled.proposal.receipt.providerRequestId, "TEST_ONLY_fixture_receipt");

    for (const outcome of task.outcomes) {
      assert.ok(outcome.observations.length >= 1 && outcome.observations.length <= 8);
      assert.equal(new Set(outcome.observations.map((o) => o.candidate)).size, outcome.observations.length);
      for (const obs of outcome.observations) {
        verifyObservation(obs, task);
        assert.deepEqual(
          obs,
          grid.observations[obs.candidate],
          "every arm uses identical fictional discovery trace",
        );
        assert.equal(obs.dsr.status, "NOT_APPLICABLE");
      }
      assert.ok(outcome.observations.every((o) => o.window === "discovery"));
      assert.equal(
        outcome.syntheticPasses,
        outcome.observations.length + (outcome.selection === null ? 0 : 2),
      );
      assert.equal(outcome.nativeInvocations, 0);
      assert.equal(
        outcome.fixtureLedgerInvocations,
        outcome === arc || outcome === controlled ? outcome.observations.length : 0,
      );
      assert.equal(outcome.paidProviderRequests, 0);
      assert.equal(outcome.paidProviderTokens, 0);
      assert.equal(outcome.paidProviderCostMicros, 0);
      assert.equal(outcome.llmRequests, outcome === controlled ? 1 : 0);
      assert.equal(outcome.simulatedCostMicros, outcome === controlled ? 340 : 0);
      assert.deepEqual(
        outcome.llmUsage,
        outcome === controlled
          ? { inputTokens: 120, outputTokens: 80, reasoningTokens: 20 }
          : { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
      );
      const winner = outcome.observations
        .filter((o) => o.eligible)
        .sort((a, b) => b.net_profit - a.net_profit || a.candidate - b.candidate)[0];
      assert.equal(outcome.selection, winner?.candidate ?? null);
      assert.equal(outcome.development?.candidate ?? null, outcome.selection);
      assert.equal(outcome.stress?.candidate ?? null, outcome.selection);
      if (outcome.selection === null) {
        assert.equal(outcome.development, null);
        assert.equal(outcome.stress, null);
      } else {
        verifyObservation(outcome.development, task);
        verifyObservation(outcome.stress, task);
        assert.equal(outcome.development.window, "development");
        assert.equal(outcome.stress.window, "development");
        assert.equal(outcome.development.dsr.status, "NOT_APPLICABLE");
        assert.ok(outcome.stress.net_profit < outcome.development.net_profit);
      }
      for (const checkpoint of outcome.anytime) {
        if (checkpoint.consumed > outcome.observations.length) assert.equal(checkpoint.bestEligibleNet, null);
      }
    }
    if (task.task.regime === "TRADE_SCARCITY") {
      assert.ok(task.outcomes.every((o) => o.selection === null));
      assert.ok(task.outcomes.every((o) => o.observations.every((o) => o.closed_trades === 32)));
    }
    if (task.task.regime === "REVERSAL") {
      assert.equal(grid.selection, 5);
      assert.equal(grid.development.eligible, false);
    }
  }
  assert.equal(
    report.summary.reduce((n, row) => n + row.controlledRequests, 0),
    12,
  );
  assert.equal(
    report.summary.reduce((n, row) => n + row.controlledTokens, 0),
    2640,
  );
  assert.equal(
    report.summary.reduce((n, row) => n + row.simulatedCostMicros, 0),
    4080,
  );
});
