// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { defineTool } from "../../tools/tool.js";
import { archivedAllocationInput, runAllocation } from "./allocation.js";
import {
  compareExperiments,
  experimentFilters,
  experimentId,
  getExperiment,
  listExperiments,
} from "./experiment-store.js";
import { generationWorkflowInput, runGenerationWorkflow } from "./generation-workflow.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { optimizerInput } from "./optimizer-report.js";
import {
  getOsDataResearchStatus,
  osdataPrepareInput,
  osdataStatusInput,
  prepareOsDataForResearch,
} from "./osdata-workflow.js";
import { paperInput, runPaperCommand } from "./paper.js";
import {
  registryIndicatorListInput,
  registryInfoInput,
  registryInstrumentInput,
  registryListInput,
  registryStatusInput,
  runRegistryCommand,
} from "./strategy-registry.js";
import { runTesterExperiment, testerInput } from "./tester.js";
import { runValidation, validationInput } from "./validation.js";

export function osEngineRegistryTools(env: NodeJS.ProcessEnv) {
  return [
    defineTool({
      name: "osengine_get_status",
      kind: "data",
      parallelSafe: true,
      description:
        "Read the configured local OsEngine terminal mode and version. Does not launch or change modes.",
      input: registryStatusInput,
      output: z.record(z.string(), z.unknown()),
      label: () => "OsEngine status",
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "status" }, context.signal),
          provenance: { source: "mcp:osengine/terminal_get_status" },
        };
      },
    }),
    defineTool({
      name: "osengine_discover_capabilities",
      kind: "data",
      parallelSafe: true,
      description:
        "Discover available read-only OsEngine metadata capabilities and the supported historical adapter strategies. Inventory does not grant mutation permissions.",
      input: registryStatusInput,
      output: z.record(z.string(), z.unknown()),
      label: () => "OsEngine capabilities",
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "capabilities" }, context.signal),
          provenance: { source: "mcp:osengine/metadata" },
        };
      },
    }),
    defineTool({
      name: "osengine_list_strategies",
      kind: "data",
      parallelSafe: false,
      description:
        "List bundled historical OsEngine robots by page, optionally filter by name, description, indicator or evidence-based strategy group. Adapter-reviewed flag distinguishes executable research subset; custom scripts are excluded.",
      input: registryListInput,
      output: z.record(z.string(), z.unknown()),
      label: () => "OsEngine strategy catalog",
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "list" }, context.signal),
          provenance: { source: "mcp:osengine/wiki_robots_list" },
        };
      },
    }),
    defineTool({
      name: "osengine_get_strategy_info",
      kind: "data",
      parallelSafe: false,
      description:
        "Read detailed native metadata, parameters, indicators and tabs for a bundled OsEngine robot in historical mode. Does not run arbitrary code or backtests.",
      input: registryInfoInput,
      output: z.record(z.string(), z.unknown()),
      label: ({ class_name }) => class_name,
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "info" }, context.signal),
          provenance: { source: "mcp:osengine/wiki_robot_info" },
        };
      },
    }),
    defineTool({
      name: "osengine_resolve_instrument",
      kind: "data",
      parallelSafe: true,
      description:
        "Query the native public wiki by exact ticker/name and connector. Return bounded mapping candidates without claiming verified historical lot size, ISIN or executable market access.",
      input: registryInstrumentInput,
      output: z.record(z.string(), z.unknown()),
      label: ({ query }) => query,
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "instrument" }, context.signal),
          provenance: { source: "mcp:osengine/wiki_securities_mapping_info" },
        };
      },
    }),
    defineTool({
      name: "osengine_list_indicators",
      kind: "data",
      parallelSafe: false,
      description:
        "Read bundled indicators by page, optionally filter by name or description; never loads a custom indicator script.",
      input: registryIndicatorListInput,
      output: z.record(z.string(), z.unknown()),
      label: () => "OsEngine indicators",
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "indicators" }, context.signal),
          provenance: { source: "mcp:osengine/wiki_indicators_list" },
        };
      },
    }),
    defineTool({
      name: "osengine_get_indicator_info",
      kind: "data",
      parallelSafe: false,
      description:
        "Read parameters and series metadata for one bundled indicator only in the isolated historical terminal.",
      input: registryInfoInput,
      output: z.record(z.string(), z.unknown()),
      label: ({ class_name }) => class_name,
      async run(input, context) {
        return {
          payload: await runRegistryCommand(env, { ...input, operation: "indicator-info" }, context.signal),
          provenance: { source: "mcp:osengine/wiki_indicator_info" },
        };
      },
    }),
  ];
}

