// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES } from "./execution-model.js";
import { generatedProfile } from "./generated-profile.js";
import { nativeMoscowTimestamp, normalizeNativeExecutions } from "./native-equity.js";
import { executionCost } from "./quant-foundation.js";
import { researchRobot, researchStrategies } from "./research-strategies.js";

const MODEL = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
const positive = z.number().finite().positive();
const nonnegative = z.number().finite().nonnegative();
const steps = z.number().int().min(0).max(100);
const text = z.string().min(1);
const hash = z.string().regex(/^[0-9a-f]{64}$/);

const datasetSchema = z.object({
  source: z.literal("MoexDataServer"),
  board: z.literal("TQBR"),
  ticker: text,
  timeframe: z.enum(["Day", "Hour1", "Min30"]),
  sha256: hash,
  requested_from: z.iso.date(),
  requested_to: z.iso.date(),
  name: text,
});
const requestSchema = z.object({
  spec: z
    .object({
      ticker: text,
      timeframe: z.enum(["Day", "Hour1", "Min30"]).optional(),
      from: z.iso.date(),
      to: z.iso.date(),
      capital: positive,
      commission_percent: nonnegative.max(10),
      slippage_steps: steps,
      native_slippage_policy: z.literal(MODEL),
      fast: positive.int(),
      slow: positive.int(),
      strategy: z.enum(researchStrategies).optional(),
      generated_id: z
        .string()
        .regex(/^gen_[0-9a-f]{16}$/)
        .optional(),
    })
    .passthrough(),
  data: datasetSchema,
  strategy: text,
});
const marketSchema = z.object({
  ticker: text,
  timeframe: text,
  sha256: hash,
  time_zone: z.literal("Europe/Moscow"),
  timestamp_basis: z.literal("bar_start"),
  candles: z.array(
    z.object({
      date: z.iso.date(),
      time: z.string().regex(/^\d{6}$/),
      prices: z.tuple([positive, positive, positive, positive, nonnegative]),
    }),
  ),
});
const orderSchema = z.object({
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
  price: nonnegative,
  time_create_native: text,
  price_step: positive,
  requested_native_quantity: positive,
  executed_native_quantity: nonnegative,
  requested_shares_quantity: positive.nullable(),
  executed_shares_quantity: nonnegative.nullable(),
  security_type: text,
  security_lot_size: positive,
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
  lot_size: positive,
  money_per_price_unit: z.literal(1),
});
const fillSchema = z.object({
  execution_id: text,
  trade_number_native: text,
  trade_parent_order_native: text,
  trade_position_native: text,
  symbol: text,
  position_ref: text,
  position_number_native: z.number().int(),
  order_number_user_native: z.number().int(),
  order_number_market_native: text,
  order_ref: text,
  bot_name: text,
  position_symbol: text,
  side: z.enum(["Buy", "Sell"]),
  leg: z.enum(["open", "close"]),
  time_native: text,
  native_quantity: positive,
  shares_quantity: positive.nullable(),
  quantity_unit: z.literal("NATIVE_TESTER_LOTS"),
  price_step: positive,
  lot_size: positive,
  price: positive,
  money_per_price_unit: z.literal(1),
  applied_model_version: z.never().optional(),
  fixed_fill_only: z.never().optional(),
});
const reportSchema = z.object({
  positions: z.array(z.object({ profit_abs: z.number().finite(), commission: nonnegative })),
  cash_flows: z.array(z.unknown()).length(0),
  statistics_full: z.object({ profit_abs: z.number().finite(), commission: nonnegative }),
  tester_settings: z
    .object({
      order_execution_type: z.literal("Intersection"),
      start_portfolio: positive,
      time_start: text,
      time_end: text,
      slippage_to_simple_order: steps,
      slippage_to_stop_order: steps,
      candle_market_slippage_model: z.literal(MODEL),
      tester_data_type: z.literal("Candle"),
      engine_sha256: hash,
    })
    .passthrough(),
  robots: z.tuple([
    z.object({
      name: text,
      parameters: z.array(z.object({ name: text, type: text, value: z.string().nullable() })).min(1),
      sources: z.tuple([
        z
          .object({
            security: text,
            timeframe: text,
            portfolio: z.literal("GodMode"),
            commission_type: z.literal("Percent"),
            commission_value: nonnegative,
            position_support: z.object({ stop_is_on: z.literal(false), profit_is_on: z.literal(false) }),
          })
          .passthrough(),
      ]),
    }),
  ]),
  robot_results: z.tuple([z.object({ robot: text })]),
  execution_export: z.object({
    schema_version: z.literal(1),
    provenance: z.literal("OSENGINE_MYTRADES"),
    complete: z.literal(true),
    orders_provenance: z.literal("NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED"),
    candle_market_slippage_model: z.literal(MODEL),
    fixed_fill_only: z.never().optional(),
    applied_model_version: z.never().optional(),
    engine_sha256: hash,
    tester_data_type: z.literal("Candle"),
    issues: z.array(z.unknown()).length(0),
    cutoff_native: text,
    requested_end_native: text,
    orders: z.array(orderSchema).min(1),
    rows: z.array(fillSchema).min(1),
    position_commissions: z
      .array(
        z.object({
          bot_name: text,
          symbol: text,
          security_type: text,
          lot_size: positive,
          security_lot_size: positive,
          commission_type: z.literal("Percent"),
          commission_value: nonnegative,
        }),
      )
      .min(1),
  }),
});
type Archive = {
  run: string;
  request: unknown;
  report: unknown;
  dataset: unknown;
  provenance: unknown;
  market: unknown;
};
type Observation = {
  key: string;
  side: "Buy" | "Sell";
  price: number;
  tick: number;
  quantity: number;
  reference: number;
};

