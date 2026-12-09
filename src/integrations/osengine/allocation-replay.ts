// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const replayTrade = z.strictObject({
  id: z.string().min(1).max(80),
  instrument: z.string().regex(/^[A-Z0-9]{1,16}$/),
  sector: z.string().trim().min(1).max(80).optional(),
  open: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  close: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/),
  entry_price: z.number().positive(),
  exit_price: z.number().positive(),
  cost_per_share: z.number().nonnegative(),
  lot_size: z.number().int().positive(),
});
export type ReplayTrade = z.infer<typeof replayTrade>;
export const replayQuote = z.strictObject({
  instrument: z.string().regex(/^[A-Z0-9]{1,16}$/),
  date: z.iso.date(),
  close: z.number().positive(),
  volume_shares: z.number().int().nonnegative(),
});
export type ReplayQuote = z.infer<typeof replayQuote>;
export const replayLimits = z.strictObject({
  capital: z.number().positive().max(1e10),
  max_position_fraction: z.number().gt(0).max(1),
  max_symbol_fraction: z.number().gt(0).max(1),
  max_sector_fraction: z.number().gt(0).max(1).optional(),
  max_volume_fraction: z.number().gt(0).max(0.2),
  max_concurrent: z.number().int().min(1).max(100),
});

type Limits = z.infer<typeof replayLimits>;
export type ReplayDividend = {
  instrument: string;
  id: string;
  entitlement: string;
  payment: string;
  net_per_share: number;
};
export type ReplayRebase = {
  instrument: string;
  id: string;
  effective: string;
  new_shares: number;
  old_shares: number;
};
export type ExecutionLeg = { id: string; shares: number; lot: number; fee: number; before_volume: number };
export type ExactPosition = { open: ExecutionLeg; close: ExecutionLeg };
type CorporateOperation =
  | { type: "entitlement" | "payment"; time: string; event: ReplayDividend }
  | { type: "rebase"; time: string; event: ReplayRebase };
type Funded = { shares: number; reserved: number; trade: ReplayTrade };
type Event = { type: "open" | "close"; time: string; trade: ReplayTrade; index: number };
const quoteKey = ({ instrument, date }: { instrument: string; date: string }) => `${instrument}/${date}`;

