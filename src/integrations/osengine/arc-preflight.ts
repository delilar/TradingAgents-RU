// SPDX-License-Identifier: Apache-2.0
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { arcConfig, arcFingerprint, checkResearchPlanDuplicate, pinnedDatasetVersion } from "./arc-core.js";
import { verifyArcExecutionIdentity } from "./arc-execution.js";
import { researchLoopInput } from "./arc-loop.js";
import { isFinalArtifactReadable } from "./final-registry.js";
import { parseOsDataCandles } from "./osdata.js";
import { researchPeriodsValid, researchRobot, researchStrategies } from "./research-strategies.js";
import { testerInput } from "./tester.js";

const reads = [
  "terminal_get_status",
  "tester_get_status",
  "bot_get_list",
  "wiki_securities_mapping_info",
  "wiki_robot_info",
] as const;
const readonlyMethods = [
  ...reads,
  "wiki_robots_list",
  "wiki_indicators_list",
  "wiki_indicator_info",
] as const;
export type Read = (typeof readonlyMethods)[number];
export interface PreflightReadSession {
  ping(): Promise<void>;
  call(name: Read, args?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
  availableReads?: readonly Read[];
}
type SessionFactory = (env: NodeJS.ProcessEnv) => Promise<PreflightReadSession>;
export const researchPreflightInput = z.strictObject({
  campaign: arcConfig,
  loop: researchLoopInput,
  campaign_id: z.string().optional(),
});
const record = z.record(z.string(), z.unknown());

export async function openReadOnlyPreflightSession(
  env: NodeJS.ProcessEnv,
  requiredReads: readonly Read[] = reads,
): Promise<PreflightReadSession> {
  const key = env.OSENGINE_MCP_API_KEY?.trim(),
    port = Number(env.OSENGINE_MCP_PORT);
  if (
    env.OSENGINE_TESTER_ISOLATED !== "1" ||
    !key ||
    /[\r\n]/.test(key) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw new Error("Isolated MCP key and explicit local port required");
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/api/v2/mcp`), {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: "error",
        ...(init?.method === "DELETE" ? { signal: AbortSignal.timeout(3000) } : {}),
      }),
  });
  const client = new Client(
    { name: "TradingAgents ARC readonly preflight", version: "1" },
    { capabilities: {} },
  );
  const close = async () => {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  };
  try {
    await client.connect(transport, { timeout: 8000 });
    const tools = new Map<string, Awaited<ReturnType<typeof client.listTools>>["tools"][number]>(),
      cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {}, { timeout: 8000 });
      for (const tool of page.tools) tools.set(tool.name, tool);
      cursor = page.nextCursor;
      if (cursor && (cursors.has(cursor) || cursors.size >= 50))
        throw new Error("Invalid tool inventory pagination");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    for (const name of [...requiredReads, "ping"])
      if (!tools.has(name)) throw new Error(`Required readonly tool is unavailable: ${name}`);
    const availableReads = readonlyMethods.filter((name) => tools.has(name));
    return {
      availableReads,
      ping: async () => {
        const answer = await client.callTool({ name: "ping", arguments: {} }, undefined, { timeout: 8000 });
        if (answer.isError) throw new Error("Readonly ping tool failed");
      },
      close,
      call: async (name, args = {}) => {
        if (!readonlyMethods.includes(name)) throw new Error("Mutation is forbidden in preflight");
        if (
          name === "wiki_robots_list" &&
          (args.location !== "Include" || args.refresh !== false || args.include_engines !== false)
        )
          throw Error("Only bounded bundled-strategy wiki discovery is allowed");
        if (name === "wiki_indicators_list" && (args.location !== "Include" || args.refresh !== false))
          throw Error("Only bundled-indicator wiki discovery is allowed");
        if (name === "wiki_robot_info" || name === "wiki_indicator_info") {
          if (args.is_script === true) throw Error("Custom script metadata execution is forbidden");
          args = { ...args, is_script: false };
        }
        const schema = tools.get(name)?.inputSchema;
        if (
          !schema ||
          schema.required?.some((k) => !Object.hasOwn(args, k)) ||
          Object.keys(args).some((k) => !Object.hasOwn(schema.properties ?? {}, k))
        )
          throw new Error(`Unexpected readonly tool schema: ${name}`);
        // The native bundled catalog may construct descriptions on its first read.
        const answer = await client.callTool({ name, arguments: args }, undefined, {
          timeout: name === "wiki_robots_list" || name === "wiki_indicators_list" ? 60000 : 15000,
        });
        if (answer.isError) throw new Error(`Readonly tool failed: ${name}`);
        const blocks = Array.isArray(answer.content) ? answer.content : [];
        const block = blocks.find(
          (x: unknown) => record.safeParse(x).success && (x as Record<string, unknown>).type === "text",
        ) as Record<string, unknown> | undefined;
        return answer.structuredContent ?? JSON.parse(typeof block?.text === "string" ? block.text : "");
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

/** No campaign/ledger writes and no market fetch, retry, terminal switch or tester start. */
export async function preflightResearchLoop(
  env: NodeJS.ProcessEnv,
  root: string,
  input: unknown,
  factory: SessionFactory = openReadOnlyPreflightSession,
) {
  const parsed = researchPreflightInput.parse(input),
    { campaign: c, loop } = parsed;
  if (
    loop.proposals.length >
    Math.min(
      c.budget.maxHypotheses,
      c.budget.maxExperimentRuns,
      c.budget.maxBacktestPasses,
      c.budget.maxIterations,
    )
  )
    throw new Error("Reviewed pool exceeds frozen campaign budget");
  const db = new DatabaseSync(join(dirname(root), "experiments.sqlite"), { readOnly: true });
  const verified = [],
    seen = new Set<string>();
  try {
    if (parsed.campaign_id) {
      const own = db.prepare("SELECT config FROM arc_campaign WHERE id=?").get(parsed.campaign_id);
      if (!own || arcFingerprint(arcConfig.parse(JSON.parse(String(own.config)))) !== arcFingerprint(c))
        throw new Error("Preflight campaign reference does not match frozen configuration");
    }
    const exposure = !!db.prepare("SELECT name FROM sqlite_master WHERE name='arc_data_exposure'").get();
    for (const proposal of loop.proposals) {
      const p = proposal.plan,
        strategy = z.enum(researchStrategies).parse(p.strategy),
        payload = testerInput.parse(p.payload);
      const fingerprint = arcFingerprint(p);
      if (seen.has(fingerprint)) throw new Error("Duplicate proposal in reviewed pool");
      seen.add(fingerprint);
      if (proposal.mechanism.trim().length < 20 || proposal.falsification.trim().length < 10)
        throw new Error("Research mechanism or falsification criterion is missing");
      if (p.kind !== "screening" || payload.generated_id || p.estimatedPasses !== 1)
        throw new Error("Preflight permits reviewed existing-robot single-pass screening only");
      if (!researchPeriodsValid(strategy, payload.fast, payload.fast, payload.slow, payload.slow))
        throw new Error("Unsupported native robot parameter bounds");
      if (arcFingerprint({ fast: payload.fast, slow: payload.slow }) !== arcFingerprint(p.parameters))
        throw new Error("Pinned screening parameters differ from payload");
      if (
        payload.ticker !== p.ticker ||
        payload.from !== p.from ||
        payload.to !== p.to ||
        (payload.strategy ?? "IntersectionOfTwoEma") !== strategy ||
        (payload.timeframe ?? "Day") !== p.timeframe ||
        payload.commission_percent !== p.commissionPercent ||
        payload.slippage_steps !== p.slippageSteps ||
        payload.capital !== p.execution.capital ||
        payload.source !== "osdata"
      )
        throw new Error("Screening execution payload differs from preregistered plan");
      if (
        !c.instruments.includes(p.ticker) ||
        !c.timeframes.includes(p.timeframe) ||
        p.from < c.protocol.discovery.from ||
        p.to > c.protocol.discovery.to ||
        p.from >= p.to ||
        p.datasetVersion !== pinnedDatasetVersion(c, p) ||
        p.engineVersion !== c.protocol.engine_version ||
        p.commissionPercent !== c.protocol.commission_percent ||
        p.slippageSteps !== c.protocol.slippage_steps
      )
        throw new Error("Plan violates frozen campaign universe, partitions or execution protocol");
      if (
        exposure &&
        db
          .prepare(
            "SELECT 1 FROM arc_data_exposure WHERE purpose='SEALED_FINAL' AND (instrument=? OR instrument='*') AND from_date<=? AND to_date>=? LIMIT 1",
          )
          .get(p.ticker, p.to, p.from)
      )
        throw new Error("Development plan intersects sealed data");
      let observed = false;
      for (const evidenceId of proposal.evidenceIds) {
        if (
          !isFinalArtifactReadable(db, evidenceId) ||
          ["arc_final_evidence", "arc_final_candidate"].some(
            (table) =>
              db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) &&
              db.prepare(`SELECT 1 FROM ${table} WHERE experiment_id=?`).get(evidenceId),
          )
        )
          throw Error("Evidence comes from protected final data");
        const evidence = db
          .prepare(
            "SELECT strategy_id,parameters_json,instrument,from_date,to_date FROM experiment WHERE id=?",
          )
          .get(evidenceId);
        if (!evidence) throw new Error("Unknown archive evidence reference");
        if (typeof evidence.to_date !== "string" || evidence.to_date >= c.protocol.discovery.from)
          throw new Error("Screening evidence must precede the discovery interval");
        if (
          exposure &&
          db
            .prepare(
              "SELECT 1 FROM arc_data_exposure WHERE purpose='SEALED_FINAL' AND (instrument=? OR instrument='*') AND from_date<=? AND to_date>=? LIMIT 1",
            )
            .get(String(evidence.instrument), String(evidence.to_date), String(evidence.from_date))
        )
          throw new Error("Evidence comes from sealed data");
        const params =
          evidence.parameters_json === null ? {} : record.parse(JSON.parse(String(evidence.parameters_json)));
        if (evidence.strategy_id === strategy && params.fast === payload.fast && params.slow === payload.slow)
          observed = true;
      }
      if (!observed) throw new Error("Scalar parameters need same-robot archive evidence");
      const identity = await verifyArcExecutionIdentity(env, root, {
        id: "preflight",
        campaignId: "not-created",
        plan: { ...p, hypothesisId: "not-created" },
      });
      const retry = checkResearchPlanDuplicate(db, { ...p, hypothesisId: "not-created" }, parsed.campaign_id);
      const candles = parseOsDataCandles(
        await readFile(identity.datasetPath, "utf8"),
        { from: p.from, to: p.to },
        p.timeframe,
      );
      if (candles.length < researchRobot(strategy, payload.fast, payload.slow).warmup + 20)
        throw new Error("Insufficient native candles after indicator warmup");
      verified.push({
        ticker: p.ticker,
        strategy,
        timeframe: p.timeframe,
        from: p.from,
        to: p.to,
        strategyVersion: p.strategyVersion,
        datasetVersion: p.datasetVersion,
        engineVersion: p.engineVersion,
        candles: candles.length,
        retry,
      });
    }
  } finally {
    db.close();
  }
  const session = await factory(env);
  try {
    await session.ping();
    const terminal = record.parse(await session.call("terminal_get_status"));
    if (terminal.mode !== "IsTester") throw new Error("Preflight requires historical tester mode");
    if (verified.some((p) => p.engineVersion.split("+sha256:")[0] !== terminal.version))
      throw new Error("Live engine version differs from frozen binary identity");
    const bots = await session.call("bot_get_list");
    if (
      !(Array.isArray(bots) && bots.length === 0) &&
      !(
        record.safeParse(bots).success &&
        Array.isArray((bots as Record<string, unknown>).bots) &&
        ((bots as Record<string, unknown>).bots as unknown[]).length === 0
      )
    )
      throw new Error("Historical tester contains pre-existing robots");
    const status = record.parse(await session.call("tester_get_status"));
    if (
      status.regime !== "NotActive" &&
      !(status.regime === "Pause" && status.progress_percent === 100 && status.is_already_started === false)
    )
      throw new Error("Historical tester is already active");
    const mappings = [];
    for (const ticker of new Set(verified.map((p) => p.ticker))) {
      const map = record.parse(
        await session.call("wiki_securities_mapping_info", {
          query: ticker,
          connector: "MoexDataServer",
          exact: true,
          limit: 10,
        }),
      );
      const matches = Array.isArray(map.results)
        ? map.results.filter((row) => {
            const r = record.safeParse(row);
            if (!r.success) return false;
            const security = record.safeParse(r.data.security);
            return (
              r.data.is_data_feed_supported === true &&
              security.success &&
              security.data.name === ticker &&
              String(security.data.nameClass).endsWith("#TQBR")
            );
          })
        : [];
      if (matches.length !== 1)
        throw new Error(`No unique supported TQBR share in native public dictionary: ${ticker}`);
      mappings.push({ ticker, fingerprint: arcFingerprint(matches[0]) });
    }
    const robots = [];
    for (const strategy of new Set(verified.map((p) => p.strategy))) {
      const info = record.parse(await session.call("wiki_robot_info", { class_name: strategy }));
      if (info.class_name !== strategy) throw new Error(`Native robot is unavailable: ${strategy}`);
      robots.push({ strategy, fingerprint: arcFingerprint(info) });
    }
    const report = {
      status: "READY" as const,
      checkedAt: new Date().toISOString(),
      inputHash: arcFingerprint(parsed),
      terminal: { mode: "IsTester", version: String(terminal.version) },
      readMethods: [...reads],
      proposals: verified,
      mappings,
      robots,
      limitations: [
        "Readiness snapshot does not reserve the engine; dispatcher must recheck identities and acquire its lock.",
        "No calendar/corporate-action completeness or ACCEPT is implied by preflight.",
      ],
    };
    return { ...report, reportHash: arcFingerprint(report) };
  } catch (error) {
    throw new Error(
      (error instanceof Error ? error.message : String(error)).replaceAll(
        env.OSENGINE_MCP_API_KEY ?? "\u0000",
        "***",
      ),
    );
  } finally {
    await session.close();
  }
}
