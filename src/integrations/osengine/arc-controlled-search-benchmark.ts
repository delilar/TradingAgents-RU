// SPDX-License-Identifier: Apache-2.0
/**
 * ADR-0016 E/F controlled fixture, never a native market backtest or real model comparison.
 * There is intentionally no configurable transport, data directory, market or production command.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { z } from "zod";
import { type ArcConfig, type ArcPlan, campaignStatus, createCampaign } from "./arc-core.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import { type researchLoopInput, runResearchLoop } from "./arc-loop.js";
import { listExperiments } from "./experiment-store.js";
import { runResearchRoleChatCompletion } from "./research-role-workflow.js";
import { researchStrategies } from "./research-strategies.js";
import { deflatedSharpe, probabilisticSharpe } from "./statistical-validation.js";

const seeds = [11, 29, 47] as const;
const regimes = ["NO_EDGE", "PERSISTENT_EDGE", "REVERSAL", "TRADE_SCARCITY"] as const;
const arms = ["GRID", "RANDOM", "ARC_DETERMINISTIC", "ARC_LLM_CONTROLLED"] as const;
const windows = {
  prior: { from: "2020-01-01", to: "2020-12-31" },
  discovery: { from: "2021-01-01", to: "2021-12-31" },
  development: { from: "2022-01-01", to: "2022-12-31" },
} as const;
const instrument = ["SYN1", "SYN2"] as const;
const fixtureIdentity = { provider: "openai", model: "gpt-fixture", modelVersion: "gpt-fixture-2026-01-01" };
const fixtureTariff = {
  ...fixtureIdentity,
  version: "TEST_ONLY_2026-12-09",
  currency: "USD" as const,
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 2_000_000,
  reasoningMicrosPerMillion: 3_000_000,
};
const cap = 8;
const criteria = { trades: 50, drawdown: 20, profitFactor: 1.2 };
const baseCost = 0.0005;
const stressCost = 0.0015;
const candidates = researchStrategies.flatMap((strategy, family) =>
  instrument.map((ticker, index) => ({
    index: family * instrument.length + index,
    evidenceId: `ta_${String(family * instrument.length + index + 1).padStart(32, "0")}`,
    strategy,
    ticker,
    fast: 10,
    slow: family === 1 || family === 2 ? 2 : 20,
  })),
);
type Candidate = (typeof candidates)[number];
type Regime = (typeof regimes)[number];
type Arm = (typeof arms)[number];
type Window = keyof typeof windows;
type Task = { seed: number; regime: Regime };
const tasks = seeds.flatMap((seed) => regimes.map((regime) => ({ seed, regime })));
const protocol = "TEST_ONLY_ARC_EF_V2";
const generator = {
  lcgMultiplier: 1664525,
  lcgIncrement: 1013904223,
  modulus: 2 ** 32,
  sharedSeedFactor: 1009,
  sharedWindowFactor: 104729,
  specificSeedFactor: 8191,
  specificWindowFactor: 131071,
  specificCandidateFactor: 65003,
  windows: ["prior", "discovery", "development"] as const,
  commonAndSpecificShockWidth: 0.02,
  normalPeriods: 128,
  scarcityDiscoveryPeriods: 32,
  edgeCandidate: 5,
  edgeMean: 0.004,
  randomOrderSeedOffset: 973921,
};
const specification = {
  protocol,
  seeds,
  regimes,
  arms,
  windows,
  generator,
  cap,
  criteria,
  baseCost,
  stressCost,
  equity: { initial: 1, reinvest: true },
  profitFactor: "SUM_POSITIVE_CASH_PNL_DIV_ABS_SUM_NEGATIVE_CASH_PNL",
  selection: "MAX_ELIGIBLE_COMPOUNDED_DISCOVERY_NET_TIES_LOWEST_CANDIDATE_INDEX",
  baselineStopping: "EXHAUSTIVE_UNIQUE_DISCOVERY_CAP",
  arcStopping: "MEASURED_CONSTRAINT_V2",
  deterministicAnchor: 0,
  controlledAnchor: "MAX_PRIOR_NET_PROFIT_TIES_LOWEST_EVIDENCE_ID",
  controlledBudget: {
    requests: 1,
    tokens: 16384,
    maxApiCost: 0.1,
    completionTokens: 512,
    tariff: fixtureTariff,
  },
};

function required<T>(value: T | null | undefined): T {
  if (value == null) throw Error("Missing frozen fixture value");
  return value;
}

function prng(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, generator.lcgMultiplier) + generator.lcgIncrement) >>> 0;
    return state / generator.modulus;
  };
}

function trace(task: Task, candidate: Candidate, window: Window) {
  const w = generator.windows.indexOf(window) + 1;
  const count =
    window === "discovery" && task.regime === "TRADE_SCARCITY"
      ? generator.scarcityDiscoveryPeriods
      : generator.normalPeriods;
  // Independent phase streams; the shared component deliberately correlates alternatives.
  const shared = prng(task.seed * generator.sharedSeedFactor + w * generator.sharedWindowFactor);
  const specific = prng(
    task.seed * generator.specificSeedFactor +
      w * generator.specificWindowFactor +
      (candidate.index + 1) * generator.specificCandidateFactor,
  );
  const mean =
    candidate.index !== generator.edgeCandidate ||
    (task.regime !== "PERSISTENT_EDGE" && task.regime !== "REVERSAL")
      ? 0
      : task.regime === "REVERSAL" && window === "development"
        ? -generator.edgeMean
        : generator.edgeMean;
  return Array.from(
    { length: count },
    () =>
      mean +
      (shared() - 0.5) * generator.commonAndSpecificShockWidth +
      (specific() - 0.5) * generator.commonAndSpecificShockWidth,
  );
}

function measure(task: Task, candidate: Candidate, window: Window, cost = baseCost) {
  const returns = trace(task, candidate, window).map((r) => r - cost);
  let equity = 1,
    peak = 1,
    drawdown = 0,
    profit = 0,
    loss = 0;
  for (const r of returns) {
    const cashPnl = equity * r;
    equity *= 1 + r;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, (1 - equity / peak) * 100);
    profit += Math.max(0, cashPnl);
    loss += Math.max(0, -cashPnl);
  }
  const metrics = {
    candidate: candidate.index,
    window,
    cost,
    closed_trades: returns.length,
    net_profit: equity - 1,
    max_drawdown_percent: drawdown,
    gross_positive_cash_pnl: profit,
    gross_negative_cash_pnl_absolute: loss,
    profit_factor: loss === 0 ? null : profit / loss,
  };
  const eligible =
    metrics.closed_trades >= criteria.trades &&
    metrics.net_profit > 0 &&
    metrics.profit_factor !== null &&
    metrics.profit_factor >= criteria.profitFactor &&
    drawdown <= criteria.drawdown;
  return {
    ...metrics,
    eligible,
    returns,
    psr: probabilisticSharpe(returns),
    dsr: deflatedSharpe(returns, 0, null),
  };
}
type Observation = ReturnType<typeof measure>;

function best(observations: readonly Observation[]) {
  return (
    observations
      .filter((o) => o.eligible)
      .sort((a, b) => b.net_profit - a.net_profit || a.candidate - b.candidate)[0] ?? null
  );
}

function shuffle(seed: number) {
  const rng = prng(seed + generator.randomOrderSeedOffset);
  const order = [...candidates];
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [order[i], order[j]] = [required(order[j]), required(order[i])];
  }
  return order;
}

function config(datasetFingerprint: string, controlled: boolean): ArcConfig {
  return {
    name: "TEST_ONLY controlled search benchmark",
    request: "Compare fixed synthetic strategy candidates in a reviewed pool",
    mode: "STRATEGY_DISCOVERY",
    market: "MOEX",
    instruments: [...instrument],
    timeframes: ["Day"],
    protocol: {
      id: protocol,
      version: 2,
      discovery: windows.discovery,
      development: windows.development,
      holdout: null,
      data_source: "TEST_ONLY_SYNTHETIC_RETURNS_NOT_MARKET",
      dataset_version: datasetFingerprint,
      engine_version: "TEST_ONLY_SYNTHETIC_V2",
      commission_percent: 0.05,
      slippage_steps: 0,
      benchmark: "cash",
      min_closed_trades: criteria.trades,
      max_drawdown_percent: criteria.drawdown,
      min_profit_factor: criteria.profitFactor,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: cap,
      maxExperimentRuns: cap,
      maxBacktestPasses: cap,
      maxIterations: cap,
      maxWallTimeHours: 1 / 60,
      maxHypothesisDepth: cap - 1,
      maxLlmRequests: controlled ? specification.controlledBudget.requests : 0,
      maxTokens: controlled ? specification.controlledBudget.tokens : 0,
      maxApiCost: controlled ? specification.controlledBudget.maxApiCost : 0,
      maxConcurrentAgents: 1,
      maxConcurrentLlmRequests: 1,
      llmTariffs: controlled ? [fixtureTariff] : [],
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  };
}

type Blueprint = z.infer<typeof researchLoopInput>;
function blueprint(c: ArcConfig, anchor: number): Blueprint {
  const order = [
    required(candidates[anchor]),
    ...candidates.filter((candidate) => candidate.index !== anchor),
  ];
  return {
    transform: "MEASURED_CONSTRAINT_V2",
    proposals: order.map((candidate) => {
      const plan: Omit<ArcPlan, "hypothesisId"> = {
        kind: "screening",
        strategy: candidate.strategy,
        strategyVersion: c.protocol.engine_version,
        ticker: candidate.ticker,
        timeframe: "Day",
        ...windows.discovery,
        datasetVersion: c.protocol.dataset_version,
        engineVersion: c.protocol.engine_version,
        parameters: { fast: candidate.fast, slow: candidate.slow },
        execution: { capital: 100000, long_only: true },
        commissionPercent: c.protocol.commission_percent,
        slippageSteps: c.protocol.slippage_steps,
        estimatedPasses: 1,
        payload: {
          ticker: candidate.ticker,
          strategy: candidate.strategy,
          ...windows.discovery,
          timeframe: "Day",
          fast: candidate.fast,
          slow: candidate.slow,
          capital: 100000,
          commission_percent: c.protocol.commission_percent,
          slippage_steps: c.protocol.slippage_steps,
          // Required by existing reviewed loop schema, but the fixture executor never opens OsData.
          source: "osdata",
        },
      };
      return {
        plan,
        mechanism: "This synthetic return-stream hypothesis could possess positive net returns",
        falsification: "Synthetic development results fail the unchanged trade and risk criteria",
        evidenceIds: [candidate.evidenceId],
      };
    }),
  };
}

async function seedPrior(runs: string, dbPath: string, prior: Observation[]) {
  await listExperiments(runs);
  const db = new DatabaseSync(dbPath);
  try {
    const strategyInsert = db.prepare("INSERT OR IGNORE INTO strategy VALUES(?)");
    const insert = db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const candidate of candidates) {
      strategyInsert.run(candidate.strategy);
      const o = required(prior[candidate.index]);
      const metrics = {
        net_profit: o.net_profit,
        max_drawdown_percent: o.max_drawdown_percent,
        closed_trades: o.closed_trades,
        profit_factor: o.profit_factor,
      };
      insert.run(
        candidate.evidenceId,
        "backtest",
        "completed",
        "2020-12-31T00:00:00Z",
        candidate.ticker,
        "MOEX",
        candidate.strategy,
        null,
        null,
        null,
        windows.prior.from,
        windows.prior.to,
        "Day",
        JSON.stringify({ fast: candidate.fast, slow: candidate.slow }),
        JSON.stringify(metrics),
        null,
        null,
      );
    }
  } finally {
    db.close();
  }
}

async function controlledAnchor(runs: string, campaign: string) {
  const report = await runResearchRoleChatCompletion(
    runs,
    campaign,
    {
      role: "generator",
      key: "fixture-anchor",
      ...fixtureIdentity,
      tariffVersion: fixtureTariff.version,
      evidenceIds: candidates.map((c) => c.evidenceId),
      framingTokens: 64,
      maxOutputTokens: specification.controlledBudget.completionTokens,
      maxReasoningTokens: specification.controlledBudget.completionTokens,
      maxCombinedCompletionTokens: specification.controlledBudget.completionTokens,
    },
    async (body, signal) => {
      if (signal.aborted || body.response_format?.json_schema.strict !== true)
        throw Error("Invalid TEST_ONLY transport request");
      // Only use the structured role's visible archive evidence. The transport has no task,
      // data generator, discovery or developer-result input.
      const input = JSON.parse(body.messages[0].content) as {
        observations: { id: string; net_profit: number | null; to: string }[];
      };
      if (
        input.observations.length !== candidates.length ||
        input.observations.some(
          (o) =>
            !candidates.some((c) => c.evidenceId === o.id) ||
            o.to !== windows.prior.to ||
            o.net_profit === null ||
            !Number.isFinite(o.net_profit),
        )
      )
        throw Error("Unexpected prior-only fixture exposure");
      const first = required(
        [...input.observations].sort(
          (a, b) => required(b.net_profit) - required(a.net_profit) || a.id.localeCompare(b.id),
        )[0],
      );
      return {
        object: "chat.completion",
        id: "TEST_ONLY_fixture_receipt",
        model: fixtureIdentity.modelVersion,
        service_tier: "default",
        choices: [
          {
            finish_reason: "stop",
            message: {
              role: "assistant",
              refusal: null,
              content: JSON.stringify({
                summary: "Controlled heuristic chooses the highest prior net profit observation",
                evidenceIds: [first.id],
                proposals: [
                  {
                    mechanism: "Synthetic prior performance could recur; this is an unconfirmed proposal",
                    refutation: "Discovery and development fail the unchanged criteria",
                    requiredData: ["OHLCV"],
                    evidenceIds: [first.id],
                  },
                ],
              }),
            },
          },
        ],
        usage: {
          prompt_tokens: 120,
          completion_tokens: 100,
          total_tokens: 220,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 20 },
        },
      };
    },
  );
  if (
    report.status !== "REVIEW_REQUIRED" ||
    !("content" in report) ||
    !report.content ||
    report.permits_execution ||
    report.permits_admission ||
    report.content.evidenceIds.length !== 1 ||
    report.content.proposals.length !== 1 ||
    report.content.proposals[0]?.evidenceIds.length !== 1 ||
    report.content.evidenceIds[0] !== report.content.proposals[0]?.evidenceIds[0]
  )
    throw Error("Invalid controlled planning proposal; no fallback");
  const candidate = candidates.find((c) => c.evidenceId === report.content?.evidenceIds[0]);
  if (!candidate) throw Error("Unknown controlled candidate; no execution");
  const state = await campaignStatus(runs, campaign);
  if (state.jobs.length || state.hypotheses.length) throw Error("LLM obtained execution authority");
  return {
    anchor: candidate.index,
    accounting: report.accounting,
    permits_execution: report.permits_execution,
    permits_admission: report.permits_admission,
    exposure: { window: "prior" as const, ids: candidates.map((c) => c.evidenceId) },
  };
}

async function runArc(task: Task, prior: Observation[], datasetFingerprint: string, controlled: boolean) {
  const dir = await mkdtemp(join(tmpdir(), "arc-ef-test-only-"));
  try {
    const runs = join(dir, "runs");
    await seedPrior(runs, join(dir, "experiments.sqlite"), prior);
    const cfg = config(datasetFingerprint, controlled);
    const c = await createCampaign(runs, cfg);
    const proposal = controlled ? await controlledAnchor(runs, c.id) : null;
    const observations: Observation[] = [];
    const result = await runResearchLoop(runs, c.id, blueprint(cfg, proposal?.anchor ?? 0), async (job) => {
      const candidate = candidates.find(
        (candidate) => candidate.strategy === job.plan.strategy && candidate.ticker === job.plan.ticker,
      );
      if (
        !candidate ||
        observations.length >= cap ||
        observations.some((o) => o.candidate === candidate.index)
      )
        throw Error("Synthetic search ceiling or universe violation");
      const observed = measure(task, candidate, "discovery");
      observations.push(observed);
      return {
        experimentId: `ta_${String(candidate.index + 100).padStart(32, "0")}`,
        actualPasses: 1,
        // The production ledger charges one invocation for a positive pass. Here it represents a fixture executor call, not a native invocation.
        actualInvocations: 1,
        verdict: observed.eligible ? "NEEDS_MORE_TESTING" : "REJECT",
        findings: [
          {
            metrics: {
              net_profit: observed.net_profit,
              closed_trades: observed.closed_trades,
              max_drawdown_percent: observed.max_drawdown_percent,
              profit_factor: observed.profit_factor,
            },
          },
        ],
      };
    });
    if (
      result.campaign.state !== "COMPLETED" ||
      result.campaign.budget.actualPasses !== observations.length ||
      result.loop.cursor !== observations.length
    )
      throw Error("Technical ARC failure: benchmark cannot report it as a research result");
    const llm = result.campaign.budget.llm;
    if (llm.actualRequests !== (controlled ? 1 : 0) || llm.uncertain || llm.reservedRequests)
      throw Error("Invalid controlled provider ledger");
    return {
      observations,
      stop: result.loop.status,
      loopHash: result.loop.hash,
      fixtureLedgerInvocations: result.campaign.budget.actualInvocations,
      proposal,
      llmUsage: llm.actualUsage,
      llmRequests: llm.actualRequests,
      simulatedCostMicros: llm.actualCostMicros,
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function runArm(task: Task, prior: Observation[], datasetFingerprint: string, arm: Arm) {
  const started = performance.now();
  const execution =
    arm === "ARC_DETERMINISTIC" || arm === "ARC_LLM_CONTROLLED"
      ? await runArc(task, prior, datasetFingerprint, arm === "ARC_LLM_CONTROLLED")
      : {
          observations: (arm === "GRID" ? [...candidates] : shuffle(task.seed)).map((candidate) =>
            measure(task, candidate, "discovery"),
          ),
          stop: "EXHAUSTED_REVIEWED_POOL",
          loopHash: null,
          fixtureLedgerInvocations: 0,
          proposal: null,
          llmUsage: { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
          llmRequests: 0,
          simulatedCostMicros: 0,
        };
  // Freeze a winner from the observed discovery set before reading any development return.
  const selected = best(execution.observations);
  const selectionFingerprint = `sha256:${arcFingerprint({
    candidate: selected?.candidate ?? null,
    observations: execution.observations,
  })}`;
  const development = selected
    ? measure(task, required(candidates[selected.candidate]), "development")
    : null;
  const stress = selected
    ? measure(task, required(candidates[selected.candidate]), "development", stressCost)
    : null;
  const { proposal, ...rest } = execution;
  return {
    arm,
    ...rest,
    proposal: proposal
      ? {
          anchor: proposal.anchor,
          exposure: proposal.exposure,
          permitsExecution: proposal.permits_execution,
          permitsAdmission: proposal.permits_admission,
          receipt: proposal.accounting.receipt,
          tariff: proposal.accounting.tariff,
        }
      : null,
    selection: selected?.candidate ?? null,
    selectionFingerprint,
    eligibleDiscovery: execution.observations.filter((o) => o.eligible).length,
    anytime: [1, 2, 4, 8].map((n) => ({
      consumed: n,
      bestEligibleNet:
        execution.observations.length < n
          ? null
          : (best(execution.observations.slice(0, n))?.net_profit ?? null),
    })),
    development,
    stress,
    eligibleDevelopmentAndStress: Boolean(development?.eligible && stress?.eligible),
    syntheticPasses: execution.observations.length + (selected ? 2 : 0),
    nativeInvocations: 0,
    paidProviderRequests: 0,
    paidProviderTokens: 0,
    paidProviderCostMicros: 0,
    elapsedMs: performance.now() - started,
  };
}

function taskCorpus(task: Task) {
  return candidates.map((candidate) => ({
    candidate: candidate.index,
    prior: trace(task, candidate, "prior"),
    discovery: trace(task, candidate, "discovery"),
    development: trace(task, candidate, "development"),
  }));
}

export async function runControlledSearchBenchmark() {
  const started = performance.now();
  const results: {
    task: Task;
    datasetFingerprint: string;
    corpus: ReturnType<typeof taskCorpus>;
    prior: Observation[];
    outcomes: Awaited<ReturnType<typeof runArm>>[];
  }[] = [];
  for (const task of tasks) {
    // Corpus includes exact raw traces of all windows/candidates. Only the host sees this
    // structure; the policy arms receive the opaque fingerprint and prior evidence.
    const corpus = taskCorpus(task);
    const datasetFingerprint = `sha256:${arcFingerprint({ specification, task, candidates, corpus })}`;
    const prior = candidates.map((candidate) => measure(task, candidate, "prior"));
    const outcomes: Awaited<ReturnType<typeof runArm>>[] = [];
    for (const arm of arms) outcomes.push(await runArm(task, prior, datasetFingerprint, arm));
    results.push({ task, datasetFingerprint, corpus, prior, outcomes });
  }
  const summary = arms.map((arm) => {
    const outcomes = results.flatMap((task) => task.outcomes.filter((outcome) => outcome.arm === arm));
    return {
      arm,
      tasks: outcomes.length,
      discoveryPasses: outcomes.reduce((n, o) => n + o.observations.length, 0),
      syntheticPasses: outcomes.reduce((n, o) => n + o.syntheticPasses, 0),
      selections: outcomes.filter((o) => o.selection !== null).length,
      eligibleDevelopment: outcomes.filter((o) => o.development?.eligible).length,
      eligibleDevelopmentAndStress: outcomes.filter((o) => o.eligibleDevelopmentAndStress).length,
      controlledRequests: outcomes.reduce((n, o) => n + o.llmRequests, 0),
      controlledTokens: outcomes.reduce(
        (n, o) => n + o.llmUsage.inputTokens + o.llmUsage.outputTokens + o.llmUsage.reasoningTokens,
        0,
      ),
      simulatedCostMicros: outcomes.reduce((n, o) => n + o.simulatedCostMicros, 0),
      paidCostMicros: 0,
      nativeInvocations: 0,
      elapsedMs: outcomes.reduce((n, o) => n + o.elapsedMs, 0),
    };
  });
  const deterministic = {
    protocol,
    classification: "TEST_ONLY_NOT_NATIVE_NOT_REAL_LLM",
    independentTrialCount: null,
    permitsAdmission: false,
    permitsLiveTrading: false,
    specification,
    candidates,
    results: results.map(({ outcomes, ...task }) => ({
      ...task,
      outcomes: outcomes.map(({ elapsedMs: _elapsedMs, ...outcome }) => outcome),
    })),
    summary: summary.map(({ elapsedMs: _elapsedMs, ...row }) => row),
  };
  return {
    ...deterministic,
    results,
    summary,
    resultHash: `sha256:${arcFingerprint(deterministic)}`,
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    elapsedMs: performance.now() - started,
  };
}
