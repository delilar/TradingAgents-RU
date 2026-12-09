// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { reconcileCorporatePortfolio } from "./allocation-corporate-replay.js";
import { allocationSettings, computeAllocation, type ReturnSeries } from "./allocation-math.js";
import { nativeAllocation } from "./allocation-native.js";
import {
  type ReplayQuote,
  type ReplayTrade,
  replayLimits,
  replayPortfolio,
  replayQuote,
  replayTrade,
} from "./allocation-replay.js";
import { archiveExperiment, getExperiment, getExperimentArtifact } from "./experiment-store.js";
import {
  requireFinalAdmission,
  requireFinalAllocationCompatibility,
  verifyTestOnlyAdmissionPath,
  withFinalAdmissionAccess,
} from "./final-admission.js";
import { loadFinalEvidence } from "./final-evidence.js";
import { replaySyntheticStatisticalTrial } from "./final-statistical-evidence.js";
import { readTestOnlyPortfolioInterval, signedPortfolioInterval } from "./final-v4-portfolio.js";
import { parseOsDataCandles } from "./osdata.js";

const day = z.iso.date();
const seriesId = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/);
const options = {
  settings: allocationSettings,
  limits: replayLimits,
};
const synthetic = z.strictObject({
  source: z.literal("synthetic"),
  engine: z.enum(["local", "osengine"]),
  ...options,
  periods: z.array(day).min(12).max(520),
  series: z
    .array(z.strictObject({ id: seriesId, returns: z.array(z.number().min(-1).max(1)).min(12).max(520) }))
    .min(2)
    .max(20),
  trades: z.array(replayTrade).min(1).max(10000),
  quotes: z.array(replayQuote).min(2).max(20000),
});
export const archivedAllocationInput = z.strictObject({
  source: z.literal("archived"),
  engine: z.literal("osengine"),
  ...options,
  candidates: z
    .array(
      z.strictObject({
        validation_run: z.string().regex(/^val_[0-9a-f]{32}$/),
        test_run: z.string().regex(/^ta_[0-9a-f]{32}$/),
        lot_size: z.number().int().positive(),
        sector: z.string().trim().min(1).max(80).optional(),
      }),
    )
    .min(2)
    .max(20),
});
export const allocationInput = z.discriminatedUnion("source", [synthetic, archivedAllocationInput]);

const addDays = (date: string, days: number) =>
  new Date(Date.parse(date) + days * 86400000).toISOString().slice(0, 10);
function periodKey(date: string, period: "week" | "month") {
  if (period === "month") return `${date.slice(0, 7)}-01`;
  return addDays(date, -((new Date(date).getUTCDay() + 6) % 7));
}

function between(start: string, end: string, period: "week" | "month") {
  // Keep complete calendar buckets with known coverage, rather than treating missing history as zero.
  const next = (p: string) =>
    period === "week" ? addDays(p, 7) : addDays(`${addDays(p, 35).slice(0, 7)}-01`, 0);
  const result: string[] = [];
  for (let date = periodKey(start, period); date <= end; date = next(date)) {
    if (date >= start && addDays(next(date), -1) <= end) result.push(date);
    if (result.length > 520) throw new Error("Allocation supports up to 520 return periods.");
  }
  return result;
}

/** Isolated technical handoff: uses exactly the production assessment binding
 * and shared HRP math. Reference series is deterministic test-only data, not
 * an accepted strategy. No certificate, archive promotion, or live action. */
