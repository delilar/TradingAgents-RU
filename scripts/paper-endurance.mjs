// Bounded, resumable public TEST_ONLY operation. Never invokes a broker or an OsEngine instance.
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { runPaperCommand } from "../dist/integrations/osengine/paper.js";
import { auditPaperSession } from "../dist/integrations/osengine/paper-audit.js";

const directory = resolve(import.meta.dirname, "../../../work/arc/paper-endurance-v1");
const root = join(directory, "osengine-runs");
const exposureRoot = resolve(import.meta.dirname, "../../../work/osoptimizer/osengine-runs");
await mkdir(directory, { recursive: true });
const planPath = join(directory, "protocol.json");
const configuration = {
  label: "TEST_ONLY",
  feed_mode: "public",
  ticker: "SBER",
  initial_cash: 100000,
  lot: 10,
  commission_percent: 0.05,
  slippage_bps: 3,
  max_position_value: 20000,
  max_order_lots: 1,
  max_loss_fraction: 0.05,
  strategy: { kind: "TEST_ONLY_THRESHOLD", buy_below: 10000, sell_above: 10001 },
};
// Deliberately mechanical test threshold, never a recommendation or ACCEPT candidate.
const criteria = {
  min_observed_wall_hours: 72,
  min_days_with_new_quotes: 3,
  min_new_quotes_per_day: 15,
  planned_poll_interval_ms: 60000,
  source: "MOEX_ISS_DELAYED",
  allow_synthetic: false,
  required: "ledger reconciliation; unique actual observations; restart/disconnect recovery; no live orders",
};
const run = (input) => runPaperCommand({}, input, root, undefined, undefined, undefined, exposureRoot);
let plan;
try {
  plan = JSON.parse(await readFile(planPath, "utf8"));
} catch (error) {
  if (error.code !== "ENOENT") throw error;
  if (process.argv[2] !== "init") throw Error("Run init before the first public observation.");
  const created = await run({ operation: "create", configuration });
  plan = {
    version: "PAPER-ENDURANCE-01",
    session: created.session,
    classification: "TEST_ONLY",
    created_at: new Date().toISOString(),
    configuration,
    criteria,
  };
  await writeFile(planPath, JSON.stringify(plan, null, 2), { flag: "wx" });
}
if (
  JSON.stringify(plan.configuration) !== JSON.stringify(configuration) ||
  JSON.stringify(plan.criteria) !== JSON.stringify(criteria)
)
  throw Error("Endurance protocol mismatch");
const session = plan.session;
const command = process.argv[2];
async function poll(observations) {
  const state = await run({ operation: "status", session });
  if (state.regime === "created") await run({ operation: "start", session });
  else if (state.regime === "paused" && state.reason === "feed_disconnected")
    await run({ operation: "resume", session });
  await run({ operation: "poll", session, observations, interval_ms: criteria.planned_poll_interval_ms });
}

async function report() {
  const db = new DatabaseSync(join(directory, "osengine-paper-tests", "paper.sqlite"), { readOnly: true });
  try {
    const pollEvents = db
      .prepare("SELECT body FROM journal WHERE session=? AND kind='public_poll' ORDER BY seq")
      .all(session)
      .map((row) => JSON.parse(row.body));
    const newEvents = pollEvents.filter((e) => e.outcome === "new");
    const dayCounts = {};
    for (const e of newEvents) {
      const localDay = new Date(Date.parse(e.quote_time) + 3 * 3600000).toISOString().slice(0, 10);
      dayCounts[localDay] = (dayCounts[localDay] ?? 0) + 1;
    }
    const duration =
      newEvents.length > 1
        ? (Date.parse(newEvents.at(-1).received_at) - Date.parse(newEvents[0].received_at)) / 3600000
        : 0;
    const outages = Number(
      db
        .prepare("SELECT COUNT(*) AS n FROM journal WHERE session=? AND kind='feed_disconnected'")
        .get(session).n,
    );
    const audit = auditPaperSession(root, session);
    const qualifyingDays = Object.values(dayCounts).filter(
      (n) => n >= criteria.min_new_quotes_per_day,
    ).length;
    const progress = {
      kind: plan.version,
      session,
      classification: "TEST_ONLY",
      measured_wall_hours: duration,
      day_counts: dayCounts,
      poll_responses: pollEvents.length,
      distinct_quotes: newEvents.length,
      first_observation: newEvents[0] ?? null,
      last_observation: newEvents.at(-1) ?? null,
      feed_failures: outages,
      audit,
      quantitative_observation_threshold_met:
        duration >= criteria.min_observed_wall_hours &&
        qualifyingDays >= criteria.min_days_with_new_quotes &&
        audit.reconciled,
      status: "PENDING_OPERATIONAL_REVIEW",
    };
    // Threshold achievement alone cannot certify outage/restart and session-period coverage.
    await writeFile(join(directory, "latest-progress.json"), JSON.stringify(progress, null, 2));
    return progress;
  } finally {
    db.close();
  }
}

