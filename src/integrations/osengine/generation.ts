// SPDX-License-Identifier: Apache-2.0

import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import type { OwnedCompile } from "./arc-local-worker.js";
import { ownedCompiler } from "./arc-owned-guard.js";
import {
  type Declaration,
  declarationCSharp,
  declarationSchema,
  declarationSignals,
} from "./declarative-strategy.js";
import { type GenerationModel, generatedRobotSource, generatedSignals } from "./generation-template.js";
import { type ResearchStrategy, researchStrategies } from "./research-strategies.js";
import { generatedSizedRobotSource } from "./sizing-template.js";

export const generationInput = z
  .strictObject({
    hypothesis: z.string().trim().min(20).max(4000),
    model: z.enum([
      "sma_cross",
      "price_channel",
      "ema_cross",
      "rsi_mean_reversion",
      "bollinger_bands",
      "macd_momentum",
      "donchian_breakout",
    ]),
    declaration: declarationSchema.optional(),
    enable_position_sizing: z.boolean().default(false),
    force_new: z.boolean().default(false),
    compile: z.boolean().default(true),
    register: z.boolean().default(false),
  })
  .refine(
    (input) => !input.declaration || input.declaration.signal === input.model,
    "Declaration signal must match model",
  )
  .refine((input) => !input.register || input.compile, "Registration requires a successful compilation")
  .refine(
    (input) =>
      !input.enable_position_sizing ||
      (!input.declaration && ["sma_cross", "price_channel"].includes(input.model)),
    "Reviewed sizing template currently supports legacy SMA/channel only",
  );
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const generatedId = z.string().regex(/^gen_[0-9a-f]{16}$/);
export function generatedSizingIdentity(model: "sma_cross" | "price_channel") {
  return sha(
    JSON.stringify({
      model,
      template_version: 3,
      position_sizing: true,
      template_sha256: sha(generatedSizedRobotSource("TA_Gen_0000000000000000", model)),
    }),
  ).slice(0, 16);
}
export function generatedTemplateIdentity(model: GenerationModel, declaration?: Declaration, sizing = false) {
  if (sizing) return generatedSizingIdentity(z.enum(["sma_cross", "price_channel"]).parse(model));
  return sha(
    JSON.stringify(
      declaration ? { model, template_version: 2, declaration } : { model, template_version: 1 },
    ),
  ).slice(0, 16);
}
function templateAxes(model: GenerationModel): [string, string] {
  return model === "sma_cross"
    ? ["fast SMA period", "slow SMA period"]
    : model === "price_channel"
      ? ["Up Line Length", "Down Line Length"]
      : ["fast period", "slow period"];
}

const manifestSchema = z.object({
  id: generatedId,
  class_name: z.string().regex(/^TA_Gen_[0-9a-f]{16}$/),
  source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  model: z.enum([
    "sma_cross",
    "price_channel",
    "ema_cross",
    "rsi_mean_reversion",
    "bollinger_bands",
    "macd_momentum",
    "donchian_breakout",
  ]),
  declaration: declarationSchema.optional(),
  position_sizing_enabled: z.boolean().optional(),
  axes: z.tuple([z.string(), z.string()]),
  source_file: z.string(),
  status: z.enum(["compiled", "registered"]),
  registered_file: z.string().nullable(),
  execution: z.literal("HISTORICAL_ONLY"),
});

export async function loadGeneratedStrategy(root: string, id: string) {
  return verifiedGeneratedStrategy(root, id);
}

