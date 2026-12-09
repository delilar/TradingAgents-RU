// SPDX-License-Identifier: Apache-2.0

import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { arcFingerprint } from "./arc-core.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { isFinalArtifactReadable } from "./final-registry.js";
import {
  replaySyntheticStatisticalTrial,
  statisticalMoments,
  syntheticStatisticalDesign,
  syntheticStatisticalTrialId,
  trialDependenceDiagnostic,
} from "./final-statistical-evidence.js";

const schema = `CREATE TABLE IF NOT EXISTS arc_statistical_trial(id TEXT PRIMARY KEY,archive_ref TEXT,lineage TEXT NOT NULL,status TEXT NOT NULL,body TEXT NOT NULL,body_hash TEXT NOT NULL,created_at TEXT NOT NULL) STRICT;`;
export const statisticalTrial = z.strictObject({
  trial_id: z.string().min(1),
  archive_ref: z.string().min(1).nullable(),
  lineage: z.array(z.string().min(1)),
  status: z.enum(["COMPLETED", "FAILED", "INTERRUPTED", "UNKNOWN"]),
  identity: z.record(z.string(), z.unknown()),
  scope: z.enum(["REAL_MARKET", "TEST_ONLY"]),
  observations: z
    .array(z.strictObject({ time: z.iso.datetime({ offset: true }), return: z.number().finite().gt(-1) }))
    .min(3)
    .nullable(),
});
function sealedTrialArtifact(db: DatabaseSync, id: string) {
  const exists = (name: string) => !!db.prepare("SELECT name FROM sqlite_master WHERE name=?").get(name);
  // Even an authorized final worker must not copy sealed returns into research memory.
  if (
    exists("arc_final_evidence") &&
    db.prepare("SELECT 1 FROM arc_final_evidence WHERE experiment_id=?").get(id)
  )
    return true;
  if (
    exists("arc_final_candidate") &&
    db.prepare("SELECT 1 FROM arc_final_candidate WHERE experiment_id=?").get(id)
  )
    return true;
  return !isFinalArtifactReadable(db, id);
}
function nativeReplayInfo(db: DatabaseSync, id: string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name='replay'").get()) return null;
  const row = db
    .prepare(
      "SELECT original_id FROM replay WHERE repeated_id=? AND identity_status='adr0016_reproducibility'",
    )
    .get(id);
  return row
    ? {
        original_id: String(row.original_id),
        independent_trial: false as const,
        permits_admission: false as const,
      }
    : null;
}
function projectNativeReplay(db: DatabaseSync, t: z.infer<typeof statisticalTrial>) {
  const replay = t.archive_ref ? nativeReplayInfo(db, t.archive_ref) : null;
  return replay
    ? {
        ...t,
        observations: null,
        lineage: [...new Set([...t.lineage, replay.original_id])],
        identity: { ...t.identity, return_evidence: "REPRODUCIBILITY_ONLY", native_replay: replay },
      }
    : t;
}
function validated(raw: unknown) {
  const trial = statisticalTrial.parse(raw);
  if (
    trial.observations?.some(
      (o, i) => i > 0 && Date.parse(o.time) <= Date.parse(trial.observations![i - 1]!.time),
    )
  )
    throw Error("Trial observations must be strictly ordered");
  return trial;
}
function put(db: DatabaseSync, trial: z.infer<typeof statisticalTrial>) {
  const body = JSON.stringify(trial),
    digest = arcFingerprint(trial),
    old = db.prepare("SELECT body_hash FROM arc_statistical_trial WHERE id=?").get(trial.trial_id);
  if (old) {
    if (old.body_hash !== digest) throw Error("Statistical trial version is immutable");
    return false;
  }
  db.prepare("INSERT INTO arc_statistical_trial VALUES(?,?,?,?,?,?,?)").run(
    trial.trial_id,
    trial.archive_ref,
    JSON.stringify(trial.lineage),
    trial.status,
    body,
    digest,
    new Date().toISOString(),
  );
  return true;
}
export async function registerTrial(runs: string, input: unknown) {
  const trial = validated(input);
  return arcDb(runs, (db) => {
    db.exec(schema);
    if (trial.archive_ref && sealedTrialArtifact(db, trial.archive_ref))
      throw Error("Sealed final evidence cannot be registered as research trial observations");
    return arcTransaction(db, () => ({ trial_id: trial.trial_id, inserted: put(db, trial) }));
  });
}
/** Records ALL archive outcomes. Missing native evidence remains missing, including failures. */
export async function registerArchivedTrials(runs: string) {
  return arcDb(runs, (db) => {
    db.exec(schema);
    if (!db.prepare("SELECT name FROM sqlite_master WHERE name='experiment'").get())
      return { examined: 0, inserted: 0 };
    const artifactExists = !!db.prepare("SELECT name FROM sqlite_master WHERE name='artifact'").get();
    const artifact = (id: string, name: string): unknown => {
      if (!artifactExists || sealedTrialArtifact(db, id)) return null;
      const row = db.prepare("SELECT body,sha256 FROM artifact WHERE run_id=? AND name=?").get(id, name);
      if (!row) return null;
      const body = String(row.body),
        hash = createHash("sha256").update(body).digest("hex");
      if (hash !== row.sha256) return null;
      try {
        return JSON.parse(body);
      } catch {
        return null;
      }
    };
    return arcTransaction(db, () => {
      const rows = db.prepare("SELECT * FROM experiment ORDER BY id").all();
      let inserted = 0;
      for (const row of rows) {
        let observations: z.infer<typeof statisticalTrial>["observations"] = null;
        const equity = z
          .object({
            status: z.literal("COMPUTED"),
            equity_complete: z.literal(true),
            native_reconciled: z.literal(true),
            accounting_identity_reconciled: z.literal(true),
            points: z
              .array(
                z.object({ time: z.iso.datetime({ offset: true }), equity: z.number().finite().positive() }),
              )
              .min(3),
          })
          .safeParse(artifact(String(row.id), "independent-equity.json"));
        const requestRaw = artifact(String(row.id), "request.json");
        const requestDirect = z.object({ capital: z.number().finite().positive() }).safeParse(requestRaw);
        const requestWrapped = z
          .object({ spec: z.object({ capital: z.number().finite().positive() }) })
          .safeParse(requestRaw);
        const capital = requestWrapped.success
          ? requestWrapped.data.spec.capital
          : requestDirect.success
            ? requestDirect.data.capital
            : null;
        const capitalConflicted =
          requestWrapped.success &&
          requestDirect.success &&
          requestWrapped.data.spec.capital !== requestDirect.data.capital;
        if (equity.success && capital !== null && !capitalConflicted) {
          let previous = capital;
          const xs = equity.data.points.map((p) => {
            const observation = { time: p.time, return: p.equity / previous - 1 };
            previous = p.equity;
            return observation;
          });
          if (
            xs.every(
              (o, i) =>
                o.return > -1 &&
                Number.isFinite(o.return) &&
                (i === 0 || Date.parse(o.time) > Date.parse(xs[i - 1]!.time)),
            )
          )
            observations = xs;
        }
        const protectedFinal = sealedTrialArtifact(db, String(row.id));
        const publicRow = protectedFinal
          ? { ...row, metrics_json: "SEALED_FINAL", verdict: null }
          : { ...row };
        // A public historical print simulation contributes to the complete search inventory,
        // but never to independently reconciled market-return observations.
        const isEvent = row.engine_version === "arc-exchange-event-v3" && !protectedFinal;
        const eventRequest = z
          .object({
            spec: z.object({
              execution_model: z.object({
                version: z.string(),
                variant: z.string(),
                protocol_hash: z.string(),
              }),
            }),
          })
          .safeParse(requestRaw);
        const eventSummary = isEvent
          ? z
              .object({
                event_status: z.string(),
                modeled_only: z.boolean(),
                permits_admission: z.literal(false),
              })
              .safeParse(artifact(String(row.id), "summary.json"))
          : null;
        const replayRow =
          isEvent && db.prepare("SELECT 1 FROM sqlite_master WHERE name='replay'").get()
            ? db.prepare("SELECT original_id FROM replay WHERE repeated_id=?").get(String(row.id))
            : null;
        // A separately authorized same-input native reproducibility experiment is
        // still an archive/search outcome, not a new independent return sample.
        // Preserve older immutable replay identity records exactly as registered.
        const nativeReplay = !protectedFinal && !isEvent ? nativeReplayInfo(db, String(row.id)) : null;
        // Late-linking never rewrites or duplicates a frozen historical record;
        // both readers project its observations out of admission evidence instead.
        if (
          nativeReplay &&
          db.prepare("SELECT 1 FROM arc_statistical_trial WHERE archive_ref=?").get(String(row.id))
        )
          continue;
        if (isEvent || nativeReplay) observations = null;
        const identity = {
          archive_snapshot: publicRow,
          return_evidence: nativeReplay
            ? "REPRODUCIBILITY_ONLY"
            : observations === null
              ? "UNAVAILABLE"
              : "ACTUAL_RECONCILED_NATIVE_MARKED_EQUITY",
          ...(nativeReplay
            ? {
                native_replay: {
                  original_id: String(nativeReplay.original_id),
                  independent_trial: false,
                  permits_admission: false,
                },
              }
            : {}),
          ...(isEvent
            ? {
                event_execution: {
                  model: "arc-exchange-event-v3",
                  variant: eventRequest.success ? eventRequest.data.spec.execution_model.variant : null,
                  protocol_hash: eventRequest.success
                    ? eventRequest.data.spec.execution_model.protocol_hash
                    : null,
                  result: eventSummary?.success ? eventSummary.data.event_status : "UNDETERMINED",
                  evidence_basis: "COUNTERFACTUAL_MODEL_OR_UNDETERMINED",
                  replay_of: typeof replayRow?.original_id === "string" ? replayRow.original_id : null,
                  permits_admission: false,
                },
              }
            : {}),
        };
        const snapshot = {
          archive_ref: String(row.id),
          lineage: [
            "legacy-archive",
            String(row.strategy_id ?? "unknown"),
            ...(row.parent_id ? [String(row.parent_id)] : []),
            ...(nativeReplay ? [String(nativeReplay.original_id)] : []),
          ],
          status:
            row.status === "completed"
              ? ("COMPLETED" as const)
              : row.status === "failed"
                ? ("FAILED" as const)
                : ("UNKNOWN" as const),
          identity,
          scope: "REAL_MARKET" as const,
          observations,
        };
        const trial = validated({ trial_id: `trial_${arcFingerprint(snapshot)}`, ...snapshot });
        if (put(db, trial)) inserted++;
      }
      return { examined: rows.length, inserted };
    });
  });
}
/** Correlation diagnostics are NOT a reliable independent-trial count or a scope-completeness proof. */
export async function deriveTrialEvidence(runs: string, lineage: string[]) {
  return arcDb(runs, (db) => {
    db.exec(schema);
    const records = db
      .prepare("SELECT body,body_hash FROM arc_statistical_trial ORDER BY id")
      .all()
      .map((row) => {
        const t = validated(JSON.parse(String(row.body)));
        if (arcFingerprint(t) !== row.body_hash) throw Error("Statistical trial snapshot hash mismatch");
        return t.archive_ref && sealedTrialArtifact(db, t.archive_ref)
          ? {
              ...t,
              observations: null,
              identity: {
                protected_archive_ref: "SEALED_FINAL",
                original_identity_hash: arcFingerprint(t.identity),
              },
            }
          : projectNativeReplay(db, t);
      });
    // Global multiplicity cannot be reduced merely by requesting a new lineage/campaign.
    if (!records.length) return null;
    const selected = records.filter((t) => !lineage.length || t.lineage.some((x) => lineage.includes(x))),
      complete = selected.filter((t) => t.status === "COMPLETED" && t.observations !== null);
    let matrix: number[][] | null = null,
      variance: number | null = null;
    if (complete.length >= 2 && complete.length === selected.length) {
      const dates = complete[0]!.observations!.map((o) => o.time);
      if (
        complete.every((t) => arcFingerprint(t.observations!.map((o) => o.time)) === arcFingerprint(dates))
      ) {
        matrix = dates.map((_, i) => complete.map((t) => t.observations![i]!.return));
        const sharpes = complete.map((t) => {
          const xs = t.observations!.map((o) => o.return),
            mean = xs.reduce((s, r) => s + r, 0) / xs.length,
            sd = Math.sqrt(xs.reduce((s, r) => s + (r - mean) ** 2, 0) / (xs.length - 1));
          return sd > 0 ? mean / sd : null;
        });
        if (sharpes.every((s) => s !== null)) {
          const xs = sharpes as number[],
            mean = xs.reduce((s, r) => s + r, 0) / xs.length;
          variance = xs.reduce((s, r) => s + (r - mean) ** 2, 0) / (xs.length - 1);
        }
      }
    }
    return {
      provenance: "VERIFIED_GLOBAL_TRIAL_REGISTRY" as const,
      registry_snapshot_hash: arcFingerprint(records),
      scope_complete: false,
      confidence: "UNKNOWN" as const,
      method: "UNKNOWN" as const,
      independence_evidence_ref: null,
      effective_independent_trials: null,
      sharpe_variance: variance,
      aligned_returns_matrix: matrix,
    };
  });
}

