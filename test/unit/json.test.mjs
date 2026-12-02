// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parseJson } from "../../dist/config/json.js";
import { resolvePaths } from "../../dist/config/paths.js";
import { loadSettings } from "../../dist/config/settings.js";

test("parseJson tolerates a UTF-8 BOM before the text", () => {
  assert.deepEqual(parseJson('\uFEFF{"model": "openai/gpt-4o"}'), { model: "openai/gpt-4o" });
});

test("parseJson is otherwise as it was", () => {
  assert.deepEqual(parseJson('{"a": 1}'), { a: 1 });
  assert.deepEqual(parseJson('  {"a": 1}\n'), { a: 1 });
  assert.equal(typeof parseJson("not JSON"), "symbol");
  assert.equal(typeof parseJson(""), "symbol");
  // A BOM anywhere else is still not JSON's.
  assert.equal(typeof parseJson('{"a": 1}\uFEFF'), "symbol");
});

test("loadSettings reads a config.json saved by PowerShell 5.1 (UTF-8 with BOM)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "ta-json-"));
  try {
    const paths = {
      ...resolvePaths({}),
      config: join(dir, "config.json"),
      credentials: join(dir, "credentials.json"),
    };
    await writeFile(paths.config, `\uFEFF${JSON.stringify({ model: "openai/gpt-4o" })}\r\n`, "utf8");
    const settings = await loadSettings({}, { paths });
    // The file is read: the model it names is the choice, and nothing says the file is not JSON.
    assert.ok(!settings.problems.some((problem) => /not a JSON object/.test(problem)));
    assert.deepEqual(settings.choice, { provider: "openai", model: "gpt-4o" });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
