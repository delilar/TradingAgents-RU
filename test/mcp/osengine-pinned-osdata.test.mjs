// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { runOptimizerExperiment } from "../../dist/integrations/osengine/optimizer.js";
import {
  readPinnedOsDataSet,
  verifyPinnedOsDataBeforeStart,
} from "../../dist/integrations/osengine/osdata.js";
import { runTesterExperiment } from "../../dist/integrations/osengine/tester.js";

test("TEST_ONLY existing pinned OsData reads exact candles offline and rechecks source and bindings at start", async (t) => {
  const fetch = t.mock.method(globalThis, "fetch", () => {
    throw Error("Native/network access attempted");
  });
  const dir = await mkdtemp(join(tmpdir(), "ta-pinned-osdata-"));
  try {
    const spec = { ticker: "FIX", from: "2001-01-01", to: "2001-03-01", timeframe: "Day" };
    const set = "Set_TA_FIX_20010101_20010301",
      data = join(dir, "Data"),
      root = join(data, set),
      folder = join(root, "FIX", "Day");
    await mkdir(folder, { recursive: true });
    const path = join(folder, "FIX.txt"),
      file = join(root, "Settings.txt");
    const rows = Array.from(
      { length: 60 },
      (_, i) =>
        new Date(Date.UTC(2001, 0, 1 + i)).toISOString().slice(0, 10).replaceAll("-", "") +
        ",000000,10,12,9,11,100,0",
    ).join("\n");
    const settings = `Off%MoexDataServer\nFIX~FIX#stock#shares#TQBR#Shares~Shares#TQBR~False~MOEX~${set}`;
    await writeFile(path, rows);
    await writeFile(file, settings);
    const dll = join(dir, "OsEngine.dll");
    await writeFile(dll, "TEST_ONLY");
    const env = { OSENGINE_TESTER_ISOLATED: "1", OSENGINE_LOCAL_DATA_DIR: data, OSENGINE_BINARY_FILE: dll };
    const pin = { path, version: `sha256:${createHash("sha256").update(rows).digest("hex")}` };
    const r = await readPinnedOsDataSet(env, spec, pin);
    assert.equal(r.sha256, pin.version.slice(7));
    assert.equal(r.candles, 60);
    assert.equal(r.calendar_verified, false);
    assert.equal(r.quality.status, "UNAVAILABLE_OFFLINE");
    assert.equal(r.quality_sha256, undefined);
    // Windows CI temp paths can use an alias for the root (8.3 or junction).
    // The same trusted root and exact suffix must work; arbitrary aliases to
    // other leaf files must not bypass exact localSnapshot checks.
    const alias = join(dir, "alias-data");
    await symlink(data, alias, process.platform === "win32" ? "junction" : "dir");
    const aliasPin = { ...pin, path: join(alias, set, "FIX", "Day", "FIX.txt") };
    const throughAlias = await readPinnedOsDataSet(
      { ...env, OSENGINE_LOCAL_DATA_DIR: alias },
      spec,
      aliasPin,
    );
    assert.equal(throughAlias.sha256, r.sha256);
    assert.equal(throughAlias.pin.path, r.pin.path);
    await assert.rejects(readPinnedOsDataSet(env, spec, aliasPin), /requested set/);
    const selected = { source_type: "Set", type_tester_data: "Candle", set_name: set.slice(4) };
    await verifyPinnedOsDataBeforeStart(env, spec, pin, r.settings_sha256, selected);
    await assert.rejects(
      verifyPinnedOsDataBeforeStart(env, spec, pin, r.settings_sha256, { ...selected, set_name: "foreign" }),
      /configuration/,
    );
    await assert.rejects(
      readPinnedOsDataSet(env, spec, { ...pin, path: join(root, "another.txt") }),
      /requested set/,
    );
    const other = join(dir, "alternate", "OsEngine.dll");
    await mkdir(join(dir, "alternate"));
    await writeFile(other, "TEST_ONLY");
    await assert.rejects(
      readPinnedOsDataSet({ ...env, OSENGINE_BINARY_FILE: other }, spec, pin),
      /does not belong/,
    );
    await writeFile(file, `${settings}\n`);
    await assert.rejects(
      verifyPinnedOsDataBeforeStart(env, spec, pin, r.settings_sha256, selected),
      /settings changed/,
    );
    await writeFile(file, settings.replace("#TQBR#", "#SMAL#"));
    await assert.rejects(readPinnedOsDataSet(env, spec, pin), /stored listing/);
    await writeFile(file, settings);
    await writeFile(path, `${rows}\n`);
    await assert.rejects(
      verifyPinnedOsDataBeforeStart(env, spec, pin, r.settings_sha256, selected),
      /SHA-256 changed/,
    );
    assert.equal(await readFile(path, "utf8"), `${rows}\n`);
    await assert.rejects(
      runTesterExperiment(
        env,
        {
          ...spec,
          source: "iss",
          fast: 5,
          slow: 15,
          capital: 1000,
          commission_percent: 0,
          slippage_steps: 0,
        },
        join(dir, "runs"),
        undefined,
        { expectedDataset: pin },
      ),
      /cannot use an ISS source/,
    );
    const runtime = { ...env, OSENGINE_MCP_API_KEY: "isolated-test-key", OSENGINE_MCP_PORT: "52842" };
    const common = {
      ticker: spec.ticker,
      from: spec.from,
      to: spec.to,
      capital: 1000,
      commission_percent: 0,
      slippage_steps: 0,
    };
    const archive = join(dir, "test-profile", "osengine-runs");
    await assert.rejects(
      runTesterExperiment(runtime, { ...common, fast: 5, slow: 15 }, archive, undefined, {
        expectedDataset: pin,
      }),
      /SHA-256 changed/,
    );
    await assert.rejects(
      runOptimizerExperiment(
        runtime,
        { ...common, fast: { start: 5, stop: 6, step: 1 }, slow: { start: 15, stop: 15, step: 1 } },
        archive,
        undefined,
        { expectedDataset: pin },
      ),
      /SHA-256 changed/,
    );
    assert.equal(fetch.mock.callCount(), 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
