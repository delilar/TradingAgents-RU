// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { isRecord } from "../../config/json.js";
import { checkOsDataQuality, type OsDataDay } from "./osdata-quality.js";
import { type ResearchTimeframe, researchTimeframes } from "./research-strategies.js";

const OPS = [
  "terminal_get_status",
  "terminal_launch",
  "tester_get_status",
  "bot_get_list",
  "data_get_sets",
  "server_management_get_data_connectors",
  "server_management_activate",
  "server_instance_connect",
  "server_instance_get_securities",
  "data_create_set",
  "data_set_securities_add",
  "data_set_on",
  "data_get_security_status",
  "data_set_off",
] as const;
type Op = (typeof OPS)[number];
type Row = Record<string, unknown>;
type Request = { ticker: string; from: string; to: string; timeframe?: ResearchTimeframe };
const CONNECTOR = "MoexDataServer";

export type PinnedOsDataDataset = { path: string; version: string };

function assertSetScope(spec: Request, timeframe: ResearchTimeframe) {
  if (
    !/^[A-Z0-9]{1,16}$/.test(spec.ticker) ||
    !isoDate(spec.from) ||
    !isoDate(spec.to) ||
    spec.from >= spec.to ||
    !researchTimeframes.includes(timeframe)
  )
    throw new Error("OsData requires a ticker and increasing ISO date bounds.");
}

function osDataSlug(spec: Request, timeframe: ResearchTimeframe) {
  return `TA_${spec.ticker}_${spec.from.replaceAll("-", "")}_${spec.to.replaceAll("-", "")}${timeframe === "Day" ? "" : `_${timeframe}`}`;
}