async function verifiedGeneratedStrategy(root: string, id: string, restoreDirectory?: string) {
  generatedId.parse(id);
  const registry = await realpath(join(dirname(root), "generated-strategies"));
  const folder = await realpath(join(registry, id));
  if (relative(registry, folder) !== id) throw new Error("Generated robot path escapes the registry");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(join(folder, "manifest.json"), "utf8")));
  if (manifest.id !== id || manifest.class_name !== `TA_Gen_${id.slice(4)}`)
    throw new Error("Mismatched generated robot identity");
  if (
    (manifest.declaration && manifest.declaration.signal !== manifest.model) ||
    (manifest.position_sizing_enabled && manifest.declaration) ||
    id !==
      `gen_${generatedTemplateIdentity(manifest.model, manifest.declaration, manifest.position_sizing_enabled === true)}` ||
    manifest.axes.some((axis, index) => axis !== templateAxes(manifest.model)[index])
  )
    throw Error("Generated manifest identity or parameter axes do not match the reviewed template");
  const sourcePath = join(folder, `${manifest.class_name}.cs`);
  if (
    !isAbsolute(manifest.source_file) ||
    (await realpath(manifest.source_file)) !== (await realpath(sourcePath))
  )
    throw Error("Manifest source path does not match the reviewed robot");
  const source = await readFile(sourcePath, "utf8");
  if (
    sha(source) !== manifest.source_sha256 ||
    source !==
      (manifest.position_sizing_enabled
        ? generatedSizedRobotSource(
            manifest.class_name,
            z.enum(["sma_cross", "price_channel"]).parse(manifest.model),
          )
        : manifest.declaration
          ? declarationCSharp(manifest.class_name, manifest.declaration)
          : generatedRobotSource(manifest.class_name, manifest.model))
  )
    throw new Error("Generated source differs from the supported deterministic template");
  if (manifest.status === "registered") {
    // The isolated bin may have been reprovisioned. Restore only the exact persisted
    // destination from the byte-verified deterministic source, never overwrite a file.
    if (
      restoreDirectory &&
      manifest.registered_file === join(restoreDirectory, manifest.class_name + ".cs") &&
      basename(restoreDirectory).toLowerCase() === "robots" &&
      basename(dirname(restoreDirectory)).toLowerCase() === "custom"
    )
      await immutable(manifest.registered_file, source);
    if (
      !manifest.registered_file ||
      !isAbsolute(manifest.registered_file) ||
      basename(manifest.registered_file) !== `${manifest.class_name}.cs` ||
      sha(await readFile(manifest.registered_file)) !== manifest.source_sha256
    )
      throw new Error("Registered source differs from its reviewed source");
  }
  return manifest;
}

export function analyzeGeneratedSource(
  source: string,
  name: string,
  model: GenerationModel,
  declaration?: Declaration,
  sizing = false,
) {
  const checks = {
    exact_supported_template:
      source ===
      (sizing
        ? generatedSizedRobotSource(name, z.enum(["sma_cross", "price_channel"]).parse(model))
        : declaration
          ? declarationCSharp(name, declaration)
          : generatedRobotSource(name, model)),
    historical_mode_gate: source.includes("if (!_historical ||") || source.includes("if(!historical||"),
    completed_candles_only:
      source.includes("CandleFinishedEvent += OnCandle") || source.includes("CandleFinishedEvent+=OnCandle"),
    ...(sizing
      ? { calculated_volume: source.includes("SubmitSizedOrder(candles)") && source.includes("BuyAtLimit") }
      : { fixed_volume: source.includes("BuyAtMarket(1m)") }),
    no_short_orders:
      !/SellAt|BuyAtStop|SendOrder|Process\.|System\.IO|System\.Net|Reflection|unsafe|DllImport/.test(source),
  };
  return { passed: Object.values(checks).every(Boolean), checks };
}

export function testGeneratedLogic(model: GenerationModel, declaration?: Declaration) {
  const bars = Array.from({ length: 80 }, (_, i) => {
    const close = i < 45 ? 100 + i : 145 - (i - 45) * 2;
    return { close, high: close + 0.5, low: close - 0.5, volume: 100 + i * 10 };
  });
  const signals = (data: typeof bars) =>
    declaration ? declarationSignals(declaration, data, 5, 15) : generatedSignals(model, data, 5, 15);
  const full = signals(bars);
  const prefix = signals(bars.slice(0, 50));
  const legacy = ["sma_cross", "price_channel"].includes(model);
  const warmup = legacy ? 15 : 29;
  // Distinct signal families need a witness with both entry and exit; a
  // declarative filter may legitimately reject every entry on this fixture.
  const oscillating = Array.from({ length: 180 }, (_, i) => {
    const close = i === 90 ? 40 : 100 + Math.sin(i / 7) * 12 + i * 0.03;
    return { close, high: close + 1, low: close - 1, volume: 100 + (i % 9) * 30 };
  });
  const defaultWitness = legacy ? full : generatedSignals(model, oscillating, 10, 30);
  const reviewed = signals(oscillating);
  const checks = {
    warmup: full.slice(0, warmup).every((signal) => signal === "warmup") && full[warmup] !== "warmup",
    entry_exists: defaultWitness.includes("enter"),
    exit_exists: defaultWitness.includes("exit"),
    finite_signal_vocabulary: [...full, ...reviewed].every((s) =>
      ["warmup", "enter", "exit", "hold"].includes(s),
    ),
    prefix_invariance:
      prefix.every((signal, i) => signal === full[i]) &&
      [31, 80, 130].every((n) =>
        signals(oscillating.slice(0, n)).every((signal, i) => signal === reviewed[i]),
      ),
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    fixture:
      "deterministic rising/falling and oscillating/drawdown OHLCV; test data only; ATR fixture assumes hypothetical entry close, not native fill price",
    ...(declaration ? { tested_declaration: declaration } : {}),
  };
}

