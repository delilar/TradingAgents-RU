import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { preflightResearchLoop } from "../../dist/integrations/osengine/arc-preflight.js";

const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-preflight-"));
  try {
    const data = join(folder, "Data"),
      source = join(folder, "Sources");
    await mkdir(data);
    await mkdir(source);
    const candles = Array.from({ length: 60 }, (_, i) => {
      const day = new Date(Date.UTC(2021, 0, i + 1)).toISOString().slice(0, 10).replaceAll("-", "");
      return `${day},000000,100,102,99,101,10000,0`;
    }).join("\n");
    const dataset = join(data, "SBER.txt"),
      engine = join(folder, "OsEngine.dll");
    await writeFile(dataset, candles);
    await writeFile(engine, "TEST_ONLY engine");
    await writeFile(join(source, "IntersectionOfTwoEma.cs"), "TEST_ONLY reviewed source");
    const payload = {
      ticker: "SBER",
      strategy: "IntersectionOfTwoEma",
      source: "osdata",
      timeframe: "Day",
      from: "2021-01-01",
      to: "2021-12-31",
      fast: 5,
      slow: 20,
      capital: 100000,
      commission_percent: 0.05,
      slippage_steps: 1,
    };
    const plan = {
      kind: "screening",
      strategy: payload.strategy,
      strategyVersion: sha("TEST_ONLY reviewed source"),
      ticker: "SBER",
      timeframe: "Day",
      from: payload.from,
      to: payload.to,
      datasetVersion: sha(candles),
      engineVersion: `2.0.2.0+${sha("TEST_ONLY engine")}`,
      parameters: { fast: 5, slow: 20 },
      execution: { capital: 100000, source: "osdata", dataset_path: dataset, long_only: true },
      commissionPercent: 0.05,
      slippageSteps: 1,
      estimatedPasses: 1,
      payload,
    };
    const campaign = {
      name: "TEST_ONLY preflight",
      request: "Test readiness before campaign creation",
      mode: "HYPOTHESIS_VALIDATION",
      market: "MOEX",
      instruments: ["SBER"],
      timeframes: ["Day"],
      protocol: {
        id: "TEST_ONLY",
        version: 1,
        discovery: { from: payload.from, to: payload.to },
        development: { from: "2022-01-01", to: "2022-12-31" },
        holdout: null,
        data_source: "TEST_ONLY",
        dataset_version: plan.datasetVersion,
        engine_version: plan.engineVersion,
        commission_percent: 0.05,
        slippage_steps: 1,
        benchmark: "cash",
        min_closed_trades: 50,
        max_drawdown_percent: 20,
        min_profit_factor: 1.2,
        require_sealed_holdout: false,
        require_cost_stress: true,
        multiple_testing_control: true,
      },
      budget: {
        maxHypotheses: 1,
        maxExperimentRuns: 1,
        maxBacktestPasses: 1,
        maxIterations: 1,
        maxWallTimeHours: 1,
        maxHypothesisDepth: 0,
      },
      execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
    };
    const db = new DatabaseSync(join(folder, "experiments.sqlite"));
    db.exec(
      "CREATE TABLE experiment(id TEXT,strategy_id TEXT,parameters_json TEXT,instrument TEXT,from_date TEXT,to_date TEXT)",
    );
    db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?)").run(
      "ta_fixture",
      payload.strategy,
      JSON.stringify(plan.parameters),
      "SBER",
      "2020-01-01",
      "2020-12-31",
    );
    db.close();
    const input = {
      campaign,
      loop: {
        transform: "SWITCH_STRATEGY_FAMILY_ON_MEASURED_FAILURE",
        proposals: [
          {
            plan,
            mechanism: "Trend persistence may survive modeled execution costs",
            falsification: "Fail if independent net returns do not exceed costs",
            evidenceIds: ["ta_fixture"],
          },
        ],
      },
    };
    const env = {
      OSENGINE_TESTER_ISOLATED: "1",
      OSENGINE_LOCAL_DATA_DIR: data,
      OSENGINE_STRATEGY_DIR: source,
      OSENGINE_BINARY_FILE: engine,
    };
    await fn({ folder, root: join(folder, "runs"), input, env, dataset });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
function factory(options = {}) {
  const calls = [];
  return {
    calls,
    create: async () => ({
      ping: async () => {
        calls.push("ping");
      },
      close: async () => {
        calls.push("close");
      },
      call: async (name, args = {}) => {
        calls.push(name);
        if (name === "terminal_get_status") return { mode: options.mode ?? "IsTester", version: "2.0.2.0" };
        if (name === "tester_get_status") return { regime: options.busy ? "Play" : "NotActive" };
        if (name === "bot_get_list") return [];
        if (name === "wiki_robot_info") return { class_name: args.class_name };
        if (name === "wiki_securities_mapping_info")
          return {
            results: options.missing
              ? []
              : [
                  {
                    is_data_feed_supported: true,
                    security: { name: args.query, nameClass: "stock#shares#TQBR" },
                  },
                ],
          };
        throw Error("Mutation requested");
      },
    }),
  };
}

test("read-only preflight checks full pool without creating campaign or budget records", () =>
  fixture(async (f) => {
    const before = await readFile(join(f.folder, "experiments.sqlite")),
      session = factory();
    const report = await preflightResearchLoop(f.env, f.root, f.input, session.create);
    assert.equal(report.status, "READY");
    assert.equal(report.proposals[0].candles, 60);
    assert.match(report.reportHash, /^[a-f0-9]{64}$/);
    assert.deepEqual(session.calls, [
      "ping",
      "terminal_get_status",
      "bot_get_list",
      "tester_get_status",
      "wiki_securities_mapping_info",
      "wiki_robot_info",
      "close",
    ]);
    assert.deepEqual(await readFile(join(f.folder, "experiments.sqlite")), before);
  }));
test("missing public dictionary fails closed before any dispatch and closes session", () =>
  fixture(async (f) => {
    const session = factory({ missing: true });
    await assert.rejects(preflightResearchLoop(f.env, f.root, f.input, session.create), /dictionary/);
    assert.equal(session.calls.at(-1), "close");
    assert.ok(!session.calls.includes("tester_start"));
  }));
test("file/parameter mismatch is detected before opening live MCP connection", () =>
  fixture(async (f) => {
    const session = factory();
    await writeFile(f.dataset, "changed");
    await assert.rejects(preflightResearchLoop(f.env, f.root, f.input, session.create), /dataset hash/);
    assert.deepEqual(session.calls, []);
    f.input.loop.proposals[0].plan.payload.fast = 6;
    await assert.rejects(preflightResearchLoop(f.env, f.root, f.input, session.create), /parameters/);
    assert.deepEqual(session.calls, []);
  }));
test("busy tester and real terminal modes are rejected without writes", () =>
  fixture(async (f) => {
    for (const options of [{ busy: true }, { mode: "IsOsTrader" }]) {
      const session = factory(options);
      await assert.rejects(preflightResearchLoop(f.env, f.root, f.input, session.create), /tester|Tester/);
      assert.equal(session.calls.at(-1), "close");
    }
  }));
