// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type ArcRuntimeContext,
  arcBudgetSchema,
  assertNativeRuntimeCapacity,
  budgetRuntimeStatus,
  campaignDeadline,
  GuardInterrupted,
  hasPendingLlm,
  markBudgetExhausted,
  markOutstandingLlmUnknown,
  withRuntimeGuard,
} from "./arc-budget.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import type { LocalWorker } from "./arc-local-worker.js";

export type { ArcLlmContext, ArcLlmReceipt, ArcLlmRequest, ArcLlmResult } from "./arc-budget.js";
export { reconcileLlmReservation, runBudgetedLlm } from "./arc-budget.js";

import {
  budgetKey,
  budgetMembership,
  failBudgetGroup,
  getBudgetGroup,
  groupForCampaign,
  type MemberRole,
  memberRole,
  sharedHypotheses,
  sharedProviderUsage,
} from "./arc-shared-budget.js";

export { createBudgetGroup } from "./arc-shared-budget.js";

import { arcDb, arcTransaction } from "./arc-storage.js";
import { recordDataExposure, seedArchiveExposure } from "./data-exposure.js";
import { conditionalExecutionModel, NATIVE_MARKET_STRESS_MODEL } from "./execution-model.js";
import {
  assertFinalPlanDb,
  completeFinalCandidate,
  failFinalCandidate,
  isFinalArtifactReadable,
  prepareFinalCandidate,
  withFinalEvidenceAccess,
} from "./final-registry.js";

export { arcFingerprint } from "./arc-fingerprint.js";

const date = z.iso.date();
const interval = z.strictObject({ from: date, to: date }).refine((x) => x.from < x.to);
const datasetPin = z
  .strictObject({
    ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
    timeframe: z.enum(["Day", "Hour1", "Min30"]),
    from: date,
    to: date,
    dataset_version: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  })
  .refine((x) => x.from < x.to, "Dataset pin interval must increase");
export const arcConfig = z
  .strictObject({
    name: z.string().min(1).max(200),
    request: z.string().min(10).max(12000),
    mode: z.enum([
      "MARKET_DISCOVERY",
      "HYPOTHESIS_VALIDATION",
      "STRATEGY_IMPROVEMENT",
      "STRATEGY_DISCOVERY",
      "PORTFOLIO_DISCOVERY",
      "STRATEGY_REVALIDATION",
    ]),
    market: z.literal("MOEX"),
    instruments: z
      .array(z.string().regex(/^[A-Z0-9]{1,16}$/))
      .min(1)
      .max(100),
    timeframes: z.array(z.enum(["Day", "Hour1", "Min30"])).min(1),
    protocol: z.strictObject({
      id: z.string().min(1),
      version: z.number().int().positive(),
      discovery: interval,
      development: interval,
      holdout: interval.nullable(),
      data_source: z.string().min(1),
      dataset_version: z.string().min(1),
      engine_version: z.string().min(1),
      dataset_pins: z.array(datasetPin).min(1).max(1000).optional(),
      conditional_execution_model: conditionalExecutionModel.optional(),
      commission_percent: z.number().nonnegative(),
      slippage_steps: z.number().int().nonnegative(),
      benchmark: z.string().min(1),
      min_closed_trades: z.number().int().positive(),
      max_drawdown_percent: z.number().positive().max(100),
      min_profit_factor: z.number().positive(),
      require_sealed_holdout: z.boolean(),
      require_cost_stress: z.literal(true),
      multiple_testing_control: z.literal(true),
    }),
    budget: arcBudgetSchema,
    execution: z.strictObject({
      liveTradingEnabled: z.literal(false),
      maxConcurrentOsEngineJobs: z.literal(1),
    }),
  })
  .superRefine((c, ctx) => {
    if (c.protocol.discovery.to >= c.protocol.development.from)
      ctx.addIssue({ code: "custom", message: "Discovery and development must not overlap" });
    if (c.protocol.holdout && c.protocol.development.to >= c.protocol.holdout.from)
      ctx.addIssue({ code: "custom", message: "Holdout must follow development" });
    if (c.protocol.require_sealed_holdout && !c.protocol.holdout)
      ctx.addIssue({ code: "custom", message: "Sealed holdout required" });
    const pins = c.protocol.dataset_pins ?? [];
    for (let i = 0; i < pins.length; i++) {
      const p = pins[i]!;
      if (!c.instruments.includes(p.ticker) || !c.timeframes.includes(p.timeframe))
        ctx.addIssue({ code: "custom", message: "Dataset pin is outside declared universe" });
      if (
        pins
          .slice(0, i)
          .some(
            (previous) =>
              previous.ticker === p.ticker &&
              previous.timeframe === p.timeframe &&
              previous.from <= p.to &&
              previous.to >= p.from,
          )
      )
        ctx.addIssue({
          code: "custom",
          message: "Duplicate or overlapping dataset pins for the same instrument/timeframe",
        });
    }
  });
export type ArcConfig = z.infer<typeof arcConfig>;
export const arcHypothesis = z.strictObject({
  title: z.string().min(3),
  family: z.string().min(1),
  mechanism: z.string().min(10),
  features: z.array(z.string()).min(1),
  entryRule: z.string().min(3),
  exitRule: z.string().min(3),
  falsification: z.string().min(5),
  requiredData: z.array(z.string()).min(1),
  author: z.string().min(1),
  modelVersion: z.string().nullable(),
  promptVersion: z.string().nullable(),
  sources: z.array(z.string()),
  parentId: z.string().nullable().default(null),
  evolutionReason: z.string().nullable().default(null),
  evidence: z.enum(["LLM_ASSUMPTION", "EXPERIMENTAL_FINDING", "USER_HYPOTHESIS"]),
});
export type ArcHypothesis = z.infer<typeof arcHypothesis>;
export const arcPlan = z.strictObject({
  hypothesisId: z.string(),
  kind: z.enum([
    "screening",
    "backtest",
    "optimization",
    "validation",
    "allocation",
    "generation_cycle",
    "development_backtest",
  ]),
  strategy: z.string().min(1),
  strategyVersion: z.string().min(1),
  ticker: z.string(),
  timeframe: z.enum(["Day", "Hour1", "Min30"]),
  from: date,
  to: date,
  datasetVersion: z.string().min(1),
  engineVersion: z.string().min(1),
  parameters: z.record(z.string(), z.unknown()),
  execution: z.record(z.string(), z.unknown()),
  commissionPercent: z.number().nonnegative(),
  slippageSteps: z.number().int().nonnegative(),
  estimatedPasses: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  payload: z.record(z.string(), z.unknown()),
});
export type ArcPlan = z.infer<typeof arcPlan>;
export function pinnedDatasetVersion(
  config: ArcConfig,
  plan: Pick<ArcPlan, "ticker" | "timeframe" | "from" | "to">,
) {
  const pins = config.protocol.dataset_pins;
  return pins
    ? pins.find(
        (pin) =>
          pin.ticker === plan.ticker &&
          pin.timeframe === plan.timeframe &&
          pin.from === plan.from &&
          pin.to === plan.to,
      )?.dataset_version
    : config.protocol.dataset_version;
}
type State =
  | "DRAFT"
  | "PLANNING"
  | "READY"
  | "RUNNING"
  | "PAUSING"
  | "PAUSED"
  | "BUDGET_EXHAUSTED"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED";