/** Reproducible TEST_ONLY population for testing the complete-design path. Never
 * registers market returns, touches an experiment archive, or derives independence
 * from an observed correlation matrix. */
export async function registerSyntheticStatisticalDesign(runs: string, raw: unknown) {
  const design = syntheticStatisticalDesign.parse(raw);
  return arcDb(runs, (db) => {
    db.exec(schema);
    return arcTransaction(db, () => {
      let inserted = 0;
      for (let index = 0; index < design.trial_count; index++) {
        const trial = validated({
          trial_id: syntheticStatisticalTrialId(design, index),
          archive_ref: null,
          lineage: [`TEST_ONLY_DESIGN:${arcFingerprint(design)}`],
          status: "COMPLETED",
          identity: { synthetic_design: design, synthetic_trial_index: index },
          scope: "TEST_ONLY",
          observations: replaySyntheticStatisticalTrial(design, index),
        });
        if (put(db, trial)) inserted++;
      }
      return { design_hash: arcFingerprint(design), declared_trials: design.trial_count, inserted };
    });
  });
}

const syntheticIdentity = z.strictObject({
  synthetic_design: syntheticStatisticalDesign,
  synthetic_trial_index: z.number().int().nonnegative(),
});
type Classification = "RESEARCH" | "TEST_ONLY";
/** v3 snapshot is global, not a lineage filter. Caller holds the same SQLite
 * transaction used for freeze; archives/jobs added after the import but before
 * freeze are visible and prevent any completeness claim. */