/** Replay already simulated long-only fills. Entry and exit prices incorporate test slippage. */
export function replayPortfolio(
  trades: ReplayTrade[],
  quotes: ReplayQuote[],
  weights: Record<string, number>,
  limits: Limits,
  dividends?: readonly ReplayDividend[],
  exact?: { positions: readonly ExactPosition[]; rebases: readonly ReplayRebase[] },
) {
  if (exact && (!dividends || exact.positions.length !== trades.length))
    throw Error("Exact corporate replay needs a bound execution pair for each position");
  const totalWeight = Object.values(weights).reduce((a, b) => a + b, 0);
  if (Math.abs(totalWeight - 1) > 1e-6 || Object.values(weights).some((w) => !Number.isFinite(w) || w < 0))
    throw new Error("Portfolio weights must be finite, nonnegative and sum to one.");
  const pricing = new Map(quotes.map((quote) => [quoteKey(quote), quote]));
  if (pricing.size !== quotes.length) throw new Error("Duplicate instrument date in validation quotes.");
  const events: Event[] = [];
  const sectors = new Map<string, string>();
  for (const [index, trade] of trades.entries()) {
    if (trade.open >= trade.close || !Object.hasOwn(weights, trade.id))
      throw new Error("Invalid or unweighted portfolio position.");
    if (limits.max_sector_fraction !== undefined && !trade.sector)
      throw new Error("Sector limits require a sector for each instrument.");
    if (trade.sector) {
      const previous = sectors.get(trade.instrument);
      if (previous && previous !== trade.sector)
        throw new Error("Conflicting sector labels for an instrument.");
      sectors.set(trade.instrument, trade.sector);
    }
    const slices = [trade.open.slice(0, 10), trade.close.slice(0, 10)];
    if (slices.some((date) => !pricing.has(quoteKey({ instrument: trade.instrument, date }))))
      throw new Error("Portfolio replay requires observed market volume for every entry and exit date.");
    events.push(
      { type: "open", time: trade.open, trade, index },
      { type: "close", time: trade.close, trade, index },
    );
  }
  // Closing positions release capital before entries at the same timestamp. Entries use stable strategy ordering.
  events.sort(
    (a, b) =>
      a.time.localeCompare(b.time) ||
      a.type.localeCompare(b.type) ||
      a.trade.id.localeCompare(b.trade.id) ||
      a.index - b.index,
  );
  const terminalDate = [...new Set(quotes.map((q) => q.date))].sort().at(-1);
  if (exact && events.some((event, i) => i > 0 && event.time === events[i - 1]!.time))
    throw Error("Same-time MyTrades across the shared account require independently attested sequence");
  const corporateOps: CorporateOperation[] = [];
  const dividendKeys = new Set<string>();
  for (const event of dividends ?? []) {
    const key = event.instrument + "/" + event.id;
    if (
      dividendKeys.has(key) ||
      event.payment < event.entitlement ||
      !Number.isFinite(event.net_per_share) ||
      event.net_per_share < 0
    )
      throw Error("Invalid duplicate or unordered dividend replay event");
    dividendKeys.add(key);
    corporateOps.push({ type: "entitlement", time: event.entitlement, event });
    if (terminalDate && event.payment.slice(0, 10) <= terminalDate)
      corporateOps.push({ type: "payment", time: event.payment, event });
  }
  for (const event of exact?.rebases ?? [])
    corporateOps.push({ type: "rebase", time: event.effective, event });
  const observedDays = new Set(quotes.map((q) => q.date));
  if (
    (!exact && corporateOps.some((op) => !observedDays.has(op.time.slice(0, 10)))) ||
    corporateOps.some((op) => events.some((e) => e.time === op.time))
  )
    throw Error("Ambiguous corporate/trade simultaneity or missing valuation date");
  corporateOps.sort((a, b) => a.time.localeCompare(b.time) || a.type.localeCompare(b.type));
  let corporateCursor = 0,
    receivable = 0,
    dividendCash = 0;
  const due = new Map<string, number>();
  const fundedFills: {
    id: string;
    instrument: string;
    time: string;
    quantity: number;
    price: number;
    fee: number;
  }[] = [];
  const invested = new Map<number, Funded>();
  const usedVolume = new Map<string, number>();
  const latestCloses = new Map<string, number>();
  const rejected: { trade: number; type: "open" | "close"; reason: string }[] = [];
  const filled: { trade: number; shares: number; net_pnl: number }[] = [];
  const equityCurve: { date: string; equity: number }[] = [];
  const balances: {
    date: string;
    cash: number;
    dividend_receivable: number;
    dividend_cash_received: number;
    market_value: number;
  }[] = [];
  const dates = [...new Set(quotes.map(({ date }) => date))].sort();
  const quotesByDate = new Map<string, ReplayQuote[]>();
  for (const quote of quotes) {
    const day = quotesByDate.get(quote.date) ?? [];
    day.push(quote);
    quotesByDate.set(quote.date, day);
  }
  let cash = limits.capital,
    peak = cash,
    drawdown = 0,
    maximumConcurrent = 0,
    eventCursor = 0,
    incomplete = false;
  function processCorporate(through: string) {
    while (corporateCursor < corporateOps.length && corporateOps[corporateCursor]!.time <= through) {
      const op = corporateOps[corporateCursor++]!;
      if (op.type === "rebase") {
        for (const holding of invested.values()) {
          if (holding.trade.instrument !== op.event.instrument) continue;
          const numerator = BigInt(holding.shares) * BigInt(op.event.new_shares);
          if (numerator % BigInt(op.event.old_shares) !== 0n)
            throw Error("Funded rebase needs fractional shares or cash-in-lieu evidence");
          holding.shares = Number(numerator / BigInt(op.event.old_shares));
          if (!Number.isSafeInteger(holding.shares)) throw Error("Funded rebase overflows safe shares");
        }
        continue;
      }
      const event = op.event,
        key = event.instrument + "/" + event.id;
      if (op.type === "entitlement") {
        const qty = [...invested.values()]
          .filter((p) => p.trade.instrument === event.instrument)
          .reduce((sum, p) => sum + p.shares, 0);
        const amount = qty * event.net_per_share;
        due.set(key, amount);
        receivable += amount;
      } else {
        const amount = due.get(key);
        if (amount === undefined) throw Error("Dividend payment has no entitlement");
        due.delete(key);
        receivable -= amount;
        cash += amount;
        dividendCash += amount;
      }
    }
  }
  for (const date of dates) {
    for (; eventCursor < events.length; eventCursor++) {
      const { index, time, trade, type } = events[eventCursor] as Event;
      if (time.slice(0, 10) !== date) break;
      processCorporate(time);
      const key = quoteKey({ instrument: trade.instrument, date });
      const quote = pricing.get(key) as ReplayQuote;
      const leg = exact?.positions[index]?.[type];
      const remainingVolume =
        Math.floor((leg?.before_volume ?? quote.volume_shares) * limits.max_volume_fraction) -
        (usedVolume.get(key) ?? 0);
      if (type === "close") {
        const holding = invested.get(index);
        if (!holding) continue;
        if (leg && (holding.shares > leg.shares || holding.shares % leg.lot !== 0))
          throw Error("Funded exit exceeds the archived fill or violates the dated exit lot");
        if (holding.shares > remainingVolume) {
          incomplete = true;
          rejected.push({ trade: index, type, reason: "exit_volume_limit_no_supported_fill" });
          continue;
        }
        usedVolume.set(key, (usedVolume.get(key) ?? 0) + holding.shares);
        const exitFee = leg ? leg.fee * (holding.shares / leg.shares) : 0;
        const proceeds = trade.exit_price * holding.shares - exitFee;
        const net = leg
          ? proceeds - holding.reserved
          : (trade.exit_price - trade.entry_price - trade.cost_per_share) * holding.shares;
        cash += leg ? proceeds : holding.reserved + net;
        invested.delete(index);
        if (dividends)
          fundedFills.push({
            id: leg?.id ?? index + "/close",
            instrument: trade.instrument,
            time,
            quantity: -holding.shares,
            price: trade.exit_price,
            fee: exitFee,
          });
        filled.push({ trade: index, shares: holding.shares, net_pnl: net });
        continue;
      }
      if (incomplete || invested.size >= limits.max_concurrent) {
        rejected.push({ trade: index, type, reason: incomplete ? "unresolved_exit" : "max_concurrent" });
        continue;
      }
      let strategyReserved = 0,
        symbolReserved = 0,
        sectorReserved = 0;
      for (const funded of invested.values()) {
        if (funded.trade.id === trade.id) strategyReserved += funded.reserved;
        if (funded.trade.instrument === trade.instrument) symbolReserved += funded.reserved;
        if (trade.sector && funded.trade.sector === trade.sector) sectorReserved += funded.reserved;
      }
      const entryFee = leg ? leg.fee / leg.shares : trade.cost_per_share;
      const reservePerShare = trade.entry_price + entryFee;
      const budget = Math.min(
        cash,
        limits.capital * limits.max_position_fraction,
        (weights[trade.id] as number) * limits.capital - strategyReserved,
        limits.capital * limits.max_symbol_fraction - symbolReserved,
        limits.max_sector_fraction === undefined
          ? Infinity
          : limits.capital * limits.max_sector_fraction - sectorReserved,
      );
      const shares = Math.max(
        0,
        Math.floor(
          Math.min(budget / reservePerShare, remainingVolume, leg?.shares ?? Infinity) / trade.lot_size,
        ) * trade.lot_size,
      );
      if (!shares) {
        rejected.push({ trade: index, type, reason: "capital_lot_or_volume_limit" });
        continue;
      }
      const reserved = shares * reservePerShare;
      cash -= reserved;
      invested.set(index, { shares, reserved, trade });
      if (dividends)
        fundedFills.push({
          id: leg?.id ?? index + "/open",
          instrument: trade.instrument,
          time,
          quantity: shares,
          price: trade.entry_price,
          fee: shares * entryFee,
        });
      usedVolume.set(key, (usedVolume.get(key) ?? 0) + shares);
      maximumConcurrent = Math.max(maximumConcurrent, invested.size);
    }
    processCorporate(date + "T23:59:59");
    for (const quote of quotesByDate.get(date) ?? []) latestCloses.set(quote.instrument, quote.close);
    let equity = cash + receivable;
    for (const { shares, trade } of invested.values())
      equity += shares * (latestCloses.get(trade.instrument) ?? trade.entry_price);
    peak = Math.max(equity, peak);
    drawdown = Math.max(drawdown, (peak - equity) / peak);
    equityCurve.push({ date, equity });
    if (exact)
      balances.push({
        date,
        cash,
        dividend_receivable: receivable,
        dividend_cash_received: dividendCash,
        market_value: equity - cash - receivable,
      });
  }
  const final = equityCurve.at(-1)?.equity ?? limits.capital;
  return {
    status: incomplete || invested.size || !filled.length ? "INCOMPLETE" : "COMPLETE",
    initial_capital: limits.capital,
    final_equity: final,
    cash,
    open_positions: invested.size,
    return_fraction: final / limits.capital - 1,
    drawdown_fraction: drawdown,
    max_concurrent: maximumConcurrent,
    filled,
    rejected,
    equity_curve: equityCurve,
    ...(dividends
      ? {
          corporate: {
            model: exact ? "DATED_EXECUTION_SHARED_CASH_V2" : "DIVIDEND_SHARED_CASH_V1",
            ...(exact ? { balances } : {}),
            receivable,
            cash_received: dividendCash,
            funded_fills: fundedFills,
          },
        }
      : {}),
    model: exact
      ? "Signed raw daily marks and dated MyTrades, bounded by observed executions and pre-fill market volume; funded per-leg fees and shared cash."
      : "Historical long-only position replay, static HRP budgets, observed daily market-volume caps, daily close equity with last observed price carried on nontrading dates; no execution after an unresolved exit.",
  };
}
