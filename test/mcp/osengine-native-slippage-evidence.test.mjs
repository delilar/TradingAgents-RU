// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import {
  CONDITIONAL_EXECUTION_V2,
  CONDITIONAL_EXECUTION_V21,
  VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES,
  verifyConditionalExecutionMode,
} from "../../dist/integrations/osengine/execution-model.js";
import {
  auditNativeFillCoverage,
  verifyNativeSlippagePair,
} from "../../dist/integrations/osengine/native-slippage-evidence.js";

import { nativeArchive as archive } from "./helpers/final-v4-fixtures.mjs";

const engineHash = VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES[0];
const marker = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
test("conditional research binds the declared runtime, candle mode and actual DLL independently of admission", () => {
  const config = {
    conditional_execution_model: CONDITIONAL_EXECUTION_V2,
    candle_market_slippage_model: marker,
    engine_sha256: engineHash,
    tester_data_type: "Candle",
  };
  verifyConditionalExecutionMode(CONDITIONAL_EXECUTION_V2, config, engineHash, true);
  assert.throws(() => verifyConditionalExecutionMode(CONDITIONAL_EXECUTION_V21, config, engineHash, true));
  verifyConditionalExecutionMode(
    CONDITIONAL_EXECUTION_V21,
    { ...config, conditional_execution_model: CONDITIONAL_EXECUTION_V21 },
    engineHash,
    true,
  );
  verifyConditionalExecutionMode(undefined, {}, undefined, true);
  assert.throws(() => verifyConditionalExecutionMode(undefined, config, engineHash, true));
  assert.throws(() => verifyConditionalExecutionMode(CONDITIONAL_EXECUTION_V2, {}, engineHash, true));
  for (const change of [
    { engine_sha256: "0".repeat(64) },
    { tester_data_type: "Tick" },
    { candle_market_slippage_model: null },
  ])
    assert.throws(() =>
      verifyConditionalExecutionMode(CONDITIONAL_EXECUTION_V2, { ...config, ...change }, engineHash, true),
    );
});
test("unexplained price, retrospective order or unverified conditional fill cannot authorize a strategy", () => {
  const input = () => archive(3, "ta_" + "1".repeat(32));
  const clean = input();
  assert.equal(auditNativeFillCoverage(clean).verified, true);
  const wrong = input();
  wrong.report.execution_export.rows[0].price += 1;
  assert.equal(auditNativeFillCoverage(wrong).verified, false);
  const late = input();
  late.report.execution_export.orders[0].time_create_native =
    late.report.execution_export.rows[0].time_native;
  assert.equal(auditNativeFillCoverage(late).verified, false);
  const badFees = input();
  badFees.report.execution_export.position_commissions[0].commission_value = 0.5;
  assert.equal(auditNativeFillCoverage(badFees).verified, false);
  clean.request.spec.conditional_execution_model = CONDITIONAL_EXECUTION_V2;
  assert.equal(auditNativeFillCoverage(clean).verified, false);
});
const pair = (baseline = 0) => ({
  base: archive(baseline, `ta_${"0".repeat(32)}`),
  stress: archive(baseline + 3, `ta_${"1".repeat(32)}`),
  extraSlippageSteps: 3,
});
test("independent synthetic market rerun prices cover both directions; baseline may already contain adverse ticks", () => {
  for (const baseline of [0, 2]) {
    const input = pair(baseline);
    const result = verifyNativeSlippagePair(input);
    assert.equal(result.status, "VERIFIED", result.reason);
    assert.equal(result.matched_fills, 2);
    assert.equal(result.baseline_steps, baseline);
    assert.equal(result.stress_steps, baseline + 3);
    assert.ok(result.pairs.every((x) => Math.abs(x.adverse_delta - 0.03) < 1e-8));
  }
});
test("unpinned or same-run archives cannot prove native stress", () => {
  const input = pair();
  input.base.provenance.engine_version = `engine+sha256:${"f".repeat(64)}`;
  assert.equal(verifyNativeSlippagePair(input).reason, "ENGINE_NOT_VERIFIED_FOR_MARKET_STRESS");
  input.stress.run = input.base.run;
  assert.equal(verifyNativeSlippagePair(input).reason, "SAME_NATIVE_RUN");
});
test("native lot assumptions without explicit stock/share metadata cannot certify stress", () => {
  const input = pair();
  const exported = input.stress.report.execution_export;
  for (const order of exported.orders) {
    order.security_type = "None";
    order.requested_shares_quantity = null;
    order.executed_shares_quantity = null;
  }
  for (const row of exported.rows) row.shares_quantity = null;
  for (const p of exported.position_commissions) p.security_type = "None";
  const result = verifyNativeSlippagePair(input);
  assert.equal(result.identity_verified, false);
  assert.equal(result.reason, "NATIVE_SHARE_QUANTITY_UNVERIFIED");
});
test("missing or unsupported evidence never supports stress admission", () => {
  const cases = [
    (x) => (x.stress.run = x.base.run),
    (x) => (x.stress.provenance.engine_version = "unknown"),
    (x) => (x.stress.report.execution_export.engine_sha256 = "f".repeat(64)),
    (x) =>
      (x.stress.report.tester_settings.candle_market_slippage_model = "LEGACY_CANDLE_MARKET_NO_SLIPPAGE"),
    (x) => (x.stress.report.execution_export.candle_market_slippage_model = undefined),
    (x) => (x.stress.report.execution_export.orders[0].is_stop_or_profit = true),
    (x) => (x.stress.report.execution_export.orders[0].type_order = "Limit"),
    (x) => (x.stress.report.execution_export.orders[0].state = "Active"),
    (x) => (x.stress.report.execution_export.rows[0].price = x.base.report.execution_export.rows[0].price),
    (x) => (x.stress.report.execution_export.rows[0].side = "Sell"),
    (x) => (x.stress.report.execution_export.rows[0].price_step = 0.1),
    (x) => (x.stress.report.execution_export.orders[0].requested_native_quantity = 2),
    (x) => (x.stress.report.execution_export.rows[0].order_ref = "missing"),
    (x) => (x.stress.report.execution_export.rows[0].trade_parent_order_native = "missing"),
    (x) => x.stress.report.execution_export.rows.pop(),
    (x) => (x.stress.report.execution_export.complete = false),
    (x) => (x.stress.report.robots[0].parameters[0].value = "Limit"),
    (x) => (x.stress.request.spec.fast = 4),
    (x) => (x.stress.market.candles[2].prices[0] = 111),
    (x) => (x.stress.market.candles[1].time = "010000"),
    (x) => (x.stress.request.spec.from = "2030-01-02"),
    (x) => (x.stress.request.spec.slippage_steps = 2),
    (x) => (x.stress.request.spec.native_slippage_policy = undefined),
    (x) => (x.stress.report.execution_export = { fixed_fill_only: true, provenance: "MODELED" }),
  ];
  for (const change of cases) {
    const input = pair();
    change(input);
    const r = verifyNativeSlippagePair(input);
    assert.equal(r.identity_verified, false, change.toString());
    assert.equal(r.status, "NOT_APPLICABLE");
    assert.ok(r.reason);
  }
});
