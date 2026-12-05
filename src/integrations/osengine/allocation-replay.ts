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
type Funded = { shares: number; reserved: number; trade: ReplayTrade };
type Event = { type: "open" | "close"; time: string; trade: ReplayTrade; index: number };
const quoteKey = ({ instrument, date }: { instrument: string; date: string }) => `${instrument}/${date}`;

/** Replay already simulated long-only fills. Entry and exit prices incorporate test slippage. */
export function replayPortfolio(
  trades: ReplayTrade[],
  quotes: ReplayQuote[],
  weights: Record<string, number>,
  limits: Limits,
) {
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
      if (previous && previous !== trade.sector) throw new Error("Conflicting sector labels for an instrument.");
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
  const invested = new Map<number, Funded>();
  const usedVolume = new Map<string, number>();
  const latestCloses = new Map<string, number>();
  const rejected: { trade: number; type: "open" | "close"; reason: string }[] = [];
  const filled: { trade: number; shares: number; net_pnl: number }[] = [];
  const equityCurve: { date: string; equity: number }[] = [];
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
  for (const date of dates) {
    for (; eventCursor < events.length; eventCursor++) {
      const { index, time, trade, type } = events[eventCursor] as Event;
      if (time.slice(0, 10) !== date) break;
      const key = quoteKey({ instrument: trade.instrument, date });
      const quote = pricing.get(key) as ReplayQuote;
      const remainingVolume =
        Math.floor(quote.volume_shares * limits.max_volume_fraction) - (usedVolume.get(key) ?? 0);
      if (type === "close") {
        const holding = invested.get(index);
        if (!holding) continue;
        if (holding.shares > remainingVolume) {
          incomplete = true;
          rejected.push({ trade: index, type, reason: "exit_volume_limit_no_supported_fill" });
          continue;
        }
        usedVolume.set(key, (usedVolume.get(key) ?? 0) + holding.shares);
        const net = (trade.exit_price - trade.entry_price - trade.cost_per_share) * holding.shares;
        cash += holding.reserved + net;
        invested.delete(index);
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
      const reservePerShare = trade.entry_price + trade.cost_per_share;
      const budget = Math.min(
        cash,
        limits.capital * limits.max_position_fraction,
        (weights[trade.id] as number) * limits.capital - strategyReserved,
        limits.capital * limits.max_symbol_fraction - symbolReserved,
        limits.max_sector_fraction === undefined ? Infinity : limits.capital * limits.max_sector_fraction - sectorReserved,
      );
      const shares = Math.max(
        0,
        Math.floor(Math.min(budget / reservePerShare, remainingVolume) / trade.lot_size) * trade.lot_size,
      );
      if (!shares) {
        rejected.push({ trade: index, type, reason: "capital_lot_or_volume_limit" });
        continue;
      }
      const reserved = shares * reservePerShare;
      cash -= reserved;
      invested.set(index, { shares, reserved, trade });
      usedVolume.set(key, (usedVolume.get(key) ?? 0) + shares);
      maximumConcurrent = Math.max(maximumConcurrent, invested.size);
    }
    for (const quote of quotesByDate.get(date) ?? []) latestCloses.set(quote.instrument, quote.close);
    let equity = cash;
    for (const { shares, trade } of invested.values())
      equity += shares * (latestCloses.get(trade.instrument) ?? trade.entry_price);
    peak = Math.max(equity, peak);
    drawdown = Math.max(drawdown, (peak - equity) / peak);
    equityCurve.push({ date, equity });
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
    model:
      "Historical long-only position replay, static HRP budgets, observed daily market-volume caps, daily close equity with last observed price carried on nontrading dates; no execution after an unresolved exit.",
  };
}