export async function previewTestOnlyFinalAllocation(root: string, raw: unknown) {
  const input = z
    .strictObject({ cohort_id: z.string(), candidate_id: z.string(), settings: allocationSettings })
    .parse(raw);
  const binding = await verifyTestOnlyAdmissionPath(root, {
    cohort_id: input.cohort_id,
    candidate_id: input.candidate_id,
  });
  const actual = await loadFinalEvidence(root, input.cohort_id, input.candidate_id);
  if (actual.evidence.scope !== "TEST_ONLY" || actual.evidence_hash !== binding.binding_preview.evidence_hash)
    throw Error("TEST_ONLY allocation binding changed");
  const rawPoints = z
    .object({
      raw_corporate: z.object({
        strategy: z.object({
          points: z.array(
            z.object({ time: z.iso.datetime({ offset: true }), equity: z.number().positive() }),
          ),
        }),
      }),
    })
    .parse(actual.bindings);
  const points = rawPoints.raw_corporate.strategy.points,
    returns = actual.evidence.returns;
  if (
    !returns ||
    returns.length !== points.length ||
    points.length < 64 ||
    points.length > 4096 ||
    points.some((p, i) => i > 0 && Date.parse(p.time) - Date.parse(points[i - 1]!.time) !== 86400000)
  )
    throw Error("TEST_ONLY allocator preview requires exact daily synthetic grid");
  const design = {
    generator: "TEST_ONLY_SHA256_COUNTER_UNIFORM_V1",
    seed: "4".repeat(64),
    first_period_end: points[0]!.time,
    observations_per_trial: points.length,
    trial_count: 2,
  };
  const reference = replaySyntheticStatisticalTrial(design, 0);
  const buckets = new Map<string, { candidate: number[]; reference: number[] }>();
  for (let i = 0; i < points.length; i++) {
    const key = periodKey(points[i]!.time.slice(0, 10), input.settings.period);
    const bucket = buckets.get(key) ?? { candidate: [], reference: [] };
    bucket.candidate.push(returns[i]!);
    bucket.reference.push(reference[i]!.return);
    buckets.set(key, bucket);
  }
  const keys = between(points[0]!.time.slice(0, 10), points.at(-1)!.time.slice(0, 10), input.settings.period);
  const compound = (xs: number[]) => xs.reduce((v, r) => v * (1 + r), 1) - 1;
  const id = binding.binding_preview.validation_run;
  const allocation = computeAllocation(
    [
      { id, returns: keys.map((k) => compound(buckets.get(k)!.candidate)) },
      { id: "TEST_ONLY_reference", returns: keys.map((k) => compound(buckets.get(k)!.reference)) },
    ],
    input.settings,
  );
  return {
    classification: "TEST_ONLY" as const,
    permits_allocation: false,
    binding_preview: binding,
    periods: keys,
    reference_design: design,
    allocation,
  };
}

/** Isolated TEST_ONLY execution replay, using signed archive bytes on both sides
 * of a strict calibration/evaluation split. Has no access to approval or trading. */
export function previewTestOnlySignedCorporateAllocation(raw: unknown) {
  const input = z
    .strictObject({
      classification: z.literal("TEST_ONLY"),
      protocol_hash: z.string().regex(/^[a-f0-9]{64}$/),
      settings: allocationSettings,
      limits: replayLimits,
      candidates: z
        .array(
          z.strictObject({
            id: seriesId,
            calibration: signedPortfolioInterval,
            evaluation: signedPortfolioInterval,
          }),
        )
        .min(2)
        .max(20),
    })
    .parse(raw);
  const seen = new Set<string>(),
    instruments = new Set<string>(),
    runs = new Set<string>();
  const candidates = input.candidates.map((c) => {
    const calibration = readTestOnlyPortfolioInterval(c.calibration, input.protocol_hash, c.id, false);
    const evaluation = readTestOnlyPortfolioInterval(c.evaluation, input.protocol_hash, c.id, true);
    if (
      seen.has(c.id) ||
      instruments.has(calibration.instrument) ||
      runs.has(calibration.run) ||
      runs.has(evaluation.run) ||
      calibration.run === evaluation.run ||
      calibration.strategy_key !== evaluation.strategy_key ||
      calibration.to >= evaluation.from
    )
      throw Error(
        "Portfolio needs distinct signed candidates, matching parameters and nonoverlapping calibration and evaluation",
      );
    seen.add(c.id);
    instruments.add(calibration.instrument);
    runs.add(calibration.run);
    runs.add(evaluation.run);
    return { id: c.id, calibration, evaluation };
  });
  const first = candidates[0]!;
  for (const c of candidates) {
    for (const kind of ["calibration", "evaluation"] as const) {
      if (
        c[kind].from !== first[kind].from ||
        c[kind].to !== first[kind].to ||
        c[kind].quotes.length !== first[kind].quotes.length ||
        c[kind].quotes.some((q, i) => q.date !== first[kind].quotes[i]!.date)
      )
        throw Error("Portfolio requires aligned signed daily raw mark grids");
    }
  }
  const periods = between(first.calibration.from, first.calibration.to, input.settings.period);
  const series = candidates.map(({ id, calibration: c }) => {
    let previous = c.capital;
    const factors = new Map<string, number>();
    for (const [i, p] of c.points.entries()) {
      const key = periodKey(c.quotes[i]!.date, input.settings.period);
      factors.set(key, ((factors.get(key) ?? 1) * p.equity) / previous);
      previous = p.equity;
    }
    return {
      id,
      returns: periods.map((k) => {
        if (!factors.has(k)) throw Error("Calibration period lacks signed marks");
        return factors.get(k)! - 1;
      }),
    };
  });
  const allocation = computeAllocation(series, input.settings),
    intervals = candidates.map((c) => c.evaluation);
  const shared = replayPortfolio(
    intervals.flatMap((c) => c.trades),
    intervals.flatMap((c) => c.quotes),
    allocation.weights,
    input.limits,
    intervals.flatMap((c) => c.dividends),
    { positions: intervals.flatMap((c) => c.positions), rebases: intervals.flatMap((c) => c.rebases) },
  );
  if (shared.status !== "COMPLETE") throw Error("Funded corporate evaluation remains incomplete");
  const result = reconcileCorporatePortfolio(
    shared,
    intervals.map((c) => c.corporate),
    input.limits.capital,
  );
  return {
    ...result,
    permits_allocation: false,
    periods,
    allocation,
    calibration_returns: series,
    sources: candidates.map((c) => ({
      id: c.id,
      calibration: c.calibration.receipt_hash,
      evaluation: c.evaluation.receipt_hash,
      calibration_run: c.calibration.run,
      evaluation_run: c.evaluation.run,
    })),
  };
}

