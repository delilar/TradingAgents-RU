// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { createPublicMoexService } from "../../mcp/builtin/moex-public.js";
import { recordDataExposure } from "./data-exposure.js";

const ticker = z.string().regex(/^[A-Z0-9]{1,16}$/);
const id = z.string().regex(/^paper_[0-9a-f]{32}$/);
const timestamp = z.iso.datetime({ offset: true });
const configuration = z.strictObject({
  label: z.literal("TEST_ONLY"),
  feed_mode: z.enum(["public", "replay"]).optional(),
  ticker,
  initial_cash: z.number().positive().max(1e9),
  lot: z.number().int().positive().max(1000000),
  commission_percent: z.number().min(0).max(10),
  slippage_bps: z.number().min(0).max(1000),
  max_position_value: z.number().positive().max(1e9),
  max_order_lots: z.number().int().min(1).max(100),
  max_loss_fraction: z.number().gt(0).max(1),
  strategy: z
    .strictObject({
      kind: z.literal("TEST_ONLY_THRESHOLD"),
      buy_below: z.number().positive(),
      sell_above: z.number().positive(),
    })
    .refine((value) => value.buy_below < value.sell_above, "Thresholds must be ordered"),
});
export const paperTick = z.strictObject({
  id: z.string().min(1).max(120),
  ticker,
  time: timestamp,
  price: z.number().positive(),
  source: z.enum(["TEST_ONLY_REPLAY", "MOEX_ISS_DELAYED"]),
});
const control = z.strictObject({
  operation: z.enum(["start", "pause", "resume", "halt", "status"]),
  session: id,
});
export const paperInput = z.union([
  z.strictObject({ operation: z.literal("create"), configuration }),
  control,
  z.strictObject({ operation: z.literal("tick"), session: id, tick: paperTick }),
  z.strictObject({
    operation: z.literal("order"),
    session: id,
    order_id: z.string().min(1).max(80),
    side: z.enum(["buy", "sell"]),
    lots: z.number().int().positive(),
  }),
  z.strictObject({
    operation: z.literal("replay"),
    session: id,
    ticks: z.array(paperTick).min(1).max(10000),
  }),
  z.strictObject({
    operation: z.literal("poll"),
    session: id,
    observations: z.number().int().min(1).max(100),
    interval_ms: z.number().int().min(1000).max(60000),
  }),
]);
type Config = z.output<typeof configuration>;
type Tick = z.output<typeof paperTick>;
type State = {
  configuration: Config;
  regime: "created" | "running" | "paused" | "halted";
  cash: number;
  shares: number;
  price: number | null;
  last_time: string | null;
  reason: string | null;
  lifecycle_epoch?: number;
  label: "TEST_ONLY";
};
type Order = { id: string; side: "buy" | "sell"; lots: number; accepted_after: string | null };

