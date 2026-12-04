// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
//
// Black-box helpers for the Windows tests: an OpenAI-compatible stub server (the one scripts/smoke.sh
// starts, as a module) and a runner for `node dist/cli/main.js`. Nothing here runs on import.

import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** The built CLI, relative to this file: test/windows/helpers/ -> repo root. */
export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const CLI = join(ROOT, "dist", "cli", "main.js");
/** What the stub answers to every question. */
export const ANSWER = "The smoke answer.";
/** Cold start of the CLI is about 3 s (Node + ESM + 200 packages); a run that takes longer is stuck. */
export const RUN_TIMEOUT_MS = 90_000;

/** The server scripts/smoke.sh starts: every chat request is answered with `ANSWER`, streamed. */
export async function startStub() {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        return res.end(JSON.stringify({ object: "list", data: [{ id: "stub", object: "model" }] }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      const reply = (chunk) =>
        res.write(
          `data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 0, model: "stub", ...chunk })}\n\n`,
        );
      reply({ choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: null }] });
      reply({
        choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  return {
    port: server.address().port,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/**
 * A throwaway directory tree with the names Windows users actually have: spaces and Cyrillic in the
 * home directory and in the working directory, plus an empty profile directory for `USERPROFILE`.
 * The real profile is not used because the app reads `~/.agents/skills` from it, and a non-empty one
 * makes the stub model fail on a full context.
 */
export function fixture(prefix = "ta-win-") {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const home = join(base, "Тест папка", "домашний каталог");
  const cwd = join(base, "рабочий каталог");
  const userProfile = join(base, "userprofile");
  for (const dir of [home, cwd, userProfile]) mkdirSync(dir, { recursive: true });
  return { base, home, cwd, userProfile, cleanup: () => rmSync(base, { recursive: true, force: true }) };
}

/** The environment the CLI runs with: `TRADINGAGENTS_HOME` and the stub, and nothing of this user's. */
export function stubEnv({ home, userProfile }, port, extra = {}) {
  return {
    ...process.env,
    TINKOFF_API_TOKEN: undefined,
    USERPROFILE: userProfile.replace(/\\/g, "/"),
    TRADINGAGENTS_HOME: home,
    TRADINGAGENTS_BASE_URL: `http://127.0.0.1:${port}/v1`,
    TRADINGAGENTS_MODEL: "stub",
    TRADINGAGENTS_SYNC: "off",
    TRADINGAGENTS_NO_UPDATE_CHECK: "1",
    ...extra,
  };
}

/** Run the CLI once and collect everything it printed. A run past `timeout` is killed (code null). */
export function run(args, { env, cwd, timeout = RUN_TIMEOUT_MS, stdin = "ignore" }) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env, cwd, stdio: [stdin, "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.setEncoding("utf8").on("data", (text) => (stdout += text));
    child.stderr.setEncoding("utf8").on("data", (text) => (stderr += text));
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, timeout);
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut, pid: child.pid });
    });
  });
}

/** Every process Windows knows about, with its parent and command line (empty when not readable). */
export async function listProcesses() {
  const command =
    "@(Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress)";
  const { stdout } = await new Promise((resolve, reject) => {
    const child = spawn("powershell", ["-NoProfile", "-Command", command], {
      stdio: ["ignore", "pipe", "inherit"],
    });
    let text = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (text += chunk));
    child.on("error", reject);
    child.on("close", (code) =>
      code === 0 ? resolve({ stdout: text }) : reject(new Error(`powershell exit ${code}`)),
    );
  });
  return JSON.parse(stdout.replace(/^\uFEFF/, "")).map((p) => ({
    pid: p.ProcessId,
    parentPid: p.ParentProcessId,
    name: p.Name,
    commandLine: (p.CommandLine ?? "").replace(/\\/g, "/"),
  }));
}

/**
 * The node and clip processes a run may have left behind: one with the run's temporary directory in
 * its command line, or a child of the CLI that outlived it (it keeps the dead parent's id). The CLI's
 * own command line names only its script (the home travels in the environment), so it cannot be told
 * from other runs'.
 */
export function stranded(processes, { base, pid }) {
  return processes
    .filter((p) => /^(node|clip)\.exe$/i.test(p.name))
    .filter((p) => p.commandLine.includes(base.replace(/\\/g, "/")) || p.parentPid === pid)
    .map((p) => `${p.name} pid=${p.pid} parent=${p.parentPid} ${p.commandLine}`);
}
