// SPDX-License-Identifier: Apache-2.0

import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { clockInput, dailySignalClock, EXCHANGE_EVENT_MODEL, instant } from "./exchange-clock.js";
import {
  PRINT_PARTICIPATION_MODEL,
  type PrintBucket,
  replayPrintParticipation,
} from "./exchange-print-model.js";
import { feedSchema, orderSchema, replayExchangeOrder } from "./exchange-replay.js";
import {
  corporateLedgerInput,
  evaluateCorporateTotalReturn,
  evaluateCorporateTotalReturnPrefix,
} from "./osdata-corporate-ledger.js";
import {
  calculatePositionSizing,
  type PositionSizingInput,
  positionSizingSchema,
} from "./position-sizing.js";
import { executionCost, type Fill, financialMetrics, markToMarket } from "./quant-foundation.js";

type Replay = Parameters<typeof replayExchangeOrder>[0];
type Mark = Parameters<typeof markToMarket>[2][number];
type Decision = Replay & {
  symbol: string;
  printBucket?: PrintBucket;
  /** Capital and inventory fields must describe the ledger immediately before signal. */
  sizing?: PositionSizingInput;
};
const corporateProof = corporateLedgerInput
  .omit({ capital: true, marks: true, fills: true })
  .extend({ symbol: z.string().min(1) });
type CorporateProof = z.infer<typeof corporateProof>;
type CorporateLedger = ReturnType<typeof evaluateCorporateTotalReturn>;

const fixtureInput = z.strictObject({
  scope: z.literal("TEST_ONLY"),
  initialCapital: z.number().finite().positive(),
  corporateEvents: z.enum(["VERIFIED_NONE", "INCOMPLETE", "PRESENT"]),
  corporate: corporateProof.optional(),
  periodsPerYear: z.number().finite().positive(),
  marks: z
    .array(
      z.strictObject({
        time: z.iso.datetime({ offset: true }),
        prices: z.record(z.string().min(1), z.number().finite().positive()),
      }),
    )
    .min(1)
    .max(10000),
  decisions: z
    .array(
      z.strictObject({
        symbol: z.string().regex(/^TEST_[A-Z0-9_]+$/),
        clock: clockInput,
        feed: feedSchema,
        order: orderSchema,
        through: instant,
        cancelAt: instant.optional(),
        sizing: positionSizingSchema.optional(),
      }),
    )
    .max(250),
});
// The same ledger shape is used by a reviewed real-source adapter. This schema
// only validates structure; the source adapter must independently authenticate
// clock, phase, book and coverage provenance before this input can be used.
const developmentL2Input = fixtureInput.extend({
  scope: z.literal("DEVELOPMENT_ONLY"),
  decisions: z
    .array(
      fixtureInput.shape.decisions.element.extend({
        symbol: z.string().regex(/^[A-Z0-9]{1,16}$/),
      }),
    )
    .max(250),
});
export function decodeDevelopmentL2(raw: unknown) {
  const { corporate, ...input } = developmentL2Input.parse(raw);
  return {
    ...input,
    ...(corporate === undefined ? {} : { corporate }),
    decisions: input.decisions.map(({ clock, cancelAt, sizing, ...d }) => ({
      ...d,
      clock: dailySignalClock(clock),
      ...(cancelAt === undefined ? {} : { cancelAt }),
      ...(sizing === undefined ? {} : { sizing }),
    })),
  };
}

/** Explicit operator-only synthetic QA. Never imports a sealed/real-market run. */
export function runExchangeLedgerFixture(raw: unknown) {
  const { corporate, ...input } = fixtureInput.parse(raw);
  if (corporate && corporate.symbol !== "TEST_" + corporate.identity.ticker)
    throw Error("Synthetic corporate identity mismatch");
  return replayExchangeLedger({
    ...input,
    ...(corporate === undefined ? {} : { corporate }),
    decisions: input.decisions.map(({ clock, cancelAt, sizing, ...d }) => ({
      ...d,
      clock: dailySignalClock(clock),
      ...(cancelAt === undefined ? {} : { cancelAt }),
      ...(sizing === undefined ? {} : { sizing }),
    })),
  });
}

/**
 * Reviewed, long-only, sequential counterfactual execution on already validated
 * signals. No real orders, and no native or final admission certification.
 * Corporate cases reuse the scoped single-asset raw-share ledger, including
 * prefix equity and cash after rebases and dividends.
 */