const dataRecord = z.object({
  ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
  first: day,
  last: day,
  source: z.literal("MoexDataServer"),
  board: z.literal("TQBR"),
  timeframe: z.enum(["Day", "Min30", "Hour1"]),
  setName: z.string().regex(/^Set_TA_[A-Z0-9_]{1,96}$/),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
});
const positionRecord = z.object({
  state: z.string(),
  direction: z.string(),
  open_time: z.string(),
  close_time: z.string(),
  entry_price: z.number(),
  close_price: z.number(),
  volume: z.number(),
  profit_abs: z.number(),
  commission: z.number(),
  security_name: z.string(),
});
const positionReport = z.object({
  positions: z.array(positionRecord),
  cash_flows: z.array(z.unknown()).length(0),
});
const configuration = z
  .object({ capital: z.number().positive(), commission_percent: z.number(), slippage_steps: z.number() })
  .passthrough();
const artifact = (root: string, id: string, file: string) => getExperimentArtifact(root, id, file);
const normalizeTime = (time: string) => time.replace(/\.\d+$/, "");

async function checkedQuotes(data: z.infer<typeof dataRecord>, dataDirectory: string) {
  const root = await realpath(dataDirectory);
  const file = await realpath(join(root, data.setName, data.ticker, data.timeframe, `${data.ticker}.txt`));
  const path = relative(root, file);
  if (path.startsWith("..") || isAbsolute(path) || (await stat(file)).size > 8 * 1024 * 1024)
    throw new Error("OsData candle path escapes the isolated archive or is too large.");
  const bytes = await readFile(file);
  if (createHash("sha256").update(bytes).digest("hex") !== data.sha256)
    throw new Error("OsData prices differ from the archived checksum.");
  const candles = parseOsDataCandles(
    bytes.toString("utf8"),
    { from: data.first, to: data.last },
    data.timeframe,
  );
  if (candles[0]?.date !== data.first || candles.at(-1)?.date !== data.last)
    throw new Error("OsData prices do not cover the archived interval.");
  const dates = new Map<string, ReplayQuote>();
  for (const { date, prices } of candles) {
    const volume = (dates.get(date)?.volume_shares ?? 0) + prices[4];
    dates.set(
      date,
      replayQuote.parse({ instrument: data.ticker, date, close: prices[3], volume_shares: volume }),
    );
  }
  return [...dates.values()];
}

