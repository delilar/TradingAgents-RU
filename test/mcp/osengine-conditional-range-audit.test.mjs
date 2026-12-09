// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { explainConditionalRange } from "../../dist/integrations/osengine/conditional-range-audit.js";

const market = { open: 158.2, high: 159.6, low: 156.5, tick: 0.01 };

test("favorable-side submitted reference is retained below entire sell candle, independent of slippage", () => {
  const b = explainConditionalRange({
    ...market,
    side: "Sell",
    submitted: 154.28,
    fill: 154.28,
    stopSteps: 0,
  });
  const s = explainConditionalRange({
    ...market,
    side: "Sell",
    submitted: 154.31,
    fill: 154.28,
    stopSteps: 3,
  });
  assert.equal(b.native_branch, "RETAIN_SUBMITTED");
  assert.equal(b.fallback_condition, "HIGH_LT_REFERENCE");
  assert.equal(b.outside_reason, "SUBMITTED_REFERENCE_OUTSIDE_RETAINED");
  assert.equal(b.reference_location, "BELOW_LOW");
  assert.equal(b.expected_fill, s.expected_fill);
  assert.equal(s.outside_distance, 2.22);
});

test("strict native fallback sides and post-reference adverse slippage are distinguished", () => {
  const sell = explainConditionalRange({
    ...market,
    side: "Sell",
    submitted: 160,
    fill: 158.2,
    stopSteps: 0,
  });
  assert.equal(sell.native_branch, "OPEN_FALLBACK");
  assert.equal(sell.outside_reason, null);
  const buy = explainConditionalRange({ ...market, side: "Buy", submitted: 155, fill: 158.23, stopSteps: 3 });
  assert.equal(buy.native_branch, "OPEN_FALLBACK");
  const favorableBuy = explainConditionalRange({
    ...market,
    side: "Buy",
    submitted: 160,
    fill: 160,
    stopSteps: 0,
  });
  assert.equal(favorableBuy.native_branch, "RETAIN_SUBMITTED");
  assert.equal(favorableBuy.reference_location, "ABOVE_HIGH");
  const slippageOnly = explainConditionalRange({
    open: 156.5,
    high: 159.6,
    low: 156.5,
    tick: 0.01,
    side: "Sell",
    submitted: 156.5,
    fill: 156.47,
    stopSteps: 3,
  });
  assert.equal(slippageOnly.reference_location, "IN_RANGE");
  assert.equal(slippageOnly.outside_reason, "POST_REFERENCE_ADVERSE_SLIPPAGE");
  const fallbackPlusSlippage = explainConditionalRange({
    open: 156.5,
    high: 159.6,
    low: 156.5,
    tick: 0.01,
    side: "Sell",
    submitted: 160,
    fill: 156.47,
    stopSteps: 3,
  });
  assert.equal(fallbackPlusSlippage.native_branch, "OPEN_FALLBACK");
  assert.equal(fallbackPlusSlippage.outside_reason, "POST_REFERENCE_ADVERSE_SLIPPAGE");
});

test("wrong empirical fill or invalid candle fails rather than inventing an explanation", () => {
  assert.throws(
    () => explainConditionalRange({ ...market, side: "Sell", submitted: 154.28, fill: 158.2, stopSteps: 0 }),
    /CONDITIONAL_RANGE_FILL_MISMATCH/,
  );
  assert.throws(
    () =>
      explainConditionalRange({ ...market, side: "Sell", submitted: 154.28, fill: 154.28, stopSteps: -1 }),
    /INVALID_CONDITIONAL_RANGE_INPUT/,
  );
  assert.throws(
    () =>
      explainConditionalRange({
        ...market,
        low: 159,
        side: "Sell",
        submitted: 154.28,
        fill: 154.28,
        stopSteps: 0,
      }),
    /INVALID_CONDITIONAL_RANGE_INPUT/,
  );
});

test("pinned four-run archive regressions cover 60 anomalies and do not upgrade old trigger provenance", async () => {
  const evidence = JSON.parse(
    await readFile(new URL("../../docs/evidence/sber-conditional-range-audit.json", import.meta.url), "utf8"),
  );
  assert.equal(evidence.permits_admission, false);
  assert.equal(evidence.pairs.length, 2);
  const dates = [];
  for (const pair of evidence.pairs) {
    assert.equal(pair.permits_admission, false);
    assert.equal(pair.trigger_identity_verified, pair.label !== "original");
    for (const run of [pair.base, pair.stress]) {
      assert.equal(run.conditional_fills_checked, 75);
      assert.equal(run.outside_rows.length, 15);
      assert.equal(run.outside_prior_entry_close_exceeds_profit_target_count, 15);
      assert.equal(run.outside_close_to_open_crosses_target_count, 0);
      assert.equal(new Set(run.outside_rows.map((r) => r.execution_id)).size, 15);
      dates.push(run.outside_rows.map((r) => r.execution_candle.date));
      for (const r of run.outside_rows) {
        const [open, high, low] = r.execution_candle.ohlc;
        const x = explainConditionalRange({
          side: r.side,
          submitted: r.submitted_reference,
          fill: r.empirical_fill,
          tick: r.tick,
          stopSteps: r.slippage_ticks,
          open,
          high,
          low,
        });
        assert.equal(x.native_branch, "RETAIN_SUBMITTED");
        assert.equal(x.reference_location, "BELOW_LOW");
        assert.equal(x.expected_fill, r.expected_fill);
        assert.equal(r.formula_candidate, "Profit");
        assert.equal(r.signal_kind, pair.trigger_identity_verified ? "Profit" : null);
        assert.equal(r.activation_price_equals_candle_open, pair.trigger_identity_verified ? true : null);
        assert.equal(r.observed_close_to_open_crosses_target, false);
        assert.ok(r.previous_candle.ohlc[3] > r.formula_candidate_price);
        assert.ok(r.execution_candle.ohlc[2] > r.formula_candidate_price);
      }
    }
    assert.deepEqual(
      pair.base.outside_rows.map((r) => r.empirical_fill),
      pair.stress.outside_rows.map((r) => r.empirical_fill),
    );
  }
  for (const d of dates) assert.deepEqual(d, dates[0]);
});
