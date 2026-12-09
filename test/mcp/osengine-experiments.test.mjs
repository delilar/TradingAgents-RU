import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { readExperimentArtifacts } from "../../dist/integrations/osengine/experiment-artifacts.js";
import {
  archiveExperiment,
  compareExperiments,
  getExperiment,
  getExperimentArtifact,
  importExperiments,
  listExperiments,
  recordReplay,
} from "../../dist/integrations/osengine/experiment-store.js";

const id = (digit) => `ta_${digit.repeat(32)}`;
const write = (folder, name, body) => writeFile(join(folder, name), JSON.stringify(body));

test("optimizer report contract is retained in the archived semantic input", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "ta-opt-contract-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [digit, contract] of [
    ["a", undefined],
    ["b", "full-grid-local-filter-v2"],
  ]) {
    const run = `opt_${digit.repeat(32)}`;
    const folder = join(root, run);
    await mkdir(folder);
    await write(folder, "request.json", {
      ticker: "SBER",
      from: "2024-01-09",
      to: "2024-05-31",
      ...(contract ? { report_contract: contract } : {}),
    });
    await write(folder, "summary.json", { run, status: "completed" });
    const artifact = await readExperimentArtifacts(root, run);
    assert.equal(artifact.parameters.report_contract, contract);
  }
});

async function fixture(root, run, profit, sha = "a".repeat(64), archiveReport = true) {
  const folder = join(root, run);
  await mkdir(folder, { recursive: true });
  const data = {
    ticker: "SBER",
    source: "MoexDataServer",
    timeframe: "Day",
    sha256: sha,
    first: "2026-05-01",
    last: "2026-11-30",
  };
  const spec = {
    ticker: "SBER",
    fast: 10,
    slow: 30,
    from: data.first,
    to: data.last,
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
    source: "osdata",
  };
  await write(folder, "request.json", { spec, data, strategy: "IntersectionOfTwoEma" });
  await write(folder, "summary.json", {
    status: "completed",
    run,
    data,
    strategy: "IntersectionOfTwoEma",
    metrics: { net_profit: profit },
  });
  await write(folder, "provenance.json", {
    strategy_version: "sha256:script",
    engine_version: "2.0.2.0+sha256:dll",
    mcp_api_version: "V2",
  });
  if (archiveReport) await write(folder, "ostester-report.json", { positions: [] });
  await write(folder, "credentials.json", { private: "ignored" });
}

test("experiment SQLite history imports idempotently, indexes new runs and keeps report snapshots and replay evidence", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ta-experiments-"));
  const runs = join(dir, "osengine-runs");
  const source = join(dir, "historic-runs");
  try {
    await fixture(source, id("1"), 4);
    assert.equal((await importExperiments(runs, source)).stored, 1);
    assert.equal((await importExperiments(runs, source)).unchanged, 1);
    const subset = join(dir, "subset");
    await fixture(subset, id("1"), 4, "a".repeat(64), false);
    assert.equal((await importExperiments(runs, subset)).unchanged, 1);
    await fixture(source, id("1"), 999);
    assert.match((await importExperiments(runs, source)).skipped[0].reason, /different archived artifacts/);
    assert.equal((await getExperiment(runs, id("1"))).metrics.net_profit, 4);
    assert.deepEqual(await getExperimentArtifact(runs, id("1"), "ostester-report.json"), { positions: [] });
    await assert.rejects(getExperimentArtifact(runs, id("1"), "credentials.json"), /Missing/);

    await fixture(runs, id("2"), 6);
    await archiveExperiment(runs, id("2"));
    const same = await compareExperiments(runs, id("1"), id("2"));
    assert.equal(same.identity.status, "same_inputs");
    assert.equal(same.metric_deltas_right_minus_left.net_profit, 2);
    await recordReplay(runs, id("1"), id("2"), same.identity);
    assert.equal((await getExperiment(runs, id("2"))).replay.original_id, id("1"));

    await fixture(runs, id("3"), 6, "b".repeat(64));
    await archiveExperiment(runs, id("3"));
    const changed = await compareExperiments(runs, id("1"), id("3"));
    assert.deepEqual(changed.identity, { status: "different", changed: ["datasets"], unknown: [] });
    assert.equal((await listExperiments(runs, { kind: "backtest" })).length, 3);
    assert.deepEqual(await listExperiments(runs, { status: "failed" }), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("allocation archival refuses synthetic records even during manual import", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ta-allocation-archive-"));
  try {
    const origin = join(dir, "origin");
    const runs = join(dir, "osengine-runs");
    for (const [key, source] of [
      ["a", "synthetic"],
      ["b", "archived"],
    ]) {
      const run = `alloc_${key.repeat(32)}`;
      const folder = join(origin, run);
      await mkdir(folder, { recursive: true });
      await write(folder, "request.json", { source, engine: "osengine" });
      await write(folder, "failure.json", { source, status: "failed", message: "test fixture error" });
    }
    assert.equal((await importExperiments(runs, origin)).stored, 1);
    const results = await listExperiments(runs, { kind: "allocation" });
    assert.equal(results.length, 1);
    assert.equal(results[0].id, `alloc_${"b".repeat(32)}`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
