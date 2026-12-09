// SPDX-License-Identifier: Apache-2.0
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { getExperiment, getExperimentArtifact, saveWorkflowReport } from "./experiment-store.js";
import { collectHistoricalLotEvidence } from "./historical-lot-evidence.js";
import { verifyNativeConditionalPair } from "./native-conditional-evidence.js";
import { nativeMoscowTimestamp } from "./native-equity.js";
import { verifyNativeSlippagePair } from "./native-slippage-evidence.js";
import { auditTerminalPendingNativeV1 } from "./terminal-pending.js";

const runId = z.string().regex(/^ta_[0-9a-f]{32}$/);
const inputSchema = z.strictObject({
  base: runId,
  stress: runId,
  extra_slippage_steps: z.number().int().min(1).max(30),
});
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const timeframe = z.enum(["Day", "Hour1", "Min30"]);
const parameters = z
  .object({
    ticker: z.string(),
    timeframe: timeframe.optional(),
    from: z.iso.date(),
    to: z.iso.date(),
    fast: z.number().int(),
    slow: z.number().int(),
    capital: z.number().positive(),
    commission_percent: z.number().nonnegative(),
    slippage_steps: z.number().int().nonnegative(),
    source: z.literal("osdata"),
  })
  .passthrough();
const datasetSchema = z
  .object({
    sha256: digest,
    ticker: z.string(),
    timeframe,
    source: z.literal("MoexDataServer"),
    board: z.literal("TQBR"),
    name: z.string(),
    setName: z.string(),
    requested_from: z.iso.date(),
    requested_to: z.iso.date(),
  })
  .passthrough();
const marketSchema = z.object({
  sha256: digest,
  ticker: z.string(),
  timeframe,
  time_zone: z.literal("Europe/Moscow"),
  timestamp_basis: z.literal("bar_start"),
  candles: z
    .array(
      z.object({
        date: z.iso.date(),
        time: z.string().regex(/^\d{6}$/),
        prices: z.tuple([
          z.number().positive(),
          z.number().positive(),
          z.number().positive(),
          z.number().positive(),
          z.number().nonnegative(),
        ]),
      }),
    )
    .min(1),
});
const provenanceSchema = z.object({
  strategy_version: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  engine_version: z.string().regex(/\+sha256:[a-f0-9]{64}$/),
  mcp_api_version: z.literal("V2"),
});
const record = z.record(z.string(), z.unknown());
const configSchema = z.object({
  execution: record,
  data: record,
  portfolio: record,
  tab: record,
  charges: record,
  parameters: record,
});
const names = [
  "request.json",
  "dataset.json",
  "market-observations.json",
  "provenance.json",
  "tester-config.json",
  "ostester-report.json",
] as const;

