import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { arcDb } from "../../dist/integrations/osengine/arc-storage.js";
import {
  deriveTrialEvidence,
  deriveTrialEvidenceV3,
  registerArchivedTrials,
  registerSyntheticStatisticalDesign,
  registerTrial,
} from "../../dist/integrations/osengine/final-trials.js";

async function fixture(fn) {
  const f = await mkdtemp(join(tmpdir(), "final-trials-"));
  try {
    await fn(join(f, "runs"));
  } finally {
    await rm(f, { recursive: true, force: true });
  }
}
const trial = (id) => ({
  trial_id: id,
  archive_ref: null,
  lineage: ["TEST_ONLY-lineage"],
  status: "COMPLETED",
  identity: { model: id },
  scope: "TEST_ONLY",
  observations: [
    { time: "2024-01-01T00:00:00Z", return: 0.01 },
    { time: "2024-01-02T00:00:00Z", return: -0.01 },
    { time: "2024-01-03T00:00:00Z", return: 0.02 },
  ],
});
test("event market-data control enters search history without eligible return observations", () =>
  fixture(async (runs) => {
    await arcDb(runs, (db) => {
      db.exec(
        "CREATE TABLE experiment(id TEXT, status TEXT,strategy_id TEXT,parent_id TEXT,engine_version TEXT) STRICT",
      );
      db.exec("CREATE TABLE artifact(run_id TEXT,name TEXT,body TEXT,sha256 TEXT) STRICT");
      db.exec(
        "INSERT INTO experiment VALUES('ta_event','completed','event_control',NULL,'arc-exchange-event-v3')",
      );
      const insert = (name, value) => {
        const body = JSON.stringify(value);
        db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
          "ta_event",
          name,
          body,
          createHash("sha256").update(body).digest("hex"),
        );
      };
      insert("request.json", {
        spec: {
          capital: 1000,
          execution_model: {
            version: "arc-exchange-event-v3",
            variant: "OBSERVED_PRINT_PARTICIPATION_V1",
            protocol_hash: "a".repeat(64),
          },
        },
      });
      insert("summary.json", { event_status: "MODELED", modeled_only: true, permits_admission: false });
    });
    assert.equal((await registerArchivedTrials(runs)).inserted, 1);
    assert.equal((await registerArchivedTrials(runs)).inserted, 0);
    const body = await arcDb(runs, (db) =>
      JSON.parse(
        db.prepare("SELECT body FROM arc_statistical_trial WHERE archive_ref='ta_event'").get().body,
      ),
    );
    assert.equal(body.scope, "REAL_MARKET");
    assert.equal(body.observations, null);
    assert.equal(body.identity.event_execution.variant, "OBSERVED_PRINT_PARTICIPATION_V1");
    assert.equal(body.identity.event_execution.permits_admission, false);
  }));
test("trial snapshots immutable, idempotent and do not invent independent trials", () =>
  fixture(async (runs) => {
    assert.equal((await registerTrial(runs, trial("a"))).inserted, true);
    assert.equal((await registerTrial(runs, trial("a"))).inserted, false);
    await assert.rejects(registerTrial(runs, { ...trial("a"), status: "FAILED" }), /immutable/);
    await registerTrial(runs, trial("b"));
    const evidence = await deriveTrialEvidence(runs, ["TEST_ONLY-lineage"]);
    assert.equal(evidence.confidence, "UNKNOWN");
    assert.equal(evidence.effective_independent_trials, null);
    assert.equal(evidence.scope_complete, false);
    assert.equal(evidence.aligned_returns_matrix.length, 3);
  }));
test("archive import preserves negative and failed outcomes without synthetic returns", () =>
  fixture(async (runs) => {
    await arcDb(runs, (db) => {
      db.exec("CREATE TABLE experiment(id TEXT, status TEXT,strategy_id TEXT,parent_id TEXT) STRICT");
      db.exec(
        "INSERT INTO experiment VALUES('ta_good','completed','EMA',NULL),('ta_bad','failed','EMA',NULL)",
      );
    });
    const imported = await registerArchivedTrials(runs);
    assert.equal(imported.examined, 2);
    assert.equal(imported.inserted, 2);
    assert.equal((await registerArchivedTrials(runs)).inserted, 0);
    const evidence = await deriveTrialEvidence(runs, []);
    assert.equal(evidence.aligned_returns_matrix, null);
    assert.equal(evidence.effective_independent_trials, null);
  }));

