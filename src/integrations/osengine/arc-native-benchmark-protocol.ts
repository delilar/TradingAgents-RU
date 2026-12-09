// SPDX-License-Identifier: Apache-2.0
/** ADR-0017 actual-native research protocol. This module consumes archived observations;
 * it never calls an engine/provider, opens Holdout, or grants execution/admission. */
import { arcFingerprint } from "./arc-fingerprint.js";
import type { ResearchStrategy } from "./research-strategies.js";

export const benchmarkArms = ["GRID", "RANDOM", "ARC_DETERMINISTIC", "ARC_LLM_CODEX"] as const;
Object.freeze(benchmarkArms);
export type BenchmarkArm = (typeof benchmarkArms)[number];
export type BenchmarkWindow = { from: string; to: string; datasetVersion: string };
export type BenchmarkTask = {
  id: string;
  ticker: "SBER" | "GAZP" | "LKOH";
  seed: number;
  discovery: BenchmarkWindow;
  development: BenchmarkWindow;
};
export type BenchmarkCandidate = {
  id: string;
  strategy: ResearchStrategy;
  ticker: BenchmarkTask["ticker"];
  timeframe: "Day";
  fast: number;
  slow: number;
};
export type BenchmarkPhase =
  | "DISCOVERY"
  | "DEVELOPMENT_BASE"
  | "DEVELOPMENT_COMMISSION"
  | "DEVELOPMENT_SLIPPAGE";
export type BenchmarkObservation = {
  candidateId: string;
  experimentId: string;
  phase: BenchmarkPhase;
  actualPasses: 1;
  comparable: boolean;
  evidenceHash: string;
  metrics: {
    net_profit: number | null;
    closed_trades: number | null;
    profit_factor: number | null;
    max_drawdown_percent: number | null;
  };
};

// Identical native bytes and settings previously exposed in ADR-0015. These are
// not sealed or newly acquired data. Use a fresh verified owned profile only.
const pins = {
  SBER: [
    "145ec6ea26d2015291d44e819a501463dfd2f42cfbd9f031f7ee7d1bbe1ca9ba",
    "5d2701d3eb1c7fc440ba05d8f2d78b70750d4baf2f6ab88b6317ceecd84fe433",
  ],
  GAZP: [
    "6c664e06e5eab12c872878da0df4ce732ef6b40f378cabf84d40da103fef65aa",
    "18531455a902315070a5bf9e4b027d29c279cf374f75209beb6d085651069dba",
  ],
  LKOH: [
    "8fd068fb246c900c26b038c02a26cab6cc5eb6052939da5b39bad5d560438b65",
    "03e07dc9a4782d2d4bb2d2a5abb2cb0e008b1103d833e9243bfd22c343a250b0",
  ],
} as const;
/** Exact Settings.txt byte hashes, paired with the six data-file hashes. */
export const benchmarkSettingsHashes = Object.freeze({
  SBER: Object.freeze({
    discovery: "388b763d0bf21f2f5df1344ecb89367854c9e7b52bb9f56b6aea7bd1ba5112d4",
    development: "1d8905e4146285f8a6e1e25a20af91e85ae751f94ba0beb61b7a8a6ffa1a1a36",
  }),
  GAZP: Object.freeze({
    discovery: "3eb2c621f88bda5d933cab3b5717497b04e20e5ea584bcd2c153ceacae7c7235",
    development: "7fb8c47c9f4f9b41e79f01ec31fe206acc4752ff2ecff33d8428fc1080be20fb",
  }),
  LKOH: Object.freeze({
    discovery: "e9ccd2cc94bc223c434061826933b8429464eb30419f9c42a131f55041fcedeb",
    development: "2d5c0294217513533a6171096270b5abf76558bdad91cc9d5b862a5f7c339f1f",
  }),
});
const tasks = [
  ["SBER", 11],
  ["GAZP", 11],
  ["LKOH", 11],
  ["SBER", 29],
  ["GAZP", 29],
  ["LKOH", 29],
  ["SBER", 47],
  ["GAZP", 47],
  ["LKOH", 47],
  ["SBER", 71],
] as const;
export const benchmarkTasks: readonly BenchmarkTask[] = tasks.map(([ticker, seed], index) =>
  Object.freeze({
    id: `task-${String(index + 1).padStart(2, "0")}-${ticker}-${seed}`,
    ticker,
    seed,
    discovery: Object.freeze({
      from: "2024-01-01",
      to: "2025-12-30",
      datasetVersion: `sha256:${pins[ticker][0]}`,
    }),
    development: Object.freeze({
      from: "2026-01-12",
      to: "2026-04-30",
      datasetVersion: `sha256:${pins[ticker][1]}`,
    }),
  }),
);
Object.freeze(benchmarkTasks);

