// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  type ArcExecutor,
  arcFingerprint,
  arcPlan,
  campaignStatus,
  planCampaign,
  runCampaign,
  transitionCampaign,
} from "./arc-core.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { issueFinalAdmission, verifyTestOnlyAdmissionPath } from "./final-admission.js";
import { loadFinalEvidence } from "./final-evidence.js";
import { assessFinalEvidence, finalCriteria } from "./final-policy.js";
import {
  authorizeFinalCohort,
  finalPreparation,
  finalProtocol,
  freezeFinalCohort,
  getFinalCohort,
  withFinalEvidenceAccess,
} from "./final-registry.js";
import { deriveGlobalTrialSnapshot, deriveTrialEvidence, registerArchivedTrials } from "./final-trials.js";
import { readFinalV4MarketEvidence } from "./final-v4-source.js";
import { v4ProtocolCommitment } from "./final-v4-trust.js";

export const finalReference = z.strictObject({ cohort: z.string().min(1) });
const schema = `CREATE TABLE IF NOT EXISTS arc_final_trial_snapshot(cohort_id TEXT PRIMARY KEY,body TEXT NOT NULL,body_hash TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_final_assessment(cohort_id TEXT NOT NULL,candidate_id TEXT NOT NULL,validation_run TEXT NOT NULL,evidence_hash TEXT NOT NULL,assessment_hash TEXT NOT NULL,classification TEXT NOT NULL,body TEXT NOT NULL,PRIMARY KEY(cohort_id,candidate_id)) STRICT;`;
export async function hasFinalWorkflow(runs: string, campaign: string) {
  return arcDb(
    runs,
    (db) =>
      !!db.prepare("SELECT name FROM sqlite_master WHERE name='arc_final_cohort'").get() &&
      !!db.prepare("SELECT id FROM arc_final_cohort WHERE json_extract(body,'$.campaign')=?").get(campaign),
  );
}
/** Operator preparation returns commitments before opening the holdout.
 * Register historic attempts as freeze does to avoid unsigned changes. */
