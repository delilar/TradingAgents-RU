// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { openReadOnlyPreflightSession, type PreflightReadSession, type Read } from "./arc-preflight.js";
import {
  type ResearchStrategy,
  researchAxes,
  researchRobot,
  researchStrategies,
} from "./research-strategies.js";

const className = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/);
const query = z.string().trim().min(1).max(100);
const groups = [
  "Trend Following",
  "Mean Reversion",
  "Momentum",
  "Breakout",
  "Arbitrage",
  "Market Making",
  "Grid Trading",
  "Screening",
  "Portfolio Rebalancing",
] as const;
type Group = (typeof groups)[number];
export const registryStatusInput = z.strictObject({});
export const registryIndicatorListInput = z.strictObject({
  query: query.optional(),
  offset: z.number().int().min(0).max(10000).default(0),
  limit: z.number().int().min(1).max(100).default(30),
});
export const registryListInput = registryIndicatorListInput.extend({ group: z.enum(groups).optional() });
export const registryInfoInput = z.strictObject({ class_name: className });
export const registryInstrumentInput = z.strictObject({
  query: z
    .string()
    .trim()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,39}$/),
  connector: z.enum(["MoexDataServer", "TInvest", "Alor", "QscalpMarketDepth"]).default("MoexDataServer"),
  limit: z.number().int().min(1).max(50).default(10),
});
export const registryCommandInput = z.discriminatedUnion("operation", [
  registryStatusInput.extend({ operation: z.literal("status") }),
  registryStatusInput.extend({ operation: z.literal("capabilities") }),
  registryListInput.extend({ operation: z.literal("list") }),
  registryInfoInput.extend({ operation: z.literal("info") }),
  registryIndicatorListInput.extend({ operation: z.literal("indicators") }),
  registryInfoInput.extend({ operation: z.literal("indicator-info") }),
  registryInstrumentInput.extend({ operation: z.literal("instrument") }),
]);
type Factory = (env: NodeJS.ProcessEnv, required: readonly Read[]) => Promise<PreflightReadSession>;
const terminalSchema = z.object({
  mode: z.string().regex(/^(?:Is[A-Za-z]{1,36}|unknown)$/),
  version: z
    .string()
    .regex(/^[0-9]+(?:[.][0-9]+){1,4}$/)
    .optional(),
});
const sourceSchema = z.object({ type: z.string().max(40), count: z.number().int().min(0).max(10000) });
const nativeRobot = z.object({
  class_name: className,
  location: z.literal("Include"),
  description: z.string().nullable().optional(),
  sources: z.array(sourceSchema).max(100),
  indicators: z.array(z.string()).max(200),
  error: z.string().nullable().optional(),
});
const parameterSchema = z.object({
  name: z.string(),
  type: z.string(),
  tab_name: z.string().nullable().optional(),
  value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  default_value: z.union([z.string(), z.number(), z.boolean(), z.null()]).optional(),
  start: z.number().optional(),
  stop: z.number().optional(),
  step: z.number().optional(),
  step_type: z.string().optional(),
  values: z.array(z.string()).max(100).optional(),
  hour: z.number().int().optional(),
  minute: z.number().int().optional(),
  second: z.number().int().optional(),
  millisecond: z.number().int().optional(),
  is_checked: z.boolean().optional(),
});
const nativeIndicator = z.object({
  class_name: className,
  display_name: z.string(),
  location: z.literal("Include"),
  description: z.string().nullable().optional(),
  error: z.string().nullable().optional(),
});
const indicatorListRow = nativeIndicator.extend({
  parameters_count: z.number().int().nonnegative(),
  series_count: z.number().int().nonnegative(),
});
const seriesSchema = z.object({
  name: z.string(),
  type: z.string(),
  color: z.string(),
  is_paint: z.boolean(),
});
const nativeSecurity = z.object({
  connector: z.string(),
  connector_short: z.string().optional(),
  is_trading_supported: z.boolean(),
  is_data_feed_supported: z.boolean(),
  security: z.object({
    schema: z.string().optional(),
    name: z.string(),
    nameClass: z.string().optional(),
    nameFull: z.string().optional(),
    nameId: z.string().optional(),
    exchange: z.string().optional(),
    securityType: z.string().optional(),
    isin: z.string().optional(),
    lot: z.number().optional(),
    priceStep: z.number().optional(),
  }),
});
const historicalModes = new Set(["IsTester", "IsOsOptimizer", "IsOsData"]);
const safeMethods = new Set<Read>([
  "terminal_get_status",
  "wiki_robots_list",
  "wiki_robot_info",
  "wiki_securities_mapping_info",
  "wiki_indicators_list",
  "wiki_indicator_info",
]);
const operationMethod = {
  list: "wiki_robots_list",
  info: "wiki_robot_info",
  instrument: "wiki_securities_mapping_info",
  indicators: "wiki_indicators_list",
  "indicator-info": "wiki_indicator_info",
} as const;

