import assert from "node:assert/strict";
import test from "node:test";
import { generatedRobotSource } from "../../dist/integrations/osengine/generation-template.js";
import {
  generatedSizedRobotSource,
  NATIVE_SIZING_PARAMETER_NAMES,
  sizingNativeParameters,
  sizingPolicySchema,
} from "../../dist/integrations/osengine/sizing-template.js";

const policy = (model) => ({
  schema_version: 1,
  model,
  limits: {
    exchange_lot_shares: 10,
    max_position_value: 10000,
    max_aggregate_exposure: 20000,
    max_volume_fraction: 0.01,
    commission_fraction: 0.0005,
    slippage_steps: 1,
    tick_size: 0.01,
    fixed_order_fee: 0,
  },
});
test("reviewed sizing transformer preserves legacy source and signals while auditing bounded entries and exits", () => {
  const name = "TA_Gen_0123456789abcdef",
    original = generatedRobotSource(name, "price_channel"),
    source = generatedSizedRobotSource(name, "price_channel");
  assert.ok(original.includes("BuyAtMarket(1m)"));
  assert.ok(!source.includes("BuyAtMarket(1m)"));
  assert.ok(source.includes("_tab.BuyAtLimit(shares / nativeLot, capPrice, signal)"));
  assert.ok(source.includes("candles[candles.Count - 1].Close > high"));
  assert.ok(source.includes("_tab.CloseAtMarket(position, position.OpenVolume, signal)"));
  assert.ok(source.includes("bar.TimeStart + span > decisionTime"));
  assert.ok(source.includes("_sizeDecisions.Count >= 255"));
  assert.ok(source.includes('CreateParameter("Order type", "Limit", new[] { "Limit" })'));
  assert.ok(!source.includes("startProgram == StartProgram.IsOsOptimizer"));
  assert.equal(generatedRobotSource(name, "price_channel"), original);
  assert.throws(() => generatedSizedRobotSource(name, "rsi_mean_reversion"), /reviewed/);
  assert.throws(() => generatedSizedRobotSource("InjectedClass", "sma_cross"));
  assert.ok(!/System\.(IO|Net|Reflection)|Process\.Start/.test(source));
});
test("all six policies map to stable reviewed native runtime parameters without changing source", () => {
  const models = [
    { mode: "fixed_volume", target_shares: 20 },
    { mode: "fixed_notional", target_notional: 5000 },
    { mode: "capital_percent", capital_fraction: 0.1 },
    { mode: "risk_stop", risk_fraction: 0.01, stop_distance: 5 },
    { mode: "atr_risk", risk_fraction: 0.01, atr_period: 14, atr_multiple: 2 },
    {
      mode: "volatility_normalized",
      target_annual_volatility: 0.1,
      vol_period: 20,
      periods_per_year: 252,
      capital_fraction: 0.5,
    },
  ];
  const source = generatedSizedRobotSource("TA_Gen_0123456789abcdef", "sma_cross");
  for (const model of models) {
    const values = sizingNativeParameters(policy(model));
    assert.equal(values["Sizing mode"], model.mode);
    assert.ok(Object.keys(values).every((key) => NATIVE_SIZING_PARAMETER_NAMES.includes(key)));
    assert.equal(generatedSizedRobotSource("TA_Gen_0123456789abcdef", "sma_cross"), source);
  }
  assert.equal(sizingNativeParameters(policy(models[3]))["Sizing ATR multiple"], 5);
  assert.throws(() =>
    sizingPolicySchema.parse({
      ...policy(models[0]),
      limits: { ...policy(models[0]).limits, fixed_order_fee: 1 },
    }),
  );
});
