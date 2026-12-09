// SPDX-License-Identifier: Apache-2.0
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  type ArcConfig,
  type ArcExecutionResult,
  type ArcPlan,
  addHypothesis,
  arcConfig,
  arcFingerprint,
  campaignStatus,
  createLinkedCampaign,
  planCampaign,
  runCampaign,
  sharedBudgetStatus,
} from "./arc-core.js";
import { executeArcJob } from "./arc-execution.js";
import {
  type BenchmarkArm,
  type BenchmarkCandidate,
  type BenchmarkObservation,
  type BenchmarkTask,
  benchmarkCandidates,
  benchmarkSpecification,
  benchmarkTasks,
  selectBenchmarkWinner,
} from "./arc-native-benchmark-protocol.js";
import { bindOwnedNativeGuard } from "./arc-owned-guard.js";
import {
  type OwnedOsEngineSession,
  type OwnedOsEngineSpec,
  withOwnedOsEngine,
} from "./arc-owned-osengine.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { developmentDataAllowed } from "./data-exposure.js";
import {
  CONDITIONAL_TRACE_ENGINE_SHA256,
  NATIVE_MARKET_STRESS_MODEL,
  VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES,
} from "./execution-model.js";
import { getExperiment, getExperimentArtifact } from "./experiment-store.js";
import { financialMetrics } from "./quant-foundation.js";
import { testerInput, verifySingleRobotReport } from "./tester.js";
import { realizedEquity } from "./validation.js";

export interface NativeBenchmarkEvaluatorSpec {
  runs: string;
  groupId: string;
  owned: OwnedOsEngineSpec;
  strategySourceDir: string;
  limits: { machineCpuPercent: number; committedMemoryBytes: number };
  deadline: number;
  signal?: AbortSignal;
}
export interface NativeBenchmarkPassInput {
  task: BenchmarkTask;
  arm: BenchmarkArm;
  candidate: BenchmarkCandidate;
  config: ArcConfig;
  strategyVersion: string;
  discoveryDatasetPath: string;
  developmentDatasetPath: string;
  capital: number;
  phase: BenchmarkObservation["phase"];
  commissionStressMultiplier: number;
  extraSlippageSteps: number;
  llmHypothesis?: NativeBenchmarkLlmHypothesis;
}
export type NativeBenchmarkEvaluator = (input: NativeBenchmarkPassInput) => Promise<BenchmarkObservation>;
export interface NativeBenchmarkLlmHypothesis {
  mechanism: string;
  refutation: string;
  requiredData: string[];
  evidenceIds: string[];
  modelVersion: string;
  promptVersion: string;
  proposalReportHash: string;
  criticReportHash: string;
  roleCampaignId: string;
  proposalKey: string;
  criticKey: string;
}

const phases = ["DISCOVERY", "DEVELOPMENT_BASE", "DEVELOPMENT_COMMISSION", "DEVELOPMENT_SLIPPAGE"] as const;
const arms = ["GRID", "RANDOM", "ARC_DETERMINISTIC", "ARC_LLM_CODEX"] as const;
const fingerprint = z.string().regex(/^sha256:[a-f0-9]{64}$/);
const runId = z.string().regex(/^ta_[a-f0-9]{32}$/);
const compare = (actual: unknown, expected: unknown, label: string) => {
  if (
    actual === undefined ||
    expected === undefined ||
    arcFingerprint(JSON.parse(JSON.stringify(actual))) !==
      arcFingerprint(JSON.parse(JSON.stringify(expected)))
  )
    throw Error("Native benchmark mismatch: " + label);
};

const schema = `
CREATE TABLE IF NOT EXISTS arc_native_benchmark_pass(
  group_id TEXT NOT NULL REFERENCES arc_budget_group(id), task_id TEXT NOT NULL, arm TEXT NOT NULL,
  candidate_id TEXT NOT NULL, phase TEXT NOT NULL, campaign_id TEXT NOT NULL UNIQUE REFERENCES arc_campaign(id),
  plan_hash TEXT NOT NULL, comparison_id TEXT NOT NULL UNIQUE, settings_hash TEXT NOT NULL,
  strategy TEXT NOT NULL, strategy_version TEXT NOT NULL,
  observation TEXT, UNIQUE(group_id,task_id,arm,candidate_id,phase)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS arc_native_benchmark_one_stress
ON arc_native_benchmark_pass(group_id,task_id,arm,phase) WHERE phase!='DISCOVERY';`;

