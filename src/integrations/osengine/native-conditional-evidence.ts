// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES } from "./execution-model.js";
import { nativeMoscowTimestamp } from "./native-equity.js";

const MODEL = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";

// Diagnostic research build, deliberately NOT added to the frozen V3 Market admission allowlist.
import { CONDITIONAL_TRACE_ENGINE_SHA256 } from "./execution-model.js";

export { CONDITIONAL_TRACE_ENGINE_SHA256 };

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const text = z.string().min(1);
const price = z.number().finite().positive();
const qty = z.number().finite().nonnegative();
const steps = z.number().int().min(0).max(100);
const order = z.object({
  order_ref: text,
  position_ref: text,
  position_number_native: z.number().int(),
  order_number_user_native: z.number().int(),
  order_number_market_native: text,
  bot_name: text,
  position_symbol: text,
  side: z.enum(["Buy", "Sell"]),
  leg: z.enum(["open", "close"]),
  type_order: text,
  is_stop_or_profit: z.boolean(),
  state: text,
  price: qty,
  time_create_native: text,
  price_step: price,
  requested_native_quantity: price,
  executed_native_quantity: qty,
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
  lot_size: price,
  security_type: text,
  security_lot_size: price,
});
const fill = z.object({
  execution_id: text,
  trade_number_native: text,
  trade_parent_order_native: text,
  order_ref: text,
  position_ref: text,
  position_number_native: z.number().int(),
  order_number_user_native: z.number().int(),
  order_number_market_native: text,
  trade_position_native: text,
  bot_name: text,
  symbol: text,
  position_symbol: text,
  side: z.enum(["Buy", "Sell"]),
  leg: z.enum(["open", "close"]),
  time_native: text,
  price,
  price_step: price,
  lot_size: price,
  native_quantity: price,
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
});
const settings = z
  .object({
    candle_market_slippage_model: z.literal(MODEL),
    tester_data_type: z.literal("Candle"),
    engine_sha256: hash,
    slippage_to_stop_order: steps,
    slippage_to_simple_order: steps,
    order_execution_type: z.literal("Intersection"),
    time_start: text,
    time_end: text,
  })
  .passthrough();
const report = z.object({
  tester_settings: settings,
  execution_export: z.object({
    schema_version: z.literal(1),
    provenance: z.literal("OSENGINE_MYTRADES"),
    orders_provenance: z.literal("NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED"),
    issues: z.array(z.unknown()).length(0),
    complete: z.literal(true),
    engine_sha256: hash,
    candle_market_slippage_model: z.literal(MODEL),
    tester_data_type: z.literal("Candle"),
    orders: z.array(order).min(1),
    rows: z.array(fill).min(1),
    cutoff_native: text,
    requested_end_native: text,
  }),
  robots: z.tuple([
    z.object({
      name: text,
      parameters: z.array(z.unknown()),
      sources: z.tuple([
        z.object({
          security: text,
          timeframe: text,
          portfolio: z.literal("GodMode"),
          commission_type: z.literal("Percent"),
          commission_value: qty,
          position_support: z.object({ stop_is_on: z.literal(false), profit_is_on: z.literal(false) }),
        }),
      ]),
    }),
  ]),
});
const data = z
  .object({
    ticker: text,
    name: text,
    board: z.literal("TQBR"),
    source: z.literal("MoexDataServer"),
    timeframe: text,
    sha256: hash,
    requested_from: z.iso.date(),
    requested_to: z.iso.date(),
  })
  .passthrough();
const req = z.object({
  spec: z
    .object({
      ticker: text,
      from: z.iso.date(),
      to: z.iso.date(),
      timeframe: text,
      slippage_steps: steps,
      native_slippage_policy: z.literal(MODEL),
    })
    .passthrough(),
  strategy: text,
  data,
});
const market = z.object({
  ticker: text,
  timeframe: text,
  sha256: hash,
  time_zone: z.literal("Europe/Moscow"),
  timestamp_basis: z.literal("bar_start"),
  candles: z
    .array(
      z.object({
        date: z.iso.date(),
        time: z.string().regex(/^\d{6}$/),
        prices: z.tuple([price, price, price, price, qty]),
      }),
    )
    .min(1),
});
const provenance = z
  .object({
    engine_version: text,
    strategy_version: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    mcp_api_version: z.literal("V2"),
  })
  .passthrough();
