import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { assertFinalDataAccess } from "../dist/integrations/osengine/final-registry.js";
import { runTesterExperiment, testerInput } from "../dist/integrations/osengine/tester.js";

const workspace = resolve(import.meta.dirname, "../../..");
const dev = resolve(workspace, "work/arc/conditional-v21-runs");
const repo = resolve(import.meta.dirname, "..");
const bin = join(dev, "bin"),
  root = join(dev, "runs");
const read = async (p) => JSON.parse(await readFile(p, "utf8"));
const sha = async (p) =>
  createHash("sha256")
    .update(await readFile(p))
    .digest("hex");
const save = (p, v) => writeFile(p, `${JSON.stringify(v, null, 2)}\n`, { flag: "wx" });
const protocol = await read(join(dev, "protocol.json")),
  annex = await read(join(dev, "build-annex.json"));
assert.equal(await sha(join(dev, "protocol.json")), annex.protocol_sha256);
for (const [rel, hash] of Object.entries(protocol.source_pin))
  assert.equal(await sha(join(bin, rel)), hash.toLowerCase(), rel);
for (const [rel, hash] of Object.entries(annex.repo_pins))
  assert.equal(await sha(join(repo, rel)), hash, rel);
assert.equal(await sha(join(bin, "OsEngine.dll")), annex.native_sha256);
assert.equal(await sha(join(bin, "OsEngine.exe")), annex.native_exe_sha256);
for (const role of ["baseline", "stress"]) {
  const spec = testerInput.parse(protocol[role]);
  await assertFinalDataAccess(
    join(workspace, "work/osoptimizer/osengine-runs"),
    spec.ticker,
    spec.from,
    spec.to,
  );
}
const settings = (await readFile(join(bin, "Engine/McpSettings.txt"), "utf8")).split(/\r?\n/);
assert.equal(Number(settings[0]), protocol.ports.dedicated);
assert.ok(settings[1] && settings[4] === "127.0.0.1|any;::1|any");
const env = {
  OSENGINE_MCP_PORT: settings[0],
  OSENGINE_MCP_API_KEY: settings[1],
  OSENGINE_TESTER_ISOLATED: "1",
  OSENGINE_LOCAL_DATA_DIR: join(bin, "Data"),
  OSENGINE_BINARY_FILE: join(bin, "OsEngine.dll"),
  OSENGINE_STRATEGY_DIR: join(bin, "Custom", "Robots"),
};
const available = async (p) =>
  access(p).then(
    () => true,
    () => false,
  );