test("archive trial observations use wrapped tester request capital and exact artifact hashes", () =>
  fixture(async (runs) => {
    await arcDb(runs, (db) => {
      db.exec(
        "CREATE TABLE experiment(id TEXT,status TEXT,strategy_id TEXT,parent_id TEXT) STRICT; CREATE TABLE artifact(run_id TEXT,name TEXT,body TEXT,sha256 TEXT) STRICT",
      );
      for (const id of ["ta_a", "ta_b"]) {
        db.prepare("INSERT INTO experiment VALUES(?,?,?,NULL)").run(id, "completed", "EMA");
        const request = { spec: { capital: 100 } },
          independent = {
            status: "COMPUTED",
            equity_complete: true,
            native_reconciled: true,
            accounting_identity_reconciled: true,
            points: [
              { time: "2024-01-01T00:00:00Z", equity: 101 },
              { time: "2024-01-02T00:00:00Z", equity: 100 },
              { time: "2024-01-03T00:00:00Z", equity: 102 },
            ],
          };
        for (const [name, value] of [
          ["request.json", request],
          ["independent-equity.json", independent],
        ]) {
          const body = JSON.stringify(value);
          db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
            id,
            name,
            body,
            createHash("sha256").update(body).digest("hex"),
          );
        }
      }
    });
    await registerArchivedTrials(runs);
    const evidence = await deriveTrialEvidence(runs, []);
    assert.equal(evidence.aligned_returns_matrix.length, 3);
    assert.ok(Math.abs(evidence.aligned_returns_matrix[0][0] - 0.01) < 1e-10);
    assert.equal(evidence.effective_independent_trials, null);
  }));

test("sealed final outcomes never enter research trial returns or matrix even after older registration", () =>
  fixture(async (runs) => {
    await registerTrial(runs, { ...trial("older-unsealed"), archive_ref: "val_sealed" });
    await registerTrial(runs, trial("public-comparable"));
    await arcDb(runs, (db) => {
      db.exec(
        "CREATE TABLE experiment(id TEXT,status TEXT,strategy_id TEXT,parent_id TEXT,metrics_json TEXT,verdict TEXT) STRICT",
      );
      db.exec(
        "INSERT INTO experiment VALUES('val_sealed','completed','EMA',NULL,'SECRET_FINAL_RETURN','ACCEPT')",
      );
      db.exec(
        "CREATE TABLE arc_final_candidate(cohort_id TEXT,candidate_id TEXT,state TEXT,experiment_id TEXT) STRICT; CREATE TABLE arc_final_evidence(cohort_id TEXT,experiment_id TEXT) STRICT",
      );
      db.exec(
        "INSERT INTO arc_final_candidate VALUES('cohort','candidate','COMPLETED','val_sealed');INSERT INTO arc_final_evidence VALUES('cohort','val_sealed')",
      );
    });
    await registerArchivedTrials(runs);
    const body = await arcDb(runs, (db) =>
      String(db.prepare("SELECT body FROM arc_statistical_trial WHERE id LIKE 'trial_%' LIMIT 1").get().body),
    );
    assert.ok(!body.includes("SECRET_FINAL_RETURN"));
    assert.equal(JSON.parse(body).observations, null);
    assert.equal(JSON.parse(body).identity.archive_snapshot.verdict, null);
    await assert.rejects(registerTrial(runs, { ...trial("forbidden"), archive_ref: "val_sealed" }), /Sealed/);
    const evidence = await deriveTrialEvidence(runs, ["TEST_ONLY-lineage"]);
    assert.equal(evidence.aligned_returns_matrix, null);
  }));

const syntheticDesign = {
  generator: "TEST_ONLY_SHA256_COUNTER_UNIFORM_V1",
  seed: "ab".repeat(32),
  first_period_end: "2024-01-01T00:00:00Z",
  observations_per_trial: 128,
  trial_count: 4,
};
test("v3 registry recognizes only complete exact TEST_ONLY simulation, never a production trial count", () =>
  fixture(async (runs) => {
    assert.equal((await registerSyntheticStatisticalDesign(runs, syntheticDesign)).inserted, 4);
    assert.equal((await registerSyntheticStatisticalDesign(runs, syntheticDesign)).inserted, 0);
    const snapshot = await deriveTrialEvidenceV3(runs, "TEST_ONLY", ["not-the-design-lineage"]);
    assert.equal(snapshot.version, 3);
    assert.deepEqual(snapshot.diagnostics.reason_codes, []);
    assert.equal(snapshot.diagnostics.classification_trial_count, 4);
    assert.equal(snapshot.evidence.scope_complete, true);
    assert.equal(snapshot.evidence.effective_independent_trials, 4);
    assert.equal(snapshot.evidence.confidence, "VERIFIED");
    assert.equal(snapshot.evidence.aligned_returns_matrix.length, 128);
    assert.equal(snapshot.evidence.aligned_returns_matrix[0].length, 4);
    assert.ok(snapshot.evidence.sharpe_variance > 0);
    const real = await deriveTrialEvidenceV3(runs, "RESEARCH", []);
    assert.equal(real.evidence.scope_complete, false);
    assert.equal(real.evidence.effective_independent_trials, null);
    assert.equal(real.evidence.sharpe_variance, null);
    assert.ok(real.diagnostics.reason_codes.includes("GLOBAL_SEARCH_SCOPE_NOT_PROVEN"));
    await registerTrial(runs, trial("unaccounted-test"));
    const added = await deriveTrialEvidenceV3(runs, "TEST_ONLY", []);
    assert.equal(added.evidence.effective_independent_trials, null);
    assert.ok(added.diagnostics.reason_codes.includes("SYNTHETIC_DESIGN_UNAVAILABLE"));
  }));