const side = z.enum(["Buy", "Sell"]);
const traceActivation = z.object({
  event_type: z.literal("CONDITIONAL_ACTIVATION"),
  kind: z.enum(["Stop", "Profit"]),
  tab: text,
  position: z.number().int(),
  symbol: text,
  direction: side,
  time: text,
  activation: price,
  requested_reference: price,
  last_market_price: price,
});
const traceSubmit = z.object({
  event_type: z.literal("CONDITIONAL_SUBMIT"),
  tab: text,
  position: z.number().int(),
  symbol: text,
  order_user: z.number().int(),
  side,
  type: z.literal("Market"),
  quantity: price,
  submitted_reference: price,
  time: text,
});
const traceMatch = z.object({
  event_type: z.literal("CONDITIONAL_CANDLE_MATCH"),
  order_user: z.number().int(),
  order_market: text,
  symbol: text,
  side,
  type: z.literal("Market"),
  candle_time: text,
  quantity: price,
  submitted_reference: price,
  matching_reference: price,
  stop_steps: steps,
  candle_open: price,
  candle_high: price,
  candle_low: price,
});
const traceSchema = z.object({
  schema_version: z.literal(1),
  engine_sha256: z.literal(CONDITIONAL_TRACE_ENGINE_SHA256),
  run: text,
  records: z.array(z.discriminatedUnion("event_type", [traceActivation, traceSubmit, traceMatch])).min(3),
});
type Archive = {
  run: string;
  request: unknown;
  report: unknown;
  dataset: unknown;
  provenance: unknown;
  market: unknown;
  trace?: unknown;
};
function check(value: unknown, reason: string): asserts value {
  if (!value) throw Error(reason);
}
// The board clone is repriced, but Position.SetOrder does not copy Price back to the journal.
// TesterApi exports journal Position.OpenOrders/CloseOrders, not the board clone.
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-7;
function withoutSteps(x: object) {
  const c = { ...x } as Record<string, unknown>;
  for (const k of ["slippage_steps", "slippage_to_stop_order", "slippage_to_simple_order"]) delete c[k];
  return c;
}
function inspect(a: Archive) {
  const r = report.parse(a.report),
    q = req.parse(a.request),
    d = data.parse(a.dataset),
    p = provenance.parse(a.provenance),
    m = market.parse(a.market),
    e = r.execution_export,
    c = r.tester_settings;
  check(/^ta_[0-9a-f]{32}$/.test(a.run) && r.robots[0].name === a.run, "NATIVE_RUN_IDENTITY_MISMATCH");
  check(
    (VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES.includes(e.engine_sha256) ||
      e.engine_sha256 === CONDITIONAL_TRACE_ENGINE_SHA256) &&
      c.engine_sha256 === e.engine_sha256 &&
      p.engine_version.endsWith(`+sha256:${e.engine_sha256}`),
    "NATIVE_ENGINE_IDENTITY_MISMATCH",
  );
  const traceRequired = e.engine_sha256 === CONDITIONAL_TRACE_ENGINE_SHA256;
  const trace = traceRequired ? traceSchema.parse(a.trace) : null;
  check(
    traceRequired ? trace?.run === a.run : a.trace === undefined,
    "NATIVE_CONDITIONAL_TRACE_IDENTITY_MISMATCH",
  );
  check(
    isDeepStrictEqual(q.data, d) &&
      m.ticker === d.ticker &&
      m.sha256 === d.sha256 &&
      m.timeframe === d.timeframe &&
      q.spec.ticker === d.ticker &&
      q.spec.timeframe === d.timeframe &&
      q.spec.from === d.requested_from &&
      q.spec.to === d.requested_to &&
      r.robots[0].sources[0].security === d.name &&
      r.robots[0].sources[0].timeframe === d.timeframe &&
      c.slippage_to_stop_order === q.spec.slippage_steps &&
      c.slippage_to_simple_order === q.spec.slippage_steps,
    "NATIVE_DATA_OR_CONFIG_MISMATCH",
  );
  const first = nativeMoscowTimestamp(c.time_start),
    end = nativeMoscowTimestamp(c.time_end),
    cutoff = nativeMoscowTimestamp(e.cutoff_native);
  check(
    first < end && cutoff >= end && nativeMoscowTimestamp(e.requested_end_native) === end,
    "NATIVE_INTERVAL_UNVERIFIED",
  );
  const bars = new Map(
    m.candles.map((b) => [
      nativeMoscowTimestamp(`${b.date}T${b.time.slice(0, 2)}:${b.time.slice(2, 4)}:${b.time.slice(4)}`),
      b,
    ]),
  );
  check(
    bars.size === m.candles.length &&
      m.candles.every(
        (b) =>
          b.date >= q.spec.from &&
          b.date <= q.spec.to &&
          b.prices[2] <= Math.min(b.prices[0], b.prices[3]) &&
          b.prices[1] >= Math.max(b.prices[0], b.prices[3]),
      ),
    "NATIVE_CANDLE_REFERENCE_UNVERIFIED",
  );
  const orders = new Map(e.orders.map((o) => [o.order_ref, o]));
  check(
    orders.size === e.orders.length &&
      new Set(e.orders.map((o) => o.order_number_user_native)).size === orders.size &&
      new Set(e.orders.map((o) => o.order_number_market_native)).size === orders.size &&
      new Set(e.rows.map((f) => f.execution_id)).size === e.rows.length &&
      new Set(e.rows.map((f) => f.trade_number_native)).size === e.rows.length,
    "DUPLICATE_NATIVE_IDENTITIES",
  );
  const linked = new Map<string, z.infer<typeof fill>>();
  for (const f of e.rows) {
    const o = orders.get(f.order_ref);
    check(
      o &&
        !linked.has(f.order_ref) &&
        f.position_ref === o.position_ref &&
        f.position_number_native === o.position_number_native &&
        f.trade_position_native === String(o.position_number_native) &&
        f.order_number_market_native === o.order_number_market_native &&
        f.trade_parent_order_native === o.order_number_market_native &&
        f.order_number_user_native === o.order_number_user_native &&
        o.bot_name === `${a.run}tab0` &&
        f.bot_name === o.bot_name &&
        o.position_symbol === d.name &&
        f.position_symbol === d.name &&
        f.symbol === d.name &&
        f.side === o.side &&
        f.leg === o.leg &&
        f.native_quantity === o.executed_native_quantity &&
        f.native_quantity === o.requested_native_quantity &&
        f.lot_size === o.lot_size &&
        f.price_step === o.price_step &&
        o.state === "Done",
      "NATIVE_ORDER_FILL_LINK_MISMATCH",
    );
    linked.set(f.order_ref, f);
  }
  check(
    e.orders.every(
      (o) => linked.has(o.order_ref) || (!o.is_stop_or_profit && o.executed_native_quantity === 0),
    ),
    "MISSING_NATIVE_CONDITIONAL_FILL",
  );
  const observations = [];
  // A single conditional activation, submission and matching event is expected per closed leg.
  // Trace is native diagnostics: identifiers and all event-side/reference data are cross-checked.
  const byPosition = new Map<number, z.infer<typeof traceActivation>>();
  const bySubmission = new Map<number, z.infer<typeof traceSubmit>>();
  const byMatch = new Map<number, z.infer<typeof traceMatch>>();
  if (trace) {
    check(trace.records.length % 3 === 0, "INCOMPLETE_NATIVE_CONDITIONAL_TRACE");
    for (let i = 0; i < trace.records.length; i += 3) {
      const act = trace.records[i],
        sub = trace.records[i + 1],
        match = trace.records[i + 2];
      check(
        act?.event_type === "CONDITIONAL_ACTIVATION" &&
          sub?.event_type === "CONDITIONAL_SUBMIT" &&
          match?.event_type === "CONDITIONAL_CANDLE_MATCH" &&
          act.position === sub.position &&
          sub.order_user === match.order_user &&
          !byPosition.has(act.position) &&
          !bySubmission.has(sub.order_user) &&
          !byMatch.has(match.order_user),
        "NATIVE_CONDITIONAL_TRACE_SEQUENCE_MISMATCH",
      );
      byPosition.set(act.position, act);
      bySubmission.set(sub.order_user, sub);
      byMatch.set(match.order_user, match);
    }
  }
  for (const o of e.orders.filter((x) => x.is_stop_or_profit)) {
    const f = linked.get(o.order_ref);
    const opens = e.orders.filter((x) => x.position_ref === o.position_ref && x.leg === "open");
    check(
      f && o.leg === "close" && o.type_order === "Market" && opens.length === 1,
      "UNSUPPORTED_CONDITIONAL_ORDER",
    );
    const open = opens[0];
    check(open, "MISSING_NATIVE_ENTRY_ORDER");
    const entry = linked.get(open.order_ref);
    const t = nativeMoscowTimestamp(f.time_native),
      created = nativeMoscowTimestamp(o.time_create_native),
      bar = bars.get(t);
    check(
      entry &&
        !open.is_stop_or_profit &&
        entry.side !== f.side &&
        entry.native_quantity === f.native_quantity &&
        nativeMoscowTimestamp(entry.time_native) < t &&
        created === t &&
        first <= t &&
        t <= end &&
        t <= cutoff &&
        bar,
      "NONCAUSAL_OR_UNALIGNED_CONDITIONAL_FILL",
    );
    const submitted = o.price;
    const gapFallback = f.side === "Buy" ? bar.prices[2] > submitted : bar.prices[1] < submitted;
    const matchingReference = gapFallback ? bar.prices[0] : submitted;
    const expected =
      matchingReference + (f.side === "Buy" ? 1 : -1) * c.slippage_to_stop_order * f.price_step;
    check(submitted > 0 && near(f.price, expected), "NATIVE_CONDITIONAL_MATCH_PRICE_MISMATCH");
    const activation = byPosition.get(o.position_number_native) ?? null;
    if (trace) {
      const sub = bySubmission.get(o.order_number_user_native),
        match = byMatch.get(o.order_number_user_native);
      check(
        activation &&
          sub &&
          match &&
          activation.tab === o.bot_name &&
          sub.tab === o.bot_name &&
          activation.symbol === o.position_symbol &&
          sub.symbol === o.position_symbol &&
          match.symbol === o.position_symbol &&
          sub.position === o.position_number_native &&
          activation.direction === entry.side &&
          sub.side === o.side &&
          match.side === o.side &&
          match.order_market === o.order_number_market_native &&
          sub.quantity === f.native_quantity &&
          match.quantity === f.native_quantity &&
          nativeMoscowTimestamp(sub.time) === created &&
          nativeMoscowTimestamp(activation.time) === created &&
          nativeMoscowTimestamp(match.candle_time) === t &&
          near(activation.activation, activation.requested_reference) &&
          Math.abs(activation.requested_reference - sub.submitted_reference) <= f.price_step / 2 + 1e-7 &&
          near(sub.submitted_reference, submitted) &&
          near(match.submitted_reference, submitted) &&
          near(match.matching_reference, matchingReference) &&
          match.stop_steps === c.slippage_to_stop_order &&
          near(match.candle_open, bar.prices[0]) &&
          near(match.candle_high, bar.prices[1]) &&
          near(match.candle_low, bar.prices[2]) &&
          activation.last_market_price >= bar.prices[2] &&
          activation.last_market_price <= bar.prices[1],
        "NATIVE_CONDITIONAL_TRACE_LINK_MISMATCH",
      );
      const requiresAbove =
        (activation.kind === "Profit" && activation.direction === "Buy") ||
        (activation.kind === "Stop" && activation.direction === "Sell");
      check(
        requiresAbove
          ? activation.last_market_price >= activation.activation
          : activation.last_market_price <= activation.activation,
        "NATIVE_CONDITIONAL_TRIGGER_NOT_OBSERVED",
      );
      byPosition.delete(o.position_number_native);
      bySubmission.delete(o.order_number_user_native);
      byMatch.delete(o.order_number_user_native);
    }
    const key = JSON.stringify([
      nativeMoscowTimestamp(open.time_create_native),
      nativeMoscowTimestamp(entry.time_native),
      t,
      f.side,
      f.symbol,
      f.native_quantity,
      f.price_step,
      f.lot_size,
      o.security_type,
      o.security_lot_size,
    ]);
    observations.push({
      key,
      side: f.side,
      time: t,
      price: f.price,
      tick: f.price_step,
      native_quantity: f.native_quantity,
      lot_size: f.lot_size,
      activation: activation
        ? {
            kind: activation.kind,
            price: activation.activation,
            last_market_price: activation.last_market_price,
            trace_time: nativeMoscowTimestamp(activation.time),
          }
        : null,
      submitted_reference: submitted,
      matching_reference: matchingReference,
      gap_fallback: gapFallback,
      candle_low: bar.prices[2],
      candle_high: bar.prices[1],
      outside_ohlc: f.price < bar.prices[2] - 1e-7 || f.price > bar.prices[1] + 1e-7,
      order_ref: o.order_ref,
      execution_id: f.execution_id,
    });
  }
  check(
    observations.length > 0 && new Set(observations.map((o) => o.key)).size === observations.length,
    "AMBIGUOUS_CONDITIONAL_PAIRS",
  );
  check(
    byPosition.size === 0 && bySubmission.size === 0 && byMatch.size === 0,
    "EXTRA_NATIVE_CONDITIONAL_TRACE",
  );
  return {
    spec: q.spec,
    steps: q.spec.slippage_steps,
    strategy: q.strategy,
    provenance: p,
    dataset: d,
    market: m,
    config: c,
    parameters: r.robots[0].parameters,
    sources: r.robots[0].sources,
    observations,
    trace_verified: trace !== null,
  };
}
/** Old archive supports matched conditional execution references, not the specific upstream trigger/redline.
 * Never promotes this data into a slippage or market admission certificate. */
