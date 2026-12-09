// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { guardOwnedNative, hasOwnedNativeGuard, verifyOwnedNativeStatus } from "./arc-owned-guard.js";
import { prepareTesterDataset } from "./dataset.js";
import {
  CONDITIONAL_TRACE_ENGINE_SHA256,
  conditionalExecutionModel,
  NATIVE_MARKET_STRESS_MODEL,
  nativeExecutionPolicySchema,
  verifyConditionalExecutionMode,
  verifyResearchMarketStressMode,
} from "./execution-model.js";
import { saveExperimentProvenance } from "./experiment-provenance.js";
import { archiveExperiment } from "./experiment-store.js";
import { assertFinalDataAccess, claimHistoricalDataAccess } from "./final-registry.js";
import { generatedWarmup, registeredProfile } from "./generated-profile.js";
import { generatedId } from "./generation.js";
import {
  configureHistoricalSimpleTabs,
  type HistoricalTabTool,
  verifyHistoricalRobot,
} from "./generation-native-tabs.js";
import { auditNativeEquity } from "./native-equity.js";
import { auditNativeFillCoverage } from "./native-slippage-evidence.js";
import {
  type PinnedOsDataDataset,
  parseOsDataCandles,
  prepareOsDataSet,
  readPinnedOsDataSet,
  verifyPinnedOsDataBeforeStart,
} from "./osdata.js";
import {
  type ResearchTimeframe,
  researchPeriodsValid,
  researchRobot,
  researchStrategies,
  researchTimeframes,
} from "./research-strategies.js";
import { sizingNativeParameters, sizingPolicySchema } from "./sizing-template.js";
import { auditTerminalReconciliation } from "./terminal-reconciliation.js";

export const testerInput = z
  .object({
    ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
    from: z.string(),
    to: z.string(),
    fast: z.number().int().min(2).max(100),
    slow: z.number().int().min(1).max(200),
    capital: z.number().positive().max(1e9),
    commission_percent: z.number().min(0).max(10),
    slippage_steps: z.number().int().min(0).max(100),
    source: z.enum(["osdata", "iss"]).optional(),
    strategy: z.enum(researchStrategies).optional(),
    generated_id: generatedId.optional(),
    hypothesis: z.string().min(20).max(4000).optional(),
    timeframe: z.enum(researchTimeframes).optional(),
    position_sizing: sizingPolicySchema.optional(),
    execution_model: nativeExecutionPolicySchema.optional(),
    native_slippage_policy: z.literal(NATIVE_MARKET_STRESS_MODEL).optional(),
    conditional_execution_model: conditionalExecutionModel.optional(),
  })
  .strict();

const READS = [
  "terminal_get_status",
  "wiki_securities_mapping_info",
  "wiki_robot_info",
  "bot_get_list",
  "tester_get_status",
  "tester_data_get_config",
  "tester_get_securities",
  "bot_get_sources",
  "bot_get_config_tab_simple",
  "bot_get_params",
  "tester_execution_get_config",
  "tester_portfolio_get_config",
  "tester_charges_get_config",
  "tester_get_report",
  "bot_journal_get_statistics",
] as const;
const WRITES = [
  "tester_data_set_config",
  "tester_execution_set_config",
  "tester_portfolio_set_config",
  "tester_charges_set_config",
  "bot_create",
  "bot_set_config_tab_simple",
  "bot_set_params",
  "tester_start",
  "bot_delete",
] as const;
type Op = (typeof READS)[number] | (typeof WRITES)[number];
type Row = Record<string, unknown>;

/** Runs one fixed long-only strategy in a separately prepared, empty historical tester. */
export async function runOsEngineBacktest(env: NodeJS.ProcessEnv, specFile: string, root: string) {
  return runTesterExperiment(env, JSON.parse(await readFile(specFile, "utf8")), root);
}

export function hasIsolatedOsTester(env: NodeJS.ProcessEnv): boolean {
  return env.OSENGINE_TESTER_ISOLATED === "1" && Boolean(env.OSENGINE_MCP_API_KEY?.trim());
}

