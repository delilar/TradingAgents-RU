import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { allocationJournal } from "../../dist/integrations/osengine/allocation-native.js";
import { computeAllocation } from "../../dist/integrations/osengine/allocation-math.js";
import { createAllocationFixture, runAllocation } from "../../dist/integrations/osengine/allocation.js";
import { replayPortfolio } from "../../dist/integrations/osengine/allocation-replay.js";
import { archiveExperiment } from "../../dist/integrations/osengine/experiment-store.js";

test("Allocation fixture gives deterministic, normalized HRP, ranked correlations and isolated reports", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-allocation-"));
  try {
    const first = createAllocationFixture();
    const second = createAllocationFixture();
    assert.deepEqual(first, second);
    const result = await runAllocation({}, first, join(folder, "osengine-runs"));
    assert.match(result.folder, /osengine-allocation-tests/);
    assert.equal(result.replay.status, "COMPLETE");
    assert.equal(result.replay.max_concurrent, 3);
    assert.deepEqual(
      result.replay.filled.map((row) => row.shares),
      [40, 40, 40],
    );
    assert.ok(Math.abs(Object.values(result.weights).reduce((a, b) => a + b) - 1) < 1e-10);
    assert.ok(result.correlation.matrix[0][1] > 0.999999);
    assert.equal(result.hrp.merges.length, 2);
    assert.ok(
      result.clustering.some((group) => group.includes("synthetic_a") && group.includes("synthetic_b")),
    );
    const raw = JSON.parse(await readFile(join(result.folder, "summary.json"), "utf8"));
    assert.equal(raw.source, "synthetic");
    for (const linkage of ["single", "complete", "average", "ward"]) {
      const alternate = computeAllocation(first.series, {
        ...first.settings,
        linkage,
        correlation: "spearman",
        covariance: "shrinkage",
      });
      assert.equal(alternate.merges.length, 2);
      assert.ok(Object.values(alternate.weights).every((w) => Number.isFinite(w) && w > 0));
    }
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("Replay consumes shared capital and daily volume, and never invents a fill when exit liquidity is insufficient", () => {
  const fixture = createAllocationFixture();
  const trade = fixture.trades[0];
  const trades = [trade, { ...trade, id: "synthetic_b" }];
  const weights = { synthetic_a: 0.5, synthetic_b: 0.5 };
  const limits = { ...fixture.limits, capital: 1000 };
  const series = fixture.quotes.filter((quote) => quote.instrument === trade.instrument);
  const result = replayPortfolio(trades, series, weights, limits);
  assert.equal(result.max_concurrent, 1);
  assert.ok(result.cash >= 1000);
  assert.ok(result.rejected.some(({ reason }) => reason === "capital_lot_or_volume_limit"));
  const broken = series.map((quote) =>
    quote.date === trade.close.slice(0, 10) ? { ...quote, volume_shares: 0 } : quote,
  );
  const failure = replayPortfolio(trades, broken, weights, limits);
  assert.equal(failure.status, "INCOMPLETE");
  assert.equal(failure.open_positions, 1);
  assert.ok(failure.rejected.some(({ reason }) => reason === "exit_volume_limit_no_supported_fill"));
  assert.throws(
    () => replayPortfolio(trades, broken.slice(1), weights, limits),
    /requires observed market volume/i,
  );
});

test("Native journal carries one return at each explicit calendar bucket in the position-loader format", () => {
  const fixture = createAllocationFixture();
  const journal = allocationJournal(fixture.series[0].id, fixture.periods, fixture.series[0].returns)
    .trimEnd()
    .split("\n");
  assert.equal(journal.length, fixture.periods.length);
  const first = journal[0].split("#");
  assert.equal(first.length, 25);
  assert.equal(Number(first[3].replace(",", ".")), fixture.series[0].returns[0] * 100);
  assert.equal(first[5].split("@")[15], "01.01.2024 12:00:00");
});

test("Archived Allocation rejects a candidate without ACCEPT prior to opening any terminal connection", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-allocation-"));
  try {
    const root = join(folder, "osengine-runs");
    const id = `val_${"a".repeat(32)}`;
    await mkdir(join(root, id), { recursive: true });
    await writeFile(
      join(root, id, "summary.json"),
      JSON.stringify({ run: id, status: "completed", verdict: "REJECT" }),
    );
    await archiveExperiment(root, id);
    const fixture = createAllocationFixture();
    await assert.rejects(
      runAllocation(
        { OSENGINE_LOCAL_DATA_DIR: folder },
        {
          source: "archived",
          engine: "osengine",
          settings: fixture.settings,
          limits: fixture.limits,
          candidates: [
            { validation_run: id, test_run: `ta_${"c".repeat(32)}`, lot_size: 1 },
            { validation_run: `val_${"b".repeat(32)}`, test_run: `ta_${"d".repeat(32)}`, lot_size: 1 },
          ],
        },
        root,
      ),
      /lacks an independent ACCEPT/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
