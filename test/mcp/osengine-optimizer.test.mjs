import assert from "node:assert/strict";
import test from "node:test";
import { misuseOf } from "../../dist/cli/args.js";
import {
  normalizeOptimizerReport,
  optimizerGrid,
  optimizerInput,
  verifyOptimizerPhaseSchedule,
} from "../../dist/integrations/osengine/optimizer-report.js";

const input = {
  ticker: "SBER",
  from: "2026-05-01",
  to: "2026-11-30",
  capital: 100000,
  commission_percent: 0.05,
  slippage_steps: 1,
  fast: { start: 8, stop: 10, step: 2 },
  slow: { start: 30, stop: 30, step: 1 },
  filters: { min_trades: 3 },
};
const spec = optimizerInput.parse(input);

test("optimizer CLI validates command shape and caps aligned EMA grids", () => {
  assert.equal(misuseOf("osengine", ["optimize", "request.json"], {}), undefined);
  assert.match(misuseOf("osengine", ["optimize"], {}), /Usage:/);
  assert.equal(optimizerGrid(spec).passes, 4);
  assert.throws(() => optimizerInput.parse({ ...input, fast: { ...input.fast, stop: 9 } }), /integer step/);
  assert.throws(() => optimizerInput.parse({ ...input, slow: { start: 9, stop: 13, step: 1 } }), /shorter/);
  assert.throws(
    () =>
      optimizerGrid(
        optimizerInput.parse({
          ...input,
          fast: { start: 2, stop: 20, step: 1 },
          slow: { start: 21, stop: 40, step: 1 },
        }),
      ),
    /at most 120/,
  );
});

const phases = [
  { type: "InSample", time_start: "2026-05-01T00:00:00", time_end: "2026-10-11T00:00:00", days: 163 },
  { type: "OutOfSample", time_start: "2026-10-12T00:00:00", time_end: "2026-11-29T00:00:00", days: 49 },
];
function result(fast, trades, profit) {
  return {
    parameters: [
      { name: "fast EMA1 period", value: fast },
      { name: "slow EMA2 period", value: 30 },
      { name: "Regime", value: "OnlyLong" },
      { name: "Volume", value: 1 },
      { name: "Trade periods", type: "Button" },
    ],
    positions_count: trades,
    total_profit: profit,
    total_profit_percent: profit / 1000,
    max_draw_down: -0.03,
    profit_factor: 0.8,
    sharp_ratio: -1,
  };
}
const report = {
  is_partial: false,
  fazes_count: 2,
  reports_count: 3,
  fazes: [
    { ...phases[0], reports: [result(8, 2, 15), result(10, 5, -5)] },
    { ...phases[1], reports: [result(10, 1, -1)] },
  ],
};

test("optimizer verifies grid and holdout membership and ranks eligible candidates ahead of higher raw P&L", () => {
  const [training, forward] = normalizeOptimizerReport(report, spec, phases);
  assert.deepEqual(
    training.candidates.map(({ fast, eligible }) => [fast, eligible]),
    [
      [10, true],
      [8, false],
    ],
  );
  assert.deepEqual(
    forward.candidates.map(({ fast, eligible }) => [fast, eligible]),
    [[10, false]],
  );
  assert.throws(() => normalizeOptimizerReport({ ...report, is_partial: true }, spec, phases));
  const duplicate = structuredClone(report);
  duplicate.fazes[0].reports[1] = result(8, 4, -1);
  assert.throws(() => normalizeOptimizerReport(duplicate, spec, phases), /duplicate/);
  const missing = structuredClone(report);
  missing.fazes[0].reports.pop();
  missing.reports_count--;
  assert.throws(() => normalizeOptimizerReport(missing, spec, phases), /complete training grid/);
});

test("v2 full-grid collection retains zero-trade rows without promoting training-ineligible forward candidates", () => {
  const full = optimizerInput.parse({ ...input, report_contract: "full-grid-local-filter-v2" });
  const raw = {
    ...report,
    reports_count: 4,
    fazes: [
      { ...phases[0], reports: [result(8, 0, 0), result(10, 5, -5)] },
      { ...phases[1], reports: [result(8, 10, 100), result(10, 1, -1)] },
    ],
  };
  const [training, forward] = normalizeOptimizerReport(raw, full, phases);
  assert.equal(training.candidates.length, 2);
  assert.deepEqual(
    training.candidates.map(({ fast, eligible }) => [fast, eligible]),
    [
      [10, true],
      [8, false],
    ],
  );
  assert.deepEqual(
    forward.candidates.map(({ fast, eligible }) => [fast, eligible]),
    [
      [8, false],
      [10, false],
    ],
  );
  assert.throws(() => normalizeOptimizerReport(report, full, phases), /every training candidate/);
  assert.throws(() => normalizeOptimizerReport(raw, spec, phases), /unexpected or duplicate/);
});

test("v2 phase chronology refuses within-pair overlap, but preserves intended overlapping rolling training", () => {
  const v2 = optimizerInput.parse({
    ...input,
    report_contract: "full-grid-local-filter-v2",
    phases: { iterations: 2 },
  });
  const schedule = [
    { type: "InSample", time_start: "2026-05-01T00:00:00", time_end: "2026-07-31T00:00:00", days: 91 },
    { type: "OutOfSample", time_start: "2026-08-01T00:00:00", time_end: "2026-08-31T00:00:00", days: 30 },
    { type: "InSample", time_start: "2026-06-01T00:00:00", time_end: "2026-09-30T00:00:00", days: 121 },
    { type: "OutOfSample", time_start: "2026-10-01T00:00:00", time_end: "2026-11-30T00:00:00", days: 60 },
  ];
  assert.doesNotThrow(() => verifyOptimizerPhaseSchedule(v2, schedule));
  const bad = structuredClone(schedule);
  bad[1].time_start = "2026-07-15T00:00:00";
  assert.throws(() => verifyOptimizerPhaseSchedule(v2, bad), /overlaps or precedes/);
  const invalid = structuredClone(schedule);
  invalid[0].time_start = "2026-06-31T00:00:00";
  assert.throws(() => verifyOptimizerPhaseSchedule(v2, invalid), /invalid alternating/);
});
