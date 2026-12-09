// SPDX-License-Identifier: Apache-2.0
import { execFile } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { type ArcExecutionResult, type ArcJob, isolatedArcExecutor } from "./arc-core.js";
import {
  type LocalWorker,
  type localWorkerLimits,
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
  await assertPrivateTree(bin);
  if (relative(resolve(root), await realpath(root)) !== "")
    throw Error("Owned profile root must be canonical");
  if ((await sha(exe)) !== spec.exeSha256 || (await sha(dll)) !== spec.dllSha256)
    throw Error("Owned OsEngine executable or DLL pin mismatch");
  const data = await realpath(join(bin, "Data")),
    robots = await realpath(join(bin, "Custom", "Robots"));
  const dotnet = await realpath(join(spec.dotnetRoot, "dotnet.exe"));
  if ((await readdir(engine)).length !== 0)
    throw Error("Owned profile requires a fresh empty Engine directory");
  const systemRoot = absolutePath.parse(process.env.SystemRoot);
  const { stdout } = await promisify(execFile)(
    spec.pythonExecutable,
    ["-I", "-S", "-c", inspectHost, exe, String(spec.port)],
    { windowsHide: true, signal: AbortSignal.any([signal, AbortSignal.timeout(spec.startupTimeoutMs)]) },
  );
  if (stdout.trim() === "PORT_UNAVAILABLE") throw Error("Dedicated port occupied or unavailable");
  if (stdout.trim() !== "FREE") throw Error("Unknown or occupied OsEngine image");
  const attempt = randomUUID(),
    marker = join(root, "owned-attempt.json");
  const record = {
    version: 1,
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
    service: async (members, lifetime) => {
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