function assertFact(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new Error(reason);
}
const near = (a: number, b: number, tolerance: number) => Math.abs(a - b) <= tolerance;
const withoutSteps = (x: object) => {
  const v = { ...x } as Record<string, unknown>;
  for (const k of ["slippage_steps", "slippage_to_simple_order", "slippage_to_stop_order"]) delete v[k];
  return v;
};
function inspectArchive(archive: Archive) {
  assertFact(/^ta_[0-9a-f]{32}$/.test(archive.run), "INVALID_ARCHIVE_RUN");
  const request = requestSchema.parse(archive.request),
    spec = request.spec;
  const provenance = z
    .object({
      strategy_version: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      engine_version: text,
      mcp_api_version: z.literal("V2"),
    })
    .parse(archive.provenance);
  assertFact(
    VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES.some((h) =>
      provenance.engine_version.endsWith(`+sha256:${h}`),
    ),
    "ENGINE_NOT_VERIFIED_FOR_MARKET_STRESS",
  );
  const dataset = datasetSchema.parse(archive.dataset),
    market = marketSchema.parse(archive.market);
  assertFact(
    isDeepStrictEqual(dataset, request.data) &&
      dataset.ticker === spec.ticker &&
      dataset.requested_from === spec.from &&
      dataset.requested_to === spec.to &&
      dataset.timeframe === (spec.timeframe ?? "Day") &&
      dataset.name === `${spec.ticker}.txt` &&
      market.ticker === dataset.ticker &&
      market.timeframe === dataset.timeframe &&
      market.sha256 === dataset.sha256 &&
      spec.from < spec.to &&
      market.candles.every((c) => spec.from <= c.date && c.date <= spec.to),
    "DATASET_OR_MARKET_IDENTITY_MISMATCH",
  );
  const report = reportSchema.parse(archive.report),
    config = report.tester_settings,
    exported = report.execution_export;
  assertFact(
    provenance.engine_version.endsWith(`+sha256:${exported.engine_sha256}`) &&
      config.engine_sha256 === exported.engine_sha256,
    "NATIVE_ENGINE_HASH_MISMATCH",
  );
  const robot = report.robots[0],
    source = robot.sources[0];
  let expectedParameters: Record<string, string | number>;
  if (spec.generated_id) {
    const generated = generatedProfile(spec.generated_id);
    assertFact(
      !spec.strategy && generated.strategy === request.strategy && generated.model !== "declarative",
      "ROBOT_PROFILE_UNVERIFIED",
    );
    expectedParameters = {
      Regime: "OnlyLong",
      "Volume type": "Contracts",
      Volume: 1,
      "Order type": "Market",
      "Slippage %": 0,
      [generated.axes[0]]: spec.fast,
      [generated.axes[1]]: spec.slow,
    };
  } else {
    const strategy = spec.strategy ?? "IntersectionOfTwoEma";
    assertFact(request.strategy === strategy, "ROBOT_PROFILE_UNVERIFIED");
    expectedParameters = researchRobot(strategy, spec.fast, spec.slow).parameters;
  }
  const nativeParameters = new Map(robot.parameters.map((p) => [p.name, p.value]));
  assertFact(
    nativeParameters.size === robot.parameters.length &&
      Object.entries(expectedParameters).every(([k, v]) => nativeParameters.get(k) === String(v)),
    "NATIVE_ROBOT_PARAMETER_MISMATCH",
  );
  // Native journal positions belong to the only simple tab, not just the panel.
  const nativeBotName = `${archive.run}tab0`;
  const stock = (type: string) => ["stock", "stocks"].includes(type.toLowerCase());
  const sharesVerified =
    exported.position_commissions.every(
      (p) => stock(p.security_type) && p.lot_size === p.security_lot_size,
    ) &&
    exported.orders.every(
      (o) =>
        stock(o.security_type) &&
        o.lot_size === o.security_lot_size &&
        o.requested_shares_quantity !== null &&
        o.executed_shares_quantity !== null &&
        near(o.requested_shares_quantity, o.requested_native_quantity * o.lot_size, 1e-8) &&
        near(o.executed_shares_quantity, o.executed_native_quantity * o.lot_size, 1e-8),
    ) &&
    exported.rows.every(
      (f) => f.shares_quantity !== null && near(f.shares_quantity, f.native_quantity * f.lot_size, 1e-8),
    );
  const unsupported = [
    !sharesVerified ? "NATIVE_SHARE_QUANTITY_UNVERIFIED" : null,
    exported.orders.some((o) => o.type_order !== "Market" || o.is_stop_or_profit)
      ? "NATIVE_UNSUPPORTED_ORDER_BRANCH"
      : null,
    exported.orders.some(
      (o) => o.state !== "Done" || o.executed_native_quantity !== o.requested_native_quantity,
    )
      ? "NATIVE_UNSUPPORTED_ORDER_STATE"
      : null,
  ].filter(Boolean);
  assertFact(!unsupported.length, unsupported.join(";"));
  assertFact(
    robot.name === archive.run &&
      report.robot_results[0].robot === archive.run &&
      source.security === dataset.name &&
      source.timeframe === dataset.timeframe &&
      source.commission_value === spec.commission_percent &&
      config.start_portfolio === spec.capital &&
      config.slippage_to_simple_order === spec.slippage_steps &&
      config.slippage_to_stop_order === spec.slippage_steps &&
      exported.position_commissions.every(
        (p) =>
          p.bot_name === nativeBotName &&
          p.symbol === dataset.name &&
          p.commission_value === spec.commission_percent,
      ),
    "NATIVE_CONFIG_MISMATCH",
  );
  const start = nativeMoscowTimestamp(config.time_start),
    end = nativeMoscowTimestamp(config.time_end);
  const cutoff = nativeMoscowTimestamp(exported.cutoff_native);
  assertFact(
    start < end && nativeMoscowTimestamp(exported.requested_end_native) === end && cutoff >= end,
    "NATIVE_INTERVAL_UNVERIFIED",
  );
  const normalized = normalizeNativeExecutions(archive.report, spec.ticker, true);
  assertFact(
    normalized.executions !== null &&
      normalized.closed_net_pnl !== null &&
      normalized.ignored_unfilled_count === 0 &&
      near(
        report.positions.reduce((sum, p) => sum + p.profit_abs, 0),
        report.statistics_full.profit_abs,
        1e-6,
      ) &&
      near(
        report.positions.reduce((sum, p) => sum + p.commission, 0),
        report.statistics_full.commission,
        0.001,
      ),
    "NATIVE_ACCOUNTING_UNVERIFIED",
  );
  const fills = new Map(normalized.executions.fills.map((f) => [f.id, f]));
  assertFact(fills.size === exported.rows.length, "DUPLICATE_OR_MISSING_NATIVE_FILL");
  const orders = new Map(exported.orders.map((o) => [o.order_ref, o]));
  assertFact(orders.size === exported.orders.length, "DUPLICATE_NATIVE_ORDER");
  assertFact(
    new Set(exported.orders.map((o) => o.order_number_user_native)).size === orders.size &&
      new Set(exported.orders.map((o) => o.order_number_market_native)).size === orders.size &&
      new Set(exported.rows.map((f) => f.trade_number_native)).size === exported.rows.length,
    "DUPLICATE_NATIVE_IDENTIFIERS",
  );
  const bars = new Map(
    market.candles.map((b) => [
      nativeMoscowTimestamp(`${b.date}T${b.time.slice(0, 2)}:${b.time.slice(2, 4)}:${b.time.slice(4)}`),
      b,
    ]),
  );
  assertFact(bars.size === market.candles.length && bars.size > 0, "AMBIGUOUS_MARKET_REFERENCE");
  const barTimes = [...bars.keys()].sort();
  const barIndexes = new Map(barTimes.map((time, index) => [time, index]));
  const orderMatches = new Map<string, number>(),
    observations: Observation[] = [];
  const observedOrders = new Set<string>();
  for (const actual of exported.rows) {
    const order = orders.get(actual.order_ref),
      fill = fills.get(actual.execution_id);
    assertFact(
      order &&
        fill &&
        order.position_ref === actual.position_ref &&
        order.position_number_native === actual.position_number_native &&
        order.order_number_user_native === actual.order_number_user_native &&
        order.order_number_market_native === actual.order_number_market_native &&
        actual.trade_parent_order_native === order.order_number_market_native &&
        actual.trade_position_native === String(order.position_number_native) &&
        actual.symbol === dataset.name &&
        order.bot_name === nativeBotName &&
        actual.bot_name === nativeBotName &&
        actual.position_symbol === dataset.name &&
        order.position_symbol === actual.position_symbol &&
        order.side === actual.side &&
        order.leg === actual.leg &&
        order.lot_size === actual.lot_size &&
        order.price_step === actual.price_step &&
        fill.price === actual.price &&
        fill.side === actual.side &&
        fill.quantity === actual.native_quantity * actual.lot_size &&
        (actual.side === "Buy" ? actual.leg === "open" : actual.leg === "close"),
      "NATIVE_ORDER_FILL_LINK_MISMATCH",
    );
    const orderTime = nativeMoscowTimestamp(order.time_create_native),
      fillTime = nativeMoscowTimestamp(actual.time_native);
    assertFact(
      orderTime >= start && orderTime < fillTime && fillTime <= end && fillTime <= cutoff,
      "NONCAUSAL_NATIVE_EXECUTION",
    );
    const reference = bars.get(fillTime)?.prices[0];
    const index = barIndexes.get(fillTime);
    const previous = index === undefined ? undefined : barTimes[index - 1];
    assertFact(
      reference !== undefined && previous !== undefined && previous <= orderTime,
      "NEXT_MARKET_CANDLE_REFERENCE_UNVERIFIED",
    );
    const expected = executionCost({
      quantity: fill.quantity * (actual.side === "Buy" ? 1 : -1),
      price: reference,
      commission_fraction: spec.commission_percent / 100,
      slippage_steps: spec.slippage_steps,
      tick_size: actual.price_step,
    });
    const tolerance = Math.max(1e-10, actual.price_step * 1e-7);
    assertFact(
      near(expected.fill_price, actual.price, tolerance) &&
        fill.commission !== null &&
        near(expected.commission, fill.commission, 1e-6),
      "NATIVE_SLIPPAGE_OR_COMMISSION_MISMATCH",
    );
    orderMatches.set(order.order_ref, (orderMatches.get(order.order_ref) ?? 0) + actual.native_quantity);
    assertFact(!observedOrders.has(order.order_ref), "PARTIAL_OR_MULTIPLE_NATIVE_FILLS_UNSUPPORTED");
    observedOrders.add(order.order_ref);
    // Native identifiers vary across runs. Match unique stable economic facts, not row index or price.
    const key = JSON.stringify([
      orderTime,
      fillTime,
      actual.leg,
      actual.side,
      actual.position_symbol,
      order.requested_native_quantity,
      actual.native_quantity,
      actual.lot_size,
      actual.price_step,
    ]);
    observations.push({
      key,
      side: actual.side,
      price: actual.price,
      tick: actual.price_step,
      quantity: fill.quantity,
      reference,
    });
  }
  for (const order of orders.values())
    assertFact(
      order.requested_native_quantity === order.executed_native_quantity &&
        near(orderMatches.get(order.order_ref) ?? 0, order.executed_native_quantity, 1e-8),
      "NATIVE_ORDER_VOLUME_UNCOVERED",
    );
  assertFact(new Set(observations.map((x) => x.key)).size === observations.length, "AMBIGUOUS_NATIVE_PAIR");
  assertFact(
    new Set(robot.parameters.map((p) => p.name)).size === robot.parameters.length,
    "AMBIGUOUS_ROBOT_PARAMETERS",
  );
  return {
    spec,
    provenance,
    dataset,
    market,
    strategy: request.strategy,
    parameters: robot.parameters.slice().sort((a, b) => a.name.localeCompare(b.name)),
    source,
    config,
    observations,
  };
}