export async function prepareOsDataSet(
  env: NodeJS.ProcessEnv,
  spec: Request,
  signal?: AbortSignal,
  options: { minimumCandles?: number } = {},
) {
  const timeframe = spec.timeframe ?? "Day";
  const minimumCandles = options.minimumCandles ?? 60;
  if (!Number.isSafeInteger(minimumCandles) || minimumCandles < 1 || minimumCandles > 60)
    throw Error("Invalid OsData coverage threshold");
  assertSetScope(spec, timeframe);
  const key = env.OSENGINE_MCP_API_KEY?.trim();
  const port = Number(env.OSENGINE_MCP_PORT ?? "6500");
  const dataDir = env.OSENGINE_LOCAL_DATA_DIR;
  if (
    env.OSENGINE_TESTER_ISOLATED !== "1" ||
    !key ||
    /[\r\n]/.test(key) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !dataDir ||
    !isAbsolute(dataDir)
  )
    throw new Error(
      "OsData requires the isolated local OsEngine and its absolute data directory (OSENGINE_LOCAL_DATA_DIR).",
    );
  const root = await realpath(dataDir);
  const endpoint = new URL(`http://localhost:${port}/api/v2/mcp`);
  const setSlug = osDataSlug(spec, timeframe);
  const setName = `Set_${setSlug}`;
  const cancellable = signal ? { signal } : {};

  async function session(activeSignal?: AbortSignal) {
    const cancel = activeSignal ? { signal: activeSignal } : {};
    const client = new Client({ name: "TradingAgents OsData", version: "1" });
    const transport = new StreamableHTTPClientTransport(endpoint, {
      requestInit: { headers: { "X-Api-Key": key as string } },
      fetch: (input, init) =>
        fetch(input, {
          ...init,
          redirect: "error",
          ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(3000) } : {}),
        }),
    });
    const close = async () => {
      await transport.terminateSession().catch(() => {});
      await client.close().catch(() => {});
    };
    try {
      await client.connect(transport, { timeout: 3500, ...cancel });
      if (!transport.sessionId) throw new Error("OsData did not establish V2 session.");
      const tools = new Map<
        string,
        Awaited<ReturnType<typeof client.listTools>>["tools"][number]["inputSchema"]
      >();
      const cursors = new Set<string>();
      let cursor: string | undefined;
      do {
        const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 3500, ...cancel });
        for (const tool of page.tools) tools.set(tool.name, tool.inputSchema);
        cursor = page.nextCursor;
        if (cursor && (cursors.has(cursor) || cursors.size >= 50))
          throw new Error("Invalid OsData discovery cursor.");
        if (cursor) cursors.add(cursor);
      } while (cursor);
      return {
        close,
        async call(name: Op, args: Row = {}): Promise<unknown> {
          const schema = tools.get(name);
          if (
            !schema ||
            schema.required?.some((field) => !Object.hasOwn(args, field)) ||
            Object.keys(args).some((field) => !Object.hasOwn(schema.properties ?? {}, field))
          )
            throw new Error(`OsData tool schema unavailable: ${name}.`);
          const reply = await client.callTool({ name, arguments: args }, undefined, {
            timeout: 15000,
            ...cancel,
          });
          if (reply.isError) throw new Error(`OsEngine rejected ${name}.`);
          const item = Array.isArray(reply.content) ? reply.content[0] : undefined;
          return (
            reply.structuredContent ??
            (isRecord(item) && typeof item.text === "string" ? JSON.parse(item.text) : undefined)
          );
        },
      };
    } catch (error) {
      await close();
      throw error;
    }
  }

  async function waitForMode(expected: string, activeSignal?: AbortSignal) {
    const deadline = Date.now() + 90000;
    while (Date.now() < deadline) {
      activeSignal?.throwIfAborted();
      let candidate: Awaited<ReturnType<typeof session>> | undefined;
      try {
        candidate = await session(activeSignal);
        if (row(await candidate.call("terminal_get_status")).mode === expected) return candidate;
      } catch {
        /* server is expected to disappear during restart */
      }
      await candidate?.close();
      await sleep(1000, undefined, activeSignal ? { signal: activeSignal } : {});
    }
    throw new Error(`OsEngine did not reach ${expected} after restart.`);
  }

  let connection = await session(signal);
  let inData = false;
  let failed = "";
  const restoreTester = async () => {
    const restore = await session();
    try {
      if (row(await restore.call("terminal_get_status")).mode !== "IsOsData")
        throw new Error("OsEngine mode changed during OsData preparation; tester was not reopened.");
      await restore.call("terminal_launch", { mode: "testerlight" });
    } finally {
      await restore.close();
    }
    const ready = await waitForMode("IsTester");
    await ready.close();
  };
  try {
    const mode = row(await connection.call("terminal_get_status")).mode;
    if (mode !== "IsTester" && mode !== "IsMainWindow" && mode !== "IsOsData")
      throw new Error("OsData refuses to switch other modes of OsEngine.");
    if (mode === "IsTester") {
      const bots = await connection.call("bot_get_list");
      const status = row(await connection.call("tester_get_status"));
      const list = Array.isArray(bots) ? bots : row(bots).bots;
      if (
        !Array.isArray(list) ||
        list.length ||
        !(
          status.regime === "NotActive" ||
          (status.regime === "Pause" &&
            status.progress_percent === 100 &&
            status.is_already_started === false)
        )
      )
        throw new Error("OsData refuses to switch a tester with an active experiment or existing robots.");
    }
    if (mode !== "IsOsData") {
      await connection.call("terminal_launch", { mode: "data" });
      await connection.close();
      connection = await waitForMode("IsOsData", signal);
    }
    inData = true;

    const fetched = await connection.call("data_get_sets");
    if (!Array.isArray(fetched)) throw new Error("OsData set inventory is unreadable.");
    const known = fetched.find((item) => isRecord(item) && item.name === setName);
    if (
      known &&
      (!isRecord(known) ||
        known.source !== CONNECTOR ||
        known.regime !== "Off" ||
        !Array.isArray(known.securities) ||
        known.securities.length !== 1 ||
        known.securities[0] !== spec.ticker)
    )
      throw new Error(
        "Existing OsData set is active or does not match the requested source and ticker; it was left untouched.",
      );
    if (!known) {
      const advertised = await connection.call("server_management_get_data_connectors");
      if (!Array.isArray(advertised) || !advertised.includes(CONNECTOR))
        throw new Error("Public MoexDataServer connector unavailable in OsData.");
      await connection.call("server_management_activate", { type: CONNECTOR });
      await connection.call("server_instance_connect", { type: CONNECTOR });
      let match: Row | undefined;
      const catalogueDeadline = Date.now() + 90000;
      while (!match && Date.now() < catalogueDeadline) {
        const inventory = row(
          await connection.call("server_instance_get_securities", {
            type: CONNECTOR,
            filter: spec.ticker,
          }),
        );
        const list = Array.isArray(inventory.securities) ? inventory.securities : [];
        match = selectMoexTqbr(list, spec.ticker);
        if (!match) await sleep(4000, undefined, cancellable);
      }
      if (!match)
        throw new Error(
          "MoexDataServer did not load the matching TQBR security. Check the OsEngine connector log. No dataset was created.",
        );
      const created = row(
        await connection.call("data_create_set", {
          name: setSlug,
          source: CONNECTOR,
          source_name: CONNECTOR,
          timeframes: [timeframe],
          date_from: `${spec.from}T00:00:00`,
          date_to: `${spec.to}T23:59:59`,
        }),
      );
      if (created.name !== setName) throw new Error("OsData returned a different dataset name.");
      const added = row(
        await connection.call("data_set_securities_add", {
          name: setName,
          securities: [
            {
              name: spec.ticker,
              class: match.nameClass,
              exchange: typeof match.exchange === "string" ? match.exchange : "",
            },
          ],
        }),
      );
      if (added.added_count !== 1) throw new Error("OsData did not add exactly one security.");
      await connection.call("data_set_on", { name: setName });
      try {
        let loaded = false;
        for (let i = 0; i < 30; i++) {
          const status = row(
            await connection.call("data_get_security_status", {
              name: setName,
              security: spec.ticker,
              timeframe,
            }),
          );
          // OsEngine counts rows by download chunk, before merging overlapping boundary candles.
          if (status.status === "Load" && status.percent_load === 100) {
            loaded = true;
            break;
          }
          await sleep(3000, undefined, cancellable);
        }
        if (!loaded) throw new Error(`OsData did not finish downloading the ${timeframe} series.`);
      } finally {
        await connection.call("data_set_off", { name: setName });
      }
    }
    return {
      setName,
      ticker: spec.ticker,
      board: "TQBR" as const,
      timeframe,
      source: CONNECTOR,
      requested_from: spec.from,
      requested_to: spec.to,
      ...(await snapshot(root, setName, spec, timeframe, signal, minimumCandles)),
    };
  } catch (error) {
    failed = error instanceof Error ? error.message : String(error);
    throw error;
  } finally {
    await connection.close();
    if (inData) {
      await restoreTester().catch((error: unknown) => {
        const reason = error instanceof Error ? error.message : String(error);
        throw new Error(failed ? `${failed} OsTester restoration also failed: ${reason}` : reason);
      });
    }
  }
}