/**
 * One physical pass per exact spec. Paired repeated identities have distinct comparison IDs
 * and never imply independence. All native starts still go through the shared ARC ledger.
 */
export function buildNativeBenchmarkPassPlan(input: NativeBenchmarkPassInput, groupId: string) {
  const { task, arm, candidate, phase } = input;
  z.enum(phases).parse(phase);
  z.enum(arms).parse(arm);
  const frozen = benchmarkTasks.find((entry) => entry.id === task.id);
  if (!frozen) throw Error("Unknown benchmark task");
  compare(task, frozen, "frozen task");
  compare(
    candidate,
    benchmarkCandidates(task).find((entry) => entry.id === candidate.id),
    "reviewed candidate",
  );
  const config = arcConfig.parse(input.config),
    p = config.protocol;
  const frozenSettings = benchmarkSpecification;
  if (
    p.holdout ||
    p.require_sealed_holdout ||
    p.conditional_execution_model ||
    p.data_source !== "Pinned local OsData TQBR" ||
    config.budget.maxApiCost !== 0 ||
    config.budget.localWorkerLimits ||
    config.execution.liveTradingEnabled ||
    p.min_closed_trades !== frozenSettings.criteria.minClosedTrades ||
    p.min_profit_factor !== frozenSettings.criteria.minProfitFactor ||
    p.max_drawdown_percent !== frozenSettings.criteria.maxDrawdownPercent ||
    p.commission_percent !== frozenSettings.commissionPercent ||
    p.slippage_steps !== frozenSettings.slippageSteps ||
    input.capital !== frozenSettings.capital ||
    input.commissionStressMultiplier !== frozenSettings.commissionStressMultiplier ||
    input.extraSlippageSteps !== frozenSettings.extraSlippageSteps
  )
    throw Error("Expected frozen development-only native benchmark protocol");
  compare(p.discovery, { from: task.discovery.from, to: task.discovery.to }, "discovery window");
  compare(p.development, { from: task.development.from, to: task.development.to }, "development window");
  const discovery = phase === "DISCOVERY",
    window = discovery ? task.discovery : task.development;
  if (
    !(p.dataset_pins ?? []).some(
      (pin) =>
        pin.ticker === task.ticker &&
        pin.timeframe === "Day" &&
        pin.from === window.from &&
        pin.to === window.to &&
        pin.dataset_version === window.datasetVersion,
    )
  )
    throw Error("Missing frozen dataset pin for benchmark pass");
  const commission =
    p.commission_percent *
    (phase === "DEVELOPMENT_COMMISSION"
      ? z.number().gt(1).max(5).parse(input.commissionStressMultiplier)
      : 1);
  const slippage =
    p.slippage_steps +
    (phase === "DEVELOPMENT_SLIPPAGE" ? z.number().int().min(1).max(30).parse(input.extraSlippageSteps) : 0);
  const dataset = discovery ? input.discoveryDatasetPath : input.developmentDatasetPath;
  if (!isAbsolute(dataset)) throw Error("Absolute private pinned dataset path required");
  const comparisonId = arcFingerprint({
    protocol: "NATIVE_PAIRED_BENCHMARK_V1",
    groupId,
    taskId: task.id,
    arm,
    candidateId: candidate.id,
    phase,
  });
  const engineHash = p.engine_version.split("+sha256:").at(-1);
  const useStressPolicy =
    engineHash === CONDITIONAL_TRACE_ENGINE_SHA256 ||
    VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES.includes(engineHash ?? "");
  const payload = testerInput.parse({
    ticker: task.ticker,
    timeframe: "Day",
    ...{ from: window.from, to: window.to },
    strategy: candidate.strategy,
    fast: candidate.fast,
    slow: candidate.slow,
    capital: input.capital,
    commission_percent: commission,
    slippage_steps: slippage,
    source: "osdata",
    ...(useStressPolicy ? { native_slippage_policy: NATIVE_MARKET_STRESS_MODEL } : {}),
  });
  const plan: Omit<ArcPlan, "hypothesisId"> = {
    kind: discovery ? "screening" : "development_backtest",
    strategy: candidate.strategy,
    strategyVersion: fingerprint.parse(input.strategyVersion),
    ticker: task.ticker,
    timeframe: "Day",
    from: window.from,
    to: window.to,
    datasetVersion: fingerprint.parse(window.datasetVersion),
    engineVersion: p.engine_version,
    parameters: { fast: candidate.fast, slow: candidate.slow },
    execution: {
      capital: payload.capital,
      source: "osdata",
      dataset_path: dataset,
      long_only: true,
      comparison_id: comparisonId,
    },
    commissionPercent: commission,
    slippageSteps: slippage,
    estimatedPasses: 1,
    payload,
  };
  const child = arcConfig.parse({
    ...config,
    name: "Native benchmark / " + task.id + " / " + arm + " / " + phase + " / " + candidate.id,
    protocol: { ...p, commission_percent: commission, slippage_steps: slippage },
    budget: {
      ...config.budget,
      maxHypotheses: 1,
      maxExperimentRuns: 1,
      maxBacktestPasses: 1,
      maxIterations: 1,
      maxLlmRequests: 0,
      maxTokens: 0,
      llmTariffs: [],
      stagePassLimits: undefined,
      independentReserve: undefined,
    },
  });
  const settingsHash = arcFingerprint({
    config: JSON.parse(JSON.stringify(config)),
    task,
    capital: input.capital,
    discoveryDatasetPath: input.discoveryDatasetPath,
    developmentDatasetPath: input.developmentDatasetPath,
    commissionStressMultiplier: input.commissionStressMultiplier,
    extraSlippageSteps: input.extraSlippageSteps,
  });
  return { plan, child, comparisonId, settingsHash };
}

