// SPDX-License-Identifier: Apache-2.0
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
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
    keywords: /контртренд|возврат|mean.reversion|bollinger/iu,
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
  const recognized = researchStrategies.filter((name) => models[name].keywords.test(config.request));
  const ordered = [...recognized, ...researchStrategies.filter((name) => !recognized.includes(name))];
  const cap = Math.min(
    config.budget.maxHypotheses,
    config.budget.maxIterations,
    config.budget.maxExperimentRuns,
    config.budget.maxBacktestPasses,
    config.budget.maxHypothesisDepth + 1,
    32,
  );
  const memory = await researchMemory(runs, { through: window.to });
  // Existing discovery-period observations are used only for duplicate detection. Proposal
  // parameters must precede discovery, never derive from future or declared holdout data.
  const priorEvidence = memory.evidence.filter((e) => typeof e.to === "string" && e.to < window.from);
  const known = new Set(priorEvidence.map((e) => e.id));
  const proposals: z.infer<typeof researchLoopInput>["proposals"] = [];
  const decisions: { strategy: string; instrument?: string; evidence?: string; status: string }[] = [];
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
    let selected = false;
    // Only one proposal per reviewed family. Preserve archive ordering rather than ranking on P&L.
    for (const data of input.datasets) {
      if (selected) break;
      if (!(await developmentDataAllowed(runs, data.ticker, window.from, window.to))) {
        decisions.push({ strategy: name, instrument: data.ticker, status: "PROTECTED_WINDOW" });
        continue;
      }
      for (const e of candidates) {
        const p = knobs.parse(e.parameters);
        if (!researchPeriodsValid(name, p.fast, p.fast, p.slow, p.slow)) continue;
        // Do not rerun an already observed same family/parameter/window from the archive.
        // An explicit revalidation mechanism is not an automatic discovery shortcut.
        if (
          memory.evidence.some((old) => {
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
          })
        ) {
          decisions.push({
            strategy: name,
            instrument: data.ticker,
            evidence: e.id,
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
        selected = true;
        break;
      }
    }
  }
  const loop = proposals.length
    ? researchLoopInput.parse({ transform: "SWITCH_STRATEGY_FAMILY_ON_MEASURED_FAILURE", proposals })
    : null;
  const previewHash = arcFingerprint({
    version: "REVIEWED_MEMORY_INTENT_V1",
    campaign: campaign.id,
    config,
    loop,
  });
  return {
    version: "REVIEWED_MEMORY_INTENT_V1" as const,
    status: loop ? "READY_FOR_OPERATOR_REVIEW" : "NO_ELIGIBLE_PROPOSALS",
    director: {
      mode: config.mode,
      preferred_families: recognized.map((name) => models[name].family),
      screening_pass_cap: cap,
    },
    market: {
      observations_used: priorEvidence.length,
      scan_truncated: memory.scan_truncated,
      evidence_basis: "ARCHIVED_DEVELOPMENT_ONLY",
    },
    generator: { classification: "UNCONFIRMED_HYPOTHESIS", proposals: proposals.length },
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