const universe = [
  { strategy: "IntersectionOfTwoEma", fast: 5, slow: 15 },
  { strategy: "IntersectionOfTwoEma", fast: 10, slow: 30 },
  { strategy: "CountertrendBollinger", fast: 10, slow: 2 },
  { strategy: "CountertrendBollinger", fast: 21, slow: 2 },
  { strategy: "BreakMomentum", fast: 10, slow: 2 },
  { strategy: "BreakMomentum", fast: 20, slow: 2 },
  { strategy: "BreakPriceChannel", fast: 10, slow: 10 },
  { strategy: "BreakPriceChannel", fast: 21, slow: 21 },
] as const;

/** Freeze only completed scalar-parameter reviewed built-in prior backtests;
 * no optimizer performance, discovered-interval outcomes or generated robots.
 * These rows cover SBER and LKOH (Min30); GAZP has no own evidence. Repeated
 * runs/cost policies on the same intervals are not independent observations. */
export const benchmarkPriorEvidenceIds = Object.freeze([
  "ta_0d6b459be751497385d08ce1eb3a6aa8",
  "ta_106229457008498692607b2993c35679",
  "ta_1de88d9305fe460194d40431570f0865",
  "ta_31af7e65da8f41eea1667dbbf807ab13",
  "ta_4abef52a67d440b3a8ade5475a88ba5c",
  "ta_7f08b6743c104137aa610fc85b3e5e56",
  "ta_83bcdee68d0246e188e4900d756c876d",
  "ta_9bc3ea0887b34dd8aac7354945d90357",
  "ta_9db4f3c15f6b4d0a8bbf432ba7cc1395",
  "ta_c9a7483fcc8c40a4aef2c1366679dd7d",
  "ta_dc1126ac77c04daa9968b8ee5feca461",
  "ta_dcef106b6e3f4f7a961baecbba732f07",
  "ta_f0eab4facfa84cf5bf2adbd21faa41ef",
]);
export const benchmarkSpecification = Object.freeze({
  protocol: "ADR0017_NATIVE_PAIRED_BENCHMARK_V1",
  classification: "DEVELOPMENT_REPEATED_PAIRED_NATIVE_RESEARCH_ONLY",
  holdout: null,
  independentTrialCount: null,
  priorCutoffExclusive: "2024-01-01",
  model: "gpt-6.2-sol",
  modelVersion: "gpt-6.2-sol",
  provider: "codex",
  reasoningEffort: "low",
  tariffVersion: "CODEX_CHATGPT_SUBSCRIPTION_V1",
  maxLlmRequests: 170,
  maxPaidCostMicros: 0,
  maxSearchPassesPerArm: 8,
  maxValidationPassesPerArm: 3,
  maxComparisonPasses: 440,
  maxDiagnosticPasses: 40,
  maxPhysicalPasses: 480,
  capital: 100000,
  commissionPercent: 0.05,
  slippageSteps: 1,
  commissionStressMultiplier: 2,
  extraSlippageSteps: 3,
  criteria: Object.freeze({ minClosedTrades: 50, minProfitFactor: 1.2, maxDrawdownPercent: 10 }),
  selection: "MAX_COMPARABLE_DISCOVERY_NET_PROFIT_TIE_CANDIDATE_ID_REGARDLESS_OF_GATE_DIAGNOSTIC_ONLY",
  grid: "FIXED_UNIVERSE_ORDER_EXHAUSTIVE",
  random: "SHA256_SEED_DOMAIN_SORT_EXHAUSTIVE",
  deterministic:
    "EMA5_15_ANCHOR;STOP_IF_GATE_PASSES;LOW_TRADES_SMALLER_FAST_SAME_FAMILY;NONPOSITIVE_NET_OR_EXCESS_DRAWDOWN_DIFFERENT_FAMILY;OTHER_FAILURE_STOP",
  llm: "ACTUAL_SETTLED_REVIEWED_CODEX_PROPOSAL_AND_APPROVING_CRITIC_EVERY_STEP;NO_FALLBACK",
  armOrder: benchmarkArms,
  dispatchOrder: Object.freeze(["ARC_LLM_CODEX", "GRID", "RANDOM", "ARC_DETERMINISTIC"] as const),
  priorEvidenceIds: benchmarkPriorEvidenceIds,
  comparisonInterpretation:
    "LLM_PLUS_USE_OF_SAME_AVAILABLE_PRIOR_MEMORY_VS_FIXED_NON_LLM_POLICIES_NOT_ISOLATED_CAUSAL_LLM_EFFECT",
  tasks: benchmarkTasks,
  settingsHashes: benchmarkSettingsHashes,
  // Universe order matters for deterministic ties. Exact values frozen in source.
  candidates: Object.freeze(universe.map((c) => Object.freeze(c))),
  permitsAdmission: false,
  permitsLiveTrading: false,
});
export const benchmarkProtocolHash = `sha256:${arcFingerprint(benchmarkSpecification)}`;