const reviewedGroups: Record<string, Group> = {
  IntersectionOfTwoEma: "Trend Following",
  CountertrendBollinger: "Mean Reversion",
  BreakMomentum: "Momentum",
  BreakPriceChannel: "Breakout",
};
const phrases: Record<Group, RegExp> = {
  "Trend Following": /trend.following|trend strategy|трендов[а-яё]+ стратег/iu,
  "Mean Reversion": /mean.reversion|counter.trend|контртренд|возврат[а-яё ]+к средн/iu,
  Momentum: /momentum.strategy|momentum trading|стратегия[а-яё ]+моментум/iu,
  Breakout: /breakout strategy|breakout trading|пробойн[а-яё]+ стратег|пробой[а-яё ]+канал/iu,
  Arbitrage: /arbitrage|арбитраж/iu,
  "Market Making": /market.making|market.maker|маркет.мейк/iu,
  "Grid Trading": /grid.trading|grid strategy|сеточн[а-яё]+ стратег/iu,
  Screening: /screening strategy|screener|скринер/iu,
  "Portfolio Rebalancing": /portfolio rebalanc|ребаланс[а-яё ]+портфел/iu,
};
function classify(
  name: string,
  description: string | null | undefined,
  sources: readonly { type: string }[],
) {
  if (Object.hasOwn(reviewedGroups, name))
    return { groups: [reviewedGroups[name]!], basis: "reviewed adapter rules" };
  const found = groups.filter((g) => phrases[g].test(description ?? ""));
  if (sources.some((s) => s.type === "Screener") && !found.includes("Screening")) found.push("Screening");
  return {
    groups: found,
    basis: found.length ? "description or native source type; inferred category" : "unclassified",
  };
}

/** Public metadata of bundled historical robots only. Wiki constructors run in IsTester;
 * native caches may be populated but no terminal control, custom script inspection or order is allowed. */