export function replayExchangeLedger(input: {
  scope: "TEST_ONLY" | "DEVELOPMENT_ONLY";
  initialCapital: number;
  corporateEvents: "VERIFIED_NONE" | "INCOMPLETE" | "PRESENT" | "INTRADAY_RAW_PROVISIONAL";
  executionVariant?: typeof PRINT_PARTICIPATION_MODEL;
  corporate?: CorporateProof;
  periodsPerYear: number;
  decisions: readonly Decision[];
  marks: Mark[];
}) {
  if (
    !["TEST_ONLY", "DEVELOPMENT_ONLY"].includes(input.scope) ||
    !Number.isFinite(input.initialCapital) ||
    input.initialCapital <= 0 ||
    !Number.isFinite(input.periodsPerYear) ||
    input.periodsPerYear <= 0 ||
    !input.marks.length
  )
    throw Error("Invalid exchange ledger scenario");
  // Copy the input identity from JSON-compatible data; no clock or cost changes during replay.
  const fingerprint = arcFingerprint(
    JSON.parse(JSON.stringify({ model: EXCHANGE_EVENT_MODEL, ledger_version: 1, ...input })),
  );
  const fills: Fill[] = [];
  const orders: {
    symbol: string;
    result: ReturnType<typeof replayExchangeOrder> | ReturnType<typeof replayPrintParticipation>;
    sizing: ReturnType<typeof calculatePositionSizing> | null;
  }[] = [];
  function modeledMetrics(points: readonly { time: string; equity: number | null }[] | null) {
    if (!points) return null;
    const e = points.map((p) => p.equity);
    const m = financialMetrics(e, input.periodsPerYear);
    const times = points.map((p) => Date.parse(p.time));
    const step = times[1] === undefined ? null : times[1] - times[0]!;
    if (m.status !== "COMPUTED" || step === null) return m;
    const regular = times.slice(1).every((t, i) => t - times[i]! === step);
    if (regular && input.scope === "TEST_ONLY")
      return { ...m, frequency_status: "DECLARED_TEST_PERIODS" as const };
    return {
      ...m,
      annual_return: null,
      sharpe: null,
      volatility: null,
      sortino: null,
      calmar: null,
      frequency_status: regular ? ("UNVERIFIED_FREQUENCY" as const) : ("IRREGULAR_MARKS" as const),
    };
  }
  const result = (
    reason: string | null,
    ledger: ReturnType<typeof markToMarket> | null,
    corporateLedger: CorporateLedger | null = null,
  ) => ({
    model: EXCHANGE_EVENT_MODEL,
    ledger_version: 1,
    scope: input.scope,
    execution_variant: input.executionVariant ?? "VISIBLE_L2",
    corporate_status:
      input.corporateEvents === "INTRADAY_RAW_PROVISIONAL"
        ? "UNVERIFIED_EXCLUDED_FROM_PRICE_ONLY_LEDGER"
        : input.corporateEvents,
    fingerprint,
    status: reason ? "UNDETERMINED" : "MODELED",
    reason,
    orders,
    ledger,
    corporate_ledger: corporateLedger,
    metrics: reason
      ? null
      : modeledMetrics(
          ledger?.reconciled
            ? ledger.points
            : corporateLedger?.status === "COMPUTED"
              ? corporateLedger.points
              : null,
        ),
    native_reconciled: false,
    permits_admission: false,
  });
  const corporate = input.corporate;
  const printMode = input.executionVariant === PRINT_PARTICIPATION_MODEL;
  const provisional = input.corporateEvents === "INTRADAY_RAW_PROVISIONAL";
  const civilDay = (t: string | number) =>
    new Date((typeof t === "number" ? t : Date.parse(t)) + 10800000).toISOString().slice(0, 10);
  if (printMode && input.scope !== "DEVELOPMENT_ONLY") return result("INVALID_PRINT_MODEL_SCOPE", null);
  if (
    provisional &&
    (!printMode ||
      input.marks.some((m) => civilDay(m.time) !== civilDay(input.marks[0]!.time)) ||
      input.decisions.some((d) => civilDay(d.through) !== civilDay(input.marks[0]!.time)))
  )
    return result("UNVERIFIED_CORPORATE_SCOPE", null);
  if (input.corporateEvents === "INCOMPLETE" || (input.corporateEvents === "PRESENT") !== !!corporate)
    return result("CORPORATE_ACCOUNTING_NOT_ESTABLISHED", null);
  if (
    corporate &&
    (input.decisions.some((d) => d.symbol !== corporate.symbol) ||
      Date.parse(input.marks[0]!.time) !== Date.parse(corporate.from) ||
      Date.parse(input.marks.at(-1)!.time) !== Date.parse(corporate.to))
  )
    return result("CORPORATE_SCOPE_OR_MARKS_MISMATCH", null);
  function corporateRequest() {
    const { symbol, ...proof } = corporate!;
    return {
      ...proof,
      capital: input.initialCapital,
      marks: input.marks.map((m) => ({ time: m.time, available_at: m.time, price: m.prices[symbol] })),
      fills: fills.map(({ symbol: _symbol, ...f }, index) => ({
        ...f,
        id: "modeled-" + index,
        sequence: index,
      })),
    };
  }
  // Validate marks up front even if no orders. Initial point provides the capital baseline.
  markToMarket(input.initialCapital, [], input.marks);
  let lastEnd = -Infinity;
  const consumed = new Set<string>();
  for (const d of input.decisions) {
    const clock = dailySignalClock({
      tradingDate: d.clock.tradingDate,
      phases: d.clock.phases,
      fullDayPhasesVerified: d.clock.fullDayPhasesVerified,
      signalBar: d.clock.signalBar,
      finalizedAt: d.clock.finalizedAt,
      availableAt: d.clock.availableAt,
      signalAt: d.clock.signalAt,
      submittedAt: d.clock.submittedAt,
      acceptedAt: d.clock.acceptedAt,
    });
    if (
      !d.symbol ||
      (!printMode && clock.status !== "READY") ||
      clock.signalAt === null ||
      clock.acceptedAt === null ||
      clock.signalAt <= lastEnd ||
      Date.parse(input.marks[0]!.time) >= clock.signalAt
    )
      return result("UNVERIFIED_OR_OVERLAPPING_DECISION", null);
    const mark = input.marks.find((m) => Date.parse(m.time) === clock.signalAt);
    if (!mark) return result("MISSING_CAUSAL_DECISION_MARK", null);
    const prior = corporate ? null : markToMarket(input.initialCapital, fills, [mark]);
    const adjusted = corporate ? evaluateCorporateTotalReturnPrefix(corporateRequest(), mark.time) : null;
    if (corporate ? adjusted?.status !== "COMPUTED" : !prior?.reconciled)
      return result("INCOMPLETE_DECISION_PORTFOLIO", null);
    const point = adjusted?.points?.at(-1) ?? prior!.points[0]!;
    const held =
      adjusted?.points?.at(-1)?.shares ??
      prior?.points[0]?.holdings.find((p) => p.symbol === d.symbol)?.quantity ??
      0;
    let sizing: ReturnType<typeof calculatePositionSizing> | null = null;
    if (d.order.side === "BUY") {
      if (!d.sizing) return result("MISSING_POSITION_SIZING", null);
      const c = d.sizing.context;
      if (
        Date.parse(c.decision_at) !== clock.signalAt ||
        c.equity !== point.equity ||
        c.cash !== point.cash ||
        c.current_aggregate_exposure !== point.market_value ||
        c.existing_shares !== held ||
        c.exchange_lot_shares !== d.order.lotSize ||
        c.tick_size !== d.order.tickSize ||
        c.commission_fraction !== d.order.commissionFraction ||
        c.slippage_steps !== d.order.slippageSteps ||
        c.fixed_order_fee !== 0 ||
        c.reference_price !== mark.prices[d.symbol]
      )
        return result("POSITION_SIZING_CONTEXT_MISMATCH", null);
      sizing = calculatePositionSizing(d.sizing);
      if (sizing.status !== "SIZED" || sizing.exchange_lots !== d.order.lots)
        return result("SUBMITTED_SIZE_MISMATCH", null);
    } else if (d.order.lots * d.order.lotSize > held) return result("SHORT_INVENTORY_UNSUPPORTED", null);
    if (printMode && (!d.printBucket || d.cancelAt !== undefined))
      return result("MISSING_PRINT_WINDOW", null);
    const replay = printMode
      ? replayPrintParticipation(clock, d.printBucket!, d.order, d.through)
      : replayExchangeOrder({ ...d, clock });
    orders.push({ symbol: d.symbol, result: replay, sizing });
    if (replay.status === "UNDETERMINED") return result(replay.reason ?? "UNDETERMINED_EXECUTION", null);
    if (
      corporate?.events.some((e) => {
        const events = e.kind === "DIVIDEND" ? [e.entitlement_at, e.payment_at] : [e.effective_at];
        return events.some(
          (t) =>
            t !== null && Date.parse(t) > clock.signalAt! && Date.parse(t) <= (replay.stateAt ?? d.through),
        );
      })
    )
      return result("CORPORATE_EVENT_DURING_ORDER_LIFECYCLE", null);
    let cash = point.cash,
      notional = 0;
    for (const f of replay.fills) {
      // Reusing a consumed visible level in another order without a fresh identity
      // would assert unobserved replenishment.
      const key = JSON.stringify([d.symbol, f.levelId]);
      if (consumed.has(key)) return result("CROSS_ORDER_LIQUIDITY_UNCERTAIN", null);
      const quantity = (d.order.side === "BUY" ? 1 : -1) * f.shares;
      cash -= quantity * f.price + f.commission;
      if (cash < -1e-8) return result("INSUFFICIENT_CASH_AT_EXECUTION", null);
      notional += Math.abs(quantity) * f.price;
      fills.push({
        time: new Date(f.at).toISOString(),
        symbol: d.symbol,
        quantity,
        price: f.price,
        fee: f.commission,
      });
    }
    if (d.order.side === "BUY" && d.sizing) {
      const c = d.sizing.context;
      if (
        notional + held * c.reference_price! > c.max_position_value! + 1e-8 ||
        notional + point.market_value! > c.max_aggregate_exposure! + 1e-8
      )
        return result("POSITION_EXPOSURE_LIMIT_EXCEEDED_AT_EXECUTION", null);
      if (
        sizing?.status === "SIZED" &&
        sizing.risk.stop_distance !== null &&
        sizing.risk.risk_budget !== null
      ) {
        // Conservative fixed stop at the original decision price minus the
        // verified distance, with the same adverse exit cost assumption.
        const stop = executionCost({
          price: c.reference_price! - sizing.risk.stop_distance,
          quantity: -1,
          commission_fraction: d.order.commissionFraction,
          slippage_steps: d.order.slippageSteps,
          tick_size: d.order.tickSize,
        });
        const risk =
          held * sizing.risk.risk_per_share_including_costs! +
          replay.fills.reduce(
            (n, f) =>
              n + Math.max(0, (f.price - stop.fill_price + stop.commission) * f.shares + f.commission),
            0,
          );
        if (risk > sizing.risk.risk_budget + 1e-8) return result("RISK_BUDGET_EXCEEDED_AT_EXECUTION", null);
      }
    }
    for (const f of replay.fills) consumed.add(JSON.stringify([d.symbol, f.levelId]));
    // A live remainder can be shown, but cannot be used as completed exposure for a next signal.
    if (replay.status === "ACTIVE" || replay.status === "PARTIAL")
      return result("ACTIVE_REMAINDER_AT_OBSERVATION_CUTOFF", null);
    lastEnd = replay.stateAt ?? d.through;
  }
  if (corporate) {
    if (Date.parse(input.marks.at(-1)!.time) < lastEnd)
      return result("TERMINAL_MARK_OR_LIFECYCLE_INCOMPLETE", null);
    const ledger = evaluateCorporateTotalReturn(corporateRequest());
    return ledger.status === "COMPUTED"
      ? result(null, null, ledger)
      : result(ledger.reason ?? "CORPORATE_LEDGER_UNAVAILABLE", null, ledger);
  }
  const ledger = markToMarket(input.initialCapital, fills, input.marks);
  if (provisional && ledger.points.at(-1)?.holdings.some((p) => p.quantity !== 0))
    return result("PROVISIONAL_CORPORATE_LEDGER_REQUIRES_FLAT_TERMINAL_INVENTORY", null);
  if (!ledger.reconciled || Date.parse(input.marks.at(-1)!.time) < lastEnd)
    return result("TERMINAL_MARK_OR_LIFECYCLE_INCOMPLETE", null);
  return result(null, ledger);
}
