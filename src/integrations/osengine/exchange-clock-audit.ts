// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { dailySignalClock, EXCHANGE_EVENT_MODEL, ORDER_LIFETIME_MS } from "./exchange-clock.js";
import { replayExchangeOrder } from "./exchange-replay.js";
import { loadAuditRun } from "./execution-pair-audit.js";
import { saveWorkflowReport } from "./experiment-store.js";
import { sberDailySignals } from "./sber-daily-signal.js";

const frozenPairs = {
  native: ["ta_0d6b459be751497385d08ce1eb3a6aa8", "ta_9db4f3c15f6b4d0a8bbf432ba7cc1395"],
  v2: ["ta_7f08b6743c104137aa610fc85b3e5e56", "ta_9bc3ea0887b34dd8aac7354945d90357"],
  v21: ["ta_c9a7483fcc8c40a4aef2c1366679dd7d", "ta_f0eab4facfa84cf5bf2adbd21faa41ef"],
} as const;
const robot = "sha256:e901f179413f7c060f7d37632eeaee45b476adff72b6f4f339055fc4732b4cec";
const dataset = "56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc";
const protocol = {
  id: "SBER-TQBR-2023-DAILY-MULTIRES-01",
  version: 1,
  model: EXCHANGE_EVENT_MODEL,
  signal: "IntersectionOfTwoEma",
  strategy_version: robot,
  dataset,
  fast: 5,
  slow: 15,
  capital: 100000,
  commission_percent: 0.05,
  slippage_steps: [0, 3],
  lots: 1,
  shares_per_lot: 10,
  tick_rub: 0.01,
  ttl_ms: ORDER_LIFETIME_MS,
  interval: "[acceptedAt,expiresAt)",
  scope: "DEVELOPMENT_ONLY",
  missing_evidence: "UNDETERMINED",
  permits_admission: false,
} as const;
const exportSchema = z.object({
  execution_export: z.object({
    complete: z.literal(true),
    orders: z.array(
      z.object({
        order_ref: z.string(),
        time_create_native: z.string(),
        state: z.string(),
        side: z.string(),
        leg: z.string(),
        requested_shares_quantity: z.number(),
        executed_shares_quantity: z.number(),
      }),
    ),
    rows: z.array(z.object({ price: z.number(), time_native: z.string(), shares_quantity: z.number() })),
  }),
});
const evidenceNames = [
  "sber-clock-sources/source-register.json",
  "sber-clock-sources/coverage.json",
  "sber-clock-sources/per-date-clock-evidence.csv",
  "sber-clock-sources/trade-print-observations.json",
  "sber-2023-dividend-impact-v1.json",
  "conditional-v2-historical-comparison.json",
  "conditional-v21-historical-comparison.json",
] as const;

