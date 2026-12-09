// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { dailySignalClock, EXCHANGE_EVENT_MODEL, instant, phasesSchema } from "./exchange-clock.js";
import { executionCost } from "./quant-foundation.js";

const positive = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const sequence = instant;
const level = z.strictObject({ id: z.string().min(1), priceTicks: positive, lots: positive });
const event = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("BOOK"),
    at: instant,
    seq: sequence,
    bids: z.array(level),
    asks: z.array(level),
  }),
  z.strictObject({
    kind: z.literal("TRADE"),
    at: instant,
    seq: sequence,
    priceTicks: positive,
    lots: positive,
  }),
]);
export const feedSchema = z
  .strictObject({
    from: instant,
    to: instant,
    complete: z.boolean(),
    kind: z.enum(["L2", "TRADES", "SECONDS", "MINUTES"]),
    phases: phasesSchema,
    events: z.array(event),
    tradesComplete: z.boolean().optional(),
  })
  .refine((f) => f.from <= f.to, "Coverage interval is reversed");
type Feed = z.input<typeof feedSchema>;
type Book = Extract<z.infer<typeof event>, { kind: "BOOK" }>;
export const orderSchema = z
  .strictObject({
    side: z.enum(["BUY", "SELL"]),
    type: z.enum(["MARKET", "LIMIT"]),
    lots: positive,
    limitTicks: positive.optional(),
    tickSize: z.number().finite().positive(),
    lotSize: positive,
    slippageSteps: z.number().int().min(0).max(1000),
    commissionFraction: z.number().min(0).max(1),
    acceptedSeq: sequence.optional(),
  })
  .refine(
    (o) => (o.type === "LIMIT") === (o.limitTicks !== undefined),
    "Limit price required only for Limit orders",
  );
type Order = z.input<typeof orderSchema>;
type Fill = {
  at: number;
  seq: number;
  levelId: string;
  referenceTicks: number;
  fillTicks: number;
  lots: number;
  shares: number;
  price: number;
  commission: number;
  slippage: number;
  basis: "MODELED_VISIBLE_LIQUIDITY";
};
type Status = "ACTIVE" | "PARTIAL" | "FILLED" | "CANCELLED" | "EXPIRED" | "UNDETERMINED";

function phaseAt(feed: Feed, t: number) {
  return feed.phases.find((p) => p.start <= t && t < p.end);
}
function validBook(book: Book) {
  const all = [...book.asks, ...book.bids];
  return (
    new Set(all.map((l) => l.id)).size === all.length &&
    book.asks.every((l, i) => !i || book.asks[i - 1]!.priceTicks <= l.priceTicks) &&
    book.bids.every((l, i) => !i || book.bids[i - 1]!.priceTicks >= l.priceTicks) &&
    (!book.bids.length || !book.asks.length || book.bids[0]!.priceTicks < book.asks[0]!.priceTicks)
  );
}
function windowIssue(feed: Feed, start: number, end: number, includeEnd: boolean) {
  if (!feed.complete || feed.from > start || feed.to < end) return "INCOMPLETE_FEED_COVERAGE";
  const phases = feed.phases.filter((p) => p.end > start && (includeEnd ? p.start <= end : p.start < end));
  let cursor = start;
  for (const p of phases) {
    if (p.start > cursor) return "UNKNOWN_SESSION_PHASE";
    if (p.kind === "AUCTION") return "AUCTION_ALLOCATION_UNOBSERVED";
    cursor = p.end;
  }
  return cursor < end || (includeEnd && !phaseAt(feed, end)) ? "UNKNOWN_SESSION_PHASE" : null;
}

/** A bounded historical simulation. L2 must identify persistent liquidity across snapshots.
 * A caller's declaration of feed completeness never constitutes an ARC admission certificate. */
