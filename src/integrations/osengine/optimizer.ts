// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { guardOwnedNative, hasOwnedNativeGuard, verifyOwnedNativeStatus } from "./arc-owned-guard.js";
import { saveExperimentProvenance } from "./experiment-provenance.js";
import { archiveExperiment } from "./experiment-store.js";
import { assertFinalDataAccess, claimHistoricalDataAccess } from "./final-registry.js";
import { generatedWarmup, registeredProfile } from "./generated-profile.js";
import { configureHistoricalSimpleTabs, verifyHistoricalRobot } from "./generation-native-tabs.js";
import {
  normalizeOptimizerReport,
  optimizerGrid,
  optimizerInput,
  phaseSchema,
  verifyOptimizerPhaseSchedule,
} from "./optimizer-report.js";
import {
  type PinnedOsDataDataset,
  prepareOsDataSet,
  readPinnedOsDataSet,
  verifyPinnedOsDataBeforeStart,
} from "./osdata.js";
import { researchAxes } from "./research-strategies.js";

type Row = Record<string, unknown>;
type Session = Awaited<ReturnType<typeof connect>>;
type Progress = { event: string; data?: Row };

export async function runOsEngineOptimization(env: NodeJS.ProcessEnv, specFile: string, root: string) {
  return runOptimizerExperiment(env, JSON.parse(await readFile(specFile, "utf8")), root);
}