/** Existing development archive, fixed experiment identities, no order submission or holdout parameter. */
export async function auditExchangeClock(root: string, input: unknown) {
  z.strictObject({}).parse(input ?? {});
  const archives = await Promise.all(
    Object.entries(frozenPairs).flatMap(([version, ids]) =>
      ids.map(async (id, i) => ({
        version,
        role: i === 0 ? "base" : "stress",
        archive: await loadAuditRun(root, id),
      })),
    ),
  );
  const files = Object.fromEntries(
    await Promise.all(
      evidenceNames.map(async (name) => {
        const contents = await readFile(new URL("../../../docs/evidence/" + name, import.meta.url));
        return [name, contents] as const;
      }),
    ),
  );
  const evidence = Object.fromEntries(
    Object.entries(files).map(([name, bytes]) => [name, createHash("sha256").update(bytes).digest("hex")]),
  );
  const json = (name: string): unknown => JSON.parse(files[name]!.toString("utf8"));
  const coverage = z
    .object({
      source_days: z.literal(250),
      actual_bar_availability_verified: z.literal(false),
      actual_market_phase_and_matching_book_verified: z.literal(false),
      clock_proven_dates: z.literal(0),
      artifacts: z.record(z.string(), z.string()),
    })
    .passthrough()
    .parse(json("sber-clock-sources/coverage.json"));
  for (const name of ["trade-print-observations.json", "per-date-clock-evidence.csv"]) {
    if (coverage.artifacts[name] !== evidence["sber-clock-sources/" + name])
      throw Error("Clock evidence digest mismatch");
  }
  const observed = z
    .object({
      by_date: z.record(
        z.iso.date(),
        z
          .object({
            earliest_print: z.object({ utc: z.string() }),
            last_print: z.object({ utc: z.string() }),
            sha256: z.string(),
            census_proven: z.literal(false),
          })
          .nullable(),
      ),
    })
    .parse(json("sber-clock-sources/trade-print-observations.json")).by_date;
  const runs = archives.map(({ version, role, archive: a }) => {
    if (
      a.dataset.sha256 !== dataset ||
      a.provenance.strategy_version !== robot ||
      a.spec.ticker !== "SBER" ||
      a.spec.capital !== protocol.capital ||
      a.spec.fast !== 5 ||
      a.spec.slow !== 15 ||
      a.market.timeframe !== "Day" ||
      a.spec.commission_percent !== protocol.commission_percent ||
      a.steps !== (role === "base" ? 0 : 3)
    )
      throw Error("Frozen historical development protocol mismatch");
    const exported = exportSchema.parse(a.report).execution_export;
    const eligible = new Set(
      sberDailySignals(a.market.candles)
        .filter((c) => c.eligible)
        .map((c) => c.date),
    );
    const entries = exported.orders.filter((o) => o.leg === "open");
    const rows = entries.map((o) => {
      const date = o.time_create_native.slice(0, 10);
      // The artifact records a tester bar label only. No exchange ACK, publication or book is available.
      const clock = dailySignalClock({
        tradingDate: date,
        phases: [],
        finalizedAt: null,
        availableAt: null,
        signalAt: null,
        submittedAt: null,
        acceptedAt: null,
      });
      return {
        ref: o.order_ref,
        archive_label: o.time_create_native,
        archive_state: o.state,
        daily_predicate: eligible.has(date),
        scheduled_last_phase_end_msk: date + "T23:50:00+03:00",
        first_archived_print_utc: observed[date]?.earliest_print.utc ?? null,
        last_archived_print_utc: observed[date]?.last_print.utc ?? null,
        print_archive_sha256: observed[date]?.sha256 ?? null,
        exchange_clock: clock,
      };
    });
    return {
      version,
      role,
      id: a.run,
      identity: a.identity,
      artifacts: a.artifacts,
      daily_bars: a.market.candles.length,
      eligible_flat_predicate_days: eligible.size,
      order_counts: Object.fromEntries(
        [...new Set(exported.orders.map((o) => o.state))].map((s) => [
          s,
          exported.orders.filter((o) => o.state === s).length,
        ]),
      ),
      fills: exported.rows.length,
      executed_shares: exported.rows.reduce((n, r) => n + r.shares_quantity, 0),
      first_fill: exported.rows.at(0) ?? null,
      last_fill: exported.rows.at(-1) ?? null,
      entry_dates_matching_daily_predicate: rows.filter((o) => o.daily_predicate).length,
      entries: rows,
    };
  });
  const report = {
    kind: "ARC_EXCHANGE_CLOCK_FEASIBILITY",
    protocol,
    evidence,
    source_coverage: coverage,
    runs,
    classification: "HISTORICAL_DATA_AUDIT",
    status: "UNDETERMINED",
    new_native_passes: 0,
    reasons: [
      "UNOBSERVED_FINALIZED_BAR_DELIVERY",
      "NO_CLIENT_SUBMIT_OR_EXCHANGE_ACCEPTANCE",
      "NO_COMPLETE_EXECUTABLE_BOOK_OR_QUEUE_ORDER",
    ],
    permits_admission: false,
    native_reconciled: false,
    v3: { base: null, stress: null },
    historical_fills: null,
    historical_cancels: null,
    historical_equity: null,
  };
  const id = "workflow_" + arcFingerprint(report).slice(0, 32);
  await saveWorkflowReport(root, id, report, { reuseIdentical: true });
  return { id, ...report };
}

/** Compose the original daily flat-position entry predicate with a separate execution stream.
 * Position state and the non-trading-period filter must be resolved by the caller at signal time. */
export function replaySberDailyEntry(input: {
  candles: Parameters<typeof sberDailySignals>[0];
  clock: Parameters<typeof dailySignalClock>[0];
  flat: boolean | null;
  tradePeriodAllowed: boolean | null;
  feed: Parameters<typeof replayExchangeOrder>[0]["feed"];
  through: number;
  steps: 0 | 3;
  acceptedSeq?: number;
}) {
  const clock = dailySignalClock(input.clock);
  if (clock.status !== "READY")
    return { model: EXCHANGE_EVENT_MODEL, status: "UNDETERMINED", reason: clock.reason };
  const daily = sberDailySignals(input.candles.filter((c) => c.date <= clock.tradingDate)).at(-1);
  if (daily?.date !== clock.tradingDate || input.flat === null || input.tradePeriodAllowed === null)
    return {
      model: EXCHANGE_EVENT_MODEL,
      status: "UNDETERMINED",
      reason: "DAILY_SIGNAL_OR_POSITION_STATE_UNKNOWN",
    };
  if (!daily.eligible || !input.flat || !input.tradePeriodAllowed)
    return { model: EXCHANGE_EVENT_MODEL, status: "NO_ENTRY", reason: "ORIGINAL_DAILY_ENTRY_CONDITIONS" };
  if (input.steps !== 0 && input.steps !== 3) throw Error("Outside frozen cost scenarios");
  return replayExchangeOrder({
    clock,
    feed: input.feed,
    through: input.through,
    order: {
      side: "BUY",
      type: "MARKET",
      lots: protocol.lots,
      lotSize: protocol.shares_per_lot,
      tickSize: protocol.tick_rub,
      slippageSteps: input.steps,
      commissionFraction: protocol.commission_percent / 100,
      acceptedSeq: input.acceptedSeq,
    },
  });
}