/** Admission uses archive-derived evidence, including order chronology and per-fill fees. */
export function auditNativeFillCoverage(archive: Archive) {
  try {
    const declared = z
      .object({ spec: z.object({ conditional_execution_model: z.string().optional() }) })
      .parse(archive.request);
    if (declared.spec.conditional_execution_model)
      return {
        verified: false,
        reason:
          "Conditional candle research has no independently verified intrabar path, executable liquidity and per-fill costs for admission",
      };
    const run = inspectArchive(archive);
    if (!run.observations.length) return { verified: false, reason: "No witnessed executions" };
    return { verified: true, reason: null };
  } catch (error) {
    return {
      verified: false,
      reason:
        error instanceof z.ZodError
          ? "Missing native fill, market or cost evidence"
          : error instanceof Error
            ? error.message
            : "Unverified native fills",
    };
  }
}

/** Only matching independent native plain-Market runs with exact adverse tick fills qualify. No modeled prices or synthetic fees. */
export function verifyNativeSlippagePair(input: {
  base: Archive;
  stress: Archive;
  extraSlippageSteps: number;
}) {
  try {
    assertFact(input.base.run !== input.stress.run, "SAME_NATIVE_RUN");
    assertFact(
      Number.isInteger(input.extraSlippageSteps) &&
        input.extraSlippageSteps > 0 &&
        input.extraSlippageSteps <= 30,
      "INVALID_FROZEN_STRESS",
    );
    const base = inspectArchive(input.base),
      stress = inspectArchive(input.stress);
    assertFact(
      stress.spec.slippage_steps === base.spec.slippage_steps + input.extraSlippageSteps,
      "FROZEN_STRESS_MISMATCH",
    );
    assertFact(
      isDeepStrictEqual(withoutSteps(base.spec), withoutSteps(stress.spec)) &&
        isDeepStrictEqual(base.provenance, stress.provenance) &&
        isDeepStrictEqual(base.dataset, stress.dataset) &&
        isDeepStrictEqual(base.market, stress.market) &&
        base.strategy === stress.strategy &&
        isDeepStrictEqual(base.parameters, stress.parameters) &&
        isDeepStrictEqual(base.source, stress.source) &&
        isDeepStrictEqual(withoutSteps(base.config), withoutSteps(stress.config)),
      "PAIRED_ARCHIVE_IDENTITY_MISMATCH",
    );
    assertFact(base.observations.length === stress.observations.length, "NATIVE_FILL_COUNT_MISMATCH");
    const stressByKey = new Map(stress.observations.map((x) => [x.key, x]));
    const pairs = base.observations.map((before) => {
      const after = stressByKey.get(before.key);
      assertFact(after && before.reference === after.reference, "NATIVE_PAIRED_FILL_MISMATCH");
      const adverse = (after.price - before.price) * (before.side === "Buy" ? 1 : -1);
      assertFact(
        adverse > 0 &&
          near(adverse, input.extraSlippageSteps * before.tick, Math.max(1e-10, before.tick * 1e-7)),
        "NATIVE_ADVERSE_DELTA_NOT_OBSERVED",
      );
      return {
        side: before.side,
        quantity_shares: before.quantity,
        tick_size: before.tick,
        reference_price: before.reference,
        baseline_price: before.price,
        stressed_price: after.price,
        adverse_delta: adverse,
      };
    });
    return {
      status: "VERIFIED" as const,
      identity_verified: true,
      reason: null,
      matched_fills: pairs.length,
      model: MODEL,
      baseline_steps: base.spec.slippage_steps,
      stress_steps: stress.spec.slippage_steps,
      pairs,
    };
  } catch (error) {
    return {
      status: "NOT_APPLICABLE" as const,
      identity_verified: false,
      reason:
        error instanceof z.ZodError
          ? "NATIVE_ARCHIVE_SCHEMA_OR_BRANCH_UNSUPPORTED"
          : error instanceof Error
            ? error.message
            : "NATIVE_ARCHIVE_UNVERIFIABLE",
      matched_fills: 0,
      model: MODEL,
      pairs: [],
    };
  }
}
