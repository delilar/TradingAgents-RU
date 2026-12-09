// SPDX-License-Identifier: Apache-2.0
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  type ArcConfig,
  type ArcPlan,
  arcFingerprint,
  campaignStatus,
  checkResearchPlanDuplicate,
  pinnedDatasetVersion,
} from "./arc-core.js";
import { prepareResearchLoop, researchLoopInput } from "./arc-loop.js";
import { arcDb } from "./arc-storage.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { critiqueResearchProposal, researchMemory } from "./research-intelligence.js";
import { type ResearchStrategy, researchPeriodsValid, researchStrategies } from "./research-strategies.js";
import { testerInput } from "./tester.js";

const sha = z.string().regex(/^sha256:[0-9a-f]{64}$/);
const ticker = z.string().regex(/^[A-Z0-9]{1,16}$/);
const frame = z.enum(["Day", "Hour1", "Min30"]);
const strategy = z.enum(researchStrategies);

/** Operational paths and source identities are supplied by the operator, never guessed by NLP. */
export const researchIntentInput = z.strictObject({
  capital: z.number().finite().positive().max(1e9),
  datasets: z
    .array(z.strictObject({ ticker, timeframe: frame, path: z.string().min(1), version: sha }))
    .min(1)
    .max(300),
  source_versions: z
    .array(z.strictObject({ strategy, version: sha }))
    .min(1)
    .max(4),
  // Operator-confirmed meaning for requests outside the reviewed family vocabulary.
  interpretation: z
    .strictObject({
      goal_quote: z.string().min(1).max(2000),
      instruments: z.array(ticker).min(1).max(100),
      timeframes: z.array(frame).min(1).max(3),
      strategies: z.array(strategy).min(1).max(4),
      constraints: z
        .array(
          z.strictObject({
            quote: z.string().min(1).max(500),
            field: z.enum([
              "maxBacktestPasses",
              "maxIterations",
              "min_closed_trades",
              "max_drawdown_percent",
              "min_profit_factor",
            ]),
            value: z.number().finite().nonnegative(),
          }),
        )
        .max(24),
    })
    .optional(),
  expected_preview_hash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
});

const models: Record<ResearchStrategy, { family: string; mechanism: string; keywords: RegExp }> = {
  IntersectionOfTwoEma: {
    family: "trend_following",
    mechanism: "Price persistence after a completed-candle EMA crossover may persist after costs.",
    keywords: /\bema\b|(?<!контр)тренд|\btrend\b/iu,
  },
  CountertrendBollinger: {
    family: "mean_reversion",
    mechanism: "A completed-candle excursion from a volatility band may revert after costs.",
    keywords: /контртренд|возврат|mean.reversion|bollinger|countertrend/iu,
  },
  BreakMomentum: {
    family: "momentum",
    mechanism: "Persistent completed-candle momentum may precede additional directional returns after costs.",
    keywords: /импульс|momentum/iu,
  },
  BreakPriceChannel: {
    family: "breakout",
    mechanism: "A completed-candle price-channel breakout may precede continuation after costs.",
    keywords: /пробо|breakout|donchian|channel/iu,
  },
};

const knobs = z.object({ fast: z.number().int().min(2).max(100), slow: z.number().int().min(1).max(200) });
const canonicalTicker = (s: unknown) =>
  String(s ?? "")
    .toUpperCase()
    .replace(/^MOEX:/, "");

