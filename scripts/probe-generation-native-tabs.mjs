// SPDX-License-Identifier: Apache-2.0
// Configure the reviewed fixture in an already provisioned, dedicated historical terminal.
// This tool only binds named tabs and saves their independent readback.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { configureHistoricalSimpleTabs } from "../dist/integrations/osengine/generation-native-tabs.js";

import { verifyNativeFixtureDataset } from "./generation-native-fixture-data.mjs";

const [mode, topology, bot] = process.argv.slice(2);
assert.ok(mode === "IsTester" || mode === "IsOsOptimizer");
assert.ok(topology === "multi_tab" || topology === "multi_timeframe");
assert.ok(mode === "IsTester" ? /^ta_testonly_[a-z]+$/.test(bot ?? "") : bot === undefined);
assert.equal(process.platform, "win32");

const dir = await realpath(resolve(import.meta.dirname, "../../../work/arc/arc-runtime-adr0013/topology"));
const bin = join(dir, "bin");
const sha = async (p) =>
  createHash("sha256")
    .update(await readFile(p))
    .digest("hex");
const source = join(bin, "Custom", "Robots", "TA_TestOnlyTwin.cs");
assert.equal(
  await sha(join(bin, "OsEngine.dll")),
  "a40488f28e9fe5fa25323e962a23cd0ed69e7c23a49a487ef2cfde4bd96f0145",
);
assert.equal(await sha(source), "279cbd2a2a9d4ff53f668f5dc4bce849329f3b9f0709a056769ea4c7cddb748c");
const [port, key, enabled, , allowed] = (
  await readFile(join(bin, "Engine", "McpSettings.txt"), "utf8")
).split(/\r?\n/);
assert.ok(port === "16647" && key?.length >= 32 && enabled === "True" && allowed === "127.0.0.1|any;::1|any");
const owned = JSON.parse(
  execFileSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-Command",
      "$owned=@(Get-Process -Name OsEngine -ErrorAction SilentlyContinue | Where-Object {$_.Path -eq $env:TA_TOPOLOGY_EXPECTED_EXE}); if($owned.Count -ne 1){throw 'Dedicated engine not found'}; $owned[0] | Select-Object Id,@{N='start';E={$_.StartTime.ToUniversalTime().ToString('o')}} | ConvertTo-Json -Compress",
    ],
    {
      env: { ...process.env, TA_TOPOLOGY_EXPECTED_EXE: join(bin, "OsEngine.exe") },
      encoding: "utf8",
      windowsHide: true,
    },
  ),
);
const client = new Client({ name: "TEST_ONLY native topology binding", version: "1" });
const transport = new StreamableHTTPClientTransport(new URL("http://localhost:16647/api/v2/mcp"), {
  requestInit: { headers: { "X-Api-Key": key } },
  fetch: (url, init) => fetch(url, { ...init, redirect: "error" }),
});
const events = [];
async function call(name, args = {}) {
  const response = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
  const raw = response.content?.[0]?.text;
  if (response.isError) throw new Error(`Native tool rejected ${name}`);
  const data = response.structuredContent ?? JSON.parse(raw);
  events.push({ name, args, data });
  if (data?.code < 0) throw new Error(`Native tool rejected ${name}`);
  return data;
}
const record = { scope: "TEST_ONLY", mode, topology, owned_process: owned.Id, events };
try {
  await client.connect(transport, { timeout: 5000 });
  const status = await call("terminal_get_status");
  assert.equal(status.mode, mode);
  assert.ok(Math.abs(Date.parse(status.processStarted) - Date.parse(owned.start)) < 1000);
  if (mode === "IsTester") {
    const state = await call("tester_get_status");
    assert.ok(
      state.regime === "NotActive" ||
        (state.regime === "Pause" && state.progress_percent === 100 && !state.is_already_started),
    );
  } else {
    assert.equal((await call("optimizer_get_status")).is_running, false);
  }
  const selected = await call(mode === "IsTester" ? "tester_data_get_config" : "optimizer_data_get_config");
  record.fixture = await verifyNativeFixtureDataset(join(bin, "Data"), selected);
  record.verified = await configureHistoricalSimpleTabs(
    call,
    mode === "IsTester" ? { mode, bot, commission: 0.05 } : { mode },
    { kind: "TEST_ONLY", topology },
  );
} catch (e) {
  record.error = String(e).replaceAll(key, "***");
  process.exitCode = 1;
} finally {
  await transport.terminateSession().catch(() => {});
  await client.close().catch(() => {});
  const file = join(dir, `binding-${randomUUID()}.json`);
  await writeFile(file, JSON.stringify(record, null, 2), { flag: "wx" });
  console.log(file);
}
