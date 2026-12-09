// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { marketIdentity } from "./osdata-market-evidence.js";
import { compareBenchmark } from "./quant-foundation.js";

const timestamp = z.iso.datetime({ offset: true });
const money = z.number().finite().nonnegative();
const shares = z.number().int().min(-Number.MAX_SAFE_INTEGER).max(Number.MAX_SAFE_INTEGER);
const ratio = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const eventBase = { id, available_at: timestamp };
const activity = z.discriminatedUnion("kind", [
  z.strictObject({
    ...eventBase,
    kind: z.literal("DIVIDEND"),
    entitlement_at: timestamp,
    net_per_share: money.nullable(),
    payment_at: timestamp.nullable(),
  }),
  z.strictObject({
    ...eventBase,
    kind: z.enum(["SPLIT", "CONSOLIDATION"]),
    effective_at: timestamp,
    new_shares: ratio,
    old_shares: ratio,
  }),
  z.strictObject({ ...eventBase, kind: z.literal("UNSUPPORTED"), effective_at: timestamp, description: id }),
]);
const bounds = { from: timestamp, to: timestamp, identity: marketIdentity };
export const corporateLedgerInput = z.strictObject({
  ...bounds,
  capital: money.positive(),
  price_basis: z.enum(["RAW_UNADJUSTED", "ADJUSTED", "UNKNOWN"]),
  coverage: z
    .strictObject({ ...bounds, status: z.enum(["COMPLETE", "PARTIAL", "UNKNOWN"]), source_ref: hash })
    .nullable(),
  events: z.array(activity),
  fills: z.array(
    z.strictObject({
      id,
      time: timestamp,
      sequence: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
      quantity: shares.refine((n) => n !== 0),
      price: money.positive(),
      fee: money,
    }),
  ),
  marks: z
    .array(z.strictObject({ time: timestamp, available_at: timestamp, price: money.positive() }))
    .min(1),
});
type Point = {
  time: string;
  shares: number;
  cash: number;
  market_value: number;
  dividend_receivable: number;
  cost_basis: number;
  fees: number;
  trade_realized_pnl: number;
  dividend_cash_received: number;
  realized_pnl: number;
  unrealized_pnl: number;
  equity: number;
};
type Operation = { time: number; kind: "FILL" | "ENTITLEMENT" | "PAYMENT" | "REBASE"; index: number };
const ms = (v: string) => Date.parse(v);
const orderMatches = (left: readonly number[]) => left.every((n, i) => i === 0 || n > left[i - 1]!);
const equalIdentity = (a: z.infer<typeof marketIdentity>, b: typeof a) =>
  a.isin === b.isin &&
  a.ticker === b.ticker &&
  a.exchange === b.exchange &&
  a.board === b.board &&
  a.market === b.market;

/** Scoped, long-only raw share total-return ledger. It calculates supplied evidence,
 * never certifies a source, authorizes trading, or fills absent events with zero.
 */