test("v3 trial scope ignores lineage and detects archive membership added after import", () =>
  fixture(async (runs) => {
    await arcDb(runs, (db) => {
      db.exec("CREATE TABLE experiment(id TEXT,status TEXT,strategy_id TEXT,parent_id TEXT) STRICT");
      db.exec("INSERT INTO experiment VALUES ('ta_a','completed','EMA',NULL)");
    });
    await registerArchivedTrials(runs);
    await registerTrial(runs, {
      ...trial("direct-failed"),
      scope: "REAL_MARKET",
      status: "FAILED",
      lineage: ["other-lineage"],
      observations: null,
    });
    await arcDb(runs, (db) => db.exec("INSERT INTO experiment VALUES ('late','failed','OTHER',NULL)"));
    const snap = await deriveTrialEvidenceV3(runs, "RESEARCH", ["EMA"]);
    assert.equal(snap.diagnostics.classification_trial_count, 2);
    assert.equal(snap.diagnostics.completed_trial_count, 1);
    assert.equal(snap.diagnostics.usable_return_series_count, 0);
    assert.deepEqual(snap.diagnostics.status_counts, { COMPLETED: 1, FAILED: 1, INTERRUPTED: 0, UNKNOWN: 0 });
    assert.deepEqual(snap.diagnostics.unregistered_archive_ids, ["late"]);
    assert.ok(snap.diagnostics.reason_codes.includes("ARCHIVE_MEMBERSHIP_CHANGED_SINCE_IMPORT"));
    assert.ok(snap.diagnostics.reason_codes.includes("FAILED_INTERRUPTED_OR_UNKNOWN_OUTCOMES"));
    assert.equal(snap.evidence.effective_independent_trials, null);
    const other = await deriveTrialEvidenceV3(runs, "RESEARCH", ["other-lineage"]);
    assert.deepEqual(snap.evidence, other.evidence);
  }));

test("v3 synthetic scope cannot exclude an unarchived failed ARC attempt", () =>
  fixture(async (runs) => {
    await registerSyntheticStatisticalDesign(runs, syntheticDesign);
    await arcDb(runs, (db) =>
      db.exec(
        "INSERT INTO arc_campaign(id,state,created_at,config,protocol_hash) VALUES ('c','FAILED','x','{}','hash');INSERT INTO arc_hypothesis(id,campaign_id,fingerprint,generation,body) VALUES('h','c','h',0,'{}');INSERT INTO arc_job(id,campaign_id,hypothesis_id,fingerprint,state,estimated_passes,body) VALUES ('j','c','h','j','FAILED',1,'{}')",
      ),
    );
    const snap = await deriveTrialEvidenceV3(runs, "TEST_ONLY", []);
    assert.equal(snap.evidence.scope_complete, false);
    assert.equal(snap.evidence.effective_independent_trials, null);
    assert.ok(snap.diagnostics.reason_codes.includes("UNRESOLVED_OR_UNARCHIVED_ARC_ATTEMPTS"));
    assert.ok(snap.diagnostics.reason_codes.includes("SYNTHETIC_SCOPE_NOT_ISOLATED"));
  }));

