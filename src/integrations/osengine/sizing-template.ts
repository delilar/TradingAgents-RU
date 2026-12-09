// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { generatedRobotSource } from "./generation-template.js";
import { positionSizingSchema } from "./position-sizing.js";

const n = z.number().finite().nonnegative(),
  p = z.number().finite().positive();
export const sizingPolicySchema = z.strictObject({
  schema_version: z.literal(1),
  model: positionSizingSchema.shape.model,
  limits: z.strictObject({
    exchange_lot_shares: p.int(),
    max_position_value: n,
    max_aggregate_exposure: n,
    max_volume_fraction: p.max(1),
    commission_fraction: n.max(1),
    slippage_steps: n.int(),
    tick_size: p,
    fixed_order_fee: z.literal(0),
  }),
});
export type PositionSizingPolicy = z.infer<typeof sizingPolicySchema>;
const scalarNames = [
  "Sizing amount",
  "Sizing ATR period",
  "Sizing ATR multiple",
  "Sizing volatility period",
  "Sizing periods per year",
  "Sizing capital fraction",
  "Sizing exchange lot",
  "Sizing max position",
  "Sizing max aggregate",
  "Sizing participation",
  "Sizing commission",
  "Sizing slippage steps",
  "Sizing tick size",
] as const;
export const NATIVE_SIZING_PARAMETER_NAMES = ["Sizing mode", ...scalarNames, "Sizing audit JSON"] as const;
export function sizingNativeParameters(raw: unknown): Record<string, string | number> {
  const { model: m, limits: l } = sizingPolicySchema.parse(raw);
  return {
    "Sizing mode": m.mode,
    "Sizing amount":
      m.mode === "fixed_volume"
        ? m.target_shares
        : m.mode === "fixed_notional"
          ? m.target_notional
          : m.mode === "capital_percent"
            ? m.capital_fraction
            : m.mode === "volatility_normalized"
              ? m.target_annual_volatility
              : m.risk_fraction,
    "Sizing ATR period": m.mode === "atr_risk" ? m.atr_period : 14,
    "Sizing ATR multiple":
      m.mode === "atr_risk" ? m.atr_multiple : m.mode === "risk_stop" ? m.stop_distance : 2,
    "Sizing volatility period": m.mode === "volatility_normalized" ? m.vol_period : 20,
    "Sizing periods per year": m.mode === "volatility_normalized" ? m.periods_per_year : 252,
    "Sizing capital fraction": m.mode === "volatility_normalized" ? m.capital_fraction : 1,
    "Sizing exchange lot": l.exchange_lot_shares,
    "Sizing max position": l.max_position_value,
    "Sizing max aggregate": l.max_aggregate_exposure,
    "Sizing participation": l.max_volume_fraction,
    "Sizing commission": l.commission_fraction,
    "Sizing slippage steps": l.slippage_steps,
    "Sizing tick size": l.tick_size,
  };
}
const helper = String.raw`
        private readonly Dictionary<string, StrategyParameterDecimal> _sizing = new Dictionary<string, StrategyParameterDecimal>();
        private StrategyParameterString _sizeMode;
        private StrategyParameterString _sizeAudit;
        private readonly List<object> _sizeDecisions = new List<object>();
        private decimal SV(string name) { return _sizing[name].ValueDecimal; }
        private static string SZ(DateTime t) { return new DateTimeOffset(DateTime.SpecifyKind(t, DateTimeKind.Unspecified), TimeSpan.FromHours(3)).ToString("O", System.Globalization.CultureInfo.InvariantCulture); }
        private void CloseSizedPosition(Position position, List<Candle> candles)
        {
            string signal = "exit:" + position.Number.ToString(System.Globalization.CultureInfo.InvariantCulture) + ":" + _sizeDecisions.Count.ToString(System.Globalization.CultureInfo.InvariantCulture);
            _sizeDecisions.Add(new { kind = "exit", decision_ref = signal, position_number = position.Number, decision_at = SZ(candles[candles.Count - 1].TimeStart) });
            _sizeAudit.ValueString = System.Text.Json.JsonSerializer.Serialize(_sizeDecisions);
            _tab.CloseAtMarket(position, position.OpenVolume, signal);
        }
        private void SubmitSizedOrder(List<Candle> candles)
        {
            if (!_historical || _regime.ValueString != "OnlyLong" || _sizeDecisions.Count >= 255 || candles.Count < 2 || _tab.Portfolio == null || _tab.Security == null) return;
            if (_tab.PositionsOpenAll != null && _tab.PositionsOpenAll.Count > 0) return;
            decimal cash = _tab.Portfolio.ValueCurrent, nativeLot = _tab.Security.Lot, exchangeLot = SV("Sizing exchange lot");
            decimal tick = SV("Sizing tick size"), slip = SV("Sizing slippage steps"), fee = SV("Sizing commission"), participation = SV("Sizing participation");
            if (cash <= 0 || nativeLot <= 0 || nativeLot != Math.Floor(nativeLot) || exchangeLot <= 0 || exchangeLot != Math.Floor(exchangeLot) || nativeLot > 1000000 || exchangeLot > 1000000 || tick <= 0 || _tab.Security.PriceStep != tick || _tab.Security.PriceStepCost != tick || slip < 0 || slip != Math.Floor(slip) || fee < 0 || fee > 1 || participation <= 0 || participation > 1 || SV("Sizing max position") < 0 || SV("Sizing max aggregate") < 0) return;
            DateTime decisionTime = candles[candles.Count - 1].TimeStart;
            TimeSpan span = _tab.TimeFrame;
            if (span <= TimeSpan.Zero) return;
            List<Candle> closed = new List<Candle>();
            foreach (Candle bar in candles)
            {
                if (bar.TimeStart + span > decisionTime) continue;
                if (bar.Open <= 0 || bar.Close <= 0 || bar.Low <= 0 || bar.High < Math.Max(bar.Open, bar.Close) || bar.Low > Math.Min(bar.Open, bar.Close) || bar.Volume < 0) return;
                if (closed.Count > 0 && closed[closed.Count - 1].TimeStart + span > bar.TimeStart) return;
                closed.Add(bar);
            }
            if (closed.Count == 0) return;
            Candle observation = closed[closed.Count - 1];
            decimal price = observation.Close, capPrice = price + slip * tick, amount = SV("Sizing amount");
            if (amount <= 0 || capPrice <= 0) return;
            decimal requested = 0, atr = 0, annualVol = 0, stop = 0;
            string mode = _sizeMode.ValueString;
            Dictionary<string, object> model = new Dictionary<string, object> { { "mode", mode } };
            if (mode == "fixed_volume") { if (amount != Math.Floor(amount)) return; requested = amount; model["target_shares"] = amount; }
            else if (mode == "fixed_notional") { requested = amount / capPrice; model["target_notional"] = amount; }
            else if (mode == "capital_percent") { if (amount > 1) return; requested = cash * amount / capPrice; model["capital_fraction"] = amount; }
            else if (mode == "risk_stop" || mode == "atr_risk")
            {
                if (amount > 1) return;
                model["risk_fraction"] = amount;
                if (mode == "risk_stop") { stop = SV("Sizing ATR multiple"); model["stop_distance"] = stop; }
                else
                {
                    decimal periodValue = SV("Sizing ATR period"); int period = (int)periodValue;
                    if (periodValue != period || period < 1 || period > 1000 || closed.Count < period + 1 || SV("Sizing ATR multiple") <= 0) return;
                    for (int i = closed.Count - period; i < closed.Count; i++) atr += Math.Max(closed[i].High - closed[i].Low, Math.Max(Math.Abs(closed[i].High - closed[i-1].Close), Math.Abs(closed[i].Low - closed[i-1].Close)));
                    atr /= period; stop = atr * SV("Sizing ATR multiple");
                    model["atr_period"] = period; model["atr_multiple"] = SV("Sizing ATR multiple");
                }
                if (stop <= 0 || stop + slip * tick >= price) return;
                decimal exitPrice = price - stop - slip * tick;
                decimal riskPerShare = capPrice - exitPrice + fee * (capPrice + exitPrice);
                requested = Math.Min(cash * amount / riskPerShare, cash / price);
            }
            else if (mode == "volatility_normalized")
            {
                decimal periodValue = SV("Sizing volatility period"); int period = (int)periodValue;
                decimal periodsPerYear = SV("Sizing periods per year"), fraction = SV("Sizing capital fraction");
                if (periodValue != period || period < 2 || period > 1000 || closed.Count < period + 1 || periodsPerYear <= 0 || fraction <= 0 || fraction > 1 || amount > 10) return;
                double total = 0; List<double> returns = new List<double>();
                for (int i = closed.Count - period; i < closed.Count; i++) { double r = (double)(closed[i].Close / closed[i-1].Close - 1); returns.Add(r); total += r; }
                double mean = total / period, variance = 0;
                foreach (double r in returns) variance += (r - mean) * (r - mean);
                double vol = Math.Sqrt(variance / (period - 1) * (double)periodsPerYear);
                if (double.IsNaN(vol) || double.IsInfinity(vol) || vol <= 0) return;
                annualVol = (decimal)vol; requested = cash * fraction * Math.Min(1, amount / annualVol) / capPrice;
                model["target_annual_volatility"] = amount; model["vol_period"] = period; model["periods_per_year"] = periodsPerYear; model["capital_fraction"] = fraction;
            }
            else return;
            decimal a = nativeLot, b = exchangeLot;
            while (b != 0) { decimal r = a % b; a = b; b = r; }
            decimal quantum = nativeLot / a * exchangeLot;
            decimal rawCap = Math.Min(requested, Math.Min(cash / (capPrice * (1 + fee)), Math.Min(SV("Sizing max position") / capPrice, Math.Min(SV("Sizing max aggregate") / capPrice, observation.Volume * participation))));
            decimal shares = Math.Floor(Math.Max(0, rawCap) / quantum) * quantum;
            while (shares > 0 && shares * capPrice * (1 + fee) > cash) shares -= quantum;
            List<object> auditBars = new List<object>();
            int auditWindow = mode == "atr_risk" ? (int)SV("Sizing ATR period") + 1 : mode == "volatility_normalized" ? (int)SV("Sizing volatility period") + 1 : 1;
            foreach (Candle bar in closed.GetRange(Math.Max(0, closed.Count - auditWindow), Math.Min(closed.Count, auditWindow))) auditBars.Add(new { start = SZ(bar.TimeStart), closed_at = SZ(bar.TimeStart + span), open = bar.Open, high = bar.High, low = bar.Low, close = bar.Close, volume = bar.Volume });
            object sizingInput = new { schema_version = 1, model = model, context = new { decision_at = SZ(decisionTime), equity = cash, cash = cash, reference_price = price, native_shares_per_contract = nativeLot, exchange_lot_shares = exchangeLot, max_position_value = SV("Sizing max position"), max_aggregate_exposure = SV("Sizing max aggregate"), current_aggregate_exposure = 0, existing_shares = 0, available_volume_shares = observation.Volume, max_volume_fraction = participation, commission_fraction = fee, slippage_steps = slip, tick_size = tick, fixed_order_fee = 0 }, closed_bars = auditBars };
            string signal = "sizing:" + _sizeDecisions.Count.ToString(System.Globalization.CultureInfo.InvariantCulture);
            Position created = shares > 0 ? _tab.BuyAtLimit(shares / nativeLot, capPrice, signal) : null;
            _sizeDecisions.Add(new { input = sizingInput, shares = shares, native_contracts = shares / nativeLot, cap_price = capPrice, position_number = created == null ? (int?)null : created.Number, decision_ref = signal, atr = atr, annual_volatility = annualVol, cash = cash });
            _sizeAudit.ValueString = System.Text.Json.JsonSerializer.Serialize(_sizeDecisions);
        }
`;
export function generatedSizedRobotSource(name: string, model: "sma_cross" | "price_channel") {
  if (model !== "sma_cross" && model !== "price_channel")
    throw Error("Sizing transformer supports reviewed legacy SMA/channel signals only");
  let source = generatedRobotSource(name, model);
  source = source.replace(
    "startProgram == StartProgram.IsTester || startProgram == StartProgram.IsOsOptimizer",
    "startProgram == StartProgram.IsTester",
  );
  source = source.replace(
    'CreateParameter("Order type", "Market", new[] { "Market" });',
    'CreateParameter("Order type", "Limit", new[] { "Limit" });',
  );
  source = source.replace(
    "        private readonly bool _historical;",
    "        private readonly bool _historical;\n" + helper,
  );
  const init =
    `            _sizeMode = CreateParameter("Sizing mode", "fixed_volume", new[] { "fixed_volume", "fixed_notional", "capital_percent", "risk_stop", "atr_risk", "volatility_normalized" });\n            _sizeAudit = CreateParameter("Sizing audit JSON", "[]", new[] { "[]" });\n` +
    scalarNames
      .map((key) => `            _sizing["${key}"] = CreateParameter("${key}", 0m, 0m, 1000000000m, 1m);`)
      .join("\n");
  source = source.replace(
    "            _tab.CandleFinishedEvent += OnCandle;",
    init + "\n            _tab.CandleFinishedEvent += OnCandle;",
  );
  source = source.replace(
    'if (_regime.ValueString == "OnlyLong" && enter) _tab.BuyAtMarket(1m);',
    'if (_regime.ValueString == "OnlyLong" && enter) SubmitSizedOrder(candles);',
  );
  source = source.replace(
    "_tab.CloseAtMarket(position, position.OpenVolume);",
    "CloseSizedPosition(position, candles);",
  );
  source = source.replace(
    "historical research, fixed one-share volume",
    "historical research, audited dynamic sizing with bounded limit entries; legacy Volume parameter unused, sizing audit is authoritative",
  );
  return source;
}
