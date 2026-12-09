// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import { z } from "zod";
import { arcFingerprint } from "./arc-core.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { loadFinalEvidence } from "./final-evidence.js";
import { assessFinalEvidence } from "./final-policy.js";
import { withFinalEvidenceAccess } from "./final-registry.js";
import { verifyV4EventFreeAllocationEvaluation } from "./final-v4-source.js";

const issueInput = z.strictObject({ cohort_id: z.string().min(1), candidate_id: z.string().min(1) });
const certificateBody = z.strictObject({
  schema_version: z.literal(1),
  classification: z.literal("RESEARCH"),
  cohort_id: z.string(),
  candidate_id: z.string(),
  validation_run: z.string().regex(/^val_[0-9a-f]{32}$/),
  protocol_hash: z.string(),
  criteria_hash: z.string(),
  evidence_hash: z.string(),
  assessment_hash: z.string(),
  bindings_hash: z.string(),
});
const assessmentBody = z.object({
  criteria_hash: z.string(),
  protocol_hash: z.string(),
  evidence: z.unknown(),
  assessment: z.unknown(),
  bindings: z.record(z.string(), z.unknown()),
});
const admissionSchema = `CREATE TABLE IF NOT EXISTS arc_final_admission(
 cohort_id TEXT NOT NULL,candidate_id TEXT NOT NULL,validation_run TEXT NOT NULL UNIQUE,
 evidence_hash TEXT NOT NULL,assessment_hash TEXT NOT NULL,protocol_hash TEXT NOT NULL,
 certificate_hash TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL,
 PRIMARY KEY(cohort_id,candidate_id)) STRICT;`;

