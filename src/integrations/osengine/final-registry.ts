// SPDX-License-Identifier: Apache-2.0
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type ArcPlan, arcFingerprint, reserveSharedFinalQueue } from "./arc-core.js";
import { assertFinalBudgetLineage, budgetMembership } from "./arc-shared-budget.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import {
  canonicalInstrument,
  developmentDataAllowed,
  ensureExposureSchema,
  exposureOverlapDb,
  recordDataExposure,
} from "./data-exposure.js";
import { conditionalExecutionModel, NATIVE_MARKET_STRESS_MODEL } from "./execution-model.js";
import { finalBenchmarkPolicy } from "./final-benchmark.js";
import { finalTrialEvidence } from "./final-policy.js";
import { syntheticPsrDesign } from "./final-statistical-evidence.js";
import { reconstructV4Preparation } from "./final-v4-preparation.js";
import { v4Preparation } from "./final-v4-trust.js";

const sha = z.string().regex(/^sha256:[0-9a-f]{64}$/),
  identifier = z.string().min(1).max(120);
const instrument = z
  .string()
  .transform(canonicalInstrument)
  .pipe(z.string().regex(/^[A-Z0-9_.-]{1,32}$/));
const candidate = z.strictObject({
  id: identifier,
  development_run: z.string().regex(/^val_[0-9a-f]{32}$/),
  strategy_version: sha,
  parameters_hash: sha,
  ticker: instrument,
  timeframe: z.enum(["Day", "Hour1", "Min30"]),
  execution_hash: sha,
  payload_hash: sha,
});
export const finalProtocol = z
  .strictObject({
    version: z.literal("arc-final-protocol-v1"),
    campaign: identifier,
    lineage: z.array(identifier).min(1).max(1000),
    candidates: z.array(candidate).min(1).max(100),
    holdout: z.strictObject({
      instruments: z.array(instrument).min(1).max(100),
      from: z.iso.date(),
      to: z.iso.date(),
      dataset_hashes: z.record(z.string(), sha),
    }),
    criteria: z.record(z.string(), z.unknown()),
    budget: z.strictObject({
      max_native_passes: z.number().int().positive(),
      max_analysis_tasks: z.number().int().positive(),
    }),
    classification: z.enum(["TEST_ONLY", "RESEARCH"]),
    evidence_policy_version: z
      .enum(["arc-final-evidence-v2", "arc-final-evidence-v3", "arc-final-evidence-v4"])
      .optional(),
    benchmark_policy: finalBenchmarkPolicy.optional(),
    v4_preparation: v4Preparation.optional(),
    parameter_evidence_policy: z.literal("last-development-is-axis-step-v1").optional(),
    statistical_policy: z
      .strictObject({
        version: z.literal("arc-psr-global-trials-v1"),
        excess_return_reference: z.literal("ZERO_PER_PERIOD"),
        synthetic_control: syntheticPsrDesign.optional(),
      })
      .optional(),
    native_slippage_policy: z.literal(NATIVE_MARKET_STRESS_MODEL).optional(),
    conditional_execution_model: conditionalExecutionModel.optional(),
  })
  .superRefine((p, ctx) => {
    if (
      (p.evidence_policy_version && (!p.benchmark_policy || !p.parameter_evidence_policy)) ||
      (!p.evidence_policy_version && (p.benchmark_policy || p.parameter_evidence_policy))
    )
      ctx.addIssue({
        code: "custom",
        message: "Versioned benchmark and parameter evidence policies must be frozen together",
      });
    if (
      p.evidence_policy_version === "arc-final-evidence-v3" ||
      p.evidence_policy_version === "arc-final-evidence-v4"
        ? !p.statistical_policy || !p.native_slippage_policy
        : p.statistical_policy || p.native_slippage_policy
    )
      ctx.addIssue({
        code: "custom",
        message: "Statistical assumptions and native stress policies require a complete v3 or v4 freeze",
      });
    if (p.v4_preparation && p.evidence_policy_version !== "arc-final-evidence-v4")
      ctx.addIssue({ code: "custom", message: "V4 preparation must be frozen in v4 only" });
    if (p.conditional_execution_model && !p.native_slippage_policy)
      ctx.addIssue({ code: "custom", message: "Conditional execution requires a frozen native cost policy" });
    const control = p.statistical_policy?.synthetic_control;
    if (
      control &&
      (p.classification !== "TEST_ONLY" ||
        p.candidates.length !== 1 ||
        control.index >= control.design.trial_count)
    )
      ctx.addIssue({
        code: "custom",
        message: "A synthetic PSR control requires a single TEST_ONLY candidate and a declared trial index",
      });
    if (p.holdout.from >= p.holdout.to)
      ctx.addIssue({ code: "custom", message: "Final holdout interval must increase" });
    if (new Set(p.candidates.map((c) => c.id)).size !== p.candidates.length)
      ctx.addIssue({ code: "custom", message: "Duplicate final candidate ID" });
    if (new Set(p.candidates.map((c) => c.development_run)).size !== p.candidates.length)
      ctx.addIssue({
        code: "custom",
        message: "A development run cannot be entered twice as independent candidates",
      });
    const symbols = p.holdout.instruments,
      keys = Object.keys(p.holdout.dataset_hashes).map(canonicalInstrument);
    if (
      new Set(symbols).size !== symbols.length ||
      new Set(keys).size !== keys.length ||
      keys.length !== symbols.length ||
      symbols.some((s) => !keys.includes(s)) ||
      Object.keys(p.holdout.dataset_hashes).some((k) => k !== canonicalInstrument(k))
    )
      ctx.addIssue({
        code: "custom",
        message: "Unique canonical holdout instruments must exactly match dataset hash keys",
      });
    if (p.candidates.some((c) => !symbols.includes(c.ticker)))
      ctx.addIssue({ code: "custom", message: "Candidate instrument is outside holdout universe" });
    if (p.budget.max_native_passes < p.candidates.length || p.budget.max_analysis_tasks < p.candidates.length)
      ctx.addIssue({
        code: "custom",
        message: "Budget must cover the entire frozen cohort before first access",
      });
    if (new Set(p.lineage).size !== p.lineage.length)
      ctx.addIssue({ code: "custom", message: "Duplicate lineage identifiers" });
  });