export function replayExchangeOrder(input: {
  clock: ReturnType<typeof dailySignalClock>;
  feed: Feed;
  order: Order;
  through: number;
  cancelAt?: number;
}) {
  const { tradingDate, phases, finalizedAt, availableAt, signalAt, submittedAt, acceptedAt } = input.clock;
  const clock = dailySignalClock({
    tradingDate,
    fullDayPhasesVerified: input.clock.fullDayPhasesVerified,
    signalBar: input.clock.signalBar,
    phases,
    finalizedAt,
    availableAt,
    signalAt,
    submittedAt,
    acceptedAt,
  });
  const order = orderSchema.parse(input.order),
    feed = feedSchema.parse(input.feed);
  const through = instant.parse(input.through),
    cancel = input.cancelAt === undefined ? null : instant.parse(input.cancelAt);
  const fills: Fill[] = [];
  let remaining = order.lots;
  const result = (status: Status, reason: string | null, at: number | null) => ({
    model: EXCHANGE_EVENT_MODEL,
    status,
    reason,
    fills,
    remainingLots: remaining,
    stateAt: at,
    expiresAt: clock.expiresAt,
    permits_admission: false,
    basis: "COUNTERFACTUAL_ORDER_ON_HISTORICAL_BOOK" as const,
  });
  if (clock.status !== "READY" || acceptedAt === null || clock.expiresAt === null)
    return result("UNDETERMINED", clock.reason, null);
  if (through < acceptedAt || (cancel !== null && cancel < acceptedAt))
    return result("UNDETERMINED", "ORDER_NOT_YET_ACCEPTED", null);
  const expiry = clock.expiresAt,
    end = Math.min(through, expiry, cancel ?? Infinity);
  const inclusive = end < expiry && end !== cancel;
  // The same-day session facts used to finalize the signal must agree with
  // execution observations. Compare only up to the evaluated event (no lookahead).
  const dayStart = Date.parse(clock.tradingDate + "T00:00:00+03:00"),
    dayEnd = dayStart + 86400000;
  function checkedWindow(start: number, stop: number, includeEnd: boolean) {
    const issue = windowIssue(feed, start, stop, includeEnd);
    if (issue) return issue;
    for (const p of feed.phases) {
      const left = Math.max(p.start, start, dayStart),
        right = Math.min(p.end, stop + (includeEnd ? 1 : 0), dayEnd);
      if (left >= right) continue;
      let matched = 0;
      for (const known of clock.phases) {
        const overlap = Math.min(right, known.end) - Math.max(left, known.start);
        if (overlap <= 0) continue;
        if (known.kind !== p.kind) return "PHASE_EVIDENCE_CONFLICT";
        matched += overlap;
      }
      if (matched < right - left && p.kind !== "CLOSED") return "PHASE_EVIDENCE_CONFLICT";
    }
    return null;
  }
  if (cancel === acceptedAt) return result("CANCELLED", "CONFIRMED_CANCELLATION", cancel);
  if (feed.kind !== "L2") return result("UNDETERMINED", "NO_IDENTIFIABLE_EXECUTABLE_LIQUIDITY", null);
  // Coverage and session checks are advanced with each observation, never using a later bar for a prior fill.
  const used = new Map<string, number>();
  const identities = new Map<string, string>();
  const buy = order.side === "BUY";
  function take(book: Book, at: number) {
    for (const l of buy ? book.asks : book.bids) {
      if (!remaining) break;
      if (
        order.limitTicks !== undefined &&
        (buy ? l.priceTicks > order.limitTicks : l.priceTicks < order.limitTicks)
      )
        break;
      const available = Math.max(0, l.lots - (used.get(l.id) ?? 0)),
        lots = Math.min(remaining, available);
      if (!lots) continue;
      const steps = Math.min(
        order.slippageSteps,
        order.limitTicks === undefined ? Infinity : Math.abs(order.limitTicks - l.priceTicks),
      );
      const fillTicks = l.priceTicks + (buy ? steps : -steps);
      const shares = lots * order.lotSize;
      if (fillTicks <= 0 || !Number.isSafeInteger(fillTicks) || !Number.isSafeInteger(shares)) return false;
      const cost = executionCost({
        price: l.priceTicks * order.tickSize,
        quantity: buy ? shares : -shares,
        tick_size: order.tickSize,
        slippage_steps: steps,
        commission_fraction: order.commissionFraction,
      });
      fills.push({
        at,
        seq: book.seq,
        levelId: l.id,
        referenceTicks: l.priceTicks,
        fillTicks,
        lots,
        shares,
        price: cost.fill_price,
        commission: cost.commission,
        slippage: cost.slippage,
        basis: "MODELED_VISIBLE_LIQUIDITY",
      });
      used.set(l.id, (used.get(l.id) ?? 0) + lots);
      remaining -= lots;
    }
    return true;
  }
  let previous: Feed["events"][number] | undefined,
    activeBook: Book | undefined,
    initialized = false;
  const initialPhase = phaseAt(feed, acceptedAt);
  // A book from the previous phase cannot establish opening liquidity after a halt.
  const restarts = feed.phases.filter((p) => p.kind === "CONTINUOUS" && p.start > acceptedAt);
  let restartIndex = 0;
  function missedOpening(until: number, inclusive: boolean, event?: Feed["events"][number]) {
    const opening = restarts[restartIndex]?.start;
    if (opening === undefined || opening > until || (!inclusive && opening === until)) return false;
    if (event?.kind === "BOOK" && event.at === opening) {
      restartIndex++;
      return false;
    }
    return true;
  }
  const initialIssue = checkedWindow(acceptedAt, acceptedAt, true);
  if (initialIssue) return result("UNDETERMINED", initialIssue, null);
  function bookIssue(book: Book, at: number) {
    if (!take(book, at)) return "INVALID_MODELED_PRICE_OR_SIZE";
    if (remaining && order.type === "LIMIT" && feed.tradesComplete !== true)
      return "PASSIVE_TRADE_COVERAGE_UNKNOWN";
    return null;
  }
  const initialize = () => {
    initialized = true;
    if (initialPhase?.kind !== "CONTINUOUS") return null;
    if (!activeBook || phaseAt(feed, activeBook.at) !== initialPhase) return "INITIAL_BOOK_UNKNOWN";
    return bookIssue(activeBook, acceptedAt);
  };
  const relevant = feed.events.filter((e) => e.at >= feed.from && (inclusive ? e.at <= end : e.at < end));
  if (relevant.some((e, i) => i > 0 && (e.at < relevant[i - 1]!.at || e.seq <= relevant[i - 1]!.seq)))
    return result("UNDETERMINED", "UNORDERED_OR_DUPLICATED_EVENTS", null);
  for (const e of relevant) {
    if (e.at > feed.to) return result("UNDETERMINED", "EVENT_OUTSIDE_FEED", null);
    if (e.at === acceptedAt && (order.acceptedSeq === undefined || order.acceptedSeq === e.seq))
      return result("UNDETERMINED", "AMBIGUOUS_ACCEPTANCE_SEQUENCE", acceptedAt);
    const before = e.at < acceptedAt || (e.at === acceptedAt && e.seq < order.acceptedSeq!);
    if (!before) {
      if (!initialized) {
        const issue = initialize();
        if (issue) return result("UNDETERMINED", issue, acceptedAt);
        if (!remaining) return result("FILLED", null, acceptedAt);
      }
      const issue = checkedWindow(previous ? Math.max(acceptedAt, previous.at) : acceptedAt, e.at, true);
      if (issue) return result("UNDETERMINED", issue, e.at);
      if (missedOpening(e.at, true, e)) return result("UNDETERMINED", "REOPENING_BOOK_UNKNOWN", e.at);
    }
    previous = e;
    if (e.kind === "TRADE") {
      activeBook = undefined;
      if (
        !before &&
        order.limitTicks !== undefined &&
        phaseAt(feed, e.at)?.kind === "CONTINUOUS" &&
        (buy ? e.priceTicks <= order.limitTicks : e.priceTicks >= order.limitTicks)
      )
        return result("UNDETERMINED", "PASSIVE_QUEUE_POSITION_UNKNOWN", e.at);
      continue;
    }
    if (!validBook(e)) return result("UNDETERMINED", "INVALID_BOOK", e.at);
    for (const [side, levels] of [
      ["BID", e.bids],
      ["ASK", e.asks],
    ] as const) {
      for (const l of levels) {
        const identity = side + ":" + l.priceTicks;
        if (identities.has(l.id) && identities.get(l.id) !== identity)
          return result("UNDETERMINED", "LIQUIDITY_ID_REUSED", e.at);
        identities.set(l.id, identity);
      }
    }
    activeBook = e;
    if (!before && phaseAt(feed, e.at)?.kind === "CONTINUOUS") {
      const bookError = bookIssue(e, e.at);
      if (bookError) return result("UNDETERMINED", bookError, e.at);
      if (!remaining) return result("FILLED", null, e.at);
    }
  }
  if (!initialized) {
    const issue = initialize();
    if (issue) return result("UNDETERMINED", issue, acceptedAt);
    if (!remaining) return result("FILLED", null, acceptedAt);
  }
  const issue = checkedWindow(previous ? Math.max(previous.at, acceptedAt) : acceptedAt, end, inclusive);
  if (issue) return result("UNDETERMINED", issue, end);
  if (missedOpening(end, inclusive)) return result("UNDETERMINED", "REOPENING_BOOK_UNKNOWN", end);
  if (end === expiry) return result("EXPIRED", "MODELED_TIF_ELAPSED", end);
  if (end === cancel) return result("CANCELLED", "CONFIRMED_CANCELLATION", end);
  return result(remaining === order.lots ? "ACTIVE" : "PARTIAL", null, end);
}

