// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sberDailySignals } from "../../dist/integrations/osengine/sber-daily-signal.js";

function candles(closes) {
  return closes.map((close, i) => ({
    date: new Date(Date.UTC(2023, 0, 1 + i)).toISOString().slice(0, 10),
    prices: [close, close, close, close, 0],
  }));
}
const rising = candles([200, ...Array.from({ length: 20 }, (_, i) => 101 + i)]);

test("native EMA seed is at index=period over observations 1..period; rounded alpha and warmup exact", () => {
  const series = sberDailySignals(rising);
  assert.equal(series[4].ema_fast, 0);
  assert.equal(series[5].ema_fast, 103);
  assert.equal(series[6].ema_fast, 103.99999999);
  assert.equal(series[14].ema_slow, 0);
  assert.equal(series[14].ready, false);
  assert.equal(series[15].ema_slow, 108);
  assert.equal(series[15].ready, true);
  assert.equal(series[15].eligible, true);
  // Slow EMA=100, then an exact halfway case at scale 1e8 retains even quotient.
  const tie = sberDailySignals(
    candles(Array.from({ length: 17 }, (_, i) => (i === 16 ? 100.00000004 : 100))),
  );
  assert.equal(tie[16].ema_slow, 100);
  const odd = sberDailySignals(
    candles(Array.from({ length: 17 }, (_, i) => (i === 16 ? 100.00000012 : 100))),
  );
  assert.equal(odd[16].ema_slow, 100.00000002);
});

test("completed prefix determines signals without future price and ties are ineligible", () => {
  assert.deepEqual(sberDailySignals(rising.slice(0, 16)), sberDailySignals(rising).slice(0, 16));
  const flat = sberDailySignals(candles(Array(17).fill(100)));
  assert.ok(flat.every((x) => !x.eligible));
  const descending = sberDailySignals(candles(Array.from({ length: 20 }, (_, i) => 200 - i)));
  assert.ok(descending.every((x) => !x.eligible));
});

test("rejects malformed or duplicated dates and unsupported closes", () => {
  assert.throws(() => sberDailySignals([rising[0], rising[0]]), /session date/);
  assert.throws(() => sberDailySignals([rising[1], rising[0]]), /session date/);
  assert.throws(() => sberDailySignals([{ ...rising[0], date: "2023-02-30" }]), /session date/);
  assert.throws(() => sberDailySignals(candles([Number.NaN])), /precision/);
  assert.throws(() => sberDailySignals(candles([1.000000001])), /precision/);
});

const root = fileURLToPath(new URL("../../../../work/arc/", import.meta.url));
const raw =
  root + "sber-lot-conditional-v1-followup/bin/Data/Set_TA_SBER_20230109_20231229/SBER/Day/SBER.txt";
const sha = (x) => createHash("sha256").update(x).digest("hex");
const reports = [
  ["ta_c9a7483fcc8c40a4aef2c1366679dd7d", "d644133109293a023283c3d2f868494d1c8edb484a85213b700de9d2e260207d"],
  ["ta_f0eab4facfa84cf5bf2adbd21faa41ef", "43686bd6841390d47a59ec516c5dbcc242161a29a6966547498ffd403876716e"],
].map(([id, hash]) => [root + "conditional-v21-runs/runs/" + id + "/ostester-report.json", hash]);

test("scoped 250-day source: independent System.Decimal vector digest and 77/77 native v2.1 order dates in each scenario", {
  skip:
    !existsSync(raw) || reports.some(([path]) => !existsSync(path))
      ? "Pinned local development archives unavailable"
      : false,
}, () => {
  const bytes = readFileSync(raw);
  assert.equal(sha(bytes), "56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc");
  const series = sberDailySignals(
    bytes
      .toString()
      .trim()
      .split(/\r?\n/)
      .map((line) => {
        const f = line.split(","),
          d = f[0];
        return {
          date: d.slice(0, 4) + "-" + d.slice(4, 6) + "-" + d.slice(6, 8),
          prices: f.slice(2, 7).map(Number),
        };
      }),
  );
  assert.equal(series.length, 250);
  assert.equal(series.filter((x) => x.eligible).length, 140);
  // A separately executed C# System.Decimal calculation emitted the same
  // vector (date, fast F8, slow F8, price predicate 0/1); hash of LF-joined rows.
  const vector = series
    .map((x) => [x.date, x.ema_fast.toFixed(8), x.ema_slow.toFixed(8), x.eligible ? "1" : "0"].join(","))
    .join("\n");
  assert.equal(sha(vector), "1b22176b46c42563cebdd042d18aa485a94e7ca9620da73ad57ca2831371b9ba");
  const dates = new Map(series.map((x) => [x.date, x]));
  for (const [path, hash] of reports) {
    const reportBytes = readFileSync(path);
    assert.equal(sha(reportBytes), hash);
    const orders = JSON.parse(reportBytes).execution_export.orders;
    assert.equal(orders.length, 77);
    assert.ok(orders.every((x) => x.leg === "open" && x.side === "Buy" && x.executed_native_quantity === 0));
    assert.equal(new Set(orders.map((x) => x.time_create_native.slice(0, 10))).size, 77);
    assert.equal(orders.filter((x) => dates.get(x.time_create_native.slice(0, 10))?.eligible).length, 77);
  }
});