export const finalProtocolInput = finalProtocol;
export type FinalProtocol = z.infer<typeof finalProtocol>;
const context = new AsyncLocalStorage<{ cohort: string }>();
export function withFinalEvidenceAccess<T>(cohort: string, fn: () => T): T {
  identifier.parse(cohort);
  return context.run({ cohort }, fn);
}
const table = (db: DatabaseSync, name: string) =>
  !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
function schema(db: DatabaseSync) {
  ensureExposureSchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS arc_final_cohort(id TEXT PRIMARY KEY,state TEXT NOT NULL,protocol_hash TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,authorized_at TEXT,consumed_at TEXT) STRICT;
 CREATE TABLE IF NOT EXISTS arc_final_candidate(cohort_id TEXT NOT NULL REFERENCES arc_final_cohort(id),candidate_id TEXT NOT NULL,job_id TEXT UNIQUE,state TEXT NOT NULL,experiment_id TEXT UNIQUE,created_at TEXT NOT NULL,completed_at TEXT,failure TEXT,PRIMARY KEY(cohort_id,candidate_id)) STRICT;
 CREATE TABLE IF NOT EXISTS arc_final_evidence(cohort_id TEXT NOT NULL REFERENCES arc_final_cohort(id),candidate_id TEXT,experiment_id TEXT UNIQUE NOT NULL,role TEXT NOT NULL,FOREIGN KEY(cohort_id,candidate_id) REFERENCES arc_final_candidate(cohort_id,candidate_id),PRIMARY KEY(cohort_id,experiment_id)) STRICT;`);
}
async function use<T>(runs: string, fn: (db: DatabaseSync) => T) {
  return arcDb(runs, (db) => {
    schema(db);
    return fn(db);
  });
}
function cohortDb(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT * FROM arc_final_cohort WHERE id=?").get(id);
  if (!row) throw Error("Unknown final cohort");
  const protocol = finalProtocol.parse(JSON.parse(String(row.body)));
  if (arcFingerprint(protocol) !== row.protocol_hash) throw Error("Frozen final protocol has changed");
  return {
    id: String(row.id),
    state: String(row.state),
    protocol_hash: String(row.protocol_hash),
    protocol,
    candidates: db
      .prepare("SELECT * FROM arc_final_candidate WHERE cohort_id=? ORDER BY candidate_id")
      .all(id),
  };
}
function archivedJson(db: DatabaseSync, run: string, name: string) {
  const file = db.prepare("SELECT sha256,body FROM artifact WHERE run_id=? AND name=?").get(run, name);
  if (
    !file ||
    typeof file.body !== "string" ||
    createHash("sha256").update(file.body).digest("hex") !== file.sha256
  )
    throw Error(`Missing or damaged final prerequisite artifact: ${name}`);
  return JSON.parse(file.body.replace(/^\uFEFF/, "")) as unknown;
}
function developmentArchiveAllowed(db: DatabaseSync, id: string) {
  if (
    db.prepare("SELECT 1 FROM arc_final_evidence WHERE experiment_id=?").get(id) ||
    db.prepare("SELECT 1 FROM arc_final_candidate WHERE experiment_id=?").get(id) ||
    !isFinalArtifactReadable(db, id)
  )
    return false;
  if (!table(db, "experiment")) return true;
  const row = db.prepare("SELECT instrument,from_date,to_date FROM experiment WHERE id=?").get(id);
  if (!row) return true; // Legacy unarchived input must still pass its parsed interval check.
  return (
    typeof row.from_date === "string" &&
    typeof row.to_date === "string" &&
    !exposureOverlapDb(db, String(row.instrument ?? "*"), row.from_date, row.to_date).some(
      (e) => e.purpose === "SEALED_FINAL",
    )
  );
}
/** Resolve calibration storage before consulting local artifacts. */
export async function checkDevelopmentArchive(runs: string, id: string) {
  return use(runs, (db) => {
    if (!developmentArchiveAllowed(db, id))
      throw Error("Protected final evidence cannot be used as a development prerequisite");
    return table(db, "experiment") && !!db.prepare("SELECT 1 FROM experiment WHERE id=?").get(id);
  });
}
function verifyDevelopment(db: DatabaseSync, c: z.infer<typeof candidate>, p: FinalProtocol) {
  if (!table(db, "experiment") || !table(db, "artifact"))
    throw Error("Archived development evidence is required");
  const row = db.prepare("SELECT * FROM experiment WHERE id=?").get(c.development_run);
  if (
    !row ||
    row.kind !== "validation" ||
    row.status !== "completed" ||
    row.strategy_version !== c.strategy_version ||
    canonicalInstrument(String(row.instrument)) !== c.ticker
  )
    throw Error("Development archive identity does not match frozen candidate");
  // A final worker may read its own final artifacts for assessment, but those
  // artifacts cannot supply selection evidence to a new development cohort.
  if (!developmentArchiveAllowed(db, c.development_run))
    throw Error("Protected final evidence cannot be used as a development prerequisite");
  if (typeof row.to_date !== "string" || row.to_date >= p.holdout.from)
    throw Error("Final holdout must follow all development observations");
  const summary = z
    .object({
      status: z.literal("completed"),
      ticker: z.string(),
      frozen: z.object({ fast: z.number().finite(), slow: z.number().finite() }),
    })
    .parse(archivedJson(db, c.development_run, "summary.json"));
  if (
    canonicalInstrument(summary.ticker) !== c.ticker ||
    `sha256:${arcFingerprint({ fast: summary.frozen.fast, slow: summary.frozen.slow })}` !== c.parameters_hash
  )
    throw Error("Frozen trading parameters differ from archived development selection");
  const provenance = z
    .object({ strategy_version: sha })
    .parse(archivedJson(db, c.development_run, "provenance.json"));
  if (provenance.strategy_version !== c.strategy_version)
    throw Error("Development source provenance mismatch");
  return row;
}
export async function freezeFinalCohort(
  runs: string,
  raw: unknown,
  onFrozen?: (db: DatabaseSync, id: string) => void,
) {
  const protocol = finalProtocol.parse(raw),
    protocol_hash = arcFingerprint(protocol);
  if (protocol.classification === "RESEARCH" && protocol.conditional_execution_model)
    throw Error(
      "Conditional candle execution is development-only until per-fill market evidence supports final admission",
    );
  return use(runs, (db) =>
    arcTransaction(db, () => {
      const campaign = db.prepare("SELECT config FROM arc_campaign WHERE id=?").get(protocol.campaign);
      if (!campaign) throw Error("Final cohort must belong to an existing campaign");
      const config = JSON.parse(String(campaign.config)) as { protocol?: Record<string, unknown> };
      const policy = config.protocol ?? {};
      if (policy.conditional_execution_model !== protocol.conditional_execution_model)
        throw Error("Final conditional execution model differs from the campaign protocol");
      if (protocol.evidence_policy_version) {
        const benchmark = String(policy.benchmark ?? "")
          .trim()
          .toUpperCase();
        if (
          (protocol.benchmark_policy?.kind === "CASH" && benchmark !== "CASH") ||
          (protocol.benchmark_policy?.kind === "BUY_AND_HOLD" &&
            benchmark !== "BUY_AND_HOLD" &&
            !protocol.candidates.every((c) => benchmark === `BUY_AND_HOLD:${c.ticker}`))
        )
          throw Error("Final benchmark differs from the frozen campaign reference");
        if (
          protocol.benchmark_policy?.kind === "BUY_AND_HOLD" &&
          protocol.benchmark_policy.commission_fraction !== Number(policy.commission_percent) / 100
        )
          throw Error("Final benchmark commission must match frozen native percent commission");
      }
      for (const [field, base, larger] of [
        ["min_trades", policy.min_closed_trades, true],
        ["min_closed_trades", policy.min_closed_trades, true],
        ["min_profit_factor", policy.min_profit_factor, true],
        ["max_drawdown_percent", policy.max_drawdown_percent, false],
      ] as const) {
        const requested = protocol.criteria[field];
        if (
          typeof requested === "number" &&
          typeof base === "number" &&
          (larger ? requested < base : requested > base)
        )
          throw Error("Final protocol cannot weaken frozen campaign thresholds");
      }
      const duplicate = db
        .prepare("SELECT id FROM arc_final_cohort WHERE protocol_hash=?")
        .get(protocol_hash);
      if (duplicate) {
        const c = cohortDb(db, String(duplicate.id));
        return { id: c.id, protocol_hash: c.protocol_hash, state: c.state };
      }
      assertFinalBudgetLineage(db, protocol);
      if (
        db
          .prepare("SELECT id FROM arc_final_cohort WHERE json_extract(body,'$.campaign')=?")
          .get(protocol.campaign)
      )
        throw Error(
          "Campaign already owns a frozen final cohort; a changed protocol requires a new campaign",
        );
      for (const c of protocol.candidates) verifyDevelopment(db, c, protocol);
      const id = `final_${randomUUID().replaceAll("-", "")}`,
        now = new Date().toISOString();
      db.prepare("INSERT INTO arc_final_cohort VALUES(?,?,?,?,?,NULL,NULL)").run(
        id,
        "FROZEN",
        protocol_hash,
        JSON.stringify(protocol),
        now,
      );
      for (const c of protocol.candidates)
        db.prepare("INSERT INTO arc_final_candidate VALUES(?,?,NULL,'PENDING',NULL,?,NULL,NULL)").run(
          id,
          c.id,
          now,
        );
      onFrozen?.(db, id);
      return { id, protocol_hash, state: "FROZEN" };
    }),
  );
}
export async function getFinalCohort(runs: string, id: string) {
  return use(runs, (db) => cohortDb(db, id));
}
/** Before the irreversible first access, report what the frozen protocol can actually certify.
 * This check never reads candidate outcomes or accepts a caller-provided proof of independence. */
function finalPreparationDb(db: DatabaseSync, cohort: ReturnType<typeof cohortDb>) {
  if (cohort.protocol.evidence_policy_version === "arc-final-evidence-v4") {
    const row = table(db, "arc_final_trial_snapshot")
      ? db.prepare("SELECT body,body_hash FROM arc_final_trial_snapshot WHERE cohort_id=?").get(cohort.id)
      : undefined;
    if (!row)
      return { status: "INSUFFICIENT_DATA" as const, reason_codes: ["V4_FROZEN_TRIAL_SNAPSHOT_UNAVAILABLE"] };
    const snapshot = JSON.parse(String(row.body)) as unknown;
    if (arcFingerprint(snapshot) !== row.body_hash) throw Error("Frozen trial snapshot changed");
    const { status, reason_codes } = reconstructV4Preparation(cohort.protocol, snapshot);
    // A readiness display may describe verified test fixtures, never enable production.
    return {
      status:
        status === "READY" && cohort.protocol.classification === "TEST_ONLY"
          ? ("TEST_ONLY" as const)
          : status,
      reason_codes,
    };
  }
  if (cohort.protocol.classification === "TEST_ONLY")
    return { status: "TEST_ONLY" as const, reason_codes: [] as string[] };
  const reasons: string[] = [];
  if (cohort.protocol.evidence_policy_version !== "arc-final-evidence-v3")
    reasons.push("VERSIONED_STATISTICAL_EVIDENCE_REQUIRED");
  // The currently supported PSR policy only certifies a reproduced synthetic sampling
  // design. An independently approved real sampling/dependence methodology must be
  // added in a new version; sample ACF and a protocol label alone cannot replace it.
  reasons.push("VERIFIABLE_REAL_SAMPLING_DESIGN_UNAVAILABLE");
  const row = table(db, "arc_final_trial_snapshot")
    ? db.prepare("SELECT body,body_hash FROM arc_final_trial_snapshot WHERE cohort_id=?").get(cohort.id)
    : undefined;
  if (!row) reasons.push("GLOBAL_TRIAL_SNAPSHOT_UNAVAILABLE");
  else {
    const snapshot = JSON.parse(String(row.body)) as unknown;
    if (arcFingerprint(snapshot) !== row.body_hash) throw Error("Frozen trial snapshot changed");
    const parsed = z
      .object({
        version: z.literal(3),
        evidence: finalTrialEvidence.nullable(),
        diagnostics: z.object({ classification: z.string(), registry_snapshot_hash: z.string() }),
      })
      .safeParse(snapshot);
    if (
      !parsed.success ||
      parsed.data.diagnostics.classification !== "RESEARCH" ||
      !parsed.data.evidence ||
      parsed.data.evidence.registry_snapshot_hash !== parsed.data.diagnostics.registry_snapshot_hash ||
      !parsed.data.evidence.scope_complete ||
      parsed.data.evidence.confidence !== "VERIFIED" ||
      parsed.data.evidence.method !== "VALIDATED_INDEPENDENCE_DESIGN" ||
      !parsed.data.evidence.independence_evidence_ref ||
      parsed.data.evidence.effective_independent_trials === null ||
      parsed.data.evidence.sharpe_variance === null
    )
      reasons.push("VERIFIED_GLOBAL_TRIAL_SCOPE_AND_INDEPENDENCE_UNAVAILABLE");
  }
  return { status: "INSUFFICIENT_DATA" as const, reason_codes: reasons };
}
export async function finalPreparation(runs: string, id: string) {
  return use(runs, (db) => finalPreparationDb(db, cohortDb(db, id)));
}
export async function authorizeFinalCohort(runs: string, id: string, expectedHash: string) {
  return use(runs, (db) =>
    arcTransaction(db, () => {
      const c = cohortDb(db, id);
      if (c.protocol_hash !== expectedHash) throw Error("Explicit final authorization hash mismatch");
      if (c.state !== "FROZEN") throw Error("Final cohort is already authorized, consumed or uncertain");
      if (
        c.protocol.classification === "RESEARCH" &&
        c.protocol.budget.max_native_passes < 3 * c.protocol.candidates.length
      )
        throw Error(
          "Research final cohort budget must cover all three native validation stress scenarios per candidate",
        );
      assertFinalBudgetLineage(db, c.protocol);
      const readiness = finalPreparationDb(db, c);
      if (readiness.status === "INSUFFICIENT_DATA")
        throw Error("Holdout retained: " + readiness.reason_codes.join(", "));
      for (const candidate of c.protocol.candidates) verifyDevelopment(db, candidate, c.protocol);
      for (const symbol of c.protocol.holdout.instruments) {
        if (exposureOverlapDb(db, symbol, c.protocol.holdout.from, c.protocol.holdout.to).length)
          throw Error("Holdout is already observed or reserved globally");
        if (
          table(db, "experiment") &&
          db
            .prepare("SELECT instrument FROM experiment WHERE from_date<=? AND to_date>=?")
            .all(c.protocol.holdout.to, c.protocol.holdout.from)
            .some(
              (r) =>
                r.instrument === null ||
                canonicalInstrument(String(r.instrument)) === "*" ||
                canonicalInstrument(String(r.instrument)) === symbol,
            )
        )
          throw Error("Archived observations prevent independent final authorization");
      }
      reserveSharedFinalQueue(
        db,
        c.protocol.campaign,
        id,
        c.protocol.candidates.map((candidate) => candidate.id),
      );
      const now = new Date().toISOString();
      for (const symbol of c.protocol.holdout.instruments)
        db.prepare("INSERT INTO arc_data_exposure VALUES(?,?,?,?,?,?,?,?)").run(
          c.protocol.campaign,
          "independent-final-worker",
          symbol,
          c.protocol.holdout.from,
          c.protocol.holdout.to,
          "SEALED_FINAL",
          id,
          now,
        );
      db.prepare("UPDATE arc_final_cohort SET state='AUTHORIZED',authorized_at=? WHERE id=?").run(now, id);
      return { id, state: "AUTHORIZED", protocol_hash: c.protocol_hash };
    }),
  );
}
export function assertFinalPlanDb(
  db: DatabaseSync,
  plan: ArcPlan,
  phase: "planning" | "dispatch" = "dispatch",
) {
  const id = plan.execution.final_cohort,
    candidateId = plan.execution.final_candidate;
  if (typeof id !== "string" || typeof candidateId !== "string")
    throw Error("Final cohort and candidate references are required");
  if (!table(db, "arc_final_cohort")) throw Error("Final cohort registry is unavailable");
  const c = cohortDb(db, id),
    candidate = c.protocol.candidates.find((v) => v.id === candidateId);
  if (
    !candidate ||
    !["FROZEN", "AUTHORIZED"].includes(c.state) ||
    (phase === "dispatch" && c.state !== "AUTHORIZED")
  )
    throw Error("Final plan is not authorized in this cohort state");
  assertFinalBudgetLineage(db, c.protocol);
  if (
    !["backtest", "validation"].includes(plan.kind) ||
    plan.estimatedPasses !== (plan.kind === "validation" ? 3 : 1) ||
    plan.strategyVersion !== candidate.strategy_version ||
    plan.ticker !== candidate.ticker ||
    plan.timeframe !== candidate.timeframe ||
    plan.from !== c.protocol.holdout.from ||
    plan.to !== c.protocol.holdout.to ||
    plan.datasetVersion !== c.protocol.holdout.dataset_hashes[candidate.ticker]
  )
    throw Error("Final plan differs from frozen candidate/data identity");
  const { final_cohort: _cohort, final_candidate: _candidate, ...execution } = plan.execution;
  const parameters =
    plan.kind === "validation" ? { fast: plan.parameters.fast, slow: plan.parameters.slow } : plan.parameters;
  if (
    (c.protocol.evidence_policy_version === "arc-final-evidence-v3" ||
      c.protocol.evidence_policy_version === "arc-final-evidence-v4") &&
    plan.payload.native_slippage_policy !== c.protocol.native_slippage_policy
  )
    throw Error("Final plan does not request the frozen native slippage policy");
  if (
    plan.payload.conditional_execution_model !== c.protocol.conditional_execution_model ||
    execution.conditional_execution_model !== c.protocol.conditional_execution_model
  )
    throw Error("Final plan differs from frozen conditional execution model");
  if (
    `sha256:${arcFingerprint(parameters)}` !== candidate.parameters_hash ||
    `sha256:${arcFingerprint(execution)}` !== candidate.execution_hash ||
    `sha256:${arcFingerprint(plan.payload)}` !== candidate.payload_hash
  )
    throw Error("Final parameters, execution or payload hash differs from frozen protocol");
  const campaign = db.prepare("SELECT config FROM arc_campaign WHERE id=?").get(c.protocol.campaign);
  const config = campaign
    ? (JSON.parse(String(campaign.config)) as {
        protocol?: { engine_version?: unknown; commission_percent?: unknown; slippage_steps?: unknown };
      })
    : null;
  if (
    !config ||
    plan.engineVersion !== config.protocol?.engine_version ||
    plan.commissionPercent !== config.protocol.commission_percent ||
    plan.slippageSteps !== config.protocol.slippage_steps
  )
    throw Error("Final native engine or costs differ from frozen campaign");
  return { cohort: id, candidate: candidateId, classification: c.protocol.classification };
}
export async function prepareFinalCandidate(
  runs: string,
  cohort: string,
  candidateId: string,
  jobId: string,
) {
  identifier.parse(jobId);
  return use(runs, (db) =>
    arcTransaction(db, () => {
      const c = cohortDb(db, cohort),
        candidate = c.protocol.candidates.find((p) => p.id === candidateId),
        row = c.candidates.find((r) => r.candidate_id === candidateId);
      if (c.state !== "AUTHORIZED" || !candidate || !row) throw Error("Final candidate is not authorized");
      if (row.state === "COMPLETED" && row.job_id === jobId)
        return { state: "COMPLETED", experiment_id: row.experiment_id, execute: false };
      if (row.state !== "PENDING")
        throw Error("Final candidate already claimed or uncertain; no automatic rerun");
      verifyDevelopment(db, candidate, c.protocol);
      const job = db
        .prepare("SELECT body FROM arc_job WHERE id=? AND campaign_id=?")
        .get(jobId, c.protocol.campaign);
      if (!job) throw Error("Final candidate requires its planned existing ARC job");
      const plan = JSON.parse(String(job.body)) as ArcPlan;
      if (
        budgetMembership(db, c.protocol.campaign) &&
        (plan.execution.final_cohort !== cohort ||
          plan.execution.final_candidate !== candidateId ||
          !db
            .prepare(`SELECT 1 FROM arc_job j JOIN arc_ledger l ON l.job_id=j.id
          JOIN arc_resource r ON r.job_id=j.id AND r.name='osengine' JOIN arc_campaign c ON c.id=j.campaign_id
          WHERE j.id=? AND j.state='RUNNING' AND c.state IN ('RUNNING','PAUSING') AND l.actual_passes IS NULL`)
            .get(jobId))
      )
        throw Error("Shared final claim requires the active ARC dispatch reservation");
      assertFinalPlanDb(db, plan);
      const claimed = c.candidates
        .filter((row) => row.job_id !== null)
        .reduce((sum, row) => {
          const existing = db
            .prepare("SELECT estimated_passes FROM arc_job WHERE id=?")
            .get(String(row.job_id));
          if (!existing) throw Error("Final candidate job budget evidence is missing");
          return sum + Number(existing.estimated_passes);
        }, 0);
      const pending = c.candidates.filter(
        (row) => row.state === "PENDING" && row.candidate_id !== candidateId,
      ).length;
      if (
        claimed + plan.estimatedPasses + pending * (c.protocol.classification === "RESEARCH" ? 3 : 1) >
        c.protocol.budget.max_native_passes
      )
        throw Error("Frozen final cohort budget cannot cover remaining candidates");
      db.prepare(
        "UPDATE arc_final_candidate SET job_id=?,state='RUNNING' WHERE cohort_id=? AND candidate_id=? AND state='PENDING'",
      ).run(jobId, cohort, candidateId);
      return { state: "RUNNING", execute: true };
    }),
  );
}
export async function completeFinalCandidate(
  runs: string,
  cohort: string,
  candidateId: string,
  jobId: string,
  experimentId: string,
) {
  return use(runs, (db) =>
    arcTransaction(db, () => {
      const c = cohortDb(db, cohort),
        row = c.candidates.find((r) => r.candidate_id === candidateId),
        candidate = c.protocol.candidates.find((p) => p.id === candidateId);
      if (!row || !candidate || row.job_id !== jobId)
        throw Error("Final completion job does not match claimed candidate");
      if (row.state === "COMPLETED" && row.experiment_id === experimentId)
        return { state: c.state, experiment_id: experimentId };
      if (!["RUNNING", "UNCERTAIN"].includes(String(row.state)))
        throw Error("Final candidate is not awaiting reconciliation");
      const archived = db.prepare("SELECT * FROM experiment WHERE id=?").get(experimentId);
      const verifyRun = (id: string) => {
        const run = db.prepare("SELECT * FROM experiment WHERE id=?").get(id);
        if (
          !run ||
          !["backtest", "validation"].includes(String(run.kind)) ||
          run.status !== "completed" ||
          run.strategy_version !== candidate.strategy_version ||
          canonicalInstrument(String(run.instrument)) !== candidate.ticker ||
          run.from_date !== c.protocol.holdout.from ||
          run.to_date !== c.protocol.holdout.to
        )
          throw Error("Final completion requires the matching completed native archive");
        const dataset = db
          .prepare(
            "SELECT d.fingerprint FROM experiment_dataset ed JOIN dataset d ON d.id=ed.dataset_id WHERE ed.experiment_id=?",
          )
          .all(id);
        if (
          !dataset.some(
            (d) =>
              `sha256:${String(d.fingerprint).replace(/^sha256:/, "")}` ===
              c.protocol.holdout.dataset_hashes[candidate.ticker],
          )
        )
          throw Error("Final native archive dataset hash differs");
      };
      verifyRun(experimentId);
      const evidence = [{ id: experimentId, role: "candidate_result" }];
      if (archived?.kind === "validation") {
        const summary = z
          .object({
            scenarios: z
              .array(
                z.object({
                  name: z.enum(["base", "higher_commission", "higher_slippage"]),
                  status: z.literal("completed"),
                  run: z.string().regex(/^ta_[0-9a-f]{32}$/),
                }),
              )
              .length(3),
          })
          .parse(archivedJson(db, experimentId, "summary.json"));
        if (
          new Set(summary.scenarios.map((s) => s.name)).size !== 3 ||
          new Set(summary.scenarios.map((s) => s.run)).size !== 3
        )
          throw Error("Final native stress scenario coverage is ambiguous");
        for (const scenario of summary.scenarios) {
          verifyRun(scenario.run);
          evidence.push({ id: scenario.run, role: scenario.name });
        }
      }
      for (const item of evidence) {
        const existing = db
          .prepare("SELECT cohort_id,candidate_id FROM arc_final_evidence WHERE experiment_id=?")
          .get(item.id);
        if (
          existing &&
          (existing.cohort_id !== cohort ||
            (existing.candidate_id !== null && existing.candidate_id !== candidateId))
        )
          throw Error("Final evidence is already owned by another cohort/candidate");
        if (!existing)
          db.prepare("INSERT INTO arc_final_evidence VALUES(?,?,?,?)").run(
            cohort,
            candidateId,
            item.id,
            item.role,
          );
      }
      db.prepare(
        "UPDATE arc_final_candidate SET state='COMPLETED',experiment_id=?,completed_at=? WHERE cohort_id=? AND candidate_id=?",
      ).run(experimentId, new Date().toISOString(), cohort, candidateId);
      const pending = db
        .prepare("SELECT state FROM arc_final_candidate WHERE cohort_id=? AND state!='COMPLETED'")
        .all(cohort);
      const next = pending.length
        ? pending.some((p) => p.state === "UNCERTAIN")
          ? "UNCERTAIN"
          : "AUTHORIZED"
        : "CONSUMED";
      db.prepare("UPDATE arc_final_cohort SET state=?,consumed_at=? WHERE id=?").run(
        next,
        next === "CONSUMED" ? new Date().toISOString() : null,
        cohort,
      );
      return { state: next, experiment_id: experimentId };
    }),
  );
}
export async function failFinalCandidate(
  runs: string,
  cohort: string,
  candidateId: string,
  jobId: string,
  reason: string,
) {
  return use(runs, (db) =>
    arcTransaction(db, () => {
      const row = db
        .prepare("SELECT state,job_id FROM arc_final_candidate WHERE cohort_id=? AND candidate_id=?")
        .get(cohort, candidateId);
      if (!row || row.job_id !== jobId || !["RUNNING", "UNCERTAIN"].includes(String(row.state)))
        throw Error("Only a claimed final operation can become uncertain");
      db.prepare(
        "UPDATE arc_final_candidate SET state='UNCERTAIN',failure=? WHERE cohort_id=? AND candidate_id=?",
      ).run(reason, cohort, candidateId);
      db.prepare("UPDATE arc_final_cohort SET state='UNCERTAIN' WHERE id=?").run(cohort);
      return { state: "UNCERTAIN" };
    }),
  );
}
/** Default archive access never exposes a final run, including the pre-link archive race. */
export function isFinalArtifactReadable(db: DatabaseSync, id: string) {
  const hasCandidates = table(db, "arc_final_candidate");
  const scope = context.getStore()?.cohort;
  const active = hasCandidates
    ? db
        .prepare("SELECT DISTINCT cohort_id FROM arc_final_candidate WHERE state IN ('RUNNING','UNCERTAIN')")
        .all()
    : [];
  if (active.some((row) => row.cohort_id !== scope)) return false;
  const linked = table(db, "arc_final_evidence")
    ? db.prepare("SELECT cohort_id FROM arc_final_evidence WHERE experiment_id=?").get(id)
    : hasCandidates
      ? db.prepare("SELECT cohort_id FROM arc_final_candidate WHERE experiment_id=?").get(id)
      : undefined;
  if (linked) return linked.cohort_id === scope;
  if (table(db, "experiment") && table(db, "arc_data_exposure")) {
    const experiment = db.prepare("SELECT instrument,from_date,to_date FROM experiment WHERE id=?").get(id);
    if (experiment && typeof experiment.from_date === "string" && typeof experiment.to_date === "string") {
      const reserved = exposureOverlapDb(
        db,
        String(experiment.instrument ?? "*"),
        experiment.from_date,
        experiment.to_date,
      ).filter((row) => row.purpose === "SEALED_FINAL");
      if (reserved.some((row) => row.evidence !== scope)) return false;
    }
  }
  return true;
}
export function assertFinalArtifactReadable(db: DatabaseSync, id: string) {
  if (!isFinalArtifactReadable(db, id))
    throw Error("Sealed final evidence is restricted to its independent validation worker");
}
/** Raw native data access cannot bypass the registry through a standalone tester/optimizer command. */
export async function assertFinalDataAccess(
  runs: string,
  instrument: string,
  from: string,
  to: string,
): Promise<void> {
  const symbol = canonicalInstrument(instrument);
  z.string()
    .regex(/^[A-Z0-9:*_.-]{1,32}$/)
    .parse(symbol);
  z.iso.date().parse(from);
  z.iso.date().parse(to);
  if (from > to) throw Error("Reversed data access interval");
  const scope = context.getStore()?.cohort;
  if (!scope) {
    if (await developmentDataAllowed(runs, symbol, from, to)) return;
    throw Error("Sealed final market data requires its independent execution worker");
  }
  await use(runs, (db) => {
    const c = cohortDb(db, scope),
      reserved = exposureOverlapDb(db, symbol, from, to).filter((row) => row.purpose === "SEALED_FINAL");
    if (
      c.state !== "AUTHORIZED" ||
      !c.candidates.some((row) => row.state === "RUNNING") ||
      !c.protocol.holdout.instruments.includes(symbol) ||
      from < c.protocol.holdout.from ||
      to > c.protocol.holdout.to ||
      !reserved.some(
        (row) => row.evidence === scope && String(row.from_date) <= from && String(row.to_date) >= to,
      ) ||
      reserved.some((row) => row.evidence !== scope)
    )
      throw Error("Raw final access is outside the authorized in-flight cohort window or instrument");
  });
}
/** Reserve possible historical observation atomically immediately before native dispatch.
 * An actual in-flight final worker reads only its already authorized interval; it never
 * creates development exposure. The ordinary path cannot race final authorization. */
export async function claimHistoricalDataAccess(
  runs: string,
  instrument: string,
  from: string,
  to: string,
  actor: string,
) {
  const symbol = canonicalInstrument(instrument);
  if (context.getStore()?.cohort) {
    await assertFinalDataAccess(runs, symbol, from, to);
    return { scope: "SEALED_FINAL" as const };
  }
  await recordDataExposure(runs, {
    campaign: "native-historical-read",
    actor,
    instrument: symbol,
    from,
    to,
    purpose: "DEVELOPMENT",
    evidence: "native-read-before-dispatch",
  });
  return { scope: "DEVELOPMENT" as const };
}
/** Called inside the archive transaction before callbacks can read a newly archived final-derived run. */
export function protectFinalDerivedArtifact(db: DatabaseSync, experimentId: string): void {
  const cohort = context.getStore()?.cohort;
  if (!cohort) return;
  schema(db);
  const c = cohortDb(db, cohort);
  if (!["AUTHORIZED", "CONSUMED", "UNCERTAIN"].includes(c.state))
    throw Error("Derived final evidence requires an authorized cohort context");
  const existing = db
    .prepare("SELECT cohort_id FROM arc_final_evidence WHERE experiment_id=?")
    .get(experimentId);
  if (existing) {
    if (existing.cohort_id !== cohort) throw Error("Final-derived archive already belongs to another cohort");
    return;
  }
  const active = c.candidates.filter((row) => row.state === "RUNNING" || row.state === "UNCERTAIN");
  db.prepare("INSERT INTO arc_final_evidence VALUES(?,?,?,?)").run(
    cohort,
    active.length === 1 ? String(active[0]!.candidate_id) : null,
    experimentId,
    "worker_derived",
  );
}
