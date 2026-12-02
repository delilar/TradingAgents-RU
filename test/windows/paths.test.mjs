// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// File system paths on Windows: a home directory and a working directory with spaces and Cyrillic,
// a question in Cyrillic on the command line, and what the app leaves in its home.

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ANSWER, fixture, run, startStub, stubEnv } from "./helpers/stub.mjs";

const QUESTION = "Привет, скажи smoke answer";
const SESSION_FILE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/;

test("paths: a home and a cwd with spaces and Cyrillic work end to end", async (t) => {
  const fx = fixture();
  const stub = await startStub();
  t.after(async () => {
    await stub.close();
    fx.cleanup();
  });
  assert.match(fx.home, /Тест папка/);
  assert.match(fx.cwd, /рабочий каталог/);

  const asked = await run(["-p", QUESTION], { env: stubEnv(fx, stub.port), cwd: fx.cwd });
  assert.equal(asked.code, 0, asked.stderr);
  assert.ok(asked.stdout.includes(ANSWER), asked.stdout);

  // What a headless run creates in its home, fixed so a new entry is a deliberate change.
  assert.deepEqual(readdirSync(fx.home).sort(), ["sessions"]);
  const saved = readdirSync(join(fx.home, "sessions")).sort();
  assert.equal(saved.length, 1, `sessions/: ${saved.join(", ")}`);
  assert.match(saved[0], SESSION_FILE);
  // The question reached the session file as it was typed on the command line.
  const entries = readFileSync(join(fx.home, "sessions", saved[0]), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line));
  assert.equal(entries[0].kind, "session");
  const started = entries.find((entry) => entry.envelope?.event?.type === "turn.started");
  assert.equal(started?.envelope.event.question, QUESTION);
  const completed = entries.find((entry) => entry.envelope?.event?.type === "turn.completed");
  assert.equal(completed?.envelope.event.answer, ANSWER);
  // Nothing was written into the working directory.
  assert.deepEqual(readdirSync(fx.cwd), []);

  const listed = await run(["sessions"], { env: stubEnv(fx, stub.port), cwd: fx.cwd });
  assert.equal(listed.code, 0, listed.stderr);
  assert.ok(listed.stdout.includes(saved[0].slice(0, -".jsonl".length)), listed.stdout);
  assert.ok(listed.stdout.includes(QUESTION), listed.stdout);
});

test("paths: a relative TRADINGAGENTS_HOME is refused before anything runs", async (t) => {
  const fx = fixture();
  const stub = await startStub();
  t.after(async () => {
    await stub.close();
    fx.cleanup();
  });
  const env = stubEnv(fx, stub.port);
  env.TRADINGAGENTS_HOME = "относительный/путь";
  const { code, stderr } = await run(["-p", "Say the smoke answer."], { env, cwd: fx.cwd });
  assert.equal(code, 1);
  assert.match(stderr, /absolute/i);
  assert.equal(statSync(fx.home).isDirectory(), true);
});
