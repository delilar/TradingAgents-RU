import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { runPaperCommand } from "../../dist/integrations/osengine/paper.js";

const configuration = {
  label: "TEST_ONLY",
  ticker: "SBER",
  initial_cash: 1000,
  lot: 1,
  commission_percent: 0.1,
  slippage_bps: 10,
  max_position_value: 500,
  max_order_lots: 2,
  max_loss_fraction: 0.1,
  strategy: { kind: "TEST_ONLY_THRESHOLD", buy_below: 95, sell_above: 105 },
};
const tick = (id, price) => ({
  id,
  ticker: "SBER",
  time: `2025-01-09T10:0${id}:00+03:00`,
  price,
  source: "TEST_ONLY_REPLAY",
});

test("TEST_ONLY durable session uses a later observation, handles duplicate data and recovers after reconnect", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-"));
  const root = join(folder, "osengine-runs");
  const run = (input, service) => runPaperCommand({}, input, root, undefined, service);
  try {
    const { session } = await run({ operation: "create", configuration });
    await run({ operation: "start", session });
    const signal = await run({ operation: "tick", session, tick: tick("1", 90) });
    assert.equal(signal.shares, 0);
    assert.equal(signal.orders[0].status, "pending");
    const fill = await run({ operation: "tick", session, tick: tick("2", 92) });
    assert.equal(fill.shares, 1);
    assert.ok(fill.cash < 908);
    const duplicate = await run({ operation: "tick", session, tick: tick("2", 92) });
    assert.equal(duplicate.cash, fill.cash);
    await assert.rejects(run({ operation: "tick", session, tick: tick("2", 93) }), /Conflicting/);
    await assert.rejects(
      run({ operation: "tick", session, tick: { ...tick("1", 91), id: "late" } }),
      /Out-of-order/,
    );
    const failedFeed = {
      getQuote: async () => {
        throw new Error("disconnected");
      },
    };
    await assert.rejects(
      run({ operation: "poll", session, observations: 1, interval_ms: 1000 }, failedFeed),
      /disconnected/,
    );
    const paused = await run({ operation: "status", session });
    assert.equal(paused.regime, "paused");
    assert.equal(paused.shares, 1);
    await run({ operation: "resume", session });
    await run({ operation: "tick", session, tick: tick("3", 110) });
    const closed = await run({ operation: "tick", session, tick: tick("4", 111) });
    assert.equal(closed.shares, 0);
    assert.ok(closed.cash > 1000);
    assert.equal(closed.label, "TEST_ONLY");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("TEST_ONLY emergency halt cancels pending orders and risk halt survives restarts", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-risk-"));
  const root = join(folder, "osengine-runs");
  const run = (input) => runPaperCommand({}, input, root);
  try {
    const { session } = await run({ operation: "create", configuration });
    await run({ operation: "start", session });
    await run({ operation: "order", session, order_id: "manual", side: "buy", lots: 2 });
    await run({ operation: "order", session, order_id: "manual", side: "buy", lots: 2 });
    await assert.rejects(
      run({ operation: "order", session, order_id: "manual", side: "buy", lots: 1 }),
      /Conflicting/,
    );
    await run({ operation: "halt", session });
    const halted = await run({ operation: "tick", session, tick: tick("1", 100) });
    assert.equal(halted.shares, 0);
    assert.equal(halted.orders.length, 1);
    assert.equal(halted.orders[0].status, "cancelled");
    await run({ operation: "resume", session });
    await run({ operation: "order", session, order_id: "funded", side: "buy", lots: 2 });
    await run({ operation: "tick", session, tick: tick("2", 100) });
    const loss = await run({ operation: "tick", session, tick: tick("3", 1) });
    assert.equal(loss.regime, "halted");
    assert.equal(loss.reason, "loss_limit");
    await assert.rejects(run({ operation: "resume", session }), /remain halted/);
    await assert.rejects(run({ operation: "pause", session }), /cannot be paused/);
    await assert.rejects(
      run({ operation: "order", session, order_id: "blocked", side: "buy", lots: 1 }),
      /refused/,
    );
    assert.equal((await run({ operation: "status", session })).regime, "halted");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("paper storage rolls back an interrupted write and retains previously accepted orders", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-crash-"));
  const root = join(folder, "osengine-runs");
  try {
    const { session } = await runPaperCommand({}, { operation: "create", configuration }, root);
    await runPaperCommand({}, { operation: "start", session }, root);
    await runPaperCommand(
      {},
      { operation: "order", session, order_id: "survives", side: "buy", lots: 1 },
      root,
    );
    const script =
      "const {DatabaseSync}=require('node:sqlite');const db=new DatabaseSync(process.argv[1]);db.exec('BEGIN IMMEDIATE');db.prepare('UPDATE sessions SET state=? WHERE id=?').run('{}',process.argv[2]);process.exit(9)";
    assert.throws(() =>
      execFileSync(
        process.execPath,
        ["-e", script, join(folder, "osengine-paper-tests", "paper.sqlite"), session],
        { stdio: "ignore" },
      ),
    );
    const recovered = await runPaperCommand({}, { operation: "status", session }, root);
    assert.equal(recovered.regime, "running");
    assert.equal(recovered.orders[0].id, "survives");
    assert.equal(recovered.orders[0].status, "pending");
    const filled = await runPaperCommand({}, { operation: "tick", session, tick: tick("1", 100) }, root);
    assert.equal(filled.shares, 1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("paper quote polling records explicit delayed ISS provenance and rejects close-only snapshots", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-paper-feed-"));
  const root = join(folder, "osengine-runs");
  try {
    const { session } = await runPaperCommand({}, { operation: "create", configuration }, root);
    await runPaperCommand({}, { operation: "start", session }, root);
    const source = {
      getQuote: async () => ({
        data: { price: 100, price_type: "last", updated_at: "2025-01-09T10:00:00+03:00" },
      }),
    };
    const result = await runPaperCommand(
      {},
      { operation: "poll", session, observations: 1, interval_ms: 1000 },
      root,
      undefined,
      source,
      () => Date.parse("2025-01-09T10:20:00+03:00"),
    );
    assert.equal(result.journal.find(({ kind }) => kind === "tick").event.source, "MOEX_ISS_DELAYED");
    const closeOnly = {
      getQuote: async () => ({ data: { price: 100, price_type: "close", updated_at: null } }),
    };
    await assert.rejects(
      runPaperCommand(
        {},
        { operation: "poll", session, observations: 1, interval_ms: 1000 },
        root,
        undefined,
        closeOnly,
      ),
    );
    assert.equal((await runPaperCommand({}, { operation: "status", session }, root)).regime, "paused");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
