import assert from "node:assert/strict";
import test from "node:test";
import {
  collectParameterEvidence,
  PARAMETER_EVIDENCE_POLICY,
} from "../../dist/integrations/osengine/parameter-evidence.js";

import { parameterFixture as fixture } from "./helpers/final-v4-fixtures.mjs";

// TEST_ONLY archive artifacts, built in memory.
test("TEST_ONLY last development IS phase contains every axis neighbour, including losing eligible rows", () => {
  const result = collectParameterEvidence(fixture());
  assert.equal(result.status, "COMPLETE");
  assert.equal(result.policy, PARAMETER_EVIDENCE_POLICY);
  assert.equal(result.basis, "NATIVE_OPTIMIZER_SUMMARY_NOT_MTM");
  assert.deepEqual(result.parameter_neighbour_returns, [-0.01, 0.01, 0.01, 0.01]);
  assert.deepEqual(
    result.neighbours.map((n) => [n.fast, n.slow]),
    [
      [8, 32],
      [12, 32],
      [10, 30],
      [10, 34],
    ],
  );
  assert.equal(result.bindings.phase.index, 2);
  assert.equal(result.omissions.length, 0);
  assert.equal(result.positive_fraction, 0.75);
});

test("TEST_ONLY boundary points enumerate admissible directions and omit outside frozen grid explicitly", () => {
  const result = collectParameterEvidence(fixture([8, 30]));
  assert.equal(result.status, "COMPLETE");
  assert.deepEqual(
    result.neighbours.map((n) => [n.fast, n.slow]),
    [
      [10, 30],
      [8, 32],
    ],
  );
  assert.deepEqual(
    result.omissions.map((n) => [n.direction, n.reason]),
    [
      ["FAST_DOWN", "OUTSIDE_FROZEN_GRID"],
      ["SLOW_DOWN", "OUTSIDE_FROZEN_GRID"],
    ],
  );
  assert.deepEqual(result.parameter_neighbour_returns, [0.01, -0.01]);
});

test("TEST_ONLY missing last IS point cannot be replaced with prior-phase or OOS values", () => {
  const x = fixture();
  const raw = x.optimizer.report;
  raw.fazes[2].reports.splice(1, 1);
  raw.reports_count--;
  const result = collectParameterEvidence(x);
  assert.equal(result.status, "INSUFFICIENT_DATA");
  assert.deepEqual(result.parameter_neighbour_returns, [null, null, null, null]);
  assert.equal(result.neighbours[0].reason, "MISSING_OR_PRUNED_FROM_IN_SAMPLE");
  assert.equal(result.neighbours[1].reason, "INCOMPLETE_NATIVE_GRID");
});

test("TEST_ONLY insufficient trades with false native eligible assertion remain null", () => {
  const x = fixture();
  x.optimizer.report.fazes[2].reports[1].positions_count = 1;
  const result = collectParameterEvidence(x);
  assert.equal(result.status, "INSUFFICIENT_DATA");
  assert.equal(result.neighbours[0].reason, "INSUFFICIENT_TRADES");
  assert.deepEqual(result.parameter_neighbour_returns, [null, 0.01, 0.01, 0.01]);
});

test("TEST_ONLY source, dataset version, native window, costs and selection conflicts are invalid", () => {
  for (const corrupt of [
    (x) => {
      x.optimizer.dataset.source = "OtherSource";
    },
    (x) => {
      x.optimizer.summary.data.sha256 = "f".repeat(64);
    },
    (x) => {
      x.optimizer.provenance.strategy_version = "sha256:" + "f".repeat(64);
    },
    (x) => {
      x.optimizer.report.fazes[2].time_start = "2026-04-03T00:00:00";
    },
    (x) => {
      x.optimizer.config.costs.commission_value = 0.01;
    },
    (x) => {
      x.optimizer.request.capital = 1;
    },
    (x) => {
      x.development.plan.to = x.selection.holdout_from;
    },
    (x) => {
      x.development.summary.frozen = { ...x.development.summary.frozen, fast: 12 };
    },
  ]) {
    const x = fixture();
    corrupt(x);
    const result = collectParameterEvidence(x);
    assert.equal(result.status, "INVALID_EXPERIMENT", JSON.stringify(result.reasons));
    assert.deepEqual(result.parameter_neighbour_returns, [null, null, null, null]);
  }
});

test("TEST_ONLY absent archive and partial native result remain insufficient", () => {
  for (const corrupt of [
    (x) => delete x.optimizer.provenance,
    (x) => delete x.optimizer.dataset,
    (x) => {
      x.optimizer.report.is_partial = true;
    },
  ]) {
    const x = fixture();
    corrupt(x);
    const result = collectParameterEvidence(x);
    assert.equal(result.status, "INSUFFICIENT_DATA");
    assert.deepEqual(result.parameter_neighbour_returns, [null, null, null, null]);
  }
});

test("TEST_ONLY native eligible claims do not override the archived optimizer filters", () => {
  const x = fixture();
  x.optimizer.request.filters.min_profit_factor = 1;
  x.optimizer.config.filters.filter_profit_factor_is_on = true;
  x.optimizer.config.filters.filter_profit_factor_value = 1;
  x.optimizer.report.fazes[2].reports[1].profit_factor = 0.5;
  const result = collectParameterEvidence(x);
  assert.equal(result.status, "INSUFFICIENT_DATA");
  assert.equal(result.neighbours[0].reason, "INELIGIBLE_OPTIMIZER_FILTER");
  assert.deepEqual(result.parameter_neighbour_returns, [null, 0.01, 0.01, 0.01]);
});