type Outcome =
  | "ACCEPTED_CANDIDATES_FOUND"
  | "NO_ACCEPTED_CANDIDATES"
  | "INSUFFICIENT_DATA"
  | "INCONCLUSIVE"
  | "VALIDATION_UNAVAILABLE";
export interface ArcExecutionResult {
  experimentId: string;
  workflowId?: string;
  actualPasses: number;
  /** Measured native invocations; omitted legacy results conservatively retain the plan bound. */
  actualInvocations?: number;
  verdict: string;
  findings?: unknown[];
}
export interface ArcJob {
  id: string;
  campaignId: string;
  plan: ArcPlan;
  signal?: AbortSignal;
  runIsolatedWorker?: ArcRuntimeContext["runIsolatedWorker"];
}
export type ArcExecutor = (job: ArcJob) => Promise<ArcExecutionResult>;
const isolatedExecutors = new WeakSet<ArcExecutor>();
/** Trusted adapter supplies a local command and reads its resulting archive after successful exit. */
export function isolatedArcExecutor(
  describe: (job: ArcJob) => LocalWorker | Promise<LocalWorker>,
  readResult: ArcExecutor,
): ArcExecutor {
  const execute: ArcExecutor = async (job) => {
    if (!job.runIsolatedWorker) throw Error("Local worker quota configuration required");
    await job.runIsolatedWorker(await describe(job));
    return readResult(job);
  };
  isolatedExecutors.add(execute);
  return execute;
}
function semanticFingerprint(plan: ArcPlan) {
  const { hypothesisId: _hypothesis, estimatedPasses: _passes, payload: _payload, ...identity } = plan;
  return arcFingerprint(identity);
}
function prestartProof(db: DatabaseSync, jobId: string) {
  const job = db.prepare("SELECT * FROM arc_job WHERE id=?").get(jobId);
  if (
    !job ||
    job.state !== "COMPLETED" ||
    job.actual_passes !== 0 ||
    typeof job.experiment_id !== "string" ||
    typeof job.result !== "string"
  )
    throw new Error("Prestart retry requires settled zero-pass source job");
  const result = z
    .object({
      verdict: z.literal("INVALID_EXPERIMENT"),
      actualPasses: z.literal(0),
      experimentId: z.string(),
    })
    .parse(JSON.parse(job.result));
  if (result.experimentId !== job.experiment_id) throw new Error("Retry source archive reference mismatch");
  const plan = arcPlan.parse(JSON.parse(String(job.body))),
    canonical = semanticFingerprint(plan);
  if (job.fingerprint !== canonical) throw new Error("Repeated retry authorization is forbidden");
  const run = db.prepare("SELECT status,kind FROM experiment WHERE id=?").get(job.experiment_id);
  if (run?.status !== "failed" || run.kind !== "backtest")
    throw new Error("Retry requires archived failed historical backtest");
  const files = db
    .prepare("SELECT name,sha256,body FROM artifact WHERE run_id=? ORDER BY name")
    .all(job.experiment_id);
  if (
    files.some((f) =>
      ["request.json", "ostester-report.json", "summary.json", "market-observations.json"].includes(
        String(f.name),
      ),
    )
  )
    throw new Error("Native execution artifacts prohibit zero-pass retry");
  const get = (name: string) => {
    const file = files.find((f) => f.name === name);
    if (
      !file ||
      typeof file.body !== "string" ||
      createHash("sha256").update(file.body).digest("hex") !== file.sha256
    )
      throw new Error("Missing or damaged prestart failure proof");
    return JSON.parse(file.body.replace(/^\uFEFF/, "")) as unknown;
  };
  const failure = z
    .object({
      status: z.literal("failed"),
      step: z.enum([
        "initialize",
        "terminal_get_status",
        "bot_get_list",
        "tester_get_status",
        "wiki_securities_mapping_info",
        "wiki_robot_info",
      ]),
    })
    .parse(get("failure.json"));
  const submitted = z
    .object({ spec: z.record(z.string(), z.unknown()), strategy: z.string() })
    .parse(get("submitted-request.json"));
  if (arcFingerprint(submitted.spec) !== arcFingerprint(plan.payload) || submitted.strategy !== plan.strategy)
    throw new Error("Prestart proof does not match original frozen payload");
  return {
    canonical,
    proofHash: arcFingerprint({
      job: jobId,
      experiment: job.experiment_id,
      step: failure.step,
      artifacts: files.map((f) => ({ name: f.name, sha256: f.sha256 })),
    }),
  };
}
/** Explicit operator action only. The original technical failure and accounting remain immutable. */
export async function authorizePrestartRetry(runs: string, failedJobId: string, reason: string) {
  z.string().trim().min(20).max(2000).parse(reason);
  return arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const proof = prestartProof(db, failedJobId);
      if (
        db
          .prepare("SELECT id FROM arc_retry_authorization WHERE canonical_fingerprint=?")
          .get(proof.canonical)
      )
        throw new Error("A retry was already authorized for this experiment");
      const authorizationId = id("retry");
      db.prepare("INSERT INTO arc_retry_authorization VALUES(?,?,?,?,?,?,NULL)").run(
        authorizationId,
        proof.canonical,
        failedJobId,
        proof.proofHash,
        reason,
        new Date().toISOString(),
      );
      return {
        authorizationId,
        sourceJob: failedJobId,
        canonicalFingerprint: proof.canonical,
        proofHash: proof.proofHash,
      };
    }),
  );
}
/** Read-only admission check, shared by preflight; it never consumes an authorization. */
export function checkResearchPlanDuplicate(db: DatabaseSync, plan: ArcPlan, ownCampaignId?: string) {
  if (!db.prepare("SELECT name FROM sqlite_master WHERE name='arc_job'").get()) return null;
  const fingerprint = semanticFingerprint(plan),
    existing = db
      .prepare("SELECT id,campaign_id FROM arc_job WHERE fingerprint=? OR fingerprint LIKE ? ORDER BY rowid")
      .all(fingerprint, `${fingerprint}:retry:%`);
  if (!existing.length || existing.some((row) => row.campaign_id === ownCampaignId)) return null;
  const hasAuthorizations = !!db
    .prepare("SELECT name FROM sqlite_master WHERE name='arc_retry_authorization'")
    .get();
  const permit = hasAuthorizations
    ? db
        .prepare(
          "SELECT * FROM arc_retry_authorization WHERE canonical_fingerprint=? AND consumed_job IS NULL",
        )
        .get(fingerprint)
    : undefined;
  if (!permit || existing.length !== 1 || existing[0]?.id !== permit.source_job)
    throw new Error("Duplicate experiment requires verified reuse or explicit prestart retry authorization");
  if (
    ownCampaignId &&
    db.prepare("SELECT 1 FROM sqlite_master WHERE name='arc_budget_member'").get() &&
    budgetMembership(db, String(existing[0]!.campaign_id))?.groupId !==
      budgetMembership(db, ownCampaignId)?.groupId
  )
    throw Error("Prestart retry must retain its shared budget");
  if (prestartProof(db, String(permit.source_job)).proofHash !== permit.proof_hash)
    throw new Error("Prestart retry proof changed after authorization");
  return { authorizationId: String(permit.id), sourceJob: String(permit.source_job) };
}
const id = (prefix: string) => `${prefix}_${randomUUID().replaceAll("-", "")}`;
function campaign(db: DatabaseSync, campaignId: string) {
  const row = db.prepare("SELECT * FROM arc_campaign WHERE id=?").get(campaignId);
  if (!row) throw new Error("Unknown campaign");
  return {
    id: String(row.id),
    state: String(row.state) as State,
    outcome: row.outcome === null ? null : String(row.outcome),
    createdAt: String(row.created_at),
    startedAt: row.started_at === null ? null : String(row.started_at),
    config: arcConfig.parse(JSON.parse(String(row.config))),
    protocolHash: String(row.protocol_hash),
  };
}
function decision(db: DatabaseSync, campaignId: string, body: unknown) {
  db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
    campaignId,
    new Date().toISOString(),
    JSON.stringify(body),
  );
}
/** Internal benchmark controller registers the exact immutable plan before queue admission.
 * The comparison ID is a deliberate dependent paired repetition, not independent evidence.
 */