export function selectMoexTqbr(list: readonly unknown[], ticker: string) {
  const matches = new Map<string, Row>();
  for (const item of list) {
    if (
      !isRecord(item) ||
      item.name !== ticker ||
      item.exchange !== "MOEX" ||
      typeof item.nameId !== "string" ||
      !item.nameId.startsWith(`${ticker}#stock#shares#TQBR#`) ||
      typeof item.nameClass !== "string" ||
      !item.nameClass.endsWith("#TQBR")
    )
      continue;
    const previous = matches.get(item.nameId);
    if (previous && (previous.nameClass !== item.nameClass || previous.exchange !== item.exchange))
      throw new Error("Conflicting records for the same MoexDataServer TQBR listing.");
    matches.set(item.nameId, item);
  }
  if (matches.size > 1) throw new Error("Ambiguous MoexDataServer TQBR listing.");
  return matches.values().next().value;
}

async function snapshot(
  root: string,
  set: string,
  spec: Request,
  timeframe: ResearchTimeframe,
  signal: AbortSignal | undefined,
  minimumCandles: number,
) {
  const local = await localSnapshot(root, set, spec, timeframe, minimumCandles);
  const quality = await checkOsDataQuality({ ...spec, timeframe }, local.days, signal);
  return {
    ...local.manifest,
    quality_sha256: createHash("sha256").update(JSON.stringify(quality)).digest("hex"),
    calendar_verified: timeframe === "Day" && quality.calendar.status === "matched",
    quality,
  };
}

/** A pinned run opens only the exact local candle series. The external quality
 * evidence used by the download workflow cannot be reacquired offline. */
