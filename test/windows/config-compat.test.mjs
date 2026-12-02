// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
// An existing config.json written on Windows (CRLF line endings, Notepad style) with a field this
// version does not know must load, and must keep that field when the app rewrites the file.

import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ANSWER, fixture, run, startStub, stubEnv } from "./helpers/stub.mjs";

for (const eol of ["\r\n", "\n"]) {
  const label = eol === "\r\n" ? "CRLF" : "LF";

  test(`config: an existing ${label} config.json with an unknown field loads and keeps it`, async (t) => {
    const fx = fixture();
    const stub = await startStub();
    t.after(async () => {
      await stub.close();
      fx.cleanup();
    });
    // The model comes from the file alone: the environment names neither server nor model.
    const env = stubEnv(fx, stub.port);
    delete env.TRADINGAGENTS_BASE_URL;
    delete env.TRADINGAGENTS_MODEL;
    const config = {
      model: "openai-compatible/stub",
      providers: {
        "openai-compatible": { baseURL: `http://127.0.0.1:${stub.port}/v1`, contextWindow: 128_000 },
      },
      sync: "off",
      futureField: { x: 1 },
    };
    const text = `${JSON.stringify(config, null, 2).replace(/\n/g, eol)}${eol}`;
    const path = join(fx.home, "config.json");
    writeFileSync(path, text);
    assert.ok(readFileSync(path, "utf8").includes(eol), "fixture was not written with the line endings");

    const asked = await run(["-p", "Say the smoke answer."], { env, cwd: fx.cwd });
    assert.equal(asked.code, 0, asked.stderr);
    assert.ok(asked.stdout.includes(ANSWER), asked.stdout);
    // No warning about the context window: the file's value was read.
    assert.doesNotMatch(asked.stderr, /context window is unknown/);
    // Nothing complains about the unknown field.
    assert.doesNotMatch(asked.stderr, /futureField/);

    const after = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(after.futureField, { x: 1 });
    t.diagnostic(
      `config.json was ${readFileSync(path, "utf8") === text ? "left as written" : "rewritten"} by -p`,
    );

    // A setting changed through the CLI rewrites the file: everything else, the unknown field included, stays.
    const synced = await run(["sync", "off"], { env, cwd: fx.cwd });
    assert.equal(synced.code, 0, synced.stderr);
    const rewritten = JSON.parse(readFileSync(path, "utf8"));
    assert.deepEqual(rewritten, config);
  });
}