export async function prepareFinalV4Commitment(runs: string, campaign: string, raw: unknown) {
  const protocol = finalProtocol.parse(raw),
    current = await campaignStatus(runs, campaign);
  if (
    protocol.evidence_policy_version !== "arc-final-evidence-v4" ||
    protocol.v4_preparation ||
    protocol.campaign !== campaign ||
    current.state !== "DRAFT" ||
    (await hasFinalWorkflow(runs, campaign))
  )
    throw Error("V4 preparation requires an unsigned protocol for an empty DRAFT campaign");
  await registerArchivedTrials(runs);
  const snapshot = await arcDb(runs, (db) =>
    arcTransaction(db, () => deriveGlobalTrialSnapshot(db, protocol.classification, protocol.lineage, true)),
  );
  return {
    protocol_commitment: v4ProtocolCommitment(protocol),
    trial_registry_hash: snapshot.diagnostics.registry_snapshot_hash,
    trial_panel_hash: arcFingerprint(snapshot.v4_panel ?? null),
    classification: protocol.classification,
    diagnostics: snapshot.diagnostics,
    signing_required: true,
  };
}
export async function freezeFinalWorkflow(runs: string, campaign: string, raw: unknown) {
  const protocol = finalProtocol.parse(raw),
    criteria = finalCriteria.parse(protocol.criteria),
    c = await campaignStatus(runs, campaign);
  if (
    protocol.campaign !== campaign ||
    c.state !== "DRAFT" ||
    c.jobs.length ||
    (await hasFinalWorkflow(runs, campaign))
  )
    throw Error("Final cohort requires its own empty DRAFT campaign");
  if (
    !c.config.protocol.holdout ||
    arcFingerprint(c.config.protocol.holdout) !==
      arcFingerprint({ from: protocol.holdout.from, to: protocol.holdout.to })
  )
    throw Error("Final cohort must use the campaign's exact frozen holdout");
  if (
    criteria.min_closed_trades < c.config.protocol.min_closed_trades ||
    criteria.max_drawdown_percent > c.config.protocol.max_drawdown_percent ||
    criteria.min_profit_factor < c.config.protocol.min_profit_factor
  )
    throw Error("Final criteria cannot weaken campaign acceptance thresholds");
  if (
    c.config.budget.maxBacktestPasses < protocol.budget.max_native_passes ||
    c.config.budget.maxIterations < protocol.candidates.length + protocol.budget.max_analysis_tasks ||
    c.config.budget.maxExperimentRuns < protocol.candidates.length
  )
    throw Error("Campaign budget must cover full final cohort and assessments");
  if (
    protocol.candidates.some(
      (v) => !c.config.instruments.includes(v.ticker) || !c.config.timeframes.includes(v.timeframe),
    )
  )
    throw Error("Final candidates are outside declared campaign universe");
  if (
    protocol.candidates.some(
      (v) =>
        !c.config.protocol.dataset_pins?.some(
          (pin) =>
            pin.ticker === v.ticker &&
            pin.timeframe === v.timeframe &&
            pin.from === protocol.holdout.from &&
            pin.to === protocol.holdout.to &&
            pin.dataset_version === protocol.holdout.dataset_hashes[v.ticker],
        ),
    )
  )
    throw Error("Final dataset identities require exact campaign holdout pins");
  await registerArchivedTrials(runs);
  const v4 = protocol.evidence_policy_version === "arc-final-evidence-v4",
    v3 = protocol.evidence_policy_version === "arc-final-evidence-v3" || v4;
  const legacyTrials = v3 ? null : await deriveTrialEvidence(runs, protocol.lineage);
  const result = await freezeFinalCohort(runs, protocol, (db, id) => {
    const snapshot = v3
      ? deriveGlobalTrialSnapshot(db, protocol.classification, protocol.lineage, v4)
      : legacyTrials;
    db.exec(schema);
    db.prepare("INSERT INTO arc_final_trial_snapshot VALUES(?,?,?)").run(
      id,
      JSON.stringify(snapshot),
      arcFingerprint(snapshot),
    );
  });
  return { ...result, readiness: await finalPreparation(runs, result.id) };
}
async function ownCohort(runs: string, campaign: string, id: string) {
  const c = await getFinalCohort(runs, id);
  if (c.protocol.campaign !== campaign) throw Error("Final cohort belongs to another campaign");
  return c;
}
export async function planFinalWorkflow(runs: string, campaign: string, raw: unknown) {
  const input = z.strictObject({ cohort: z.string(), plans: z.array(arcPlan).min(1) }).parse(raw),
    c = await ownCohort(runs, campaign, input.cohort);
  if (
    input.plans.length !== c.protocol.candidates.length ||
    new Set(input.plans.map((p) => p.execution.final_candidate)).size !== input.plans.length ||
    input.plans.some((p) => p.execution.final_cohort !== c.id)
  )
    throw Error("Every frozen final candidate requires exactly one immutable plan");
  if (
    c.protocol.classification === "RESEARCH" &&
    input.plans.some((p) => p.kind !== "validation" || p.estimatedPasses !== 3)
  )
    throw Error("Research final uses existing three-pass Validation Engine");
  if (input.plans.reduce((sum, p) => sum + p.estimatedPasses, 0) > c.protocol.budget.max_native_passes)
    throw Error("Final plans exceed preregistered native budget");
  return planCampaign(runs, campaign, input.plans);
}
/** Operator-only authorization is deliberately absent from chat agent capabilities. */
export async function authorizeFinalWorkflow(runs: string, campaign: string, raw: unknown) {
  const input = z.strictObject({ cohort: z.string(), protocol_hash: z.string() }).parse(raw),
    cohort = await ownCohort(runs, campaign, input.cohort),
    c = await campaignStatus(runs, campaign);
  if (c.state !== "READY" || c.jobs.length !== cohort.protocol.candidates.length)
    throw Error("Plan the complete cohort before first sealed access");
  return authorizeFinalCohort(runs, input.cohort, input.protocol_hash);
}
export async function assessFinalWorkflow(runs: string, campaign: string, raw: unknown) {
  const { cohort: id } = finalReference.parse(raw),
    cohort = await ownCohort(runs, campaign, id);
  if (cohort.state !== "CONSUMED")
    throw Error("Independent final assessment requires the whole completed frozen cohort");
  if (cohort.protocol.evidence_policy_version === "arc-final-evidence-v4") {
    for (const candidate of cohort.protocol.candidates) {
      if (!(await readFinalV4MarketEvidence(runs, id, candidate.id)))
        throw Error("V4 requires independent market receipts before immutable assessment");
    }
  }
  const outcomes = [];
  for (const candidate of cohort.protocol.candidates) {
    const actual = await loadFinalEvidence(runs, id, candidate.id),
      assessment = assessFinalEvidence(actual.criteria, actual.evidence);
    const body = {
      criteria_hash: arcFingerprint(actual.criteria),
      protocol_hash: cohort.protocol_hash,
      evidence: actual.evidence,
      assessment,
      bindings: actual.bindings,
    };
    await arcDb(runs, (db) => {
      db.exec(schema);
      return arcTransaction(db, () => {
        const old = db
          .prepare("SELECT body FROM arc_final_assessment WHERE cohort_id=? AND candidate_id=?")
          .get(id, candidate.id);
        if (old) {
          if (arcFingerprint(JSON.parse(String(old.body))) !== arcFingerprint(body))
            throw Error("Final assessment is immutable; evidence changed");
          return;
        }
        db.prepare("INSERT INTO arc_final_assessment VALUES(?,?,?,?,?,?,?)").run(
          id,
          candidate.id,
          actual.validation_run,
          actual.evidence_hash,
          arcFingerprint(assessment),
          cohort.protocol.classification,
          JSON.stringify(body),
        );
      });
    });
    let certificate = null;
    if (assessment.certificate_eligible)
      certificate = await issueFinalAdmission(runs, { cohort_id: id, candidate_id: candidate.id });
    const testPreview =
      cohort.protocol.evidence_policy_version === "arc-final-evidence-v4" &&
      cohort.protocol.classification === "TEST_ONLY" &&
      assessment.status === "ACCEPT"
        ? await verifyTestOnlyAdmissionPath(runs, { cohort_id: id, candidate_id: candidate.id })
        : null;
    outcomes.push({
      candidate: candidate.id,
      status: assessment.status,
      reasons: assessment.reasons,
      certificate,
      ...(testPreview ? { test_preview: testPreview } : {}),
    });
  }
  return { cohort: id, state: cohort.state, classification: cohort.protocol.classification, outcomes };
}
export async function runFinalWorkflow(runs: string, campaign: string, raw: unknown, execute: ArcExecutor) {
  const { cohort: id } = finalReference.parse(raw),
    cohort = await ownCohort(runs, campaign, id);
  if (!["AUTHORIZED", "CONSUMED"].includes(cohort.state))
    throw Error("Final cohort requires explicit operator authorization or reconciliation");
  const c = await campaignStatus(runs, campaign);
  if (c.jobs.some((j) => j.state === "RUNNING" || j.state === "UNCERTAIN"))
    return { cohort: id, state: c.state, reason: "RECONCILIATION_REQUIRED" };
  if (cohort.state !== "CONSUMED") {
    if (c.state === "PAUSED") await transitionCampaign(runs, campaign, "resume");
    await runCampaign(runs, campaign, execute);
  }
  const current = await ownCohort(runs, campaign, id);
  // A final-only operator assessment may view detailed reasons. Research chat sees
  // lifecycle and budget only, never sealed metric values or candidate selection.
  if (current.state === "CONSUMED" && current.protocol.evidence_policy_version !== "arc-final-evidence-v4")
    await withFinalEvidenceAccess(id, () => assessFinalWorkflow(runs, campaign, { cohort: id }));
  const state = await campaignStatus(runs, campaign);
  return { cohort: id, state: current.state, campaign_state: state.state, budget: state.budget };
}
