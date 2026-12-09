// SPDX-License-Identifier: Apache-2.0
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { arcBudgetSchema, campaignDeadline } from "./arc-budget-schema.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import { arcDb, arcTransaction } from "./arc-storage.js";

export const budgetKey = z
  .string()
  .min(1)
  .max(300)
  .refine((value) => value === value.trim(), "Budget keys must not have surrounding whitespace");
export const memberRole = z.enum(["research", "final"]);
export type MemberRole = z.infer<typeof memberRole>;

export function getBudgetGroup(db: DatabaseSync, id: string) {
  const row = db.prepare("SELECT * FROM arc_budget_group WHERE id=?").get(id);
  if (!row) throw Error("Unknown shared budget group");
  return {
    id,
    budget: arcBudgetSchema.parse(JSON.parse(String(row.budget))),
    createdAt: String(row.created_at),
    deadlineUtc: String(row.deadline_utc),
    failure: row.failure === null ? null : String(row.failure),
  };
}
export async function createBudgetGroup(runs: string, groupId: string, input: unknown) {
  const id = budgetKey.parse(groupId);
  const budget = arcBudgetSchema.parse(input);
  const serialized = JSON.stringify(budget);
  return arcDb(runs, (db) =>
    arcTransaction(db, () => {
      if (!db.prepare("SELECT 1 FROM arc_budget_group WHERE id=?").get(id)) {
        const start = new Date();
        const deadline = new Date(Math.min(8.64e15, Math.floor(campaignDeadline(start.getTime(), budget))));
        db.prepare("INSERT INTO arc_budget_group VALUES(?,?,?,?,NULL)").run(
          id,
          serialized,
          start.toISOString(),
          deadline.toISOString(),
        );
      }
      const group = getBudgetGroup(db, id);
      if (arcFingerprint(group.budget) !== arcFingerprint(JSON.parse(serialized)))
        throw Error("Conflicting shared budget");
      return group;
    }),
  );
}

export function budgetMembership(db: DatabaseSync, campaignId: string) {
  const link = db
    .prepare("SELECT group_id,logical_key,role FROM arc_budget_member WHERE campaign_id=?")
    .get(campaignId);
  return link
    ? {
        groupId: String(link.group_id),
        logicalKey: String(link.logical_key),
        role: memberRole.parse(link.role),
      }
    : null;
}
export function groupForCampaign(db: DatabaseSync, campaignId: string) {
  const member = budgetMembership(db, campaignId);
  return member ? { ...getBudgetGroup(db, member.groupId), member } : null;
}
/** Bind a final recipient to grouped selection evidence even if the submitted lineage omits its owner. */
export function assertFinalBudgetLineage(
  db: DatabaseSync,
  protocol: { campaign: string; lineage: string[]; candidates: { development_run: string }[] },
) {
  const recipient = budgetMembership(db, protocol.campaign);
  if (!recipient && !db.prepare("SELECT 1 FROM arc_budget_member LIMIT 1").get()) return;
  const hasArchive = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='experiment'").get();
  let ids = protocol.candidates.map((candidate) => candidate.development_run);
  if (hasArchive) {
    // UNION deduplicates cycles and shared ancestors. Bound the complete closure, never truncate provenance.
    const ancestors = db
      .prepare(`WITH RECURSIVE ancestors(id) AS (
      SELECT value FROM json_each(?) UNION
      SELECT e.parent_id FROM experiment e JOIN ancestors a ON e.id=a.id WHERE e.parent_id IS NOT NULL LIMIT 4097
    ) SELECT id FROM ancestors`)
      .all(JSON.stringify(ids));
    if (ancestors.length > 4096) throw Error("Shared development ancestry exceeds verification limit");
    ids = ancestors.map((row) => String(row.id));
  }
  const developmentRuns = JSON.stringify(ids);
  if (recipient && recipient.role !== "final")
    throw Error("Shared research campaign cannot own a final cohort");
  const groups = db
    .prepare(`WITH sources(id) AS (SELECT value FROM json_each(?))
    SELECT DISTINCT m.group_id FROM arc_budget_member m WHERE
      m.campaign_id IN (SELECT value FROM json_each(?)) OR EXISTS (
        SELECT 1 FROM arc_job j WHERE j.campaign_id=m.campaign_id AND (
          j.experiment_id IN sources OR (json_extract(j.body,'$.kind')='generation_cycle' AND EXISTS (
            SELECT 1 FROM json_each(j.result,'$.findings') f WHERE json_extract(f.value,'$.type')='ARCHIVED_GENERATION_CYCLE'
            AND (json_extract(f.value,'$.initial') IN sources OR json_extract(f.value,'$.calibration') IN sources)
          ))
        )
      )`)
    .all(developmentRuns, JSON.stringify(protocol.lineage));
  if (groups.some((row) => row.group_id !== recipient?.groupId))
    throw Error("Final campaign must retain the shared budget of its development lineage");
  // A native adapter can archive validation before settling its queue job. For overlapping,
  // newly written source archives, require reconciliation before attributing the expense.
  if (
    hasArchive &&
    db
      .prepare(`SELECT 1 FROM arc_job j JOIN arc_budget_member m ON m.campaign_id=j.campaign_id
      JOIN arc_ledger l ON l.job_id=j.id JOIN experiment e
       ON e.id IN (SELECT value FROM json_each(?))
       AND julianday(e.created_at)>=julianday(l.created_at)
       AND (e.instrument IS NULL OR REPLACE(UPPER(TRIM(e.instrument)),'MOEX:','') IN ('*',json_extract(j.body,'$.ticker')))
      WHERE m.role='research' AND j.state IN ('RUNNING','UNCERTAIN')
      LIMIT 1`)
      .get(developmentRuns)
  )
    throw Error("Reconcile pending shared development before authorizing its final lineage");
}
export function failBudgetGroup(db: DatabaseSync, campaignId: string, reason: string) {
  db.prepare(
    "UPDATE arc_budget_group SET failure=COALESCE(failure,?) WHERE id=(SELECT group_id FROM arc_budget_member WHERE campaign_id=?)",
  ).run(reason, campaignId);
}
export function sharedHypotheses(db: DatabaseSync, groupId: string) {
  const row = db
    .prepare(`SELECT COUNT(*) AS total,COUNT(CASE WHEN m.role='research' THEN 1 END) AS research
    FROM arc_hypothesis h JOIN arc_budget_member m ON m.campaign_id=h.campaign_id WHERE m.group_id=?`)
    .get(groupId)!;
  return { total: Number(row.total), research: Number(row.research) };
}

