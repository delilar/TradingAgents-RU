// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { z } from "zod";

export const localWorkerLimits = z.strictObject({
  machineCpuPercent: z.number().int().min(1).max(100),
  committedMemoryBytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
});
/** Only trusted local adapters supply executables and paths, never ARC plan payloads. */
export interface LocalWorker {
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
    checked(kernel('AssignProcessToJobObject', w.BOOL, w.HANDLE, w.HANDLE)(job, w.HANDLE(-1)))
    def parent_closed():
        os.read(0, 1)
        os._exit(125)
    threading.Thread(target=parent_closed, daemon=True).start()
    seconds = (spec['deadline'] - time.time() * 1000) / 1000
    if seconds <= 0:
        return 124
    # Process creation can itself block. Keep the cutoff active through that call.
    watchdog = threading.Timer(seconds, os._exit, args=(124,))
    watchdog.daemon = True
    watchdog.start()
    child = subprocess.Popen([spec['executable'], *spec['args']], cwd=spec['cwd'],
                             stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL,
                             stderr=subprocess.DEVNULL, close_fds=True)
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
      stdio: ["pipe", "ignore", "pipe"],
      windowsHide: true,
    });
    let diagnostic = "";
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      diagnostic = (diagnostic + data).slice(-2000);
    });
    // Closing the only job handle kills all descendants, including detached children.
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.once("error", reject);
    child.once("close", (code) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) reject(signal.reason);
      else if (code === 0) resolve();
      else reject(Error(`Windows worker exited ${code ?? "without status"}: ${diagnostic.trim()}`));
    });
    // A failed setup/exit also closes the control pipe; exit status is authoritative.
    child.stdin.on("error", () => {});
    child.stdin.write(`${JSON.stringify({ ...worker, ...quotas, deadline })}\n`);
  });
}
