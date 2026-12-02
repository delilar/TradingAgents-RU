// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// The command line's contract on Windows: version, usage errors, no terminal, --json events.

import assert from "node:assert/strict";
import { test } from "node:test";
import { ANSWER, fixture, run, startStub, stubEnv } from "./helpers/stub.mjs";

test("cli: --version prints the package version and exits 0", async () => {
  const { code, stdout, stderr } = await run(["--version"], { env: process.env });
  assert.equal(code, 0, stderr);
  assert.equal(stdout.trim(), "1.0.1");
});

test("cli: an unknown flag is a usage error (exit 2, on stderr, with the usage)", async () => {
  const { code, stdout, stderr } = await run(["--bogus-flag"], { env: process.env });
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /Unknown option '--bogus-flag'/);
  assert.match(stderr, /Usage:/);
});

test("cli: without a terminal and without -p the app refuses to start (exit 2)", async () => {
  // stdin is a pipe (not a TTY) and stdout is captured: the same as running under CI or `| cat`.
  const { code, stdout, stderr } = await run([], { env: process.env, stdin: "pipe" });
  assert.equal(code, 2);
  assert.equal(stdout, "");
  assert.match(stderr, /needs a terminal/);
});

test("cli: -p --json prints one JSON event per line and exits 0", async (t) => {
  const fx = fixture();
  const stub = await startStub();
  t.after(async () => {
    await stub.close();
    fx.cleanup();
  });
  const { code, stdout, stderr } = await run(["-p", "Say the smoke answer.", "--json"], {
    env: stubEnv(fx, stub.port),
    cwd: fx.cwd,
  });
  assert.equal(code, 0, stderr);
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim() !== "");
  assert.ok(lines.length > 0, "no output");
  const events = lines.map((line) => JSON.parse(line));
  for (const event of events) {
    assert.equal(typeof event, "object");
    assert.equal(event.v, 1);
    assert.ok(typeof event.event?.type === "string", `no event type in ${JSON.stringify(event)}`);
  }
  assert.equal(events[0].event.type, "session.started");
  assert.equal(events.at(-1).event.type, "turn.completed");
  assert.equal(events.at(-1).event.answer, ANSWER);
  // The sequence numbers run 0..n-1 without a gap: nothing was lost between the lines.
  assert.deepEqual(
    events.map((event) => event.seq),
    events.map((_, index) => index),
  );
});