export function assertNativeBenchmarkPlanRegistration(db: DatabaseSync, campaignId: string, plan: ArcPlan) {
  const membership = budgetMembership(db, campaignId);
  const benchmark = membership?.logicalKey.startsWith("native-benchmark/");
  if (!benchmark && plan.kind !== "development_backtest") return;
  const registered = db.prepare("SELECT name FROM sqlite_master WHERE name='arc_native_benchmark_pass'").get()
    ? db.prepare("SELECT * FROM arc_native_benchmark_pass WHERE campaign_id=?").get(campaignId)
    : undefined;
  const retry =
    !registered && db.prepare("SELECT name FROM sqlite_master WHERE name='arc_native_benchmark_retry'").get()
      ? db
          .prepare(`SELECT p.group_id,p.comparison_id,r.plan_hash FROM arc_native_benchmark_retry r
      JOIN arc_native_benchmark_pass p ON p.campaign_id=r.source_campaign_id WHERE r.campaign_id=?`)
          .get(campaignId)
      : undefined;
  const registration = registered ?? retry;
  if (
    !benchmark ||
    !membership ||
    membership.role !== "research" ||
    !registration ||
    registration.group_id !== membership.groupId ||
    registration.plan_hash !== arcFingerprint(plan) ||
    registration.comparison_id !== plan.execution.comparison_id ||
    (plan.kind !== "screening" && plan.kind !== "development_backtest") ||
    plan.estimatedPasses !== 1 ||
    plan.execution.final_cohort !== undefined ||
    plan.execution.final_candidate !== undefined
  )
    throw Error("Native benchmark plan requires an exact registered development-only pass");
}
function nativeInvocationBound(plan: ArcPlan) {
  return plan.kind === "generation_cycle" ? 5 : plan.kind === "validation" ? 3 : 1;
}
type StagePasses = NonNullable<ArcConfig["budget"]["stagePassLimits"]>;
function stageCharge(plan: ArcPlan, passes: number, invocations?: number): StagePasses {
  const charge = { screening: 0, detailed: 0, development: 0, independent: 0 };
  if (typeof plan.execution.final_cohort === "string") charge.independent = passes;
  else if (plan.kind === "generation_cycle") {
    charge.screening = Math.min(1, passes);
    const scenarios = Math.min(3, Math.max(0, (invocations ?? 5) - 2));
    charge.development = Math.min(passes - charge.screening, scenarios);
    charge.detailed = passes - charge.screening - charge.development;
  } else if (plan.kind === "validation" || plan.kind === "development_backtest") charge.development = passes;
  else if (plan.kind === "screening") charge.screening = passes;
  else charge.detailed = passes;
  return charge;
}
function fitsStages(used: StagePasses, plan: ArcPlan, limits: StagePasses) {
  const charge = stageCharge(plan, plan.estimatedPasses);
  return (Object.keys(limits) as (keyof StagePasses)[]).every(
    (stage) => BigInt(used[stage]) + BigInt(charge[stage]) <= BigInt(limits[stage]),
  );
}
function budget(
  db: DatabaseSync,
  scopeId: string,
  shared = false,
  dispatchingCampaign: string | null = null,
) {
  const rows = db
    .prepare(`SELECT l.reserved_passes,l.actual_passes,j.state,j.body,j.result
      FROM arc_ledger l JOIN arc_job j ON l.job_id=j.id WHERE l.campaign_id ${shared ? "IN (SELECT campaign_id FROM arc_budget_member WHERE group_id=?)" : "=?"}`)
    .all(scopeId);
  if (shared) {
    // A registered final cohort pledges its full queue before irreversible authorization.
    // Its own dispatch transaction replaces one pledge with one ordinary ledger entry.
    rows.push(
      ...db
        .prepare(`SELECT j.estimated_passes AS reserved_passes, NULL AS actual_passes,
      j.state,j.body,j.result FROM arc_budget_final_commitment e JOIN arc_job j ON j.id=e.job_id
      WHERE e.group_id=? AND j.campaign_id IS NOT ?`)
        .all(scopeId, dispatchingCampaign),
    );
  }
  const stagePasses = { screening: 0, detailed: 0, development: 0, independent: 0 };
  const nonFinalUsage = { nativeInvocations: 0, queueIterations: 0 };
  const totals = rows.reduce<{ runs: number; reservedInvocations: number; actualInvocations: number }>(
    (n, row) => {
      if (row.state === "NOT_DISPATCHED") return n;
      const plan = arcPlan.parse(JSON.parse(String(row.body)));
      const bound = nativeInvocationBound(plan);
      const actual = row.result ? JSON.parse(String(row.result)).actualInvocations : undefined;
      const passes = Number(row.actual_passes ?? row.reserved_passes);
      const charge = stageCharge(plan, passes, actual);
      if (plan.kind === "generation_cycle" && row.actual_passes !== null && actual === undefined) {
        // Archived aggregates without a scenario breakdown cannot certify that grid or
        // stress passes went unused. Keep their stage headroom charged conservatively.
        charge.detailed = Math.max(charge.detailed, passes - charge.screening);
      }
      for (const stage of Object.keys(stagePasses) as (keyof StagePasses)[])
        stagePasses[stage] += charge[stage];
      if (typeof plan.execution.final_cohort !== "string") {
        nonFinalUsage.queueIterations++;
        nonFinalUsage.nativeInvocations +=
          row.actual_passes === null || typeof actual !== "number" ? bound : actual;
      }
      if (row.actual_passes === null) n.reservedInvocations += bound;
      else {
        n.actualInvocations += typeof actual === "number" ? actual : bound;
      }
      n.runs++;
      return n;
    },
    { runs: 0, reservedInvocations: 0, actualInvocations: 0 },
  );
  return {
    ...totals,
    stagePasses,
    nonFinalUsage,
    reservedPasses: rows.reduce((n, r) => n + (r.actual_passes === null ? Number(r.reserved_passes) : 0), 0),
    actualPasses: rows.reduce((n, r) => n + (r.actual_passes === null ? 0 : Number(r.actual_passes)), 0),
  };
}
function fitsNativeBudget(used: ReturnType<typeof budget>, plan: ArcPlan, limits: ArcConfig["budget"]) {
  const additional = BigInt(nativeInvocationBound(plan));
  const reserve = limits.independentReserve;
  if (
    reserve &&
    typeof plan.execution.final_cohort !== "string" &&
    (used.nonFinalUsage.queueIterations >= limits.maxIterations - reserve.queueIterations ||
      BigInt(used.nonFinalUsage.nativeInvocations) + additional >
        BigInt(limits.maxExperimentRuns - reserve.nativeInvocations))
  )
    return false;
  return (
    used.runs < limits.maxIterations &&
    BigInt(used.actualInvocations) + BigInt(used.reservedInvocations) + additional <=
      BigInt(limits.maxExperimentRuns) &&
    BigInt(used.actualPasses) + BigInt(used.reservedPasses) + BigInt(plan.estimatedPasses) <=
      BigInt(limits.maxBacktestPasses) &&
    (!limits.stagePassLimits || fitsStages(used.stagePasses, plan, limits.stagePassLimits))
  );
}
/** Caller owns the final authorization transaction, including sealed exposure and cohort state. */
export function reserveSharedFinalQueue(
  db: DatabaseSync,
  campaignId: string,
  cohortId: string,
  candidateIds: string[],
) {
  const group = groupForCampaign(db, campaignId);
  if (!group) return;
  const c = campaign(db, campaignId);
  const rows = db.prepare("SELECT id,state,body FROM arc_job WHERE campaign_id=?").all(campaignId);
  const candidates = new Set(candidateIds);
  const external = sharedProviderUsage(db, group.id);
  if (external.uncertainLlm || external.pendingNative)
    throw Error("Reconcile shared operations before final authorization");
  if (
    group.member.role !== "final" ||
    c.state !== "READY" ||
    rows.length !== candidates.size ||
    group.failure ||
    Date.now() >=
      Math.min(
        Date.parse(group.deadlineUtc),
        campaignDeadline(c.startedAt ? Date.parse(c.startedAt) : null, c.config.budget),
      )
  )
    throw Error("Shared final authorization requires a complete, live final campaign");
  const usage = budget(db, group.id, true),
    local = budget(db, campaignId);
  let passes = 0n,
    invocations = 0n;
  for (const row of rows) {
    const plan = arcPlan.parse(JSON.parse(String(row.body)));
    if (
      row.state !== "QUEUED" ||
      plan.execution.final_cohort !== cohortId ||
      typeof plan.execution.final_candidate !== "string" ||
      !candidates.delete(plan.execution.final_candidate)
    )
      throw Error("Shared final reservation requires each frozen candidate exactly once");
    passes += BigInt(plan.estimatedPasses);
    invocations += BigInt(nativeInvocationBound(plan));
  }
  for (const [consumed, limits] of [
    [usage, group.budget],
    [local, c.config.budget],
  ] as const) {
    if (
      BigInt(consumed.actualPasses) + BigInt(consumed.reservedPasses) + passes >
        BigInt(limits.maxBacktestPasses) ||
      BigInt(consumed.actualInvocations) + BigInt(consumed.reservedInvocations) + invocations >
        BigInt(limits.maxExperimentRuns) ||
      BigInt(consumed.runs) + BigInt(rows.length) > BigInt(limits.maxIterations) ||
      (limits.stagePassLimits &&
        BigInt(consumed.stagePasses.independent) + passes > BigInt(limits.stagePassLimits.independent))
    )
      throw Error("Shared final budget cannot cover the whole frozen queue");
  }
  const insert = db.prepare("INSERT INTO arc_budget_final_commitment VALUES(?,?)");
  for (const row of rows) insert.run(String(row.id), group.id);
}