function assertTask(task: BenchmarkTask) {
  const frozen = benchmarkTasks.find((t) => t.id === task.id);
  if (!frozen || arcFingerprint(frozen) !== arcFingerprint(task)) throw Error("Non-frozen benchmark task");
}
export function benchmarkCandidates(task: BenchmarkTask): BenchmarkCandidate[] {
  assertTask(task);
  return universe.map((c, index) => ({
    id: `c${String(index + 1).padStart(2, "0")}`,
    ticker: task.ticker,
    timeframe: "Day",
    ...c,
  }));
}
const hash = /^(?:sha256:)?[0-9a-f]{64}$/;
const experimentId = /^ta_[0-9a-f]{32}$/;
const validationPhases = ["DEVELOPMENT_BASE", "DEVELOPMENT_COMMISSION", "DEVELOPMENT_SLIPPAGE"] as const;
function finite(n: number | null): n is number {
  return typeof n === "number" && Number.isFinite(n);
}
function checkObservation(o: BenchmarkObservation) {
  if (
    !/^c0[1-8]$/.test(o.candidateId) ||
    !experimentId.test(o.experimentId) ||
    !hash.test(o.evidenceHash) ||
    o.actualPasses !== 1 ||
    typeof o.comparable !== "boolean" ||
    !["DISCOVERY", ...validationPhases].includes(o.phase)
  )
    throw Error("Invalid native benchmark observation identity");
  const { net_profit, closed_trades, profit_factor, max_drawdown_percent } = o.metrics;
  if (
    (net_profit !== null && !finite(net_profit)) ||
    (closed_trades !== null && (!Number.isSafeInteger(closed_trades) || closed_trades < 0)) ||
    (profit_factor !== null && (!finite(profit_factor) || profit_factor < 0)) ||
    (max_drawdown_percent !== null && (!finite(max_drawdown_percent) || max_drawdown_percent < 0))
  )
    throw Error("Invalid native benchmark numeric metric");
}
type ComparableObservation = BenchmarkObservation & {
  metrics: BenchmarkObservation["metrics"] & {
    net_profit: number;
    closed_trades: number;
    max_drawdown_percent: number;
  };
};
function comparable(o: BenchmarkObservation): o is ComparableObservation {
  checkObservation(o);
  return (
    o.comparable &&
    finite(o.metrics.net_profit) &&
    o.metrics.closed_trades !== null &&
    finite(o.metrics.max_drawdown_percent)
  );
}
export function benchmarkEligible(o: BenchmarkObservation): boolean {
  const { minClosedTrades, minProfitFactor, maxDrawdownPercent } = benchmarkSpecification.criteria;
  return (
    comparable(o) &&
    o.metrics.net_profit > 0 &&
    o.metrics.closed_trades >= minClosedTrades &&
    o.metrics.profit_factor !== null &&
    o.metrics.profit_factor >= minProfitFactor &&
    o.metrics.max_drawdown_percent <= maxDrawdownPercent
  );
}
function checkDiscovery(observations: readonly BenchmarkObservation[]) {
  if (observations.length > benchmarkSpecification.maxSearchPassesPerArm)
    throw Error("Benchmark search ceiling exceeded");
  const candidates = new Set<string>(),
    experiments = new Set<string>();
  for (const o of observations) {
    checkObservation(o);
    if (o.phase !== "DISCOVERY" || candidates.has(o.candidateId) || experiments.has(o.experimentId))
      throw Error("Duplicate or non-discovery observation");
    candidates.add(o.candidateId);
    experiments.add(o.experimentId);
  }
}
export function selectBenchmarkWinner(
  observations: readonly BenchmarkObservation[],
): BenchmarkObservation | null {
  checkDiscovery(observations);
  return (
    observations
      .filter(comparable)
      .sort(
        (a, b) => b.metrics.net_profit - a.metrics.net_profit || a.candidateId.localeCompare(b.candidateId),
      )[0] ?? null
  );
}