export function deriveGlobalTrialSnapshot(
  db: DatabaseSync,
  classification: Classification,
  lineage: string[],
  retainV4Panel = false,
) {
  db.exec(schema);
  const table = (name: string) =>
    !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
  const records = db
    .prepare("SELECT id,body,body_hash FROM arc_statistical_trial ORDER BY id")
    .all()
    .map((row) => {
      const trial = validated(JSON.parse(String(row.body)));
      if (trial.trial_id !== row.id || arcFingerprint(trial) !== row.body_hash)
        throw Error("Statistical trial snapshot hash mismatch");
      const protectedFinal = trial.archive_ref !== null && sealedTrialArtifact(db, trial.archive_ref);
      return {
        trial: protectedFinal
          ? {
              ...trial,
              observations: null,
              identity: {
                protected_archive_ref: "SEALED_FINAL",
                original_identity_hash: arcFingerprint(trial.identity),
              },
            }
          : projectNativeReplay(db, trial),
        protectedFinal,
      };
    });
  // Every archive and ARC attempt belongs to the observable global universe.
  // An archive is counted once as an archive identity, but even unique IDs are
  // not necessarily independent statistical trials. No sealed result is read.
  const archives = table("experiment")
    ? db
        .prepare("SELECT id,status FROM experiment ORDER BY id")
        .all()
        .map((r) => ({
          id: String(r.id),
          status: String(r.status),
          protected_final: sealedTrialArtifact(db, String(r.id)),
        }))
    : [];
  const attempts = table("arc_job")
    ? db
        .prepare("SELECT id,state,experiment_id FROM arc_job ORDER BY id")
        .all()
        .map((r) => ({
          id: String(r.id),
          state: String(r.state),
          archive_ref: r.experiment_id === null ? null : String(r.experiment_id),
        }))
    : [];
  const memberships = records.map(({ trial, protectedFinal }) => ({
    trial_id: trial.trial_id,
    archive_ref: trial.archive_ref,
    scope: trial.scope,
    status: trial.status,
    has_observations: trial.observations !== null,
    protected_final: protectedFinal,
    body_hash: arcFingerprint(trial),
  }));
  const registry_snapshot_hash = arcFingerprint({ memberships, archives, attempts });
  const archiveRefs = new Map<string, number>();
  for (const m of memberships)
    if (m.archive_ref !== null) archiveRefs.set(m.archive_ref, (archiveRefs.get(m.archive_ref) ?? 0) + 1);
  const unregistered_archive_ids = archives.filter((a) => !archiveRefs.has(a.id)).map((a) => a.id);
  const duplicate_archive_refs = [...archiveRefs.entries()]
    .filter(([, n]) => n > 1)
    .map(([id]) => id)
    .sort();
  const selected = records
    .filter((r) =>
      classification === "RESEARCH"
        ? r.trial.scope === "REAL_MARKET" || r.trial.archive_ref !== null
        : r.trial.scope === "TEST_ONLY",
    )
    .map((r) => r.trial);
  const reasons: string[] = [];
  if (unregistered_archive_ids.length) reasons.push("ARCHIVE_MEMBERSHIP_CHANGED_SINCE_IMPORT");
  if (duplicate_archive_refs.length) reasons.push("DUPLICATE_ARCHIVE_TRIAL_IDENTITIES");
  if (
    attempts.some(
      (a) => ["FAILED", "UNCERTAIN", "CANCELLED", "RUNNING"].includes(a.state) || a.archive_ref === null,
    )
  )
    reasons.push("UNRESOLVED_OR_UNARCHIVED_ARC_ATTEMPTS");
  if (!selected.length) reasons.push("NO_REGISTERED_TRIALS_FOR_CLASSIFICATION");
  if (selected.some((t) => t.status !== "COMPLETED")) reasons.push("FAILED_INTERRUPTED_OR_UNKNOWN_OUTCOMES");
  if (selected.some((t) => t.observations === null)) reasons.push("INCOMPLETE_OR_SEALED_RETURN_OBSERVATIONS");
  const completed = selected.filter((t) => t.status === "COMPLETED" && t.observations !== null);
  let diagnosticVariance: number | null = null,
    diagnosticMatrix: number[][] | null = null;
  if (completed.length >= 2 && completed.length === selected.length) {
    const dates = completed[0]!.observations!.map((o) => Date.parse(o.time));
    if (
      completed.every(
        (t) => arcFingerprint(t.observations!.map((o) => Date.parse(o.time))) === arcFingerprint(dates),
      )
    ) {
      const sharpes = completed.map(
        (t) => statisticalMoments(t.observations!.map((o) => o.return))?.per_observation_sharpe ?? null,
      );
      if (sharpes.every((s) => s !== null)) {
        const values = sharpes as number[],
          average = values.reduce((s, x) => s + x, 0) / values.length;
        const variance = values.reduce((s, x) => s + (x - average) ** 2, 0) / (values.length - 1);
        if (Number.isFinite(variance)) {
          diagnosticVariance = variance;
          diagnosticMatrix = dates.map((_, i) => completed.map((t) => t.observations![i]!.return));
        }
      }
    }
  }
  if (diagnosticMatrix === null) reasons.push("COMPARABLE_ALIGNED_RETURN_MATRIX_UNAVAILABLE");
  let synthetic_design_hash: string | null = null;
  if (classification === "RESEARCH") {
    // Archive completeness is not global search completeness (failed attempts,
    // unlogged alternatives, adaptive tuning and prior exposures can matter).
    // Bailey & López de Prado (2014), App. A.3 estimator needs justified model
    // assumptions. No sample correlation or raw archive count certifies N_eff.
    reasons.push("GLOBAL_SEARCH_SCOPE_NOT_PROVEN", "MARKET_INDEPENDENCE_DESIGN_NOT_PROVEN");
  } else {
    const identities = selected.map((t) => syntheticIdentity.safeParse(t.identity));
    const first = identities[0];
    if (archives.length || attempts.length || records.some((r) => r.trial.scope !== "TEST_ONLY"))
      reasons.push("SYNTHETIC_SCOPE_NOT_ISOLATED");
    if (first?.success && identities.every((i) => i.success)) {
      const design = first.data.synthetic_design,
        expectedHash = arcFingerprint(design),
        seen = new Set<number>();
      const valid = selected.every((t, i) => {
        const identity = identities[i];
        if (!identity?.success) return false;
        const index = identity.data.synthetic_trial_index;
        if (
          index >= design.trial_count ||
          seen.has(index) ||
          arcFingerprint(identity.data.synthetic_design) !== expectedHash ||
          t.archive_ref !== null ||
          t.trial_id !== syntheticStatisticalTrialId(design, index) ||
          t.status !== "COMPLETED" ||
          t.observations === null
        )
          return false;
        seen.add(index);
        return (
          arcFingerprint(t.observations) === arcFingerprint(replaySyntheticStatisticalTrial(design, index))
        );
      });
      if (valid && seen.size === design.trial_count && selected.length === design.trial_count)
        synthetic_design_hash = expectedHash;
      else reasons.push("SYNTHETIC_DESIGN_INCOMPLETE_OR_REPLAY_MISMATCH");
    } else reasons.push("SYNTHETIC_DESIGN_UNAVAILABLE");
    if (diagnosticVariance === 0) reasons.push("ZERO_CROSS_TRIAL_SHARPE_VARIANCE");
  }
  const verified = classification === "TEST_ONLY" && synthetic_design_hash !== null && reasons.length === 0;
  // Evidence fields are usable by the frozen policy only for the verified
  // TEST_ONLY simulation model. Real-market diagnostics remain descriptive.
  const evidence =
    memberships.length || archives.length || attempts.length
      ? {
          provenance: "VERIFIED_GLOBAL_TRIAL_REGISTRY" as const,
          registry_snapshot_hash,
          scope_complete: verified,
          confidence: verified ? ("VERIFIED" as const) : ("UNKNOWN" as const),
          method: verified ? ("VALIDATED_INDEPENDENCE_DESIGN" as const) : ("UNKNOWN" as const),
          independence_evidence_ref: verified
            ? `TEST_ONLY_SHA256_COUNTER_UNIFORM_V1:${synthetic_design_hash}`
            : null,
          effective_independent_trials: verified ? selected.length : null,
          sharpe_variance: verified ? diagnosticVariance : null,
          aligned_returns_matrix: verified ? diagnosticMatrix : null,
        }
      : null;
  const status_counts = { COMPLETED: 0, FAILED: 0, INTERRUPTED: 0, UNKNOWN: 0 };
  for (const trial of selected) status_counts[trial.status]++;
  const diagnostics = {
    classification,
    requested_lineage: [...lineage],
    scope_basis: "GLOBAL_ALL_REGISTERED_MEMBERSHIPS_AND_ARCHIVES_NO_LINEAGE_FILTER" as const,
    registry_snapshot_hash,
    memberships,
    archives,
    attempts,
    unregistered_archive_ids,
    duplicate_archive_refs,
    classification_trial_count: selected.length,
    status_counts,
    completed_trial_count: status_counts.COMPLETED,
    usable_return_series_count: completed.length,
    descriptive_aligned_matrix_shape:
      diagnosticMatrix === null ? null : [diagnosticMatrix.length, completed.length],
    descriptive_per_observation_sharpe_variance: diagnosticVariance,
    synthetic_design_hash,
    reason_codes: reasons,
  };
  return {
    version: 3 as const,
    evidence,
    diagnostics: { ...diagnostics, return_panel_dependence: trialDependenceDiagnostic(diagnosticMatrix) },
    ...(retainV4Panel ? { v4_panel: diagnosticMatrix } : {}),
  };
}

export function deriveTrialEvidenceV3(runs: string, classification: Classification, lineage: string[]) {
  return arcDb(runs, (db) =>
    arcTransaction(db, () => deriveGlobalTrialSnapshot(db, classification, lineage)),
  );
}