function insertCampaign(db: DatabaseSync, config: ArcConfig) {
  const campaignId = id("arc");
  db.prepare("INSERT INTO arc_campaign VALUES(?,?,?,?,?,?,?)").run(
    campaignId,
    "DRAFT",
    null,
    new Date().toISOString(),
    null,
    JSON.stringify(config),
    arcFingerprint(config.protocol),
  );
  return campaignId;
}
export async function createCampaign(runs: string, input: unknown) {
  const config = arcConfig.parse(input);
  const campaignId = await arcDb(runs, (db) => insertCampaign(db, config));
  return campaignStatus(runs, campaignId);
}
export async function createLinkedCampaign(
  runs: string,
  groupId: string,
  logicalKey: string,
  input: unknown,
  role: MemberRole = "research",
) {
  const config = arcConfig.parse(input);
  const key = budgetKey.parse(logicalKey);
  memberRole.parse(role);
  const campaignId = await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const group = getBudgetGroup(db, groupId);
      const existing = db
        .prepare("SELECT campaign_id,role FROM arc_budget_member WHERE group_id=? AND logical_key=?")
        .get(groupId, key);
      if (existing) {
        const previous = campaign(db, String(existing.campaign_id));
        if (
          existing.role !== role ||
          arcFingerprint(previous.config) !== arcFingerprint(JSON.parse(JSON.stringify(config)))
        )
          throw Error("Conflicting linked campaign key");
        return previous.id;
      }
      if (group.failure || Date.now() >= Date.parse(group.deadlineUtc))
        throw Error("Shared budget failed or expired");
      const g = group.budget,
        c = config.budget;
      if (
        (g.maxProcessCpuPercent !== undefined &&
          (c.maxProcessCpuPercent ?? Infinity) > g.maxProcessCpuPercent) ||
        (g.maxProcessRssBytes !== undefined && (c.maxProcessRssBytes ?? Infinity) > g.maxProcessRssBytes) ||
        (g.localWorkerLimits &&
          (!c.localWorkerLimits ||
            c.localWorkerLimits.machineCpuPercent > g.localWorkerLimits.machineCpuPercent ||
            c.localWorkerLimits.committedMemoryBytes > g.localWorkerLimits.committedMemoryBytes))
      )
        throw Error("Child cannot weaken shared runtime limits");
      const campaignId = insertCampaign(db, config);
      db.prepare("INSERT INTO arc_budget_member VALUES(?,?,?,?)").run(campaignId, groupId, key, role);
      return campaignId;
    }),
  );
  return campaignStatus(runs, campaignId);
}