/** Reconstruct admission solely from controller-owned records and actual archived artifacts. */
async function verifiedAssessment(
  runs: string,
  cohortId: string,
  candidateId: string,
  classification: "RESEARCH" | "TEST_ONLY",
) {
  const stored = await arcDb(runs, (db) => {
    for (const name of ["arc_final_cohort", "arc_final_candidate", "arc_final_assessment", "experiment"])
      if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name))
        throw new Error("Final admission evidence is not available");
    const cohort = db.prepare("SELECT * FROM arc_final_cohort WHERE id=?").get(cohortId);
    const candidate = db
      .prepare("SELECT * FROM arc_final_candidate WHERE cohort_id=? AND candidate_id=?")
      .get(cohortId, candidateId);
    const assessment = db
      .prepare("SELECT * FROM arc_final_assessment WHERE cohort_id=? AND candidate_id=?")
      .get(cohortId, candidateId);
    if (!cohort || !candidate || !assessment) throw new Error("Final cohort/candidate assessment is missing");
    if (
      cohort.state !== "CONSUMED" ||
      candidate.state !== "COMPLETED" ||
      assessment.classification !== classification
    )
      throw new Error(
        "Only consumed cohorts with completed candidates and matching classification may receive admission",
      );
    const protocol = z
      .object({
        classification: z.literal(classification),
        criteria: z.unknown(),
        candidates: z.array(
          z
            .object({
              id: z.string(),
              development_run: z.string(),
              strategy_version: z.string(),
              parameters_hash: z.string(),
            })
            .passthrough(),
        ),
      })
      .passthrough()
      .parse(JSON.parse(String(cohort.body)));
    if (arcFingerprint(protocol) !== cohort.protocol_hash)
      throw new Error("Frozen final protocol hash mismatch");
    if (protocol.candidates.filter((c) => c.id === candidateId).length !== 1)
      throw new Error("Candidate is not unique in final cohort");
    if (typeof candidate.experiment_id !== "string" || !/^val_[0-9a-f]{32}$/.test(candidate.experiment_id))
      throw new Error("Candidate lacks its actual archived final validation");
    if (assessment.validation_run !== candidate.experiment_id)
      throw new Error("Assessment does not belong to the consumed candidate validation");
    const summary = db
      .prepare("SELECT body,sha256 FROM artifact WHERE run_id=? AND name='summary.json'")
      .get(candidate.experiment_id);
    if (
      !summary ||
      typeof summary.body !== "string" ||
      createHash("sha256").update(summary.body).digest("hex") !== summary.sha256
    )
      throw new Error("Final validation summary archive hash mismatch");
    const scenarios = z
      .object({
        scenarios: z.array(z.object({ name: z.string(), status: z.string(), run: z.string().optional() })),
      })
      .parse(JSON.parse(summary.body));
    const base = scenarios.scenarios.filter(
      (scenario) => scenario.name === "base" && scenario.status === "completed",
    );
    if (base.length !== 1 || !base[0]?.run || !/^ta_[0-9a-f]{32}$/.test(base[0].run))
      throw new Error("Final validation lacks a unique actual base backtest");
    const native = db
      .prepare("SELECT kind,status,strategy_version FROM experiment WHERE id=?")
      .get(base[0].run);
    const declared = protocol.candidates.find((c) => c.id === candidateId)!;
    if (
      !native ||
      native.kind !== "backtest" ||
      native.status !== "completed" ||
      native.strategy_version !== declared.strategy_version
    )
      throw new Error("Final native archive/source identity mismatch");
    if (
      typeof assessment.validation_run !== "string" ||
      !/^val_[0-9a-f]{32}$/.test(assessment.validation_run)
    )
      throw new Error("Final assessment wrapper identity is invalid");
    const wrapper = db
      .prepare("SELECT kind,status FROM experiment WHERE id=?")
      .get(assessment.validation_run);
    if (!wrapper || wrapper.kind !== "validation" || wrapper.status !== "completed")
      throw new Error("Final admission requires its completed archived validation wrapper");
    return { protocol, protocolHash: String(cohort.protocol_hash), assessment };
  });
  const actual = await loadFinalEvidence(runs, cohortId, candidateId);
  const result = assessFinalEvidence(actual.criteria, actual.evidence);
  if (
    result.status !== "ACCEPT" ||
    result.certificate_eligible !== (classification === "RESEARCH") ||
    result.scope !== classification
  )
    throw new Error("Archive-derived final policy does not authorize the requested admission scope");
  const body = assessmentBody.parse(JSON.parse(String(stored.assessment.body)));
  const criteriaHash = arcFingerprint(actual.criteria),
    resultHash = arcFingerprint(result);
  if (
    criteriaHash !== arcFingerprint(stored.protocol.criteria) ||
    body.criteria_hash !== criteriaHash ||
    body.protocol_hash !== stored.protocolHash
  )
    throw new Error("Final assessment criteria/protocol does not match its frozen cohort");
  if (
    stored.assessment.validation_run !== actual.validation_run ||
    stored.assessment.evidence_hash !== actual.evidence_hash ||
    stored.assessment.assessment_hash !== resultHash ||
    arcFingerprint(body.assessment) !== resultHash ||
    arcFingerprint(body.evidence) !== arcFingerprint(actual.evidence) ||
    arcFingerprint(body.bindings) !== arcFingerprint(actual.bindings)
  )
    throw new Error("Stored final assessment does not match independently reconstructed archive evidence");
  return {
    schema_version: 1,
    classification,
    cohort_id: cohortId,
    candidate_id: candidateId,
    validation_run: actual.validation_run,
    protocol_hash: stored.protocolHash,
    criteria_hash: criteriaHash,
    evidence_hash: actual.evidence_hash,
    assessment_hash: resultHash,
    bindings_hash: arcFingerprint(actual.bindings),
  };
}
async function verifiedAdmission(runs: string, cohortId: string, candidateId: string) {
  const certificate = certificateBody.parse(
    await verifiedAssessment(runs, cohortId, candidateId, "RESEARCH"),
  );
  return { certificate, certificate_hash: arcFingerprint(certificate) };
}

/** Exercise exactly the archive reconstruction and immutable binding checks used
 * by production certificates. No transaction or production certificate is created. */
export async function verifyTestOnlyAdmissionPath(runs: string, raw: unknown) {
  const input = issueInput.parse(raw);
  const preview = await verifiedAssessment(runs, input.cohort_id, input.candidate_id, "TEST_ONLY");
  return {
    classification: "TEST_ONLY" as const,
    binding_preview: preview,
    preview_hash: arcFingerprint(preview),
    permits_allocation: false,
  };
}

/** Internal controller API. Caller-supplied assessment or hashes are rejected by the strict input. */
export async function issueFinalAdmission(runs: string, raw: unknown) {
  const input = issueInput.parse(raw),
    verified = await verifiedAdmission(runs, input.cohort_id, input.candidate_id);
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      db.exec(admissionSchema);
      const previous = db
        .prepare("SELECT certificate_hash,body FROM arc_final_admission WHERE cohort_id=? AND candidate_id=?")
        .get(input.cohort_id, input.candidate_id);
      if (previous) {
        if (
          previous.certificate_hash !== verified.certificate_hash ||
          arcFingerprint(JSON.parse(String(previous.body))) !== verified.certificate_hash
        )
          throw new Error("Final admission certificate is immutable");
        return;
      }
      const latest = db
        .prepare(
          "SELECT evidence_hash,assessment_hash,validation_run FROM arc_final_assessment WHERE cohort_id=? AND candidate_id=?",
        )
        .get(input.cohort_id, input.candidate_id);
      const cohort = db
        .prepare("SELECT state,protocol_hash FROM arc_final_cohort WHERE id=?")
        .get(input.cohort_id);
      if (
        !latest ||
        latest.evidence_hash !== verified.certificate.evidence_hash ||
        latest.assessment_hash !== verified.certificate.assessment_hash ||
        latest.validation_run !== verified.certificate.validation_run ||
        cohort?.state !== "CONSUMED" ||
        cohort.protocol_hash !== verified.certificate.protocol_hash
      )
        throw new Error("Final evidence changed during admission");
      db.prepare("INSERT INTO arc_final_admission VALUES(?,?,?,?,?,?,?,?,?)").run(
        input.cohort_id,
        input.candidate_id,
        verified.certificate.validation_run,
        verified.certificate.evidence_hash,
        verified.certificate.assessment_hash,
        verified.certificate.protocol_hash,
        verified.certificate_hash,
        JSON.stringify(verified.certificate),
        new Date().toISOString(),
      );
    }),
  );
  return verified;
}