export type BenchmarkRoleReceipt = {
  role: "generator" | "failure" | "critic";
  status: "REVIEW_REQUIRED";
  model: string;
  paidCostMicros: number;
  reportHash: string;
  receiptHash: string;
  requestKey: string;
};
/** Host extracts the receipt envelope from actual settled and persisted role
 * reports, after verifying the budget ledger. It is not a model tool or trust root. */
export type BenchmarkRoleDecision = {
  candidateId: string | null;
  proposer: BenchmarkRoleReceipt;
  critic: (BenchmarkRoleReceipt & { candidateId: string | null; approved: boolean }) | null;
};
function checkRole(r: BenchmarkRoleReceipt, role: BenchmarkRoleReceipt["role"]) {
  if (
    r.role !== role ||
    r.status !== "REVIEW_REQUIRED" ||
    r.model !== benchmarkSpecification.model ||
    r.paidCostMicros !== 0 ||
    !hash.test(r.reportHash) ||
    !hash.test(r.receiptHash) ||
    !r.requestKey.startsWith(`role:${role}:`)
  )
    throw Error("Invalid actual Codex benchmark role receipt; no fallback");
}
function randomOrder(task: BenchmarkTask, pool: BenchmarkCandidate[]) {
  const key = (c: BenchmarkCandidate) =>
    arcFingerprint({ domain: "ADR0017_RANDOM_V1", task: task.id, seed: task.seed, candidate: c.id });
  return pool.sort((a, b) => key(a).localeCompare(key(b)) || a.id.localeCompare(b.id));
}
export function chooseNextBenchmarkCandidate(
  task: BenchmarkTask,
  arm: BenchmarkArm,
  observations: readonly BenchmarkObservation[],
  decision?: BenchmarkRoleDecision,
): BenchmarkCandidate | null {
  assertTask(task);
  checkDiscovery(observations);
  const candidates = benchmarkCandidates(task),
    remaining = candidates.filter((c) => !observations.some((o) => o.candidateId === c.id));
  if (!remaining.length) return null;
  if (arm === "GRID" || arm === "RANDOM") {
    if (decision) throw Error("Unexpected model decision in baseline arm");
    return (arm === "GRID" ? remaining : randomOrder(task, remaining))[0] ?? null;
  }
  if (arm === "ARC_LLM_CODEX") {
    if (!decision) return null;
    checkRole(decision.proposer, observations.length ? "failure" : "generator");
    if (decision.candidateId === null) return null;
    if (!decision.critic) throw Error("Actual Codex proposal has no critic; no fallback");
    checkRole(decision.critic, "critic");
    if (
      decision.critic.requestKey === decision.proposer.requestKey ||
      decision.critic.receiptHash === decision.proposer.receiptHash ||
      decision.critic.candidateId !== decision.candidateId
    )
      throw Error("Codex role decision linkage mismatch");
    if (!decision.critic.approved) return null;
    const c = remaining.find((c) => c.id === decision.candidateId);
    if (!c) throw Error("Codex chose unknown or already evaluated candidate; no fallback");
    return c;
  }
  if (arm !== "ARC_DETERMINISTIC" || decision) throw Error("Invalid benchmark arm decision");
  const last = observations.at(-1);
  if (!last) return remaining[0] ?? null;
  if (!comparable(last) || benchmarkEligible(last)) return null;
  const previous = candidates.find((c) => c.id === last.candidateId);
  if (!previous) throw Error("Observed candidate absent from frozen universe");
  if (last.metrics.closed_trades < benchmarkSpecification.criteria.minClosedTrades) {
    const faster = remaining.find((c) => c.strategy === previous.strategy && c.fast < previous.fast);
    if (faster) return faster;
  }
  if (
    last.metrics.net_profit <= 0 ||
    last.metrics.max_drawdown_percent > benchmarkSpecification.criteria.maxDrawdownPercent
  )
    return remaining.find((c) => c.strategy !== previous.strategy) ?? null;
  return null;
}