async function archivedInputs(
  env: NodeJS.ProcessEnv,
  root: string,
  input: z.infer<typeof archivedAllocationInput>,
) {
  // Raw/development ACCEPT is never sufficient for real portfolio admission.
  for (const candidate of input.candidates)
    await requireFinalAllocationCompatibility(root, candidate.validation_run, candidate.test_run);
  const dataDirectory = env.OSENGINE_LOCAL_DATA_DIR;
  if (!dataDirectory || !isAbsolute(dataDirectory))
    throw new Error("Real Allocation requires the isolated OsData directory.");
  const candidateIds = input.candidates.map((item) => item.validation_run);
  if (
    new Set(candidateIds).size !== candidateIds.length ||
    new Set(input.candidates.map((item) => item.test_run)).size !== candidateIds.length
  )
    throw new Error("Each validation and evaluation run may be selected only once.");
  const prepared: {
    id: string;
    first: z.infer<typeof dataRecord>;
    second: z.infer<typeof dataRecord>;
    trades: ReplayTrade[];
    quotes: ReplayQuote[];
    capital: number;
    closed: z.infer<typeof positionRecord>[];
    trainingId: string;
  }[] = [];
  for (const candidate of input.candidates) {
    await withFinalAdmissionAccess(root, candidate.validation_run, async () => {
      const verdict = z
        .object({ kind: z.string(), status: z.string(), verdict: z.string().nullable() })
        .parse(await getExperiment(root, candidate.validation_run));
      if (verdict.kind !== "validation" || verdict.status !== "completed")
        throw new Error(
          `Portfolio candidate lacks an independent ACCEPT verdict: ${candidate.validation_run}.`,
        );
      const validation = z
        .object({
          scenarios: z.array(
            z.object({
              name: z.string(),
              status: z.string(),
              run: z.string().optional(),
              data: z.unknown().optional(),
            }),
          ),
        })
        .parse(await artifact(root, candidate.validation_run, "summary.json"));
      const accepted = validation.scenarios.find(
        ({ name, status }) => name === "base" && status === "completed",
      );
      const trainingId = accepted?.run;
      if (!trainingId || !/^ta_[0-9a-f]{32}$/.test(trainingId))
        throw new Error("ACCEPT validation has no archived portfolio calibration run.");
      const identity = z.object({ strategy_id: z.string().nullable() }).passthrough();
      const trainingRaw = await getExperiment(root, trainingId);
      const testingRaw = await getExperiment(root, candidate.test_run);
      const training = { ...trainingRaw, strategy_id: identity.parse(trainingRaw).strategy_id };
      const replay = { ...testingRaw, strategy_id: identity.parse(testingRaw).strategy_id };
      if (
        training.kind !== "backtest" ||
        replay.kind !== "backtest" ||
        training.status !== "completed" ||
        replay.status !== "completed" ||
        !training.strategy_version ||
        training.strategy_version !== replay.strategy_version ||
        !String(training.engine_version).includes("+sha256:") ||
        training.engine_version !== replay.engine_version ||
        !training.mcp_api_version ||
        training.mcp_api_version !== replay.mcp_api_version ||
        !training.strategy_id ||
        training.strategy_id !== replay.strategy_id ||
        training.instrument !== replay.instrument ||
        training.timeframe !== replay.timeframe
      )
        throw new Error(
          "Portfolio calibration and evaluation must use matching verified strategy and engine versions, instrument and timeframe.",
        );
      const a = configuration.parse(training.parameters),
        b = configuration.parse(replay.parameters);
      const parameters = ({ from: _from, to: _to, ...spec }: typeof a) =>
        JSON.stringify(Object.entries(spec).sort(([x], [y]) => x.localeCompare(y)));
      if (parameters(a) !== parameters(b))
        throw new Error("Portfolio evaluation uses different strategy settings or transaction costs.");
      const first = dataRecord.parse(
        z.object({ data: z.unknown() }).parse(await artifact(root, trainingId, "summary.json")).data,
      );
      const second = dataRecord.parse(
        z.object({ data: z.unknown() }).parse(await artifact(root, candidate.test_run, "summary.json")).data,
      );
      const candidateData = dataRecord.parse(accepted?.data);
      if (
        candidateData.sha256 !== first.sha256 ||
        candidateData.ticker !== first.ticker ||
        candidateData.first !== first.first ||
        candidateData.last !== first.last ||
        candidateData.timeframe !== first.timeframe
      )
        throw new Error("Archived calibration evidence does not match the accepted validation candidate.");
      if (first.last >= second.first)
        throw new Error("Portfolio evaluation must take place after allocation calibration.");
      const trainingPositions = positionReport.parse(
        await artifact(root, trainingId, "ostester-report.json"),
      );
      const testingPositions = positionReport.parse(
        await artifact(root, candidate.test_run, "ostester-report.json"),
      );
      for (const [stage, positions] of [
        [first, trainingPositions.positions],
        [second, testingPositions.positions],
      ] as const) {
        if (
          positions.some((p) =>
            p.state === "Done"
              ? p.direction !== "Long" ||
                p.security_name !== `${stage.ticker}.txt` ||
                p.open_time.slice(0, 10) < stage.first ||
                p.close_time.slice(0, 10) > stage.last ||
                p.volume <= 0 ||
                Math.abs((p.close_price - p.entry_price) * p.volume - p.commission - p.profit_abs) > 0.001
              : p.volume !== 0 || p.profit_abs !== 0 || p.commission !== 0,
          )
        )
          throw new Error(
            "Portfolio replay requires reconciled long-only positions without unresolved funded trades or cash flows.",
          );
      }
      await checkedQuotes(first, dataDirectory);
      const quotes = await checkedQuotes(second, dataDirectory);
      const id = candidate.validation_run;
      const trades = testingPositions.positions
        .filter(({ state }) => state === "Done")
        .map((p) =>
          replayTrade.parse({
            id,
            instrument: second.ticker,
            open: normalizeTime(p.open_time),
            close: normalizeTime(p.close_time),
            entry_price: p.entry_price,
            exit_price: p.close_price,
            cost_per_share: p.commission / p.volume,
            lot_size: candidate.lot_size,
            ...(candidate.sector ? { sector: candidate.sector } : {}),
          }),
        );
      prepared.push({
        id,
        first,
        second,
        trades,
        quotes,
        capital: a.capital,
        closed: trainingPositions.positions.filter(({ state }) => state === "Done"),
        trainingId,
      });
    });
  }
  const selected = prepared[0];
  if (
    !selected ||
    prepared.some(
      ({ first, second }) =>
        first.first !== selected.first.first ||
        first.last !== selected.first.last ||
        second.first !== selected.second.first ||
        second.last !== selected.second.last,
    )
  )
    throw new Error("Portfolio strategies require the same observed calibration and evaluation windows.");
  const periods = between(selected.first.first, selected.first.last, input.settings.period);
  const series = prepared.map(({ id, closed, capital }) => {
    const totals = new Map(periods.map((date) => [date, 0]));
    for (const position of closed) {
      const date = periodKey(position.close_time.slice(0, 10), input.settings.period);
      if (totals.has(date)) totals.set(date, (totals.get(date) as number) + position.profit_abs / capital);
    }
    return { id, returns: [...totals.values()] };
  });
  const quotes = new Map<string, ReplayQuote>();
  for (const candidate of prepared)
    for (const quote of candidate.quotes) {
      const key = `${quote.instrument}/${quote.date}`,
        previous = quotes.get(key);
      if (previous && (previous.close !== quote.close || previous.volume_shares !== quote.volume_shares))
        throw new Error(
          "Portfolio candidates disagree about liquidity or closing prices for the same instrument.",
        );
      quotes.set(key, quote);
    }
  return {
    periods,
    series,
    trades: prepared.flatMap(({ trades }) => trades),
    quotes: [...quotes.values()],
    evidence: prepared.map(({ id, trainingId, first, second }) => ({
      validation_run: id,
      calibration_run: trainingId,
      calibration_fingerprint: first.sha256,
      evaluation_fingerprint: second.sha256,
    })),
  };
}

