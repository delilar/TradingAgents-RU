import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  configureDeferredAllocation,
  deferredAllocationStatus,
  resumeDeferredAllocation,
} from "../../dist/integrations/osengine/allocation-deferred.js";

test("deferred real allocation persists and waits when no accepted candidates exist", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-deferred-"));
  const root = join(folder, "osengine-runs");
  try {
    assert.equal((await deferredAllocationStatus(root)).status, "NOT_CONFIGURED");
    await configureDeferredAllocation(root, {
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
    await resumeDeferredAllocation({}, root);
    const state = await deferredAllocationStatus(root);
    assert.equal(state.status, "WAITING_FOR_ACCEPT");
    assert.equal(state.eligible_count, 0);
    assert.deepEqual(state.attempts, []);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
