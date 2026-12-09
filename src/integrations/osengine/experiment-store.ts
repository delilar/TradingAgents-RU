// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { type ExperimentArtifacts, readExperimentArtifacts } from "./experiment-artifacts.js";
import {
  assertFinalArtifactReadable,
  isFinalArtifactReadable,
  protectFinalDerivedArtifact,
} from "./final-registry.js";

export const experimentId = z.string().regex(/^(?:ta|opt|val|alloc)_[0-9a-f]{32}$/);
let afterArchive: ((root: string) => Promise<void>) | undefined;
export function setExperimentArchiveHook(hook: (root: string) => Promise<void>) {
  afterArchive = hook;
}
export const experimentFilters = z.strictObject({
  kind: z.enum(["backtest", "optimization", "validation", "allocation"]).optional(),
  instrument: z
    .string()
    .regex(/^[A-Z0-9:_.-]{1,32}$/)
    .optional(),
  status: z.enum(["completed", "failed"]).optional(),
  verdict: z.enum(["ACCEPT", "REJECT", "NEEDS_MORE_TESTING"]).optional(),
  limit: z.number().int().min(1).max(100).default(25),
});
const schema = `
  CREATE TABLE IF NOT EXISTS strategy (id TEXT PRIMARY KEY) STRICT;
  CREATE TABLE IF NOT EXISTS strategy_version (
    strategy_id TEXT NOT NULL REFERENCES strategy(id), version TEXT NOT NULL,
    PRIMARY KEY (strategy_id, version)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS dataset (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL UNIQUE) STRICT;
  CREATE TABLE IF NOT EXISTS experiment (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL,
    instrument TEXT, market TEXT, strategy_id TEXT REFERENCES strategy(id), strategy_version TEXT,
    engine_version TEXT, mcp_api_version TEXT, from_date TEXT, to_date TEXT, timeframe TEXT,
    parameters_json TEXT, metrics_json TEXT NOT NULL, verdict TEXT, parent_id TEXT,
    FOREIGN KEY (strategy_id, strategy_version) REFERENCES strategy_version(strategy_id, version)
  ) STRICT;
  CREATE INDEX IF NOT EXISTS experiment_search ON experiment(instrument, kind, created_at);
  CREATE TABLE IF NOT EXISTS experiment_dataset (
    experiment_id TEXT NOT NULL REFERENCES experiment(id) ON DELETE CASCADE,
    dataset_id TEXT NOT NULL REFERENCES dataset(id), metadata_json TEXT NOT NULL,
    PRIMARY KEY (experiment_id, dataset_id)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS artifact (
    run_id TEXT NOT NULL REFERENCES experiment(id) ON DELETE CASCADE, name TEXT NOT NULL,
    sha256 TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (run_id, name)
  ) STRICT;
  CREATE TABLE IF NOT EXISTS replay (
    original_id TEXT NOT NULL REFERENCES experiment(id), repeated_id TEXT PRIMARY KEY REFERENCES experiment(id),
    identity_status TEXT NOT NULL, evidence_json TEXT NOT NULL
  ) STRICT;
  PRAGMA user_version = 1;`;

