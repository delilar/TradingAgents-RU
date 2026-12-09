// SPDX-License-Identifier: Apache-2.0
// Exact reviewed generated source, compiled against tiny synthetic API stubs.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { promisify } from "node:util";
import { declarationSignals, expandedModels } from "../dist/integrations/osengine/declarative-strategy.js";
import { loadGeneratedStrategy } from "../dist/integrations/osengine/generation.js";

const base = resolve(import.meta.dirname, "../../../work/arc/generation-topology-acceptance");
const folder = join(base, "source-probe");
const archive = join(base, "profile/osengine-runs");
const sdk = process.env.OSENGINE_DOTNET_EXE;
if (!sdk || !isAbsolute(sdk)) throw Error("Absolute local SDK required");
const raw = JSON.parse(await readFile(join(base, "audit-initial-five.json"), "utf8"));
const models = [];
for (const model of expandedModels) {
  const evidence = raw.results.find((x) => x.model === model);
  const manifest = await loadGeneratedStrategy(archive, evidence.generated_id);
  assert.equal(manifest.model, model);
  assert.equal(manifest.status, "registered");
  assert.equal(manifest.source_sha256, evidence.source_sha256);
  assert.equal(manifest.declaration.atr_stop, false);
  models.push(manifest);
}
await mkdir(folder);
for (const p of ["tmp", "profile/AppData/Roaming", "profile/AppData/Local"])
  await mkdir(join(folder, p), { recursive: true });
const sha = (value) => createHash("sha256").update(value).digest("hex");
const harness = resolve(import.meta.dirname, "../native/osengine/tests/GenerationTemplateProbe.cs");
const sources = [harness, ...models.map((m) => m.source_file)];
const xml = (s) =>
  s.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
await writeFile(
  join(folder, "Probe.csproj"),
  `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><OutputType>Exe</OutputType><TargetFramework>net10.0</TargetFramework><EnableDefaultCompileItems>false</EnableDefaultCompileItems><Nullable>enable</Nullable><NuGetAudit>false</NuGetAudit><TreatWarningsAsErrors>true</TreatWarningsAsErrors></PropertyGroup><ItemGroup>${sources.map((s) => `<Compile Include="${xml(s)}"/>`).join("")}</ItemGroup></Project>`,
  { flag: "wx" },
);
await writeFile(
  join(folder, "NuGet.Config"),
  "<configuration><packageSources><clear/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>",
  { flag: "wx" },
);
// A fixed test-only price trajectory crosses thresholds for each model family.
const bars = Array.from({ length: 180 }, (_, i) => {
  const close = Number((i === 90 ? 40 : 100 + Math.sin(i / 7) * 12 + i * 0.03).toFixed(6));
  return { close, high: close + 1, low: close - 1, volume: 100 + (i % 9) * 30 };
});
const fixture = { models: models.map((m) => ({ class_name: m.class_name })), bars };
await writeFile(join(folder, "fixture.json"), JSON.stringify(fixture), { flag: "wx" });
const env = {
  ...Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      [
        "SYSTEMROOT",
        "WINDIR",
        "COMSPEC",
        "PATH",
        "PATHEXT",
        "PROGRAMFILES",
        "PROGRAMFILES(X86)",
        "PROGRAMW6432",
        "PROGRAMDATA",
        "SYSTEMDRIVE",
        "OS",
        "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS",
      ].includes(key.toUpperCase()),
    ),
  ),
  USERPROFILE: join(folder, "profile"),
  APPDATA: join(folder, "profile/AppData/Roaming"),
  LOCALAPPDATA: join(folder, "profile/AppData/Local"),
  TEMP: join(folder, "tmp"),
  TMP: join(folder, "tmp"),
  NUGET_PACKAGES: join(folder, "packages"),
  DOTNET_CLI_HOME: join(folder, "sdk-home"),
  DOTNET_CLI_TELEMETRY_OPTOUT: "1",
  DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
  DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
};
const run = promisify(execFile);
const options = { cwd: folder, env, timeout: 120000, maxBuffer: 2 * 1024 * 1024, windowsHide: true };
try {
  const compiled = await run(
    sdk,
    [
      "build",
      "Probe.csproj",
      "--configuration",
      "Release",
      "--verbosity",
      "quiet",
      "--disable-build-servers",
      "-p:ImportDirectoryBuildProps=false",
      "-p:ImportDirectoryBuildTargets=false",
      "-p:ImportDirectoryPackagesProps=false",
      "-p:RestoreConfigFile=NuGet.Config",
    ],
    options,
  );
  await writeFile(join(folder, "compile.log"), compiled.stdout + compiled.stderr);
} catch (error) {
  await writeFile(
    join(folder, "compile.log"),
    String(error.stdout ?? "") + "\n" + String(error.stderr ?? ""),
  );
  throw error;
}
const dll = join(folder, "bin/Release/net10.0/Probe.dll");
const actualRun = await run(sdk, [dll, join(folder, "fixture.json")], options);
await writeFile(join(folder, "actual.json"), actualRun.stdout);
const actual = JSON.parse(actualRun.stdout);
const results = [];
for (const model of models) {
  const signals = declarationSignals(model.declaration, bars, 10, 30),
    expected = [];
  let position = false;
  for (const [index, signal] of signals.entries()) {
    if (!position && signal === "enter") {
      expected.push({ Index: index, Side: "BUY", Quantity: 1 });
      position = true;
    } else if (position && signal === "exit") {
      expected.push({ Index: index, Side: "SELL", Quantity: 1 });
      position = false;
    }
  }
  const rows = actual.filter((r) => r.class_name === model.class_name);
  assert.equal(rows.length, 5);
  assert.ok(expected.some((d) => d.Side === "BUY"));
  assert.ok(expected.some((d) => d.Side === "SELL"));
  for (const row of rows) {
    const enabled = ["IsTester", "IsOsOptimizer"].includes(row.mode) && row.regime === "OnlyLong";
    assert.deepEqual(row.decisions, enabled ? expected : [], model.model + ":" + row.mode + ":" + row.regime);
  }
  results.push({
    model: model.model,
    source_sha256: model.source_sha256,
    decisions_per_historical_mode: expected.length,
    entry_count: expected.filter((r) => r.Side === "BUY").length,
    exit_count: expected.filter((r) => r.Side === "SELL").length,
    mode_gates_verified: true,
    exact_oracle_match: true,
  });
}
const report = {
  classification: "TEST_ONLY",
  permits_admission: false,
  basis: "Exact C# template compiled with synthetic API stubs, no native or exchange execution",
  harness_sha256: sha(await readFile(harness)),
  fixture_sha256: sha(await readFile(join(folder, "fixture.json"))),
  assembly_sha256: sha(await readFile(dll)),
  results,
};
await writeFile(join(folder, "report.json"), JSON.stringify(report, null, 2));
console.log(JSON.stringify(report, null, 2));