export async function runPaperCommand(
  env: NodeJS.ProcessEnv,
  input: unknown,
  researchRuns: string,
  signal?: AbortSignal,
  service = createPublicMoexService(),
  clock: () => number = Date.now,
  exposureRoot: string = researchRuns,
) {
  const command = paperInput.parse(input);
  // This profile is intentionally separate from the market-research experiment database.
  const folder = join(dirname(researchRuns), "osengine-paper-tests");
  await mkdir(folder, { recursive: true });
  const db = new DatabaseSync(join(folder, "paper.sqlite"));
  db.exec(`PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
    CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, state TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS journal (seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES sessions(id), kind TEXT NOT NULL, body TEXT NOT NULL) STRICT;
    CREATE TABLE IF NOT EXISTS ticks (session TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(session,id)) STRICT;
    CREATE TABLE IF NOT EXISTS orders (session TEXT NOT NULL REFERENCES sessions(id), id TEXT NOT NULL, body TEXT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(session,id)) STRICT;`);
  const log = (session: string, kind: string, body: unknown) =>
    db
      .prepare("INSERT INTO journal(session,kind,body) VALUES(?,?,?)")
      .run(session, kind, JSON.stringify(body));
  const read = (session: string) => {
    const row = db.prepare("SELECT state FROM sessions WHERE id=?").get(session);
    if (typeof row?.state !== "string") throw new Error("Paper session not found");
    return JSON.parse(row.state) as State;
  };
  const persist = (session: string, state: State) =>
    db.prepare("UPDATE sessions SET state=? WHERE id=?").run(JSON.stringify(state), session);
  function transaction<T>(fn: () => T) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      db.exec("COMMIT");
      return value;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
  const enqueue = (session: string, state: State, order: Order) => {
    const existing = db.prepare("SELECT body FROM orders WHERE session=? AND id=?").get(session, order.id);
    if (existing) {
      const old = JSON.parse(String(existing.body)) as Order;
      if (old.side !== order.side || old.lots !== order.lots)
        throw new Error("Conflicting paper order identifier");
      return;
    }
    if (state.regime !== "running" || order.lots > state.configuration.max_order_lots)
      throw new Error("Paper order refused by lifecycle or lot risk limit");
    db.prepare("INSERT INTO orders VALUES(?,?,?,?)").run(session, order.id, JSON.stringify(order), "pending");
    log(session, "order_accepted", order);
  };
  const cancel = (session: string, reason: string) => {
    const orders = db
      .prepare("SELECT id FROM orders WHERE session=? AND status='pending' ORDER BY rowid")
      .all(session);
    db.prepare("UPDATE orders SET status='cancelled' WHERE session=? AND status='pending'").run(session);
    for (const { id } of orders) log(session, "order_cancelled", { id, reason });
  };
  const applyTick = (session: string, tick: Tick, poll?: { epoch: number; receivedAt: number }) =>
    transaction(() => {
      const state = read(session);
      if (poll && (state.regime !== "running" || (state.lifecycle_epoch ?? 0) !== poll.epoch)) return false;
      if (!poll && state.configuration.feed_mode === "public")
        throw Error("Public TEST_ONLY session only accepts quotes from its public poller");
      if (state.configuration.feed_mode === "replay" && tick.source !== "TEST_ONLY_REPLAY")
        throw Error("Replay TEST_ONLY session requires replay observations");
      if (tick.ticker !== state.configuration.ticker) throw new Error("Paper ticker mismatch");
      const digest = createHash("sha256").update(JSON.stringify(tick)).digest("hex");
      const previous = db.prepare("SELECT digest FROM ticks WHERE session=? AND id=?").get(session, tick.id);
      if (previous) {
        if (previous.digest !== digest) throw new Error("Conflicting paper tick identifier");
        if (poll && state.configuration.feed_mode === "public")
          log(session, "public_poll", {
            outcome: "duplicate",
            received_at: new Date(poll.receivedAt).toISOString(),
            quote_time: tick.time,
            id: tick.id,
          });
        return true;
      }
      if (state.last_time && Date.parse(tick.time) <= Date.parse(state.last_time))
        throw new Error("Out-of-order paper observation");
      db.prepare("INSERT INTO ticks VALUES(?,?,?)").run(session, tick.id, digest);
      state.price = tick.price;
      state.last_time = tick.time;
      const config = state.configuration;
      const equity = () => state.cash + state.shares * tick.price;
      if (equity() <= config.initial_cash * (1 - config.max_loss_fraction)) {
        state.regime = "halted";
        state.reason = "loss_limit";
        cancel(session, "loss_limit");
        log(session, "risk_halt", { equity: equity() });
      }
      if (state.regime === "running") {
        const pending = db
          .prepare("SELECT id,body FROM orders WHERE session=? AND status='pending' ORDER BY rowid")
          .all(session);
        for (const row of pending) {
          const order = JSON.parse(String(row.body)) as Order;
          if (order.accepted_after && Date.parse(order.accepted_after) >= Date.parse(tick.time)) continue;
          const shares = order.lots * config.lot;
          const price = tick.price * (1 + ((order.side === "buy" ? 1 : -1) * config.slippage_bps) / 10000);
          const value = shares * price;
          const commission = (value * config.commission_percent) / 100;
          const allowed =
            order.side === "buy"
              ? state.cash >= value + commission &&
                (state.shares + shares) * price <= config.max_position_value
              : state.shares >= shares;
          if (allowed) {
            state.cash += order.side === "buy" ? -value - commission : value - commission;
            state.shares += order.side === "buy" ? shares : -shares;
          }
          db.prepare("UPDATE orders SET status=? WHERE session=? AND id=?").run(
            allowed ? "filled" : "rejected",
            session,
            order.id,
          );
          log(session, allowed ? "fill" : "order_rejected", {
            id: order.id,
            side: order.side,
            shares,
            price,
            commission,
            reason: allowed ? null : "capital_position_or_inventory_limit",
            model: "TEST_ONLY next observed quote, no queue-depth model",
          });
        }
        // Signals run after fills and can execute only on a later observation.
        if (!db.prepare("SELECT 1 FROM orders WHERE session=? AND status='pending'").get(session)) {
          if (state.shares === 0 && tick.price < config.strategy.buy_below)
            enqueue(session, state, {
              id: `signal:${tick.id}`,
              side: "buy",
              lots: 1,
              accepted_after: tick.time,
            });
          else if (state.shares > 0 && tick.price > config.strategy.sell_above)
            enqueue(session, state, {
              id: `signal:${tick.id}`,
              side: "sell",
              lots: Math.min(config.max_order_lots, state.shares / config.lot),
              accepted_after: tick.time,
            });
        }
        if (equity() <= config.initial_cash * (1 - config.max_loss_fraction)) {
          state.regime = "halted";
          state.reason = "loss_limit_after_fill";
          cancel(session, "loss_limit_after_fill");
          log(session, "risk_halt", { equity: equity() });
        }
      }
      persist(session, state);
      log(session, "tick", { ...tick, equity: equity(), label: "TEST_ONLY" });
      if (poll && state.configuration.feed_mode === "public")
        log(session, "public_poll", {
          outcome: "new",
          received_at: new Date(poll.receivedAt).toISOString(),
          quote_time: tick.time,
          id: tick.id,
        });
      return true;
    });
  const snapshot = (session: string) => {
    const state = read(session);
    return {
      session,
      ...state,
      equity: state.cash + state.shares * (state.price ?? 0),
      orders: db
        .prepare("SELECT id,status,body FROM orders WHERE session=? ORDER BY rowid")
        .all(session)
        .map(({ body, ...rest }) => ({ ...rest, order: JSON.parse(String(body)) as unknown })),
      journal: db
        .prepare("SELECT seq,kind,body FROM journal WHERE session=? ORDER BY seq DESC LIMIT 100")
        .all(session)
        .map(({ body, ...rest }) => ({ ...rest, event: JSON.parse(String(body)) as unknown })),
      execution_model:
        "TEST_ONLY next observed quote, slippage and commission; delayed ISS snapshots or replay",
    };
  };
  try {
    signal?.throwIfAborted();
    if (command.operation === "create") {
      const session = `paper_${randomUUID().replaceAll("-", "")}`;
      transaction(() => {
        const state: State = {
          configuration: command.configuration,
          label: "TEST_ONLY",
          regime: "created",
          cash: command.configuration.initial_cash,
          shares: 0,
          price: null,
          last_time: null,
          reason: null,
          lifecycle_epoch: 0,
        };
        db.prepare("INSERT INTO sessions VALUES(?,?)").run(session, JSON.stringify(state));
        log(session, "created", { label: "TEST_ONLY", strategy: command.configuration.strategy });
      });
      return snapshot(session);
    }
    const session = command.session;
    if (command.operation === "tick") applyTick(session, command.tick);
    else if (command.operation === "replay") {
      for (const tick of command.ticks) {
        signal?.throwIfAborted();
        applyTick(session, tick);
      }
    } else if (command.operation === "order")
      transaction(() => {
        const state = read(session);
        enqueue(session, state, {
          id: command.order_id,
          side: command.side,
          lots: command.lots,
          accepted_after: state.last_time,
        });
      });
    else if (command.operation === "poll") {
      const starting = read(session);
      if (starting.configuration.feed_mode === "replay")
        throw Error("Replay TEST_ONLY session cannot poll public market data");
      const epoch = starting.lifecycle_epoch ?? 0;
      let failureReason = "feed_disconnected";
      try {
        for (let index = 0; index < command.observations; index++) {
          signal?.throwIfAborted();
          const state = read(session);
          if (state.regime !== "running" || (state.lifecycle_epoch ?? 0) !== epoch) break;
          // A snapshot can disclose market information even if the later freshness
          // gate refuses execution. Reserve its likely publication dates before GET.
          // Atomic exposure registration also rejects a previously sealed Holdout.
          const requestedAt = clock();
          if (!Number.isFinite(requestedAt)) throw Error("Invalid public paper clock");
          const day = (t: number) => new Date(t + 3 * 3600000).toISOString().slice(0, 10);
          const exposedFrom = day(requestedAt - 3600000),
            exposedTo = day(requestedAt + 120000);
          try {
            await recordDataExposure(exposureRoot, {
              campaign: "paper-public",
              actor: "TEST_ONLY public quotes",
              instrument: state.configuration.ticker,
              from: exposedFrom,
              to: exposedTo,
              purpose: "DEVELOPMENT",
              evidence: session,
            });
          } catch (error) {
            failureReason = "public_exposure_guard";
            throw error;
          }
          const quote = await service.getQuote({ ticker: state.configuration.ticker, board: "TQBR" }, signal);
          const data = z
            .object({ price: z.number().positive(), updated_at: timestamp, price_type: z.literal("last") })
            .parse(quote.data);
          // Delayed ISS snapshots may lag by 15 minutes. Older or future data must
          // never execute pending virtual orders, including after an outage.
          const now = clock();
          const age = now - Date.parse(data.updated_at);
          if (
            !Number.isFinite(now) ||
            age > 3_600_000 ||
            age < -60_000 ||
            day(Date.parse(data.updated_at)) < exposedFrom ||
            day(Date.parse(data.updated_at)) > exposedTo
          )
            throw new Error(
              "Stale or future public paper quote; maximum age is 60 minutes with 60 seconds future tolerance",
            );
          const applied = applyTick(
            session,
            {
              id: `iss:${data.updated_at}:${data.price}`,
              ticker: state.configuration.ticker,
              time: data.updated_at,
              price: data.price,
              source: "MOEX_ISS_DELAYED",
            },
            { epoch, receivedAt: now },
          );
          if (!applied) break;
          if (index + 1 < command.observations)
            await sleep(command.interval_ms, undefined, signal ? { signal } : {});
        }
      } catch (error) {
        transaction(() => {
          const state = read(session);
          if (state.regime === "running" && (state.lifecycle_epoch ?? 0) === epoch) {
            state.regime = "paused";
            state.reason = failureReason;
            state.lifecycle_epoch = epoch + 1;
            cancel(session, failureReason);
            persist(session, state);
            log(session, failureReason, { label: "TEST_ONLY", at: new Date().toISOString() });
          }
        });
        throw error;
      }
    } else if (command.operation !== "status")
      transaction(() => {
        const state = read(session);
        if (command.operation === "halt") {
          state.regime = "halted";
          state.reason = "emergency_stop";
          cancel(session, "emergency_stop");
        } else if (command.operation === "pause") {
          if (state.regime === "halted") throw new Error("Halted paper session cannot be paused");
          state.regime = "paused";
          state.reason = "operator_pause";
          cancel(session, "operator_pause");
        } else {
          if (command.operation === "start" && state.regime !== "created")
            throw new Error("Use resume to recover an existing paper session");
          if (state.reason?.startsWith("loss_limit"))
            throw new Error("Loss-limited TEST_ONLY session must remain halted");
          if (
            state.cash + state.shares * (state.price ?? 0) <=
            state.configuration.initial_cash * (1 - state.configuration.max_loss_fraction)
          )
            throw new Error("Paper equity is below the loss limit");
          state.regime = "running";
          state.reason = null;
        }
        state.lifecycle_epoch = (state.lifecycle_epoch ?? 0) + 1;
        persist(session, state);
        log(session, command.operation, { label: "TEST_ONLY" });
      });
    return snapshot(session);
  } finally {
    db.close();
  }
}