async function withDb<T>(runs: string, action: (db: DatabaseSync) => T) {
  await mkdir(dirname(runs), { recursive: true });
  const { DatabaseSync } = await import("node:sqlite").catch(() => {
    throw new Error(
      "Experiment storage requires SQLite support in the Windows executable or Node.js 22.13+.",
    );
  });
  const db = new DatabaseSync(join(dirname(runs), "experiments.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 0) transaction(db, () => db.exec(schema));
    else if (version !== 1) throw new Error(`Unsupported experiment database version: ${String(version)}`);
    return action(db);
  } finally {
    db.close();
  }
}

function transaction<T>(db: DatabaseSync, fn: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = fn();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function insert(db: DatabaseSync, run: ExperimentArtifacts) {
  const existing = db.prepare("SELECT status FROM experiment WHERE id = ?").get(run.id);
  if (existing) {
    const stored = db.prepare("SELECT name, sha256 FROM artifact WHERE run_id = ? ORDER BY name").all(run.id);
    const actual = new Set(stored.map(({ name, sha256 }) => `${name}:${sha256}`));
    if (run.files.every(({ name, sha256 }) => actual.has(`${name}:${sha256}`))) return "unchanged" as const;
    if (existing.status !== "failed" || run.status !== "completed")
      throw new Error("Experiment ID already has different archived artifacts.");
    db.prepare("DELETE FROM experiment WHERE id = ?").run(run.id);
  }
  if (run.strategy) {
    db.prepare("INSERT OR IGNORE INTO strategy VALUES (?)").run(run.strategy);
    if (run.strategyVersion)
      db.prepare("INSERT OR IGNORE INTO strategy_version VALUES (?, ?)").run(
        run.strategy,
        run.strategyVersion,
      );
  }
  db.prepare(`INSERT INTO experiment VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
    run.id,
    run.kind,
    run.status,
    run.createdAt,
    run.instrument,
    run.market,
    run.strategy,
    run.strategyVersion,
    run.engineVersion,
    run.mcpApiVersion,
    run.from,
    run.to,
    run.timeframe,
    run.parameters ? JSON.stringify(run.parameters) : null,
    JSON.stringify(run.metrics),
    run.verdict,
    run.parentId,
  );
  for (const { fingerprint, metadata } of run.datasets) {
    const datasetId = `sha256:${fingerprint}`;
    db.prepare("INSERT OR IGNORE INTO dataset VALUES (?, ?)").run(datasetId, fingerprint);
    db.prepare("INSERT OR IGNORE INTO experiment_dataset VALUES (?, ?, ?)").run(
      run.id,
      datasetId,
      JSON.stringify(metadata),
    );
  }
  const statement = db.prepare("INSERT INTO artifact VALUES (?, ?, ?, ?)");
  for (const file of run.files) statement.run(run.id, file.name, file.sha256, file.body);
  return "stored" as const;
}

export async function importExperiments(runs: string, source: string) {
  const entries = await readdir(source, { withFileTypes: true });
  const result = { stored: 0, unchanged: 0, skipped: [] as { id: string; reason: string }[] };
  for (const entry of entries) {
    if (!entry.isDirectory() || !experimentId.safeParse(entry.name).success) continue;
    try {
      const run = await readExperimentArtifacts(source, entry.name);
      if (!run) continue;
      result[await withDb(runs, (db) => transaction(db, () => insert(db, run)))]++;
    } catch (error) {
      result.skipped.push({ id: entry.name, reason: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}

export async function archiveExperiment(runs: string, id: string) {
  let archived = false;
  try {
    const run = await readExperimentArtifacts(runs, experimentId.parse(id));
    if (run) {
      await withDb(runs, (db) =>
        transaction(db, () => {
          const result = insert(db, run);
          protectFinalDerivedArtifact(db, id);
          return result;
        }),
      );
      archived = run.status === "completed";
    }
  } catch (error) {
    // JSON remains available to import after a temporary database error.
    await writeFile(
      join(runs, id, "archive-warning.json"),
      JSON.stringify({
        message: error instanceof Error ? error.message : String(error),
      }),
    ).catch(() => {});
  }
  if (archived) await afterArchive?.(runs).catch(() => {});
}

export async function listExperiments(runs: string, filters: unknown = {}) {
  const { kind, instrument, status, verdict, limit } = experimentFilters.parse(filters);
  return withDb(runs, (db) =>
    db
      .prepare(`SELECT id,kind,status,created_at,instrument,strategy_id,from_date,to_date,verdict
    FROM experiment WHERE (? IS NULL OR kind=?) AND (? IS NULL OR instrument=?)
      AND (? IS NULL OR status=?) AND (? IS NULL OR verdict=?) ORDER BY created_at DESC, id LIMIT ?`)
      .all(
        kind ?? null,
        kind ?? null,
        instrument ?? null,
        instrument ?? null,
        status ?? null,
        status ?? null,
        verdict ?? null,
        verdict ?? null,
        limit,
      )
      .filter((row) => isFinalArtifactReadable(db, String(row.id))),
  );
}

/** Internal bounded inventory for research intelligence, not the public paginated UI. */
export async function listResearchArchive(
  runs: string,
  maxRows = 1024,
  cutoff?: { before?: string; through?: string },
) {
  if (!Number.isSafeInteger(maxRows) || maxRows < 1 || maxRows > 10_000)
    throw new Error("Research archive scan requires a bounded row limit");
  return withDb(runs, (db) => {
    const rows = db
      .prepare(`SELECT id,kind,status,created_at,instrument,strategy_id,from_date,to_date,verdict
        FROM experiment WHERE (? IS NULL OR to_date<?) AND (? IS NULL OR to_date<=?)
        ORDER BY created_at DESC,id LIMIT ?`)
      .all(
        cutoff?.before ?? null,
        cutoff?.before ?? null,
        cutoff?.through ?? null,
        cutoff?.through ?? null,
        maxRows + 1,
      );
    return {
      rows: rows.slice(0, maxRows).filter((row) => isFinalArtifactReadable(db, String(row.id))),
      scan_truncated: rows.length > maxRows,
    };
  });
}

export async function getExperiment(runs: string, id: string) {
  experimentId.parse(id);
  return withDb(runs, (db) => {
    assertFinalArtifactReadable(db, id);
    const row = db.prepare("SELECT * FROM experiment WHERE id=?").get(id);
    if (!row) throw new Error(`Experiment not found: ${id}`);
    const { parameters_json, metrics_json, ...metadata } = row;
    const datasets = db
      .prepare(`SELECT d.id,d.fingerprint,r.metadata_json FROM experiment_dataset r
      JOIN dataset d ON d.id=r.dataset_id WHERE r.experiment_id=? ORDER BY d.id`)
      .all(id)
      .map((data) => ({
        id: String(data.id),
        fingerprint: String(data.fingerprint),
        metadata: JSON.parse(String(data.metadata_json)) as unknown,
      }));
    const files = db
      .prepare("SELECT name,sha256,LENGTH(body) AS characters FROM artifact WHERE run_id=? ORDER BY name")
      .all(id);
    const replay =
      db.prepare("SELECT original_id,identity_status FROM replay WHERE repeated_id=?").get(id) ?? null;
    return {
      ...metadata,
      id,
      kind: String(row.kind),
      status: String(row.status),
      instrument: row.instrument,
      timeframe: row.timeframe,
      from_date: row.from_date,
      to_date: row.to_date,
      strategy_id: row.strategy_id,
      strategy_version: row.strategy_version,
      engine_version: row.engine_version,
      mcp_api_version: row.mcp_api_version,
      parameters: parameters_json === null ? null : (JSON.parse(String(parameters_json)) as unknown),
      metrics: z.record(z.string(), z.number().nullable()).parse(JSON.parse(String(metrics_json))),
      datasets,
      files,
      replay,
    };
  });
}

export async function getExperimentArtifact(runs: string, id: string, name: string) {
  experimentId.parse(id);
  return withDb(runs, (db) => {
    assertFinalArtifactReadable(db, id);
    const file = db.prepare("SELECT sha256,body FROM artifact WHERE run_id=? AND name=?").get(id, name);
    if (
      typeof file?.body !== "string" ||
      createHash("sha256").update(file.body).digest("hex") !== file.sha256
    )
      throw new Error(`Missing or damaged experiment artifact: ${name}`);
    return JSON.parse(file.body.replace(/^\uFEFF/, "")) as unknown;
  });
}

export async function recordReplay(
  runs: string,
  original: string,
  repeated: string,
  evidence: ReturnType<typeof compareIdentity>,
) {
  return withDb(runs, (db) =>
    db
      .prepare("INSERT INTO replay VALUES (?, ?, ?, ?)")
      .run(original, repeated, evidence.status, JSON.stringify(evidence)),
  );
}

type Saved = Awaited<ReturnType<typeof getExperiment>>;
export function compareIdentity(a: Saved, b: Saved) {
  const changed: string[] = [];
  const unknown: string[] = [];
  for (const key of ["strategy_version", "engine_version", "mcp_api_version"] as const) {
    if (!a[key] || !b[key]) unknown.push(key);
    else if (a[key] !== b[key] || key === "engine_version") {
      const [left, leftHash] = String(a[key]).split("+sha256:");
      const [right, rightHash] = String(b[key]).split("+sha256:");
      if (key === "engine_version" && left === right && (!leftHash || !rightHash)) unknown.push(key);
      else if (a[key] !== b[key]) changed.push(key);
    }
  }
  const data = (run: Saved) => JSON.stringify(run.datasets.map((dataset) => dataset.fingerprint));
  if (!a.datasets.length || !b.datasets.length) unknown.push("datasets");
  else if (data(a) !== data(b)) changed.push("datasets");
  if (!a.parameters || !b.parameters) unknown.push("parameters");
  else if (canonical(a.parameters) !== canonical(b.parameters)) changed.push("parameters");
  if (a.kind !== b.kind) changed.push("kind");
  return {
    status: changed.length
      ? ("different" as const)
      : unknown.length
        ? ("unverified" as const)
        : ("same_inputs" as const),
    changed,
    unknown,
  };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export async function compareExperiments(runs: string, left: string, right: string) {
  const [a, b] = await Promise.all([getExperiment(runs, left), getExperiment(runs, right)]);
  const baseline =
    a.kind === b.kind &&
    a.instrument === b.instrument &&
    !!a.instrument &&
    a.timeframe === b.timeframe &&
    !!a.timeframe &&
    !!a.from_date &&
    !!a.to_date &&
    a.from_date === b.from_date &&
    a.to_date === b.to_date;
  const deltas: Record<string, number> = {};
  if (baseline)
    for (const [key, value] of Object.entries(a.metrics)) {
      const other = b.metrics[key];
      if (typeof value === "number" && typeof other === "number") deltas[key] = other - value;
    }
  return {
    left: a,
    right: b,
    same_market_window: baseline,
    identity: compareIdentity(a, b),
    metric_deltas_right_minus_left: deltas,
  };
}

export async function saveWorkflowReport(
  runs: string,
  id: string,
  value: unknown,
  options?: { reuseIdentical: true },
) {
  if (!/^workflow_[0-9a-f]{32}$/.test(id)) throw new Error("Invalid research workflow identity.");
  return withDb(runs, (db) => {
    db.exec(
      "CREATE TABLE IF NOT EXISTS agent_report (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, body TEXT NOT NULL) STRICT",
    );
    const body = JSON.stringify(value);
    if (!options?.reuseIdentical) {
      db.prepare("INSERT INTO agent_report VALUES (?, ?, ?)").run(id, new Date().toISOString(), body);
      return;
    }
    transaction(db, () => {
      const previous = db.prepare("SELECT body FROM agent_report WHERE id=?").get(id);
      if (!previous)
        db.prepare("INSERT INTO agent_report VALUES (?, ?, ?)").run(id, new Date().toISOString(), body);
      else if (previous.body !== body) throw new Error("Archive audit ID already has a different report");
    });
  });
}
