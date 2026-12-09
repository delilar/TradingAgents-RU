// SPDX-License-Identifier: Apache-2.0
import { access, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";

/** Read-only controller detection without importing the native generation workflow. */
export async function hasArcGenerationCycle(runs: string, campaignId: string) {
  const file = join(dirname(runs), "experiments.sqlite");
  try {
    await access(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw e;
  }
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (
      !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arc_job'").get() &&
      !!db
        .prepare(
          "SELECT 1 FROM arc_job WHERE campaign_id=? AND json_extract(body,'$.kind')='generation_cycle'",
        )
        .get(campaignId)
    );
  } finally {
    db.close();
  }
}

const schema = `
CREATE TABLE IF NOT EXISTS arc_campaign(id TEXT PRIMARY KEY, state TEXT NOT NULL, outcome TEXT, created_at TEXT NOT NULL, started_at TEXT, config TEXT NOT NULL, protocol_hash TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_budget_group(
  id TEXT PRIMARY KEY, budget TEXT NOT NULL, created_at TEXT NOT NULL,
  deadline_utc TEXT NOT NULL, failure TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS arc_budget_member(
  campaign_id TEXT PRIMARY KEY REFERENCES arc_campaign(id),
  group_id TEXT NOT NULL REFERENCES arc_budget_group(id), logical_key TEXT NOT NULL,
  role TEXT NOT NULL CHECK(role IN ('research','final')), UNIQUE(group_id,logical_key)
) STRICT;
CREATE TABLE IF NOT EXISTS arc_hypothesis(id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), parent_id TEXT REFERENCES arc_hypothesis(id), fingerprint TEXT NOT NULL, generation INTEGER NOT NULL, body TEXT NOT NULL, UNIQUE(campaign_id,fingerprint)) STRICT;
CREATE TABLE IF NOT EXISTS arc_job(id TEXT PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), hypothesis_id TEXT NOT NULL REFERENCES arc_hypothesis(id), fingerprint TEXT NOT NULL UNIQUE, state TEXT NOT NULL, estimated_passes INTEGER NOT NULL, actual_passes INTEGER, experiment_id TEXT, body TEXT NOT NULL, result TEXT, error TEXT) STRICT;
CREATE TABLE IF NOT EXISTS arc_budget_final_commitment(
  job_id TEXT PRIMARY KEY REFERENCES arc_job(id), group_id TEXT NOT NULL REFERENCES arc_budget_group(id)
) STRICT;
CREATE INDEX IF NOT EXISTS arc_budget_final_commitment_group ON arc_budget_final_commitment(group_id);
CREATE TABLE IF NOT EXISTS arc_ledger(id INTEGER PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), job_id TEXT NOT NULL UNIQUE REFERENCES arc_job(id), reserved_passes INTEGER NOT NULL, actual_passes INTEGER, created_at TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_decision(id INTEGER PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), created_at TEXT NOT NULL, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_resource(name TEXT PRIMARY KEY, job_id TEXT NOT NULL UNIQUE REFERENCES arc_job(id)) STRICT;
CREATE TABLE IF NOT EXISTS arc_report(id INTEGER PRIMARY KEY, campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), created_at TEXT NOT NULL, body TEXT NOT NULL) STRICT;
CREATE TABLE IF NOT EXISTS arc_retry_authorization(id TEXT PRIMARY KEY, canonical_fingerprint TEXT NOT NULL UNIQUE,
  source_job TEXT NOT NULL UNIQUE REFERENCES arc_job(id), proof_hash TEXT NOT NULL, reason TEXT NOT NULL,
  created_at TEXT NOT NULL, consumed_job TEXT UNIQUE REFERENCES arc_job(id)) STRICT;
CREATE TABLE IF NOT EXISTS arc_llm_ledger (
 campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), request_key TEXT NOT NULL,
 request_hash TEXT NOT NULL, tariff TEXT NOT NULL, reservation TEXT NOT NULL,
 reserved_tokens INTEGER NOT NULL, reserved_micros INTEGER NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('RUNNING','UNCERTAIN','SETTLED','NOT_DISPATCHED')),
 actual_tokens INTEGER, actual_micros INTEGER, receipt TEXT, error TEXT,
 created_at TEXT NOT NULL, PRIMARY KEY(campaign_id,request_key)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS arc_llm_receipt_identity ON arc_llm_ledger
 (json_extract(receipt,'$.provider'),json_extract(receipt,'$.providerRequestId')) WHERE receipt IS NOT NULL;
CREATE TABLE IF NOT EXISTS arc_runtime_observation (
 campaign_id TEXT NOT NULL REFERENCES arc_campaign(id), operation_id TEXT NOT NULL,
 kind TEXT NOT NULL, elapsed_ms INTEGER NOT NULL, rss_bytes INTEGER NOT NULL,
 cpu_percent REAL NOT NULL, observed_at TEXT NOT NULL, reason TEXT,
 PRIMARY KEY(campaign_id,operation_id,kind)
) STRICT;
`;

/** Shares the existing archive file; ARC never changes its schema version or experiment rows. */
export async function arcDb<T>(runs: string, action: (db: DatabaseSync) => T): Promise<T> {
  await mkdir(dirname(runs), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;");
    db.exec(schema);
    return action(db);
  } finally {
    db.close();
  }
}

export function arcTransaction<T>(db: DatabaseSync, action: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = action();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
