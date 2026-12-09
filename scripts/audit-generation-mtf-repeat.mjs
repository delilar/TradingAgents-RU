// SPDX-License-Identifier: Apache-2.0
// Run offline against ADR-0013's preserved outputs. Native civil clock values
// are projected onto a neutral UTC axis solely to take interval differences.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import pins from "../docs/evidence/generation-native-tabs-adr0013.json" with { type: "json" };

const halfHour = 1800000;
const nativeTime = (s) => Date.parse(s + "Z");
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

function parseBars(text, duration) {
  return text
    .trimEnd()
    .split(/\r?\n/)
    .map((line) => {
      const [d, t, , , , close] = line.split(",");
      const start = Date.UTC(
        +d.slice(0, 4),
        +d.slice(4, 6) - 1,
        +d.slice(6),
        +t.slice(0, 2),
        +t.slice(2, 4),
        +t.slice(4),
      );
      return { start, end: start + duration, close: Number(close) };
    });
}

// A fresh, stateless decision replay. Late/unclosed or not-yet-delivered bars
// cannot enter the lookback. Conflicting duplicate bars and missing intervals
// must not silently advance a signal or make an unready lookback usable.
export function completedSignalAt(t, primary, higher, period = 2) {
  function snapshot(bars, width) {
    const eligible = bars.filter((b) => b.end <= t && (b.available ?? b.end) <= t);
    if (eligible.length <= period) return { reason: "WARMUP" };
    const retained = eligible.slice(-period - 1);
    if (
      retained.some(
        (b, i) =>
          !Number.isFinite(b.close) ||
          b.start + width !== b.end ||
          (b.available ?? b.end) < b.end ||
          (i > 0 && b.start !== retained[i - 1].end),
      )
    )
      return { reason: "INVALID_LOOKBACK" };
    const last = retained.at(-1);
    if (t - last.end >= width) return { reason: "STALE" };
    return { end: last.end, close: last.close, reference: retained[0].close };
  }
  const p = snapshot(primary, halfHour),
    h = snapshot(higher, 2 * halfHour);
  if (p.reason || h.reason) return { signal: p.reason ?? h.reason, p, h };
  if (p.end !== t || h.end > p.end) return { signal: "CLOCK_MISMATCH", p, h };
  const signal =
    p.close < p.reference || h.close < h.reference
      ? "Sell"
      : p.close > p.reference && h.close > h.reference
        ? "Buy"
        : "Hold";
  return { signal, p, h };
}

// Model two serial deliveries at a shared close. This is a sensitivity check
// on the completed-bar policy, not a reconstruction of the native callbacks.
export function replayCloseCallbacks(primary, higher, firstSource) {
  assert.ok(firstSource === "Min30" || firstSource === "Hour1");
  const events = [
    ...primary.map((bar) => ({ source: "Min30", bar })),
    ...higher.map((bar) => ({ source: "Hour1", bar })),
  ].sort(
    (a, b) => a.bar.end - b.bar.end || Number(b.source === firstSource) - Number(a.source === firstSource),
  );
  const received = { Min30: [], Hour1: [] };
  const decisions = [];
  for (const { source, bar } of events) {
    received[source].push(bar);
    if (decisions.at(-1)?.t === bar.end) continue;
    const { signal } = completedSignalAt(bar.end, received.Min30, received.Hour1);
    if (["Buy", "Sell", "Hold"].includes(signal)) decisions.push({ t: bar.end, signal });
  }
  return decisions;
}