function groupStatus(db: DatabaseSync, groupId: string) {
  const group = getBudgetGroup(db, groupId);
  const native = budget(db, groupId, true);
  const llm = sharedProviderUsage(db, groupId);
  const hypotheses = sharedHypotheses(db, groupId);
  const used = {
    passes: native.actualPasses + native.reservedPasses,
    nativeInvocations: native.actualInvocations + native.reservedInvocations,
    queueIterations: native.runs,
    hypotheses: hypotheses.total,
    llmRequests: llm.requests,
    tokens: llm.actualTokens + llm.reservedTokens,
    costMicros: llm.actualCostMicros + llm.reservedCostMicros,
  };
  const b = group.budget;
  const remaining = {
    passes: b.maxBacktestPasses - used.passes,
    nativeInvocations: b.maxExperimentRuns - used.nativeInvocations,
    queueIterations: b.maxIterations - used.queueIterations,
    hypotheses: b.maxHypotheses - used.hypotheses,
    llmRequests: b.maxLlmRequests - used.llmRequests,
    tokens: b.maxTokens - used.tokens,
    costMicros: Math.floor(b.maxApiCost * 1_000_000) - used.costMicros,
    wallTimeMs: Math.max(0, Date.parse(group.deadlineUtc) - Date.now()),
  };
  return {
    ...group,
    native,
    llm,
    used,
    remaining,
    nonFinalUsage: { ...native.nonFinalUsage, hypotheses: hypotheses.research },
  };
}
export async function sharedBudgetStatus(runs: string, groupId: string) {
  return arcDb(runs, (db) => arcTransaction(db, () => groupStatus(db, groupId)));
}

