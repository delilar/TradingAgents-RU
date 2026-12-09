// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  type ReplayDividend,
  replayLimits,
  replayPortfolio,
  replayQuote,
  replayTrade,
} from "./allocation-replay.js";
import { corporateLedgerInput, evaluateCorporateTotalReturn } from "./osdata-corporate-ledger.js";

const stamp = (local: string) => new Date(Date.parse(local + "+03:00")).toISOString();
const moscow = (time: string) => {
  const t = Date.parse(time);
  if (t % 1000 !== 0) throw Error("Subsecond corporate chronology requires a more precise portfolio replay");
  return new Date(t + 10800000).toISOString().slice(0, 19);
};
const schema = z.strictObject({
  classification: z.literal("TEST_ONLY"),
  source: z.literal("SYNTHETIC_CORPORATE_REPLAY_FIXTURE"),
  trades: z.array(replayTrade).min(1),
  quotes: z.array(replayQuote).min(2),
  weights: z.record(z.string(), z.number()),
  limits: replayLimits,
  corporate: z.array(corporateLedgerInput.omit({ capital: true, fills: true })).min(1),
});

/** Internal, bounded TEST_ONLY proof. Reuses shared sizing/cash/liquidity rules and
 * the existing independently reconstructed single-symbol raw corporate ledger.
 * Never accepts caller data as RESEARCH evidence or authorizes allocation. */
export function replayTestOnlyDividendPortfolio(raw: unknown) {
  const x = schema.parse(raw);
  const dates = [...new Set(x.quotes.map((q) => q.date))].sort(),
    start = dates[0]!,
    end = dates.at(-1)!;
  const instruments = new Set(x.quotes.map((q) => q.instrument));
  const seen = new Set<string>(),
    dividends: ReplayDividend[] = [];
  for (const c of x.corporate) {
    const symbol = c.identity.ticker;
    if (
      !instruments.has(symbol) ||
      seen.has(symbol) ||
      moscow(c.from) !== start + "T00:00:00" ||
      moscow(c.to) !== end + "T23:59:59" ||
      c.price_basis !== "RAW_UNADJUSTED" ||
      c.coverage?.status !== "COMPLETE"
    )
      throw Error("Missing exact raw shared portfolio corporate scope");
    seen.add(symbol);
    const marks = c.marks.map((m) => ({
      date: moscow(m.time).slice(0, 10),
      local: moscow(m.time),
      price: m.price,
    }));
    const q = x.quotes.filter((q) => q.instrument === symbol).sort((a, b) => a.date.localeCompare(b.date));
    if (
      marks.length !== dates.length ||
      q.length !== dates.length ||
      marks.some(
        (m, i) => m.local !== dates[i] + "T23:59:59" || q[i]?.date !== m.date || q[i].close !== m.price,
      )
    )
      throw Error(
        "TEST_ONLY replay needs complete explicit aligned valuation marks, no invented observations",
      );
    for (const e of c.events) {
      if (e.kind !== "DIVIDEND" || e.net_per_share === null || e.payment_at === null)
        throw Error(
          "Shared portfolio supports verified cash dividends only; rebase/unknown events require separate model",
        );
      const entitlement = moscow(e.entitlement_at),
        payment = moscow(e.payment_at);
      if (
        entitlement < start + "T00:00:00" ||
        entitlement > end + "T23:59:59" ||
        payment < entitlement ||
        Date.parse(e.available_at) > Date.parse(e.entitlement_at)
      )
        throw Error("Invalid dividend event chronology");
      dividends.push({ instrument: symbol, id: e.id, entitlement, payment, net_per_share: e.net_per_share });
    }
  }
  if (seen.size !== instruments.size)
    throw Error("Every traded instrument requires its own raw corporate interval");
  const shared = replayPortfolio(x.trades, x.quotes, x.weights, x.limits, dividends);
  return reconcileCorporatePortfolio(shared, x.corporate, x.limits.capital);
}

type ScopedLedger = Omit<z.infer<typeof corporateLedgerInput>, "capital" | "fills">;
export function reconcileCorporatePortfolio(
  shared: ReturnType<typeof replayPortfolio>,
  corporate: ScopedLedger[],
  initialCapital: number,
) {
  const actual = shared.corporate!;
  // Independent per-symbol virtual ledgers use enough reference cash to make their
  // deltas comparable; only shared replay can spend its actual initial capital.
  const reports = corporate.map((c) => {
    const funded = actual.funded_fills.filter((f) => f.instrument === c.identity.ticker);
    const capital =
      initialCapital + funded.reduce((s, f) => s + Math.max(0, f.quantity) * f.price + f.fee, 0);
    const fills = funded.map(({ instrument: _, time, ...f }, i) => ({
      ...f,
      time: stamp(time),
      sequence: i,
    }));
    const reconstructed = evaluateCorporateTotalReturn({ ...c, capital, fills });
    if (reconstructed.status !== "COMPUTED" || !reconstructed.points)
      throw Error("Independent per-symbol corporate ledger unavailable: " + reconstructed.reason);
    return { symbol: c.identity.ticker, capital, points: reconstructed.points };
  });
  const near = (a: number, b: number) =>
    Math.abs(a - b) <= Math.max(1e-7, Math.abs(b) * Number.EPSILON * 128);
  for (let i = 0; i < shared.equity_curve.length; i++) {
    const equity = initialCapital + reports.reduce((s, r) => s + r.points[i]!.equity - r.capital, 0);
    if (!near(equity, shared.equity_curve[i]!.equity))
      throw Error("Shared and independently reconstructed corporate equity differ");
    const b = actual.balances?.[i];
    if (b) {
      const cash = initialCapital + reports.reduce((s, r) => s + r.points[i]!.cash - r.capital, 0);
      if (
        !near(cash, b.cash) ||
        (["dividend_receivable", "dividend_cash_received", "market_value"] as const).some(
          (k) =>
            !near(
              b[k],
              reports.reduce((s, r) => s + r.points[i]![k], 0),
            ),
        )
      )
        throw Error(
          "Shared daily cash, receivables, payments or marked holdings differ from independent ledgers",
        );
    }
  }
  const cash = initialCapital + reports.reduce((s, r) => s + r.points.at(-1)!.cash - r.capital, 0);
  const receivable = reports.reduce((s, r) => s + r.points.at(-1)!.dividend_receivable, 0);
  const received = reports.reduce((s, r) => s + r.points.at(-1)!.dividend_cash_received, 0);
  if (
    !near(cash, shared.cash) ||
    !near(receivable, actual.receivable) ||
    !near(received, actual.cash_received)
  )
    throw Error("Shared cash or corporate entitlement differs from independent ledger");
  return {
    classification: "TEST_ONLY" as const,
    permits_admission: false,
    reconciled: true,
    shared,
    reports,
  };
}
