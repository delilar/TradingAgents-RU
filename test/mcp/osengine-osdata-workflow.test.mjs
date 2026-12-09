import assert from "node:assert/strict";
import { createHash, randomInt } from "node:crypto";
import { mkdtemp, open, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import {
  getOsDataResearchStatus,
  prepareOsDataForResearch,
} from "../../dist/integrations/osengine/osdata-workflow.js";

const scope = { ticker: "GAZP", from: "2023-01-09", to: "2023-02-09", timeframe: "Day" };
const H = "a".repeat(64);
const fixture = async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "osdata-workflow-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "runs"),
    port = randomInt(40000, 55000);
  return {
    dir,
    root,
    port,
    env: {
      OSENGINE_TESTER_ISOLATED: "1",
      OSENGINE_MCP_API_KEY: "TEST-ONLY",
      OSENGINE_MCP_PORT: String(port),
    },
  };
};
const quality = { calendar: { status: "not_covered" }, corporate_actions: { coverage: "partial" } };
const nativeResult = (s = scope) => ({
  ticker: s.ticker,
  board: "TQBR",
  requested_from: s.from,
  requested_to: s.to,
  timeframe: s.timeframe,
  sha256: H,
  settings_sha256: H,
  quality_sha256: createHash("sha256").update(JSON.stringify(quality)).digest("hex"),
  quality,
});
const rows = (dir, table) => {
  const db = new DatabaseSync(join(dir, "experiments.sqlite"), { readOnly: true });
  try {
    return db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)
      ? Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n)
      : 0;
  } finally {
    db.close();
  }
};
test("standalone pre-registers exposure, holds shared lock and saves immutable status", async (t) => {
  const { dir, root, port, env } = await fixture(t);
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const prepared = await prepareOsDataForResearch(
    env,
    root,
    scope,
    undefined,
    async (_, spec, signal, options) => {
      assert.deepEqual(options, { minimumCandles: 1 });
      assert.equal(rows(dir, "arc_data_exposure"), 1);
      await assert.rejects(open(lockPath, "wx"), /EEXIST/);
      await assert.rejects(
        recordDataExposure(root, {
          campaign: "attempt",
          actor: "test",
          instrument: scope.ticker,
          from: scope.from,
          to: scope.to,
          purpose: "SEALED_FINAL",
          evidence: "TEST_ONLY",
        }),
        /already exposed/,
      );
      return nativeResult(spec);
    },
  );
  assert.equal(prepared.status, "PREPARED");
  assert.equal(prepared.permits_admission, false);
  const status = await getOsDataResearchStatus(root, { id: prepared.id });
  assert.equal(status.checked_status, "ARCHIVED_PREPARATION_ONLY");
  assert.deepEqual(status.dataset, prepared.dataset);
  assert.equal(status.sha256, prepared.sha256);
  assert.equal(rows(dir, "agent_report"), 1);
  const reopened = await open(lockPath, "wx");
  await reopened.close();
  await unlink(lockPath);
});
test("pre-existing lock and sealed scope block download without recording a preparation", async (t) => {
  const { dir, root, port, env } = await fixture(t);
  let calls = 0;
  const native = async () => {
    calls++;
    return nativeResult();
  };
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const lock = await open(lockPath, "wx");
  try {
    await assert.rejects(prepareOsDataForResearch(env, root, scope, undefined, native), /already locked/);
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
  assert.equal(rows(dir, "agent_report"), 0);
  assert.equal(rows(dir, "arc_data_exposure"), 0);
  await recordDataExposure(root, {
    campaign: "sealed",
    actor: "test",
    instrument: scope.ticker,
    from: scope.from,
    to: scope.to,
    purpose: "SEALED_FINAL",
    evidence: "TEST_ONLY",
  });
  await assert.rejects(prepareOsDataForResearch(env, root, scope, undefined, native), /Sealed final/);
  assert.equal(calls, 0);
  assert.equal(rows(dir, "agent_report"), 0);
  await assert.rejects(
    prepareOsDataForResearch(env, root, { ...scope, ticker: "RU0007661625" }, undefined, native),
    /exact equity ticker/,
  );
});
test("preparation failure remains exposed, sanitized, and append-only; status rejects invalid scope and digest", async (t) => {
  const { dir, root, env } = await fixture(t);
  const report = await prepareOsDataForResearch(env, root, scope, undefined, async () => {
    throw Error("SECRET_LINE_TEST");
  });
  assert.equal(report.status, "FAILED_OR_UNCERTAIN");
  assert.equal(report.dataset, null);
  assert.ok(!JSON.stringify(report).includes("SECRET_LINE_TEST"));
  const second = await prepareOsDataForResearch(env, root, scope, undefined, async () =>
    nativeResult({ ...scope, ticker: "SBER" }),
  );
  assert.equal(second.status, "FAILED_OR_UNCERTAIN");
  assert.notEqual(report.id, second.id);
  assert.equal(rows(dir, "agent_report"), 2);
  const db = new DatabaseSync(join(dir, "experiments.sqlite"));
  try {
    // Test-only corrupt status rows. Existing native archive is not used.
    db.prepare("UPDATE agent_report SET body=? WHERE id=?").run(
      JSON.stringify({ report: { ...second, reason: "changed" }, sha256: H }),
      second.id,
    );
    await assert.rejects(getOsDataResearchStatus(root, { id: second.id }), /invalid dataset preparation/);
    db.prepare("INSERT INTO arc_data_exposure VALUES(?,?,?,?,?,?,?,?)").run(
      "isolated-test",
      "x",
      scope.ticker,
      scope.from,
      scope.to,
      "SEALED_FINAL",
      "force-test",
      new Date().toISOString(),
    );
  } finally {
    db.close();
  }
  await assert.rejects(getOsDataResearchStatus(root, { id: report.id }), /Sealed final/);
});
