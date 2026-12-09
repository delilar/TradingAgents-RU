// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { recordDataExposure } from "./data-exposure.js";
import { dailySignalClock, EXCHANGE_EVENT_MODEL } from "./exchange-clock.js";
import { reconstructReviewedL2, reviewedDevelopmentL2Bindings } from "./exchange-l2-source.js";
import { replayExchangeLedger } from "./exchange-ledger.js";
import { PRINT_PARTICIPATION_MODEL, type PrintBucket } from "./exchange-print-model.js";
import {
  archiveExperiment,
  getExperiment,
  getExperimentArtifact,
  recordReplay,
  saveWorkflowReport,
} from "./experiment-store.js";

const protocol = {
  schema_version: 1,
  protocol: "SBER-INTRADAY-PRINT-PARTICIPATION-01",
  selection: "FIRST_CHRONOLOGICAL_PREVIOUSLY_OBSERVED_DATE_WITH_EQUAL_DAILY_PRINT_COUNT_AND_VOLUME",
  model: EXCHANGE_EVENT_MODEL,
  execution_variant: PRINT_PARTICIPATION_MODEL,
  ticker: "SBER",
  board: "TQBR",
  isin: "RU0009029540",
  uid: "e6123145-9665-43e0-8413-cd61b8aa9b13",
  date: "2023-02-01",
  // Schedule is fixed before reading window prices. All timestamps use MSK.
  minutes: ["10:13", "10:14", "10:16", "10:18", "10:20"],
  participation_cap: 0.01,
  orders: [
    { side: "BUY", prior: "10:14", window: "10:16" },
    { side: "SELL", prior: "10:18", window: "10:20" },
  ],
  lifetime_ms: 60000,
  availability_lag_ms: 1000,
  capital: 100000,
  lots: 1,
  lot_size: 10,
  tick_size: 0.01,
  commission_fraction: 0.0005,
  slippage_steps: 1,
  corporate_policy: "INTRADAY_RAW_PROVISIONAL",
  source: {
    prints: "exchange-clock-2023/sources/tbank-trades-2023-02-01.csv.gz",
    prints_sha256: "b837d68d1bba672fda90104085fa53feb44104b1cddb2b58ccc6338bf698445f",
    aggregate: "sber-lot-followup/crosscheck/iss-0.json",
    aggregate_sha256: "b45be3b6449b143afee6307354d753170e80f47c1acdd691736426cf1b93aedd",
  },
  scope: "DEVELOPMENT_ONLY",
  permits_admission: false,
} as const;
const sha = (x: Buffer) => createHash("sha256").update(x).digest("hex");
const plan = { kind: "EVENT_RESEARCH_PLAN", protocol, protocol_hash: arcFingerprint(protocol) };
const planId = "workflow_" + arcFingerprint(plan).slice(0, 32);
const printSpec = {
  ticker: protocol.ticker,
  source: "EVENT_RESEARCH",
  from: protocol.date,
  to: protocol.date,
  capital: protocol.capital,
  strategy: protocol.protocol,
  timeframe: "OBSERVED_PRINT_MINUTE_BUCKET",
  execution_model: {
    version: EXCHANGE_EVENT_MODEL,
    variant: PRINT_PARTICIPATION_MODEL,
    protocol_hash: plan.protocol_hash,
  },
};
const l2Protocol = {
  schema_version: 1,
  protocol: "GAZP-INTRADAY-L2-DEVELOPMENT-01",
  model: EXCHANGE_EVENT_MODEL,
  execution_variant: "VISIBLE_L2",
  ticker: "GAZP",
  board: "TQBR",
  date: "2024-09-02",
  scope: "DEVELOPMENT_ONLY",
  source_requirement:
    "INDEPENDENTLY_REVIEWED_EXACT_MATCHING_BOOK_CLOCK_PHASE_CORPORATE_AND_SEQUENCE_COVERAGE",
  missing_source: "UNDETERMINED",
  permits_admission: false,
} as const;
const l2Plan = {
  kind: "EVENT_RESEARCH_PLAN",
  protocol: l2Protocol,
  protocol_hash: arcFingerprint(l2Protocol),
};
const l2PlanId = "workflow_" + arcFingerprint(l2Plan).slice(0, 32);
const planInput = z.strictObject({ protocol: z.enum([protocol.protocol, l2Protocol.protocol]) });
export const eventRunInput = z.strictObject({
  plan_id: z.string().regex(/^workflow_[a-f0-9]{32}$/),
  source_directory: z.string().min(1).max(1000),
});
const stamp = (minute: string) => Date.parse(protocol.date + "T" + minute + ":00+03:00");
const iso = (t: number) => new Date(t).toISOString();

