// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { defineTool } from "../../tools/tool.js";
import { optimizerInput } from "./optimizer-report.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { runValidation, validationInput } from "./validation.js";
import { compareExperiments, experimentFilters, experimentId, getExperiment, listExperiments } from "./experiment-store.js";
import { archivedAllocationInput, runAllocation } from "./allocation.js";
import { generationWorkflowInput, runGenerationWorkflow } from "./generation-workflow.js";
import { paperInput, runPaperCommand } from "./paper.js";
import { runTesterExperiment, testerInput } from "./tester.js";

export function osEngineBacktestTool(env: NodeJS.ProcessEnv, root: string, run = runTesterExperiment) {
  return defineTool({
    name: "osengine_run_backtest",
    kind: "data",
    parallelSafe: false,
    description:
      "Run a historical, long-only EMA backtest on one MOEX TQBR share in the isolated local OsTester. Use only on the user's explicit request to run a backtest. Confirm or state the requested date bounds, EMA periods, initial RUB capital, percent commission and slippage in ticks. Use source osdata for the native MoexDataServer set; source iss is a separately chosen public ISS import of trading-day results. State any data-quality discrepancies, unavailable checks and relevant known corporate events. The result is a historical experiment, not a trading order or an investment recommendation.",
    input: testerInput.extend({ source: z.enum(["osdata", "iss"]) }),
    output: z.record(z.string(), z.unknown()),
    label: ({ ticker, from, to }) => `${ticker} EMA ${from}–${to}`,
    async run(input, context) {
      const { run: id, strategy, data, metrics } = await run(env, input, root, context.signal);
      return {
        payload: { status: "completed", run: id, strategy, data, metrics },
        provenance: { source: "mcp:osengine/OsTester", subject: `MOEX:${data.ticker}`, as_of: data.last },
        summary: `${data.ticker}: ${data.candles} свечей, ${metrics.trades} сделок, P&L ${metrics.net_profit} ₽, отчёт ${id}`,
      };
    },
  });
}

export function osEngineOptimizeTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_optimize_ema",
    kind: "data",
    parallelSafe: false,
    description:
      "Compare a bounded historical grid of daily EMA periods on one MOEX TQBR share in an isolated OsOptimizer. Use only when the user explicitly asks to optimize parameters. State periods, historical bounds, costs and filters. Show forward results separately from training and report data-quality or corporate-action limits. No independent validation or live orders.",
    input: optimizerInput,
    output: z.record(z.string(), z.unknown()),
    label: ({ ticker, from, to }) => `${ticker} EMA optimization ${from}–${to}`,
    async run(input, context) {
      const result = await runOptimizerExperiment(env, input, root, context.signal);
      return {
        payload: {
          ...result,
          phases: result.phases.map(({ candidates, ...phase }) => ({ ...phase, total_candidates: candidates.length, candidates: candidates.slice(0, 5) })),
        },
        provenance: { source: "mcp:osengine/OsOptimizer", subject: `MOEX:${result.data.ticker}`, as_of: result.data.last },
        summary: `${result.data.ticker}: ${result.phases.length} phases, up to ${result.pass_count_estimate} passes, run ${result.run}`,
      };
    },
  });
}

export function osEngineValidationTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_validate_ema",
    kind: "data",
    parallelSafe: false,
    description: "Run the independent historical EMA validation for a completed local optimizer run. Use only on explicit requests for validation. Define a final holdout later than all calibration data and evaluation thresholds before running. The tool freezes candidate parameters and determines the verdict. This is historical research.",
    input: validationInput,
    output: z.record(z.string(), z.unknown()),
    label: ({ from, to }) => `EMA validation ${from}–${to}`,
    async run(input, context) {
      const result = await runValidation(env, input, root, context.signal);
      return {
        payload: result,
        provenance: { source: "mcp:osengine/validation", subject: `MOEX:${result.ticker}`, as_of: input.to },
        summary: `${result.ticker}: ${result.verdict}, run ${result.run}`,
      };
    },
  });
}

export function osEngineExperimentsTool(root: string) {
  return defineTool({
    name: "osengine_experiments",
    kind: "data",
    parallelSafe: true,
    description: "Read local historical research records. Search by instrument, kind or verdict, inspect one run, or compare two runs. Use only for explicit questions about experiment history. Report whether the comparison used the same window and whether input identity was verified.",
    input: z.strictObject({
      operation: z.enum(["list", "get", "compare"]), filters: experimentFilters.optional(),
      id: experimentId.optional(), left: experimentId.optional(), right: experimentId.optional(),
    }).refine(({ operation, filters, id, left, right }) => {
      if (operation === "list") return !id && !left && !right;
      if (operation === "get") return !!id && !filters && !left && !right;
      return !!left && !!right && !filters && !id;
    }, "Use filters for list, id for get, and left and right IDs for compare."),
    output: z.record(z.string(), z.unknown()),
    label: ({ operation }) => `Experiments ${operation}`,
    async run(input) {
      const result = input.operation === "list" ? await listExperiments(root, input.filters)
        : input.operation === "get" ? await getExperiment(root, experimentId.parse(input.id))
        : await compareExperiments(root, experimentId.parse(input.left), experimentId.parse(input.right));
      return { payload: { result }, provenance: { source: "local:osengine/experiments" } };
    },
  });
}

export function osEngineAllocationTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_allocate_portfolio",
    kind: "data",
    parallelSafe: false,
    description: "Build historical HRP weights from independently accepted archived strategies and replay their separate later backtests under shared capital, position and observed-volume limits. Use only on an explicit portfolio research request. Report rejected candidates and incomplete liquidity simulations.",
    input: archivedAllocationInput,
    output: z.record(z.string(), z.unknown()),
    label: () => "Portfolio Allocation",
    async run(input, context) {
      const result = await runAllocation(env, input, root, context.signal);
      return { payload: result, provenance: { source: "mcp:osengine/Allocation" } };
    },
  });
}

export function osEngineGenerationTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_generation_cycle", kind: "data", parallelSafe: false,
    description: "Run an explicit user historical hypothesis through a supported deterministic SMA or price-channel C# robot, compilation, registration, backtest, bounded optimization and independent validation. Requires declared dates and costs. A REJECT verdict is a completed research result. Do not use previously observed control data as untouched holdout.",
    input: generationWorkflowInput, output: z.record(z.string(), z.unknown()), label: () => "Strategy research cycle",
    async run(input, context) {
      return { payload: await runGenerationWorkflow(env, input, root, context.signal), provenance: { source: "local:osengine/generation" } };
    },
  });
}

export function osEnginePaperTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_paper_test", kind: "data", parallelSafe: false,
    description: "Operate an explicitly TEST_ONLY virtual trading session with durable portfolio, risk controls and public delayed MOEX quotes or test replay. Use only on user requests for paper infrastructure tests. TEST_ONLY has no investment acceptance status.",
    input: z.strictObject({ command: paperInput }), output: z.record(z.string(), z.unknown()), label: () => "TEST_ONLY paper session",
    async run(input, context) {
      return { payload: { result: await runPaperCommand(env, input.command, root, context.signal) }, provenance: { source: "local:osengine/TEST_ONLY" } };
    },
  });
}