export function verifyNativeConditionalPair(input: {
  base: Archive;
  stress: Archive;
  extraSlippageSteps: number;
}) {
  try {
    check(
      input.base.run !== input.stress.run &&
        Number.isInteger(input.extraSlippageSteps) &&
        input.extraSlippageSteps > 0,
      "INVALID_NATIVE_PAIR",
    );
    const b = inspect(input.base),
      s = inspect(input.stress);
    check(
      s.steps === b.steps + input.extraSlippageSteps &&
        isDeepStrictEqual(withoutSteps(b.spec), withoutSteps(s.spec)) &&
        isDeepStrictEqual(b.dataset, s.dataset) &&
        isDeepStrictEqual(b.market, s.market) &&
        isDeepStrictEqual(b.provenance, s.provenance) &&
        isDeepStrictEqual(b.parameters, s.parameters) &&
        isDeepStrictEqual(b.sources, s.sources) &&
        isDeepStrictEqual(withoutSteps(b.config), withoutSteps(s.config)) &&
        b.strategy === s.strategy &&
        b.observations.length === s.observations.length,
      "PAIRED_ARCHIVE_IDENTITY_MISMATCH",
    );
    const index = new Map(s.observations.map((o) => [o.key, o]));
    const pairs = b.observations.map((o) => {
      const x = index.get(o.key);
      check(x, "NATIVE_CONDITIONAL_PAIR_MISMATCH");
      const adverseTicks = Number((((x.price - o.price) * (o.side === "Buy" ? 1 : -1)) / o.tick).toFixed(6));
      const referenceDeltaTicks = Number(
        (((x.matching_reference - o.matching_reference) * (o.side === "Buy" ? 1 : -1)) / o.tick).toFixed(6),
      );
      return {
        baseline: o,
        stress: x,
        adverse_delta_ticks: adverseTicks,
        reference_delta_ticks: referenceDeltaTicks,
        configured_adverse_tick_delta: input.extraSlippageSteps,
        trigger_kind:
          o.activation && x.activation
            ? o.activation.kind === x.activation.kind
              ? o.activation.kind
              : "CHANGED"
            : "UNVERIFIED",
        reference_identity_verified: true as const,
      };
    });
    return {
      status: "OBSERVED_CONDITIONAL_PAIR" as const,
      reason: null,
      trigger_identity_verified: b.trace_verified && s.trace_verified,
      matching_reference_verified: true as const,
      permits_admission: false as const,
      matched_fills: pairs.length,
      exact_adverse_tick_count: pairs.filter((x) => near(x.adverse_delta_ticks, input.extraSlippageSteps))
        .length,
      unchanged_count: pairs.filter((x) => near(x.adverse_delta_ticks, 0)).length,
      more_favorable_count: pairs.filter((x) => x.adverse_delta_ticks < 0).length,
      baseline_gap_fallback_count: pairs.filter((x) => x.baseline.gap_fallback).length,
      stress_gap_fallback_count: pairs.filter((x) => x.stress.gap_fallback).length,
      baseline_outside_ohlc_count: pairs.filter((x) => x.baseline.outside_ohlc).length,
      stress_outside_ohlc_count: pairs.filter((x) => x.stress.outside_ohlc).length,
      pairs,
    };
  } catch (error) {
    return {
      status: "NOT_APPLICABLE" as const,
      reason:
        error instanceof z.ZodError
          ? "NATIVE_CONDITIONAL_SCHEMA_UNSUPPORTED"
          : error instanceof Error
            ? error.message
            : "NATIVE_CONDITIONAL_UNVERIFIABLE",
      trigger_identity_verified: false as const,
      matching_reference_verified: false as const,
      permits_admission: false as const,
      matched_fills: 0,
      exact_adverse_tick_count: 0,
      unchanged_count: 0,
      more_favorable_count: 0,
      baseline_gap_fallback_count: 0,
      stress_gap_fallback_count: 0,
      baseline_outside_ohlc_count: 0,
      stress_outside_ohlc_count: 0,
      pairs: [],
    };
  }
}