export async function runOptimizerExperiment(
  env: NodeJS.ProcessEnv,
  input: unknown,
  root: string,
  signal?: AbortSignal,
  options: { expectedDataset?: PinnedOsDataDataset } = {},
) {
  const spec = optimizerInput.parse(input);
  await assertFinalDataAccess(root, spec.ticker, spec.from, spec.to);
  const generated = spec.generated_id ? await registeredProfile(root, spec.generated_id, env) : undefined;
  if (generated?.positionSizingEnabled)
    throw new Error(
      "Audited dynamic sizing currently requires the single-bot Tester; optimizer shared-portfolio sizing is not verified",
    );
  if (generated && spec.strategy) throw new Error("Choose a generated robot or an existing strategy.");
  const strategy = generated?.strategy ?? spec.strategy ?? "IntersectionOfTwoEma";
  const [fastName, slowName] = generated?.axes ?? researchAxes[spec.strategy ?? "IntersectionOfTwoEma"];
  const grid = optimizerGrid(spec);
  const key = env.OSENGINE_MCP_API_KEY?.trim();
  const port = Number(env.OSENGINE_MCP_PORT ?? "6500");
  if (
    env.OSENGINE_TESTER_ISOLATED !== "1" ||
    !key ||
    /[\r\n]/.test(key) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("Use an isolated local OsEngine with its MCP key and port.");
  const endpoint = new URL(`http://localhost:${port}/api/v2/mcp`);
  signal?.throwIfAborted();
  await mkdir(root, { recursive: true });
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const lock = await open(lockPath, "wx").catch((error: unknown) => {
    if (isRecord(error) && error.code === "EEXIST")
      throw new Error("An OsEngine experiment already holds this port.");
    throw error;
  });
  try {
    await claimHistoricalDataAccess(root, spec.ticker, spec.from, spec.to, "native-optimizer");
  } catch (error) {
    await lock.close();
    await unlink(lockPath);
    throw error;
  }

  const run = `opt_${randomUUID().replaceAll("-", "")}`;
  const folder = join(root, run);
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2));
  let optimizer: Session | undefined;
  let switched = false;
  let stage = "OsData preparation";
  const events: Progress[] = [];

  try {
    await mkdir(folder);
    await save("request.json", spec);
    const data = options.expectedDataset
      ? await readPinnedOsDataSet(env, spec, options.expectedDataset, signal)
      : await prepareOsDataSet(env, spec, signal);
    if (
      data.candles <
      Math.max(
        spec.fast.stop,
        generated ? generatedWarmup(generated.model, spec.slow.stop) : spec.slow.stop,
      ) +
        20
    )
      throw new Error("Insufficient candles for strategy warmup.");
    await save("dataset.json", data);

    stage = "open optimizer";
    const tester = await connect(endpoint, key, signal, undefined, env);
    try {
      if (row(await tester.call("terminal_get_status")).mode !== "IsTester")
        throw new Error("Expected the isolated historical tester.");
      const status = row(await tester.call("tester_get_status"));
      const rawBots = await tester.call("bot_get_list");
      const bots = Array.isArray(rawBots) ? rawBots : row(rawBots).bots;
      if (
        !Array.isArray(bots) ||
        bots.length !== 0 ||
        !(
          status.regime === "NotActive" ||
          (status.regime === "Pause" &&
            status.progress_percent === 100 &&
            status.is_already_started === false)
        )
      )
        throw new Error("OsOptimizer requires an idle historical tester without existing robots.");
      await tester.call("terminal_launch", { mode: "optimizer" });
      switched = true;
    } finally {
      await tester.close();
    }
    optimizer = await waitForMode(endpoint, key, "IsOsOptimizer", signal, events, env);
    const call = optimizer.call;
    await saveExperimentProvenance(
      folder,
      generated
        ? { ...env, OSENGINE_STRATEGY_DIR: undefined, OSENGINE_STRATEGY_FILE: generated.source }
        : env,
      row(await call("terminal_get_status")).version,
      generated ? "IntersectionOfTwoEma" : strategy,
    );
    if (row(await call("optimizer_get_status")).is_running !== false)
      throw new Error("OsOptimizer is already running.");

    stage = "configure dataset and robot";
    const name = data.setName.replace(/^Set_/, "");
    await call("optimizer_data_set_config", {
      source_type: "Set",
      set_name: name,
      type_tester_data: "Candle",
    });
    const window = { date_from: `${data.first}T00:00:00`, date_to: `${data.last}T00:00:00` };
    const storage = await waitFor(
      async () => {
        const status = row(await call("optimizer_data_get_status"));
        return status.is_loaded === true &&
          typeof status.time_min === "string" &&
          typeof status.time_max === "string" &&
          status.time_min.slice(0, 10) === data.first &&
          status.time_max.slice(0, 10) === data.last
          ? status
          : undefined;
      },
      30_000,
      signal,
      "OsOptimizer did not load the expected dataset bounds.",
    );
    const dataConfig = row(await call("optimizer_data_set_config", window));
    if (
      dataConfig.source_type !== "Set" ||
      dataConfig.set_name !== name ||
      dataConfig.type_tester_data !== "Candle"
    )
      throw new Error("OsOptimizer did not select the requested OsData set.");
    if (spec.generated_id) await registeredProfile(root, spec.generated_id, env);
    const bot = row(await call("optimizer_bot_set", { strategy_name: strategy }));
    if (bot.strategy_name !== strategy || bot.is_loaded !== true)
      throw new Error("OsOptimizer did not load the research robot.");
    const [tabConfig] = await configureHistoricalSimpleTabs(
      call,
      { mode: "IsOsOptimizer" },
      { kind: "single", strategy, binding: { security: `${spec.ticker}.txt`, timeframe: "Day" } },
    );

    stage = "configure costs and optimization grid";
    const execution = {
      commission_type: "Percent",
      commission_value: spec.commission_percent,
      order_execution_type: "Intersection",
      slippage_to_simple_order: spec.slippage_steps,
      slippage_to_stop_order: spec.slippage_steps,
      start_deposit: spec.capital,
      clearing: [],
      non_trade_periods: [],
    };
    const costs = row(await call("optimizer_trade_settings_set", execution));
    for (const [field, value] of Object.entries(execution)) {
      const actual = costs[field];
      if (Array.isArray(value) ? !Array.isArray(actual) || actual.length !== 0 : actual !== value)
        throw new Error(`OsOptimizer trade setting did not apply: ${field}.`);
    }
    const charges = { dividends_is_on: false, margin_regime: "Off", taxes_is_on: false };
    const returnedCharges = row(await call("optimizer_dividends_set_config", charges));
    if (Object.entries(charges).some(([field, value]) => returnedCharges[field] !== value))
      throw new Error("OsOptimizer dividend, margin or tax settings did not apply.");
    const threadCount = env.OSENGINE_OPTIMIZER_THREADS === "1" ? 1 : 2;
    const threads = row(await call("optimizer_set_threads", { threads_count: threadCount }));
    if (threads.threads_count !== threadCount) throw new Error("OsOptimizer thread count did not apply.");
    await call("optimizer_params_reset");
    const active = [
      { name: fastName, ...spec.fast, value: spec.fast.start, step_type: "Absolute", on: true },
      { name: slowName, ...spec.slow, value: spec.slow.start, step_type: "Absolute", on: true },
    ];
    const fixed = Object.entries({
      Regime: "OnlyLong",
      "Volume type": "Contracts",
      Volume: 1,
      "Order type": "Market",
      "Slippage %": 0,
    }).map(([name, value]) => ({ name, value, on: false }));
    const parameters = row(
      await call("optimizer_params_set", { parameters: [...active, ...fixed] }),
    ).parameters;
    if (
      !Array.isArray(parameters) ||
      parameters.filter((item) => isRecord(item) && item.on === true).length !== 2 ||
      [...active, ...fixed].some(
        (expected) =>
          !parameters.some(
            (actual) =>
              isRecord(actual) && Object.entries(expected).every(([field, value]) => actual[field] === value),
          ),
      )
    )
      throw new Error("OsOptimizer parameter values or ranges differ from the request.");

    stage = "verify phases, filters and estimated passes";
    const phaseConfig = row(
      await call("optimizer_phases_set", {
        time_start: window.date_from,
        time_end: window.date_to,
        iteration_count: spec.phases.iterations,
        percent_on_filtration: spec.phases.out_of_sample_percent,
        last_in_sample: spec.phases.last_in_sample,
      }),
    );
    const { filters } = spec;
    const retainFullGrid = spec.report_contract === "full-grid-local-filter-v2";
    const filtration = {
      filter_profit_is_on: false,
      filter_middle_profit_is_on: false,
      filter_deals_count_is_on: !retainFullGrid,
      filter_deals_count_value: filters.min_trades,
      filter_profit_factor_is_on: !retainFullGrid && filters.min_profit_factor !== undefined,
      filter_profit_factor_value: filters.min_profit_factor ?? 0,
      filter_max_draw_down_is_on: !retainFullGrid && filters.max_drawdown_percent !== undefined,
      filter_max_draw_down_value: -(filters.max_drawdown_percent ?? 0),
    };
    const returnedFilters = row(await call("optimizer_filters_set", filtration));
    if (Object.entries(filtration).some(([field, value]) => returnedFilters[field] !== value))
      throw new Error("OsOptimizer filters differ from the request.");
    const phases = z.array(phaseSchema).parse(row(await call("optimizer_phases_get")).fazes);
    if (
      phaseConfig.iteration_count !== spec.phases.iterations ||
      phaseConfig.last_in_sample !== spec.phases.last_in_sample ||
      phaseConfig.percent_on_filtration !== spec.phases.out_of_sample_percent ||
      phases.length !== grid.phases ||
      phases.some(
        (phase, i) =>
          phase.type !== (i % 2 === 0 ? "InSample" : "OutOfSample") ||
          phase.time_start.slice(0, 10) < data.first ||
          phase.time_end.slice(0, 10) > data.last ||
          phase.time_start >= phase.time_end,
      ) ||
      phases[0]?.time_start.slice(0, 10) !== data.first
    )
      throw new Error("OsOptimizer did not create the requested phase schedule within the dataset.");
    verifyOptimizerPhaseSchedule(spec, phases);
    const passCount = row(await call("optimizer_get_pass_count")).pass_count;
    if (passCount !== grid.passes)
      throw new Error("OsOptimizer pass estimate disagrees with the bounded grid.");
    await save("optimizer-config.json", {
      storage,
      data: dataConfig,
      bot,
      tab: tabConfig,
      costs,
      charges,
      parameters,
      filters: returnedFilters,
      ...(retainFullGrid
        ? { report_contract: spec.report_contract, local_eligibility_filters: filters }
        : {}),
      phases,
      passCount,
      threads,
    });

    stage = "run OsOptimizer";
    await verifyHistoricalRobot(call, { mode: "IsOsOptimizer" }, strategy);
    if (options.expectedDataset)
      await verifyPinnedOsDataBeforeStart(
        env,
        spec,
        options.expectedDataset,
        data.settings_sha256,
        await call("optimizer_data_get_config"),
        signal,
      );
    const start = row(await call("optimizer_start"));
    if (start.started !== true)
      throw new Error(`OsOptimizer refused to start: ${JSON.stringify(start.errors ?? [])}`);
    const status = await waitFor(
      async () => {
        const status = row(await call("optimizer_get_status"));
        return status.is_running === false ? status : undefined;
      },
      180_000,
      signal,
      "OsOptimizer did not finish within the allotted time; start was not retried.",
    );

    stage = "verify OsOptimizer report";
    const report = await call("optimizer_get_report");
    await save("osoptimizer-report.json", report);
    const results = normalizeOptimizerReport(report, spec, phases);
    const summary = {
      status: "completed",
      run,
      folder,
      strategy,
      parameter_names: [fastName, slowName],
      data,
      pass_count_estimate: passCount,
      optimizer: status,
      events,
      phases: results,
      independent_validation: "not_performed",
    };
    await save("summary.json", summary);
    return summary;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replaceAll(key, "***");
    await save("failure.json", { status: "failed", stage, message, events }).catch(() => {});
    throw new Error(`OsOptimizer (${stage}): ${message}. Check ${folder}`);
  } finally {
    try {
      await optimizer?.close();
      if (switched)
        await restoreTester(endpoint, key, env).catch(async (error: unknown) => {
          const message = (error instanceof Error ? error.message : String(error)).replaceAll(key, "***");
          await save("restore-warning.json", { message });
        });
    } finally {
      await lock.close();
      await unlink(lockPath);
      await archiveExperiment(root, run);
    }
  }
}

