// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  calculateNetBenchmark,
  finalBenchmarkPolicy,
} from "../../dist/integrations/osengine/final-benchmark.js";
import { finalEvidence } from "../../dist/integrations/osengine/final-policy.js";

// TEST_ONLY synthetic marks/receipts. Digest strings below stand in for independently verified archives.
const policy = {
  schema_version: 1,
  kind: "BUY_AND_HOLD",
  currency: "RUB",
  capital_fraction: 1,
  lot_size: 10,
  commission_fraction: 0.01,
  slippage_steps: 2,
  tick_size: 0.5,
  entry: "FIRST_AVAILABLE_MARK",
  terminal: "MARK_TO_MARKET",
  dividend_policy: "NET_CASH_AND_VERIFIED_RECEIVABLES",
};
const cashPolicy = { schema_version: 1, kind: "CASH", currency: "RUB", interest: "NONE" };
const bounds = { from: "2024-01-02", to: "2024-01-04", cutoff: "2024-01-04T20:00:00Z" };
const times = ["2024-01-02T18:00:00Z", "2024-01-03T18:00:00Z", "2024-01-04T18:00:00Z"];
const source = "a".repeat(64);
const event = (overrides = {}) => ({
  id: "cash-1",
  entitlement_at: "2024-01-03T12:00:00Z",
  available_at: "2024-01-02T12:00:00Z",
  payment_at: "2024-01-04T12:00:00Z",
  net_per_share: 2,
  ...overrides,
});
function fixture(overrides = {}) {
  return {
    ...bounds,
    symbol: "SBER",
    capital: 1300,
    quantity_unit: "SHARES",
    price_currency: "RUB",
    price_basis: "RAW_UNADJUSTED",
    marks: times.map((time, i) => ({ time, available_at: time, prices: { SBER: [100, 105, 110][i] } })),
    strategy_points: times.map((time, i) => ({ time, equity: [1310, 1400, 1500][i] })),
    calendar: { ...bounds, status: "VERIFIED", source_ref: source, expected_times: times.slice() },
    corporate_actions: {
      ...bounds,
      symbol: "SBER",
      status: "COMPLETE",
      source_ref: source,
      non_dividend_actions: "NONE",
      dividends: [],
    },
    ...overrides,
  };
}
const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test("TEST_ONLY net benchmark includes lot rounding, entry fee and slip once; no fictional exit fee", () => {
  const result = calculateNetBenchmark(policy, fixture());
  assert.equal(result.status, "COMPUTED");
  assert.equal(result.details.modeled_entry.quantity, 10);
  near(result.details.modeled_entry.fee, 10.1);
  near(result.details.entry_slippage, 10);
  near(result.details.points[0].equity, 1279.9);
  near(result.details.points.at(-1).cash, 279.9);
  near(result.details.points.at(-1).market_value, 1100);
  near(result.details.points.at(-1).equity, 1379.9);
  near(result.benchmark.net_return, 1379.9 / 1300 - 1);
  near(result.details.excess_return, 1500 / 1300 - 1379.9 / 1300);
  assert.deepEqual(finalEvidence.shape.benchmark.parse(result.benchmark), result.benchmark);
  assert.deepEqual(
    [
      result.benchmark.matched_periods,
      result.benchmark.includes_costs_and_cash,
      result.benchmark.dividends_verified,
    ],
    [true, true, true],
  );
});

test("a fixed budget which cannot cover a complete lot plus entry fee remains cash", () => {
  const result = calculateNetBenchmark(
    { ...policy, commission_fraction: 0.001, slippage_steps: 0 },
    fixture({ capital: 1000 }),
  );
  assert.equal(result.status, "COMPUTED");
  assert.equal(result.details.modeled_entry, null);
  assert.equal(result.benchmark.net_return, 0);
  assert.equal(result.details.points.at(-1).cash, 1000);
  const partial = calculateNetBenchmark({ ...policy, capital_fraction: 0.5 }, fixture({ capital: 3000 }));
  assert.equal(partial.details.modeled_entry.quantity, 10);
  near(partial.details.points.at(-1).cash, 1979.9);
});

test("net dividends count in receivables until payment and then in cash exactly once, not reinvested", () => {
  const input = fixture();
  input.corporate_actions.dividends = [
    event(),
    event({ id: "pending", net_per_share: 3, payment_at: "2024-01-26T12:00:00Z" }),
    event({ id: "owned-too-late", entitlement_at: times[0], net_per_share: 99 }),
  ];
  const result = calculateNetBenchmark(policy, input);
  assert.equal(result.status, "COMPUTED");
  const [first, middle, last] = result.details.points;
  near(first.dividend_receivable, 0);
  near(middle.dividend_receivable, 50);
  near(middle.cash, 279.9);
  near(last.dividend_receivable, 30);
  near(last.cash, 299.9);
  near(last.equity, 1429.9);
  near(result.benchmark.net_return, 1429.9 / 1300 - 1);
  assert.equal(result.benchmark.dividends_verified, true);
});