async function runAllocationInternal(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  root: string,
  signal?: AbortSignal,
) {
  const input = allocationInput.parse(raw);
  signal?.throwIfAborted();
  const run = `alloc_${randomUUID().replaceAll("-", "")}`;
  const archiveRoot = join(
    dirname(root),
    input.source === "synthetic" ? "osengine-allocation-tests" : "osengine-allocations",
  );
  const folder = join(archiveRoot, run);
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2), { flag: "wx" });
  try {
    await save("request.json", input);
    const context =
      input.source === "archived" ? await archivedInputs(env, root, input) : { ...input, evidence: [] };
    const { periods, series, trades, quotes, evidence } = context;
    if (
      periods.some(
        (p, i) => p !== periodKey(p, input.settings.period) || (i > 0 && p <= (periods[i - 1] as string)),
      )
    )
      throw new Error(
        "Allocation periods must be sorted, unique and aligned to the selected calendar aggregation.",
      );
    const last = periods.at(-1) as string;
    const lastTrainingDay =
      input.settings.period === "week"
        ? addDays(last, 6)
        : addDays(`${addDays(last, 35).slice(0, 7)}-01`, -1);
    if (trades.some(({ open }) => open.slice(0, 10) <= lastTrainingDay))
      throw new Error("Portfolio replay overlaps the calibration periods.");
    await save("inputs.json", { periods, series, trades, quotes, evidence });
    const independent = computeAllocation(series, input.settings);
    const native =
      input.engine === "osengine"
        ? await nativeAllocation(env, folder, periods, series, input.settings, signal)
        : null;
    const weights = native?.weights ?? independent.weights;
    const replay = replayPortfolio(trades, quotes, weights, input.limits);
    const result = {
      status: "completed" as const,
      run,
      folder,
      source: input.source,
      engine: input.engine,
      evidence,
      periods: periods.length,
      correlation: { names: independent.ids, matrix: independent.correlations },
      weights,
      clustering: native?.clustering ?? independent.clusters,
      hrp: native?.hrp ?? {
        covariance: independent.covariance_method,
        merges: independent.merges,
        order: independent.order,
      },
      replay,
      methodology:
        "Calendar-bucket closed P&L over calibration capital; independent historical long-only fills for portfolio evaluation.",
    };
    await save("summary.json", result);
    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    await save("failure.json", { status: "failed", source: input.source, message }).catch(() => {});
    throw new Error(`Allocation experiment ${run} failed: ${message}`);
  } finally {
    if (input.source === "archived") await archiveExperiment(archiveRoot, run);
  }
}