export async function runGeneration(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  root: string,
  signal?: AbortSignal,
) {
  const input = generationInput.parse(raw);
  signal?.throwIfAborted();
  const families: Record<GenerationModel, ReadonlyArray<ResearchStrategy>> = {
    sma_cross: ["IntersectionOfTwoEma"],
    price_channel: ["BreakPriceChannel"],
    ema_cross: ["IntersectionOfTwoEma"],
    rsi_mean_reversion: ["CountertrendBollinger"],
    bollinger_bands: ["CountertrendBollinger"],
    macd_momentum: ["BreakMomentum", "IntersectionOfTwoEma"],
    donchian_breakout: ["BreakPriceChannel"],
  };
  const analogues = researchStrategies.filter((strategy) => families[input.model].includes(strategy));
  const exactAnalogue = input.model === "price_channel" ? "BreakPriceChannel" : null;
  if (exactAnalogue && !input.force_new && !input.enable_position_sizing)
    return {
      status: "reuse_existing" as const,
      model: input.model,
      hypothesis: input.hypothesis,
      analogues,
      selected_strategy: exactAnalogue,
      reason:
        "Existing price-channel robot implements the requested entry/exit family; inspect its exact settings before testing",
    };
  const identity = generatedTemplateIdentity(input.model, input.declaration, input.enable_position_sizing);
  const id = `gen_${identity}`;
  const name = `TA_Gen_${identity}`;
  const folder = join(dirname(root), "generated-strategies", id);
  await mkdir(folder, { recursive: true });
  const sourceFile = join(folder, `${name}.cs`);
  const source = input.enable_position_sizing
    ? generatedSizedRobotSource(name, z.enum(["sma_cross", "price_channel"]).parse(input.model))
    : input.declaration
      ? declarationCSharp(name, input.declaration)
      : generatedRobotSource(name, input.model);
  const analysis = analyzeGeneratedSource(
    source,
    name,
    input.model,
    input.declaration,
    input.enable_position_sizing,
  );
  const logic = testGeneratedLogic(input.model, input.declaration);
  await immutable(sourceFile, source);
  const requestEvidence = JSON.stringify(
    {
      ...input,
      analogues,
      template_version: input.enable_position_sizing ? 3 : input.declaration ? 2 : 1,
      analysis,
      logic,
    },
    null,
    2,
  );
  await immutable(join(folder, `hypothesis-${sha(requestEvidence).slice(0, 16)}.json`), requestEvidence);
  try {
    await writeFile(join(folder, "hypothesis.json"), requestEvidence, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!analysis.passed || !logic.passed)
    throw new Error("Generated robot failed supported-template analysis or logic tests");
  if (!input.compile)
    return {
      status: "generated" as const,
      id,
      class_name: name,
      source_file: sourceFile,
      analysis,
      logic,
      analogues,
    };

  const sdk = absolute(env.OSENGINE_DOTNET_EXE, "OSENGINE_DOTNET_EXE");
  const engine = absolute(env.OSENGINE_BINARY_FILE, "OSENGINE_BINARY_FILE");
  // Keep old compiler evidence immutable; isolate this hardened compile by engine identity.
  const engineHash = sha(await readFile(engine));
  const buildFolder = join(folder, "compile-v2-" + engineHash.slice(0, 16));
  await mkdir(buildFolder, { recursive: true });
  const project = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0-windows</TargetFramework><UseWPF>true</UseWPF><EnableDefaultCompileItems>false</EnableDefaultCompileItems><EnableNETAnalyzers>true</EnableNETAnalyzers><TreatWarningsAsErrors>true</TreatWarningsAsErrors><NuGetAudit>false</NuGetAudit></PropertyGroup><ItemGroup><Compile Include="${xml(sourceFile)}"/><Reference Include="OsEngine"><HintPath>${xml(engine)}</HintPath></Reference></ItemGroup></Project>`;
  await immutable(join(buildFolder, "Generated.csproj"), project);
  await immutable(
    join(buildFolder, "NuGet.Config"),
    "<configuration><packageSources><clear/></packageSources><fallbackPackageFolders><clear/></fallbackPackageFolders></configuration>",
  );
  for (const d of ["tmp", "profile", "profile/AppData/Roaming", "profile/AppData/Local"])
    await mkdir(join(buildFolder, d), { recursive: true });
  const compiler = ownedCompiler(env);
  const compile = await build(sdk, buildFolder, signal, compiler);
  await writeFile(join(buildFolder, "compile.log"), compile.output);
  try {
    await writeFile(join(folder, "compile.log"), compile.output, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (compile.code !== 0) throw new Error(`Isolated compilation failed for ${id}; inspect compile.log`);
  if (sha(await readFile(sourceFile)) !== sha(source) || sha(await readFile(engine)) !== engineHash)
    throw Error("Generated source or pinned engine changed during compilation");
  const previous = await readFile(join(folder, "manifest.json"), "utf8").then(
    async () =>
      verifiedGeneratedStrategy(
        root,
        id,
        compiler && input.register
          ? await realpath(absolute(env.OSENGINE_GENERATED_DIR, "OSENGINE_GENERATED_DIR"))
          : undefined,
      ),
    (error) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    },
  );
  let registered: string | null = null;
  if (input.register) {
    const directory = await realpath(absolute(env.OSENGINE_GENERATED_DIR, "OSENGINE_GENERATED_DIR"));
    if (!(await stat(directory)).isDirectory())
      throw new Error("Generated robot destination is not a directory");
    if (
      basename(directory).toLowerCase() !== "robots" ||
      basename(dirname(directory)).toLowerCase() !== "custom"
    )
      throw Error("Generated robot destination must be OsEngine Custom/Robots");
    registered = join(directory, `${name}.cs`);
    if (previous?.registered_file && registered !== previous.registered_file)
      throw Error("Existing registration differs from this engine path; use a separate research profile");
    await immutable(registered, source);
  }
  const manifest = {
    id,
    class_name: name,
    source_sha256: sha(source),
    ...(input.enable_position_sizing ? { position_sizing_enabled: true, template_version: 3 } : {}),
    ...(input.declaration ? { declaration: input.declaration } : {}),
    model: input.model,
    axes: templateAxes(input.model),
    source_file: sourceFile,
    status: registered || previous?.status === "registered" ? "registered" : "compiled",
    registered_file: registered ?? previous?.registered_file ?? null,
    execution: "HISTORICAL_ONLY",
  };
  if (previous?.status !== "registered")
    await writeFile(join(folder, "manifest.json"), JSON.stringify(manifest, null, 2));
  return {
    ...manifest,
    analogues,
    analysis,
    logic,
    compilation: { passed: true, build_folder: buildFolder, engine_sha256: engineHash },
  };
}

async function immutable(path: string, body: string) {
  try {
    await writeFile(path, body, { flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST" || (await readFile(path, "utf8")) !== body)
      throw error;
  }
}
function absolute(value: string | undefined, name: string) {
  if (!value || !isAbsolute(value)) throw new Error(`Set an absolute ${name}`);
  return value;
}
const xml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
function build(executable: string, cwd: string, signal?: AbortSignal, compile?: OwnedCompile) {
  const args = [
    "build",
    "Generated.csproj",
    "--configuration",
    "Release",
    "--verbosity",
    "quiet",
    "--disable-build-servers",
    "-p:ImportDirectoryBuildProps=false",
    "-p:ImportDirectoryBuildTargets=false",
    "-p:ImportDirectoryPackagesProps=false",
    "-p:RestoreConfigFile=NuGet.Config",
  ];
  const env = {
    // Inherit only OS/runtime essentials. Broker tokens and ambient build/NuGet overrides
    // must never reach the compiler subprocess.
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
    USERPROFILE: join(cwd, "profile"),
    APPDATA: join(cwd, "profile", "AppData", "Roaming"),
    LOCALAPPDATA: join(cwd, "profile", "AppData", "Local"),
    TEMP: join(cwd, "tmp"),
    TMP: join(cwd, "tmp"),
    NUGET_PACKAGES: join(cwd, "packages"),
    DOTNET_CLI_HOME: join(cwd, "sdk-home"),
    DOTNET_CLI_TELEMETRY_OPTOUT: "1",
    DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
    DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
  };
  if (compile) {
    const timeout = AbortSignal.timeout(120000);
    return compile(args, cwd, env, signal ? AbortSignal.any([timeout, signal]) : timeout);
  }
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(executable, args, { cwd, windowsHide: true, signal, env });
    let output = "";
    const append = (chunk: Buffer) => {
      if (output.length < 100_000) output += chunk.toString();
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Generated robot compilation timed out"));
    }, 120_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? -1, output });
    });
  });
}
