// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  rmdir,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { isCompiledBun } from "../../mcp/builtin/defaults.js";

declare const ARC_BUNDLED_PROVISIONER: string;
declare const ARC_BUNDLED_PROVISIONER_SHA256: string;

import { type ArcExecutionResult, type ArcJob, isolatedArcExecutor } from "./arc-core.js";
import {
  type LocalWorker,
  type localWorkerLimits,
  type OwnedCompile,
  type OwnedMember,
  runLocalWorker,
} from "./arc-local-worker.js";

const modeSchema = z.enum(["IsTester", "IsOsOptimizer"]);
type Mode = z.infer<typeof modeSchema>;
const absolutePath = z.string().refine(isAbsolute, "Absolute trusted host path required");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const specSchema = z.strictObject({
  profileRoot: absolutePath,
  pythonExecutable: absolutePath,
  dotnetRoot: absolutePath,
  port: z.number().int().min(1024).max(65535),
  exeSha256: digest,
  dllSha256: digest,
  mode: modeSchema,
  startupTimeoutMs: z.number().int().min(100).max(300_000),
  controllerId: z
    .string()
    .regex(/^adaptive_[0-9a-f]{32}$/)
    .optional(),
  resourceSourceBin: absolutePath.optional(),
  reprovision: z.strictObject({ templateBin: absolutePath, readyBinSha256: digest }).optional(),
});
export type OwnedOsEngineSpec = z.infer<typeof specSchema>;

interface Attestation {
  pid: number;
  startedAt: string;
  mode: Mode;
  port: number;
}
export interface OwnedOsEngineSession extends Attestation {
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  compile: OwnedCompile;
  attest(expectedMode?: Mode): Promise<Attestation>;
  /** Verify terminal_get_status read on the caller's current MCP session before a write. */
  verifyTerminal(status: unknown, expectedMode?: Mode): Attestation;
}

async function assertPrivateTree(path: string) {
  const info = await lstat(path);
  if (info.isSymbolicLink() || relative(resolve(path), await realpath(path)) !== "")
    throw Error("Owned profile contains a filesystem alias");
  if (info.isDirectory()) {
    for (const name of await readdir(path)) await assertPrivateTree(join(path, name));
  } else if (!info.isFile() || info.nlink !== 1) throw Error("Owned profile requires private regular files");
}

const sha = async (path: string) =>
  createHash("sha256")
    .update(await readFile(path))
    .digest("hex");
