// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  type ArcExecutionResult,
  type ArcExecutor,
  type ArcHypothesis,
  type ArcPlan,
  addHypothesis,
  arcFingerprint,
  arcPlan,
  campaignStatus,
  pinnedDatasetVersion,
  planCampaign,
  runCampaign,
  transitionCampaign,
} from "./arc-core.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { critiqueResearchProposal, researchMemory } from "./research-intelligence.js";
import { researchPeriodsValid, researchStrategies } from "./research-strategies.js";
import { testerInput } from "./tester.js";

const proposal = z.strictObject({
  plan: arcPlan.omit({ hypothesisId: true }),
  mechanism: z.string().min(20).max(2000),
  falsification: z.string().min(10).max(2000),
  evidenceIds: z.array(z.string()).min(1).max(100),
});
export const researchLoopInput = z.strictObject({
  proposals: z.array(proposal).min(1).max(32),
  transform: z.enum(["SWITCH_STRATEGY_FAMILY_ON_MEASURED_FAILURE", "MEASURED_CONSTRAINT_V2"]),
});
type LoopInput = z.infer<typeof researchLoopInput>;
type Proposal = LoopInput["proposals"][number];
type LoopState = { blueprint: LoopInput; hash: string; cursor: number; status: string; entries: Entry[] };
type Entry = {
  index: number;
  hypothesisId: string;
  jobId: string;
  result: ArcExecutionResult | null;
  failureReasons: string[];
};
const metadata = {
  IntersectionOfTwoEma: {
    family: "trend_following",
    features: ["EMA"],
    entry: "Fast EMA crosses above slow EMA on a closed candle",
    exit: "Reverse EMA crossover",
  },
  CountertrendBollinger: {
    family: "mean_reversion",
    features: ["Bollinger Bands"],
    entry: "Reviewed native countertrend band signal on a closed candle",
    exit: "Reviewed native countertrend exit",
  },
  BreakMomentum: {
    family: "momentum",
    features: ["Momentum"],
    entry: "Reviewed native momentum breakout on a closed candle",
    exit: "Reviewed native momentum stop",
  },
  BreakPriceChannel: {
    family: "breakout",
    features: ["Donchian channel"],
    entry: "Reviewed native upper price channel breakout",
    exit: "Reviewed native lower price channel exit",
  },
} as const;