export function sharedProviderUsage(db: DatabaseSync, groupId: string) {
  const row = db
    .prepare(`SELECT COUNT(*) AS requests,
    COUNT(CASE WHEN l.state!='SETTLED' THEN 1 END) AS pending,
    COUNT(CASE WHEN l.state='UNCERTAIN' THEN 1 END) AS uncertain,
    COALESCE(SUM(CASE WHEN l.state='SETTLED' THEN actual_tokens ELSE 0 END),0) AS actualTokens,
    COALESCE(SUM(CASE WHEN l.state='SETTLED' THEN actual_micros ELSE 0 END),0) AS actualMicros,
    COALESCE(SUM(CASE WHEN l.state!='SETTLED' THEN reserved_tokens ELSE 0 END),0) AS reservedTokens,
    COALESCE(SUM(CASE WHEN l.state!='SETTLED' THEN reserved_micros ELSE 0 END),0) AS reservedMicros
    FROM arc_llm_ledger l JOIN arc_budget_member m ON l.campaign_id=m.campaign_id
    WHERE m.group_id=? AND l.state!='NOT_DISPATCHED'`)
    .get(groupId)!;
  const native = db
    .prepare(`SELECT COUNT(*) AS pending,COUNT(CASE WHEN j.state='UNCERTAIN' THEN 1 END) AS uncertain
    FROM arc_job j JOIN arc_budget_member m ON j.campaign_id=m.campaign_id
    WHERE m.group_id=? AND j.state IN ('RUNNING','UNCERTAIN')`)
    .get(groupId)!;
  return {
    requests: Number(row.requests),
    pendingLlm: Number(row.pending),
    uncertainLlm: Number(row.uncertain),
    actualTokens: Number(row.actualTokens),
    actualCostMicros: Number(row.actualMicros),
    reservedTokens: Number(row.reservedTokens),
    reservedCostMicros: Number(row.reservedMicros),
    pendingNative: Number(native.pending),
    uncertainNative: Number(native.uncertain),
  };
}
export function assertSharedCapacity(
  group: ReturnType<typeof getBudgetGroup>,
  usage: ReturnType<typeof sharedProviderUsage>,
  kind: "native" | "llm",
) {
  if (group.failure) throw Error("Shared budget failed after an estimate violation");
  if (usage.uncertainLlm || usage.uncertainNative) throw Error("Reconcile group operations before dispatch");
  if (
    usage.pendingLlm + usage.pendingNative >= group.budget.maxConcurrentAgents ||
    (kind === "llm" && usage.pendingLlm >= group.budget.maxConcurrentLlmRequests)
  )
    throw Error("Shared ARC capacity unavailable");
}
