// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES } from "../../dist/integrations/osengine/execution-model.js";
import {
  CONDITIONAL_TRACE_ENGINE_SHA256,
  verifyNativeConditionalPair,
} from "../../dist/integrations/osengine/native-conditional-evidence.js";

const model = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1",
  ticker = "SBER",
  symbol = "SBER.txt";
const day = (d) => `2030-01-0${d}T00:00:00`;
function archive(steps, run, traced = false, direction = "Buy", kind = "Profit", gap = "none") {
  const engine = traced ? CONDITIONAL_TRACE_ENGINE_SHA256 : VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES[0];
  const dataset = {
    ticker,
    name: symbol,
    source: "MoexDataServer",
    board: "TQBR",
    timeframe: "Day",
    sha256: "a".repeat(64),
    requested_from: "2030-01-01",
    requested_to: "2030-01-04",
  };
  const request = {
    spec: {
      ticker,
      from: dataset.requested_from,
      to: dataset.requested_to,
      timeframe: "Day",
      slippage_steps: steps,
      native_slippage_policy: model,
    },
    strategy: "IntersectionOfTwoEma",
    data: dataset,
  };
  const closeSide = direction === "Buy" ? "Sell" : "Buy",
    ref = 110,
    qty = 1;
  const candle =
    gap === "adverse"
      ? closeSide === "Sell"
        ? [100, 101, 99, 100, 100]
        : [120, 121, 119, 120, 100]
      : gap === "favorable"
        ? closeSide === "Sell"
          ? [120, 121, 119, 120, 100]
          : [100, 101, 99, 100, 100]
        : [110, 111, 109, 110, 100];
  const reference = gap === "adverse" ? candle[0] : ref;
  const orders = [],
    rows = [];
  for (const [i, leg, side, created, filled, p, condition, fPrice] of [
    [0, "open", direction, 1, 2, 100, false, 100 + (direction === "Buy" ? 1 : -1) * steps * 0.01],
    [1, "close", closeSide, 4, 4, ref, true, reference + (closeSide === "Buy" ? 1 : -1) * steps * 0.01],
  ]) {
    const base = {
      order_ref: `order-${i}`,
      position_ref: "pos",
      position_number_native: 1,
      order_number_user_native: i + 1,
      order_number_market_native: String(i),
      bot_name: `${run}tab0`,
      position_symbol: symbol,
      leg,
      side,
      price_step: 0.01,
      lot_size: 10,
      quantity_unit: "NATIVE_TESTER_LOTS",
    };
    orders.push({
      ...base,
      type_order: "Market",
      is_stop_or_profit: condition,
      state: "Done",
      price: p,
      time_create_native: day(created),
      requested_native_quantity: qty,
      executed_native_quantity: qty,
      security_type: "Stock",
      security_lot_size: 10,
    });
    rows.push({
      ...base,
      execution_id: `fill-${i}`,
      trade_number_native: String(i),
      trade_parent_order_native: String(i),
      trade_position_native: "1",
      symbol,
      price: fPrice,
      native_quantity: qty,
      time_native: day(filled),
    });
  }
  const config = {
    order_execution_type: "Intersection",
    candle_market_slippage_model: model,
    tester_data_type: "Candle",
    engine_sha256: engine,
    slippage_to_simple_order: steps,
    slippage_to_stop_order: steps,
    time_start: day(1),
    time_end: day(4),
  };
  const runReport = {
    tester_settings: config,
    robots: [
      {
        name: run,
        parameters: [],
        sources: [
          {
            security: symbol,
            timeframe: "Day",
            portfolio: "GodMode",
            commission_type: "Percent",
            commission_value: 0.05,
            position_support: { stop_is_on: false, profit_is_on: false },
          },
        ],
      },
    ],
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      orders_provenance: "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED",
      complete: true,
      issues: [],
      engine_sha256: engine,
      candle_market_slippage_model: model,
      tester_data_type: "Candle",
      orders,
      rows,
      cutoff_native: day(4),
      requested_end_native: day(4),
    },
  };
  const market = {
    ticker,
    timeframe: "Day",
    sha256: dataset.sha256,
    time_zone: "Europe/Moscow",
    timestamp_basis: "bar_start",
    candles: [100, 100, 105].map((v, i) => ({
      date: day(i + 1).split("T")[0],
      time: "000000",
      prices: [v, v, v, v, 100],
    })),
  };
  market.candles.push({ date: day(4).split("T")[0], time: "000000", prices: candle });
  const result = {
    run,
    request,
    dataset,
    market,
    report: runReport,
    provenance: {
      engine_version: `test+sha256:${engine}`,
      strategy_version: `sha256:${"b".repeat(64)}`,
      mcp_api_version: "V2",
    },
  };
  if (traced) {
    const above = (kind === "Profit" && direction === "Buy") || (kind === "Stop" && direction === "Sell");
    result.trace = {
      schema_version: 1,
      engine_sha256: engine,
      run,
      records: [
        {
          event_type: "CONDITIONAL_ACTIVATION",
          kind,
          tab: `${run}tab0`,
          position: 1,
          symbol,
          direction,
          time: day(4),
          activation: ref,
          requested_reference: ref,
          last_market_price: above ? candle[1] : candle[2],
        },
        {
          event_type: "CONDITIONAL_SUBMIT",
          tab: `${run}tab0`,
          position: 1,
          symbol,
          order_user: 2,
          side: closeSide,
          type: "Market",
          quantity: qty,
          submitted_reference: ref,
          time: day(4),
        },
        {
          event_type: "CONDITIONAL_CANDLE_MATCH",
          order_user: 2,
          order_market: "1",
          symbol,
          side: closeSide,
          type: "Market",
          quantity: qty,
          submitted_reference: ref,
          matching_reference: reference,
          stop_steps: steps,
          candle_time: day(4),
          candle_open: candle[0],
          candle_high: candle[1],
          candle_low: candle[2],
        },
      ],
    };
  }
  return result;
}
const run = (i) => `ta_${String(i).repeat(32)}`;
function pair(traced = false, direction = "Buy", kind = "Profit", gap = "none") {
  return {
    base: archive(0, run(1), traced, direction, kind, gap),
    stress: archive(3, run(2), traced, direction, kind, gap),
    extraSlippageSteps: 3,
  };
}
test("journal order Price supplies a matching reference, never upstream trigger", () => {
  const got = verifyNativeConditionalPair(pair(false));
  assert.equal(got.status, "OBSERVED_CONDITIONAL_PAIR");
  assert.equal(got.matched_fills, 1);
  assert.equal(got.matching_reference_verified, true);
  assert.equal(got.trigger_identity_verified, false);
  assert.equal(got.pairs[0].trigger_kind, "UNVERIFIED");
  assert.equal(got.exact_adverse_tick_count, 1);
  assert.equal(got.permits_admission, false);
});
test("independent native trace links both kinds and sides across gap/reference branches", () => {
  for (const direction of ["Buy", "Sell"])
    for (const kind of ["Stop", "Profit"])
      for (const gap of ["none", "adverse", "favorable"]) {
        // Actual upstream trigger must be reachable in its candle (preactivated native probe covers all matches).
        if ((gap === "adverse" && kind !== "Stop") || (gap === "favorable" && kind !== "Profit")) continue;
        const got = verifyNativeConditionalPair(pair(true, direction, kind, gap));
        assert.equal(got.status, "OBSERVED_CONDITIONAL_PAIR", got.reason);
        assert.equal(got.trigger_identity_verified, true);
        assert.equal(got.pairs[0].trigger_kind, kind);
        assert.equal(got.exact_adverse_tick_count, 1);
        assert.equal(got.baseline_gap_fallback_count, Number(gap === "adverse"));
        assert.equal(got.baseline_outside_ohlc_count, Number(gap === "favorable"));
        assert.equal(got.permits_admission, false);
      }
});
test("reject altered parent, fill, order price, source identity, and unmatched traces", () => {
  for (const mutator of [
    (p) => (p.stress.report.execution_export.rows[1].trade_parent_order_native = "unknown"),
    (p) => (p.stress.report.execution_export.rows[1].price += 0.01),
    (p) => (p.stress.report.execution_export.orders[1].price += 0.01),
    (p) => (p.stress.dataset.sha256 = "c".repeat(64)),
    (p) => delete p.stress.trace,
    (p) => p.stress.trace.records.push(p.stress.trace.records[0]),
    (p) => (p.stress.trace.records[2].matching_reference += 0.01),
    (p) => p.stress.trace.records[1].order_user++,
    (p) => (p.stress.trace.records[0].last_market_price = 1),
    (p) => (p.stress.trace.records[0].activation += 1),
  ]) {
    const input = pair(true);
    mutator(input);
    const got = verifyNativeConditionalPair(input);
    assert.equal(got.status, "NOT_APPLICABLE");
    assert.equal(got.trigger_identity_verified, false);
    assert.equal(got.matched_fills, 0);
  }
});
