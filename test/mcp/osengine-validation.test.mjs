import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decideValidation, realizedEquity, runValidation } from "../../dist/integrations/osengine/validation.js";
import { builtinCatalog } from "../../dist/agents/catalog.js";

test("validation agent is enabled only with its isolated tool and cannot invoke the optimizer", () => {
  assert.equal(builtinCatalog().agents.some(({ name }) => name === "validation"), false);
  const agent = builtinCatalog(["osengine_validate_ema", "osengine_optimize_ema"]).agents.find(({ name }) => name === "validation");
  assert.deepEqual(agent.tools, ["osengine_validate_ema"]);
});

test("validation computes a drawdown even when every closed position loses", () => {
  const result = realizedEquity({ cash_flows: [], positions: [
    { state: "Done", close_time: "2025-02-01T00:00:00", profit_abs: -10 },
    { state: "Done", close_time: "2025-03-01T00:00:00", profit_abs: -15 },
    { state: "Opening", close_time: "2025-03-01T00:00:00", profit_abs: 0, volume: 0, commission: 0 },
  ] }, 100, -25);
  assert.equal(result.reconciled, true);
  assert.equal(result.ignored_unfilled_orders, 1);
  assert.equal(result.drawdown_percent, 25);
  assert.deepEqual(result.monthly_net_pnl_rub, { "2025-02": -10, "2025-03": -15 });
  assert.equal(realizedEquity({ positions: [], cash_flows: [1] }, 100, 0).drawdown_percent, null);
});

test("validation requires independent evidence and emits all three verdicts", () => {
  const limits = { min_trades: 3, max_drawdown_percent: 2 };
  const equity = { reconciled: true, closed_trades: 4, drawdown_percent: 1 };
  const scenario = { status: "completed", equity, metrics: { net_profit: 10 } };
  const fold = { forward: { trades: 4, net_profit: 3 }, profitable_neighbours: 1 };
  const benchmark = { strategy_percent: 4, buy_hold_percent: 3, index_percent: 2 };
  assert.equal(decideValidation(limits, [scenario, scenario, scenario], [fold, fold], benchmark).verdict, "ACCEPT");
  assert.equal(decideValidation(limits, [scenario], [fold], benchmark).verdict, "NEEDS_MORE_TESTING");
  assert.equal(decideValidation(limits, [{ ...scenario, metrics: { net_profit: -1 } }], [], null).verdict, "REJECT");
});

test("validation rejects overlapping holdout dates before connecting to OsEngine", async () => {
  const root = await mkdtemp(join(tmpdir(), "ta-validation-"));
  const id = `opt_${"a".repeat(32)}`;
  try {
    await mkdir(join(root, id));
    await writeFile(join(root, id, "request.json"), JSON.stringify({ ticker: "SBER", from: "2024-01-01", to: "2024-12-31",
      fast: { start: 8, stop: 10, step: 2 }, slow: { start: 30, stop: 34, step: 4 },
      capital: 100000, commission_percent: 0.05, slippage_steps: 1 }));
    await assert.rejects(runValidation({}, { calibration_run: id, from: "2024-12-31", to: "2025-05-30",
      min_trades: 3, max_drawdown_percent: 0.25, commission_stress_multiplier: 2, extra_slippage_steps: 2 }, root), /entire calibration/);
  } finally { await rm(root, { recursive: true, force: true }); }
});