test("v3 synthetic registry rejects changed replay even when the input row is hash-consistent", () =>
  fixture(async (runs) => {
    await registerSyntheticStatisticalDesign(runs, syntheticDesign);
    const { arcFingerprint } = await import("../../dist/integrations/osengine/arc-core.js");
    await arcDb(runs, (db) => {
      const row = db.prepare("SELECT id,body FROM arc_statistical_trial ORDER BY id LIMIT 1").get(),
        trial = JSON.parse(row.body);
      trial.observations[0].return += 0.001;
      db.prepare("UPDATE arc_statistical_trial SET body=?,body_hash=? WHERE id=?").run(
        JSON.stringify(trial),
        arcFingerprint(trial),
        row.id,
      );
    });
    const snap = await deriveTrialEvidenceV3(runs, "TEST_ONLY", []);
    assert.equal(snap.evidence.effective_independent_trials, null);
    assert.ok(snap.diagnostics.reason_codes.includes("SYNTHETIC_DESIGN_INCOMPLETE_OR_REPLAY_MISMATCH"));
  }));

test("ADR-0016 native replay is a recorded outcome, not independent return evidence", () =>
  fixture(async (runs) => {
    await arcDb(runs, (db) => {
      db.exec(
        "CREATE TABLE experiment(id TEXT, status TEXT,strategy_id TEXT,parent_id TEXT,engine_version TEXT) STRICT",
      );
      db.exec(
        "CREATE TABLE replay(original_id TEXT,repeated_id TEXT,identity_status TEXT,evidence_json TEXT) STRICT",
      );
      db.exec("CREATE TABLE artifact(run_id TEXT,name TEXT,body TEXT,sha256 TEXT) STRICT");
      for (const id of ["original", "repeated"]) {
        db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?)").run(
          id,
          "completed",
          "sma_cross",
          null,
          "2.0.2.0",
        );
        const records = {
          "request.json": { capital: 100 },
          "independent-equity.json": {
            status: "COMPUTED",
            equity_complete: true,
            native_reconciled: true,
            accounting_identity_reconciled: true,
            points: [
              { time: "2024-01-01T00:00:00Z", equity: 101 },
              { time: "2024-01-02T00:00:00Z", equity: 100 },
              { time: "2024-01-03T00:00:00Z", equity: 102 },
            ],
          },
        };
        for (const [name, value] of Object.entries(records)) {
          const body = JSON.stringify(value);
          db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
            id,
            name,
            body,
            createHash("sha256").update(body).digest("hex"),
          );
        }
      }
      db.prepare("INSERT INTO replay VALUES(?,?,?,?)").run(
        "original",
        "repeated",
        "adr0016_reproducibility",
        JSON.stringify({ independent_trial: false, permits_admission: false }),
      );
    });
    assert.equal((await registerArchivedTrials(runs)).inserted, 2);
    assert.equal((await registerArchivedTrials(runs)).inserted, 0);
    const rows = await arcDb(runs, (db) =>
      db.prepare("SELECT archive_ref,body FROM arc_statistical_trial ORDER BY archive_ref").all(),
    );
    const original = JSON.parse(rows[0].body),
      repeated = JSON.parse(rows[1].body);
    assert.equal(original.observations.length, 3);
    assert.equal(repeated.observations, null);
    assert.equal(repeated.identity.return_evidence, "REPRODUCIBILITY_ONLY");
    assert.deepEqual(repeated.identity.native_replay, {
      original_id: "original",
      independent_trial: false,
      permits_admission: false,
    });
    assert.ok(repeated.lineage.includes("original"));
    // A link installed after registration masks the old immutable sample at read time.
    await arcDb(runs, (db) => {
      db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?)").run(
        "late",
        "completed",
        "sma_cross",
        null,
        "2.0.2.0",
      );
      db.prepare("INSERT INTO artifact SELECT ?,name,body,sha256 FROM artifact WHERE run_id=?").run(
        "late",
        "original",
      );
    });
    assert.equal((await registerArchivedTrials(runs)).inserted, 1);
    const before = await arcDb(
      runs,
      (db) =>
        db.prepare("SELECT body_hash FROM arc_statistical_trial WHERE archive_ref='late'").get().body_hash,
    );
    await arcDb(runs, (db) =>
      db
        .prepare("INSERT INTO replay VALUES(?,?,?,?)")
        .run(
          "original",
          "late",
          "adr0016_reproducibility",
          JSON.stringify({ independent_trial: false, permits_admission: false }),
        ),
    );
    assert.equal((await registerArchivedTrials(runs)).inserted, 0);
    const after = await arcDb(runs, (db) =>
      db.prepare("SELECT body_hash FROM arc_statistical_trial WHERE archive_ref='late'").all(),
    );
    assert.deepEqual(
      after.map((row) => row.body_hash),
      [before],
    );
    const global = await deriveTrialEvidenceV3(runs, "RESEARCH", []);
    assert.equal(
      global.diagnostics.memberships.find((x) => x.archive_ref === "late").has_observations,
      false,
    );
  }));