export function osEngineDatasetTools(env: NodeJS.ProcessEnv, root: string) {
  return [
    defineTool({
      name: "osengine_prepare_dataset",
      kind: "data",
      parallelSafe: false,
      description:
        "Prepare an explicitly requested historical OsData dataset under isolation, native resource locking and development exposure guards. Report quality limitations; no sealed Holdout or market orders.",
      input: osdataPrepareInput,
      output: z.record(z.string(), z.unknown()),
      label: ({ ticker }) => `OsData ${ticker}`,
      async run(input, context) {
        return {
          payload: await prepareOsDataForResearch(env, root, input, context.signal),
          provenance: { source: "mcp:osengine/OsData" },
        };
      },
    }),
    defineTool({
      name: "osengine_get_dataset_status",
      kind: "data",
      parallelSafe: true,
      description:
        "Read a saved dataset preparation report by its workflow ID; no native mutation, no preparation and no market retrieval.",
      input: osdataStatusInput,
      output: z.record(z.string(), z.unknown()),
      label: () => "OsData dataset status",
      async run(input) {
        return {
          payload: await getOsDataResearchStatus(root, input),
          provenance: { source: "local:osengine/OsData" },
        };
      },
    }),
  ];
}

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
          phases: result.phases.map(({ candidates, ...phase }) => ({
            ...phase,
            total_candidates: candidates.length,
            candidates: candidates.slice(0, 5),
          })),
        },
        provenance: {
          source: "mcp:osengine/OsOptimizer",
          subject: `MOEX:${result.data.ticker}`,
          as_of: result.data.last,
        },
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
    description:
      "Run development-only historical validation and cost/parameter screening for a completed local optimizer run on data after calibration. No sealed final Holdout or independent ACCEPT is authorized through chat; final admission requires the operator ARC FINAL workflow.",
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
    description:
      "Read local historical research records. Search by instrument, kind or verdict, inspect one run, or compare two runs. Use only for explicit questions about experiment history. Report whether the comparison used the same window and whether input identity was verified.",
    input: z
      .strictObject({
        operation: z.enum(["list", "get", "compare"]),
        filters: experimentFilters.optional(),
        id: experimentId.optional(),
        left: experimentId.optional(),
        right: experimentId.optional(),
      })
      .refine(({ operation, filters, id, left, right }) => {
        if (operation === "list") return !id && !left && !right;
        if (operation === "get") return !!id && !filters && !left && !right;
        return !!left && !!right && !filters && !id;
      }, "Use filters for list, id for get, and left and right IDs for compare."),
    output: z.record(z.string(), z.unknown()),
    label: ({ operation }) => `Experiments ${operation}`,
    async run(input) {
      const result =
        input.operation === "list"
          ? await listExperiments(root, input.filters)
          : input.operation === "get"
            ? await getExperiment(root, experimentId.parse(input.id))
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
    description:
      "Build historical HRP weights from independently accepted archived strategies and replay their separate later backtests under shared capital, position and observed-volume limits. Use only on an explicit portfolio research request. Report rejected candidates and incomplete liquidity simulations.",
    input: archivedAllocationInput,
    output: z.record(z.string(), z.unknown()),
    label: () => "Portfolio Allocation",
    async run(input, context) {
      const result = await runAllocation(env, input, root, context.signal);
      // Archived calibration uses admitted sealed evidence internally. Ordinary
      // research agents receive lifecycle only; the operator CLI owns its report.
      return {
        payload: { status: "COMPLETED", sealed_report: true, run: result.run },
        provenance: { source: "mcp:osengine/Allocation" },
      };
    },
  });
}

export function osEngineGenerationTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_generation_cycle",
    kind: "data",
    parallelSafe: false,
    description:
      "Run an explicit historical hypothesis through supported reviewed C# templates (SMA, price-channel, EMA, RSI, Bollinger, MACD, Donchian; supported filters and ATR exit), compilation, registration, backtest, bounded optimization and development validation. No arbitrary source, real orders, sealed Holdout or independent ACCEPT. A REJECT verdict is a completed research result.",
    input: generationWorkflowInput,
    output: z.record(z.string(), z.unknown()),
    label: () => "Strategy research cycle",
    async run(input, context) {
      return {
        payload: await runGenerationWorkflow(env, input, root, context.signal),
        provenance: { source: "local:osengine/generation" },
      };
    },
  });
}

export function osEnginePaperTool(env: NodeJS.ProcessEnv, root: string) {
  return defineTool({
    name: "osengine_paper_test",
    kind: "data",
    parallelSafe: false,
    description:
      "Operate an explicitly TEST_ONLY virtual trading session with durable portfolio, risk controls and public delayed MOEX quotes or test replay. Use only on user requests for paper infrastructure tests. TEST_ONLY has no investment acceptance status.",
    input: z.strictObject({ command: paperInput }),
    output: z.record(z.string(), z.unknown()),
    label: () => "TEST_ONLY paper session",
    async run(input, context) {
      return {
        payload: { result: await runPaperCommand(env, input.command, root, context.signal) },
        provenance: { source: "local:osengine/TEST_ONLY" },
      };
    },
  });
}