/** Public pure archive decoder for deterministic regression fixtures; never starts an engine. */
export function reconcileNativeBenchmarkObservation(
  input: Pick<NativeBenchmarkPassInput, "candidate" | "phase">,
  plan: ArcPlan,
  id: string,
  evidence: { summary: unknown; request: unknown; report: unknown; journal: unknown; equity: unknown },
): BenchmarkObservation {
  runId.parse(id);
  const summary = z
    .object({
      status: z.literal("completed"),
      run: z.literal(id),
      strategy: z.literal(plan.strategy),
      tester: z.object({ regime: z.literal("Pause"), progress_percent: z.literal(100) }),
      metrics: z
        .object({
          net_profit: z.number().finite(),
          trades: z.number().int().nonnegative(),
          commission: z.number().finite(),
          profit_factor: z.number().finite().nullable().optional(),
        })
        .passthrough(),
      independent_equity: z.unknown(),
    })
    .parse(evidence.summary);
  const request = z
    .object({ spec: testerInput, strategy: z.literal(plan.strategy), data: z.object({ name: z.string() }) })
    .parse(evidence.request);
  compare(request.spec, plan.payload, "archived request");
  compare(summary.independent_equity, evidence.equity, "archived independent equity");
  const object = z.record(z.string(), z.unknown());
  const verified = verifySingleRobotReport(
    object.parse(evidence.report),
    object.parse(evidence.journal),
    id,
    {
      capital: request.spec.capital,
      commission: request.spec.commission_percent,
      slippage: request.spec.slippage_steps,
      security: request.data.name,
      timeframe: request.spec.timeframe ?? "Day",
    },
  );
  compare(summary.metrics, verified, "archived summary and native journal");
  const closed = realizedEquity(evidence.report, request.spec.capital, summary.metrics.net_profit);
  const pnl = z
    .object({ positions: z.array(z.object({ state: z.string(), profit_abs: z.number().finite() })) })
    .parse(evidence.report)
    .positions.filter((position) => position.state === "Done")
    .map((position) => position.profit_abs);
  const realizedMetrics = financialMetrics(
    [request.spec.capital, request.spec.capital + summary.metrics.net_profit],
    252,
    pnl,
  );
  const factor = realizedMetrics.status === "COMPUTED" ? realizedMetrics.profit_factor : null;
  // Development comparator uses the existing closed-position reconciliation (not final metrics).
  // Unknown fields stay null, not fabricated zeroes. Ineligible trades still count as physical passes.
  const comparable =
    closed.reconciled && closed.drawdown_percent !== null && closed.closed_trades === summary.metrics.trades;
  return {
    candidateId: input.candidate.id,
    experimentId: id,
    phase: input.phase,
    actualPasses: 1,
    comparable,
    evidenceHash: "sha256:" + arcFingerprint(evidence),
    metrics: {
      net_profit: comparable ? summary.metrics.net_profit : null,
      closed_trades: comparable ? closed.closed_trades : null,
      profit_factor: comparable ? factor : null,
      max_drawdown_percent: comparable ? closed.drawdown_percent : null,
    },
  };
}

