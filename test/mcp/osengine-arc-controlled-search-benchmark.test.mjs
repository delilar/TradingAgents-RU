import assert from "node:assert/strict";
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

test("E/F four-arm benchmark is isolated, deterministic, bounded, prior-only and explicitly TEST_ONLY", async () => {
  const report = await runControlledSearchBenchmark();
  const replay = JSON.parse(
    await readFile(new URL("../../docs/evidence/arc-controlled-search-ef-v1.json", import.meta.url), "utf8"),
  );
  assert.equal(report.protocol, "TEST_ONLY_ARC_EF_V1");
  assert.equal(report.classification, "TEST_ONLY_NOT_NATIVE_NOT_REAL_LLM");
  assert.equal(report.resultHash, replay.resultHash, "replay must preserve all scientific/fixture evidence");
  assert.equal(report.independentTrialCount, null);
  assert.equal(report.permitsAdmission, false);
  assert.equal(report.permitsLiveTrading, false);
  assert.equal(report.results.length, 12);
  assert.equal(report.candidates.length, 8);

  for (const task of report.results) {
    const [grid, random, arc, controlled] = task.outcomes;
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