export async function prepareEventResearch(root: string, input: unknown) {
  const request = planInput.parse(input);
  const selected =
    request.protocol === protocol.protocol ? { id: planId, body: plan } : { id: l2PlanId, body: l2Plan };
  await saveWorkflowReport(root, selected.id, selected.body, { reuseIdentical: true });
  return { plan_id: selected.id, ...selected.body };
}

function verifyPlan(root: string, id: string) {
  if (id !== planId && id !== l2PlanId) throw Error("Unknown event research plan");
  const db = new DatabaseSync(join(dirname(root), "experiments.sqlite"), { readOnly: true });
  try {
    const row = db.prepare("SELECT body FROM agent_report WHERE id=?").get(id);
    if (
      typeof row?.body !== "string" ||
      arcFingerprint(JSON.parse(row.body)) !== arcFingerprint(id === planId ? plan : l2Plan)
    )
      throw Error("Missing or altered event plan");
  } finally {
    db.close();
  }
}

async function pinnedFile(base: string, name: string, digest: string, max: number) {
  const path = join(base, ...name.split("/"));
  const info = await lstat(path);
  if (!info.isFile() || info.isSymbolicLink() || info.size > max) throw Error("Invalid pinned market file");
  const resolved = await realpath(path);
  if (relative(base, resolved).replaceAll("\\", "/") !== name) throw Error("Unsafe pinned market file");
  const buffer = await readFile(resolved);
  if (buffer.length > max || sha(buffer) !== digest) throw Error("Pinned historical data digest mismatch");
  return buffer;
}

/** Rebuild exact aggregate census *comparisons* and minute buckets. Matching totals
 * still do not demonstrate unique prints or continuous exchange/book availability. */