async function connect(
  endpoint: URL,
  key: string,
  signal?: AbortSignal,
  events?: Progress[],
  env?: NodeJS.ProcessEnv,
) {
  if (env) await guardOwnedNative(env);
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        redirect: "error",
        ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(3000) } : {}),
      }),
  });
  const capabilities = { experimental: {}, logging: {} };
  const client = new Client({ name: "TradingAgents OsOptimizer", version: "1" }, { capabilities });
  const cancel = signal ? { signal } : {};
  client.setNotificationHandler(LoggingMessageNotificationSchema, ({ params }) => {
    const notice = params.data;
    if (
      events &&
      events.length < 200 &&
      isRecord(notice) &&
      typeof notice.event === "string" &&
      /^optimizer\.test\.(progress|finished)$/.test(notice.event)
    ) {
      events.push({ event: notice.event, ...(isRecord(notice.data) ? { data: notice.data } : {}) });
    }
  });
  const close = async () => {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { timeout: 3500, ...cancel });
    if (!transport.sessionId) throw new Error("MCP V2 session missing.");
    const schemas = new Map<
      string,
      Awaited<ReturnType<typeof client.listTools>>["tools"][number]["inputSchema"]
    >();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 3500, ...cancel });
      for (const tool of page.tools) schemas.set(tool.name, tool.inputSchema);
      cursor = page.nextCursor;
      if (cursor && (cursors.has(cursor) || cursors.size >= 25))
        throw new Error("Invalid OsEngine tools cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    return {
      close,
      async call(name: string, args: Row = {}) {
        if (env) await guardOwnedNative(env);
        if (env && hasOwnedNativeGuard(env) && name !== "terminal_get_status") {
          const proof = await client.callTool({ name: "terminal_get_status", arguments: {} }, undefined, {
            timeout: 8000,
            ...cancel,
          });
          if (proof.isError) throw Error("Owned optimizer same-session status unavailable");
          const item = Array.isArray(proof.content) ? proof.content[0] : undefined;
          verifyOwnedNativeStatus(
            env,
            proof.structuredContent ??
              (isRecord(item) && typeof item.text === "string" ? JSON.parse(item.text) : undefined),
          );
        }
        const schema = schemas.get(name);
        if (
          !schema ||
          schema.required?.some((field) => !Object.hasOwn(args, field)) ||
          Object.keys(args).some((field) => !Object.hasOwn(schema.properties ?? {}, field))
        )
          throw new Error(`OsEngine did not advertise the expected schema for ${name}.`);
        const reply = await client.callTool({ name, arguments: args }, undefined, {
          timeout: 15000,
          ...cancel,
        });
        const content = Array.isArray(reply.content) ? reply.content[0] : undefined;
        if (reply.isError) throw new Error(`OsEngine rejected ${name}.`);
        const value =
          reply.structuredContent ??
          (isRecord(content) && typeof content.text === "string" ? JSON.parse(content.text) : undefined);
        if (isRecord(value) && typeof value.code === "number" && value.code < 0)
          throw new Error(`OsEngine rejected ${name}: ${String(value.message)}`);
        if (env && name === "terminal_get_status") verifyOwnedNativeStatus(env, value);
        return value;
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

async function waitFor<T>(
  poll: () => Promise<T | undefined>,
  timeout: number,
  signal: AbortSignal | undefined,
  message: string,
) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const value = await poll();
    if (value !== undefined) return value;
    await delay(1000, undefined, { signal });
  }
  throw new Error(message);
}