export async function addHypothesis(runs: string, campaignId: string, input: unknown) {
  const hypothesis = arcHypothesis.parse(input);
  return arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const c = campaign(db, campaignId);
      if (!["DRAFT", "PLANNING", "PAUSED"].includes(c.state))
        throw new Error("Pause campaign before adding hypotheses");
      if (
        db.prepare("SELECT name FROM sqlite_master WHERE name='arc_final_cohort'").get() &&
        db.prepare("SELECT id FROM arc_final_cohort WHERE json_extract(body,'$.campaign')=?").get(campaignId)
      )
        throw Error("Frozen final cohort cannot evolve hypotheses");
      const parent = hypothesis.parentId
        ? db.prepare("SELECT generation,campaign_id FROM arc_hypothesis WHERE id=?").get(hypothesis.parentId)
        : null;
      if (
        hypothesis.parentId &&
        (!parent || parent.campaign_id !== campaignId || !hypothesis.evolutionReason)
      )
        throw new Error("Evolution requires same-campaign parent and reason");
      const generation = parent ? Number(parent.generation) + 1 : 0;
      if (generation > c.config.budget.maxHypothesisDepth)
        throw new Error("Hypothesis depth budget exceeded");
      const {
        author: _author,
        modelVersion: _model,
        promptVersion: _prompt,
        sources: _sources,
        parentId: _parent,
        evolutionReason: _reason,
        evidence: _evidence,
        ...logic
      } = hypothesis;
      const fingerprint = arcFingerprint(logic);
      const existing = db
        .prepare("SELECT id FROM arc_hypothesis WHERE campaign_id=? AND fingerprint=?")
        .get(campaignId, fingerprint);
      if (existing) return { id: String(existing.id), reused: true };
      const count = Number(
        db.prepare("SELECT COUNT(*) AS n FROM arc_hypothesis WHERE campaign_id=?").get(campaignId)?.n,
      );
      if (count >= c.config.budget.maxHypotheses) throw new Error("Hypothesis budget exhausted");
      const shared = groupForCampaign(db, campaignId);
      if (shared) {
        const h = sharedHypotheses(db, shared.id);
        if (
          shared.failure ||
          Date.now() >= Date.parse(shared.deadlineUtc) ||
          generation > shared.budget.maxHypothesisDepth ||
          h.total >= shared.budget.maxHypotheses ||
          (shared.member.role === "research" &&
            h.research >= shared.budget.maxHypotheses - (shared.budget.independentReserve?.hypotheses ?? 0))
        )
          throw Error("Shared hypothesis or wall budget exhausted");
      }
      const hypothesisId = id("hyp");
      db.prepare("INSERT INTO arc_hypothesis VALUES(?,?,?,?,?,?)").run(
        hypothesisId,
        campaignId,
        hypothesis.parentId,
        fingerprint,
        generation,
        JSON.stringify(hypothesis),
      );
      return { id: hypothesisId, reused: false };
    }),
  );
}
export async function planCampaign(runs: string, campaignId: string, inputs: unknown[]) {
  const plans = inputs.map((x) => arcPlan.parse(x));
  // The generation workflow itself imports ARC-dependent tester/validation code. Load this
  // optional controller on demand before entering the synchronous SQLite transaction.
  const generation = plans.some((p) => p.kind === "generation_cycle")
    ? await import("./arc-generation-cycle.js")
    : null;
  const hasArchive = await arcDb(
    runs,
    (db) => !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='experiment'").get(),
  );
  if (hasArchive) await seedArchiveExposure(runs);
  return arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const c = campaign(db, campaignId);
      if (!["DRAFT", "PLANNING", "PAUSED"].includes(c.state)) throw new Error("Campaign is not editable");
      const finalOwner = db.prepare("SELECT name FROM sqlite_master WHERE name='arc_final_cohort'").get()
        ? db
            .prepare("SELECT id FROM arc_final_cohort WHERE json_extract(body,'$.campaign')=?")
            .get(campaignId)
        : null;
      const member = budgetMembership(db, campaignId);
      const jobs: { id: string; reused: boolean }[] = [];
      for (const plan of plans) {
        if (plan.kind === "generation_cycle") {
          if (!generation) throw Error("Generation cycle controller is unavailable");
          generation.assertGenerationCyclePlan(c.config, plan);
          if (plans.length !== 1 || db.prepare("SELECT 1 FROM arc_job WHERE campaign_id=?").get(campaignId))
            throw Error("Generation cycle must own the complete compound queue");
        } else if (
          db
            .prepare(
              "SELECT 1 FROM arc_job WHERE campaign_id=? AND json_extract(body,'$.kind')='generation_cycle'",
            )
            .get(campaignId)
        ) {
          throw Error("Generation cycle owns the campaign queue");
        }
        if (
          !db
            .prepare("SELECT id FROM arc_hypothesis WHERE id=? AND campaign_id=?")
            .get(plan.hypothesisId, campaignId)
        )
          throw new Error("Unknown hypothesis");
        if (!c.config.instruments.includes(plan.ticker) || !c.config.timeframes.includes(plan.timeframe))
          throw new Error("Plan outside declared market universe");
        assertNativeBenchmarkPlanRegistration(db, campaignId, plan);
        const final = typeof plan.execution.final_cohort === "string";
        if (member && (member.role === "final") !== final)
          throw Error("Plan differs from linked campaign role");
        if ((finalOwner && plan.execution.final_cohort !== finalOwner.id) || (final && !finalOwner))
          throw Error("Final plans must belong to the campaign's frozen cohort");
        if (final) assertFinalPlanDb(db, plan, "planning");
        const window = final
          ? c.config.protocol.holdout
          : plan.kind === "validation" || plan.kind === "development_backtest"
            ? c.config.protocol.development
            : c.config.protocol.discovery;
        if (!window) throw new Error("Final validation requires a frozen holdout partition");
        if (plan.from < window.from || plan.to > window.to || plan.from >= plan.to)
          throw new Error("Plan outside permitted development/discovery partition");
        const datasetVersion = pinnedDatasetVersion(c.config, plan);
        const conditionalModel = c.config.protocol.conditional_execution_model;
        if (
          plan.execution.conditional_execution_model !== conditionalModel ||
          plan.payload.conditional_execution_model !== conditionalModel
        )
          throw new Error("Conditional execution model differs from the frozen research protocol");
        if (
          conditionalModel &&
          (plan.payload.native_slippage_policy !== NATIVE_MARKET_STRESS_MODEL ||
            !["screening", "backtest", "validation"].includes(plan.kind))
        )
          throw new Error(
            "Conditional execution requires a supported tester job with its native cost policy",
          );
        if (
          plan.commissionPercent !== c.config.protocol.commission_percent ||
          plan.slippageSteps !== c.config.protocol.slippage_steps ||
          plan.datasetVersion !== datasetVersion ||
          plan.engineVersion !== c.config.protocol.engine_version
        )
          throw new Error("Plan conflicts with frozen protocol");
        const fingerprint = semanticFingerprint(plan),
          existing = db
            .prepare(
              "SELECT id,state,campaign_id FROM arc_job WHERE fingerprint=? OR fingerprint LIKE ? ORDER BY rowid",
            )
            .all(fingerprint, `${fingerprint}:retry:%`);
        let authorization: { id: string } | undefined;
        if (existing.length) {
          // Reuse across campaigns requires independent reproducibility checks; never infer these from equal hashes alone.
          const own = existing.find((row) => row.campaign_id === campaignId);
          if (own) {
            jobs.push({ id: String(own.id), reused: true });
            continue;
          }
          const permit = db
            .prepare(
              "SELECT * FROM arc_retry_authorization WHERE canonical_fingerprint=? AND consumed_job IS NULL",
            )
            .get(fingerprint);
          if (!permit || existing.length !== 1 || existing[0]?.id !== permit.source_job)
            throw new Error(
              "Duplicate experiment in another campaign requires verified reuse or explicit prestart retry authorization",
            );
          if (budgetMembership(db, String(existing[0]!.campaign_id))?.groupId !== member?.groupId)
            throw Error("Prestart retry must retain its shared budget");
          const proof = prestartProof(db, String(permit.source_job));
          if (proof.proofHash !== permit.proof_hash)
            throw new Error("Prestart retry proof changed after authorization");
          authorization = { id: String(permit.id) };
        }
        const jobId = id("job");
        db.prepare("INSERT INTO arc_job VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(
          jobId,
          campaignId,
          plan.hypothesisId,
          authorization ? `${fingerprint}:retry:${authorization.id}` : fingerprint,
          "QUEUED",
          plan.estimatedPasses,
          null,
          null,
          JSON.stringify(plan),
          null,
          null,
        );
        if (authorization) {
          db.prepare(
            "UPDATE arc_retry_authorization SET consumed_job=? WHERE id=? AND consumed_job IS NULL",
          ).run(jobId, authorization.id);
          decision(db, campaignId, {
            action: "EXPLICIT_PRESTART_RETRY",
            authorizationId: authorization.id,
            jobId,
          });
        }
        jobs.push({ id: jobId, reused: false });
      }
      db.prepare("UPDATE arc_campaign SET state='READY' WHERE id=?").run(campaignId);
      decision(db, campaignId, { action: "PLAN_SAVED", jobs });
      return jobs;
    }),
  );
}
export async function campaignStatus(runs: string, campaignId: string) {
  return arcDb(runs, (db) =>
    arcTransaction(db, () => ({
      ...campaign(db, campaignId),
      sharedBudget: budgetMembership(db, campaignId),
      budget: { ...budget(db, campaignId), ...budgetRuntimeStatus(db, campaignId) },
      hypotheses: db
        .prepare("SELECT id,parent_id,generation,body FROM arc_hypothesis WHERE campaign_id=? ORDER BY rowid")
        .all(campaignId)
        .map((r) => ({
          id: String(r.id),
          parentId: r.parent_id,
          generation: r.generation,
          body: JSON.parse(String(r.body)) as unknown,
        })),
      jobs: db
        .prepare(
          "SELECT id,state,estimated_passes,actual_passes,experiment_id,error,result,body FROM arc_job WHERE campaign_id=? ORDER BY rowid",
        )
        .all(campaignId)
        .map(({ body, ...row }) => {
          const plan = arcPlan.parse(JSON.parse(String(body)));
          const finalWithoutArchive =
            typeof plan.execution.final_cohort === "string" && typeof row.experiment_id !== "string";
          return finalWithoutArchive ||
            (typeof row.experiment_id === "string" && !isFinalArtifactReadable(db, row.experiment_id))
            ? {
                ...row,
                result: null,
                error:
                  row.error === null ? null : "Restricted final operation; operator reconciliation required",
              }
            : row;
        }),
    })),
  );
}
export async function listCampaigns(runs: string) {
  return arcDb(runs, (db) =>
    db.prepare("SELECT id,state,outcome,created_at FROM arc_campaign ORDER BY created_at DESC").all(),
  );
}
export async function transitionCampaign(
  runs: string,
  campaignId: string,
  action: "start" | "pause" | "resume" | "cancel",
  resumeGuard?: (db: DatabaseSync) => void,
) {
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const c = campaign(db, campaignId);
      const next: Partial<Record<State, State>> =
        action === "start"
          ? { READY: "RUNNING" }
          : action === "pause"
            ? { RUNNING: "PAUSING", READY: "PAUSED" }
            : action === "resume"
              ? { PAUSED: "RUNNING" }
              : {
                  DRAFT: "CANCELLED",
                  PLANNING: "CANCELLED",
                  READY: "CANCELLED",
                  PAUSED: "CANCELLED",
                  RUNNING: "CANCELLED",
                  PAUSING: "CANCELLED",
                  BUDGET_EXHAUSTED: "CANCELLED",
                };
      if (!next[c.state]) throw new Error(`Invalid ${action} from ${c.state}`);
      if (
        (action === "resume" || action === "start") &&
        (hasPendingLlm(db, campaignId) ||
          db
            .prepare("SELECT id FROM arc_job WHERE campaign_id=? AND state IN ('RUNNING','UNCERTAIN')")
            .get(campaignId))
      )
        throw new Error("Reconcile external operations before resuming");
      if (resumeGuard) {
        if (action !== "resume") throw Error("Recovery evidence guard is only valid for resume");
        resumeGuard(db);
      }
      db.prepare("UPDATE arc_campaign SET state=?, started_at=COALESCE(started_at,?) WHERE id=?").run(
        next[c.state]!,
        new Date().toISOString(),
        campaignId,
      );
      if (action === "cancel") {
        db.prepare(`DELETE FROM arc_budget_final_commitment WHERE job_id IN
          (SELECT id FROM arc_job WHERE campaign_id=? AND state='QUEUED')`).run(campaignId);
      }
      decision(db, campaignId, { action, previous: c.state });
    }),
  );
  return campaignStatus(runs, campaignId);
}

function completeSettledCampaign(db: DatabaseSync, campaignId: string) {
  const hasVerdict = (verdict: string) =>
    db
      .prepare("SELECT 1 FROM arc_job WHERE campaign_id=? AND json_extract(result,'$.verdict')=?")
      .get(campaignId, verdict);
  const outcome = hasVerdict("ACCEPT")
    ? "ACCEPTED_CANDIDATES_FOUND"
    : hasVerdict("INVALID_EXPERIMENT")
      ? "VALIDATION_UNAVAILABLE"
      : "NO_ACCEPTED_CANDIDATES";
  db.prepare("UPDATE arc_campaign SET state='COMPLETED',outcome=? WHERE id=?").run(outcome, campaignId);
}