async function storage<T>(runs: string, fn: Parameters<typeof arcDb<T>>[1]) {
  return arcDb(runs, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS arc_loop (
      campaign_id TEXT PRIMARY KEY REFERENCES arc_campaign(id), blueprint TEXT NOT NULL, blueprint_hash TEXT NOT NULL,
      cursor INTEGER NOT NULL, status TEXT NOT NULL, entries TEXT NOT NULL
    ) STRICT;`);
    return fn(db);
  });
}
async function state(runs: string, campaign: string): Promise<LoopState | null> {
  return storage(runs, (db) => {
    const row = db.prepare("SELECT * FROM arc_loop WHERE campaign_id=?").get(campaign);
    return row
      ? {
          blueprint: researchLoopInput.parse(JSON.parse(String(row.blueprint))),
          hash: String(row.blueprint_hash),
          cursor: Number(row.cursor),
          status: String(row.status),
          entries: JSON.parse(String(row.entries)) as Entry[],
        }
      : null;
  });
}
async function save(runs: string, campaign: string, s: LoopState) {
  await storage(runs, (db) =>
    arcTransaction(db, () => {
      db.prepare(
        "UPDATE arc_loop SET cursor=?,status=?,entries=? WHERE campaign_id=? AND blueprint_hash=?",
      ).run(s.cursor, s.status, JSON.stringify(s.entries), campaign, s.hash);
    }),
  );
}

function checkProposal(p: Proposal) {
  const strategy = z.enum(researchStrategies).parse(p.plan.strategy),
    payload = testerInput.parse(p.plan.payload);
  if (p.plan.kind !== "screening" || payload.generated_id)
    throw new Error("Automatic loop permits reviewed existing-robot screening only");
  if (!researchPeriodsValid(strategy, payload.fast, payload.fast, payload.slow, payload.slow))
    throw new Error("Unsupported native robot parameter values");
  const expected = {
    ticker: p.plan.ticker,
    from: p.plan.from,
    to: p.plan.to,
    timeframe: p.plan.timeframe,
    strategy,
    commission_percent: p.plan.commissionPercent,
    slippage_steps: p.plan.slippageSteps,
    fast: p.plan.parameters.fast,
    slow: p.plan.parameters.slow,
  };
  const actual = {
    ticker: payload.ticker,
    from: payload.from,
    to: payload.to,
    timeframe: payload.timeframe ?? "Day",
    strategy: payload.strategy ?? "IntersectionOfTwoEma",
    commission_percent: payload.commission_percent,
    slippage_steps: payload.slippage_steps,
    fast: payload.fast,
    slow: payload.slow,
  };
  if (arcFingerprint(expected) !== arcFingerprint(actual) || p.plan.estimatedPasses !== 1)
    throw new Error("Proposal payload conflicts with preregistered screening identity");
  if (Object.keys(p.plan.parameters).sort().join(",") !== "fast,slow")
    throw new Error("Only reviewed two-axis native screening parameters are supported");
  return { strategy, payload };
}

/** Request ranking is a transparent template selector; no LLM conclusion or random indicator search. */
function preference(request: string, p: Proposal) {
  const text = request.toLowerCase(),
    strategy = p.plan.strategy;
  if (/контртренд|возврат|mean.reversion|bollinger/.test(text) && strategy === "CountertrendBollinger")
    return 0;
  if (/пробо|breakout|channel/.test(text) && strategy === "BreakPriceChannel") return 0;
  if (/импульс|momentum/.test(text) && strategy === "BreakMomentum") return 0;
  if (/тренд|trend|ema/.test(text) && strategy === "IntersectionOfTwoEma") return 0;
  return 1;
}

/** Persists the complete reviewed search space before any run. It cannot be enlarged on resume. */
export async function prepareResearchLoop(runs: string, campaignId: string, input: unknown) {
  const config = researchLoopInput.parse(input),
    c = await campaignStatus(runs, campaignId),
    existing = await state(runs, campaignId);
  const ordered = {
    ...config,
    proposals: config.proposals
      .map((p, index) => ({ p, index }))
      .sort(
        (a, b) => preference(c.config.request, a.p) - preference(c.config.request, b.p) || a.index - b.index,
      )
      .map((x) => x.p),
  };
  const hash = arcFingerprint(ordered);
  if (existing) {
    if (existing.hash !== hash)
      throw new Error("Research loop blueprint is immutable; create a new preregistered campaign");
    return existing;
  }
  if (c.state !== "DRAFT" || c.hypotheses.length || c.jobs.length)
    throw new Error("Automatic loop requires a new empty campaign");
  if (
    config.proposals.length >
    Math.min(
      c.config.budget.maxHypotheses,
      c.config.budget.maxExperimentRuns,
      c.config.budget.maxIterations,
      c.config.budget.maxBacktestPasses,
    )
  )
    throw new Error("Reviewed search pool exceeds fixed campaign budget");
  const memory = await researchMemory(runs, { before: c.config.protocol.discovery.from }),
    knownIds = new Set(memory.evidence.map((x) => x.id)),
    seen = new Set<string>();
  for (const p of ordered.proposals) {
    const { strategy, payload } = checkProposal(p);
    const review = critiqueResearchProposal(
      {
        mechanism: p.mechanism,
        refutation: p.falsification,
        requiredData: ["OHLCV"],
        evidenceIds: p.evidenceIds,
        usesSealedResults: false,
      },
      knownIds,
    );
    if (review.decision !== "ELIGIBLE_FOR_PLANNING")
      throw new Error(`Proposal failed deterministic critic: ${review.reasons.join(",")}`);
    if (!(await developmentDataAllowed(runs, p.plan.ticker, p.plan.from, p.plan.to)))
      throw new Error("Proposal intersects sealed control data");
    // Knobs must have been observed in archive rather than invented while constructing a new search.
    const matching = p.evidenceIds
      .map((id) => memory.evidence.find((x) => x.id === id))
      .filter((x) => x !== undefined);
    if (
      !matching.some(
        (x) =>
          x.strategy === strategy &&
          x.parameters &&
          typeof x.parameters === "object" &&
          (x.parameters as Record<string, unknown>).fast === payload.fast &&
          (x.parameters as Record<string, unknown>).slow === payload.slow,
      )
    )
      throw new Error("Proposal needs archived scalar parameters of the same reviewed native robot");
    const window = c.config.protocol.discovery;
    if (
      !c.config.instruments.includes(p.plan.ticker) ||
      !c.config.timeframes.includes(p.plan.timeframe) ||
      p.plan.from < window.from ||
      p.plan.to > window.to ||
      p.plan.from >= p.plan.to
    )
      throw new Error("Proposal violates campaign discovery universe/window");
    if (
      p.plan.commissionPercent !== c.config.protocol.commission_percent ||
      p.plan.slippageSteps !== c.config.protocol.slippage_steps ||
      p.plan.datasetVersion !== pinnedDatasetVersion(c.config, p.plan) ||
      p.plan.engineVersion !== c.config.protocol.engine_version
    )
      throw new Error("Proposal conflicts with frozen research protocol");
    const fingerprint = arcFingerprint(p.plan);
    if (seen.has(fingerprint)) throw new Error("Duplicate proposal in reviewed pool");
    seen.add(fingerprint);
  }
  const s: LoopState = { blueprint: ordered, hash, cursor: 0, status: "READY", entries: [] };
  await storage(runs, (db) =>
    db
      .prepare("INSERT INTO arc_loop VALUES(?,?,?,?,?,?)")
      .run(campaignId, JSON.stringify(ordered), hash, 0, s.status, "[]"),
  );
  return s;
}

function measuredFailure(result: ArcExecutionResult, minTrades: number, maxDrawdown: number) {
  const reasons: string[] = [];
  if (result.verdict === "REJECT") reasons.push("deterministic_rejection");
  for (const finding of result.findings ?? []) {
    if (!finding || typeof finding !== "object") continue;
    const record = finding as Record<string, unknown>,
      metrics = record.metrics;
    if (!metrics || typeof metrics !== "object") continue;
    const m = metrics as Record<string, unknown>;
    if (typeof m.net_profit === "number" && m.net_profit <= 0)
      reasons.push("non_positive_observed_net_profit");
    if (typeof m.max_drawdown_percent === "number" && Math.abs(m.max_drawdown_percent) > maxDrawdown)
      reasons.push("excessive_observed_drawdown");
    const trades = m.closed_trades ?? m.trades;
    if (typeof trades === "number" && trades < minTrades) reasons.push("insufficient_reported_trade_count");
  }
  return [...new Set(reasons)];
}
/** Every branch varies one reviewed dimension. Only the frozen order breaks ties. */
function measuredSelection(s: LoopState, parent: Entry) {
  if (!parent.result || parent.result.verdict === "INVALID_EXPERIMENT" || parent.result.actualPasses !== 1)
    return -1;
  const base = s.blueprint.proposals[parent.index]!.plan;
  const remaining = s.blueprint.proposals
    .map(({ plan }, index) => ({ plan, index }))
    .filter(
      ({ plan, index }) =>
        !s.entries.some((e) => e.index === index) &&
        plan.timeframe === base.timeframe &&
        plan.from === base.from &&
        plan.to === base.to &&
        plan.execution.capital === base.execution.capital,
    );
  if (parent.failureReasons.includes("insufficient_reported_trade_count")) {
    const transfer = remaining.find(
      ({ plan }) =>
        plan.ticker !== base.ticker &&
        plan.strategy === base.strategy &&
        plan.strategyVersion === base.strategyVersion &&
        arcFingerprint(plan.parameters) === arcFingerprint(base.parameters),
    );
    if (transfer) return transfer.index;
  }
  if (
    parent.failureReasons.some((r) =>
      ["non_positive_observed_net_profit", "excessive_observed_drawdown"].includes(r),
    )
  )
    return (
      remaining.find(({ plan }) => plan.ticker === base.ticker && plan.strategy !== base.strategy)?.index ??
      -1
    );
  return -1;
}
function nextHypothesis(p: Proposal, parent: Entry | null): ArcHypothesis {
  const strategy = z.enum(researchStrategies).parse(p.plan.strategy),
    m = metadata[strategy];
  return {
    title: `${m.family}: ${p.plan.ticker} ${p.plan.timeframe}`,
    family: m.family,
    mechanism: p.mechanism,
    features: [...m.features],
    entryRule: m.entry,
    exitRule: m.exit,
    falsification: p.falsification,
    requiredData: ["OHLCV", "lot_size", "execution_costs"],
    author: "ARC_REVIEWED_TEMPLATE_SELECTOR",
    modelVersion: null,
    promptVersion: "reviewed-native-pool-v1",
    sources: [...new Set([...p.evidenceIds, ...(parent?.result ? [parent.result.experimentId] : [])])],
    parentId: parent?.hypothesisId ?? null,
    evolutionReason: parent
      ? `Test reviewed transformation to address measured limitations ${parent.failureReasons.join(",")}; causal explanation remains unconfirmed`
      : null,
    evidence: "USER_HYPOTHESIS",
  };
}

/** One native job at a time; pausing at each settled boundary allows reasoned, bounded evolution. */
export async function runResearchLoop(
  runs: string,
  campaignId: string,
  input: unknown,
  execute: ArcExecutor,
) {
  let s = await prepareResearchLoop(runs, campaignId, input),
    c = await campaignStatus(runs, campaignId);
  if (["COMPLETED", "CANCELLED", "FAILED", "BUDGET_EXHAUSTED"].includes(c.state))
    return { campaign: c, loop: s };
  if (c.jobs.some((j) => j.state === "UNCERTAIN" || j.state === "RUNNING"))
    return { campaign: c, loop: { ...s, status: "RECONCILIATION_REQUIRED" } };
  // A crash after settlement may leave the durable pause transition unfinished.
  if (c.state === "PAUSING") c = await runCampaign(runs, campaignId, execute);
  for (;;) {
    c = await campaignStatus(runs, campaignId);
    if (["CANCELLED", "FAILED", "BUDGET_EXHAUSTED"].includes(c.state)) break;
    const active = s.entries.find((e) => !e.result);
    if (active && !active.result) {
      const row = c.jobs.find((j) => j.id === active.jobId);
      if (row?.state === "COMPLETED" && typeof row.result === "string") {
        active.result = JSON.parse(row.result) as ArcExecutionResult;
        active.failureReasons = measuredFailure(
          active.result,
          c.config.protocol.min_closed_trades,
          c.config.protocol.max_drawdown_percent,
        );
        s.cursor++;
        await save(runs, campaignId, s);
        continue;
      }
    }
    if (s.cursor >= s.blueprint.proposals.length) {
      s.status = "EXHAUSTED_REVIEWED_POOL";
      await save(runs, campaignId, s);
      break;
    }
    const previous = s.entries.at(-1) ?? null;
    const adaptive = s.blueprint.transform === "MEASURED_CONSTRAINT_V2";
    const index = active?.index ?? (adaptive && previous ? measuredSelection(s, previous) : s.cursor);
    const p = s.blueprint.proposals[index];
    if (!active && previous) {
      if (!previous.failureReasons.length) {
        s.status = "STOPPED_NO_MEASURED_FAILURE";
        await save(runs, campaignId, s);
        break;
      }
      const prevProposal = s.blueprint.proposals[previous.index]!;
      if (
        !p ||
        (!adaptive &&
          metadata[z.enum(researchStrategies).parse(prevProposal.plan.strategy)].family ===
            metadata[z.enum(researchStrategies).parse(p.plan.strategy)].family)
      ) {
        s.status = "STOPPED_NO_ALLOWLIST_TRANSFORM";
        await save(runs, campaignId, s);
        break;
      }
      if (s.cursor > c.config.budget.maxHypothesisDepth) {
        s.status = "HYPOTHESIS_DEPTH_EXHAUSTED";
        await save(runs, campaignId, s);
        break;
      }
    }
    if (!p) throw Error("Unregistered loop proposal");
    let entry = active;
    if (!entry) {
      // Recover a crash between the durable core plan and the loop cursor write.
      const orphan = await arcDb(runs, (db) =>
        db
          .prepare("SELECT id,hypothesis_id,body FROM arc_job WHERE campaign_id=? ORDER BY rowid")
          .all(campaignId)
          .find((row) => {
            const { hypothesisId: _hypothesis, ...candidate } = arcPlan.parse(JSON.parse(String(row.body)));
            return arcFingerprint(candidate) === arcFingerprint(p.plan);
          }),
      );
      if (orphan)
        entry = {
          index,
          hypothesisId: String(orphan.hypothesis_id),
          jobId: String(orphan.id),
          result: null,
          failureReasons: [],
        };
      else {
        const h = await addHypothesis(runs, campaignId, nextHypothesis(p, previous));
        const jobs = await planCampaign(runs, campaignId, [
          { ...p.plan, hypothesisId: h.id } satisfies ArcPlan,
        ]);
        entry = { index, hypothesisId: h.id, jobId: jobs[0]!.id, result: null, failureReasons: [] };
      }
      s.entries.push(entry);
      s.status = "RUNNING";
      await save(runs, campaignId, s);
    }
    c = await campaignStatus(runs, campaignId);
    if (c.state === "PAUSED") await transitionCampaign(runs, campaignId, "resume");
    let automaticPause = false;
    c = await runCampaign(runs, campaignId, async (job) => {
      const result = await execute(job);
      const observed = await campaignStatus(runs, campaignId);
      if (observed.state === "RUNNING") {
        await transitionCampaign(runs, campaignId, "pause");
        automaticPause = true;
      }
      return result;
    });
    if (c.state !== "PAUSED" || !automaticPause) {
      s.status = c.state === "PAUSED" ? "PAUSED" : "STOPPED";
      await save(runs, campaignId, s);
      return { campaign: c, loop: s };
    }
  }
  c = await campaignStatus(runs, campaignId);
  if (c.state === "PAUSED" && !c.jobs.some((j) => j.state !== "COMPLETED")) {
    await transitionCampaign(runs, campaignId, "resume");
    c = await runCampaign(runs, campaignId, execute);
  }
  return { campaign: c, loop: s };
}