async function reconcileArchive(
  runs: string,
  input: NativeBenchmarkPassInput,
  plan: ArcPlan,
  result: ArcExecutionResult,
) {
  if (result.actualPasses !== 1 || result.actualInvocations !== 1 || result.verdict !== "NEEDS_MORE_TESTING")
    throw Error("Expected one completed native historical tester pass");
  const id = runId.parse(result.experimentId);
  const meta = await getExperiment(runs, id);
  compare(
    [
      meta.kind,
      meta.status,
      meta.instrument,
      meta.timeframe,
      meta.from_date,
      meta.to_date,
      meta.strategy_id,
      meta.strategy_version,
      meta.engine_version,
      meta.mcp_api_version,
    ],
    [
      "backtest",
      "completed",
      plan.ticker,
      plan.timeframe,
      plan.from,
      plan.to,
      plan.strategy,
      plan.strategyVersion,
      plan.engineVersion,
      "V2",
    ],
    "archive metadata",
  );
  if (!meta.datasets.some((dataset) => dataset.id === plan.datasetVersion))
    throw Error("Benchmark archive is missing the frozen data identity");
  const artifact = (name: string) => getExperimentArtifact(runs, id, name);
  const [summary, request, report, journal, equity] = await Promise.all(
    [
      "summary.json",
      "request.json",
      "ostester-report.json",
      "robot-journal.json",
      "independent-equity.json",
    ].map(artifact),
  );
  const observation = reconcileNativeBenchmarkObservation(input, plan, id, {
    summary,
    request,
    report,
    journal,
    equity,
  });
  const finding = z.object({ metrics: z.unknown() }).parse(result.findings?.[0]);
  compare(
    finding.metrics,
    z.object({ metrics: z.unknown() }).parse(summary).metrics,
    "executor result versus archive",
  );
  return observation;
}

export async function nativeBenchmarkEvidenceCampaigns(
  runs: string,
  groupId: string,
  taskId: string,
  arm: BenchmarkArm,
) {
  return arcDb(runs, (db) => {
    db.exec(schema);
    return db
      .prepare(`SELECT p.campaign_id,p.observation FROM arc_native_benchmark_pass p
      JOIN arc_job j ON j.campaign_id=p.campaign_id
      JOIN arc_ledger l ON l.job_id=j.id
      WHERE p.group_id=? AND p.task_id=? AND p.arm=? AND p.observation IS NOT NULL
      AND j.state='COMPLETED' AND j.actual_passes=1 AND l.actual_passes=1
      AND j.experiment_id=json_extract(p.observation,'$.experimentId') ORDER BY p.rowid`)
      .all(groupId, taskId, arm)
      .map((row) => ({
        campaignId: String(row.campaign_id),
        observation: JSON.parse(String(row.observation)) as BenchmarkObservation,
      }));
  });
}

