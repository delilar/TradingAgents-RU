// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { osEngineBacktestTool } from "../../dist/integrations/osengine/chat-tool.js";
import { prepareTesterDataset } from "../../dist/integrations/osengine/dataset.js";
import { readOsDataCandles } from "../../dist/integrations/osengine/osdata.js";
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

test("OsData candlestick verification rejects duplicate dates and out-of-range data", () => {
  const rows = Array.from({ length: 60 }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
    return `${day.replaceAll("-", "")},100000,100,102,99,101,10`;
  });
  const bounds = { from: "2026-01-01", to: "2026-03-01" };
  assert.deepEqual(readOsDataCandles(rows.join("\n"), bounds), {
    candles: 60,
    first: bounds.from,
    last: bounds.to,
  });
  assert.throws(() => readOsDataCandles([rows[0], ...rows].join("\n"), bounds), /duplicate/);
  assert.throws(() => readOsDataCandles(rows.join("\n"), { ...bounds, to: "2026-02-27" }), /out-of-range/);
});

test("chat backtest requires an explicit source and returns the reconciled result without credentials", async () => {
  const env = { OSENGINE_MCP_API_KEY: "test-only-local-key", OSENGINE_TESTER_ISOLATED: "1" };
  const signal = new AbortController().signal;
  const input = {
    ticker: "SBER",
    from: "2026-05-01",
    to: "2026-11-30",
    fast: 10,
    slow: 30,
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
  };
  const tool = osEngineBacktestTool(env, "folder", async (receivedEnv, spec, root, receivedSignal) => {
    assert.equal(receivedEnv, env);
    assert.equal(spec.source, "iss");
    assert.equal(root, "folder");
    assert.equal(receivedSignal, signal);
    return {
      run: "ta_fixture",
      strategy: "IntersectionOfTwoEma",
      data: { ticker: "SBER", candles: 149, last: "2026-11-30" },
      metrics: { trades: 16, net_profit: -8.496255 },
    };
  });
  assert.equal(tool.input.safeParse(input).success, false);
  const answer = await tool.run(tool.input.parse({ ...input, source: "iss" }), { signal });
  assert.equal(answer.payload.metrics.trades, 16);
  assert.equal(answer.provenance.source, "mcp:osengine/OsTester");
  assert.doesNotMatch(JSON.stringify(answer), /test-only-local-key/);
});
