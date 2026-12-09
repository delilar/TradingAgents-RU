// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";

export const EXCHANGE_EVENT_MODEL = "arc-exchange-event-v3";
export const ORDER_LIFETIME_MS = 50_000;
export const instant = z
  .number()
  .int()
  .nonnegative()
  .max(8_640_000_000_000_000 - 86_400_000);
export const exchangePhase = z.strictObject({
  start: instant,
  end: instant,
  kind: z.enum(["CONTINUOUS", "AUCTION", "HALT", "CLOSED"]),
});
export type Phase = z.infer<typeof exchangePhase>;
export const phasesSchema = z
  .array(exchangePhase)
  .min(1)
  .refine(
    (phases) => phases.every((p, i) => p.start < p.end && (i === 0 || phases[i - 1]!.end <= p.start)),
    "Session phases must be chronological, nonempty and disjoint",
  );
export const clockInput = z.strictObject({
  tradingDate: z.iso.date(),
  phases: z.union([phasesSchema, z.tuple([])]),
  fullDayPhasesVerified: z.boolean().default(false),
  // A sub-day signal uses an explicitly bounded completed bar, within verified phases.
  signalBar: z.strictObject({ start: instant, end: instant }).optional(),
  finalizedAt: instant.nullable(),
  availableAt: instant.nullable(),
  signalAt: instant.nullable(),
  submittedAt: instant.nullable(),
  acceptedAt: instant.nullable(),
});
export type ClockInput = z.input<typeof clockInput>;

/** Input times are UTC milliseconds. A calendar or OHLC timestamp supplies no publication/receipt time. */
export function dailySignalClock(input: ClockInput) {
  const x = clockInput.parse(input);
  const matching = x.phases.filter((p) => p.kind === "CONTINUOUS" || p.kind === "AUCTION");
  const first = matching.at(0),
    last = matching.at(-1);
  const missing = Object.entries(x)
    .filter(([, v]) => v === null)
    .map(([k]) => k);
  const barStart = x.signalBar?.start ?? first?.start;
  const barEnd = x.signalBar?.end ?? last?.end;
  const times = [barEnd, x.finalizedAt, x.availableAt, x.signalAt, x.submittedAt, x.acceptedAt].filter(
    (t): t is number => typeof t === "number",
  );
  // The SBER/TQBR 2023 profile uses Moscow civil dates. A night-session trading-date
  // assignment crossing midnight requires a different, explicitly documented calendar.
  const moscowDate = (t: number) => new Date(t + 3 * 3600_000).toISOString().slice(0, 10);
  const incompleteDay =
    !x.fullDayPhasesVerified || x.phases.some((p, i) => i > 0 && p.start !== x.phases[i - 1]!.end);
  const invalidBar =
    x.signalBar !== undefined &&
    (!first ||
      !last ||
      x.signalBar.start >= x.signalBar.end ||
      x.signalBar.start < first.start ||
      x.signalBar.end > last.end ||
      !matching.some((p) => p.start < x.signalBar!.end && p.end > x.signalBar!.start));
  const reason = incompleteDay
    ? "FULL_SESSION_HISTORY_UNVERIFIED"
    : !first || !last
      ? "NO_TRADING_PHASE"
      : matching.some((p) => moscowDate(p.start) !== x.tradingDate || moscowDate(p.end - 1) !== x.tradingDate)
        ? "PHASE_TRADING_DATE_MISMATCH"
        : invalidBar
          ? "SIGNAL_BAR_OUTSIDE_TRADING_PHASES"
          : times.some((t, i) => i > 0 && t < times[i - 1]!)
            ? "NONCAUSAL_TIMELINE"
            : missing.length
              ? "MISSING_CLOCK_EVIDENCE"
              : null;
  return {
    model: EXCHANGE_EVENT_MODEL,
    ...x,
    status: reason ? ("UNDETERMINED" as const) : ("READY" as const),
    barStart: incompleteDay || invalidBar ? null : (barStart ?? null),
    barEnd: incompleteDay || invalidBar ? null : (barEnd ?? null),
    reason,
    missing,
    expiresAt: reason === null && x.acceptedAt !== null ? x.acceptedAt + ORDER_LIFETIME_MS : null,
  };
}