export type BenchmarkOutcome = {
  taskId: string;
  arm: BenchmarkArm;
  status: "COMPLETE" | "ABSTAINED" | "REJECTED" | "PAUSED" | "TECHNICAL_FAILURE";
  observations: readonly BenchmarkObservation[];
  validation: readonly BenchmarkObservation[];
  elapsedMs: number;
  llmRequests: number;
  llmTokens: number;
  paidCostMicros: 0;
};
function outcomeSummary(outcome: BenchmarkOutcome) {
  const task = benchmarkTasks.find((t) => t.id === outcome.taskId);
  if (
    !task ||
    !benchmarkArms.includes(outcome.arm) ||
    !["COMPLETE", "ABSTAINED", "REJECTED", "PAUSED", "TECHNICAL_FAILURE"].includes(outcome.status) ||
    !Number.isFinite(outcome.elapsedMs) ||
    outcome.elapsedMs < 0 ||
    outcome.paidCostMicros !== 0 ||
    !Number.isSafeInteger(outcome.llmRequests) ||
    outcome.llmRequests < 0 ||
    !Number.isSafeInteger(outcome.llmTokens) ||
    outcome.llmTokens < 0 ||
    (outcome.arm !== "ARC_LLM_CODEX" && (outcome.llmRequests !== 0 || outcome.llmTokens !== 0)) ||
    outcome.llmRequests > 17 ||
    (outcome.arm === "ARC_LLM_CODEX" && outcome.llmRequests < outcome.observations.length * 2)
  )
    throw Error("Invalid benchmark outcome");
  if (outcome.arm !== "ARC_LLM_CODEX") {
    for (const [index, observation] of outcome.observations.entries()) {
      const expected = chooseNextBenchmarkCandidate(task, outcome.arm, outcome.observations.slice(0, index));
      if (expected?.id !== observation.candidateId)
        throw Error("Observation order differs from frozen benchmark policy");
    }
    if (
      outcome.status === "COMPLETE" &&
      chooseNextBenchmarkCandidate(task, outcome.arm, outcome.observations) !== null
    )
      throw Error("Completed arm stopped before frozen policy allowed stopping");
  }
  const winner = selectBenchmarkWinner(outcome.observations);
  const seen = new Set(outcome.observations.map((o) => o.experimentId));
  for (const [index, validated] of outcome.validation.entries()) {
    checkObservation(validated);
    if (
      !winner ||
      validated.candidateId !== winner.candidateId ||
      validationPhases[index] !== validated.phase ||
      seen.has(validated.experimentId)
    )
      throw Error("Validation must use frozen discovery winner and three ordered distinct passes");
    seen.add(validated.experimentId);
  }
  if (
    outcome.status === "COMPLETE" &&
    (outcome.arm === "GRID" || outcome.arm === "RANDOM") &&
    outcome.observations.length !== 8
  )
    throw Error("Incomplete exhaustive arm");
  if (outcome.status === "COMPLETE" && winner && outcome.validation.length !== validationPhases.length)
    throw Error("Completed selected arm missing stress passes");
  const dev = outcome.validation[0],
    completedValidation = outcome.validation.length === 3 && outcome.validation.every(comparable);
  return {
    taskId: task.id,
    ticker: task.ticker,
    seed: task.seed,
    arm: outcome.arm,
    status: outcome.status,
    priorEvidenceIds: benchmarkPriorEvidenceIds,
    priorMemoryDesignedInput: outcome.arm === "ARC_LLM_CODEX",
    selection: winner?.candidateId ?? null,
    selectionFingerprint: `sha256:${arcFingerprint({ winner: winner?.candidateId ?? null, observations: outcome.observations })}`,
    selectedDiscoveryNet: winner?.metrics.net_profit ?? null,
    discoveryEligible: winner ? benchmarkEligible(winner) : false,
    developmentNet: dev && comparable(dev) ? dev.metrics.net_profit : null,
    eligibleDevelopmentAndStress: completedValidation && outcome.validation.every(benchmarkEligible),
    allValidationComparable: completedValidation,
    anytime: [1, 2, 4, 8].map((n) => ({
      passes: n,
      bestComparableNet:
        outcome.observations.length < n
          ? null
          : (selectBenchmarkWinner(outcome.observations.slice(0, n))?.metrics.net_profit ?? null),
    })),
    discoveryPasses: outcome.observations.length,
    validationPasses: outcome.validation.length,
    physicalPasses: outcome.observations.length + outcome.validation.length,
    elapsedMs: outcome.elapsedMs,
    llmRequests: outcome.llmRequests,
    llmTokens: outcome.llmTokens,
    paidCostMicros: outcome.paidCostMicros,
  };
}
/** Paired descriptive comparisons only; missing/aborted cells are null, not zero.
 * Report each instrument separately, never infer n=10 independent market samples. */