export async function readPinnedOsDataSet(
  env: NodeJS.ProcessEnv,
  spec: Request,
  pin: PinnedOsDataDataset,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const timeframe = spec.timeframe ?? "Day";
  assertSetScope(spec, timeframe);
  if (
    env.OSENGINE_TESTER_ISOLATED !== "1" ||
    !env.OSENGINE_LOCAL_DATA_DIR ||
    !isAbsolute(env.OSENGINE_LOCAL_DATA_DIR) ||
    !env.OSENGINE_BINARY_FILE ||
    !isAbsolute(env.OSENGINE_BINARY_FILE) ||
    !pin ||
    typeof pin.path !== "string" ||
    !isAbsolute(pin.path) ||
    !/^sha256:[0-9a-f]{64}$/.test(pin.version)
  )
    throw Error("Pinned OsData requires an exact absolute isolated engine, candle path and SHA-256 version.");
  const root = await realpath(env.OSENGINE_LOCAL_DATA_DIR),
    binary = await realpath(env.OSENGINE_BINARY_FILE);
  if (
    basename(binary).toLowerCase() !== "osengine.dll" ||
    relative(join(dirname(binary), "Data"), root) !== ""
  )
    throw Error("Pinned OsData directory does not belong to this isolated engine.");
  const setName = `Set_${osDataSlug(spec, timeframe)}`;
  const expected = join(root, setName, spec.ticker, timeframe, `${spec.ticker}.txt`);
  // Windows runners may expose the same trusted parent via a DOS short name or
  // junction. Bind the exact requested suffix to that configured path OR its
  // canonical counterpart; localSnapshot below still rejects leaf redirection.
  const configuredExpected = join(
    resolve(env.OSENGINE_LOCAL_DATA_DIR),
    setName,
    spec.ticker,
    timeframe,
    `${spec.ticker}.txt`,
  );
  if (relative(expected, resolve(pin.path)) !== "" && relative(configuredExpected, resolve(pin.path)) !== "")
    throw Error("Pinned OsData path does not match the requested set.");
  if (relative(expected, await realpath(pin.path)) !== "")
    throw Error("Pinned OsData path resolves outside the requested set.");
  const local = await localSnapshot(root, setName, spec, timeframe, 60, true);
  if (`sha256:${local.manifest.sha256}` !== pin.version) throw Error("Pinned OsData candle SHA-256 changed.");
  signal?.throwIfAborted();
  return {
    setName,
    ticker: spec.ticker,
    board: "TQBR" as const,
    timeframe,
    source: CONNECTOR,
    requested_from: spec.from,
    requested_to: spec.to,
    ...local.manifest,
    calendar_verified: false,
    quality: { status: "UNAVAILABLE_OFFLINE", reason: "PINNED_LOCAL_DATASET" },
    pin: { path: expected, version: pin.version },
  };
}

export async function verifyPinnedOsDataBeforeStart(
  env: NodeJS.ProcessEnv,
  spec: Request,
  pin: PinnedOsDataDataset,
  originalSettings: string,
  selected: unknown,
  signal?: AbortSignal,
) {
  const manifest = await readPinnedOsDataSet(env, spec, pin, signal);
  if (
    !isRecord(selected) ||
    selected.source_type !== "Set" ||
    typeof selected.set_name !== "string" ||
    selected.set_name.replace(/^Set_/, "") !== manifest.setName.slice(4) ||
    selected.type_tester_data !== "Candle" ||
    manifest.settings_sha256 !== originalSettings
  )
    throw Error("Pinned OsData selected configuration or settings changed before start.");
}
async function localSnapshot(
  root: string,
  set: string,
  spec: Request,
  timeframe: ResearchTimeframe,
  minimumCandles: number,
  exact = false,
) {
  const settingsPath = await realpath(join(root, set, "Settings.txt"));
  const settingsContained = relative(root, settingsPath);
  if (
    (exact && relative(join(root, set, "Settings.txt"), settingsPath) !== "") ||
    settingsContained.startsWith("..") ||
    isAbsolute(settingsContained) ||
    (await stat(settingsPath)).size > 64 * 1024
  )
    throw Error("OsData settings outside expected location or too large.");
  const settings = await readFile(settingsPath);
  assertMoexSettingsIdentity(settings.toString("utf8"), spec.ticker, set);
  const path = await realpath(join(root, set, spec.ticker, timeframe, `${spec.ticker}.txt`));
  const contained = relative(root, path);
  if (
    (exact && relative(join(root, set, spec.ticker, timeframe, `${spec.ticker}.txt`), path) !== "") ||
    contained.startsWith("..") ||
    isAbsolute(contained) ||
    (await stat(path)).size > 8 * 1024 * 1024
  )
    throw new Error("OsData candle file is outside the expected location or too large.");
  const raw = await readFile(path);
  const days = parseOsDataCandles(raw.toString("utf8"), spec, timeframe);
  const candles = describeCandles(days, minimumCandles);
  const timestamp = ({ date, time }: OsDataDay) =>
    `${date}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4)}`;
  const first = days[0];
  const last = days.at(-1);
  return {
    days,
    manifest: {
      ...candles,
      sha256: createHash("sha256").update(raw).digest("hex"),
      settings_sha256: createHash("sha256").update(settings).digest("hex"),
      corporate_adjustments: "not_applied",
      ...(timeframe !== "Day" && first && last
        ? { first_timestamp: timestamp(first), last_timestamp: timestamp(last) }
        : {}),
    },
  };
}

