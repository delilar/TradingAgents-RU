// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareTesterDataset } from "../../dist/integrations/osengine/dataset.js";
import { verifySingleRobotReport } from "../../dist/integrations/osengine/tester.js";

test("MOEX pages become ordered OsTester candles; duplicates never make a dataset", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "ta-osengine-data-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const bars = Array.from({ length: 62 }, (_, i) => ({
    time: new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10),
    open: 100,
    high: 102,
    low: 99,
    close: 101,
    volume: 10,
    complete: true,
  }));
  const getCandles = async (input) => {
    assert.equal(input.board, "TQBR");
    return input.cursor
      ? { data: bars.slice(31).reverse(), omitted_sessions: 0 }
      : { data: bars.slice(0, 31), omitted_sessions: 0, next_cursor: "page-2" };
  };
  const spec = { ticker: "SBER", from: "2026-01-01", to: "2026-03-03" };
  const result = await prepareTesterDataset(folder, spec, { getCandles });
  assert.equal(result.candles, 62);
  assert.equal(result.calendar_verified, false);
  const output = (await readFile(join(folder, "SBER.txt"), "utf8")).trim().split("\n");
  assert.equal(output[0], "20260101,000000,100,102,99,101,10");
  assert.equal(output.at(-1), "20260303,000000,100,102,99,101,10");
  await assert.rejects(
    prepareTesterDataset(join(folder, "invalid"), spec, {
      getCandles: async () => ({ data: [bars[0], ...bars] }),
    }),
    /duplicate/,
  );
});

test("OsTester results are tied to one robot, instrument and costs and reconcile with its journal", () => {
  const robot = "ta_fixture";
  const stats = { profit_abs: -8.5, trades: 16, commission: 4.65, profit_percent: -0.0085 };
  const expected = { capital: 100000, slippage: 1, commission: 0.05, security: "SBER.txt" };
  const report = {
    tester_settings: {
      start_portfolio: 100000,
      order_execution_type: "Intersection",
      slippage_to_simple_order: 1,
      slippage_to_stop_order: 1,
    },
    robots: [
      {
        name: robot,
        sources: [
          {
            security: "SBER.txt",
            timeframe: "Day",
            portfolio: "GodMode",
            commission_type: "Percent",
            commission_value: 0.05,
          },
        ],
      },
    ],
    robot_results: [{ robot, ...stats }],
    statistics_full: stats,
  };
  const journal = { net_profit: -8.5, deals_count: 16, commission: 4.65 };
  assert.equal(verifySingleRobotReport(report, journal, robot, expected).net_profit, -8.5);
  assert.throws(
    () => verifySingleRobotReport(report, { ...journal, commission: 0 }, robot, expected),
    /Mismatch/,
  );
  assert.throws(
    () => verifySingleRobotReport(report, journal, robot, { ...expected, security: "SBERP.txt" }),
    /differs/,
  );
  assert.throws(() => verifySingleRobotReport(report, journal, "another", expected), /single robot/);
});