export async function runAllocation(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  root: string,
  signal?: AbortSignal,
) {
  const input = allocationInput.parse(raw);
  if (input.source === "synthetic") return runAllocationInternal(env, input, root, signal);
  for (const candidate of input.candidates) await requireFinalAdmission(root, candidate.validation_run);
  return withFinalAdmissionAccess(root, input.candidates[0]!.validation_run, () =>
    runAllocationInternal(env, input, root, signal),
  );
}

export async function runOsEngineAllocation(env: NodeJS.ProcessEnv, specFile: string, root: string) {
  return runAllocation(env, JSON.parse(await readFile(specFile, "utf8")), root);
}

export function createAllocationFixture(engine: "local" | "osengine" = "local") {
  const periods = Array.from({ length: 16 }, (_, i) => addDays("2024-01-01", 7 * i));
  const series: ReturnSeries[] = [
    { id: "synthetic_a", returns: periods.map((_, i) => (((i * 7) % 13) - 6) / 1000) },
    { id: "synthetic_b", returns: periods.map((_, i) => (((i * 7) % 13) - 5) / 900) },
    { id: "synthetic_c", returns: periods.map((_, i) => (((i * 11) % 17) - 8) / 1400) },
  ];
  const instruments = ["FIXA", "FIXB", "FIXC"];
  const trades = series.map(({ id }, i) => ({
    id,
    instrument: instruments[i] as string,
    open: "2024-06-03T10:00:00",
    close: "2024-06-04T10:00:00",
    entry_price: 100,
    exit_price: 102 + i,
    cost_per_share: 0.2,
    lot_size: 1,
  }));
  const quotes = ["2024-06-03", "2024-06-04"].flatMap((date, i) =>
    instruments.map((instrument, j) => ({ instrument, date, close: 100 + i * (2 + j), volume_shares: 2000 })),
  );
  return synthetic.parse({
    source: "synthetic",
    engine,
    periods,
    series,
    trades,
    quotes,
    settings: {
      period: "week",
      correlation: "pearson",
      covariance: "sample",
      linkage: "average",
      min_correlation: 0.5,
    },
    limits: {
      capital: 100000,
      max_position_fraction: 0.4,
      max_symbol_fraction: 0.4,
      max_volume_fraction: 0.02,
      max_concurrent: 3,
    },
  });
}
