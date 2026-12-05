// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { generatedRobotSource, generatedSignals, type GenerationModel } from "./generation-template.js";

export const generationInput = z.strictObject({
  hypothesis: z.string().trim().min(20).max(4000),
  model: z.enum(["sma_cross", "price_channel"]),
  force_new: z.boolean().default(false),
  compile: z.boolean().default(true),
  register: z.boolean().default(false),
}).refine((input) => !input.register || input.compile, "Registration requires a successful compilation");
const sha = (text: string | Buffer) => createHash("sha256").update(text).digest("hex");
export const generatedId = z.string().regex(/^gen_[0-9a-f]{16}$/);

const manifestSchema = z.object({
  id: generatedId,
  class_name: z.string().regex(/^TA_Gen_[0-9a-f]{16}$/),
  source_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  model: z.enum(["sma_cross", "price_channel"]),
  axes: z.tuple([z.string(), z.string()]),
  source_file: z.string(),
  status: z.enum(["compiled", "registered"]),
  registered_file: z.string().nullable(),
  execution: z.literal("HISTORICAL_ONLY"),
});

export async function loadGeneratedStrategy(root: string, id: string) {
  generatedId.parse(id);
  const registry = await realpath(join(dirname(root), "generated-strategies"));
  const folder = await realpath(join(registry, id));
  if (relative(registry, folder) !== id) throw new Error("Generated robot path escapes the registry");
  const manifest = manifestSchema.parse(JSON.parse(await readFile(join(folder, "manifest.json"), "utf8")));
  if (manifest.id !== id) throw new Error("Mismatched generated robot identity");
  const source = await readFile(join(folder, `${manifest.class_name}.cs`), "utf8");
  if (
    sha(source) !== manifest.source_sha256 ||
    source !== generatedRobotSource(manifest.class_name, manifest.model)
  )
    throw new Error("Generated source differs from the supported deterministic template");
  if (manifest.status === "registered") {
    if (
      !manifest.registered_file ||
      !isAbsolute(manifest.registered_file) ||
      sha(await readFile(manifest.registered_file)) !== manifest.source_sha256
    )
      throw new Error("Registered source differs from its reviewed source");
  }
  return manifest;
}

export function analyzeGeneratedSource(source: string, name: string, model: GenerationModel) {
  const checks = {
    exact_supported_template: source === generatedRobotSource(name, model),
    historical_mode_gate: source.includes("if (!_historical ||"),
    completed_candles_only: source.includes("CandleFinishedEvent += OnCandle"),
    fixed_volume: source.includes("BuyAtMarket(1m)"),
    no_short_orders:
      !/SellAt|BuyAtStop|SendOrder|Process\.|System\.IO|System\.Net|Reflection|unsafe|DllImport/.test(source),
  };
  return { passed: Object.values(checks).every(Boolean), checks };
}

export function testGeneratedLogic(model: GenerationModel) {
  const bars = Array.from({ length: 80 }, (_, i) => {
    const close = i < 45 ? 100 + i : 145 - (i - 45) * 2;
    return { close, high: close + 0.5, low: close - 0.5 };
  });
  const full = generatedSignals(model, bars, 5, 15);
  const prefix = generatedSignals(model, bars.slice(0, 50), 5, 15);
  const checks = {
    warmup: full.slice(0, 15).every((signal) => signal === "warmup"),
    entry_exists: full.includes("enter"),
    exit_exists: full.includes("exit"),
    prefix_invariance: prefix.every((signal, i) => signal === full[i]),
  };
  return {
    passed: Object.values(checks).every(Boolean),
    checks,
    fixture: "deterministic rising then falling OHLC; test data only",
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
  const analogues = input.model === "price_channel" ? ["BreakPriceChannel"] : ["IntersectionOfTwoEma"];
  const exactAnalogue = input.model === "price_channel" ? "BreakPriceChannel" : null;
  if (exactAnalogue && !input.force_new)
    return {
      status: "reuse_existing" as const,
      model: input.model,
      hypothesis: input.hypothesis,
      analogues,
      selected_strategy: exactAnalogue,
      reason:
        "Existing price-channel robot implements the requested entry/exit family; inspect its exact settings before testing",
    };
  const identity = sha(JSON.stringify({ model: input.model, template_version: 1 })).slice(0, 16);
  const id = `gen_${identity}`;
  const name = `TA_Gen_${identity}`;
  const folder = join(dirname(root), "generated-strategies", id);
  await mkdir(folder, { recursive: true });
  const sourceFile = join(folder, `${name}.cs`);
  const source = generatedRobotSource(name, input.model);
  const analysis = analyzeGeneratedSource(source, name, input.model);
  const logic = testGeneratedLogic(input.model);
  await immutable(sourceFile, source);
  await writeFile(
    join(folder, "hypothesis.json"),
    JSON.stringify({ ...input, analogues, template_version: 1, analysis, logic }, null, 2),
  );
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
  const buildFolder = join(folder, "compile");
  await mkdir(buildFolder, { recursive: true });
  const project = `<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0-windows</TargetFramework><UseWPF>true</UseWPF><EnableDefaultCompileItems>false</EnableDefaultCompileItems><EnableNETAnalyzers>true</EnableNETAnalyzers><TreatWarningsAsErrors>true</TreatWarningsAsErrors><RestoreIgnoreFailedSources>true</RestoreIgnoreFailedSources></PropertyGroup><ItemGroup><Compile Include="${xml(sourceFile)}"/><Reference Include="OsEngine"><HintPath>${xml(engine)}</HintPath></Reference></ItemGroup></Project>`;
  await immutable(join(buildFolder, "Generated.csproj"), project);
  const compile = await build(sdk, buildFolder, signal);
  await writeFile(join(folder, "compile.log"), compile.output);
  if (compile.code !== 0) throw new Error(`Isolated compilation failed for ${id}; inspect compile.log`);
  let registered: string | null = null;
  if (input.register) {
    const directory = await realpath(absolute(env.OSENGINE_GENERATED_DIR, "OSENGINE_GENERATED_DIR"));
    if (!(await stat(directory)).isDirectory())
      throw new Error("Generated robot destination is not a directory");
    registered = join(directory, `${name}.cs`);
    await immutable(registered, source);
  }
  const manifest = {
    id,
    class_name: name,
    source_sha256: sha(source),
    model: input.model,
    axes:
      input.model === "sma_cross"
        ? ["fast SMA period", "slow SMA period"]
        : ["Up Line Length", "Down Line Length"],
    source_file: sourceFile,
    status: registered ? "registered" : "compiled",
    registered_file: registered,
    execution: "HISTORICAL_ONLY",
  };
  await writeFile(join(folder, "manifest.json"), JSON.stringify(manifest, null, 2));
  return {
    ...manifest,
    analogues,
    analysis,
    logic,
    compilation: { passed: true, build_folder: buildFolder },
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
function build(executable: string, cwd: string, signal?: AbortSignal) {
  return new Promise<{ code: number; output: string }>((resolve, reject) => {
    const child = spawn(
      executable,
      [
        "build",
        "Generated.csproj",
        "--configuration",
        "Release",
        "--verbosity",
        "quiet",
        "--disable-build-servers",
      ],
      {
        cwd,
        windowsHide: true,
        signal,
        env: {
          ...process.env,
          DOTNET_CLI_HOME: join(cwd, "sdk-home"),
          DOTNET_CLI_TELEMETRY_OPTOUT: "1",
          DOTNET_SKIP_FIRST_TIME_EXPERIENCE: "1",
          DOTNET_GENERATE_ASPNET_CERTIFICATE: "false",
        },
      },
    );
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
