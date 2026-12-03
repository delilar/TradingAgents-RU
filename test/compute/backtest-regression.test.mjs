// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { backtest } from "../../dist/compute/backtest.js";

const input = (extra = {}) => ({
  dates: Array.from({ length: 12 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`),
  opens: Array(12).fill(1),
  closes: [1, 2, 3, 1, 1, 2, 3, 4, 5, 6, 7, 8],
  initial_cash: 1000,
  instrument_type: "share",
  price_basis: "as traded",
  strategy: { fast: 1, slow: 2 },
  lot_size: 1,
  commission_bps: 0,
  slippage_bps: 0,
  split_index: 9,
  ...extra,
});

test("reinvesting gains must not create quantities outside safe integer precision", () => {
  const opens = Array(12).fill(1);
  opens[4] = 1000;
  assert.throws(() => backtest(input({ initial_cash: 1e15, opens })), /precision|safe integer|quantity/i);
});

test("a finite ending value cannot produce an infinite return metric", () => {
  const closes = Array.from({ length: 12 }, (_, i) => (i + 1) * 1e-300);
  closes[11] = 1e300;
  assert.throws(
    () => backtest(input({ initial_cash: 1e-300, opens: Array(12).fill(1e-300), closes })),
    /overflow|finite|return/i,
  );
});

test("changing a future close cannot change preceding execution decisions or training", () => {
  const original = input();
  const changed = { ...original, closes: [...original.closes] };
  changed.closes[11] = 100;
  const a = backtest(original);
  const b = backtest(changed);
  assert.deepEqual(b.training, a.training);
  assert.deepEqual(b.out_of_sample.strategy.executions, a.out_of_sample.strategy.executions);
  assert.deepEqual(
    b.out_of_sample.strategy.equity.slice(0, -1),
    a.out_of_sample.strategy.equity.slice(0, -1),
  );
});

test("equity P&L reconciles realized and unrealized P&L after multiple round trips", () => {
  const result = backtest(input({ commission_bps: 10, slippage_bps: 20 }));
  for (const segment of [result.training, result.out_of_sample]) {
    for (const account of [segment.strategy, segment.benchmark]) {
      const difference = account.ending_equity - account.initial_cash;
      assert.ok(Math.abs(difference - account.realized_pnl - account.unrealized_pnl) < 1e-8);
      assert.ok(account.executions.every((order) => order.quantity > 0 && order.commission >= 0));
    }
  }
});