/** Protective triggers consume ordered exchange prints. Child submission/acceptance are distinct events. */
export function firstOcoTrigger(input: {
  feed: Feed;
  armedAt: number;
  armedSeq?: number;
  through: number;
  side: "LONG" | "SHORT";
  stopTicks: number;
  profitTicks: number;
}) {
  const f = feedSchema.parse(input.feed);
  const start = instant.parse(input.armedAt),
    end = instant.parse(input.through);
  const stop = positive.parse(input.stopTicks),
    profit = positive.parse(input.profitTicks);
  const long = z.enum(["LONG", "SHORT"]).parse(input.side) === "LONG";
  if (input.armedSeq !== undefined) sequence.parse(input.armedSeq);
  const unknown = (reason: string) => ({ status: "UNDETERMINED" as const, reason, trigger: null });
  if (end < start || (long ? stop >= profit : profit >= stop)) return unknown("INVALID_BRACKET");
  if (f.kind !== "TRADES" && !(f.kind === "L2" && f.tradesComplete)) return unknown("NO_ORDERED_TRADE_TAPE");
  const events = f.events.filter((e) => e.at >= start && e.at <= end);
  if (events.some((e, i) => i > 0 && (e.at < events[i - 1]!.at || e.seq <= events[i - 1]!.seq)))
    return unknown("UNORDERED_OR_DUPLICATED_EVENTS");
  for (const e of events) {
    const issue = windowIssue(f, start, e.at, true);
    if (issue) return unknown(issue);
    if (e.kind !== "TRADE" || phaseAt(f, e.at)?.kind !== "CONTINUOUS") continue;
    if (e.at === start) {
      if (input.armedSeq === undefined || input.armedSeq === e.seq) return unknown("AMBIGUOUS_ARM_SEQUENCE");
      if (e.seq < input.armedSeq) continue;
    }
    const kind = (long ? e.priceTicks <= stop : e.priceTicks >= stop)
      ? "STOP"
      : (long ? e.priceTicks >= profit : e.priceTicks <= profit)
        ? "PROFIT"
        : null;
    if (kind)
      return {
        status: "TRIGGERED" as const,
        reason: null,
        trigger: { kind, at: e.at, seq: e.seq, priceTicks: e.priceTicks },
        sibling: "CANCELLED_BY_OCO" as const,
      };
  }
  const issue = windowIssue(f, start, end, true);
  return issue ? unknown(issue) : { status: "ARMED" as const, reason: null, trigger: null };
}