/** Extract only explicit references. Operators can bind other wording to the frozen fields. */
function requestScope(config: ArcConfig) {
  const request = config.request;
  const instruments = [
    ...new Set([
      ...config.instruments.filter((t) => new RegExp(`\\b${t}\\b`, "i").test(request)),
      ...Array.from(request.matchAll(/MOEX:([A-Z0-9]{1,16})\b/gi), (m) => m[1]!.toUpperCase()),
    ]),
  ];
  const frames = [
    ["Day", /\bdaily\b|\bday\b|дневн/iu],
    ["Hour1", /\bhour1\b|\bhourly\b|часов/iu],
    ["Min30", /\bmin30\b|30[- ]?(?:min|мин)/iu],
  ] as const;
  const timeframes = frames.filter(([, pattern]) => pattern.test(request)).map(([value]) => value);
  const unresolved: string[] = [];
  for (const t of instruments)
    if (!config.instruments.includes(t)) unresolved.push(`Instrument outside frozen universe: ${t}`);
  for (const f of timeframes)
    if (!config.timeframes.includes(f)) unresolved.push(`Timeframe outside frozen universe: ${f}`);
  // A negation can change any of these preferences. Require explicit reviewed scope.
  if (
    /\b(?:except|exclude|without|only|not)\b|(?<![а-яё])(?:кроме|исключая|без|только|не)(?![а-яё])/iu.test(
      request,
    )
  )
    unresolved.push("Explicit restriction requires reviewed bindings");
  const checks = [
    {
      field: "maxBacktestPasses",
      pattern: /(?:max(?:imum)?|at most|до)\s+(\d+)\s+(?:passes|проход)/iu,
      bound: config.budget.maxBacktestPasses,
      maximum: true,
    },
    {
      field: "min_closed_trades",
      pattern: /(?:at least|min(?:imum)?|минимум|от)\s+(\d+)\s+(?:(?:closed|закрытых)\s+)?(?:trades|сдел)/iu,
      bound: config.protocol.min_closed_trades,
      maximum: false,
    },
    {
      field: "max_drawdown_percent",
      pattern: /(?:drawdown|просадк[аиу]?)\s*(?:<=|до|at most|max)?\s*(\d+(?:[.,]\d+)?)\s*%/iu,
      bound: config.protocol.max_drawdown_percent,
      maximum: true,
    },
  ];
  const constraints = [];
  for (const c of checks) {
    for (const match of request.matchAll(new RegExp(c.pattern.source, "giu"))) {
      const value = Number(match[1]!.replace(",", "."));
      constraints.push({ field: c.field, value, quote: match[0] });
      if (c.maximum ? c.bound > value : c.bound < value)
        unresolved.push(`Frozen ${c.field} conflicts with ${match[0]}`);
    }
  }
  return { instruments, timeframes, constraints, unresolved };
}

/** Director/market/generator/critic pipeline for the reviewed strategy pool. It has no external I/O
 * other than the archive; neither narrative output nor memory may grant execution/admission. */
