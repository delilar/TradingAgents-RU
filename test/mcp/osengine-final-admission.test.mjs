import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAllocationFixture, runAllocation } from "../../dist/integrations/osengine/allocation.js";
import {
  configureDeferredAllocation,
  deferredAllocationStatus,
  resumeDeferredAllocation,
} from "../../dist/integrations/osengine/allocation-deferred.js";
import { arcFingerprint } from "../../dist/integrations/osengine/arc-core.js";
import { arcDb } from "../../dist/integrations/osengine/arc-storage.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import {
  hasFinalAdmission,
  issueFinalAdmission,
  listFinalAdmissions,
  requireFinalAdmission,
} from "../../dist/integrations/osengine/final-admission.js";

const first = `val_${"a".repeat(32)}`,
  second = `val_${"b".repeat(32)}`;
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "final-admission-"));
  try {
    await fn(join(folder, "osengine-runs"));
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
async function legacyAccepted(runs) {
  await listExperiments(runs);
  await arcDb(runs, (db) => {
    for (const [id, ticker] of [
      [first, "SBER"],
      [second, "GAZP"],
    ])
      db.prepare(
        "INSERT INTO experiment(id,kind,status,created_at,instrument,market,parameters_json,metrics_json,verdict) VALUES(?,?,?,?,?,?,?,?,?)",
      ).run(id, "validation", "completed", "2026-01-01T00:00:00Z", ticker, "MOEX", "{}", "{}", "ACCEPT");
  });
}
const fakeBody = () => ({
  schema_version: 1,
  classification: "RESEARCH",
  cohort_id: "cohort",
  candidate_id: "candidate",
  validation_run: first,
  protocol_hash: "1".repeat(64),
  criteria_hash: "2".repeat(64),
  evidence_hash: "3".repeat(64),
  assessment_hash: "4".repeat(64),
  bindings_hash: "5".repeat(64),
});
async function forgedCertificate(runs, body = fakeBody()) {
  await arcDb(runs, (db) => {
    db.exec(
      "CREATE TABLE arc_final_admission(cohort_id TEXT,candidate_id TEXT,validation_run TEXT,evidence_hash TEXT,assessment_hash TEXT,protocol_hash TEXT,certificate_hash TEXT,body TEXT,created_at TEXT)",
    );
    db.prepare("INSERT INTO arc_final_admission VALUES(?,?,?,?,?,?,?,?,?)").run(
      body.cohort_id,
      body.candidate_id,
      body.validation_run,
      body.evidence_hash,
      body.assessment_hash,
      body.protocol_hash,
      arcFingerprint(body),
      JSON.stringify(body),
      "2026-01-01T00:00:00Z",
    );
  });
}

test("legacy or development ACCEPT cannot authorize a real allocation before any data or native access", () =>
  fixture(async (runs) => {
    await legacyAccepted(runs);
    assert.equal(await hasFinalAdmission(runs, first), false);
    assert.deepEqual(await listFinalAdmissions(runs), []);
    await assert.rejects(requireFinalAdmission(runs, first), /final-admission certificate/);
    const f = createAllocationFixture();
    await assert.rejects(
      runAllocation(
        {},
        {
          source: "archived",
          engine: "osengine",
          settings: f.settings,
          limits: f.limits,
          candidates: [
            { validation_run: first, test_run: `ta_${"c".repeat(32)}`, lot_size: 10 },
            { validation_run: second, test_run: `ta_${"d".repeat(32)}`, lot_size: 10 },
          ],
        },
        runs,
      ),
      /final-admission certificate/,
    );
  }));

test("caller-supplied ACCEPT assessments and evidence hashes cannot mint admission", () =>
  fixture(async (runs) => {
    await assert.rejects(
      issueFinalAdmission(runs, {
        cohort_id: "cohort",
        candidate_id: "candidate",
        assessment: { status: "ACCEPT" },
        evidence_hash: "a".repeat(64),
      }),
    );
    assert.equal(await hasFinalAdmission(runs, first), false);
    assert.deepEqual(await listFinalAdmissions(runs), []);
  }));

test("a self-consistent forged certificate without consumed archive-derived assessment is refused", () =>
  fixture(async (runs) => {
    await legacyAccepted(runs);
    await forgedCertificate(runs);
    assert.equal(await hasFinalAdmission(runs, first), false);
    assert.deepEqual(await listFinalAdmissions(runs), []);
  }));

test("TEST_ONLY classification and modified certificate body never admit real portfolios", () =>
  fixture(async (runs) => {
    await legacyAccepted(runs);
    const body = { ...fakeBody(), classification: "TEST_ONLY" };
    await forgedCertificate(runs, body);
    assert.equal(await hasFinalAdmission(runs, first), false);
    await arcDb(runs, (db) =>
      db
        .prepare("UPDATE arc_final_admission SET body=?")
        .run(JSON.stringify({ ...fakeBody(), evidence_hash: "f".repeat(64) })),
    );
    assert.equal(await hasFinalAdmission(runs, first), false);
  }));

test("deferred allocation counts certificates rather than legacy raw ACCEPT rows", () =>
  fixture(async (runs) => {
    await legacyAccepted(runs);
    await configureDeferredAllocation(runs, {
      task: "PA-REAL-01",
      evaluation_from: "2026-07-01",
      evaluation_to: "2026-11-30",
      settings: {
        period: "week",
        correlation: "pearson",
        covariance: "sample",
        linkage: "average",
        min_correlation: 0.7,
      },
      limits: {
        capital: 100000,
        max_position_fraction: 0.3,
        max_symbol_fraction: 0.4,
        max_volume_fraction: 0.01,
        max_concurrent: 4,
      },
      instruments: [
        { ticker: "SBER", lot_size: 10, sector: "finance" },
        { ticker: "GAZP", lot_size: 10, sector: "energy" },
      ],
    });
    await resumeDeferredAllocation({}, runs);
    const state = await deferredAllocationStatus(runs);
    assert.equal(state.status, "WAITING_FOR_ACCEPT");
    assert.equal(state.eligible_count, 0);
    assert.deepEqual(state.attempts, []);
  }));

test("synthetic allocation fixture remains separate from production admission", () =>
  fixture(async (runs) => {
    const f = createAllocationFixture();
    const result = await runAllocation({}, f, runs);
    assert.equal(result.status, "completed");
    assert.equal(result.source, "synthetic");
    assert.equal(await hasFinalAdmission(runs, first), false);
  }));
