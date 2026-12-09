import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  preflightStagedResearch,
  validateStagedBudgetAndIdentity,
} from "../../dist/integrations/osengine/arc-staged-preflight.js";
import { generatedTemplateIdentity } from "../../dist/integrations/osengine/generation.js";
import { generatedRobotSource } from "../../dist/integrations/osengine/generation-template.js";

const sha = (s) => `sha256:${createHash("sha256").update(s).digest("hex")}`;
async function fixture(fn) {
  const folder = await mkdtemp(join(tmpdir(), "arc-staged-readiness-"));
  try {
    const data = join(folder, "Data"),
      sources = join(folder, "Sources");
    await mkdir(data);
    await mkdir(sources);
    await writeFile(join(sources, "IntersectionOfTwoEma.cs"), "TEST_ONLY reviewed source");
    const engine = join(folder, "OsEngine.dll");
    await writeFile(engine, "TEST_ONLY native binary");
    const bars = (y) =>
      Array.from(
        { length: 90 },
        (_, i) =>
          `${new Date(Date.UTC(y, 0, i + 1)).toISOString().slice(0, 10).replaceAll("-", "")},000000,100,102,99,101,10000,0`,
      ).join("\n");
    const train = bars(2021),
      dev = bars(2022),
      trainPath = join(data, "train.txt"),
      devPath = join(data, "dev.txt");
    await writeFile(trainPath, train);
    await writeFile(devPath, dev);
    const fast = { start: 5, stop: 6, step: 1 },
      slow = { start: 20, stop: 20, step: 1 },
      phases = { iterations: 2, out_of_sample_percent: 30, last_in_sample: false },
      filters = { min_trades: 50 };
    const common = {
      strategy: "IntersectionOfTwoEma",
      strategyVersion: sha("TEST_ONLY reviewed source"),
      engineVersion: `2.0.2.0+${sha("TEST_ONLY native binary")}`,
      ticker: "SBER",
      timeframe: "Day",
      commissionPercent: 0.05,
      slippageSteps: 1,
    };
    const execution = (dataset_path) => ({
      capital: 100000,
      source: "osdata",
      long_only: true,
      dataset_path,
    });
    const optimization = {
      ...common,
      kind: "optimization",
      from: "2021-01-01",
      to: "2021-12-31",
      datasetVersion: sha(train),
      execution: execution(trainPath),
      estimatedPasses: 8,
      parameters: { fast, slow, phases, filters },
      payload: {
        ticker: "SBER",
        from: "2021-01-01",
        to: "2021-12-31",
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 1,
        fast,
        slow,
        phases,
        filters,
      },
    };
    const validation = {
      criteria: {
        min_trades: 50,
        max_drawdown_percent: 20,
        commission_stress_multiplier: 2,
        extra_slippage_steps: 1,
      },
      ...common,
      kind: "validation",
      from: "2022-01-01",
      to: "2022-12-31",
      datasetVersion: sha(dev),
      execution: execution(devPath),
      estimatedPasses: 3,
    };
    const campaign = {
      name: "TEST_ONLY staged readiness",
      request: "Verify two-stage historical native research plan",
      mode: "HYPOTHESIS_VALIDATION",
      market: "MOEX",
      instruments: ["SBER"],
      timeframes: ["Day"],
      protocol: {
        id: "TEST_ONLY",
        version: 1,
        discovery: { from: optimization.from, to: optimization.to },
        development: { from: validation.from, to: validation.to },
        holdout: null,
        data_source: "TEST_ONLY",
        dataset_version: "PINNED",
        dataset_pins: [
          {
            ticker: "SBER",
            timeframe: "Day",
            from: optimization.from,
            to: optimization.to,
            dataset_version: optimization.datasetVersion,
          },
          {
            ticker: "SBER",
            timeframe: "Day",
            from: validation.from,
            to: validation.to,
            dataset_version: validation.datasetVersion,
          },
        ],
        engine_version: common.engineVersion,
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
        maxExperimentRuns: 4,
        maxBacktestPasses: 11,
        maxIterations: 2,
        maxWallTimeHours: 1,
        maxHypothesisDepth: 0,
      },
      execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
    };
    const hypothesis = {
      title: "TEST_ONLY trend",
      family: "trend",
      mechanism: "Trend persistence in historical prices",
      features: ["EMA"],
      entryRule: "Closed fast crossover",
      exitRule: "Reverse closed crossover",
      falsification: "Fails frozen development criteria",
      requiredData: ["OHLCV"],
      author: "TEST_ONLY",
      modelVersion: null,
      promptVersion: null,
      sources: [],
      evidence: "USER_HYPOTHESIS",
    };
    const input = { campaign, workflow: { hypothesis, optimization, validation } };
    const env = {
      OSENGINE_TESTER_ISOLATED: "1",
      OSENGINE_LOCAL_DATA_DIR: data,
      OSENGINE_STRATEGY_DIR: sources,
      OSENGINE_BINARY_FILE: engine,
    };
    await fn({ input, env, root: join(folder, "runs"), trainPath });
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
test("staged preflight reserves full optimizer phases plus three validation stresses and mutates no input", () =>
  fixture(async (f) => {
    const before = JSON.stringify(f.input),
      bytes = await readFile(f.trainPath);
    const report = await validateStagedBudgetAndIdentity(f.env, f.root, f.input);
    assert.equal(report.budget.total_passes, 11);
    assert.equal(report.budget.native_invocations, 4);
    assert.equal(report.verified.length, 2);
    assert.equal(JSON.stringify(f.input), before);
    assert.deepEqual(await readFile(f.trainPath), bytes);
  }));
test("staged preflight rejects insufficient budget, changed criteria and payload identity", () =>
  fixture(async (f) => {
    f.input.campaign.budget.maxBacktestPasses = 10;
    await assert.rejects(validateStagedBudgetAndIdentity(f.env, f.root, f.input), /budget/);
    f.input.campaign.budget.maxBacktestPasses = 11;
    f.input.workflow.validation.criteria.min_trades = 49;
    await assert.rejects(validateStagedBudgetAndIdentity(f.env, f.root, f.input));
    f.input.workflow.validation.criteria.min_trades = 50;
    f.input.workflow.optimization.payload.commission_percent = 0.01;
    await assert.rejects(validateStagedBudgetAndIdentity(f.env, f.root, f.input), /mismatch/);
  }));
test("staged preflight rejects changed dataset before any native connection", () =>
  fixture(async (f) => {
    await writeFile(f.trainPath, "changed");
    await assert.rejects(validateStagedBudgetAndIdentity(f.env, f.root, f.input), /dataset hash/);
  }));

test("staged generated optimizer and validation pin the same exact registered historical template", () =>
  fixture(async (f) => {
    const suffix = generatedTemplateIdentity("ema_cross"),
      id = `gen_${suffix}`,
      name = `TA_Gen_${suffix}`;
    const source = generatedRobotSource(name, "ema_cross"),
      root = dirname(f.root);
    const folder = join(root, "generated-strategies", id),
      robots = join(root, "Custom", "Robots");
    await mkdir(folder, { recursive: true });
    await mkdir(robots, { recursive: true });
    const source_file = join(folder, `${name}.cs`),
      registered_file = join(robots, `${name}.cs`);
    await writeFile(source_file, source);
    await writeFile(registered_file, source);
    const manifest = {
      id,
      class_name: name,
      source_sha256: sha(source).slice(7),
      model: "ema_cross",
      axes: ["fast period", "slow period"],
      source_file,
      registered_file,
      status: "registered",
      execution: "HISTORICAL_ONLY",
    };
    await writeFile(join(folder, "manifest.json"), JSON.stringify(manifest));
    f.env.OSENGINE_GENERATED_DIR = robots;
    for (const p of [f.input.workflow.optimization, f.input.workflow.validation]) {
      p.strategy = name;
      p.strategyVersion = sha(source);
    }
    f.input.workflow.optimization.payload.generated_id = id;
    const ready = await validateStagedBudgetAndIdentity(f.env, f.root, f.input);
    assert.equal(ready.verified.length, 2);
    assert.equal(ready.budget.total_passes, 11);
    assert.equal(ready.verified[1].strategyVersion, sha(source));
    // A valid copy registered in a different engine is not accepted by either stage.
    const outside = join(root, "Other", "Custom", "Robots");
    await mkdir(outside, { recursive: true });
    const otherFile = join(outside, `${name}.cs`);
    await writeFile(otherFile, source);
    await writeFile(
      join(folder, "manifest.json"),
      JSON.stringify({ ...manifest, registered_file: otherFile }),
    );
    await assert.rejects(validateStagedBudgetAndIdentity(f.env, f.root, f.input), /selected native engine/);
  }));

test("staged readiness uses existing readonly session and closes on busy engine", () =>
  fixture(async (f) => {
    const calls = [];
    const factory = async () => ({
      ping: async () => calls.push("ping"),
      close: async () => calls.push("close"),
      call: async (name) => {
        calls.push(name);
        if (name === "terminal_get_status") return { mode: "IsTester", version: "2.0.2.0" };
        if (name === "bot_get_list") return [];
        if (name === "tester_get_status") return { regime: "Play" };
        throw Error("Unexpected readonly call");
      },
    });
    await assert.rejects(preflightStagedResearch(f.env, f.root, f.input, factory), /active/);
    assert.equal(calls.at(-1), "close");
    assert.ok(!calls.includes("tester_start"));
  }));
test("staged readiness successful readonly inventory permits no write methods", () =>
  fixture(async (f) => {
    const calls = [];
    const factory = async () => ({
      ping: async () => calls.push("ping"),
      close: async () => calls.push("close"),
      call: async (name, args = {}) => {
        calls.push(name);
        if (name === "terminal_get_status") return { mode: "IsTester", version: "2.0.2.0" };
        if (name === "bot_get_list") return [];
        if (name === "tester_get_status") return { regime: "NotActive" };
        if (name === "wiki_robot_info") return { class_name: args.class_name };
        if (name === "wiki_securities_mapping_info")
          return {
            results: [
              {
                is_data_feed_supported: true,
                security: { name: args.query, nameClass: "stock#shares#TQBR" },
              },
            ],
          };
        throw Error("Mutation requested");
      },
    });
    const result = await preflightStagedResearch(f.env, f.root, f.input, factory);
    assert.equal(result.status, "READY");
    assert.equal(result.budget.total_passes, 11);
    assert.deepEqual(calls, [
      "ping",
      "terminal_get_status",
      "bot_get_list",
      "tester_get_status",
      "wiki_securities_mapping_info",
      "wiki_robot_info",
      "close",
    ]);
  }));

test("native invocation budget reserves optimizer plus each of three validation runs before MCP", () =>
  fixture(async (f) => {
    f.input.campaign.budget.maxExperimentRuns = 3;
    let opened = false;
    await assert.rejects(
      preflightStagedResearch(f.env, f.root, f.input, async () => {
        opened = true;
        throw Error("MCP must not open");
      }),
      /budget/,
    );
    assert.equal(opened, false);
  }));
