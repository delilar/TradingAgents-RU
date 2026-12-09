// SPDX-License-Identifier: Apache-2.0
import { open, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import type { ModelSettings, ReturnSeries } from "./allocation-math.js";

const TOOLS = [
  "terminal_get_status",
  "tester_get_status",
  "bot_get_list",
  "terminal_launch",
  "allocation_get_status",
  "allocation_bots_set",
  "allocation_bots_get",
  "allocation_settings_set",
  "allocation_clustering_settings_set",
  "allocation_clustering_calculate",
  "allocation_clustering_result_get",
  "allocation_hrp_settings_set",
  "allocation_hrp_calculate",
  "allocation_hrp_result_get",
  "allocation_result_save",
] as const;
type Tool = (typeof TOOLS)[number];
type Row = Record<string, unknown>;
const TERMINAL = "IsOsCapitalAllocation";
const row = (value: unknown) => {
  if (!isRecord(value)) throw new Error("Invalid OsEngine Allocation response.");
  return value;
};

/** Serialize a precomputed period return in the local build's Position/Order journal format. Files are used only as native calculator inputs. */
export function allocationJournal(id: string, periods: string[], returns: number[]) {
  const decimal = (value: number) => value.toFixed(14).replace(".", ",");
  return (
    periods
      .map((date, i) => {
        const [year, month, day] = date.split("-");
        const time = `${day}.${month}.${year} 12:00:00`;
        const order = [
          i + 1,
          "Tester",
          i + 1,
          "Buy",
          1,
          1,
          1,
          1,
          "Done",
          "Limit",
          time,
          "RETURN",
          "SIMULATION",
          time,
          time,
          time,
          "00:00:00",
          "null",
          "",
          time,
          "Day",
          "Tester",
          "False",
          0,
          "",
          "",
        ].join("@");
        const percent = (returns[i] as number) * 100;
        return [
          "Buy",
          "Done",
          id,
          decimal(percent),
          decimal(percent),
          `${order}^`,
          i + 1,
          "^^^",
          false,
          0,
          0,
          false,
          0,
          1,
          1,
          1,
          100,
          0,
          "",
          "",
          0,
          "None",
          false,
          false,
          "RETURN",
        ].join("#");
      })
      .join("\n") + "\n"
  );
}

const weightList = z.array(z.object({ bot_name: z.string(), weight_percent: z.number().min(0).max(100) }));
const resultSchema = z.object({
  clusters_count: z.number().int().positive(),
  clusters: z.array(
    z.object({
      cluster_number: z.number().int().positive(),
      bots: z.array(z.object({ bot_name: z.string() })),
    }),
  ),
  weights: weightList,
});
const hrpSchema = resultSchema.extend({
  allocation_leaf_order: z.array(z.string()),
  allocation_merges: z.array(
    z.object({
      left: z.number().int().nonnegative(),
      right: z.number().int().nonnegative(),
      distance: z.number().nonnegative(),
      size: z.number().int().positive(),
    }),
  ),
});

function checkNames(actual: string[], expected: string[]) {
  if (
    actual.length !== expected.length ||
    new Set(actual).size !== expected.length ||
    actual.some((id) => !expected.includes(id))
  )
    throw new Error("OsEngine Allocation returned unknown or missing series.");
}

export async function nativeAllocation(
  env: NodeJS.ProcessEnv,
  folder: string,
  periods: string[],
  series: ReturnSeries[],
  settings: ModelSettings,
  signal?: AbortSignal,
) {
  const port = Number(env.OSENGINE_MCP_PORT ?? "6500");
  const key = env.OSENGINE_MCP_API_KEY;
  if (env.OSENGINE_TESTER_ISOLATED !== "1" || !key || !Number.isInteger(port) || port < 1 || port > 65535)
    throw new Error("Allocation requires an isolated local OsEngine instance.");
  const files = await Promise.all(
    series.map(async ({ id, returns }) => {
      if (!/^[a-zA-Z0-9_-]{1,80}$/.test(id)) throw new Error("Invalid Allocation journal identifier.");
      const path = resolve(folder, `${id}_Deals.txt`);
      await writeFile(path, allocationJournal(id, periods, returns), { flag: "wx" });
      return path;
    }),
  );
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const lock = await open(lockPath, "wx").catch(() => {
    throw new Error("OsEngine is locked by another historical experiment.");
  });
  const url = new URL(`http://localhost:${port}/api/v2/mcp`);
  let live: Awaited<ReturnType<typeof connect>> | undefined;
  let switched = false;
  try {
    live = await connect(url, key, signal);
    if (row(await live.call("terminal_get_status")).mode !== "IsTester")
      throw new Error("Allocation can open only from the isolated historical tester.");
    const status = row(await live.call("tester_get_status"));
    const empty = await live.call("bot_get_list");
    const bots = Array.isArray(empty) ? empty : row(empty).bots;
    if (
      !Array.isArray(bots) ||
      bots.length !== 0 ||
      !(
        status.regime === "NotActive" ||
        (status.regime === "Pause" && status.progress_percent === 100 && status.is_already_started === false)
      )
    )
      throw new Error("Allocation requires an idle tester without existing bots.");
    const launch = await live.call("terminal_launch", { mode: "allocation" });
    if (typeof launch !== "string" || !launch.toLowerCase().includes("launching terminal in mode allocation"))
      throw new Error("OsEngine did not confirm Allocation launch.");
    switched = true;
    await live.close();
    live = undefined;
    live = await waitForMode(url, key, TERMINAL, signal);
    const { call } = live;
    if (row(await call("allocation_get_status")).bots_count !== 0)
      throw new Error("OsEngine Allocation already contains bots.");
    const engine = row(await call("terminal_get_status")).version;
    const readback = row(await call("allocation_bots_set", { files }));
    if (
      readback.bots_count !== series.length ||
      !Array.isArray(readback.not_found) ||
      readback.not_found.length
    )
      throw new Error("OsEngine did not load all prepared Allocation journals.");
    const observed = z
      .array(z.object({ bot_name: z.string(), path: z.string() }))
      .parse(row(await call("allocation_bots_get")).bots);
    const names = series.map(({ id }) => id);
    if (observed.some((bot, i) => bot.bot_name !== names[i] || resolve(bot.path) !== files[i]))
      throw new Error("OsEngine did not preserve the Allocation input ordering or paths.");
    const period = row(
      await call("allocation_settings_set", {
        period: settings.period,
        date_from: periods[0],
        date_to: periods.at(-1),
      }),
    );
    if (
      period.period !== settings.period ||
      String(period.date_from).slice(0, 10) !== periods[0] ||
      String(period.date_to).slice(0, 10) !== periods.at(-1)
    )
      throw new Error("OsEngine Allocation period settings differ from the requested window.");
    const thresholds = row(
      await call("allocation_clustering_settings_set", { min_correlation: settings.min_correlation }),
    );
    if (thresholds.min_correlation !== settings.min_correlation)
      throw new Error("OsEngine did not apply the correlation threshold.");
    const confirm = async (name: "allocation_clustering_calculate" | "allocation_hrp_calculate") => {
      const completed = row(await call(name));
      if (
        completed.calculated !== true ||
        completed.periods_count !== periods.length ||
        completed.bots_count !== names.length
      )
        throw new Error("Allocation calculation did not read all expected periods and strategies.");
    };
    await confirm("allocation_clustering_calculate");
    const clusteringRaw = await call("allocation_clustering_result_get");
    const clustering = resultSchema.parse(clusteringRaw);
    checkNames(
      clustering.clusters.flatMap(({ bots }) => bots.map(({ bot_name }) => bot_name)),
      names,
    );
    const requested = {
      correlation: settings.correlation,
      covariance: settings.covariance,
      linkage: settings.linkage,
    };
    const applied = row(await call("allocation_hrp_settings_set", requested));
    if (Object.entries(requested).some(([name, value]) => applied[name] !== value))
      throw new Error("OsEngine rejected HRP settings.");
    await confirm("allocation_hrp_calculate");
    const hrpRaw = await call("allocation_hrp_result_get");
    const hrp = hrpSchema.parse(hrpRaw);
    checkNames(
      hrp.weights.map(({ bot_name }) => bot_name),
      names,
    );
    checkNames(hrp.allocation_leaf_order, names);
    checkNames(
      hrp.clusters.flatMap(({ bots }) => bots.map(({ bot_name }) => bot_name)),
      names,
    );
    if (
      hrp.allocation_merges.length !== names.length - 1 ||
      hrp.allocation_merges.some(
        (merge, i) =>
          merge.left === merge.right || merge.left >= names.length + i || merge.right >= names.length + i,
      )
    )
      throw new Error("OsEngine returned an invalid HRP dendrogram.");
    const total = hrp.weights.reduce((n, w) => n + w.weight_percent, 0);
    if (Math.abs(total - 100) > names.length * 0.00005 + 1e-8)
      throw new Error("OsEngine HRP weights do not sum to one.");
    const weights = Object.fromEntries(
      hrp.weights.map(({ bot_name, weight_percent }) => [bot_name, weight_percent / total]),
    );
    const output = resolve(folder, "osengine-allocation.txt");
    const saved = row(await call("allocation_result_save", { file_path: output }));
    if (saved.saved !== true || saved.file_path !== output || !(await readFile(output)).length)
      throw new Error("OsEngine did not save its native allocation export.");
    await writeFile(
      join(folder, "osengine-results.json"),
      JSON.stringify({ engine, clustering: clusteringRaw, hrp: hrpRaw }, null, 2),
      { flag: "wx" },
    );
    return { engine, weights, clustering, hrp };
  } finally {
    try {
      await live?.close();
      if (switched) await restoreTesterMode(url, key);
    } finally {
      await lock.close();
      await unlink(lockPath);
    }
  }
}

async function restoreTesterMode(url: URL, key: string) {
  const current = await connect(url, key);
  try {
    const mode = row(await current.call("terminal_get_status")).mode;
    if (mode !== TERMINAL && mode !== "IsTester")
      throw new Error("OsEngine switched to an unexpected mode during Allocation.");
    if (mode === TERMINAL) await current.call("terminal_launch", { mode: "testerlight" });
  } finally {
    await current.close();
  }
  await (await waitForMode(url, key, "IsTester")).close();
}

async function connect(endpoint: URL, key: string, signal?: AbortSignal) {
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: (input, init) =>
      fetch(input, {
        ...init,
        redirect: "error",
        ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(3000) } : {}),
      }),
  });
  const client = new Client({ name: "TradingAgents OsAllocation", version: "1" });
  const cancel = signal ? { signal } : {};
  const close = async () => {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { timeout: 3500, ...cancel });
    if (!transport.sessionId) throw new Error("OsEngine did not establish a V2 MCP session.");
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
      if (cursor && (cursors.has(cursor) || cursors.size > 25))
        throw new Error("Invalid Allocation MCP discovery cursor.");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    async function call(name: Tool, args: Row = {}) {
      const schema = schemas.get(name);
      if (
        !TOOLS.includes(name) ||
        !schema ||
        schema.required?.some((field) => !Object.hasOwn(args, field)) ||
        Object.keys(args).some((field) => !Object.hasOwn(schema.properties ?? {}, field))
      )
        throw new Error(`Missing Allocation MCP schema: ${name}.`);
      const reply = await client.callTool({ name, arguments: args }, undefined, {
        timeout: 25000,
        ...cancel,
      });
      const first = Array.isArray(reply.content) ? reply.content[0] : undefined;
      if (reply.isError) throw new Error(`OsEngine rejected ${name}.`);
      const value: unknown =
        reply.structuredContent ??
        (isRecord(first) && typeof first.text === "string" ? JSON.parse(first.text) : undefined);
      if (isRecord(value) && typeof value.code === "number" && value.code < 0)
        throw new Error(`OsEngine failed ${name}.`);
      return value;
    }
    return { call, close };
  } catch (error) {
    await close();
    throw error;
  }
}

async function waitForMode(url: URL, key: string, mode: string, signal?: AbortSignal) {
  const end = Date.now() + 90000;
  while (Date.now() < end) {
    signal?.throwIfAborted();
    let live: Awaited<ReturnType<typeof connect>> | undefined;
    try {
      live = await connect(url, key, signal);
      if (row(await live.call("terminal_get_status")).mode === mode) return live;
    } catch {
      /* Expected while the terminal restarts. */
    }
    await live?.close();
    await delay(1000, undefined, { signal });
  }
  throw new Error(`OsEngine did not enter ${mode}.`);
}
