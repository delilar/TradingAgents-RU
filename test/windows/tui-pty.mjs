// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
//
// The terminal UI (TZ 4.5) needs a real terminal, which node:test cannot give it: its stdin and stdout
// are pipes, and under pipes the app exits 2 ("needs a terminal") before a session starts. So this is
// not a *.test.mjs. Run it inside a terminal, or anything that gives the process a PTY:
//
//   node test/windows/tui-pty.mjs
//
// then type into the app what each scenario prints. The script checks the exit code and what the app
// saved in its home, and exits 1 when anything is off. The home and the profile are throwaway
// directories with spaces and Cyrillic, the model is the local stub (see helpers/stub.mjs).

import { spawn } from "node:child_process";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ANSWER, CLI, fixture, listProcesses, startStub, stranded, stubEnv } from "./helpers/stub.mjs";

const TEXT = "Привет, мир";
const DRAFT = "черновик";

if (!process.stdin.isTTY || !process.stdout.isTTY) {
  console.error("needs a real terminal: run this inside a terminal or a PTY, not under node --test");
  process.exit(2);
}

const fx = fixture("ta-tui-");
const stub = await startStub();
const env = stubEnv(fx, stub.port);
// The stub's window is named in the config, as a real server's would be: with the 32,768 tokens assumed
// for an unknown one, the TUI's request (the ask-the-user tool included, unlike -p) does not fit, and
// every question ends with "needs more context than the model has".
writeFileSync(
  join(fx.home, "config.json"),
  JSON.stringify({
    tinvestSetup: "public",
    model: "openai-compatible/stub",
    providers: {
      "openai-compatible": { baseURL: `http://127.0.0.1:${stub.port}/v1`, contextWindow: 200_000 },
    },
  }),
);
delete env.TRADINGAGENTS_BASE_URL;
delete env.TRADINGAGENTS_MODEL;
const failures = [];

/** Start the app on this terminal and wait until it leaves; `timeout` ends a session that does not. */
function session(instructions) {
  console.log(`\n=== ${instructions.title} ===\n${instructions.steps}\n`);
  const started = Date.now();
  const child = spawn(process.execPath, [CLI], { env, cwd: fx.cwd, stdio: "inherit" });
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      console.log("\n!!! the app did not exit within 5 minutes; killing it");
      child.kill();
    }, 300_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, ms: Date.now() - started, pid: child.pid });
    });
  });
}

function check(name, condition, detail = "") {
  const ok = Boolean(condition);
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? ` (${detail})` : ""}`);
  if (!ok) failures.push(name);
}

function savedSessions() {
  const dir = join(fx.home, "sessions");
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => ({
      name,
      events: readFileSync(join(dir, name), "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line).envelope?.event),
    }));
}

const first = await session({
  title: "Scenario A: a question in Cyrillic, then /exit",
  steps: `Type exactly:  ${TEXT}\nthen press Enter, wait for "${ANSWER}", then type  /exit  and press Enter.`,
});
const firstSessions = savedSessions();
check(
  "A: the app exited with code 0 after /exit",
  first.code === 0,
  `code ${first.code} after ${Math.round(first.ms / 1000)} s`,
);
check("A: one session was saved in the Cyrillic home", firstSessions.length === 1, `${firstSessions.length}`);
const asked = firstSessions[0]?.events.find((e) => e?.type === "turn.started");
check(
  "A: the typed Cyrillic text reached the session intact",
  asked?.question === TEXT,
  JSON.stringify(asked?.question),
);
const answered = firstSessions[0]?.events.find((e) => e?.type === "turn.completed");
check(
  "A: the stub's answer is in the session",
  answered?.answer === ANSWER,
  JSON.stringify(answered?.answer),
);
const history = readFileSync(join(fx.home, "history.jsonl"), "utf8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => JSON.parse(line));
check(
  "A: the typed Cyrillic text reached history.jsonl intact",
  history.includes(TEXT),
  JSON.stringify(history),
);

const second = await session({
  title: "Scenario B: Ctrl+C with text typed clears the line and keeps the app",
  steps: `Type exactly:  ${DRAFT}\nDo NOT press Enter. Press Ctrl+C: the line must clear and the app must stay. Then type  /exit  and press Enter.`,
});
const secondSessions = savedSessions().filter((s) => !firstSessions.some((f) => f.name === s.name));
check(
  "B: the app was still running after Ctrl+C and exited with code 0 after /exit",
  second.code === 0,
  `code ${second.code} after ${Math.round(second.ms / 1000)} s`,
);
// Ctrl+C cleared the line: "/exit" was a command of its own. Had the text stayed, "черновик/exit" would
// have gone to the model as a question and the app would have waited for the next command until killed.
check(
  "B: nothing was submitted in the second session",
  secondSessions.length === 1 && !secondSessions[0].events.some((e) => e?.type === "turn.started"),
  `${secondSessions.map((s) => s.events.filter((e) => e?.type === "turn.started").length).join(",")} questions`,
);

// A child that does not follow its parent at once shows within this second.
await new Promise((resolve) => setTimeout(resolve, 1000));
const left = stranded(await listProcesses(), { base: fx.base, pid: second.pid });
check("no node or clip process of these sessions is left behind", left.length === 0, left.join(" | "));

await stub.close();
fx.cleanup();
console.log(
  failures.length ? `\n${failures.length} check(s) failed: ${failures.join("; ")}` : "\nall checks passed",
);
process.exit(failures.length ? 1 : 0);