export function reconstructPrintControl(prints: Buffer, aggregate: Buffer) {
  if (sha(prints) !== protocol.source.prints_sha256 || sha(aggregate) !== protocol.source.aggregate_sha256)
    throw Error("Pinned source identities do not match the registered plan");
  const history = z
    .object({ history: z.object({ columns: z.array(z.string()), data: z.array(z.array(z.unknown())) }) })
    .parse(JSON.parse(aggregate.toString("utf8"))).history;
  if (new Set(history.columns).size !== history.columns.length) throw Error("Duplicate exchange columns");
  const row = history.data.filter(
    (r) =>
      r[history.columns.indexOf("BOARDID")] === protocol.board &&
      r[history.columns.indexOf("SECID")] === protocol.ticker &&
      r[history.columns.indexOf("TRADEDATE")] === protocol.date,
  );
  if (row.length !== 1 || row[0]!.length !== history.columns.length)
    throw Error("Missing exact independent exchange aggregate");
  const get = (key: string) => row[0]![history.columns.indexOf(key)];
  const number = (key: string) => z.number().finite().positive().parse(get(key));
  if (get("TRADINGSESSION") !== 3 || get("CURRENCYID") !== "SUR") throw Error("Unsupported aggregate scope");
  const expected = {
    rows: number("NUMTRADES"),
    volumeShares: number("VOLUME"),
    lowTicks: Math.round(number("LOW") * 100),
    highTicks: Math.round(number("HIGH") * 100),
    openTicks: Math.round(number("OPEN") * 100),
    closeTicks: Math.round(number("CLOSE") * 100),
  };
  const buckets = new Map(
    protocol.minutes.map((m) => [
      stamp(m),
      {
        start: stamp(m),
        end: stamp(m) + 60000,
        rows: 0,
        volumeLots: 0,
        lowTicks: null,
        highTicks: null,
      } as PrintBucket,
    ]),
  );
  const content = gunzipSync(prints, { maxOutputLength: 32 * 1024 * 1024 })
    .toString("utf8")
    .trimEnd()
    .split(/\r?\n/);
  if (content.shift() !== "TRADE_TS,TICKER_CC,DIRECTION,PRICE,QUANTITY,TRADE_SOURCE,INSTRUMENT_UID")
    throw Error("Unsupported print archive header");
  let rows = 0,
    volumeLots = 0,
    lowTicks = Infinity,
    highTicks = 0,
    first = "",
    last = "";
  let firstPrices = new Set<number>(),
    lastPrices = new Set<number>();
  for (const line of content) {
    const parts = line.split(",");
    const [time, ticker, direction, price, quantity, source, uid] = parts;
    if (
      parts.length !== 7 ||
      !time ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(time) ||
      ticker !== protocol.ticker + "_" + protocol.board ||
      !["BUY", "SELL"].includes(direction!) ||
      source !== "EXCHANGE" ||
      uid !== protocol.uid ||
      !price ||
      !/^\d+(?:\.\d{1,2})?$/.test(price) ||
      !quantity ||
      !/^\d+$/.test(quantity)
    )
      throw Error("Invalid or mixed archived print");
    const exact = time.replace(
      /(?:\.(\d+))?Z$/,
      (_, fraction) => "." + String(fraction ?? "").padEnd(6, "0") + "Z",
    );
    const t = Date.parse(exact),
      ticks = Math.round(Number(price) * 100),
      lots = Number(quantity);
    if (
      !Number.isFinite(t) ||
      new Date(t + 10800000).toISOString().slice(0, 10) !== protocol.date ||
      !Number.isSafeInteger(ticks) ||
      ticks <= 0 ||
      !Number.isSafeInteger(lots) ||
      lots <= 0
    )
      throw Error("Invalid archived price, quantity or session date");
    rows++;
    volumeLots += lots;
    lowTicks = Math.min(lowTicks, ticks);
    highTicks = Math.max(highTicks, ticks);
    if (!first || exact < first) {
      first = exact;
      firstPrices = new Set([ticks]);
    } else if (exact === first) firstPrices.add(ticks);
    if (!last || exact > last) {
      last = exact;
      lastPrices = new Set([ticks]);
    } else if (exact === last) lastPrices.add(ticks);
    // The minute key preserves every microsecond on the same side of each
    // exact minute boundary; no order inside the bucket is inferred.
    const bucket = buckets.get(Math.floor(t / 60000) * 60000);
    if (bucket) {
      bucket.rows++;
      bucket.volumeLots += lots;
      bucket.lowTicks = Math.min(bucket.lowTicks ?? ticks, ticks);
      bucket.highTicks = Math.max(bucket.highTicks ?? ticks, ticks);
    }
  }
  const actual = { rows, volumeShares: volumeLots * protocol.lot_size, lowTicks, highTicks };
  if (
    !Number.isSafeInteger(actual.volumeShares) ||
    actual.rows !== expected.rows ||
    actual.volumeShares !== expected.volumeShares ||
    lowTicks !== expected.lowTicks ||
    highTicks !== expected.highTicks ||
    !firstPrices.has(expected.openTicks) ||
    !lastPrices.has(expected.closeTicks)
  )
    throw Error("Independent daily aggregate mismatch");
  return {
    source: "TBANK_EXCHANGE_PRINTS",
    expected,
    actual,
    buckets: [...buckets.values()],
    first,
    last,
    completeness: "DAILY_COUNT_VOLUME_PRICE_RANGE_MATCHED_NOT_UNIQUE_CENSUS",
    actual_matching_book_verified: false,
    permits_admission: false,
  };
}