export function evaluateCorporateTotalReturn(raw: unknown) {
  const fail = (status: "INVALID" | "PARTIAL", reason: string) => ({
    status,
    reason,
    net_return: null,
    points: null,
    permits_admission: false as const,
  });
  const parsed = corporateLedgerInput.safeParse(raw);
  if (!parsed.success) return fail("INVALID", "Malformed scoped corporate ledger");
  const x = parsed.data;
  if (x.price_basis !== "RAW_UNADJUSTED")
    return fail("PARTIAL", "Unknown or adjusted prices could double count corporate events");
  const from = ms(x.from),
    to = ms(x.to);
  const within = (n: number) => n >= from && n <= to;
  if (
    from > to ||
    !x.marks.every((m) => within(ms(m.time)) && ms(m.available_at) <= ms(m.time)) ||
    !orderMatches(x.marks.map((m) => ms(m.time))) ||
    ms(x.marks.at(-1)!.time) !== to
  )
    return fail("INVALID", "Noncausal, unordered, or incomplete terminal mark interval");
  if (!x.coverage || x.coverage.status !== "COMPLETE")
    return fail("PARTIAL", "Corporate event coverage incomplete");
  if (
    !equalIdentity(x.identity, x.coverage.identity) ||
    ms(x.coverage.from) !== from ||
    ms(x.coverage.to) !== to
  )
    return fail("INVALID", "Corporate proof belongs to another instrument or interval");
  if (
    new Set(x.events.map((e) => e.id)).size !== x.events.length ||
    new Set(x.fills.map((f) => f.id)).size !== x.fills.length
  )
    return fail("INVALID", "Duplicate event or fill");
  const operations: Operation[] = [];
  for (const [index, fill] of x.fills.entries()) {
    if (!within(ms(fill.time))) return fail("INVALID", "Fill outside interval");
    operations.push({ time: ms(fill.time), kind: "FILL", index });
  }
  for (const [index, event] of x.events.entries()) {
    if (event.kind === "UNSUPPORTED") return fail("PARTIAL", "Unsupported corporate event");
    if (event.kind === "DIVIDEND") {
      const entitled = ms(event.entitlement_at);
      if (!within(entitled)) return fail("INVALID", "Entitlement outside interval");
      if (ms(event.available_at) > entitled)
        return fail("PARTIAL", "Dividend was unavailable at the entitlement instant");
      if (event.net_per_share === null || event.payment_at === null)
        return fail("PARTIAL", "Unknown net amount or actual payment");
      const payment = ms(event.payment_at);
      if (payment < entitled) return fail("INVALID", "Payment precedes entitlement");
      operations.push({ time: entitled, kind: "ENTITLEMENT", index });
      if (payment <= to) operations.push({ time: payment, kind: "PAYMENT", index });
    } else {
      const effective = ms(event.effective_at);
      if (!within(effective)) return fail("INVALID", "Rebase outside interval");
      if (ms(event.available_at) > effective)
        return fail("PARTIAL", "Rebase was unavailable at effective time");
      if (
        event.kind === "SPLIT" ? event.new_shares <= event.old_shares : event.new_shares >= event.old_shares
      )
        return fail("INVALID", "Rebase ratio has wrong direction");
      operations.push({ time: effective, kind: "REBASE", index });
    }
  }
  const seq = (op: Operation) => (op.kind === "FILL" ? x.fills[op.index]!.sequence : undefined);
  operations.sort((a, b) => a.time - b.time || (seq(a) ?? 0) - (seq(b) ?? 0));
  // A collision with an execution or rebase on a corporate effective instant has
  // no certified sequence. Same dividend's cash payment is processed after entitlement.
  for (let i = 1; i < operations.length; i++) {
    const a = operations[i - 1]!,
      b = operations[i]!;
    if (
      a.time === b.time &&
      !(a.kind === "ENTITLEMENT" && b.kind === "PAYMENT" && a.index === b.index) &&
      !(
        a.kind === "FILL" &&
        b.kind === "FILL" &&
        seq(a) !== undefined &&
        seq(b) !== undefined &&
        seq(a)! < seq(b)!
      )
    )
      return fail("PARTIAL", "Ambiguous simultaneously effective events");
  }
  let cash = x.capital,
    quantity = 0,
    receivable = 0,
    costBasis = 0,
    realized = 0,
    dividendCash = 0,
    fees = 0,
    at = 0;
  const due = new Map<number, number>();
  const points: Point[] = [];
  for (const mark of x.marks) {
    while (at < operations.length && operations[at]!.time <= ms(mark.time)) {
      const op = operations[at++]!;
      if (op.kind === "FILL") {
        const fill = x.fills[op.index]!;
        const oldQuantity = quantity;
        quantity += fill.quantity;
        cash -= fill.quantity * fill.price + fill.fee;
        if (!Number.isSafeInteger(quantity) || quantity < 0 || cash < -1e-8)
          return fail("PARTIAL", "Unsupported short or unfunded fill");
        fees += fill.fee;
        if (fill.quantity > 0) costBasis += fill.quantity * fill.price + fill.fee;
        else {
          const released = quantity === 0 ? costBasis : (costBasis * -fill.quantity) / oldQuantity;
          costBasis -= released;
          realized += -fill.quantity * fill.price - fill.fee - released;
        }
      } else {
        const event = x.events[op.index]!;
        if (op.kind === "REBASE" && (event.kind === "SPLIT" || event.kind === "CONSOLIDATION")) {
          const numerator = BigInt(quantity) * BigInt(event.new_shares);
          if (numerator % BigInt(event.old_shares) !== 0n)
            return fail("PARTIAL", "Fractional shares or cash in lieu requires evidence");
          quantity = Number(numerator / BigInt(event.old_shares));
          if (!Number.isSafeInteger(quantity)) return fail("INVALID", "Rebased share count overflow");
        } else if (event.kind === "DIVIDEND") {
          if (op.kind === "ENTITLEMENT") {
            const amount = quantity * event.net_per_share!;
            due.set(op.index, amount);
            receivable += amount;
          } else {
            const amount = due.get(op.index);
            if (amount === undefined) return fail("INVALID", "Payment without entitlement");
            due.delete(op.index);
            cash += amount;
            dividendCash += amount;
            receivable -= amount;
          }
        } else return fail("INVALID", "Inconsistent event type");
      }
    }
    const market_value = quantity * mark.price;
    const equity = cash + market_value + receivable;
    const unrealized = market_value - costBasis;
    const realizedPnl = realized + dividendCash;
    const reconciled = x.capital + realizedPnl + unrealized + receivable;
    if (
      ![cash, market_value, receivable, equity, costBasis, realizedPnl, unrealized, fees].every(
        Number.isFinite,
      ) ||
      equity <= 0 ||
      Math.abs(equity - reconciled) > Math.max(1e-8, equity * 1e-10)
    )
      return fail("INVALID", "Invalid marked equity");
    points.push({
      time: mark.time,
      shares: quantity,
      cash,
      market_value,
      dividend_receivable: receivable,
      cost_basis: costBasis,
      fees,
      trade_realized_pnl: realized,
      dividend_cash_received: dividendCash,
      realized_pnl: realizedPnl,
      unrealized_pnl: unrealized,
      equity,
    });
  }
  return {
    status: "COMPUTED" as const,
    reason: null,
    net_return: points.at(-1)!.equity / x.capital - 1,
    points,
    permits_admission: false as const,
    corporate_source_ref: x.coverage.source_ref,
  };
}