export function summarizeNativeBenchmark(outcomes: readonly BenchmarkOutcome[], diagnosticPasses = 0) {
  if (
    !Number.isSafeInteger(diagnosticPasses) ||
    diagnosticPasses < 0 ||
    diagnosticPasses > benchmarkSpecification.maxDiagnosticPasses
  )
    throw Error("Diagnostic pass ceiling exceeded");
  const seen = new Set<string>(),
    experiments = new Set<string>();
  for (const o of outcomes) {
    const key = `${o.taskId}/${o.arm}`;
    if (seen.has(key)) throw Error("Duplicate paired task/arm");
    seen.add(key);
    for (const obs of [...o.observations, ...o.validation]) {
      if (experiments.has(obs.experimentId)) throw Error("Native experiment reused across paired outcomes");
      experiments.add(obs.experimentId);
    }
  }
  const cells = outcomes.map(outcomeSummary);
  const physicalPasses = cells.reduce((n, c) => n + c.physicalPasses, 0);
  const llmRequests = cells.reduce((n, c) => n + c.llmRequests, 0);
  if (
    physicalPasses > 440 ||
    physicalPasses + diagnosticPasses > 480 ||
    llmRequests > benchmarkSpecification.maxLlmRequests
  )
    throw Error("Shared benchmark envelope exceeded");
  const paired = benchmarkTasks.map((task) => {
    const rows = benchmarkArms.map((arm) => cells.find((c) => c.taskId === task.id && c.arm === arm) ?? null);
    const grid = rows[0];
    return {
      taskId: task.id,
      ticker: task.ticker,
      seed: task.seed,
      rows,
      developmentDeltaVsGrid: benchmarkArms.slice(1).map((arm, index) => {
        const row = rows[index + 1];
        return {
          arm,
          delta:
            row?.developmentNet != null && grid?.developmentNet != null
              ? row.developmentNet - grid.developmentNet
              : null,
        };
      }),
    };
  });
  return {
    protocol: benchmarkSpecification.protocol,
    protocolHash: benchmarkProtocolHash,
    classification: benchmarkSpecification.classification,
    independentTrialCount: null,
    permitsAdmission: false,
    permitsLiveTrading: false,
    requiredCells: 40,
    observedCells: cells.length,
    allCellsTerminal:
      cells.length === 40 && cells.every((c) => ["COMPLETE", "ABSTAINED", "REJECTED"].includes(c.status)),
    fullyCompared: cells.length === 40 && cells.every((c) => c.status === "COMPLETE"),
    physicalPasses,
    diagnosticPasses,
    totalPhysicalPasses: physicalPasses + diagnosticPasses,
    llmRequests,
    cells,
    paired,
    byArm: benchmarkArms.map((arm) => {
      const rows = cells.filter((c) => c.arm === arm);
      return {
        arm,
        tasks: rows.length,
        selections: rows.filter((c) => c.selection !== null).length,
        eligibleDiscovery: rows.filter((c) => c.discoveryEligible).length,
        eligibleDevelopmentAndStress: rows.filter((c) => c.eligibleDevelopmentAndStress).length,
        comparableDevelopment: rows.filter((c) => c.developmentNet !== null).length,
        physicalPasses: rows.reduce((n, c) => n + c.physicalPasses, 0),
        llmRequests: rows.reduce((n, c) => n + c.llmRequests, 0),
        llmTokens: rows.reduce((n, c) => n + c.llmTokens, 0),
        elapsedMs: rows.reduce((n, c) => n + c.elapsedMs, 0),
        paidCostMicros: 0,
      };
    }),
  };
}
