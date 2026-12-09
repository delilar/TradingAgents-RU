// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { compareBenchmark, executionCost, type Fill, markToMarket } from "./quant-foundation.js";

const finite = z.number().finite();
const timestamp = z.iso.datetime({ offset: true }).refine((value) => Number.isFinite(Date.parse(value)));
const date = z.iso.date();
const sourceRef = z.string().regex(/^(?:sha256:)?[0-9a-f]{64}$/);
const bounds = { from: date, to: date, cutoff: timestamp };
const cashPolicy = z.strictObject({
  schema_version: z.literal(1),
  kind: z.literal("CASH"),
  currency: z.literal("RUB"),
  interest: z.literal("NONE"),
});
const holdPolicy = z.strictObject({
  schema_version: z.literal(1),
  kind: z.literal("BUY_AND_HOLD"),
  currency: z.literal("RUB"),
  capital_fraction: finite.positive().max(1),
  lot_size: z.number().int().positive(),
  commission_fraction: finite.nonnegative().max(1),
  slippage_steps: finite.int().nonnegative(),
  tick_size: finite.positive(),
  entry: z.literal("FIRST_AVAILABLE_MARK"),
  terminal: z.literal("MARK_TO_MARKET"),
  dividend_policy: z.literal("NET_CASH_AND_VERIFIED_RECEIVABLES"),
});

/** Frozen before the holdout is authorized; never select based on realized final returns. */
export const finalBenchmarkPolicy = z.discriminatedUnion("kind", [cashPolicy, holdPolicy]);
export type FinalBenchmarkPolicy = z.infer<typeof finalBenchmarkPolicy>;

export const finalBenchmarkInput = z.strictObject({
  ...bounds,
  symbol: z.string().regex(/^[A-Z0-9]{1,16}$/),
  capital: finite.positive(),
  quantity_unit: z.literal("SHARES").nullable(),
  price_currency: z.literal("RUB").nullable(),
  price_basis: z.enum(["RAW_UNADJUSTED", "ADJUSTED", "UNKNOWN"]),
  marks: z.array(
    z.strictObject({ time: timestamp, available_at: timestamp, prices: z.record(z.string(), finite) }),
  ),
  strategy_points: z.array(z.strictObject({ time: timestamp, equity: finite.positive().nullable() })),
  calendar: z
    .strictObject({
      ...bounds,
      status: z.enum(["VERIFIED", "UNVERIFIED"]),
      source_ref: sourceRef,
      expected_times: z.array(timestamp),
    })
    .nullable(),
  corporate_actions: z
    .strictObject({
      ...bounds,
      status: z.enum(["COMPLETE", "UNVERIFIED"]),
      source_ref: sourceRef,
      symbol: z.string(),
      non_dividend_actions: z.enum(["NONE", "PRESENT", "UNKNOWN"]),
      dividends: z.array(
        z.strictObject({
          id: z.string().min(1),
          /** Effective eligibility snapshot: ownership must precede this instant. */
          entitlement_at: timestamp,
          /** When the net amount and entitlement terms were actually available. */
          available_at: timestamp,
          /** Verified cash receipt time, or a verified still-unpaid future payment date;
           * a published schedule alone does not prove past receipt. Null means unknown. */
          payment_at: timestamp.nullable(),
          net_per_share: finite.nonnegative().nullable(),
        }),
      ),
    })
    .nullable(),
});
export type FinalBenchmarkInput = z.infer<typeof finalBenchmarkInput>;
export type NetBenchmarkEvidence = {
  net_return: number;
  matched_periods: boolean;
  includes_costs_and_cash: boolean;
  dividends_verified: boolean;
};
type BenchmarkPoint = {
  time: string;
  cash: number;
  market_value: number;
  dividend_receivable: number;
  equity: number;
};
type BenchmarkResult = {
  status: "COMPUTED" | "PROVISIONAL" | "NOT_APPLICABLE" | "INVALID_EVIDENCE";
  benchmark: NetBenchmarkEvidence | null;
  reason: string | null;
  details: {
    initial_capital: number;
    points: BenchmarkPoint[];
    modeled_entry: Fill | null;
    entry_slippage: number;
    excess_return: number;
    calendar_source_ref: string | null;
    corporate_actions_source_ref: string | null;
  } | null;
};
const ms = (value: string) => Date.parse(value);
const sameBounds = (a: Pick<FinalBenchmarkInput, "from" | "to" | "cutoff">, b: typeof a) =>
  a.from === b.from && a.to === b.to && ms(a.cutoff) === ms(b.cutoff);
const strictlyIncreasing = (times: number[]) =>
  times.slice(1).every((time, i) => time > (times[i] ?? Number.POSITIVE_INFINITY));
const sameTimes = (a: number[], b: number[]) => a.length === b.length && a.every((time, i) => time === b[i]);