const delay = (ms) => new Promise((done) => setTimeout(done, ms));
const scrub = (e) => String(e?.message ?? e).replaceAll(settings[1], "***");
const safeCall = async (c, name, args = {}) => {
  assert.ok(
    [
      "terminal_get_status",
      "tester_get_status",
      "bot_get_list",
      "terminal_launch",
      "data_get_sets",
      "data_set_securities_get",
      "wiki_securities_mapping_info",
    ].includes(name),
  );
  const result = await c.callTool({ name, arguments: args }, undefined, { timeout: 25000 });
  if (result.isError) throw Error(`Development preflight failed: ${name}`);
  return result.structuredContent ?? JSON.parse(result.content.find((x) => x.type === "text").text);
};
async function connect() {
  for (let i = 0; i < 40; i++) {
    const c = new Client({ name: "ARC conditional-v2.1 pinned history", version: "1" });
    const t = new StreamableHTTPClientTransport(new URL(`http://localhost:${settings[0]}/api/v2/mcp`), {
      requestInit: { headers: { "X-Api-Key": settings[1] } },
    });
    try {
      await c.connect(t, { timeout: 4000 });
      return {
        c,
        close: async () => {
          await t.terminateSession().catch(() => {});
          await c.close().catch(() => {});
        },
      };
    } catch {
      await c.close().catch(() => {});
      await delay(1000);
    }
  }
  throw Error("Dedicated development endpoint unavailable");
}
async function preflight(role) {
  let conn = await connect();
  try {
    let mode = (await safeCall(conn.c, "terminal_get_status")).mode;
    if (mode === "IsTester") {
      const state = await safeCall(conn.c, "tester_get_status"),
        b = await safeCall(conn.c, "bot_get_list");
      assert.ok(
        !state.is_already_started &&
          (["NotActive"].includes(state.regime) ||
            (state.regime === "Pause" && state.progress_percent === 100)) &&
          (Array.isArray(b) ? b : b.bots).length === 0,
        "Active tester",
      );
    }
    assert.ok(["IsMainWindow", "IsTester", "IsOsData"].includes(mode), "Refusing non-historical mode");
    if (mode !== "IsOsData") {
      try {
        await safeCall(conn.c, "terminal_launch", { mode: "data" });
      } catch {}
      await conn.close();
      for (let i = 0; i < 30; i++) {
        conn = await connect();
        mode = (await safeCall(conn.c, "terminal_get_status")).mode;
        if (mode === "IsOsData") break;
        await conn.close();
        await delay(1000);
      }
    }
    assert.equal(mode, "IsOsData");
    const map = await safeCall(conn.c, "wiki_securities_mapping_info", {
      query: "SBER",
      connector: "MoexDataServer",
      exact: true,
      limit: 10,
    });
    const matches = map.results.filter(
      (x) =>
        x?.is_data_feed_supported === true &&
        x.security?.name === "SBER" &&
        String(x.security.nameClass).endsWith("#TQBR"),
    );
    assert.equal(matches.length, 1);
    const sets = await safeCall(conn.c, "data_get_sets");
    const known = sets.find((x) => x.name === "Set_TA_SBER_20230109_20231229");
    assert.ok(
      known?.regime === "Off" &&
        known.source === "MoexDataServer" &&
        known.securities.length === 1 &&
        known.securities[0] === "SBER",
      "Pinned offline set absent",
    );
    const security = await safeCall(conn.c, "data_set_securities_get", { name: known.name });
    assert.ok(
      security.length === 1 &&
        security[0].name === "SBER" &&
        security[0].price_step === 0.01 &&
        security[0].volume_step > 0,
      "Native security metadata differs",
    );
    await save(join(dev, `${role}-preflight.json`), {
      classification: protocol.classification,
      matches,
      known,
      security,
    });
  } finally {
    await conn.close();
  }
}
if (await available(root)) {
  assert.equal((await readdir(root)).length, 0, "No resubmission allowed");
} else await mkdir(root);
const results = [];
const tracePath = join(dev, "native-conditional-trace.jsonl");
assert.ok(!(await available(tracePath)), "Trace path must be empty at dispatch");
let priorTrace = Buffer.alloc(0);
async function attachTrace(result) {
  const bytes = (await available(tracePath)) ? await readFile(tracePath) : Buffer.alloc(0);
  assert.ok(bytes.subarray(0, priorTrace.length).equals(priorTrace), "Native trace must be append only");
  const added = bytes.subarray(priorTrace.length);
  const report = await read(join(root, result.run, "ostester-report.json"));
  const executed = (report.execution_export?.rows ?? []).filter((x) =>
    report.execution_export.orders.some((o) => o.order_ref === x.order_ref && o.is_stop_or_profit),
  );
  const records = added
    .toString("utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  assert.equal(report.execution_export.complete, true, "Native execution export required");
  assert.ok(records.every((r) => typeof r.event_type === "string"));
  if (executed.length > 0) {
    assert.ok(
      records.some((r) => r.event_type === "CONDITIONAL_ARM_V2") &&
        records.some((r) => r.event_type === "CONDITIONAL_TRIGGER_V2"),
      "Missing v2 arm/trigger evidence",
    );
    const matched = records.filter((r) => r.event_type === "CONDITIONAL_CANDLE_MATCH");
    assert.ok(
      matched.length && records.some((r) => r.event_type === "CONDITIONAL_SUBMIT"),
      "Missing submissions/matches",
    );
    assert.ok(
      records.filter((r) => r.tab).every((r) => String(r.tab).startsWith(result.run)),
      "Unexpected run tab in trace segment",
    );
  } else {
    assert.equal(
      records.filter((r) => r.event_type === "CONDITIONAL_CANDLE_MATCH").length,
      0,
      "Trace claims execution without native fills",
    );
  }
  const digest = (b) => createHash("sha256").update(b).digest("hex");
  await save(join(root, result.run, "conditional-execution-evidence.json"), {
    schema_version: 2,
    conditional_execution_model: protocol.version,
    engine_sha256: annex.native_sha256,
    run: result.run,
    raw_segment_sha256: digest(added),
    raw_prefix_sha256: digest(bytes),
    start_offset: priorTrace.length,
    end_offset: bytes.length,
    native_executed_conditional_rows: executed.length,
    native_execution_export_complete: true,
    trace_presence: added.length ? "RECORDED" : "EMPTY_WITH_ZERO_NATIVE_CONDITIONAL_FILLS",
    records,
  });
  priorTrace = bytes;
}
for (const role of ["baseline", "stress"]) {
  const marker = join(dev, `${role}-attempt-start.json`);
  assert.ok(!(await available(marker)), "Budget already consumed for role");
  // A failed request is retained; preflight failure aborts rather than consuming next role.
  try {
    await preflight(role);
    await save(marker, { role, created_utc: new Date().toISOString(), spec: protocol[role] });
    const result = await runTesterExperiment(env, protocol[role], root);
    try {
      await attachTrace(result);
    } catch (e) {
      results.push({
        role,
        status: "completed_trace_unverified",
        run: result.run,
        folder: result.folder,
        reason: scrub(e),
      });
      console.error(role, scrub(e));
      break;
    }
    results.push({ role, status: "completed", run: result.run, folder: result.folder });
  } catch (e) {
    results.push({ role, status: "failed", reason: scrub(e) });
    console.error(role, scrub(e));
    break;
  } finally {
    await save(join(dev, `${role}-result.json`), results.at(-1));
  }
  console.log(JSON.stringify(results.at(-1)));
}
await save(join(dev, "development-results.json"), { classification: protocol.classification, out: results });
if (results.length !== 2 || results.some((x) => x.status !== "completed")) process.exitCode = 1;
