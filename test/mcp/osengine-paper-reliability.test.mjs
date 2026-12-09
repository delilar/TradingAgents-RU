import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { runPaperCommand } from "../../dist/integrations/osengine/paper.js";
import { auditPaperSession } from "../../dist/integrations/osengine/paper-audit.js";

const configuration = {
  label: "TEST_ONLY",
  ticker: "SBER",
  initial_cash: 10000,
  lot: 1,
  commission_percent: 0.1,
  slippage_bps: 10,
  max_position_value: 2000,
  max_order_lots: 2,
  max_loss_fraction: 0.5,
  strategy: { kind: "TEST_ONLY_THRESHOLD", buy_below: 95, sell_above: 105 },
};
const at = (i, price = 100) => ({
  id: `observation-${i}`,
  ticker: "SBER",
  time: new Date(Date.UTC(2025, 0, 9, 10, i)).toISOString(),
  price,
  source: "TEST_ONLY_REPLAY",
});
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-paper-reliability-"));
  try {
    const root = join(folder, "osengine-runs");
    const run = (input, service, clock) => runPaperCommand({}, input, root, undefined, service, clock);
    const { session } = await run({ operation: "create", configuration });
    await run({ operation: "start", session });
    await fn({ folder, root, run, session });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
const childStatus = (root, session) => {
  const module = pathToFileURL(join(process.cwd(), "dist/integrations/osengine/paper.js")).href;
  const script = `import {runPaperCommand} from ${JSON.stringify(module)}; console.log(JSON.stringify(await runPaperCommand({}, {operation:'status',session:process.argv[2]},process.argv[1])));`;
  return JSON.parse(
    execFileSync(process.execPath, ["--input-type=module", "-e", script, root, session], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
};
test("full paper journal reconciles fills outside the last 100 displayed observations", async () =>
  fixture(async ({ root, run, session }) => {
    await run({ operation: "tick", session, tick: at(0, 90) });
    await run({ operation: "tick", session, tick: at(1, 92) });
    await run({ operation: "tick", session, tick: at(2, 110) });
    await run({ operation: "tick", session, tick: at(3, 111) });
    for (let i = 4; i < 145; i++) await run({ operation: "tick", session, tick: at(i) });
    const state = await run({ operation: "status", session });
    assert.equal(state.journal.length, 100);
    assert.equal(state.journal.filter((e) => e.kind === "fill").length, 0);
    const audit = auditPaperSession(root, session);
    assert.equal(audit.fills, 2);
    assert.equal(audit.shares, 0);
    assert.equal(audit.reconciled, true);
    assert.equal(audit.equity, state.equity);
  }));
test("simulated two-week disconnect persists across a fresh process and resume needs fresh event", async () =>
  fixture(async ({ root, run, session }) => {
    await run({ operation: "tick", session, tick: at(0, 90) });
    await run({ operation: "tick", session, tick: at(1, 92) });
    await assert.rejects(
      run(
        { operation: "poll", session, observations: 1, interval_ms: 1000 },
        {
          getQuote: async () => {
            throw Error("simulated long outage");
          },
        },
      ),
      /outage/,
    );
    const restored = childStatus(root, session);
    assert.equal(restored.regime, "paused");
    assert.equal(restored.reason, "feed_disconnected");
    assert.equal(restored.shares, 1);
    // Elapsed market clock is explicitly two weeks; no time acceleration is attributed to live uptime.
    await run({ operation: "resume", session });
    const later = { ...at(2), id: "after-two-weeks", time: "2025-01-23T10:00:00Z" };
    const resumed = await run({ operation: "tick", session, tick: later });
    assert.equal(resumed.shares, 1);
    assert.equal(auditPaperSession(root, session).reconciled, true);
  }));
test("older public quote pauses feed and cancels pending order; duplicates remain idempotent after restart", async () =>
  fixture(async ({ root, run, session }) => {
    const tick = at(0, 90);
    await run({ operation: "tick", session, tick });
    const previous = childStatus(root, session);
    assert.equal(previous.orders[0].status, "pending");
    await run({ operation: "tick", session, tick });
    assert.equal((await run({ operation: "status", session })).shares, 0);
    await assert.rejects(run({ operation: "tick", session, tick: { ...tick, price: 91 } }), /Conflicting/);
    const stale = {
      getQuote: async () => ({ data: { price: 92, price_type: "last", updated_at: "2025-01-09T09:00:00Z" } }),
    };
    await assert.rejects(
      run({ operation: "poll", session, observations: 1, interval_ms: 1000 }, stale, () =>
        Date.parse("2025-01-09T10:00:00Z"),
      ),
      /Out-of-order/,
    );
    const paused = childStatus(root, session);
    assert.equal(paused.regime, "paused");
    assert.equal(paused.orders[0].status, "cancelled");
    assert.equal(paused.shares, 0);
    await run({ operation: "halt", session });
    assert.equal(childStatus(root, session).regime, "halted");
    const audit = auditPaperSession(root, session);
    assert.equal(audit.reconciled, true);
    assert.equal(audit.halted_orders_cancelled, true);
  }));

test("public quote newer than last event still cannot fill when wall-clock stale or future", async () =>
  fixture(async ({ root, run, session }) => {
    await run({ operation: "tick", session, tick: at(0, 90) });
    const source = (updated_at) => ({
      getQuote: async () => ({ data: { price: 92, price_type: "last", updated_at } }),
    });
    const now = () => Date.parse("2025-01-23T10:00:00Z");
    await assert.rejects(
      run(
        { operation: "poll", session, observations: 1, interval_ms: 1000 },
        source("2025-01-10T10:00:00Z"),
        now,
      ),
      /Stale or future/,
    );
    let state = await run({ operation: "status", session });
    assert.equal(state.regime, "paused");
    assert.equal(state.shares, 0);
    assert.equal(state.orders[0].status, "cancelled");
    await run({ operation: "resume", session });
    await assert.rejects(
      run(
        { operation: "poll", session, observations: 1, interval_ms: 1000 },
        source("2025-01-23T10:02:00Z"),
        now,
      ),
      /Stale or future/,
    );
    state = await run({ operation: "status", session });
    assert.equal(state.regime, "paused");
    assert.equal(auditPaperSession(root, session).reconciled, true);
  }));