function model(evidence: ReturnType<typeof reconstructPrintControl>) {
  const symbol = protocol.ticker;
  const bucket = (m: string) => evidence.buckets.find((b) => b.start === stamp(m))!;
  const mark = (m: string) => ({
    time: iso(bucket(m).end + protocol.availability_lag_ms),
    prices: { [symbol]: bucket(m).lowTicks! * 0.01 },
  });
  const marks = protocol.minutes.map(mark);
  if (evidence.buckets.some((b) => b.rows === 0 || b.lowTicks === null))
    throw Error("Incomplete registered price observation");
  const phases: [] = [];
  const decisions = protocol.orders.map(({ side, prior, window }) => {
    const p = bucket(prior),
      w = bucket(window),
      signal = p.end + protocol.availability_lag_ms;
    const clock = dailySignalClock({
      tradingDate: protocol.date,
      phases,
      fullDayPhasesVerified: false,
      signalBar: { start: p.start, end: p.end },
      finalizedAt: p.end,
      availableAt: signal,
      signalAt: signal,
      submittedAt: signal,
      acceptedAt: w.start,
    });
    const order = {
      side,
      type: "MARKET" as const,
      lots: protocol.lots,
      tickSize: protocol.tick_size,
      lotSize: protocol.lot_size,
      slippageSteps: protocol.slippage_steps,
      commissionFraction: protocol.commission_fraction,
    };
    const sizing =
      side === "BUY"
        ? {
            schema_version: 1 as const,
            model: { mode: "fixed_volume" as const, target_shares: 10 },
            context: {
              decision_at: iso(signal),
              equity: protocol.capital,
              cash: protocol.capital,
              reference_price: p.lowTicks! * 0.01,
              native_shares_per_contract: 10,
              exchange_lot_shares: 10,
              max_position_value: 25000,
              max_aggregate_exposure: 25000,
              current_aggregate_exposure: 0,
              existing_shares: 0,
              available_volume_shares: p.volumeLots * 10,
              max_volume_fraction: 0.01,
              commission_fraction: protocol.commission_fraction,
              slippage_steps: protocol.slippage_steps,
              tick_size: protocol.tick_size,
              fixed_order_fee: 0,
            },
            closed_bars: [],
          }
        : undefined;
    return {
      symbol,
      clock,
      order,
      through: w.end,
      printBucket: w,
      feed: { kind: "TRADES" as const, complete: false, from: w.start, to: w.end, events: [], phases: [] },
      ...(sizing ? { sizing } : {}),
    };
  });
  return replayExchangeLedger({
    scope: "DEVELOPMENT_ONLY",
    initialCapital: protocol.capital,
    corporateEvents: "INTRADAY_RAW_PROVISIONAL",
    executionVariant: PRINT_PARTICIPATION_MODEL,
    periodsPerYear: 1,
    marks,
    decisions,
  });
}

/** Operator development entrypoint. Fixed reviewed source adapter; no URL, user-provided
 * phase or synthetic quote body, native invocation or holdout path. */
export async function runEventResearch(root: string, input: unknown) {
  const args = eventRunInput.parse(input);
  verifyPlan(root, args.plan_id);
  if (args.plan_id === l2PlanId) return runL2Research(root, args.source_directory);
  return executePrintResearch(root, async () => {
    if (!isAbsolute(args.source_directory)) throw Error("Absolute research source directory required");
    const base = await realpath(args.source_directory);
    const prints = await pinnedFile(
      base,
      protocol.source.prints,
      protocol.source.prints_sha256,
      2 * 1024 * 1024,
    );
    const aggregate = await pinnedFile(
      base,
      protocol.source.aggregate,
      protocol.source.aggregate_sha256,
      2 * 1024 * 1024,
    );
    return { prints, aggregate };
  });
}

