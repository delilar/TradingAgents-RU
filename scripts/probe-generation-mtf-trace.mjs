// SPDX-License-Identifier: Apache-2.0
// Observe two bounded TEST_ONLY runs in the purpose-built ADR-0014 clone.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { verifyNativeFixtureDataset } from "./generation-native-fixture-data.mjs";

const dir = await realpath(
  resolve(import.meta.dirname, "../../../work/arc/arc-autonomous-adr0014/topology-mtf"),
);
const bin = join(dir, "bin");
const sha = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
assert.equal(
  await sha(join(bin, "OsEngine.dll")),
  "a40488f28e9fe5fa25323e962a23cd0ed69e7c23a49a487ef2cfde4bd96f0145",
);
assert.equal(
  await sha(join(bin, "Custom/Robots/TA_TestOnlyMtfTrace.cs")),
  await sha(resolve(import.meta.dirname, "../native/osengine/tests/TA_TestOnlyMtfTrace.cs")),
);
const owned = JSON.parse(await readFile(join(dir, "process.json"), "utf8"));
assert.equal(owned.Path, join(bin, "OsEngine.exe"));
const [port, key, enabled, , allowed] = (await readFile(join(bin, "Engine/McpSettings.txt"), "utf8")).split(
  /\r?\n/,
);
assert.equal(port, "16749");
assert.match(key, /^[a-f0-9]{64}$/);
assert.equal(enabled, "True");
assert.equal(allowed, "127.0.0.1|any;::1|any");
function verifyProcess() {
  const processInfo = JSON.parse(
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-Command",
        "$p=Get-Process -Id ([int]$env:TA_TRACE_PID) -ErrorAction Stop; $p | Select-Object Path,@{n='Started';e={$_.StartTime.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress",
      ],
      { env: { ...process.env, TA_TRACE_PID: String(owned.Id) }, encoding: "utf8", windowsHide: true },
    ),
  );
  assert.equal(processInfo.Path, owned.Path);
  assert.equal(processInfo.Started, owned.Started);
}
verifyProcess();
const log = join(dir, "native-calls.jsonl");
await writeFile(log, "", { flag: "wx" });
const client = new Client({ name: "TEST_ONLY MTF callback trace", version: "1" });
const transport = new StreamableHTTPClientTransport(new URL("http://localhost:16749/api/v2/mcp"), {
  requestInit: { headers: { "X-Api-Key": key } },
  fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
});
async function call(name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 20000 });
  const value = res.structuredContent ?? res.content[0]?.text;
  const data = typeof value === "string" && value.startsWith("{") ? JSON.parse(value) : value;
  await appendFile(log, JSON.stringify({ name, args, data }) + "\n");
  assert.ok(!res.isError && !(data?.code < 0), name);
  return data;
}
async function guard() {
  verifyProcess();
  const t = await call("terminal_get_status");
  assert.equal(t.mode, "IsTester");
  assert.ok(Math.abs(Date.parse(t.processStarted) - Date.parse(owned.Started)) < 1000);
}
try {
  await client.connect(transport, { timeout: 10000 });
  await guard();
  const date_from = "2001-01-02T00:00:00",
    date_to = "2001-01-08T23:00:00";
  for (const bot_id of ["ta_testonly_tracea", "ta_testonly_traceb"]) {
    await guard();
    assert.equal((await call("bot_get_list")).bots.length, 0);
    const prior = await call("tester_get_status");
    assert.ok(
      prior.regime === "NotActive" ||
        (prior.regime === "Pause" && prior.progress_percent === 100 && !prior.is_already_started),
    );
    await call("tester_data_set_config", {
      source_type: "Set",
      set_name: "TESTONLY",
      type_tester_data: "Candle",
      date_from,
      date_to,
    });
    await sleep(3000);
    await verifyNativeFixtureDataset(join(bin, "Data"), await call("tester_data_get_config"));
    await call("tester_portfolio_set_config", {
      start_portfolio: 10000,
      portfolio_calculation_enabled: true,
    });
    await call("bot_create", { strategy_name: "TA_TestOnlyMtfTrace", name: bot_id });
    const { sources } = await call("bot_get_sources", { bot_id });
    assert.deepEqual(sources.map((t) => [t.type, t.name]).sort(), [
      ["Simple", bot_id + "tab0"],
      ["Simple", bot_id + "tab1"],
    ]);
    const binds = ["Min30", "Hour1"].map((time_frame, i) => ({
      bot_id,
      tab_name: bot_id + "tab" + i,
      server_type: "Tester",
      server_full_name: "Tester",
      security_name: "FIXA.txt",
      time_frame,
      portfolio_name: "GodMode",
      emulator_is_on: true,
      commission_type: "Percent",
      commission_value: 0.05,
    }));
    for (const b of binds) await call("bot_set_config_tab_simple", b);
    for (const b of binds) {
      const state = await call("bot_get_config_tab_simple", { bot_id, tab_name: b.tab_name });
      for (const [k, v] of Object.entries(b))
        if (!["bot_id", "tab_name"].includes(k)) assert.equal(state[k], v);
    }
    await sleep(6500);
    await guard();
    const { bots } = await call("bot_get_list");
    assert.equal(bots.length, 1);
    assert.equal(bots[0].class_name, "TA_TestOnlyMtfTrace");
    assert.equal(bots[0].name, bot_id);
    const selected = await call("tester_data_get_config");
    await verifyNativeFixtureDataset(join(bin, "Data"), selected);
    assert.equal(selected.type_tester_data, "Candle");
    assert.equal(selected.date_from, date_from + ".0000000");
    assert.equal(selected.date_to, date_to + ".0000000");
    await call("tester_start", { fast_forward: true });
    let complete = false;
    for (let i = 0; i < 90; i++) {
      const s = await call("tester_get_status");
      if (s.regime === "Pause" && s.progress_percent === 100 && !s.is_already_started) {
        complete = true;
        break;
      }
      await sleep(800);
    }
    assert.ok(complete);
    const report = await call("tester_get_report");
    assert.equal(report.execution_export.complete, true);
    assert.deepEqual(report.execution_export.rows, []);
    assert.deepEqual(report.execution_export.orders, []);
    assert.equal(report.robots[0].sources.length, 2);
    await guard();
    await call("bot_delete", { bot_id });
    assert.equal((await call("bot_get_list")).bots.length, 0);
  }
} catch (e) {
  await appendFile(log, JSON.stringify({ error: String(e).replaceAll(key, "***") }) + "\n");
  throw e;
} finally {
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
}