export async function runRegistryCommand(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  signal?: AbortSignal,
  factory: Factory = openReadOnlyPreflightSession,
) {
  const input = registryCommandInput.parse(raw);
  signal?.throwIfAborted();
  const method =
    input.operation === "status" || input.operation === "capabilities"
      ? undefined
      : operationMethod[input.operation];
  let session: PreflightReadSession | undefined;
  const secret = env.OSENGINE_MCP_API_KEY?.trim();
  const text = (s: string, max = 2400) => (secret ? s.replaceAll(secret, "***") : s).slice(0, max);
  const robot = (r: z.output<typeof nativeRobot>) => ({
    class_name: text(r.class_name, 100),
    location: r.location,
    description: r.description == null ? null : text(r.description),
    sources: r.sources.map((s) => ({ type: text(s.type, 40), count: s.count })),
    indicators: r.indicators.map((i) => text(i, 100)),
    adapter_reviewed: researchStrategies.some((name) => name === r.class_name),
    metadata_available: r.error == null,
    classification: classify(r.class_name, r.description, r.sources),
  });
  const parameter = (p: z.output<typeof parameterSchema>) => {
    const { name, type, tab_name, ...values } = p;
    const safeName = text(name, 150);
    if (/token|secret|password|api[_ -]?key|credential|login/i.test(name))
      return { name: safeName, type: text(type, 40), redacted: true };
    return {
      name: safeName,
      type: text(type, 40),
      tab_name: tab_name == null ? null : text(tab_name, 150),
      ...Object.fromEntries(
        Object.entries(values).map(([k, v]) => [
          k,
          typeof v === "string" ? text(v, 150) : Array.isArray(v) ? v.map((s) => text(s, 150)) : v,
        ]),
      ),
    };
  };
  const indicator = (r: z.output<typeof nativeIndicator>) => ({
    class_name: text(r.class_name, 100),
    display_name: text(r.display_name, 150),
    location: r.location,
    description: r.description == null ? null : text(r.description),
    metadata_available: r.error == null,
  });
  try {
    session = await factory(env, method ? ["terminal_get_status", method] : ["terminal_get_status"]);
    await session.ping();
    signal?.throwIfAborted();
    const terminal = terminalSchema.parse(await session.call("terminal_get_status"));
    const historical = historicalModes.has(terminal.mode);
    const status = {
      terminal: {
        mode: text(terminal.mode, 40),
        version: terminal.version === undefined ? null : text(terminal.version, 40),
      },
      isolated_configuration: true,
      historical_mode: historical,
      trade_operations_allowed: false,
    };
    if (input.operation === "status") return status;
    if (input.operation === "capabilities") {
      return {
        ...status,
        available_metadata_methods: (session.availableReads ?? []).filter((m) => safeMethods.has(m)),
        adapter_reviewed_strategies: [...researchStrategies],
        notes: ["Inventory availability is not permission to mutate or a successful historical test."],
      };
    }
    if (!historical) throw Error("Catalog calls require an isolated historical mode");
    if (input.operation === "list") {
      const response = z.object({ robots: z.array(nativeRobot).max(10000) }).parse(
        await session.call("wiki_robots_list", {
          location: "Include",
          include_engines: false,
          refresh: false,
        }),
      );
      signal?.throwIfAborted();
      const needle = input.query?.toLocaleLowerCase();
      const rows = response.robots
        .filter(
          (r) =>
            (!needle ||
              [r.class_name, r.description ?? "", ...r.indicators].some((s) =>
                s.toLocaleLowerCase().includes(needle),
              )) &&
            (!input.group || classify(r.class_name, r.description, r.sources).groups.includes(input.group)),
        )
        .sort((a, b) => a.class_name.localeCompare(b.class_name, "en"));
      if (new Set(rows.map((r) => r.class_name)).size !== rows.length)
        throw Error("Duplicate catalog robot names");
      return {
        ...status,
        total: rows.length,
        offset: input.offset,
        limit: input.limit,
        next_offset: input.offset + input.limit < rows.length ? input.offset + input.limit : null,
        data: rows.slice(input.offset, input.offset + input.limit).map(robot),
        reviewed_adapter_names_not_in_bundled_catalog: researchStrategies.filter(
          (name) => !response.robots.some((r) => r.class_name === name),
        ),
        scope: "bundled native catalog; adapter_reviewed is the supported historical adapter subset",
      };
    }
    if (input.operation === "info") {
      try {
        const r = nativeRobot.extend({ parameters: z.array(parameterSchema).max(500) }).parse(
          await session.call("wiki_robot_info", {
            class_name: input.class_name,
            is_script: false,
          }),
        );
        signal?.throwIfAborted();
        if (r.class_name !== input.class_name) throw Error("Different robot returned by native dictionary");
        return {
          ...status,
          ...robot(r),
          parameters: r.parameters.map(parameter),
          native_metadata_available: true,
        };
      } catch (error) {
        signal?.throwIfAborted();
        if (!researchStrategies.some((x) => x === input.class_name)) throw error;
        const strategy = input.class_name as ResearchStrategy;
        const axes = researchAxes[strategy];
        const fixed = researchRobot(strategy, 10, 15).parameters;
        const fixedParameters = Object.fromEntries(
          Object.entries(fixed).filter(([name]) => !(axes as readonly string[]).includes(name)),
        );
        return {
          ...status,
          class_name: strategy,
          adapter_reviewed: true,
          native_metadata_available: false,
          classification: { groups: [reviewedGroups[strategy]!], basis: "reviewed adapter rules" },
          adapter_profile: { axes, fixed_parameters: fixedParameters },
          scope:
            "local reviewed adapter configuration only; bundled wiki metadata unavailable; installation, native indicator details and readiness unverified",
        };
      }
    }
    if (input.operation === "indicators") {
      const r = z.object({ indicators: z.array(indicatorListRow).max(10000) }).parse(
        await session.call("wiki_indicators_list", {
          location: "Include",
          refresh: false,
        }),
      );
      signal?.throwIfAborted();
      const needle = input.query?.toLocaleLowerCase();
      const rows = r.indicators
        .filter(
          (i) =>
            !needle ||
            [i.class_name, i.display_name, i.description ?? ""].some((s) =>
              s.toLocaleLowerCase().includes(needle),
            ),
        )
        .sort((a, b) => a.class_name.localeCompare(b.class_name, "en"));
      return {
        ...status,
        total: rows.length,
        offset: input.offset,
        limit: input.limit,
        next_offset: input.offset + input.limit < rows.length ? input.offset + input.limit : null,
        data: rows.slice(input.offset, input.offset + input.limit).map((i) => ({
          ...indicator(i),
          parameters_count: i.parameters_count,
          series_count: i.series_count,
        })),
      };
    }
    if (input.operation === "indicator-info") {
      const r = nativeIndicator
        .extend({ parameters: z.array(parameterSchema).max(500), series: z.array(seriesSchema).max(200) })
        .parse(await session.call("wiki_indicator_info", { class_name: input.class_name, is_script: false }));
      signal?.throwIfAborted();
      if (r.class_name !== input.class_name) throw Error("Different indicator returned by native dictionary");
      return {
        ...status,
        ...indicator(r),
        parameters: r.parameters.map(parameter),
        series: r.series.map((s) => ({
          name: text(s.name, 150),
          type: text(s.type, 40),
          color: text(s.color, 30),
          is_paint: s.is_paint,
        })),
      };
    }
    const response = z
      .object({ total: z.number().int().nonnegative(), results: z.array(nativeSecurity).max(50) })
      .parse(
        await session.call("wiki_securities_mapping_info", {
          query: input.query,
          connector: input.connector,
          limit: input.limit,
          exact: true,
        }),
      );
    signal?.throwIfAborted();
    if (response.results.length > Math.min(input.limit, response.total))
      throw Error("Native mapping exceeds requested bound");
    if (
      response.results.some(
        (r) => r.connector !== input.connector || r.security.name.toUpperCase() !== input.query.toUpperCase(),
      )
    )
      throw Error("Native mapping did not respect exact connector/name query");
    return {
      ...status,
      query: text(input.query, 40),
      connector: input.connector,
      total: response.total,
      truncated: response.results.length < response.total,
      unique_exact_name: response.total === 1 && response.results.length === 1,
      data: response.results.map((r) => ({
        connector: r.connector,
        connector_short: r.connector_short == null ? null : text(r.connector_short, 40),
        is_data_feed_supported: r.is_data_feed_supported,
        native_trading_supported_metadata: r.is_trading_supported,
        security: Object.fromEntries(
          Object.entries(r.security).map(([k, v]) => [k, typeof v === "string" ? text(v, 200) : v]),
        ),
      })),
      scope:
        "native wiki exact-name mapping; historical lot/ISIN/board coverage requires dated market evidence",
    };
  } catch {
    signal?.throwIfAborted();
    // Native/server errors may contain local paths or credentials. Return a stable
    // failure boundary without echoing arbitrary server error messages.
    throw Error("OsEngine historical registry unavailable or invalid response for " + input.operation);
  } finally {
    await session?.close().catch(() => {});
  }
}
