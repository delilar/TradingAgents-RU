// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { osEngineBacktestTool } from "../../dist/integrations/osengine/chat-tool.js";
import { prepareTesterDataset } from "../../dist/integrations/osengine/dataset.js";
import {
  parseOsDataCandles,
  readOsDataCandles,
  selectMoexTqbr,
} from "../../dist/integrations/osengine/osdata.js";

test("intraday OsData accepts multiple times on one date and refuses repeated timestamps", () => {
  const bounds = { from: "2025-09-08", to: "2025-09-09" };
  const first = "20250908,100000,100,102,99,101,10";
  const second = "20250908,103000,101,102,100,101,20";
  assert.deepEqual(
    parseOsDataCandles(`${first}\n${second}`, bounds, "Min30").map((bar) => bar.time),
    ["100000", "103000"],
  );
  assert.throws(() => parseOsDataCandles(`${first}\n${first}`, bounds, "Min30"), /duplicate/);
});

test("TQBR selection deduplicates identical connector IDs without accepting unrelated instruments", () => {
  const stock = {
    name: "LKOH",
    nameClass: "Акции#TQBR",
    nameId: "LKOH#stock#shares#TQBR#Акции",
    exchange: "MOEX",
  };
  const unrelated = { ...stock, nameId: "LKOH#stock#index#TQBR#Индексы" };
  assert.deepEqual(selectMoexTqbr([stock, { ...stock }, unrelated], "LKOH"), stock);
  assert.throws(
    () => selectMoexTqbr([stock, { ...stock, nameId: `${stock.nameId}-other` }], "LKOH"),
    /Ambiguous/,
  );
});

import { checkOsDataQuality } from "../../dist/integrations/osengine/osdata-quality.js";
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
  const extraSource = structuredClone(report);
  extraSource.robots[0].sources.push({ ...extraSource.robots[0].sources[0], security: "EXTRA.txt" });
  assert.throws(() => verifySingleRobotReport(extraSource, journal, robot, expected), /exactly one source/);
  assert.throws(() => verifySingleRobotReport(report, journal, "another", expected), /single robot/);
});

test("OsData candlestick verification rejects duplicate dates and out-of-range data", () => {
  const rows = Array.from({ length: 60 }, (_, i) => {
    const day = new Date(Date.UTC(2026, 0, i + 1)).toISOString().slice(0, 10);
    return `${day.replaceAll("-", "")},100000,100,102,99,101,10`;
  });
  const bounds = { from: "2026-01-01", to: "2026-03-01" };
  const expected = {
    candles: 60,
    first: bounds.from,
    last: bounds.to,
  };
  assert.deepEqual(readOsDataCandles(rows.join("\n"), bounds), expected);
  const nativeRows = rows.map((row) => `${row},0`);
  assert.deepEqual(readOsDataCandles(nativeRows.join("\n"), bounds), expected);
  assert.throws(
    () => readOsDataCandles([`${rows[0]},bad`, ...nativeRows.slice(1)].join("\n"), bounds),
    /Invalid/,
  );
  assert.throws(() => readOsDataCandles([rows[0], ...rows].join("\n"), bounds), /duplicate/);
  assert.throws(() => readOsDataCandles(rows.join("\n"), { ...bounds, to: "2026-02-27" }), /out-of-range/);
});

test("OsData quality keeps weekend calendar dates, flags chart discrepancies and discloses known dividends", async () => {
  const spec = { ticker: "SBER", from: "2026-07-17", to: "2026-07-20" };
  const columns = ["open", "close", "high", "low", "value", "volume", "begin", "end"];
  const rows = ["17", "18", "20"].map((day) => [10, 11, 12, 9, 2000, 100, `2026-07-${day} 00:00:00`]);
  const fakeIss = async (_, query) => ({ candles: { columns, data: query.start === "0" ? rows : [] } });
  const result = await checkOsDataQuality(
    spec,
    [
      { date: "2026-07-17", time: "000000", prices: [10, 12, 9, 11, 100] },
      { date: "2026-07-18", time: "000000", prices: [10, 12, 9, 11, 100] },
      { date: "2026-07-20", time: "030000", prices: [10, 12, 9, 11, 101] },
    ],
    undefined,
    fakeIss,
  );
  assert.deepEqual(result.calendar.missing, ["2026-07-19"]);
  assert.deepEqual(result.calendar.unexpected, []);
  assert.deepEqual(result.iss_chart.different_ohlcv, ["2026-07-20"]);
  assert.deepEqual(result.iss_chart.different_time, ["2026-07-20"]);
  assert.equal(result.corporate_actions.known_events[0].amount, 37.64);
  assert.equal(result.corporate_actions.dividends_in_tester, false);

  const unavailable = await checkOsDataQuality(
    { ...spec, from: "2026-04-01" },
    [],
    undefined,
    async () => ({}),
  );
  assert.equal(unavailable.calendar.status, "not_covered");
  assert.equal(unavailable.iss_chart.status, "unavailable");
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