/**
 * Deterministic benchmark on the strategy's actual marked dates with a common initial-capital baseline.
 * Entry is a modeled transaction at the first causally available reference mark, not a native fill.
 * No re-investment, interest, liquidation or fabricated close fee. Explicit net-per-share distributions
 * only: an entitled, known unpaid dividend is a receivable, converted to cash at payment (never both).
 * Source references identify independently checked archived proof; this pure calculator does not certify it.
 */
export function calculateNetBenchmark(rawPolicy: unknown, rawInput: unknown): BenchmarkResult {
  const unavailable = (reason: string, invalid = false): BenchmarkResult => ({
    status: invalid ? "INVALID_EVIDENCE" : "NOT_APPLICABLE",
    benchmark: null,
    reason,
    details: null,
  });
  const parsedPolicy = finalBenchmarkPolicy.safeParse(rawPolicy);
  const parsedInput = finalBenchmarkInput.safeParse(rawInput);
  if (!parsedPolicy.success) return unavailable("Missing or malformed frozen benchmark policy", true);
  if (!parsedInput.success) return unavailable("Malformed benchmark input", true);
  const policy = parsedPolicy.data;
  const input = parsedInput.data;
  const cutoff = ms(input.cutoff);
  const from = ms(`${input.from}T00:00:00+03:00`);
  const to = ms(`${input.to}T00:00:00+03:00`);
  const times = input.strategy_points.map((point) => ms(point.time));
  if (
    from > to ||
    cutoff < to ||
    cutoff > to + 86_400_000 ||
    !strictlyIncreasing(times) ||
    times.some((time) => time < from || time > cutoff)
  )
    return unavailable("Strategy dates or cutoff differ from the specified Moscow interval", true);
  if (times.length < 1 || input.strategy_points.some((point) => point.equity === null))
    return unavailable("Complete aligned strategy mark equity is unavailable");
  const calendar = input.calendar;
  if (calendar && !sameBounds(input, calendar))
    return unavailable("Calendar belongs to a different interval or cutoff", true);
  const expected = calendar?.expected_times.map(ms);
  if (expected && (!strictlyIncreasing(expected) || expected.some((time) => time < from || time > cutoff)))
    return unavailable("Calendar contains inconsistent times", true);
  if (calendar?.status === "VERIFIED" && expected && !sameTimes(times, expected))
    return unavailable("Verified calendar and actual strategy mark periods do not match");
  const calendarVerified =
    calendar?.status === "VERIFIED" && expected !== undefined && sameTimes(times, expected);

  let entry: Fill | null = null;
  let entrySlippage = 0;
  let dividendsVerified = policy.kind === "CASH";
  const reasons: string[] = [];
  if (!calendarVerified) reasons.push("Complete exact-window calendar evidence unavailable");
  let points: BenchmarkPoint[];
  if (policy.kind === "CASH") {
    points = input.strategy_points.map(({ time }) => ({
      time,
      cash: input.capital,
      market_value: 0,
      dividend_receivable: 0,
      equity: input.capital,
    }));
  } else {
    if (
      input.quantity_unit !== "SHARES" ||
      input.price_currency !== "RUB" ||
      input.price_basis !== "RAW_UNADJUSTED"
    )
      return unavailable("Verified raw unadjusted RUB share prices and sizing units are required");
    const markTimes = input.marks.map((mark) => ms(mark.time));
    if (!strictlyIncreasing(markTimes)) return unavailable("Duplicate or unordered price marks", true);
    // Ignore bars outside the cutoff; never roll a terminal mark forward or backward to a substitute.
    const marks = input.marks.filter((mark) => ms(mark.time) >= from && ms(mark.time) <= cutoff);
    if (
      !sameTimes(
        marks.map((mark) => ms(mark.time)),
        times,
      )
    )
      return unavailable("Price and strategy mark dates do not exactly match");
    if (marks.some((mark) => ms(mark.available_at) > ms(mark.time)))
      return unavailable("A mark's price was not available at its valuation instant");
    const prices = marks.map((mark) => mark.prices[input.symbol]);
    if (prices.some((price) => price === undefined || price <= 0))
      return unavailable("Missing or invalid share mark price");
    const price = prices[0],
      firstMark = marks[0],
      terminalTime = times.at(-1);
    if (price === undefined || !firstMark || terminalTime === undefined)
      return unavailable("Missing first or terminal mark");
    const costArgs = {
      price,
      commission_fraction: policy.commission_fraction,
      slippage_steps: policy.slippage_steps,
      tick_size: policy.tick_size,
    };
    const lotCost = executionCost({ ...costArgs, quantity: policy.lot_size });
    const lotCash = policy.lot_size * lotCost.fill_price + lotCost.commission;
    const budget = input.capital * policy.capital_fraction;
    const lots = Math.floor(budget / lotCash);
    const quantity = lots * policy.lot_size;
    if (!Number.isFinite(lotCash) || lotCash <= 0 || !Number.isSafeInteger(quantity))
      return unavailable("Lot cost or quantity cannot be represented safely");
    if (quantity > 0) {
      const cost = executionCost({ ...costArgs, quantity });
      if (
        !Object.values(cost).every(Number.isFinite) ||
        quantity * cost.fill_price + cost.commission > budget
      )
        return unavailable("Rounded shares exceed the frozen cost-inclusive budget");
      entry = {
        time: firstMark.time,
        symbol: input.symbol,
        quantity,
        price: cost.fill_price,
        fee: cost.commission,
      };
      entrySlippage = cost.slippage;
    }
    const corporate = input.corporate_actions;
    if (corporate && (!sameBounds(input, corporate) || corporate.symbol !== input.symbol))
      return unavailable(
        "Corporate-action proof belongs to a different instrument, interval or cutoff",
        true,
      );
    if (corporate?.non_dividend_actions === "PRESENT")
      return unavailable("Unsupported non-dividend corporate actions require a different holdings model");
    const dividends = corporate?.dividends ?? [];
    const ids = new Set(dividends.map((event) => event.id));
    if (
      ids.size !== dividends.length ||
      dividends.some((event) => event.payment_at !== null && ms(event.payment_at) < ms(event.entitlement_at))
    )
      return unavailable("Duplicated or contradictory dividend events", true);
    dividendsVerified = corporate?.status === "COMPLETE" && corporate.non_dividend_actions === "NONE";
    if (!dividendsVerified) reasons.push("Complete verified corporate-action coverage unavailable");
    const entryTime = ms(firstMark.time);
    const entitled = entry
      ? dividends.filter(
          (event) => ms(event.entitlement_at) > entryTime && ms(event.entitlement_at) <= cutoff,
        )
      : [];
    if (
      entitled.some(
        (event) =>
          event.net_per_share === null ||
          event.payment_at === null ||
          ms(event.available_at) > terminalTime ||
          ms(event.entitlement_at) > terminalTime,
      )
    ) {
      dividendsVerified = false;
      reasons.push("An entitled distribution cannot be valued on the aligned terminal mark");
    }
    const ledger = markToMarket(
      input.capital,
      entry ? [entry] : [],
      marks.map(({ time, prices: values }) => ({ time, prices: values })),
    );
    if (!ledger.reconciled) return unavailable("Benchmark share ledger could not be reconciled");
    // Compose independent asset distribution adjustments with the existing trade ledger; no synthetic
    // transaction or second cost calculation is used for dividends. Unknown amounts remain provisional.
    points = [];
    for (const point of ledger.points) {
      if (point.market_value === null || point.equity === null)
        return unavailable("Benchmark share mark is incomplete");
      const time = ms(point.time);
      let payments = 0;
      let receivables = 0;
      for (const event of entitled) {
        if (
          event.net_per_share === null ||
          event.payment_at === null ||
          ms(event.entitlement_at) > time ||
          ms(event.available_at) > time
        )
          continue;
        const amount = quantity * event.net_per_share;
        if (ms(event.payment_at) <= time) payments += amount;
        else receivables += amount;
      }
      points.push({
        time: point.time,
        cash: point.cash + payments,
        market_value: point.market_value,
        dividend_receivable: receivables,
        equity: point.equity + payments + receivables,
      });
    }
  }
  if (
    points.some(
      (point) =>
        ![point.cash, point.market_value, point.dividend_receivable, point.equity].every(Number.isFinite) ||
        point.equity <= 0,
    )
  )
    return unavailable("Nonfinite or nonpositive benchmark marked equity");
  const last = points.at(-1);
  if (!last) return unavailable("Terminal benchmark equity unavailable");
  const net = last.equity / input.capital - 1;
  const comparison = compareBenchmark(
    [input.capital, ...input.strategy_points.map((point) => point.equity)],
    [input.capital, ...points.map((point) => point.equity)],
    true,
    dividendsVerified,
  );
  if (
    comparison.status !== "COMPUTED" ||
    typeof comparison.excess_return !== "number" ||
    !Number.isFinite(comparison.excess_return) ||
    !Number.isFinite(net)
  )
    return unavailable("Aligned benchmark comparison unavailable");
  return {
    status: calendarVerified && dividendsVerified ? "COMPUTED" : "PROVISIONAL",
    reason: reasons.length ? reasons.join("; ") : null,
    benchmark: {
      net_return: net,
      matched_periods: calendarVerified,
      includes_costs_and_cash: true,
      dividends_verified: dividendsVerified,
    },
    details: {
      initial_capital: input.capital,
      points,
      modeled_entry: entry,
      entry_slippage: entrySlippage,
      excess_return: comparison.excess_return,
      calendar_source_ref: calendar?.source_ref ?? null,
      corporate_actions_source_ref:
        policy.kind === "BUY_AND_HOLD" ? (input.corporate_actions?.source_ref ?? null) : null,
    },
  };
}