/** For the original robot both protective children are market orders. A trigger print
 * can cancel its sibling, but cannot provide executable size or an exchange ACK. */
export function replayOcoMarketExit(input: {
  bracket: Parameters<typeof firstOcoTrigger>[0];
  child: Parameters<typeof replayExchangeOrder>[0];
}) {
  const trigger = firstOcoTrigger({
    ...input.bracket,
    through: Math.min(input.bracket.through, input.child.through),
  });
  if (!trigger.trigger) return { trigger, child: null };
  const event = trigger.trigger,
    child = input.child;
  const side = input.bracket.side === "LONG" ? "SELL" : "BUY";
  const { submittedAt, acceptedAt, signalAt } = child.clock;
  if (
    child.order.type !== "MARKET" ||
    child.order.side !== side ||
    submittedAt === null ||
    acceptedAt === null ||
    signalAt === null ||
    signalAt < event.at ||
    submittedAt < event.at ||
    (acceptedAt === event.at &&
      (child.order.acceptedSeq === undefined || child.order.acceptedSeq <= event.seq))
  ) {
    return {
      trigger,
      child: { status: "UNDETERMINED", reason: "CHILD_SUBMISSION_OR_SEQUENCE_UNCONFIRMED", fills: [] },
    };
  }
  return { trigger, child: replayExchangeOrder(child) };
}