/** Certificate presence is insufficient: policy and actual archive evidence are reverified on every check. */
export async function hasFinalAdmission(runs: string, validationId: string): Promise<boolean> {
  if (!/^val_[0-9a-f]{32}$/.test(validationId)) return false;
  try {
    const saved = await arcDb(runs, (db) =>
      db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='arc_final_admission'").get()
        ? db.prepare("SELECT * FROM arc_final_admission WHERE validation_run=?").get(validationId)
        : undefined,
    );
    if (!saved) return false;
    const body = certificateBody.parse(JSON.parse(String(saved.body)));
    if (
      body.validation_run !== validationId ||
      (saved.classification !== undefined && saved.classification !== "RESEARCH") ||
      saved.cohort_id !== body.cohort_id ||
      saved.candidate_id !== body.candidate_id ||
      saved.protocol_hash !== body.protocol_hash ||
      saved.evidence_hash !== body.evidence_hash ||
      saved.assessment_hash !== body.assessment_hash ||
      saved.certificate_hash !== arcFingerprint(body)
    )
      return false;
    const current = await verifiedAdmission(runs, body.cohort_id, body.candidate_id);
    return saved.certificate_hash === current.certificate_hash;
  } catch {
    return false;
  }
}

export async function requireFinalAdmission(runs: string, validationId: string) {
  if (!(await hasFinalAdmission(runs, validationId)))
    throw new Error(
      `Portfolio candidate lacks an independent ACCEPT final-admission certificate: ${validationId}.`,
    );
}

/** Legacy allocation replays closed native fills and does not model corporate
 * receivables/rebases on the subsequent evaluation interval. A v4 certificate
 * verifies a different accounting basis; require a matching portfolio
 * evaluator before accepting it as a legacy allocation input. */
export async function requireFinalAllocationCompatibility(
  runs: string,
  validationId: string,
  evaluationRun: string,
) {
  await requireFinalAdmission(runs, validationId);
  const version = await arcDb(runs, (db) =>
    db
      .prepare(`SELECT a.cohort_id,a.candidate_id,json_extract(c.body,'$.evidence_policy_version') AS version
   FROM arc_final_admission a JOIN arc_final_cohort c ON a.cohort_id=c.id WHERE a.validation_run=?`)
      .get(validationId),
  );
  if (version?.version === "arc-final-evidence-v4")
    await verifyV4EventFreeAllocationEvaluation(
      runs,
      String(version.cohort_id),
      String(version.candidate_id),
      evaluationRun,
    );
}

/** Internal allocator capability. Ordinary archive/chat reads never receive this scope. */
export async function withFinalAdmissionAccess<T>(
  runs: string,
  validationId: string,
  fn: () => T | Promise<T>,
): Promise<T> {
  await requireFinalAdmission(runs, validationId);
  const row = await arcDb(runs, (db) =>
    db.prepare("SELECT cohort_id FROM arc_final_admission WHERE validation_run=?").get(validationId),
  );
  if (!row || typeof row.cohort_id !== "string") throw new Error("Final admission scope is unavailable");
  return withFinalEvidenceAccess(row.cohort_id, fn);
}

/** Only authoritative, still-valid RESEARCH certificates participate in deferred allocation counts. */
export async function listFinalAdmissions(runs: string): Promise<string[]> {
  const ids = await arcDb(runs, (db) =>
    db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='arc_final_admission'").get()
      ? db
          .prepare("SELECT validation_run FROM arc_final_admission ORDER BY created_at,validation_run")
          .all()
          .map((row) => String(row.validation_run))
      : [],
  );
  const accepted: string[] = [];
  for (const id of ids) if (await hasFinalAdmission(runs, id)) accepted.push(id);
  return accepted;
}