export async function previewResearchIntent(runs: string, campaignId: string, raw: unknown) {
  const input = researchIntentInput.parse(raw),
    campaign = await campaignStatus(runs, campaignId),
    config = campaign.config;
  if (campaign.state !== "DRAFT" || campaign.hypotheses.length || campaign.jobs.length)
    throw Error("Intent planning requires an empty DRAFT campaign");
  if (!["MARKET_DISCOVERY", "STRATEGY_DISCOVERY", "HYPOTHESIS_VALIDATION"].includes(config.mode))
    throw Error("This reviewed intent planner does not support the selected campaign mode");
  const sources = new Map<ResearchStrategy, string>(),
    datasetKeys = new Set<string>();
  for (const source of input.source_versions) {
    if (sources.has(source.strategy)) throw Error("Duplicate strategy-source identity");
    sources.set(source.strategy, source.version);
  }
  const window = config.protocol.discovery;
  for (const data of input.datasets) {
    const key = `${data.ticker}/${data.timeframe}`;
    if (datasetKeys.has(key)) throw Error("Duplicate discovery dataset identity");
    datasetKeys.add(key);
    if (
      !config.instruments.includes(data.ticker) ||
      !config.timeframes.includes(data.timeframe) ||
      !isAbsolute(data.path) ||
      data.version !==
        pinnedDatasetVersion(config, { ...window, ticker: data.ticker, timeframe: data.timeframe })
    )
      throw Error("Discovery dataset differs from frozen campaign universe or pin");
  }
  const inferred = requestScope(config);
  const interpretation = input.interpretation;
  if (interpretation) {
    if (
      !config.request.includes(interpretation.goal_quote) ||
      interpretation.instruments.some((t) => !config.instruments.includes(t)) ||
      interpretation.timeframes.some((t) => !config.timeframes.includes(t)) ||
      interpretation.strategies.some((s) => !sources.has(s))
    )
      throw Error("Reviewed interpretation contradicts request quote, source pins or campaign universe");
    for (const constraint of interpretation.constraints) {
      const frozen = { ...config.budget, ...config.protocol }[constraint.field];
      if (!config.request.includes(constraint.quote) || constraint.value !== frozen)
        throw Error("Reviewed constraint differs from request quote or frozen protocol");
    }
  }
  const recognized =
    interpretation?.strategies ??
    researchStrategies.filter((name) => models[name].keywords.test(config.request));
  const ordered = interpretation
    ? recognized
    : [...recognized, ...researchStrategies.filter((name) => !recognized.includes(name))];
  const cap = Math.min(
    config.budget.maxHypotheses,
    config.budget.maxIterations,
    config.budget.maxExperimentRuns,
    config.budget.maxBacktestPasses,
    config.budget.maxHypothesisDepth + 1,
    32,
  );
  const selectedTickers = interpretation?.instruments ?? inferred.instruments;
  const selectedFrames = interpretation?.timeframes ?? inferred.timeframes;
  const unresolved = inferred.unresolved.filter(
    (reason) => !interpretation || reason !== "Explicit restriction requires reviewed bindings",
  );
  const memory = await researchMemory(runs, { through: window.to });
  if (memory.scan_truncated) unresolved.push("Archive duplicate search incomplete");
  // Existing discovery-period observations are used only for duplicate detection. Proposal
  // parameters must precede discovery, never derive from future or declared holdout data.
  const priorEvidence = memory.evidence.filter((e) => typeof e.to === "string" && e.to < window.from);
  const known = new Set(priorEvidence.map((e) => e.id));
  const proposals: z.infer<typeof researchLoopInput>["proposals"] = [];
  const decisions: {
    strategy: string;
    instrument?: string;
    evidence?: string;
    duplicate_of?: string;
    status: string;
  }[] = [];
  // Round-robin across families before adding another instrument for the same family.
  for (const data of input.datasets) {
    if (unresolved.length) break;
    if (
      (selectedTickers.length && !selectedTickers.includes(data.ticker)) ||
      (selectedFrames.length && !selectedFrames.includes(data.timeframe))
    )
      continue;
    for (const name of ordered) {
      if (proposals.length >= cap) break;
      const version = sources.get(name);
      if (!version) {
        decisions.push({ strategy: name, status: "MISSING_PINNED_SOURCE" });
        continue;
      }
      const candidates = priorEvidence.filter(
        (e) => e.strategy === name && e.strategy_version === version && knobs.safeParse(e.parameters).success,
      );
      if (!candidates.length) {
        decisions.push({ strategy: name, status: "NO_ARCHIVED_PARAMETERS" });
        continue;
      }

      if (!(await developmentDataAllowed(runs, data.ticker, window.from, window.to))) {
        decisions.push({ strategy: name, instrument: data.ticker, status: "PROTECTED_WINDOW" });
        continue;
      }
      for (const e of candidates) {
        const p = knobs.parse(e.parameters);
        if (!researchPeriodsValid(name, p.fast, p.fast, p.slow, p.slow)) continue;
        // Do not rerun an already observed same family/parameter/window from the archive.
        // An explicit revalidation mechanism is not an automatic discovery shortcut.
        const observedDuplicate = memory.evidence.find((old) => {
          const q = knobs.safeParse(old.parameters);
          return (
            old.strategy === name &&
            canonicalTicker(old.instrument) === data.ticker &&
            old.timeframe === data.timeframe &&
            old.from === window.from &&
            old.to === window.to &&
            q.success &&
            q.data.fast === p.fast &&
            q.data.slow === p.slow
          );
        });
        if (observedDuplicate) {
          decisions.push({
            strategy: name,
            instrument: data.ticker,
            evidence: e.id,
            duplicate_of: observedDuplicate.id,
            status: "ARCHIVED_DUPLICATE",
          });
          continue;
        }
        const payload = testerInput.parse({
          ticker: data.ticker,
          timeframe: data.timeframe,
          ...window,
          ...p,
          strategy: name,
          capital: input.capital,
          commission_percent: config.protocol.commission_percent,
          slippage_steps: config.protocol.slippage_steps,
          source: "osdata",
          ...(config.protocol.conditional_execution_model
            ? { conditional_execution_model: config.protocol.conditional_execution_model }
            : {}),
        });
        // The reviewed screening loop does not authorize specialized conditional/native stress policies.
        if (payload.conditional_execution_model)
          throw Error("Intent screening requires a plain reviewed native protocol");
        const plan: ArcPlan = {
          hypothesisId: "unassigned",
          kind: "screening",
          strategy: name,
          strategyVersion: version,
          ticker: data.ticker,
          timeframe: data.timeframe,
          ...window,
          datasetVersion: data.version,
          engineVersion: config.protocol.engine_version,
          parameters: p,
          execution: { capital: input.capital, source: "osdata", dataset_path: data.path, long_only: true },
          commissionPercent: payload.commission_percent,
          slippageSteps: payload.slippage_steps,
          estimatedPasses: 1,
          payload,
        };
        const duplicate = await arcDb(runs, (db) => {
          try {
            return !!checkResearchPlanDuplicate(db, plan, campaignId);
          } catch {
            return true;
          }
        });
        if (duplicate) {
          decisions.push({ strategy: name, evidence: e.id, status: "QUEUE_DUPLICATE_OR_RETRY_REQUIRED" });
          continue;
        }
        const mechanism = models[name].mechanism;
        const falsification = `Reject if preregistered development criteria fail (at least ${config.protocol.min_closed_trades} closed trades, drawdown and costs).`;
        const review = critiqueResearchProposal(
          {
            mechanism,
            refutation: falsification,
            requiredData: ["OHLCV", "dated_lot", "execution_costs"],
            evidenceIds: [e.id],
            usesSealedResults: false,
          },
          known,
        );
        if (review.decision !== "ELIGIBLE_FOR_PLANNING") continue;
        const { hypothesisId: _placeholder, ...candidate } = plan;
        proposals.push({ plan: candidate, mechanism, falsification, evidenceIds: [e.id] });
        decisions.push({
          strategy: name,
          instrument: data.ticker,
          evidence: e.id,
          status: "CANDIDATE_NOT_CONFIRMED",
        });
        break;
      }
    }
  }
  const loop = proposals.length
    ? researchLoopInput.parse({ transform: "MEASURED_CONSTRAINT_V2", proposals })
    : null;
  const previewHash = arcFingerprint({
    version: "REVIEWED_MEMORY_INTENT_V2",
    campaign: campaign.id,
    config,
    interpretation: interpretation ?? null,
    loop,
  });
  return {
    version: "REVIEWED_MEMORY_INTENT_V2" as const,
    status: unresolved.length
      ? "REQUEST_SCOPE_REVIEW_REQUIRED"
      : loop
        ? "READY_FOR_OPERATOR_REVIEW"
        : "NO_ELIGIBLE_PROPOSALS",
    director: {
      goal: interpretation?.goal_quote ?? config.request,
      interpretation: interpretation ?? null,
      extracted: inferred,
      unresolved,
      mode: config.mode,
      universe: { instruments: config.instruments, timeframes: config.timeframes },
      partitions: { discovery: window, development: config.protocol.development },
      available_data: input.datasets.map(({ ticker, timeframe, version }) => ({
        ticker,
        timeframe,
        version,
      })),
      budget: config.budget,
      criteria: {
        min_closed_trades: config.protocol.min_closed_trades,
        max_drawdown_percent: config.protocol.max_drawdown_percent,
        min_profit_factor: config.protocol.min_profit_factor,
        commission_percent: config.protocol.commission_percent,
        slippage_steps: config.protocol.slippage_steps,
        benchmark: config.protocol.benchmark,
      },
      interpretation_basis: interpretation
        ? "REVIEWED_BINDINGS_TO_FROZEN_PROTOCOL"
        : "Requested families are preferences; limits and universe come from the operator-frozen campaign.",
      evidence_ids: [...new Set(proposals.flatMap((p) => p.evidenceIds))],
      preferred_families: recognized.map((name) => models[name].family),
      screening_pass_cap: cap,
    },
    market: {
      observations_used: priorEvidence.length,
      scan_truncated: memory.scan_truncated,
      evidence_basis: "ARCHIVED_DEVELOPMENT_ONLY",
    },
    generator: {
      classification: "UNCONFIRMED_HYPOTHESIS",
      proposals: proposals.length,
      candidates: proposals.map(({ plan, mechanism, falsification, evidenceIds }) => ({
        strategy: plan.strategy,
        ticker: plan.ticker,
        mechanism,
        falsification,
        evidenceIds,
      })),
    },
    critic: decisions,
    loop,
    preview_hash: previewHash,
    limitations: [
      "No budget expansion or native execution authorized",
      "Actual source hashes and dataset bytes require existing native preflight",
      "No sealed final or ACCEPT evidence inferred",
    ],
  };
}

/** Explicit commit after review. Reuses the existing frozen loop and leaves dispatch separate. */
export async function prepareResearchIntent(runs: string, campaignId: string, raw: unknown) {
  const input = researchIntentInput.parse(raw);
  const preview = await previewResearchIntent(runs, campaignId, raw);
  if (!preview.loop) return preview;
  if (input.expected_preview_hash !== preview.preview_hash)
    throw Error("Research preview changed or was not reviewed; expected_preview_hash is required");
  const frozen = await prepareResearchLoop(runs, campaignId, preview.loop);
  return { ...preview, status: "FROZEN_REVIEWED_POOL", blueprint_hash: frozen.hash };
}