test("unknown dividends/corporate coverage remain provisional, not a verified zero", () => {
  for (const corporate of [
    null,
    { ...fixture().corporate_actions, status: "UNVERIFIED" },
    { ...fixture().corporate_actions, non_dividend_actions: "UNKNOWN" },
  ]) {
    const result = calculateNetBenchmark(policy, fixture({ corporate_actions: corporate }));
    assert.equal(result.status, "PROVISIONAL");
    assert.equal(result.benchmark.dividends_verified, false);
  }
  for (const dividend of [
    event({ net_per_share: null }),
    event({ payment_at: null }),
    event({ available_at: "2024-01-05T18:00:00Z" }),
    event({ entitlement_at: "2024-01-04T19:00:00Z", payment_at: "2024-01-08T18:00:00Z" }),
  ]) {
    const input = fixture();
    input.corporate_actions.dividends = [dividend];
    const result = calculateNetBenchmark(policy, input);
    assert.equal(result.status, "PROVISIONAL");
    assert.equal(result.benchmark.dividends_verified, false);
    near(result.details.points.at(-1).equity, 1379.9);
  }
});

test("CASH no-interest control requires actual aligned calendar but no holdings or dividend evidence", () => {
  const input = fixture({
    marks: [],
    quantity_unit: null,
    price_currency: null,
    price_basis: "UNKNOWN",
    corporate_actions: null,
  });
  const result = calculateNetBenchmark(cashPolicy, input);
  assert.equal(result.status, "COMPUTED");
  assert.deepEqual(result.benchmark, {
    net_return: 0,
    matched_periods: true,
    includes_costs_and_cash: true,
    dividends_verified: true,
  });
  const provisional = calculateNetBenchmark(cashPolicy, { ...input, calendar: null });
  assert.equal(provisional.status, "PROVISIONAL");
  assert.equal(provisional.benchmark.matched_periods, false);
});

test("no shifted terminal, missing interim observation, or unavailable price may qualify", () => {
  const missing = fixture();
  missing.marks.pop();
  assert.equal(calculateNetBenchmark(policy, missing).benchmark, null);
  const incomplete = fixture();
  incomplete.strategy_points[1].equity = null;
  assert.equal(calculateNetBenchmark(policy, incomplete).status, "NOT_APPLICABLE");
  const future = fixture();
  future.marks[2].available_at = "2024-01-04T19:00:00Z";
  assert.equal(calculateNetBenchmark(policy, future).benchmark, null);
  const extra = fixture();
  extra.marks.push({
    time: "2024-01-05T18:00:00Z",
    available_at: "2024-01-05T18:00:00Z",
    prices: { SBER: 500 },
  });
  const result = calculateNetBenchmark(policy, extra);
  assert.equal(result.status, "COMPUTED");
  near(result.details.points.at(-1).equity, 1379.9);
  const missingCalendarMark = fixture();
  missingCalendarMark.calendar.expected_times = times.slice(1);
  assert.equal(calculateNetBenchmark(policy, missingCalendarMark).benchmark, null);
  const wrongCalendar = fixture();
  wrongCalendar.calendar.cutoff = "2024-01-04T19:00:00Z";
  assert.equal(calculateNetBenchmark(policy, wrongCalendar).status, "INVALID_EVIDENCE");
});

test("unsupported units, adjusted prices, corporate actions, and contradictory data do not qualify", () => {
  for (const overrides of [
    { quantity_unit: null },
    { price_currency: null },
    { price_basis: "UNKNOWN" },
    { price_basis: "ADJUSTED" },
  ]) {
    assert.equal(calculateNetBenchmark(policy, fixture(overrides)).benchmark, null);
  }
  const split = fixture();
  split.corporate_actions.non_dividend_actions = "PRESENT";
  assert.equal(calculateNetBenchmark(policy, split).benchmark, null);
  const duplicate = fixture();
  duplicate.corporate_actions.dividends = [event(), event()];
  assert.equal(calculateNetBenchmark(policy, duplicate).status, "INVALID_EVIDENCE");
  const inconsistent = fixture();
  inconsistent.corporate_actions.symbol = "GAZP";
  assert.equal(calculateNetBenchmark(policy, inconsistent).status, "INVALID_EVIDENCE");
  const mark = fixture();
  mark.marks[1].prices = {};
  assert.equal(calculateNetBenchmark(policy, mark).benchmark, null);
});

test("policy version and explicit cost/entry/terminal choices are required and strictly frozen", () => {
  assert.ok(finalBenchmarkPolicy.safeParse(policy).success);
  for (const malformed of [
    { ...policy, commission_fraction: undefined },
    { ...policy, tick_size: 0 },
    { ...policy, schema_version: 2 },
    { ...policy, terminal: "EXIT_SALE" },
    { ...policy, extra: true },
  ]) {
    assert.equal(finalBenchmarkPolicy.safeParse(malformed).success, false);
    assert.equal(calculateNetBenchmark(malformed, fixture()).benchmark, null);
  }
});
