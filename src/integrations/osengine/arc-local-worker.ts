// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";

export const localWorkerLimits = z.strictObject({
  machineCpuPercent: z.number().int().min(1).max(100),
  committedMemoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
/** Only trusted local adapters supply executables and paths, never ARC plan payloads. */
export interface OwnedMember {
  pid: number;
  startedMs: number;
}

export interface LocalWorker {
  /** Only host code supplies the callback. The service and replacements remain in the kernel job. */
  service?: (members: () => readonly OwnedMember[], signal: AbortSignal) => Promise<void>;
  onServiceClosed?: (jobEmpty: boolean) => Promise<void>;
  childEnv?: Record<string, string>;
  /** Keep verified native image files readable but non-writable until job closure. */
  imagePins?: readonly { path: string; sha256: string }[];
  pythonExecutable: string;
  executable: string;
  args: readonly string[];
  cwd: string;
}

// Inline for dist-only packaging. No pip packages. Join a non-inheritable,
// kill-on-close job BEFORE starting any worker threads or untrusted child code.
const supervisor = `
import ctypes as c, os, subprocess, sys, threading, time, json
from ctypes import wintypes as w

def kernel(name, result, *params):
    fn = getattr(dll, name)
    fn.argtypes, fn.restype = params, result
    return fn

def checked(value):
    if not value:
        raise c.WinError(c.get_last_error())
    return value

class Basic(c.Structure):
    _fields_ = [('processTime', c.c_longlong), ('jobTime', c.c_longlong),
                ('flags', w.DWORD), ('minSet', c.c_size_t), ('maxSet', c.c_size_t),
                ('active', w.DWORD), ('affinity', c.c_size_t), ('priority', w.DWORD),
                ('scheduling', w.DWORD)]

class Extended(c.Structure):
    _fields_ = [('basic', Basic), ('ioCounters', c.c_ulonglong * 6),
                ('processMemory', c.c_size_t), ('jobMemory', c.c_size_t),
                ('peakProcess', c.c_size_t), ('peakJob', c.c_size_t)]

class Rate(c.Structure):
    _fields_ = [('flags', w.DWORD), ('rate', w.DWORD)]

def image_members(job, executable):
    query = kernel('QueryInformationJobObject', w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD, c.c_void_p)
    # Admission fails closed if a dedicated service exceeds this bounded PID list.
    class Pids(c.Structure):
        _fields_ = [('assigned', w.DWORD), ('count', w.DWORD), ('ids', c.c_size_t * 128)]
    info = Pids()
    checked(query(job, 3, c.byref(info), c.sizeof(info), None))
    members = []
    for pid in info.ids[:info.count]:
        handle = kernel('OpenProcess', w.HANDLE, w.DWORD, w.BOOL, w.DWORD)(0x1000, False, pid)
        if not handle:
            continue
        try:
            size = w.DWORD(32768)
            path = c.create_unicode_buffer(size.value)
            inside = w.BOOL()
            checked(kernel('IsProcessInJob', w.BOOL, w.HANDLE, w.HANDLE, c.POINTER(w.BOOL))(handle, job, c.byref(inside)))
            if not inside.value or not kernel('QueryFullProcessImageNameW', w.BOOL, w.HANDLE, w.DWORD,
                    w.LPWSTR, c.POINTER(w.DWORD))(handle, 0, path, c.byref(size)):
                continue
            if os.path.normcase(path.value) != os.path.normcase(executable):
                continue
            times = [c.c_ulonglong() for _ in range(4)]
            checked(kernel('GetProcessTimes', w.BOOL, w.HANDLE, *([c.c_void_p] * 4))(
                handle, *[c.byref(t) for t in times]))
            members.append(dict(pid=pid, startedMs=(times[0].value - 116444736000000000) // 10000))
        finally:
            kernel('CloseHandle', w.BOOL, w.HANDLE)(handle)
    return info.count, members

def run():
    spec = json.loads(sys.stdin.buffer.readline())
    job = checked(kernel('CreateJobObjectW', w.HANDLE, c.c_void_p, w.LPCWSTR)(None, None))
    setInfo = kernel('SetInformationJobObject', w.BOOL, w.HANDLE, c.c_int, c.c_void_p, w.DWORD)
    limits = Extended()
    limits.basic.flags = 0x2000 | 0x200  # KILL_ON_JOB_CLOSE | JOB_MEMORY
    limits.jobMemory = spec['committedMemoryBytes']
    if limits.jobMemory != spec['committedMemoryBytes']:
        raise ValueError('memory quota outside host address range')
    checked(setInfo(job, 9, c.byref(limits), c.sizeof(limits)))
    rate = Rate(1 | 4, spec['machineCpuPercent'] * 100)  # ENABLE | HARD_CAP
    checked(setInfo(job, 15, c.byref(rate), c.sizeof(rate)))
    assign = kernel('AssignProcessToJobObject', w.BOOL, w.HANDLE, w.HANDLE)
    if not spec['service']:
        checked(assign(job, w.HANDLE(-1)))
    stopping = threading.Event()
    def parent_closed():
        command = os.read(0, 1)
        if spec['service'] and command == b'S':
            stopping.set()
        else:
            os._exit(125)
    threading.Thread(target=parent_closed, daemon=True).start()
    seconds = (spec['deadline'] - time.time() * 1000) / 1000
    if seconds <= 0:
        return 124
    # Process creation can itself block. Keep the cutoff active through that call.
    watchdog = threading.Timer(seconds, os._exit, args=(124,))
    watchdog.daemon = True
    watchdog.start()
    startup = subprocess.STARTUPINFO()
    startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    startup.wShowWindow = subprocess.SW_HIDE
    io = dict(cwd=spec['cwd'], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
              close_fds=True, startupinfo=startup, env=spec.get('childEnv'))
    if spec['service']:
        import hashlib, msvcrt
        pin_files = []
        for pin in spec.get('imagePins', []):
            handle = kernel('CreateFileW', w.HANDLE, w.LPCWSTR, w.DWORD, w.DWORD, c.c_void_p,
                            w.DWORD, w.DWORD, w.HANDLE)(pin['path'], 0x80000000, 1, None, 3, 0, None)
            if handle == w.HANDLE(-1).value:
                raise c.WinError(c.get_last_error())
            file = os.fdopen(msvcrt.open_osfhandle(handle, os.O_RDONLY | os.O_BINARY), 'rb')
            pin_files.append(file)
            digest = hashlib.sha256()
            for block in iter(lambda: file.read(1048576), b''):
                digest.update(block)
            if digest.hexdigest() != pin['sha256']:
                raise ValueError('Pinned native image changed before launch')
        # A trusted Python gate reads one command ONLY after kernel assignment.
        # EOF on guardian death before assignment lets this child exit without ever starting the service.
        gate = """import json, subprocess, sys
line = sys.stdin.buffer.readline()
if line:
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = subprocess.SW_HIDE
    subprocess.Popen(json.loads(line), stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                     stderr=subprocess.DEVNULL, close_fds=True, startupinfo=si)
"""
        gate_process = subprocess.Popen([sys.executable, '-I', '-S', '-c', gate], stdin=subprocess.PIPE, **io)
        try:
            checked(assign(job, gate_process._handle))
            if not stopping.is_set():
                gate_process.stdin.write(json.dumps([spec['executable'], *spec['args']]).encode() + bytes([10]))
        finally:
            gate_process.stdin.close()
        last_emit = 0
        previous = None
        while not stopping.is_set():
            count, members = image_members(job, spec['executable'])
            if count == 0:
                raise RuntimeError('Owned service process tree exited')
            if members != previous or time.monotonic() - last_emit > 0.4:
                last_emit = time.monotonic()
                print(json.dumps(members), flush=True)
                previous = members
            stopping.wait(0.075)
        checked(kernel('TerminateJobObject', w.BOOL, w.HANDLE, w.UINT)(job, 0))
        while image_members(job, spec['executable'])[0]:
            time.sleep(0.01)
        print(json.dumps({'jobEmpty': True}), flush=True)
        return 0
    child = subprocess.Popen([spec['executable'], *spec['args']], stdin=subprocess.DEVNULL, **io)
    try:
        remaining = (spec['deadline'] - time.time() * 1000) / 1000
        return child.wait(timeout=remaining) if remaining > 0 else 124
    except subprocess.TimeoutExpired:
        return 124

dll = c.WinDLL('kernel32', use_last_error=True)
try:
    code = run()
except Exception as exc:
    print(str(exc), file=sys.stderr, flush=True)
    code = 125
os._exit(code if 0 <= code <= 255 else 1)
`;

export async function runLocalWorker(
  worker: LocalWorker,
  limits: z.infer<typeof localWorkerLimits>,
  deadline: number,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (process.platform !== "win32") throw Error("Windows Job Object worker unavailable on this host");
  const quotas = localWorkerLimits.parse(limits);
  if (![worker.executable, worker.pythonExecutable, worker.cwd].every((p) => isAbsolute(p)))
    throw Error("Worker requires absolute trusted host paths");
  if (!Number.isSafeInteger(deadline) || deadline <= Date.now())
    throw Error("Worker deadline expired or unavailable");
  await new Promise<void>((resolve, reject) => {
    const child = spawn(worker.pythonExecutable, ["-I", "-S", "-u", "-c", supervisor], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    let diagnostic = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      diagnostic = (diagnostic + data).slice(-2000);
    });
    const lifetime = new AbortController();
    let stopping = false;
    let fallback: NodeJS.Timeout | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      if (!worker.service) {
        child.kill("SIGKILL");
        return;
      }
      child.stdin.end("S");
      fallback = setTimeout(() => child.kill("SIGKILL"), 1500);
    };
    const untilDeadline = () => {
      const wait = deadline - Date.now();
      if (wait <= 0) {
        stop();
        return;
      }
      timer = setTimeout(untilDeadline, Math.min(wait, 2_147_000_000));
    };
    let timer: NodeJS.Timeout | undefined;
    untilDeadline();
    signal.addEventListener("abort", stop, { once: true });
    let members: OwnedMember[] = [];
    let updatedAt = 0;
    let jobEmpty = false;
    let started = false;
    let completed = false;
    let failure: unknown;
    const snapshots = createInterface({ input: child.stdout });
    snapshots.on("line", (line) => {
      try {
        const payload: unknown = JSON.parse(line);
        if (z.object({ jobEmpty: z.literal(true) }).safeParse(payload).success) {
          jobEmpty = true;
          return;
        }
        members = z
          .array(z.object({ pid: z.number().int().positive(), startedMs: z.number().int().positive() }))
          .parse(payload);
        updatedAt = performance.now();
        if (!started && worker.service && members.length > 0) {
          started = true;
          void worker
            .service(
              () => (performance.now() - updatedAt < 1500 ? members : []),
              AbortSignal.any([signal, lifetime.signal]),
            )
            .then(() => {
              completed = true;
              stop();
            })
            .catch((error: unknown) => {
              failure = error;
              stop();
            });
        }
      } catch (error) {
        failure = error;
        stop();
      }
    });
    child.once("error", (error) => {
      failure = error;
    });
    child.once("close", async (code) => {
      clearTimeout(timer);
      clearTimeout(fallback);
      lifetime.abort(Error("Owned worker closed"));
      signal.removeEventListener("abort", stop);
      if (worker.onServiceClosed) {
        try {
          await worker.onServiceClosed(jobEmpty);
        } catch (error) {
          reject(error);
          return;
        }
      }
      if (signal.aborted) reject(signal.reason);
      else if (failure !== undefined) reject(failure);
      else if (code === 0 && (!worker.service || (completed && jobEmpty))) resolve();
      else reject(Error(`Windows worker exited ${code ?? "without status"}: ${diagnostic.trim()}`));
    });
    child.stdin.on("error", () => {});
    child.stdin.write(
      `${JSON.stringify({ ...worker, service: Boolean(worker.service), ...quotas, deadline })}\n`,
    );
    if (signal.aborted) stop();
  });
}