async function executePrintResearch(
  root: string,
  source: () => Promise<{ prints: Buffer; aggregate: Buffer }>,
) {
  await recordDataExposure(root, {
    campaign: protocol.protocol,
    actor: "event-engine",
    instrument: protocol.ticker,
    from: protocol.date,
    to: protocol.date,
    purpose: "DEVELOPMENT",
    evidence: plan.protocol_hash,
  });
  const id = "ta_" + randomUUID().replaceAll("-", "");
  const folder = join(root, id);
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2), { flag: "wx" });
  await save("request.json", { run: id, spec: printSpec, strategy: protocol.protocol });
  await save("provenance.json", {
    run: id,
    engine_version: EXCHANGE_EVENT_MODEL,
    strategy_version: "sha256:" + plan.protocol_hash,
  });
  let result: ReturnType<typeof model>;
  let evidence: ReturnType<typeof reconstructPrintControl>;
  let summary: {
    run: string;
    status: "completed" | "failed";
    strategy: string;
    data: Record<string, unknown>;
    event_status: string;
    modeled_only: true;
    verdict: "NEEDS_MORE_TESTING";
    permits_admission: false;
    metrics: { net_profit: number | null };
    reason: string | null;
  };
  try {
    const { prints, aggregate } = await source();
    evidence = reconstructPrintControl(prints, aggregate);
    const data = {
      source: "PINNED_TBANK_MOEX_TQBR_PRINTS",
      ticker: protocol.ticker,
      board: protocol.board,
      timeframe: printSpec.timeframe,
      requested_from: protocol.date,
      requested_to: protocol.date,
      sha256: arcFingerprint(protocol.source),
      calendar_verified: false,
      corporate_adjustments: "UNVERIFIED",
    };
    await save("dataset.json", data);
    await save("event-source.json", {
      run: id,
      plan,
      source: {
        prints_gzip_base64: prints.toString("base64"),
        moex_daily_base64: aggregate.toString("base64"),
      },
      evidence,
    });
    result = model(evidence);
    await save("event-ledger.json", { run: id, result });
    summary = {
      run: id,
      status: result.status === "MODELED" ? "completed" : "failed",
      strategy: protocol.protocol,
      data,
      event_status: result.status,
      modeled_only: true,
      verdict: "NEEDS_MORE_TESTING",
      permits_admission: false,
      metrics: { net_profit: result.ledger?.net_pnl ?? null },
      reason: result.reason,
    };
    await save("summary.json", summary);
  } catch {
    await save("failure.json", {
      run: id,
      status: "failed",
      reason: "EVENT_SOURCE_OR_ARCHIVE_VERIFICATION_FAILED",
      permits_admission: false,
    }).catch(() => {});
    await archiveExperiment(root, id);
    const failed = await getExperiment(root, id);
    if (failed.status !== "failed") throw Error("Event failure archive could not be confirmed");
    return {
      run: id,
      status: "failed",
      event_status: "UNDETERMINED",
      reason: "EVENT_SOURCE_OR_ARCHIVE_VERIFICATION_FAILED",
      plan_id: planId,
      result: null,
      permits_admission: false,
      metrics: { net_profit: null },
    };
  }
  await archiveExperiment(root, id);
  const archived = await getExperiment(root, id);
  const proof = await getExperimentArtifact(root, id, "event-ledger.json");
  if (
    archived.engine_version !== EXCHANGE_EVENT_MODEL ||
    arcFingerprint(proof) !== arcFingerprint({ run: id, result })
  )
    throw Error("Event archive verification failed");
  return { ...summary, plan_id: planId, result, evidence: evidence.completeness };
}

/** Reuse the independently verified archived source bytes, never OsTester. */
export async function replayEventResearch(root: string, id: string) {
  const original = await getExperiment(root, id);
  if (
    original.engine_version !== EXCHANGE_EVENT_MODEL ||
    original.status !== "completed" ||
    original.strategy_id !== protocol.protocol
  )
    throw Error("Completed reviewed print research run required for event replay");
  verifyPlan(root, planId);
  // Reserve before reading archived market records, not just before fresh I/O.
  await recordDataExposure(root, {
    campaign: protocol.protocol,
    actor: "event-engine",
    instrument: protocol.ticker,
    from: protocol.date,
    to: protocol.date,
    purpose: "DEVELOPMENT",
    evidence: plan.protocol_hash,
  });
  const archivedRequest = await getExperimentArtifact(root, id, "request.json");
  const archivedProvenance = await getExperimentArtifact(root, id, "provenance.json");
  if (
    arcFingerprint(archivedRequest) !==
      arcFingerprint({ run: id, spec: printSpec, strategy: protocol.protocol }) ||
    arcFingerprint(archivedProvenance) !==
      arcFingerprint({
        run: id,
        engine_version: EXCHANGE_EVENT_MODEL,
        strategy_version: "sha256:" + plan.protocol_hash,
      })
  )
    throw Error("Archived request or event-model provenance differs from registered plan");
  const old = z
    .object({ result: z.record(z.string(), z.unknown()) })
    .parse(await getExperimentArtifact(root, id, "event-ledger.json"));
  const repeated = await executePrintResearch(root, async () => {
    const saved = z
      .object({
        plan: z.unknown(),
        source: z.object({ prints_gzip_base64: z.string(), moex_daily_base64: z.string() }),
      })
      .parse(await getExperimentArtifact(root, id, "event-source.json"));
    if (arcFingerprint(saved.plan) !== arcFingerprint(plan)) throw Error("Archived event protocol differs");
    return {
      prints: Buffer.from(saved.source.prints_gzip_base64, "base64"),
      aggregate: Buffer.from(saved.source.moex_daily_base64, "base64"),
    };
  });
  if (repeated.status !== "completed" || !repeated.result)
    throw Error("Repeated event model could not be reconstructed");
  const equal = arcFingerprint(old.result) === arcFingerprint(repeated.result);
  const identity = {
    status: equal ? ("same_inputs" as const) : ("different" as const),
    changed: equal ? [] : ["event_ledger_reconstruction"],
    unknown: [],
  };
  await recordReplay(root, id, repeated.run, identity);
  return { original: id, repeated: repeated.run, identity };
}