export async function runTesterExperiment(
  env: NodeJS.ProcessEnv,
  input: unknown,
  root: string,
  signal?: AbortSignal,
  options: { expectedDataset?: PinnedOsDataDataset } = {},
) {
  const spec = testerInput.parse(input);
  if (options.expectedDataset && spec.source === "iss")
    throw Error("Pinned OsData cannot use an ISS source.");
  if (options.expectedDataset) spec.source = "osdata";
  if (spec.conditional_execution_model && !spec.native_slippage_policy)
    throw new Error("The conditional execution model requires a declared native slippage policy");
  await assertFinalDataAccess(root, spec.ticker, spec.from, spec.to);
  const generated = spec.generated_id ? await registeredProfile(root, spec.generated_id, env) : undefined;
  if (generated && spec.strategy) throw new Error("Choose either a generated robot or an existing strategy.");
  const strategy = generated?.strategy ?? spec.strategy ?? "IntersectionOfTwoEma";
  const timeframe = spec.timeframe ?? "Day";
  if (spec.position_sizing) {
    if (spec.native_slippage_policy) throw new Error("The Market stress policy requires plain Market orders");
    if (!generated?.positionSizingEnabled || !spec.execution_model || spec.slippage_steps !== 0)
      throw new Error(
        "Audited sizing requires its reviewed generated Tester-only template and native zero-slippage Limit execution policy",
      );
    if (spec.position_sizing.limits.commission_fraction !== spec.commission_percent / 100)
      throw new Error("Sizing commission must equal the actual native percent commission");
  } else if (generated?.positionSizingEnabled || spec.execution_model)
    throw new Error("Sizing policy and execution model must be supplied together for the sized template");
  const riskWarmup =
    spec.position_sizing?.model.mode === "atr_risk"
      ? spec.position_sizing.model.atr_period + 1
      : spec.position_sizing?.model.mode === "volatility_normalized"
        ? spec.position_sizing.model.vol_period + 1
        : 0;
  const profile = generated
    ? {
        warmup: Math.max(spec.fast, generatedWarmup(generated.model, spec.slow), riskWarmup),
        parameters: {
          Regime: "OnlyLong",
          "Volume type": "Contracts",
          Volume: 1,
          "Order type": spec.position_sizing ? "Limit" : "Market",
          "Slippage %": 0,
          [generated.axes[0]]: spec.fast,
          [generated.axes[1]]: spec.slow,
          ...(spec.position_sizing ? sizingNativeParameters(spec.position_sizing) : {}),
        },
      }
    : researchRobot(spec.strategy ?? "IntersectionOfTwoEma", spec.fast, spec.slow);
  if (timeframe !== "Day" && spec.source !== "osdata")
    throw new Error("Intraday backtests require a native OsData set.");
  if (
    !researchPeriodsValid(spec.strategy ?? "IntersectionOfTwoEma", spec.fast, spec.fast, spec.slow, spec.slow)
  )
    throw new Error("Robot parameters are outside the supported research bounds.");
  signal?.throwIfAborted();
  if (!hasIsolatedOsTester(env))
    throw new Error("Use a separate OsEngine tester and set OSENGINE_TESTER_ISOLATED=1.");
  const key = env.OSENGINE_MCP_API_KEY?.trim();
  const port = Number(env.OSENGINE_MCP_PORT ?? "6500");
  if (!key || /[\r\n]/.test(key) || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Set a valid local OsEngine MCP key and port.");
  await mkdir(root, { recursive: true });
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (isRecord(error) && error.code === "EEXIST")
      throw new Error(`OsTester is locked for another run: ${lockPath}`);
    throw error;
  });
  try {
    await claimHistoricalDataAccess(root, spec.ticker, spec.from, spec.to, "native-tester");
  } catch (error) {
    await lock.close();
    await unlink(lockPath);
    throw error;
  }
  const id = `ta_${randomUUID().replaceAll("-", "")}`;
  const out = join(root, id);
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/api/v2/mcp`), {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        redirect: "error",
        ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(3000) } : {}),
      }),
  });
  const capabilities = { experimental: {}, logging: {} };
  const client = new Client({ name: "TradingAgents OsTester", version: "1" }, { capabilities });
  const events = new Set<string>();
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => {
    const data = params.data;
    if (isRecord(data) && typeof data.event === "string" && /^tester\.test\.[a-z]+$/.test(data.event))
      events.add(data.event);
  });
  const phase = { last: "initialize" };
  const cancel = signal ? { signal } : {};
  try {
    await mkdir(out);
    await save(out, "submitted-request.json", { spec, strategy });
    phase.last = "OsData preparation";
    const dataSet = options.expectedDataset
      ? await readPinnedOsDataSet(env, { ...spec, timeframe }, options.expectedDataset, signal)
      : spec.source === "osdata"
        ? await prepareOsDataSet(env, { ...spec, timeframe }, signal)
        : undefined;
    phase.last = "initialize";
    await guardOwnedNative(env);
    await client.connect(transport, { timeout: 8000, ...cancel });
    if (!transport.sessionId) throw new Error("MCP V2 session ID missing.");
    const inventory = new Map<string, Awaited<ReturnType<typeof client.listTools>>["tools"][number]>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 8000, ...cancel });
      for (const tool of page.tools) inventory.set(tool.name, tool);
      cursor = page.nextCursor;
      if (cursor && (cursors.has(cursor) || cursors.size >= 50))
        throw new Error("Invalid OsEngine cursor sequence.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    for (const name of [...READS, ...WRITES])
      if (!inventory.has(name)) throw new Error(`OsEngine does not offer ${name}.`);
    const invoke = async (name: Op | HistoricalTabTool, args: Row = {}) => {
      await guardOwnedNative(env);
      if (hasOwnedNativeGuard(env) && name !== "terminal_get_status") {
        const proof = await client.callTool({ name: "terminal_get_status", arguments: {} }, undefined, {
          timeout: 8000,
          ...cancel,
        });
        if (proof.isError) throw Error("Owned tester same-session status unavailable");
        const item = Array.isArray(proof.content) ? proof.content[0] : undefined;
        verifyOwnedNativeStatus(
          env,
          proof.structuredContent ??
            (isRecord(item) && typeof item.text === "string" ? JSON.parse(item.text) : undefined),
        );
      }
      phase.last = name;
      const schema = inventory.get(name)?.inputSchema;
      if (
        !schema ||
        schema.required?.some((field) => !Object.hasOwn(args, field)) ||
        Object.keys(args).some((field) => !Object.hasOwn(schema.properties ?? {}, field))
      )
        throw new Error(`Unexpected live argument schema for ${name}.`);
      const answer = await client.callTool({ name, arguments: args }, undefined, {
        timeout: 25_000,
        ...cancel,
      });
      const item = Array.isArray(answer.content) ? answer.content[0] : undefined;
      const raw = isRecord(item) && typeof item.text === "string" ? item.text : "";
      if (answer.isError) throw new Error(`${name}: ${raw.replaceAll(key, "***").slice(0, 350)}`);
      const value = answer.structuredContent ?? JSON.parse(raw);
      if (name === "terminal_get_status") verifyOwnedNativeStatus(env, value);
      return value;
    };
    const mode = async () => record(await invoke("terminal_get_status"));
    const read = async (name: Op, args?: Row) => record(await invoke(name, args));
    const write = async (name: (typeof WRITES)[number], args?: Row) => {
      if ((await mode()).mode !== "IsTester")
        throw new Error("OsEngine must remain in historical tester mode.");
      return invoke(name, args);
    };
    const terminal = await mode();
    if (terminal.mode !== "IsTester") throw new Error("Open OsTester first in the isolated OsEngine window.");
    const initialExecution = await read("tester_execution_get_config");
    let conditionalBinaryHash: string | undefined;
    if (
      spec.conditional_execution_model ||
      (initialExecution.engine_sha256 === CONDITIONAL_TRACE_ENGINE_SHA256 && spec.native_slippage_policy)
    ) {
      if (!env.OSENGINE_BINARY_FILE || !isAbsolute(env.OSENGINE_BINARY_FILE))
        throw new Error("Conditional execution requires an absolute pinned native DLL path");
      conditionalBinaryHash = createHash("sha256")
        .update(await readFile(env.OSENGINE_BINARY_FILE))
        .digest("hex");
    }
    verifyConditionalExecutionMode(
      spec.conditional_execution_model,
      initialExecution,
      conditionalBinaryHash,
      false,
    );
    if (spec.native_slippage_policy && !spec.conditional_execution_model)
      verifyResearchMarketStressMode(initialExecution, false, conditionalBinaryHash);
    else if (
      !spec.native_slippage_policy &&
      initialExecution.candle_market_slippage_model === NATIVE_MARKET_STRESS_MODEL
    )
      throw new Error("Explicit native_slippage_policy is required for this opt-in research tester");
    const bots = await invoke("bot_get_list");
    if (
      !(Array.isArray(bots) && bots.length === 0) &&
      !(isRecord(bots) && Array.isArray(bots.bots) && bots.bots.length === 0)
    )
      throw new Error("OsTester must have no pre-existing robots.");
    const before = await read("tester_get_status");
    if (
      before.regime !== "NotActive" &&
      !(before.regime === "Pause" && before.progress_percent === 100 && before.is_already_started === false)
    )
      throw new Error("OsTester is already in use; reset it before starting a fresh experiment.");
    const map = await read("wiki_securities_mapping_info", {
      query: spec.ticker,
      connector: "MoexDataServer",
      exact: true,
      limit: 10,
    });
    if (
      !Array.isArray(map.results) ||
      map.results.filter(
        (row) =>
          isRecord(row) &&
          row.is_data_feed_supported === true &&
          isRecord(row.security) &&
          row.security.name === spec.ticker &&
          String(row.security.nameClass).endsWith("#TQBR"),
      ).length !== 1
    )
      throw new Error("No unique MOEX TQBR share in OsEngine's data directory.");
    if (spec.generated_id) await registeredProfile(root, spec.generated_id, env);
    const robot = await read("wiki_robot_info", { class_name: strategy });
    if (robot.class_name !== strategy) throw new Error("The requested bundled strategy is unavailable.");
    phase.last = "MOEX ISS dataset";
    const folder = join(out, "data");
    const data = dataSet
      ? { ...dataSet, name: `${spec.ticker}.txt` }
      : await prepareTesterDataset(folder, spec);
    // Preserve immutable observation bytes before the tester can change its selected set.
    const candleRoot = dataSet ? env.OSENGINE_LOCAL_DATA_DIR : folder;
    if (!candleRoot || !isAbsolute(candleRoot))
      throw new Error("Absolute historical candle directory required");
    const candlePath = dataSet
      ? join(candleRoot, dataSet.setName, spec.ticker, timeframe, `${spec.ticker}.txt`)
      : join(candleRoot, `${spec.ticker}.txt`);
    const confined = relative(candleRoot, candlePath);
    if (confined.startsWith("..") || isAbsolute(confined))
      throw new Error("Historical candle path escaped its directory");
    const candleBytes = await readFile(candlePath);
    if (createHash("sha256").update(candleBytes).digest("hex") !== data.sha256)
      throw new Error("Historical candle bytes changed after data preparation");
    const observations = parseOsDataCandles(candleBytes.toString("utf8"), spec, timeframe);
    await save(out, "dataset.json", data);
    await save(out, "market-observations.json", {
      ticker: spec.ticker,
      timeframe,
      sha256: data.sha256,
      time_zone: "Europe/Moscow",
      timestamp_basis: "bar_start",
      candles: observations,
    });
    if (data.candles < profile.warmup + 20)
      throw new Error("Insufficient candles after the strategy warmup.");
    await save(out, "request.json", { spec, data, strategy, osengine_version: terminal.version });
    await saveExperimentProvenance(
      out,
      generated
        ? { ...env, OSENGINE_STRATEGY_DIR: undefined, OSENGINE_STRATEGY_FILE: generated.source }
        : env,
      terminal.version,
      generated ? "IntersectionOfTwoEma" : strategy,
    );
    await write("tester_data_set_config", {
      ...(dataSet
        ? { source_type: "Set", set_name: dataSet.setName.replace(/^Set_/, "") }
        : { source_type: "Folder", folder_path: folder }),
      type_tester_data: "Candle",
      date_from: dataSet?.first_timestamp ?? `${data.first}T00:00:00`,
      date_to: dataSet?.last_timestamp ?? `${data.last}T00:00:00`,
      delete_trades_from_memory: true,
    });
    let security: Row | undefined;
    for (let i = 0; i < 16 && !security; i++) {
      const available = await read("tester_get_securities");
      if (Array.isArray(available.securities))
        security = available.securities.find((item) => isRecord(item) && item.name === data.name);
      if (!security) await pause(750, undefined, cancel);
    }
    if (!security) throw new Error("The imported security has not appeared in OsTester.");
    await write("tester_execution_set_config", {
      slippage_to_simple_order: spec.slippage_steps,
      slippage_to_stop_order: spec.slippage_steps,
      order_execution_type: "Intersection",
    });
    await write("tester_portfolio_set_config", {
      start_portfolio: spec.capital,
      portfolio_calculation_enabled: true,
    });
    await write("tester_charges_set_config", {
      dividends_is_on: false,
      taxes_is_on: false,
      margin_regime: "Off",
    });
    if (spec.generated_id) await registeredProfile(root, spec.generated_id, env);
    await write("bot_create", { strategy_name: strategy, name: id });
    const target = { mode: "IsTester", bot: id, commission: spec.commission_percent } as const;
    const [tabConfig] = await configureHistoricalSimpleTabs(invoke, target, {
      kind: "single",
      strategy,
      binding: { security: data.name, timeframe },
    });
    const parameters = profile.parameters;
    await write("bot_set_params", { bot_id: id, parameters });
    const executionConfig = await read("tester_execution_get_config");
    verifyConditionalExecutionMode(
      spec.conditional_execution_model,
      executionConfig,
      conditionalBinaryHash,
      true,
    );
    if (spec.native_slippage_policy && !spec.conditional_execution_model)
      verifyResearchMarketStressMode(executionConfig, true, conditionalBinaryHash);
    await save(out, "tester-config.json", {
      data: await read("tester_data_get_config"),
      execution: executionConfig,
      portfolio: await read("tester_portfolio_get_config"),
      charges: await read("tester_charges_get_config"),
      tab: tabConfig,
      parameters: await invoke("bot_get_params", { bot_id: id }),
    });
    await pause(6000, undefined, cancel);
    await verifyHistoricalRobot(invoke, target, strategy);
    if (options.expectedDataset && dataSet)
      await verifyPinnedOsDataBeforeStart(
        env,
        { ...spec, timeframe },
        options.expectedDataset,
        dataSet.settings_sha256,
        await read("tester_data_get_config"),
        signal,
      );
    await write("tester_start", { fast_forward: true });
    let status: Row | undefined;
    for (let i = 0; i < 120; i++) {
      status = await read("tester_get_status");
      if (status.regime === "Pause" && status.progress_percent === 100) break;
      await pause(1000, undefined, cancel);
    }
    if (status?.regime !== "Pause" || status.progress_percent !== 100)
      throw new Error("OsTester did not confirm completion; tester_start was not retried.");
    const report = await read("tester_get_report");
    const journal = await read("bot_journal_get_statistics", { bot_name: id, side: "All" });
    await save(out, "ostester-report.json", report);
    await save(out, "robot-journal.json", journal);
    const reportedSettings = record(report.tester_settings);
    if ((reportedSettings.conditional_execution_model ?? undefined) !== spec.conditional_execution_model)
      throw new Error("Reported conditional execution model differs from the experiment request");
    if (dataSet) {
      const actualSet = record(report.data_set).name;
      if (
        typeof actualSet !== "string" ||
        actualSet.replace(/^Set_/, "") !== dataSet.setName.replace(/^Set_/, "")
      )
        throw new Error("OsTester report is for a different OsData set.");
    }
    const metrics = verifySingleRobotReport(report, journal, id, {
      capital: spec.capital,
      slippage: spec.slippage_steps,
      commission: spec.commission_percent,
      security: data.name,
      timeframe,
    });
    const independentEquity = auditNativeEquity(report, {
      capital: spec.capital,
      ticker: spec.ticker,
      timeframe,
      candles: observations,
      moexRubleSharesVerified: true,
    });
    await save(out, "independent-equity.json", independentEquity);
    const terminalReconciliation = auditTerminalReconciliation(report, independentEquity, {
      ticker: spec.ticker,
      timeframe,
      time_zone: "Europe/Moscow",
      timestamp_basis: "bar_start",
      candles: observations,
    });
    await save(out, "terminal-reconciliation.json", terminalReconciliation);
    const executionCoverage = auditNativeFillCoverage({
      run: id,
      request: { spec, strategy, data },
      report,
      dataset: data,
      provenance: JSON.parse(await readFile(join(out, "provenance.json"), "utf8").catch(() => "null")),
      market: {
        ticker: spec.ticker,
        timeframe,
        sha256: data.sha256,
        time_zone: "Europe/Moscow",
        timestamp_basis: "bar_start",
        candles: observations,
      },
    });
    const summary = {
      status: "completed",
      ...(spec.conditional_execution_model
        ? { conditional_execution_model: spec.conditional_execution_model }
        : {}),
      run: id,
      folder: out,
      strategy,
      data,
      tester: status,
      events: [...events],
      metrics,
      independent_equity: independentEquity,
      terminal_reconciliation: terminalReconciliation,
      execution_coverage: executionCoverage,
    };
    await save(out, "summary.json", summary);
    await write("bot_delete", { bot_id: id });
    return summary;
  } catch (error) {
    const reason = (error instanceof Error ? error.message : String(error)).replaceAll(key, "***");
    await save(out, "failure.json", { status: "failed", step: phase.last, reason }).catch(() => {});
    throw new Error(`OsTester (${phase.last}): ${reason}. Check ${out}`);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
    await lock.close();
    await unlink(lockPath);
    await archiveExperiment(root, id);
  }
}

function record(value: unknown): Row {
  if (!isRecord(value)) throw new Error("OsEngine result is not an object.");
  return value;
}

export function verifySingleRobotReport(
  report: Row,
  journal: Row,
  id: string,
  expected: {
    capital: number;
    slippage: number;
    commission: number;
    security: string;
    timeframe?: ResearchTimeframe;
  },
) {
  const settings = record(report.tester_settings);
  const [robot] = Array.isArray(report.robots) ? report.robots : [];
  const [result] = Array.isArray(report.robot_results) ? report.robot_results : [];
  const stats = record(report.statistics_full);
  if (
    !Array.isArray(report.robots) ||
    report.robots.length !== 1 ||
    !isRecord(robot) ||
    robot.name !== id ||
    !Array.isArray(report.robot_results) ||
    report.robot_results.length !== 1 ||
    !isRecord(result) ||
    result.robot !== id
  )
    throw new Error("OsTester report does not belong to the requested single robot.");
  if (!Array.isArray(robot.sources) || robot.sources.length !== 1)
    throw new Error("OsTester report must contain exactly one source for the requested robot.");
  const [source] = robot.sources;
  if (
    !isRecord(source) ||
    source.security !== expected.security ||
    source.timeframe !== (expected.timeframe ?? "Day") ||
    source.portfolio !== "GodMode" ||
    source.commission_type !== "Percent" ||
    source.commission_value !== expected.commission ||
    settings.start_portfolio !== expected.capital ||
    settings.order_execution_type !== "Intersection" ||
    settings.slippage_to_simple_order !== expected.slippage ||
    settings.slippage_to_stop_order !== expected.slippage
  )
    throw new Error("OsTester report differs from requested data, capital or execution settings.");
  const pairs = [
    ["profit_abs", "net_profit"],
    ["trades", "deals_count"],
    ["commission", "commission"],
  ] as const;
  for (const [reportKey, journalKey] of pairs) {
    const value = stats[reportKey];
    if (
      typeof value !== "number" ||
      !Number.isFinite(value) ||
      value !== journal[journalKey] ||
      value !== result[reportKey]
    )
      throw new Error(`Mismatch between OsTester, robot result and journal for ${reportKey}.`);
  }
  return {
    source: "OsTester statistics_full, verified against robot result and journal",
    net_profit: stats.profit_abs,
    net_profit_percent_osengine: stats.profit_percent,
    trades: stats.trades,
    commission: stats.commission,
    profit_factor: stats.profit_factor,
    max_drawdown_percent_osengine: stats.max_drawdown,
    sharpe_osengine: stats.sharpe_ratio,
    win_rate_percent: stats.winning_trades_percent,
    capital_utilization_percent: stats.capital_utilization_percent,
  };
}

function save(folder: string, file: string, value: unknown) {
  return writeFile(join(folder, file), `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
}
