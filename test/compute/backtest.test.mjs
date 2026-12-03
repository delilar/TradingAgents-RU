// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { backtest } from "../../dist/compute/backtest.js";

const dates = Array.from({ length: 10 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`);
const base = (extra = {}) => ({
  dates,
  opens: [10, 10, 10, 10, 10, 10, 10, 10, 10, 10],
  closes: [8, 9, 10, 11, 12, 13, 14, 15, 16, 17],
  instrument_type: "share",
  price_basis: "as traded",
  strategy: { fast: 1, slow: 2 },
  initial_cash: 1000,
  lot_size: 1,
  commission_bps: 0,
  slippage_bps: 0,
  split_index: 6,
  ...extra,
});
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, `${a} != ${b}`);

test("completed close signals execute only next open, both segments reset cash and benchmark windows match", () => {
  const result = backtest(base());
  for (const name of ["training", "out_of_sample"]) {
    const { strategy, benchmark } = result[name];
    assert.equal(strategy.initial_cash, 1000);
    assert.equal(strategy.executions[0].date, strategy.from);
    assert.equal(strategy.executions[0].signal_date, dates[dates.indexOf(strategy.from) - 1]);
    assert.equal(strategy.executions[0].execution_price, 10);
    assert.equal(strategy.ending_quantity, 100);
    assert.equal(strategy.ending_cash, 0);
    assert.equal(strategy.from, benchmark.from);
    assert.equal(strategy.through, benchmark.through);
    assert.equal(strategy.ending_equity, benchmark.ending_equity);
  }
  assert.equal(result.training.strategy.ending_equity, 1300);
  assert.equal(result.out_of_sample.strategy.ending_equity, 1700);
  assert.equal(result.out_of_sample.strategy.closed_trades, 0);
  assert.equal(result.out_of_sample.strategy.unrealized_pnl, 700);
});

test("hand-computed two-sided slippage, commissions and lots exactly reconcile cashflows", () => {
  const result = backtest(
    base({ commission_bps: 100, slippage_bps: 100, lot_size: 10, liquidate_final: true }),
  );
  const s = result.training.strategy;
  const buy = 10 * 1.01,
    qty = 90,
    entry = qty * buy * 1.01;
  const exit = 13 * 0.99,
    proceeds = qty * exit * 0.99;
  near(s.ending_cash, 1000 - entry + proceeds);
  near(s.ending_equity, s.ending_cash);
  near(s.commissions, qty * buy * 0.01 + qty * exit * 0.01);
  near(s.slippage_cost, qty * (buy - 10) + qty * (13 - exit));
  near(s.realized_pnl, proceeds - entry);
  assert.equal(s.unrealized_pnl, 0);
  assert.equal(s.ending_quantity, 0);
  assert.equal(s.closed_trades, 1);
  assert.equal(s.executions[1].reason, "terminal_liquidation");
  assert.equal(s.executions[1].signal_date, null);
});

test("a bearish close exits next open, not the close that generated its signal", () => {
  const result = backtest(
    base({ closes: [8, 9, 10, 4, 3, 2, 1, 2, 3, 4], opens: [10, 10, 10, 10, 20, 10, 10, 10, 10, 10] }),
  );
  const orders = result.training.strategy.executions;
  assert.deepEqual(
    orders.map((o) => [o.side, o.date, o.execution_price]),
    [
      ["buy", dates[2], 10],
      ["sell", dates[4], 20],
    ],
  );
  assert.equal(result.training.strategy.ending_equity, 2000);
});

test("future OOS prices cannot change training or earlier OOS orders/equity", () => {
  const first = backtest(base());
  const changed = base();
  changed.opens = [...changed.opens];
  changed.closes = [...changed.closes];
  changed.opens[9] = 900;
  changed.closes[9] = 1000;
  const second = backtest(changed);
  assert.deepEqual(second.training, first.training);
  assert.deepEqual(second.out_of_sample.strategy.executions, first.out_of_sample.strategy.executions);
  assert.deepEqual(
    second.out_of_sample.strategy.equity.slice(0, -1),
    first.out_of_sample.strategy.equity.slice(0, -1),
  );
});

test("unaffordable lots leave cash intact, with no invented trades or metrics", () => {
  const s = backtest(base({ lot_size: 1000 })).out_of_sample.strategy;
  assert.equal(s.ending_equity, 1000);
  assert.equal(s.ending_quantity, 0);
  assert.equal(s.executions.length, 0);
  assert.equal(s.max_drawdown_pct, 0);
  assert.equal(s.total_return_pct, 0);
});

test("benchmark cannot time a later entry after its declared initial open was unaffordable", () => {
  const opens = [...base().opens];
  opens[6] = 2000;
  const result = backtest(base({ opens }));
  assert.equal(result.out_of_sample.benchmark.executions.length, 0);
  assert.equal(result.out_of_sample.benchmark.ending_equity, 1000);
  assert.equal(result.out_of_sample.strategy.executions[0].date, dates[7]);
});

test("drawdown starts from initial capital and costs affect benchmark identically", () => {
  const r = backtest(base({ closes: [8, 9, 10, 5, 4, 3, 2, 3, 4, 5], commission_bps: 50 }));
  assert.ok(r.training.strategy.max_drawdown_pct > 0);
  assert.equal(r.training.strategy.executions[0].quantity, r.training.benchmark.executions[0].quantity);
  assert.equal(r.training.strategy.executions[0].commission, r.training.benchmark.executions[0].commission);
});

test("reject missing, unsorted, repeated, invalid-date and incompatible-unit data", () => {
  for (const patch of [
    { opens: [null, ...base().opens.slice(1)] },
    { closes: [NaN, ...base().closes.slice(1)] },
    { dates: [dates[0], dates[0], ...dates.slice(2)] },
    { dates: ["2026-02-30", ...dates.slice(1)] },
    { opens: [] },
    { price_basis: "percent_of_nominal" },
    { instrument_type: "bond" },
    { instrument_type: "future" },
    { strategy: { fast: 3, slow: 2 } },
    { split_index: 3 },
    { split_index: 9 },
    { commission_bps: -1 },
    { slippage_bps: 10000 },
    { initial_cash: Infinity },
    { lot_size: 0 },
    { highs: Array(10).fill(1) },
    { volumes: Array(10).fill(-1) },
  ])
    assert.throws(() => backtest(base(patch)));
});

test("cancellation aborts without a partial performance result", () => {
  const controller = new AbortController();
  controller.abort();
  assert.throws(() => backtest(base(), controller.signal), { name: "AbortError" });
});

test("adjusted prices and index hypothetical assumptions remain explicit", () => {
  const r = backtest(base({ price_basis: "split_dividend_adjusted", instrument_type: "index" }));
  assert.equal(r.price_basis, "split_dividend_adjusted");
  assert.ok(r.assumptions.some((s) => s.includes("not a claim the index itself is directly tradable")));
  assert.ok(r.assumptions.some((s) => s.includes("No annualization")));
});
