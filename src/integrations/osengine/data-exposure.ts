// SPDX-License-Identifier: Apache-2.0

import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";

export function canonicalInstrument(value: string) {
  return value
    .trim()
    .toUpperCase()
    .replace(/^MOEX:/, "");
}
const exposure = z
  .strictObject({
    campaign: z.string().min(1).max(120),
    actor: z.string().min(1).max(120),
    instrument: z
      .string()
      .transform(canonicalInstrument)
      .pipe(z.string().regex(/^[A-Z0-9:*_.-]{1,32}$/)),
    from: z.iso.date(),
    to: z.iso.date(),
    purpose: z.enum(["DISCOVERY", "DEVELOPMENT", "SEALED_FINAL"]),
    evidence: z.string().min(1).max(500),
  })
  .refine((v) => v.from <= v.to, "Reversed exposure interval");

async function withExposureDb<T>(runs: string, fn: (db: DatabaseSync) => T) {
  await mkdir(dirname(runs), { recursive: true });
  const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000;");
    ensureExposureSchema(db);
    return fn(db);
  } finally {
    db.close();
  }
}

export function ensureExposureSchema(db: DatabaseSync) {
  db.exec(`
      CREATE TABLE IF NOT EXISTS arc_data_exposure (
        campaign TEXT NOT NULL, actor TEXT NOT NULL, instrument TEXT NOT NULL,
        from_date TEXT NOT NULL, to_date TEXT NOT NULL, purpose TEXT NOT NULL,
        evidence TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(campaign,actor,instrument,from_date,to_date,purpose,evidence)
      ) STRICT;`);
}
export function exposureOverlapDb(db: DatabaseSync, instrument: string, from: string, to: string) {
  const canonical = canonicalInstrument(instrument);
  return db
    .prepare(
      "SELECT campaign,actor,instrument,from_date,to_date,purpose,evidence FROM arc_data_exposure WHERE from_date<=? AND to_date>=?",
    )
    .all(to, from)
    .filter(
      (row) =>
        canonical === "*" ||
        canonicalInstrument(String(row.instrument)) === "*" ||
        canonicalInstrument(String(row.instrument)) === canonical,
    );
}

/** Conservatively seed every observed archive interval, including failed runs. */
export async function seedArchiveExposure(runs: string) {
  return withExposureDb(runs, (db) => {
    const table = (name: string) =>
      !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
    // A just-archived final run can exist before it is linked to its candidate. Never relabel that race as development.
    if (
      table("arc_final_candidate") &&
      db.prepare("SELECT 1 FROM arc_final_candidate WHERE state IN ('RUNNING','UNCERTAIN')").get()
    )
      return {
        ...db.prepare("SELECT COUNT(*) AS count FROM arc_data_exposure").get(),
        skipped_inflight_final: true,
      };
    if (table("experiment"))
      for (const row of db
        .prepare(
          "SELECT id,instrument,from_date,to_date,created_at FROM experiment WHERE from_date IS NOT NULL AND to_date IS NOT NULL",
        )
        .all()) {
        if (
          table("arc_final_candidate") &&
          db.prepare("SELECT 1 FROM arc_final_candidate WHERE experiment_id=?").get(String(row.id))
        )
          continue;
        if (
          table("arc_final_evidence") &&
          db.prepare("SELECT 1 FROM arc_final_evidence WHERE experiment_id=?").get(String(row.id))
        )
          continue;
        const instrument = canonicalInstrument(String(row.instrument ?? "*"));
        if (
          exposureOverlapDb(db, instrument, String(row.from_date), String(row.to_date)).some(
            (existing) => existing.purpose === "SEALED_FINAL",
          )
        )
          continue;
        db.prepare("INSERT OR IGNORE INTO arc_data_exposure VALUES(?,?,?,?,?,?,?,?)").run(
          "legacy-archive",
          "research-history",
          instrument,
          String(row.from_date),
          String(row.to_date),
          "DEVELOPMENT",
          String(row.id),
          String(row.created_at),
        );
      }
    return db.prepare("SELECT COUNT(*) AS count FROM arc_data_exposure").get();
  });
}

export async function developmentDataAllowed(runs: string, instrument: string, from: string, to: string) {
  return withExposureDb(
    runs,
    (db) => !exposureOverlapDb(db, instrument, from, to).some((row) => row.purpose === "SEALED_FINAL"),
  );
}

export async function recordDataExposure(runs: string, input: unknown) {
  const value = exposure.parse(input);
  return withExposureDb(runs, (db) => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const overlap = exposureOverlapDb(db, value.instrument, value.from, value.to);
      if (value.purpose === "SEALED_FINAL" && overlap.length)
        throw new Error("Holdout is already exposed globally; independent final validation is unavailable.");
      if (value.purpose !== "SEALED_FINAL" && overlap.some((r) => r.purpose === "SEALED_FINAL"))
        throw new Error("Sealed final results cannot be accessed by development agents.");
      db.prepare("INSERT OR IGNORE INTO arc_data_exposure VALUES (?,?,?,?,?,?,?,?)").run(
        value.campaign,
        value.actor,
        value.instrument,
        value.from,
        value.to,
        value.purpose,
        value.evidence,
        new Date().toISOString(),
      );
      db.exec("COMMIT");
      return { recorded: true };
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  });
}