const object = z.record(z.string(), z.unknown());
function verifyTerminal(
  status: unknown,
  port: number,
  members: () => readonly OwnedMember[],
  expected: Mode | undefined,
  signal: AbortSignal,
): Attestation {
  signal.throwIfAborted();
  const terminal = object.parse(status);
  const mode = modeSchema.parse(terminal.mode);
  const startedMs = Date.parse(String(terminal.processStarted));
  const matches = members().filter((member) => member.startedMs === startedMs);
  const member = matches[0];
  if (!member || matches.length !== 1 || (expected !== undefined && mode !== expected))
    throw Error("Authenticated terminal mode or Windows Job member mismatch");
  return { pid: member.pid, startedAt: new Date(startedMs).toISOString(), mode, port };
}
async function inspectTerminal(
  key: string,
  port: number,
  members: () => readonly OwnedMember[],
  expected: Mode | undefined,
  signal: AbortSignal,
  empty: boolean,
): Promise<Attestation> {
  signal.throwIfAborted();
  const transport = new StreamableHTTPClientTransport(new URL(`http://localhost:${port}/api/v2/mcp`), {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: (url, init) =>
      fetch(url, {
        ...init,
        redirect: "error",
        signal: AbortSignal.any([signal, ...(init?.signal ? [init.signal] : [])]),
      }),
  });
  const capabilities = { logging: {}, experimental: {} };
  const client = new Client({ name: "ARC owned historical service", version: "1" }, { capabilities });
  const options = { timeout: 3000, signal };
  try {
    await client.connect(transport, options);
    const read = async (name: string) => {
      const answer = await client.callTool({ name, arguments: {} }, undefined, options);
      if (answer.isError) throw Error("Owned terminal read rejected");
      const first = Array.isArray(answer.content) ? answer.content[0] : undefined;
      return object.parse(answer.structuredContent ?? JSON.parse(first?.type === "text" ? first.text : ""));
    };
    const terminal = await read("terminal_get_status");
    const { mode } = verifyTerminal(terminal, port, members, expected, signal);
    if (empty && mode === "IsTester") {
      const state = await read("tester_get_status");
      const bots = await read("bot_get_list");
      if (
        state.regime !== "NotActive" ||
        state.is_already_started !== false ||
        bots.count !== 0 ||
        !Array.isArray(bots.bots) ||
        bots.bots.length !== 0
      )
        throw Error("Owned tester is not empty and idle");
    } else if (empty && (await read("optimizer_get_status")).is_running !== false)
      throw Error("Owned optimizer is not idle");
    return verifyTerminal(terminal, port, members, expected, signal);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

// The same trusted Python as the job guardian. Both exclusive wildcard binds are
// held while inspecting candidate processes, and released by helper exit.
const inspectHost = `
import ctypes as c, os, socket, sys
from ctypes import wintypes as w

class Entry(c.Structure):
    _fields_ = [('size', w.DWORD), ('usage', w.DWORD), ('pid', w.DWORD),
                ('heap', c.c_size_t), ('module', w.DWORD), ('threads', w.DWORD),
                ('parent', w.DWORD), ('priority', w.LONG), ('flags', w.DWORD),
                ('exe', c.c_wchar * 260)]

dll = c.WinDLL('kernel32', use_last_error=True)
def api(name, result, *params):
    fn = getattr(dll, name)
    fn.restype, fn.argtypes = result, params
    return fn

def inspect():
    expected, port = sys.argv[1], int(sys.argv[2])
    with socket.socket(socket.AF_INET6) as v6, socket.socket(socket.AF_INET) as v4:
        v6.setsockopt(socket.IPPROTO_IPV6, socket.IPV6_V6ONLY, 1)
        for sock, host in [(v6, '::'), (v4, '0.0.0.0')]:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            try:
                sock.bind((host, port))
            except OSError as exc:
                if exc.winerror in (10048, 10013):
                    return 'PORT_UNAVAILABLE'
                raise
        snapshot = api('CreateToolhelp32Snapshot', w.HANDLE, w.DWORD, w.DWORD)(2, 0)
        if snapshot == w.HANDLE(-1).value:
            raise c.WinError(c.get_last_error())
        close = api('CloseHandle', w.BOOL, w.HANDLE)
        try:
            entry = Entry()
            entry.size = c.sizeof(entry)
            ok = api('Process32FirstW', w.BOOL, w.HANDLE, c.POINTER(Entry))(snapshot, c.byref(entry))
            advance = api('Process32NextW', w.BOOL, w.HANDLE, c.POINTER(Entry))
            while ok:
                if entry.exe.casefold() == os.path.basename(expected).casefold():
                    handle = api('OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)(0x1000, False, entry.pid)
                    if not handle:
                        return 'IMAGE_OCCUPIED'
                    try:
                        size = w.DWORD(32768)
                        path = c.create_unicode_buffer(size.value)
                        if not api('QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD, w.LPWSTR,
                                   c.POINTER(w.DWORD))(handle, 0, path, c.byref(size)):
                            return 'IMAGE_OCCUPIED'
                        if os.path.normcase(os.path.realpath(path.value)) == os.path.normcase(expected):
                            return 'IMAGE_OCCUPIED'
                    finally:
                        close(handle)
                ok = advance(snapshot, c.byref(entry))
            if c.get_last_error() != 18:  # ERROR_NO_MORE_FILES
                raise c.WinError(c.get_last_error())
            return 'FREE'
        finally:
            close(snapshot)

print(inspect())
`;

function missing(error: unknown) {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function checkHostFree(spec: OwnedOsEngineSpec, exe: string, signal: AbortSignal) {
  const { stdout } = await promisify(execFile)(
    spec.pythonExecutable,
    ["-I", "-S", "-c", inspectHost, exe, String(spec.port)],
    { windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(spec.startupTimeoutMs)]) },
  );
  if (stdout.trim() === "PORT_UNAVAILABLE") throw Error("Dedicated port occupied or unavailable");
  if (stdout.trim() !== "FREE") throw Error("Unknown or occupied OsEngine image");
}

async function resources(bin: string, source: string, check: boolean, signal: AbortSignal) {
  if (!isCompiledBun(import.meta.url, process.versions.bun)) {
    const path = fileURLToPath(
      new URL("../../../native/osengine/provision-native-resources.ps1", import.meta.url),
    );
    return runProvisioner(path, bin, source, check, signal);
  }
  if (typeof ARC_BUNDLED_PROVISIONER !== "string" || typeof ARC_BUNDLED_PROVISIONER_SHA256 !== "string")
    throw Error("Native resource checker missing from this executable");
  const dir = await mkdtemp(join(tmpdir(), "arc-resource-check-"));
  const path = join(dir, "provision-native-resources.ps1");
  try {
    await writeFile(path, Buffer.from(ARC_BUNDLED_PROVISIONER, "base64"), { flag: "wx" });
    if ((await sha(path)) !== ARC_BUNDLED_PROVISIONER_SHA256)
      throw Error("Bundled native resource checker digest mismatch");
    await runProvisioner(path, bin, source, check, signal);
  } finally {
    await rm(path, { force: true });
    await rmdir(dir);
  }
}

export async function checkOwnedNativeResources(env: NodeJS.ProcessEnv) {
  const profile = absolutePath.parse(env.OSENGINE_ARC_OWNED_PROFILE);
  const bin = join(profile, "bin");
  await resources(
    bin,
    env.OSENGINE_ARC_RESOURCE_BIN ? absolutePath.parse(env.OSENGINE_ARC_RESOURCE_BIN) : bin,
    true,
    AbortSignal.timeout(30000),
  );
  return {
    ready: true,
    scope: env.OSENGINE_ARC_RESOURCE_BIN ? "RESOURCE_STRUCTURE_AND_SOURCE_HASHES" : "RESOURCE_STRUCTURE",
  };
}

async function runProvisioner(
  provisioner: string,
  bin: string,
  source: string,
  check: boolean,
  signal: AbortSignal,
) {
  await promisify(execFile)(
    "pwsh.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-File",
      provisioner,
      "-SourceBin",
      source,
      "-EngineBin",
      bin,
      ...(check ? ["-Check"] : []),
    ],
    { windowsHide: true, signal },
  );
}

