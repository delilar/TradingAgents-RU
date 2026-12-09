import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import {
  prepareEventResearch,
  replayEventResearch,
  runEventResearch,
} from "../../dist/integrations/osengine/event-research-workflow.js";
import { reconstructReviewedL2 } from "../../dist/integrations/osengine/exchange-l2-source.js";
import { replayPrintParticipation } from "../../dist/integrations/osengine/exchange-print-model.js";
import { replayExperiment } from "../../dist/integrations/osengine/experiment-replay.js";
import {
  getExperiment,
  getExperimentArtifact,
  listExperiments,
} from "../../dist/integrations/osengine/experiment-store.js";

const printProtocol = "SBER-INTRADAY-PRINT-PARTICIPATION-01",
  l2Protocol = "GAZP-INTRADAY-L2-DEVELOPMENT-01";
const date = "2024-09-02",
  start = Date.parse(date + "T07:00:00Z"),
  signal = start + 60001,
  accept = signal + 100;
const iso = (t) => new Date(t).toISOString();
const sha = (b) => createHash("sha256").update(b).digest("hex");
async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "event-research-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "runs");
}
test("registered plan is immutable and missing trusted L2 evidence makes a persisted blocked result", async (t) => {
  const root = await fixture(t);
  const p = await prepareEventResearch(root, { protocol: l2Protocol });
  assert.deepEqual(await prepareEventResearch(root, { protocol: l2Protocol }), p);
  await assert.rejects(prepareEventResearch(root, { protocol: l2Protocol, coverage: "complete" }));
  const r = await runEventResearch(root, { plan_id: p.plan_id, source_directory: "nonexistent" });
  assert.equal(r.event_status, "UNDETERMINED");
  assert.equal(r.reason, "NO_REGISTERED_REVIEWED_L2_SOURCE");
  assert.equal(r.permits_admission, false);
  assert.equal((await getExperiment(root, r.run)).engine_version, "arc-exchange-event-v3");
  assert.equal((await getExperimentArtifact(root, r.run, "event-ledger.json")).result, null);
});
test("missing or changed event plan and sealed interval are refused before source I/O", async (t) => {
  const root = await fixture(t),
    p = await prepareEventResearch(root, { protocol: printProtocol });
  await assert.rejects(
    runEventResearch(root, { plan_id: "workflow_" + "0".repeat(32), source_directory: "never-read" }),
    /Unknown event research plan/,
  );
  await recordDataExposure(root, {
    campaign: "sealed-fixture",
    actor: "operator",
    instrument: "SBER",
    from: "2023-02-01",
    to: "2023-02-01",
    purpose: "SEALED_FINAL",
    evidence: "synthetic guard fixture",
  });
  await assert.rejects(
    runEventResearch(root, { plan_id: p.plan_id, source_directory: "never-read" }),
    /Sealed/,
  );
  assert.equal((await listExperiments(root)).length, 0);
  const db = new DatabaseSync(join(root, "..", "experiments.sqlite"));
  try {
    db.prepare("UPDATE agent_report SET body='{}' WHERE id=?").run(p.plan_id);
  } finally {
    db.close();
  }
  await assert.rejects(
    runEventResearch(root, { plan_id: p.plan_id, source_directory: "never-read" }),
    /altered event plan/,
  );
});
test("source identity failure creates a failed event experiment with null metric", async (t) => {
  const root = await fixture(t),
    p = await prepareEventResearch(root, { protocol: printProtocol });
  const r = await runEventResearch(root, { plan_id: p.plan_id, source_directory: "never-read" });
  assert.equal(r.event_status, "UNDETERMINED");
  assert.equal(r.metrics.net_profit, null);
  assert.equal((await getExperiment(root, r.run)).status, "failed");
});
test("observed print model uses worst observed price, one adverse tick and actual input volume cap", () => {
  const c = {
    tradingDate: date,
    phases: [],
    fullDayPhasesVerified: false,
    signalBar: { start, end: start + 60000 },
    finalizedAt: start + 60000,
    availableAt: signal,
    signalAt: signal,
    submittedAt: signal,
    acceptedAt: start + 120000,
  };
  const b = {
    start: start + 120000,
    end: start + 180000,
    rows: 100,
    volumeLots: 500,
    lowTicks: 10100,
    highTicks: 10200,
  };
  const o = {
    side: "BUY",
    type: "MARKET",
    lots: 5,
    lotSize: 10,
    tickSize: 0.01,
    slippageSteps: 1,
    commissionFraction: 0.001,
  };
  const r = replayPrintParticipation(c, b, o, b.end);
  assert.equal(r.status, "FILLED");
  assert.equal(r.fills[0].fillTicks, 10201);
  assert.equal(r.fills[0].at, b.end);
  assert.equal(r.fills[0].basis, "MODELED_PRINT_PARTICIPATION");
  assert.equal(r.permits_admission, false);
  assert.equal(replayPrintParticipation(c, b, { ...o, lots: 6 }, b.end).reason, "PRINT_PARTICIPATION_CAP");
  assert.equal(replayPrintParticipation({ ...c, signalAt: b.start + 1 }, b, o, b.end).status, "UNDETERMINED");
  assert.equal(
    replayPrintParticipation({ ...c, fullDayPhasesVerified: true }, b, o, b.end).status,
    "UNDETERMINED",
  );
});
function reviewedFixture() {
  const phase = { start, end: start + 3600000, kind: "CONTINUOUS" };
  const source = {
    scope: "DEVELOPMENT_ONLY",
    initialCapital: 1000,
    corporateEvents: "VERIFIED_NONE",
    periodsPerYear: 1,
    marks: [
      { time: iso(start), prices: { GAZP: 100 } },
      { time: iso(signal), prices: { GAZP: 100 } },
      { time: iso(accept + 50001), prices: { GAZP: 101 } },
    ],
    decisions: [
      {
        symbol: "GAZP",
        clock: {
          tradingDate: date,
          phases: [phase],
          fullDayPhasesVerified: true,
          signalBar: { start, end: start + 60000 },
          finalizedAt: start + 60000,
          availableAt: signal,
          signalAt: signal,
          submittedAt: signal,
          acceptedAt: accept,
        },
        feed: {
          kind: "L2",
          complete: true,
          tradesComplete: true,
          from: accept - 10,
          to: accept + 50000,
          phases: [phase],
          events: [
            {
              kind: "BOOK",
              at: accept - 1,
              seq: 1,
              bids: [{ id: "bid", priceTicks: 9999, lots: 3 }],
              asks: [{ id: "ask", priceTicks: 10000, lots: 3 }],
            },
          ],
        },
        order: {
          side: "BUY",
          type: "MARKET",
          lots: 1,
          lotSize: 1,
          tickSize: 0.01,
          slippageSteps: 0,
          commissionFraction: 0,
          acceptedSeq: 2,
        },
        through: accept + 50000,
        sizing: {
          schema_version: 1,
          model: { mode: "fixed_volume", target_shares: 1 },
          context: {
            decision_at: iso(signal),
            equity: 1000,
            cash: 1000,
            reference_price: 100,
            native_shares_per_contract: 1,
            exchange_lot_shares: 1,
            max_position_value: 1000,
            max_aggregate_exposure: 1000,
            current_aggregate_exposure: 0,
            existing_shares: 0,
            available_volume_shares: 100,
            max_volume_fraction: 1,
            commission_fraction: 0,
            slippage_steps: 0,
            tick_size: 0.01,
            fixed_order_fee: 0,
          },
          closed_bars: [],
        },
      },
    ],
  };
  const raw = Buffer.from(JSON.stringify(source));
  const review = Buffer.from(
    JSON.stringify({
      schema_version: 1,
      ticker: "GAZP",
      from: date,
      to: date,
      source_sha256: sha(raw),
      review_authority: "SYNTHETIC_TEST_REVIEW",
      actual_order_acceptance: true,
      actual_clock_availability: true,
      actual_phase_coverage: true,
      actual_order_book_coverage: true,
      sequence_coverage: "CONTIGUOUS_RECORD_SEQUENCE",
      corporate_coverage: "VERIFIED_NONE",
      permits_admission: false,
    }),
  );
  const binding = {
    ticker: "GAZP",
    from: date,
    to: date,
    sourcePath: "fixture",
    sourceSha256: sha(raw),
    reviewPath: "fixture.review",
    reviewSha256: sha(review),
    reviewAuthority: "SYNTHETIC_TEST_REVIEW",
  };
  return { binding, raw, review };
}
test("reviewed L2 adapter strict source pin and scope checks connect to existing v3 ledger on an isolated synthetic oracle", () => {
  const { binding, raw, review } = reviewedFixture();
  const x = reconstructReviewedL2(binding, raw, review);
  assert.equal(x.result.status, "MODELED");
  assert.equal(x.result.ledger.net_pnl, 1);
  assert.equal(x.result.permits_admission, false);
  assert.throws(
    () => reconstructReviewedL2({ ...binding, sourceSha256: "0".repeat(64) }, raw, review),
    /digest/,
  );
  assert.throws(() => reconstructReviewedL2({ ...binding, ticker: "SBER" }, raw, review), /scope/);
  const tampered = Buffer.from(JSON.stringify({ ...JSON.parse(review), actual_order_book_coverage: false }));
  assert.throws(() => reconstructReviewedL2({ ...binding, reviewSha256: sha(tampered) }, raw, tampered));
});
const source = resolve(import.meta.dirname, "../../../../work/arc");
const prints = join(source, "exchange-clock-2023/sources/tbank-trades-2023-02-01.csv.gz");
test("local registered historical print control reconstructs independent rows and can replay from SQLite only", {
  skip: !existsSync(prints) && "Pinned local development archive unavailable",
}, async (t) => {
  const root = await fixture(t),
    p = await prepareEventResearch(root, { protocol: printProtocol });
  const r = await runEventResearch(root, { plan_id: p.plan_id, source_directory: source });
  assert.equal(r.event_status, "MODELED");
  assert.equal(r.result.corporate_status, "UNVERIFIED_EXCLUDED_FROM_PRICE_ONLY_LEDGER");
  assert.ok(Math.abs(r.result.ledger.net_pnl + 9.7733) < 1e-8);
  assert.equal(r.result.orders.length, 2);
  assert.ok(r.result.orders.every((o) => o.result.fills[0].basis === "MODELED_PRINT_PARTICIPATION"));
  const stored = await getExperiment(root, r.run);
  assert.equal(stored.verdict, "NEEDS_MORE_TESTING");
  assert.equal(stored.engine_version, "arc-exchange-event-v3");
  const repeated = await replayExperiment({}, root, r.run);
  assert.equal(repeated.identity.status, "same_inputs");
  const r2 = await getExperimentArtifact(root, repeated.repeated, "event-ledger.json");
  assert.deepEqual(r2.result, r.result);
});