export async function auditMtfRepeat(dir) {
  const inputDigests = {};
  async function pinned(name) {
    const bytes = await readFile(join(dir, name));
    const hash = digest(bytes);
    assert.equal(hash, pins.raw_sha256[name], name);
    inputDigests[name] = hash;
    return bytes.toString("utf8");
  }
  const primary = parseBars(await pinned("bin/Data/Set_TESTONLY/FIXA/Min30/FIXA.txt"), halfHour);
  const higher = parseBars(await pinned("bin/Data/Set_TESTONLY/FIXA/Hour1/FIXA.txt"), 2 * halfHour);
  const logs = async (name) =>
    (await pinned(name + ".jsonl"))
      .trimEnd()
      .split(/\r?\n/)
      .map((l) => JSON.parse(l));
  const runs = [];
  for (const name of ["mtf-attempt1", "adapter-mtf"]) {
    const events = await logs(name);
    assert.equal(events.at(-1).type, "complete");
    const reports = events.filter((e) => e.type === "tester_get_report");
    assert.equal(reports.length, 1);
    const r = reports[0].v.value,
      exp = r.execution_export;
    assert.equal(exp.complete, true);
    assert.deepEqual(exp.issues, []);
    const robot = r.robots[0];
    assert.deepEqual(robot.parameters, [{ name: "Lookback", type: "Int", value: "2" }]);
    assert.deepEqual(
      robot.sources.map((s) => [s.security, s.timeframe]),
      [
        ["FIXA.txt", "Min30"],
        ["FIXA.txt", "Hour1"],
      ],
    );
    const orders = new Map(exp.orders.map((o) => [o.order_ref, o]));
    assert.equal(orders.size, exp.rows.length);
    assert.equal(new Set(exp.rows.map((r) => r.order_ref)).size, orders.size);
    const rows = exp.rows
      .map((fill) => {
        const o = orders.get(fill.order_ref);
        assert.ok(o && o.state === "Done" && o.side === fill.side && o.type_order === "Market");
        const create = nativeTime(o.time_create_native),
          filled = nativeTime(fill.time_native);
        const diagnostic = completedSignalAt(create, primary, higher);
        return {
          create: o.time_create_native,
          filled: fill.time_native,
          side: fill.side,
          symbol: fill.symbol,
          quantity: fill.native_quantity,
          price: fill.price,
          lag_minutes: (filled - create) / 60000,
          causal_signal: diagnostic.signal,
        };
      })
      .sort((a, b) => a.filled.localeCompare(b.filled));
    assert.equal(new Set(rows.map((r) => r.filled)).size, rows.length);
    const counts = {};
    for (const row of rows) {
      const key = row.side + "_vs_" + row.causal_signal;
      counts[key] = (counts[key] ?? 0) + 1;
    }
    runs.push({ name, counts, rows });
  }
  const [first, second] = runs;
  assert.equal(first.rows.length, second.rows.length);
  const deltas = first.rows.map((a, i) => {
    const b = second.rows[i];
    assert.equal(a.side, b.side);
    assert.equal(a.quantity, b.quantity);
    assert.equal(a.symbol, b.symbol);
    return {
      side: a.side,
      order_shift_minutes: (nativeTime(b.create) - nativeTime(a.create)) / 60000,
      fill_shift_minutes: (nativeTime(b.filled) - nativeTime(a.filled)) / 60000,
      price_equal: a.price === b.price,
    };
  });
  const pair = await logs("pair-optimizer-confirmed");
  assert.equal(pair.find((e) => e.type === "optimizer_bot_set").v.value.strategy_name, "EnginePair");
  assert.deepEqual(pair.find((e) => e.type === "optimizer_bot_tab_get_config").v.value, {
    tabs: [],
    count: 0,
  });
  assert.match(pair.find((e) => e.type === "expected-rejection").v, /not found/);
  const primaryFirst = replayCloseCallbacks(primary, higher, "Min30");
  const higherFirst = replayCloseCallbacks(primary, higher, "Hour1");
  assert.deepEqual(primaryFirst, higherFirst);
  return {
    scope: "TEST_ONLY_OFFLINE",
    input_digests: inputDigests,
    runs,
    deltas,
    modeled_serial_callbacks: {
      decisions: primaryFirst.length,
      sha256: digest(JSON.stringify(primaryFirst)),
      equal_in_both_orders: true,
    },
    first_order_evidence: completedSignalAt(nativeTime(first.rows[0].create), primary, higher),
    first_sell_evidence: completedSignalAt(
      nativeTime(first.rows.find((r) => r.side === "Sell").create),
      primary,
      higher,
    ),
    pair_optimizer: "NO_CONFIGURABLE_TAB",
    native_callbacks_measured: false,
    permits_native_mtf: false,
    permits_admission: false,
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const archive = resolve(import.meta.dirname, "../../../work/arc/arc-runtime-adr0013/topology");
  console.log(JSON.stringify(await auditMtfRepeat(archive), null, 2));
}