// All mutating invocations acquire the same single-runner lock. A crash leaves an
// explicit blocker; operator verifies the recorded PID before removing a stale lock.
const lock = join(directory, "poller.lock");
if (command === "report") console.log(JSON.stringify(await report(), null, 2));
else if (command === "stop") {
  // Operator may pause the virtual session during an in-flight fetch; its
  // lifecycle epoch prevents that response from filling an order.
  const state = await run({ operation: "status", session });
  if (state.regime === "running" || state.regime === "created") await run({ operation: "pause", session });
  console.log(JSON.stringify(await report(), null, 2));
} else {
  if (!["init", "poll", "worker"].includes(command)) throw Error("Use init, poll, worker, report or stop");
  await writeFile(
    lock,
    JSON.stringify({ pid: process.pid, session, started_at: new Date().toISOString(), command }),
    { flag: "wx" },
  );
  try {
    if (command !== "worker") {
      const observations = Number(process.argv[3] ?? 1);
      if (!Number.isInteger(observations) || observations < 1 || observations > 10)
        throw Error("Use 1–10 actual polls, each sixty seconds apart");
      try {
        await poll(observations);
      } catch (error) {
        console.error("Public poll did not yield a verified observation:", error.message);
        process.exitCode = 1;
      }
      console.log(JSON.stringify(await report(), null, 2));
    } else {
      // The 72 observed-hour target spans a weekend in the initial plan.
      // Bound process lifetime to five calendar days from protocol creation.
      const deadline = Date.parse(plan.created_at) + 120 * 3600000;
      console.log(
        JSON.stringify({
          kind: "worker_start",
          pid: process.pid,
          deadline: new Date(deadline).toISOString(),
          session,
        }),
      );
      while (Date.now() < deadline) {
        const state = await run({ operation: "status", session });
        if (state.regime === "halted" || state.reason === "operator_pause") {
          console.log(
            JSON.stringify({ kind: "worker_stop", reason: state.reason, at: new Date().toISOString() }),
          );
          break;
        }
        const moscow = new Date(Date.now() + 3 * 3600000);
        const minute = moscow.getUTCHours() * 60 + moscow.getUTCMinutes();
        // Avoid nighttime and weekend polling. Freshness guard and source validation
        // still decide eligibility during the broad weekday window.
        const scheduled =
          moscow.getUTCDay() > 0 && moscow.getUTCDay() < 6 && minute >= 10 * 60 + 20 && minute < 24 * 60;
        if (scheduled) {
          try {
            await poll(1);
          } catch (error) {
            console.error(
              JSON.stringify({ kind: "poll_failure", at: new Date().toISOString(), message: error.message }),
            );
          }
          const progress = await report();
          console.log(
            JSON.stringify({
              kind: "worker_progress",
              at: new Date().toISOString(),
              distinct_quotes: progress.distinct_quotes,
              feed_failures: progress.feed_failures,
              reconciled: progress.audit.reconciled,
            }),
          );
          if (!progress.audit.reconciled) {
            await run({ operation: "halt", session });
            break;
          }
        }
        await sleep(Math.min(60000, Math.max(0, deadline - Date.now())));
      }
      const final = await run({ operation: "status", session });
      if (final.regime === "running") await run({ operation: "pause", session });
      console.log(JSON.stringify({ kind: "worker_finished", ...(await report()) }));
    }
  } finally {
    await unlink(lock);
  }
}