/** Read-only prefix of a fully scoped input. The original evidence window is checked
 * before slicing; later effective events and transactions cannot change the prefix.
 */
export function evaluateCorporateTotalReturnPrefix(raw: unknown, through: string) {
  const parsed = corporateLedgerInput.safeParse(raw);
  if (!parsed.success || !timestamp.safeParse(through).success)
    return {
      status: "INVALID" as const,
      reason: "Malformed original proof or prefix timestamp",
      net_return: null,
      points: null,
      permits_admission: false as const,
    };
  const full = parsed.data;
  const time = ms(through);
  const proof = full.coverage;
  if (!proof || proof.status !== "COMPLETE")
    return {
      status: "PARTIAL" as const,
      reason: "Missing complete corporate coverage",
      net_return: null,
      points: null,
      permits_admission: false as const,
    };
  if (
    ms(proof.from) !== ms(full.from) ||
    ms(proof.to) !== ms(full.to) ||
    !equalIdentity(full.identity, proof.identity) ||
    time < ms(full.from) ||
    time > ms(full.to)
  )
    return {
      status: "INVALID" as const,
      reason: "Prefix outside original evidence scope",
      net_return: null,
      points: null,
      permits_admission: false as const,
    };
  return evaluateCorporateTotalReturn({
    ...full,
    to: through,
    coverage: { ...proof, to: through },
    marks: full.marks.filter((mark) => ms(mark.time) <= time),
    fills: full.fills.filter((fill) => ms(fill.time) <= time),
    events: full.events.filter(
      (event) => ms(event.kind === "DIVIDEND" ? event.entitlement_at : event.effective_at) <= time,
    ),
  });
}

/** The two ledgers must share every market, event and initial-capital input.
 * Only the explicitly simulated strategy and benchmark transactions may differ. */
export function compareCorporateTotalReturns(raw: unknown) {
  const schema = corporateLedgerInput.omit({ fills: true }).extend({
    strategy_fills: corporateLedgerInput.shape.fills,
    benchmark_fills: corporateLedgerInput.shape.fills,
  });
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    return {
      status: "INVALID" as const,
      strategy: null,
      benchmark: null,
      excess_return: null,
      permits_admission: false,
    };
  const { strategy_fills, benchmark_fills, ...common } = parsed.data;
  const strategy = evaluateCorporateTotalReturn({ ...common, fills: strategy_fills });
  const benchmark = evaluateCorporateTotalReturn({ ...common, fills: benchmark_fills });
  if (
    strategy.status !== "COMPUTED" ||
    benchmark.status !== "COMPUTED" ||
    !strategy.points ||
    !benchmark.points
  )
    return { status: "PARTIAL" as const, strategy, benchmark, excess_return: null, permits_admission: false };
  const comparison = compareBenchmark(
    [common.capital, ...strategy.points.map((p) => p.equity)],
    [common.capital, ...benchmark.points.map((p) => p.equity)],
    true,
    true,
  );
  return {
    status: comparison.status,
    strategy,
    benchmark,
    excess_return: comparison.excess_return ?? null,
    permits_admission: false,
  };
}