/** Sequential durable dispatch. A crash preserves reservation and lock until external reconciliation. */
export async function runCampaign(
  runs: string,
  campaignId: string,
  execute: ArcExecutor,
  policy?: (job: ArcJob) => Promise<void>,
) {
  let current = await campaignStatus(runs, campaignId);
  if (current.state === "READY") await transitionCampaign(runs, campaignId, "start");
  for (;;) {
    const job = await arcDb(runs, (db) =>
      arcTransaction(db, () => {
        const c = campaign(db, campaignId);
        if (c.state === "PAUSING") {
          db.prepare("UPDATE arc_campaign SET state='PAUSED' WHERE id=?").run(campaignId);
          return null;
        }
        if (c.state !== "RUNNING") return null;
        if (
          c.config.budget.localWorkerLimits &&
          (process.platform !== "win32" || !isolatedExecutors.has(execute))
        )
          throw Error("Configured local worker quotas require an owned Windows Job Object executor");
        if (!c.config.budget.localWorkerLimits && isolatedExecutors.has(execute))
          throw Error("Local worker quota configuration required");
        const used = budget(db, campaignId);
        const limits = c.config.budget.stagePassLimits;
        const queued = db
          .prepare("SELECT * FROM arc_job WHERE campaign_id=? AND state='QUEUED' ORDER BY rowid")
          .all(campaignId);
        const group = groupForCampaign(db, campaignId);
        const groupNative = group ? budget(db, group.id, true, campaignId) : null;
        const affordable = (plan: ArcPlan) =>
          fitsNativeBudget(used, plan, c.config.budget) &&
          (!group || !groupNative || fitsNativeBudget(groupNative, plan, group.budget));
        const row =
          limits || c.config.budget.independentReserve || group
            ? queued.find((entry) => affordable(arcPlan.parse(JSON.parse(String(entry.body)))))
            : queued[0];
        if (!row) {
          const pending = db
            .prepare("SELECT id FROM arc_job WHERE campaign_id=? AND state IN ('RUNNING','UNCERTAIN')")
            .get(campaignId);
          if (pending || hasPendingLlm(db, campaignId)) throw new Error("Reconciliation required");
          if (queued.length) {
            markBudgetExhausted(db, campaignId, "NATIVE_STAGE_OR_AGGREGATE_LIMIT");
            return null;
          }
          completeSettledCampaign(db, campaignId);
          return null;
        }
        const plan = arcPlan.parse(JSON.parse(String(row.body))),
          reserved = Number(row.estimated_passes);
        assertNativeBenchmarkPlanRegistration(db, campaignId, plan);
        if (
          reserved !== plan.estimatedPasses ||
          !affordable(plan) ||
          (group && (group.failure || Date.now() >= Date.parse(group.deadlineUtc))) ||
          Date.now() >= campaignDeadline(Date.parse(c.startedAt!), c.config.budget)
        ) {
          markBudgetExhausted(db, campaignId, "NATIVE_PASS_RUN_ITERATION_OR_WALL_LIMIT");
          return null;
        }
        if (
          group?.member.role === "final" &&
          !db
            .prepare("SELECT 1 FROM arc_budget_final_commitment WHERE job_id=? AND group_id=?")
            .get(String(row.id), group.id)
        )
          throw Error("Shared final dispatch requires an authorized cohort budget commitment");
        assertNativeRuntimeCapacity(db, campaignId);
        if (db.prepare("SELECT job_id FROM arc_resource WHERE name='osengine'").get())
          throw new Error("OsEngine is reserved by another ARC job");
        db.prepare("INSERT INTO arc_resource VALUES('osengine',?)").run(String(row.id));
        db.prepare(
          "INSERT INTO arc_ledger(campaign_id,job_id,reserved_passes,created_at) VALUES(?,?,?,?)",
        ).run(campaignId, String(row.id), reserved, new Date().toISOString());
        db.prepare("DELETE FROM arc_budget_final_commitment WHERE job_id=?").run(String(row.id));
        db.prepare("UPDATE arc_job SET state='RUNNING' WHERE id=?").run(String(row.id));
        return { id: String(row.id), campaignId, plan };
      }),
    );
    if (!job) break;
    try {
      const cohort = job.plan.execution.final_cohort,
        candidate = job.plan.execution.final_candidate;
      const result = await withRuntimeGuard(runs, campaignId, job.id, "native", async (context) => {
        const { signal } = context;
        const guardedJob = { ...job, ...context };
        await policy?.(guardedJob);
        signal.throwIfAborted();
        if (typeof cohort === "string" && typeof candidate === "string") {
          const claim = await prepareFinalCandidate(runs, cohort, candidate, job.id);
          signal.throwIfAborted();
          if (claim.execute === false)
            throw new Error(
              "Completed final operation requires settlement reconciliation, never native replay",
            );
          return withFinalEvidenceAccess(cohort, () => execute(guardedJob));
        }
        await recordDataExposure(runs, {
          campaign: campaignId,
          actor: "arc-executor",
          instrument: job.plan.ticker,
          from: job.plan.from,
          to: job.plan.to,
          purpose:
            job.plan.kind === "validation" || job.plan.kind === "development_backtest"
              ? "DEVELOPMENT"
              : "DISCOVERY",
          evidence: job.id,
        });
        signal.throwIfAborted();
        return execute(guardedJob);
      });
      if (typeof cohort === "string" && typeof candidate === "string") {
        await completeFinalCandidate(runs, cohort, candidate, job.id, result.experimentId);
      }
      await settleJob(runs, job.id, result);
    } catch (error) {
      const notDispatched = error instanceof GuardInterrupted && !error.dispatched;
      if (
        !notDispatched &&
        typeof job.plan.execution.final_cohort === "string" &&
        typeof job.plan.execution.final_candidate === "string"
      )
        await failFinalCandidate(
          runs,
          job.plan.execution.final_cohort,
          job.plan.execution.final_candidate,
          job.id,
          error instanceof Error ? error.message : String(error),
        ).catch(() => {});
      await arcDb(runs, (db) =>
        arcTransaction(db, () => {
          if (notDispatched) {
            const updated = db
              .prepare(
                "UPDATE arc_job SET state='NOT_DISPATCHED',actual_passes=0,error=? WHERE id=? AND state IN ('RUNNING','UNCERTAIN')",
              )
              .run(error.message, job.id);
            if (updated.changes) {
              db.prepare("UPDATE arc_ledger SET actual_passes=0 WHERE job_id=?").run(job.id);
              db.prepare("DELETE FROM arc_resource WHERE job_id=?").run(job.id);
              decision(db, campaignId, {
                action: "NATIVE_NOT_DISPATCHED",
                jobId: job.id,
                reason: error.message,
              });
            }
          } else
            db.prepare(
              "UPDATE arc_job SET state='UNCERTAIN',error=? WHERE id=? AND state IN ('RUNNING','UNCERTAIN')",
            ).run(error instanceof Error ? error.message : String(error), job.id);
          db.prepare(
            "UPDATE arc_campaign SET state='PAUSED',outcome='VALIDATION_UNAVAILABLE' WHERE id=? AND state IN ('RUNNING','PAUSING')",
          ).run(campaignId);
        }),
      );
      break;
    }
  }
  current = await campaignStatus(runs, campaignId);
  return current;
}
async function settleJob(runs: string, jobId: string, result: ArcExecutionResult) {
  const compound = await arcDb(runs, (db) => {
    const row = db.prepare("SELECT body FROM arc_job WHERE id=?").get(jobId);
    return row ? arcPlan.parse(JSON.parse(String(row.body))) : null;
  });
  if (compound?.kind === "generation_cycle") {
    if (!result.workflowId) throw Error("Generation cycle settlement requires archived workflow ID");
    const { reconcileArcGenerationCycle } = await import("./arc-generation-cycle.js");
    const measured = await reconcileArcGenerationCycle(runs, compound, result.workflowId, jobId);
    if (arcFingerprint(measured) !== arcFingerprint(result))
      throw Error("Generation cycle settlement differs from archived usage");
  }
  if (
    !Number.isSafeInteger(result.actualPasses) ||
    result.actualPasses < 0 ||
    (result.actualInvocations !== undefined &&
      (!Number.isSafeInteger(result.actualInvocations) ||
        result.actualInvocations < 0 ||
        (result.actualPasses > 0 && result.actualInvocations === 0))) ||
    !/^(ta|opt|val|alloc)_[0-9a-f]{32}$/.test(result.experimentId)
  )
    throw new Error("Executor must return archive ID and actual pass count");
  if (result.verdict === "ACCEPT")
    throw new Error(
      "ARC ACCEPT promotion requires the separate independent statistical and sealed holdout gate",
    );
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const row = db
        .prepare("SELECT campaign_id,estimated_passes,state,result,body FROM arc_job WHERE id=?")
        .get(jobId);
      if (!row) throw new Error("Job is not pending settlement");
      if (row.state === "COMPLETED") {
        if (arcFingerprint(JSON.parse(String(row.result))) !== arcFingerprint(result))
          throw new Error("Conflicting native settlement");
        return;
      }
      if (row.state !== "RUNNING" && row.state !== "UNCERTAIN")
        throw new Error("Job is not pending settlement");
      db.prepare(
        "UPDATE arc_job SET state='COMPLETED',actual_passes=?,experiment_id=?,result=?,error=NULL WHERE id=?",
      ).run(result.actualPasses, result.experimentId, JSON.stringify(result), jobId);
      db.prepare("UPDATE arc_ledger SET actual_passes=? WHERE job_id=?").run(result.actualPasses, jobId);
      db.prepare("DELETE FROM arc_resource WHERE job_id=?").run(jobId);
      if (
        result.actualPasses > Number(row.estimated_passes) ||
        (result.actualInvocations !== undefined &&
          result.actualInvocations > nativeInvocationBound(arcPlan.parse(JSON.parse(String(row.body)))))
      ) {
        db.prepare(
          "UPDATE arc_campaign SET state='FAILED',outcome='INCONCLUSIVE' WHERE id=? AND state!='CANCELLED'",
        ).run(String(row.campaign_id));
        failBudgetGroup(db, String(row.campaign_id), "NATIVE_BUDGET_ESTIMATE_VIOLATION");
        decision(db, String(row.campaign_id), { action: "BUDGET_ESTIMATE_VIOLATION", jobId, result });
      }
    }),
  );
}
export async function recoverCampaign(
  runs: string,
  campaignId: string,
  reconcile: (job: ArcJob) => Promise<ArcExecutionResult | null>,
  options?: { completeIfSettled: boolean },
) {
  const pending = await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      campaign(db, campaignId);
      markOutstandingLlmUnknown(db, campaignId);
      return db
        .prepare(
          "SELECT id,body FROM arc_job WHERE campaign_id=? AND state IN ('RUNNING','UNCERTAIN') ORDER BY rowid",
        )
        .all(campaignId);
    }),
  );
  for (const row of pending) {
    const result = await reconcile({
      id: String(row.id),
      campaignId,
      plan: arcPlan.parse(JSON.parse(String(row.body))),
    });
    if (result) await settleJob(runs, String(row.id), result);
    else
      await arcDb(runs, (db) =>
        db.prepare("UPDATE arc_job SET state='UNCERTAIN' WHERE id=? AND state='RUNNING'").run(String(row.id)),
      );
  }
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      db.prepare("UPDATE arc_campaign SET state='PAUSED' WHERE id=? AND state IN ('RUNNING','PAUSING')").run(
        campaignId,
      );
      if (
        options?.completeIfSettled &&
        campaign(db, campaignId).state === "PAUSED" &&
        !hasPendingLlm(db, campaignId) &&
        db.prepare("SELECT 1 FROM arc_job WHERE campaign_id=? AND state='COMPLETED'").get(campaignId) &&
        !db.prepare("SELECT 1 FROM arc_job WHERE campaign_id=? AND state!='COMPLETED'").get(campaignId)
      ) {
        completeSettledCampaign(db, campaignId);
      }
    }),
  );
  return campaignStatus(runs, campaignId);
}
export async function campaignReport(
  runs: string,
  campaignId: string,
  format: "json" | "markdown" | "csv" = "json",
) {
  const state = await campaignStatus(runs, campaignId);
  const report = {
    ...state,
    limitations: [
      "No ACCEPT without independent statistical/holdout gates.",
      "LLM accounting covers only calls through the budgeted runtime; no real provider is enabled.",
      "Sealed holdout execution requires separate authorized validation integration.",
    ],
    researchOutcome: state.outcome as Outcome | null,
  };
  await arcDb(runs, (db) =>
    db
      .prepare("INSERT INTO arc_report(campaign_id,created_at,body) VALUES(?,?,?)")
      .run(campaignId, new Date().toISOString(), JSON.stringify(report)),
  );
  if (format === "json") return JSON.stringify(report, null, 2);
  if (format === "csv")
    return [
      "job,state,estimated_passes,actual_passes,experiment",
      ...state.jobs.map((j) =>
        [j.id, j.state, j.estimated_passes, j.actual_passes, j.experiment_id]
          .map((x) => `"${String(x ?? "").replaceAll('"', '""')}"`)
          .join(","),
      ),
    ].join("\n");
  return `# ${state.config.name}\n\n${state.config.request}\n\nState: ${state.state}\nOutcome: ${state.outcome ?? "pending"}\nProtocol: ${state.protocolHash}\nRuns: ${state.budget.runs}\nActual passes: ${state.budget.actualPasses}\nReserved passes: ${state.budget.reservedPasses}\nLLM requests: ${state.budget.llm.requests}\nLLM actual/reserved tokens: ${state.budget.llm.actualTokens}/${state.budget.llm.reservedTokens}\nLLM actual/reserved USD microcost: ${state.budget.llm.actualCostMicros}/${state.budget.llm.reservedCostMicros}\nLLM uncertain: ${state.budget.llm.uncertain}\n\n${report.limitations.join("\n")}\n`;
}