/** Reviewed inventory includes empty directories, slash-normalized names and every file digest. */
export async function ownedBinFingerprint(bin: string) {
  await assertPrivateTree(bin);
  const entries: [string, string | null][] = [];
  async function walk(dir: string) {
    for (const name of (await readdir(dir)).sort()) {
      const path = join(dir, name),
        key = relative(bin, path).split(sep).join("/");
      if ((await lstat(path)).isDirectory()) {
        entries.push([key, null]);
        await walk(path);
      } else entries.push([key, await sha(path)]);
    }
  }
  await walk(bin);
  return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

async function prepareProfile(spec: OwnedOsEngineSpec, signal: AbortSignal) {
  const root = spec.profileRoot,
    bin = join(root, "bin");
  const marker = join(root, "owned-attempt.json"),
    lock = join(root, "owned-rotation.json");
  if (
    await lstat(lock).then(
      () => true,
      (error) => {
        if (!missing(error)) throw error;
        return false;
      },
    )
  )
    throw Error("Interrupted profile rotation requires operator reconciliation");
  const prior = await readFile(marker, "utf8").catch((error) => {
    if (!missing(error)) throw error;
    return null;
  });
  if (prior === null || !spec.reprovision) {
    if (spec.controllerId) await resources(bin, spec.resourceSourceBin ?? bin, true, signal);
    if (spec.reprovision && (await ownedBinFingerprint(bin)) !== spec.reprovision.readyBinSha256)
      throw Error("First launch profile inventory mismatch");
    return;
  }
  const record = z
    .object({
      version: z.literal(2),
      attempt: z.uuid(),
      controllerId: z.string(),
      port: z.number(),
      exeSha256: digest,
      dllSha256: digest,
      mode: modeSchema,
    })
    .parse(JSON.parse(prior));
  if (
    !spec.controllerId ||
    record.controllerId !== spec.controllerId ||
    record.port !== spec.port ||
    record.exeSha256 !== spec.exeSha256 ||
    record.dllSha256 !== spec.dllSha256 ||
    record.mode !== spec.mode
  )
    throw Error("Spent profile belongs to a different controller, mode, port or engine");
  const template = await realpath(spec.reprovision.templateBin);
  const outside = (a: string, b: string) => {
    const r = relative(a, b);
    return isAbsolute(r) || r === ".." || r.startsWith(".." + sep);
  };
  if (!outside(root, template) || !outside(template, root))
    throw Error("Recovery requires a separate clean template");
  await assertPrivateTree(template);
  if ((await readdir(join(template, "Engine"))).length)
    throw Error("Recovery template contains prior Engine settings");
  await checkHostFree(spec, join(bin, "OsEngine.exe"), signal);
  // Stage before changing any live path. The parent archive and frozen evidence remain in place.
  const staging = await mkdtemp(join(root, "owned-stage-")),
    next = join(staging, "bin");
  let rotating = false;
  try {
    await cp(template, next, { recursive: true, force: false, errorOnExist: true });
    await resources(next, spec.resourceSourceBin ?? template, false, signal);
    if (
      (await ownedBinFingerprint(next)) !== spec.reprovision.readyBinSha256 ||
      (await sha(join(next, "OsEngine.exe"))) !== spec.exeSha256 ||
      (await sha(join(next, "OsEngine.dll"))) !== spec.dllSha256
    )
      throw Error("Fresh profile inventory or engine pin mismatch");
    for (const dir of ["Engine", "Data", "Custom/Robots"]) {
      if (!(await lstat(join(next, dir))).isDirectory()) throw Error("Fresh profile directory missing");
    }
    signal.throwIfAborted();
    // Once rotation begins a crash deliberately leaves this exclusive sentinel in place.
    await writeFile(lock, JSON.stringify({ controllerId: spec.controllerId, retired: record.attempt }), {
      flag: "wx",
    });
    rotating = true;
    if ((await readFile(marker, "utf8")) !== prior) throw Error("Spent profile claim changed during staging");
    await checkHostFree(spec, join(bin, "OsEngine.exe"), signal);
    const retired = join(root, "owned-retired-" + record.attempt);
    await mkdir(retired);
    for (const name of ["bin", "user", "owned-ready.json", "owned-closed.json", "owned-attempt.json"]) {
      try {
        await rename(join(root, name), join(retired, name));
      } catch (error) {
        if (!missing(error) || ["bin", "owned-attempt.json"].includes(name)) throw error;
      }
    }
    await rename(next, bin);
    await rmdir(staging);
    await unlink(lock);
  } catch (error) {
    // Only an unpublished directory exclusively created by mkdtemp is disposable.
    if (!rotating && /^owned-stage-[a-zA-Z0-9]+$/.test(relative(root, await realpath(staging))))
      await rm(staging, { recursive: true });
    throw error;
  }
}

async function describeService(
  spec: OwnedOsEngineSpec,
  signal: AbortSignal,
  use: (session: OwnedOsEngineSession) => Promise<void>,
): Promise<LocalWorker> {
  if (process.platform !== "win32") throw Error("Owned OsEngine requires Windows Job Objects");
  spec = specSchema.parse(spec);
  signal.throwIfAborted();
  const root = spec.profileRoot,
    bin = join(root, "bin"),
    engine = join(bin, "Engine"),
    exe = join(bin, "OsEngine.exe"),
    dll = join(bin, "OsEngine.dll");
  if (relative(resolve(root), await realpath(root)) !== "")
    throw Error("Owned profile root must be canonical");
  await assertPrivateTree(bin);
  await prepareProfile(spec, signal);
  if ((await sha(exe)) !== spec.exeSha256 || (await sha(dll)) !== spec.dllSha256)
    throw Error("Owned OsEngine executable or DLL pin mismatch");
  const data = await realpath(join(bin, "Data")),
    robots = await realpath(join(bin, "Custom", "Robots"));
  const dotnet = await realpath(join(spec.dotnetRoot, "dotnet.exe"));
  if ((await readdir(engine)).length !== 0)
    throw Error("Owned profile requires a fresh empty Engine directory");
  const systemRoot = absolutePath.parse(process.env.SystemRoot);
  await checkHostFree(spec, exe, signal);
  const attempt = randomUUID(),
    marker = join(root, "owned-attempt.json");
  const record = {
    version: spec.controllerId ? 2 : 1,
    ...(spec.controllerId ? { controllerId: spec.controllerId } : {}),
    attempt,
    port: spec.port,
    mode: spec.mode,
    exeSha256: spec.exeSha256,
    dllSha256: spec.dllSha256,
  };
  signal.throwIfAborted();
  await writeFile(marker, JSON.stringify(record), { flag: "wx" });
  const key = randomBytes(32).toString("hex");
  await writeFile(
    join(engine, "McpSettings.txt"),
    [String(spec.port), key, "True", "False", "127.0.0.1|any;::1|any", ""].join("\r\n"),
    { flag: "wx" },
  );
  const privateHome = join(root, "user");
  await mkdir(privateHome);
  const temp = join(privateHome, "Temp"),
    roaming = join(privateHome, "AppData", "Roaming"),
    local = join(privateHome, "AppData", "Local");
  await Promise.all([temp, roaming, local].map((path) => mkdir(path, { recursive: true })));
  const childEnv = {
    SystemRoot: systemRoot,
    WINDIR: systemRoot,
    PATH: join(systemRoot, "System32"),
    DOTNET_ROOT: spec.dotnetRoot,
    DOTNET_ROOT_X64: spec.dotnetRoot,
    DOTNET_CLI_HOME: privateHome,
    TEMP: temp,
    TMP: temp,
    USERPROFILE: privateHome,
    APPDATA: roaming,
    LOCALAPPDATA: local,
  };
  const env = {
    OSENGINE_MCP_PORT: String(spec.port),
    OSENGINE_MCP_API_KEY: key,
    OSENGINE_TESTER_ISOLATED: "1",
    OSENGINE_BINARY_FILE: dll,
    OSENGINE_LOCAL_DATA_DIR: data,
    OSENGINE_GENERATED_DIR: robots,
    OSENGINE_STRATEGY_DIR: robots,
    OSENGINE_DOTNET_EXE: dotnet,
    OSENGINE_OPTIMIZER_THREADS: "1",
  };
  return {
    pythonExecutable: spec.pythonExecutable,
    executable: exe,
    compilerExecutable: dotnet,
    args: [spec.mode === "IsTester" ? "-tester" : "-optimizer"],
    cwd: bin,
    childEnv,
    imagePins: [
      { path: exe, sha256: spec.exeSha256 },
      { path: dll, sha256: spec.dllSha256 },
    ],
    onServiceClosed: async (jobEmpty) => {
      await writeFile(
        join(root, "owned-closed.json"),
        JSON.stringify({ ...record, jobEmpty, closedAt: new Date().toISOString() }),
        { flag: "wx" },
      );
    },
    service: async (members, lifetime, compile) => {
      const active = AbortSignal.any([signal, lifetime]);
      const startup = AbortSignal.any([active, AbortSignal.timeout(spec.startupTimeoutMs)]);
      let initial: Attestation;
      for (;;) {
        startup.throwIfAborted();
        try {
          initial = await inspectTerminal(key, spec.port, members, spec.mode, startup, true);
          break;
        } catch (error) {
          // Retry only absence during GUI startup. A responding foreign/busy service is terminal.
          if (
            !(
              (error as { cause?: { code?: string } }).cause?.code === "ECONNREFUSED" ||
              (error as { cause?: { errors?: { code?: string }[] } }).cause?.errors?.every(
                (e) => e.code === "ECONNREFUSED",
              )
            )
          )
            throw error;
          await sleep(120, undefined, { signal: startup });
        }
      }
      await writeFile(join(root, "owned-ready.json"), JSON.stringify({ ...record, ...initial }), {
        flag: "wx",
      });
      await use({
        ...initial,
        env,
        signal: active,
        compile,
        verifyTerminal: (status, expected) => verifyTerminal(status, spec.port, members, expected, active),
        attest: (expected) => inspectTerminal(key, spec.port, members, expected, active, false),
      });
      active.throwIfAborted();
    },
  };
}

export async function withOwnedOsEngine<T>(
  spec: OwnedOsEngineSpec,
  limits: z.infer<typeof localWorkerLimits>,
  deadline: number,
  signal: AbortSignal,
  use: (session: OwnedOsEngineSession) => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now() || deadline - Date.now() > 2_147_000_000)
    throw Error("Invalid owned service deadline");
  const active = AbortSignal.any([signal, AbortSignal.timeout(deadline - Date.now())]);
  let result!: T;
  const worker = await describeService(spec, active, async (session) => {
    result = await use(session);
  });
  await runLocalWorker(worker, limits, deadline, active);
  return result;
}

export function ownedOsEngineArcExecutor(
  describe: (job: ArcJob) => Promise<OwnedOsEngineSpec>,
  execute: (job: ArcJob, session: OwnedOsEngineSession) => Promise<ArcExecutionResult>,
) {
  const results = new WeakMap<ArcJob, ArcExecutionResult>();
  return isolatedArcExecutor(
    async (job) =>
      describeService(await describe(job), job.signal ?? new AbortController().signal, async (session) => {
        results.set(job, await execute({ ...job, signal: session.signal }, session));
      }),
    async (job) => {
      const result = results.get(job);
      if (!result) throw Error("No completed owned service result");
      results.delete(job);
      return result;
    },
  );
}