async function waitForMode(
  endpoint: URL,
  key: string,
  mode: string,
  signal?: AbortSignal,
  events?: Progress[],
  env?: NodeJS.ProcessEnv,
) {
  return waitFor(
    async () => {
      let session: Session | undefined;
      try {
        session = await connect(endpoint, key, signal, events, env);
        if (row(await session.call("terminal_get_status")).mode === mode) return session;
      } catch {
        /* OsEngine can be off while restarting. */
      }
      await session?.close();
    },
    90_000,
    signal,
    `OsEngine did not reach ${mode}.`,
  );
}

async function restoreTester(endpoint: URL, key: string, env?: NodeJS.ProcessEnv) {
  const session = await connect(endpoint, key, undefined, undefined, env);
  try {
    const mode = row(await session.call("terminal_get_status")).mode;
    if (mode === "IsTester") return;
    if (mode !== "IsOsOptimizer" || row(await session.call("optimizer_get_status")).is_running !== false)
      throw new Error("OsEngine was not restored because its optimizer may be active or its mode changed.");
    await session.call("terminal_launch", { mode: "testerlight" });
  } finally {
    await session.close();
  }
  await (await waitForMode(endpoint, key, "IsTester", undefined, undefined, env)).close();
}

function row(value: unknown): Row {
  if (!isRecord(value)) throw new Error("OsEngine returned an unreadable optimizer response.");
  return value;
}