async function verifiedLlmHypothesis(runs: string, groupId: string, input: NativeBenchmarkPassInput) {
  const h = input.llmHypothesis;
  if (input.arm !== "ARC_LLM_CODEX" || input.phase !== "DISCOVERY") {
    if (h) throw Error("LLM hypothesis proposal allowed only on its own discovery arm");
    return null;
  }
  if (!h) throw Error("Actual settled Codex proposal and approving critic required before a native pass");
  const c = await campaignStatus(runs, h.roleCampaignId);
  if (
    c.sharedBudget?.groupId !== groupId ||
    c.sharedBudget.role !== "research" ||
    c.sharedBudget.logicalKey !== `benchmark:${input.task.id}:ARC_LLM_CODEX:roles`
  )
    throw Error("Codex role campaign outside frozen task");
  const { listResearchRoleReports } = await import("./research-role-workflow.js");
  const reports = await listResearchRoleReports(runs, h.roleCampaignId);
  const report = z.object({
    role: z.enum(["generator", "failure", "critic"]),
    type: z.literal("RESEARCH_ROLE_INTERPRETATION"),
    status: z.literal("REVIEW_REQUIRED"),
    classification: z.literal("LLM_ASSUMPTION"),
    key: z.string(),
    modelVersion: z.literal(benchmarkSpecification.modelVersion),
    permits_execution: z.literal(false),
    permits_admission: z.literal(false),
    benchmark_scope: z.object({ benchmarkId: z.string(), taskId: z.string() }),
    benchmark_previous_decision_key: z.string().nullable(),
    accounting: z.object({
      adapter: z.literal("CODEX_CHATGPT_SUBSCRIPTION"),
      request_key: z.string(),
      actual_cost_micros: z.literal(0),
      prompt_version: z.literal("ARC-CODEX-BENCHMARK-ROLE-V1"),
      receipt: z.unknown(),
    }),
    content: z.object({
      action: z.string(),
      candidateId: z.string().nullable(),
      proposals: z.array(
        z.object({
          mechanism: z.string(),
          refutation: z.string(),
          requiredData: z.array(z.string()),
          evidenceIds: z.array(z.string()),
        }),
      ),
    }),
  });
  const read = (key: string, hash: string) => {
    const matches = reports.filter(
      (entry) => z.object({ key: z.literal(key) }).safeParse(entry.report).success,
    );
    if (matches.length !== 1 || !matches[0]) throw Error("Codex role decision missing or ambiguous");
    compare(hash.replace(/^sha256:/, ""), arcFingerprint(matches[0].report), "Codex report hash");
    const value = report.parse(matches[0].report);
    const call = c.budget.llm.calls.find((entry) => entry.key === value.accounting.request_key);
    if (
      value.benchmark_scope.benchmarkId !== groupId ||
      value.benchmark_scope.taskId !== input.task.id ||
      value.modelVersion !== h.modelVersion ||
      value.accounting.prompt_version !== h.promptVersion ||
      value.content.candidateId !== input.candidate.id ||
      !call ||
      call.state !== "SETTLED" ||
      call.actualCostMicros !== 0 ||
      !call.receipt?.subscription
    )
      throw Error("Codex role report is not settled, reviewed and scoped to this benchmark candidate");
    compare(value.accounting.receipt, call.receipt, "Codex usage receipt");
    return value;
  };
  const proposal = read(h.proposalKey, h.proposalReportHash);
  const critic = read(h.criticKey, h.criticReportHash);
  if (
    !(
      (proposal.role === "generator" && proposal.content.action === "PROPOSE") ||
      (proposal.role === "failure" && proposal.content.action === "CONTINUE")
    ) ||
    proposal.content.proposals.length !== 1 ||
    critic.role !== "critic" ||
    critic.content.action !== "APPROVE" ||
    critic.content.proposals.length !== 0 ||
    critic.benchmark_previous_decision_key !== proposal.key
  )
    throw Error("Codex role chain does not approve the exact candidate proposal");
  compare(
    proposal.content.proposals[0],
    {
      mechanism: h.mechanism,
      refutation: h.refutation,
      requiredData: h.requiredData,
      evidenceIds: h.evidenceIds,
    },
    "Codex hypothesis content",
  );
  return h;
}