/** An existing named set may have the same ticker on another mode (e.g. SMAL).
 * Validate the actual stored binding rather than relying on set inventory's name list.
 */
export function assertMoexSettingsIdentity(raw: string, ticker: string, set: string) {
  const rows = raw
    .replace(/^\uFEFF/, "")
    .trim()
    .split(/\r?\n/);
  const header = rows[0]?.split("%");
  const binding = rows[1]?.split("~");
  if (
    rows.length !== 2 ||
    !header?.includes(CONNECTOR) ||
    !binding ||
    binding[0] !== ticker ||
    !binding[1]?.startsWith(`${ticker}#stock#shares#TQBR#`) ||
    !binding[2]?.endsWith("#TQBR") ||
    binding[4] !== "MOEX" ||
    binding[5] !== set
  )
    throw Error("OsData stored listing does not match the requested MOEX TQBR instrument.");
}

export function readOsDataCandles(raw: string, spec: Pick<Request, "from" | "to">, minimumCandles = 60) {
  return describeCandles(parseOsDataCandles(raw, spec), minimumCandles);
}

export function parseOsDataCandles(
  raw: string,
  spec: Pick<Request, "from" | "to">,
  timeframe: ResearchTimeframe = "Day",
) {
  const days: OsDataDay[] = [];
  for (const line of raw.trim().split(/\r?\n/)) {
    const [day, time, o, h, l, c, v, openInterest, ...rest] = line.split(",");
    const date = day?.replace(/^(\d{4})(\d{2})(\d{2})$/, "$1-$2-$3") ?? "";
    const open = Number(o),
      high = Number(h),
      low = Number(l),
      close = Number(c),
      volume = Number(v);
    const previous = days.at(-1);
    if (
      !isoDate(date) ||
      date < spec.from ||
      date > spec.to ||
      (previous &&
        (previous.date > date ||
          (previous.date === date && (timeframe === "Day" || previous.time >= (time ?? ""))))) ||
      !time ||
      !/^([01]\d|2[0-3])[0-5]\d[0-5]\d$/.test(time) ||
      rest.length ||
      (openInterest !== undefined &&
        (!/^\d+(?:\.\d+)?(?:e[+-]?\d+)?$/i.test(openInterest) || !Number.isFinite(Number(openInterest)))) ||
      ![open, high, low, close].every((n) => Number.isFinite(n) && n > 0) ||
      low > Math.min(open, close) ||
      high < Math.max(open, close) ||
      !v?.trim() ||
      !Number.isSafeInteger(volume) ||
      volume < 0
    )
      throw new Error("Invalid, duplicate or out-of-range OsData OHLCV row.");
    days.push({ date, time, prices: [open, high, low, close, volume] });
  }
  return days;
}

function describeCandles(days: readonly OsDataDay[], minimumCandles = 60) {
  const first = days[0]?.date;
  const last = days.at(-1)?.date;
  if (
    !Number.isSafeInteger(minimumCandles) ||
    minimumCandles < 1 ||
    !first ||
    !last ||
    days.length < minimumCandles
  )
    throw new Error("OsData candle file has insufficient coverage.");
  return { candles: days.length, first, last };
}

function row(value: unknown): Row {
  if (!isRecord(value)) throw new Error("OsEngine returned an unreadable OsData result.");
  return value;
}

function isoDate(value: string) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString().slice(0, 10) === value
  );
}