/** The production DEVELOPMENT_ONLY L2 path accepts no caller assertions about
 * completeness. Until a reviewed corpus is registered this records the precise
 * blocked result without pulling data from the filesystem or an external API. */
async function runL2Research(root: string, sourceDirectory: string) {
  await recordDataExposure(root, {
    campaign: l2Protocol.protocol,
    actor: "event-engine",
    instrument: l2Protocol.ticker,
    from: l2Protocol.date,
    to: l2Protocol.date,
    purpose: "DEVELOPMENT",
    evidence: l2Plan.protocol_hash,
  });
  const id = "ta_" + randomUUID().replaceAll("-", "");
  const folder = join(root, id);
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2), { flag: "wx" });
  const spec = {
    ticker: l2Protocol.ticker,
    source: "EVENT_RESEARCH",
    from: l2Protocol.date,
    to: l2Protocol.date,
    timeframe: "REVIEWED_L2",
    strategy: l2Protocol.protocol,
    execution_model: {
      version: EXCHANGE_EVENT_MODEL,
      variant: "VISIBLE_L2",
      protocol_hash: l2Plan.protocol_hash,
    },
  };
  await save("request.json", { run: id, spec, strategy: l2Protocol.protocol });
  await save("provenance.json", {
    run: id,
    engine_version: EXCHANGE_EVENT_MODEL,
    strategy_version: "sha256:" + l2Plan.protocol_hash,
  });
  const binding = reviewedDevelopmentL2Bindings[l2Protocol.protocol];
  let result: ReturnType<typeof reconstructReviewedL2>["result"] | null = null;
  let reason: string | null = "NO_REGISTERED_REVIEWED_L2_SOURCE";
  if (binding) {
    try {
      if (!isAbsolute(sourceDirectory)) throw Error("Absolute research source directory required");
      const base = await realpath(sourceDirectory);
      const raw = await pinnedFile(base, binding.sourcePath, binding.sourceSha256, 2 * 1024 * 1024);
      const review = await pinnedFile(base, binding.reviewPath, binding.reviewSha256, 2 * 1024 * 1024);
      const replay = reconstructReviewedL2(binding, raw, review);
      result = replay.result;
      reason = result.reason;
      await save("dataset.json", {
        source: "REVIEWED_L2",
        ticker: l2Protocol.ticker,
        board: l2Protocol.board,
        timeframe: "REVIEWED_L2",
        requested_from: binding.from,
        requested_to: binding.to,
        sha256: binding.sourceSha256,
      });
      await save("event-source.json", {
        run: id,
        plan: l2Plan,
        source: { raw_base64: raw.toString("base64"), review_base64: review.toString("base64") },
        review: replay.review,
      });
    } catch {
      result = null;
      reason = "REVIEWED_L2_EVIDENCE_INVALID_OR_UNAVAILABLE";
    }
  }
  const status = result?.status === "MODELED" ? "completed" : "failed";
  await save("event-ledger.json", { run: id, result, reason, permits_admission: false });
  const summary = {
    run: id,
    status,
    strategy: l2Protocol.protocol,
    event_status: status === "completed" ? "MODELED" : "UNDETERMINED",
    modeled_only: true,
    permits_admission: false,
    verdict: "NEEDS_MORE_TESTING",
    metrics: { net_profit: status === "completed" ? (result?.ledger?.net_pnl ?? null) : null },
    reason,
  };
  await save("summary.json", summary);
  await archiveExperiment(root, id);
  const archived = await getExperiment(root, id);
  if (archived.status !== status || archived.engine_version !== EXCHANGE_EVENT_MODEL)
    throw Error("Event research archive verification failed");
  return { ...summary, plan_id: l2PlanId, result };
}