async function evaluate(
  runs: string,
  groupId: string,
  session: OwnedOsEngineSession,
  strategySourceDir: string,
  input: NativeBenchmarkPassInput,
) {
  session.signal.throwIfAborted();
  const { task, candidate, phase, arm } = input;
  const { plan: barePlan, child, comparisonId, settingsHash } = buildNativeBenchmarkPassPlan(input, groupId);
  const llm = await verifiedLlmHypothesis(runs, groupId, input);
  if (!(await developmentDataAllowed(runs, task.ticker, barePlan.from, barePlan.to)))
    throw Error("Protected final benchmark window");
  const prior = await nativeBenchmarkEvidenceCampaigns(runs, groupId, task.id, arm);
  const previous = prior.find(
    (entry) => entry.observation.phase === phase && entry.observation.candidateId === candidate.id,
  );
  let winningExperiment: string | null = null;
  if (phase === "DISCOVERY" && !previous && prior.some((entry) => entry.observation.phase !== "DISCOVERY"))
    throw Error("Discovery selection is frozen after first development pass");
  if (phase !== "DISCOVERY") {
    const winner = selectBenchmarkWinner(
      prior.map((entry) => entry.observation).filter((entry) => entry.phase === "DISCOVERY"),
    );
    if (!winner || winner.candidateId !== candidate.id)
      throw Error("Only the frozen discovery winner may be validated");
    winningExperiment = winner.experimentId;
  }
  const group = await sharedBudgetStatus(runs, groupId);
  if (
    group.budget.maxBacktestPasses > 480 ||
    group.budget.maxExperimentRuns > 480 ||
    group.budget.maxApiCost !== 0 ||
    group.failure
  )
    throw Error("Native benchmark shared authorization mismatch");
  const campaign = await createLinkedCampaign(runs, groupId, "native-benchmark/" + comparisonId, child);
  const hypothesisBody = {
    title: "Frozen reviewed candidate " + candidate.id,
    family: candidate.strategy,
    mechanism: llm?.mechanism ?? "Paired comparison of an already reviewed long-only strategy.",
    features: ["completed candles"],
    entryRule: "Reviewed built-in native strategy",
    exitRule: "Reviewed built-in native strategy",
    falsification: llm?.refutation ?? "Frozen development-only thresholds",
    requiredData: llm?.requiredData ?? ["Pinned native OsData"],
    author: llm ? "CODEX_CHATGPT_SUBSCRIPTION" : "native-benchmark",
    modelVersion: llm?.modelVersion ?? null,
    promptVersion: llm?.promptVersion ?? null,
    sources: llm
      ? [...llm.evidenceIds, llm.proposalReportHash, llm.criticReportHash]
      : winningExperiment
        ? [winningExperiment]
        : [],
    evidence: llm ? "LLM_ASSUMPTION" : "USER_HYPOTHESIS",
    parentId: null,
    evolutionReason: null,
  };
  let hypothesis = campaign.hypotheses[0]?.id;
  if (!hypothesis) {
    hypothesis = (await addHypothesis(runs, campaign.id, hypothesisBody)).id;
  } else compare(campaign.hypotheses[0]?.body, hypothesisBody, "registered hypothesis");
  const plan: ArcPlan = { ...barePlan, hypothesisId: hypothesis };
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      db.exec(schema);
      const old = db.prepare("SELECT * FROM arc_native_benchmark_pass WHERE campaign_id=?").get(campaign.id);
      if (old) {
        if (
          old.plan_hash !== arcFingerprint(plan) ||
          old.settings_hash !== settingsHash ||
          old.comparison_id !== comparisonId
        )
          throw Error("Native benchmark pass registration changed");
        return;
      }
      const rows = db
        .prepare("SELECT * FROM arc_native_benchmark_pass WHERE group_id=? AND task_id=?")
        .all(groupId, task.id);
      if (rows.some((row) => row.settings_hash !== settingsHash))
        throw Error("Paired arms must share the frozen native inputs");
      if (
        db
          .prepare(
            "SELECT 1 FROM arc_native_benchmark_pass WHERE group_id=? AND strategy=? AND strategy_version!=?",
          )
          .get(groupId, candidate.strategy, input.strategyVersion)
      )
        throw Error("Reviewed paired strategy source changed");
      const armRows = rows.filter((row) => row.arm === arm);
      if (armRows.some((row) => row.observation === null))
        throw Error("Unsettled paired pass requires reconciliation");
      if (phase === "DISCOVERY" && (armRows.length >= 8 || armRows.some((row) => row.phase !== "DISCOVERY")))
        throw Error("Frozen discovery pass ceiling or cutoff reached");
      if (phase !== "DISCOVERY" && armRows.filter((row) => row.phase !== "DISCOVERY").length >= 3)
        throw Error("Frozen development pass ceiling reached");
      db.prepare("INSERT INTO arc_native_benchmark_pass VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)").run(
        groupId,
        task.id,
        arm,
        candidate.id,
        phase,
        campaign.id,
        arcFingerprint(plan),
        comparisonId,
        settingsHash,
        candidate.strategy,
        input.strategyVersion,
      );
    }),
  );
  if (campaign.state === "DRAFT" || campaign.state === "PLANNING")
    await planCampaign(runs, campaign.id, [plan]);
  const before = await campaignStatus(runs, campaign.id);
  if (before.state !== "READY" && before.state !== "COMPLETED")
    throw Error("Benchmark pass unavailable; reconcile without rerun");
  const finished =
    before.state === "COMPLETED"
      ? before
      : await runCampaign(runs, campaign.id, async (job) => {
          await session.attest("IsTester");
          const signal = AbortSignal.any([session.signal, ...(job.signal ? [job.signal] : [])]);
          signal.throwIfAborted();
          const env = { ...session.env, OSENGINE_STRATEGY_DIR: strategySourceDir };
          const release = bindOwnedNativeGuard(
            env,
            () => session.attest("IsTester"),
            (status) => session.verifyTerminal(status, "IsTester"),
          );
          try {
            const result = await executeArcJob(env, runs, { ...job, signal });
            await reconcileArchive(runs, input, plan, result);
            await session.attest("IsTester");
            return result;
          } finally {
            release();
          }
        });
  const job = finished.jobs[0];
  if (
    finished.state !== "COMPLETED" ||
    finished.jobs.length !== 1 ||
    !job ||
    job.state !== "COMPLETED" ||
    job.actual_passes !== 1 ||
    typeof job.result !== "string"
  )
    throw Error("Native benchmark pass did not settle; no replay is permitted");
  const result = JSON.parse(job.result) as ArcExecutionResult;
  const observation = await reconcileArchive(runs, input, plan, result);
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const old = db
        .prepare("SELECT observation FROM arc_native_benchmark_pass WHERE campaign_id=?")
        .get(campaign.id);
      if (!old) throw Error("Missing benchmark pass registration");
      if (old.observation !== null)
        compare(JSON.parse(String(old.observation)), observation, "settled observation");
      else
        db.prepare("UPDATE arc_native_benchmark_pass SET observation=? WHERE campaign_id=?").run(
          JSON.stringify(observation),
          campaign.id,
        );
    }),
  );
  return observation;
}

/** One owned isolated tester session serializes the entire paired study. */
export async function withNativeBenchmarkEvaluator<T>(
  spec: NativeBenchmarkEvaluatorSpec,
  use: (evaluate: NativeBenchmarkEvaluator) => Promise<T>,
): Promise<T> {
  if (spec.owned.mode !== "IsTester" || !isAbsolute(spec.strategySourceDir))
    throw Error("Native benchmark requires isolated tester and absolute reviewed strategy source directory");
  return withOwnedOsEngine(
    spec.owned,
    spec.limits,
    spec.deadline,
    spec.signal ?? new AbortController().signal,
    async (session) =>
      use((input) => evaluate(spec.runs, spec.groupId, session, spec.strategySourceDir, input)),
  );
}