export async function loadAuditRun(root: string, run: string) {
  const meta = await getExperiment(root, run);
  if (
    meta.status !== "completed" ||
    meta.kind !== "backtest" ||
    typeof meta.instrument !== "string" ||
    typeof meta.from_date !== "string" ||
    typeof meta.to_date !== "string" ||
    !(await developmentDataAllowed(root, meta.instrument, meta.from_date, meta.to_date))
  )
    throw Error("A completed, unsealed development backtest is required");
  // Finish each database access before starting the next so a rejected audit
  // never leaves work running against an archive the caller may remove.
  const rawArtifacts = [];
  for (const name of names) rawArtifacts.push(await getExperimentArtifact(root, run, name));
  const [requestRaw, datasetRaw, marketRaw, provenanceRaw, configRaw, reportRaw] = rawArtifacts;
  const { spec, data, strategy } = z
    .object({ spec: parameters, data: datasetSchema, strategy: z.string() })
    .parse(requestRaw);
  const dataset = datasetSchema.parse(datasetRaw),
    market = marketSchema.parse(marketRaw);
  const provenance = provenanceSchema.parse(provenanceRaw),
    config = configSchema.parse(configRaw);
  const report = z
    .object({
      tester_settings: record,
      execution_export: record,
      robots: z.tuple([
        z.object({ name: z.string(), parameters: z.array(record), sources: z.array(record) }),
      ]),
    })
    .passthrough()
    .parse(reportRaw);
  const robot = report.robots[0],
    settings = report.tester_settings,
    engineHash = provenance.engine_version.split("+sha256:").at(-1);
  if (
    meta.instrument !== spec.ticker ||
    meta.from_date !== spec.from ||
    meta.to_date !== spec.to ||
    meta.timeframe !== (spec.timeframe ?? "Day") ||
    meta.strategy_version !== provenance.strategy_version ||
    meta.engine_version !== provenance.engine_version ||
    meta.strategy_id !== strategy ||
    robot.name !== run ||
    !isDeepStrictEqual(data, dataset) ||
    dataset.requested_from !== spec.from ||
    dataset.requested_to !== spec.to ||
    dataset.ticker !== spec.ticker ||
    dataset.timeframe !== meta.timeframe ||
    !meta.datasets.some((d) => d.fingerprint === dataset.sha256) ||
    market.sha256 !== dataset.sha256 ||
    market.ticker !== dataset.ticker ||
    market.timeframe !== dataset.timeframe ||
    engineHash !== report.execution_export.engine_sha256 ||
    engineHash !== settings.engine_sha256 ||
    engineHash !== config.execution.engine_sha256
  )
    throw Error("Development archive, loaded engine or market identity mismatch");
  if (
    settings.slippage_to_simple_order !== spec.slippage_steps ||
    settings.slippage_to_stop_order !== spec.slippage_steps ||
    config.execution.slippage_to_simple_order !== spec.slippage_steps ||
    config.execution.slippage_to_stop_order !== spec.slippage_steps ||
    config.portfolio.start_portfolio !== spec.capital ||
    settings.start_portfolio !== spec.capital ||
    config.data.type_tester_data !== "Candle" ||
    config.tab.time_frame !== market.timeframe ||
    config.tab.security_name !== dataset.name ||
    config.tab.server_type !== "Tester" ||
    config.tab.commission_type !== "Percent" ||
    config.tab.commission_value !== spec.commission_percent ||
    typeof settings.time_start !== "string" ||
    typeof settings.time_end !== "string" ||
    typeof config.data.date_from !== "string" ||
    typeof config.data.date_to !== "string" ||
    !settings.time_start.startsWith(spec.from + "T") ||
    !settings.time_end.startsWith(spec.to + "T") ||
    nativeMoscowTimestamp(config.data.date_from) !== nativeMoscowTimestamp(settings.time_start) ||
    nativeMoscowTimestamp(config.data.date_to) !== nativeMoscowTimestamp(settings.time_end) ||
    nativeMoscowTimestamp(settings.time_start) >= nativeMoscowTimestamp(settings.time_end)
  )
    throw Error("Archived execution settings mismatch");
  const { slippage_steps: steps, ...fixedSpec } = spec;
  const {
    slippage_to_simple_order: _simple,
    slippage_to_stop_order: _stop,
    ...fixedExecution
  } = config.execution;
  const { slippage_to_simple_order: _s, slippage_to_stop_order: _t, ...fixedSettings } = settings;
  const identity = arcFingerprint({
    spec: fixedSpec,
    dataset,
    market,
    provenance,
    config: { ...config, execution: fixedExecution },
    settings: fixedSettings,
    strategy,
    parameters: robot.parameters,
    sources: robot.sources,
  });
  const artifacts = Object.fromEntries(
    names.map((name) => [name, digest.parse(meta.files.find((f) => f.name === name)?.sha256)]),
  );
  const traceFile = meta.files.find((file) => file.name === "native-conditional-trace.json");
  let trace: unknown;
  if (traceFile) {
    trace = await getExperimentArtifact(root, run, "native-conditional-trace.json");
    artifacts["native-conditional-trace.json"] = digest.parse(traceFile.sha256);
  }
  return {
    run,
    spec,
    steps,
    identity,
    dataset,
    market,
    report: reportRaw,
    provenance,
    artifacts,
    trace,
    request: requestRaw,
  };
}

type AuditRun = Awaited<ReturnType<typeof loadAuditRun>>;

function auditRun(archive: AuditRun) {
  const { dataset, market, spec, report } = archive;
  if (dataset.ticker !== "SBER" || dataset.board !== "TQBR")
    throw Error("Historical reference currently covers SBER/TQBR only");
  const lot = collectHistoricalLotEvidence(
    {
      ticker: dataset.ticker,
      board: dataset.board,
      isin: "RU0009029540",
      from: spec.from,
      to: spec.to,
      marketDates: [...new Set(market.candles.map((candle) => candle.date))],
    },
    report,
  );
  const terminal = auditTerminalPendingNativeV1(report, { ...market, capital: spec.capital });
  return { run: archive.run, slippage_steps: archive.steps, artifacts: archive.artifacts, lot, terminal };
}

/** Additional development evidence. Frozen final assessments use their original collectors. */
export async function auditExecutionPair(root: string, input: unknown) {
  const spec = inputSchema.parse(input);
  if (spec.base === spec.stress) throw Error("Two different archived runs are required");
  const base = await loadAuditRun(root, spec.base);
  const stress = await loadAuditRun(root, spec.stress);
  if (base.identity !== stress.identity || stress.steps - base.steps !== spec.extra_slippage_steps)
    throw Error("Runs differ from the requested paired execution design");
  const report = {
    kind: "ARC_DEVELOPMENT_EXECUTION_PAIR_V1",
    scope: "DEVELOPMENT_ONLY",
    input: spec,
    fixed_inputs_sha256: base.identity,
    dataset_sha256: base.dataset.sha256,
    engine: base.provenance.engine_version,
    baseline: auditRun(base),
    stress: auditRun(stress),
    conditional: verifyNativeConditionalPair({ base, stress, extraSlippageSteps: spec.extra_slippage_steps }),
    frozen_plain_market_check: verifyNativeSlippagePair({
      base,
      stress,
      extraSlippageSteps: spec.extra_slippage_steps,
    }),
  };
  const id = "workflow_" + arcFingerprint(report).slice(0, 32);
  await saveWorkflowReport(root, id, report, { reuseIdentical: true });
  return { id, ...report };
}
