import assert from "node:assert/strict";
import test from "node:test";
import {
  auditCandles,
  executionCost,
  financialMetrics,
  markToMarket,
  positionSize,
} from "../../dist/integrations/osengine/quant-foundation.js";
import {
  costStress,
  cscvPbo,
  deflatedSharpe,
  probabilisticSharpeFromMoments,
  stationaryBootstrap,
} from "../../dist/integrations/osengine/statistical-validation.js";

test("MtM separates realized fees and open gains; missing marks stay unavailable", () => {
  const r = markToMarket(
    1000,
    [
      { time: "2024-01-01", symbol: "S", quantity: 10, price: 10, fee: 1 },
      { time: "2024-01-02", symbol: "S", quantity: -4, price: 12, fee: 1 },
    ],
    [
      { time: "2024-01-01", prices: { S: 11 } },
      { time: "2024-01-02", prices: { S: 13 } },
    ],
    24,
  );
  assert.equal(r.realized_pnl, 6);
  assert.equal(r.unrealized_pnl, 18);
  assert.equal(r.net_pnl, 24);
  assert.equal(r.reconciled, true);
  assert.equal(
    markToMarket(
      1000,
      [{ time: "2024-01-01", symbol: "S", quantity: 1, price: 10, fee: 0 }],
      [{ time: "2024-01-02", prices: {} }],
    ).net_pnl,
    null,
  );
});
test("lot sizing obeys liquidity and capital; cost stress changes executable price", () => {
  assert.equal(
    positionSize({
      capital: 1000,
      price: 10,
      lot: 10,
      risk_fraction: 0.1,
      stop_distance: 1,
      max_capital_fraction: 0.5,
      available_volume: 1000,
      max_volume_fraction: 0.01,
    }).quantity,
    10,
  );
  assert.equal(
    executionCost({ quantity: 10, price: 100, commission_fraction: 0.001, slippage_steps: 2, tick_size: 0.1 })
      .fill_price,
    100.2,
  );
  assert.equal(costStress(1, 1, true).warning, "IDENTICAL_OUTCOME_REQUIRES_EXECUTION_RECONCILIATION");
});
test("financial metrics use marked daily drawdown and null undefined PF", () => {
  const r = financialMetrics([100, 120, 90, 110], 252, [10]);
  assert.equal(r.max_drawdown, 0.25);
  assert.equal(r.profit_factor, null);
  assert.equal(financialMetrics([100, null], 252).status, "NOT_APPLICABLE");
  assert.equal(auditCandles([], null, null).valid, false);
});
test("PSR reference normal moment z=1 gives Phi(1); zero benchmark equality is one half", () => {
  const r = probabilisticSharpeFromMoments(1, 0, 3, 0, 5);
  assert.equal(r.status, "COMPUTED");
  assert.ok(Math.abs(r.value - 0.8413447460685429) < 1e-6);
  assert.ok(Math.abs(probabilisticSharpeFromMoments(0.5, 0.5, 100, 0, 3).value - 0.5) < 1e-6);
  assert.equal(deflatedSharpe([-0.01, 0.01, 0.02], 0.1, null).status, "NOT_APPLICABLE");
});
test("stationary bootstrap reproducibility and constant mean reference; CSCV insufficient matrix", () => {
  const a = stationaryBootstrap([1, 1, 1, 1], 2, 100, 7);
  assert.deepEqual(a.mean_interval_95, [1, 1]);
  assert.deepEqual(a, stationaryBootstrap([1, 1, 1, 1], 2, 100, 7));
  assert.equal(
    cscvPbo([
      [1, 2],
      [2, 3],
    ]).status,
    "NOT_APPLICABLE",
  );
});

test("CSCV complete comparable matrix is bounded; DSR penalizes explicit multiple trials", () => {
  const matrix = Array.from({ length: 32 }, (_, i) => [
    Math.sin(i * 1.3) * 0.01 + 0.001,
    Math.cos(i * 0.7) * 0.02,
    Math.sin(i * 0.4) * 0.03 - 0.001,
  ]);
  const pbo = cscvPbo(matrix, 4);
  assert.equal(pbo.status, "COMPUTED");
  assert.ok(pbo.value >= 0 && pbo.value <= 1);
  const returns = matrix.map((r) => r[0]);
  const one = deflatedSharpe(returns, 0.01, 1),
    many = deflatedSharpe(returns, 0.01, 100);
  assert.equal(one.status, "COMPUTED");
  assert.equal(many.status, "COMPUTED");
  assert.ok(many.value < one.value);
});

test("timestamp offsets are compared as instants throughout candle and fill causality", () => {
  const candle = (time) => ({ time, open: 10, high: 10, low: 10, close: 10, volume: 1 });
  const audit = auditCandles(
    [candle("2024-01-01T09:00:00Z"), candle("2024-01-01T12:30:00+03:00")],
    ["2024-01-01T12:00:00+03:00", "2024-01-01T09:30:00Z"],
    true,
  );
  assert.equal(audit.valid, true);
  const unexpected = auditCandles(
    [candle("2024-01-01T09:00:00Z"), candle("2024-01-01T12:30:00+03:00")],
    ["2024-01-01T09:00:00Z"],
    true,
  );
  assert.equal(unexpected.valid, false);
  assert.deepEqual(unexpected.unexpected, ["2024-01-01T12:30:00+03:00"]);
  assert.equal(
    auditCandles(
      [candle("2024-01-01T09:00:00Z")],
      ["2024-01-01T09:00:00Z", "2024-01-01T12:00:00+03:00"],
      true,
    ).valid,
    false,
  );
  assert.equal(
    auditCandles([candle("2024-01-01T09:00:00Z"), candle("2024-01-01T12:00:00+03:00")], [], true).valid,
    false,
  );
  const result = markToMarket(
    100,
    [
      { time: "2024-01-01T10:30:00Z", symbol: "S", quantity: -1, price: 12, fee: 0 },
      { time: "2024-01-01T13:00:00+03:00", symbol: "S", quantity: 1, price: 10, fee: 0 },
    ],
    [
      { time: "2024-01-01T09:30:00Z", prices: { S: 10 } },
      { time: "2024-01-01T13:15:00+03:00", prices: { S: 11 } },
      { time: "2024-01-01T10:45:00Z", prices: { S: 12 } },
    ],
    2,
  );
  assert.deepEqual(
    result.points.map((p) => p.equity),
    [100, 101, 102],
  );
  assert.equal(result.reconciled, true);
  assert.throws(
    () =>
      markToMarket(
        100,
        [],
        [
          { time: "2024-01-01T09:00:00Z", prices: {} },
          { time: "2024-01-01T12:00:00+03:00", prices: {} },
        ],
      ),
    /strictly ordered/,
  );
});
