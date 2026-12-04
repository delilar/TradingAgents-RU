// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { CREDENTIAL_NAMES } from "../../dist/config/credentials.js";
import { resolvePaths } from "../../dist/config/paths.js";
import { loadSettings, saveCredential, saveTinvestSetup } from "../../dist/config/settings.js";
import { HOSTED_PROVIDERS, PROVIDER_IDS } from "../../dist/contracts/index.js";
import { fixture } from "../windows/helpers/stub.mjs";

test("stored non-LLM T-Invest credentials activate native MCP but never become model providers", async () => {
  const f = fixture("ta-tinvest-private-");
  try {
    const env = { TRADINGAGENTS_HOME: f.home, USERPROFILE: f.userProfile };
    const paths = resolvePaths(env);
    const token = "fixture-stored-read-only-token";
    await saveCredential("t-invest", token, paths, { env });
    const settings = await loadSettings(env, { paths });
    assert.equal(settings.tinvestToken, token);
    assert.equal(settings.tinvestKeyFrom, "stored");
    assert.ok(settings.keys.includes(token));
    assert.ok(CREDENTIAL_NAMES.includes("t-invest"));
    assert.ok(!PROVIDER_IDS.includes("t-invest"));
    assert.ok(!HOSTED_PROVIDERS.includes("t-invest"));
    assert.ok(!settings.connected.includes("t-invest"));
    assert.equal(settings.model, undefined);
    assert.equal(settings.mcpServers["t-invest"].env.TINKOFF_API_TOKEN, token);
    assert.equal(
      existsSync(paths.config),
      false,
      "implicit MCP defaults must never write the token into config",
    );
    assert.equal(JSON.parse(readFileSync(paths.credentials, "utf8"))["t-invest"], token);
  } finally {
    f.cleanup();
  }
});

test("environment overrides stored T-Invest credential while both remain in redaction keys", async () => {
  const f = fixture("ta-tinvest-env-");
  try {
    const env = {
      TRADINGAGENTS_HOME: f.home,
      USERPROFILE: f.userProfile,
      TINKOFF_API_TOKEN: "fixture-environment-token",
    };
    const paths = resolvePaths(env);
    await saveCredential("t-invest", "fixture-old-stored-token", paths, { env });
    const settings = await loadSettings(env, { paths });
    assert.equal(settings.tinvestToken, env.TINKOFF_API_TOKEN);
    assert.equal(settings.tinvestKeyFrom, "TINKOFF_API_TOKEN");
    assert.ok(settings.keys.includes(env.TINKOFF_API_TOKEN));
    assert.ok(settings.keys.includes("fixture-old-stored-token"));
    const invalid = await loadSettings({ ...env, TINKOFF_API_TOKEN: "bad\ncredential" }, { paths });
    assert.equal(invalid.tinvestKeyFrom, "stored");
    assert.ok(!invalid.problems.join(" ").includes("bad\ncredential"));
  } finally {
    f.cleanup();
  }
});

test("onboarding marker saves only the choice and preserves unrelated configuration", async () => {
  const f = fixture("ta-tinvest-marker-");
  try {
    const env = { TRADINGAGENTS_HOME: f.home, USERPROFILE: f.userProfile };
    const paths = resolvePaths(env);
    writeFileSync(paths.config, JSON.stringify({ custom: { keep: true }, moex: { builtin: false } }));
    await saveTinvestSetup("public", paths);
    assert.deepEqual(JSON.parse(readFileSync(paths.config, "utf8")), {
      custom: { keep: true },
      moex: { builtin: false },
      tinvestSetup: "public",
    });
    assert.equal((await loadSettings(env, { paths })).tinvestSetup, "public");
    await saveTinvestSetup("connected", paths);
    assert.equal((await loadSettings(env, { paths })).tinvestSetup, "connected");
    assert.equal(existsSync(paths.credentials), false);
  } finally {
    f.cleanup();
  }
});

test("invalid or empty T-Invest input is not persisted and does not produce a native server", async () => {
  const f = fixture("ta-tinvest-invalid-");
  try {
    const env = { TRADINGAGENTS_HOME: f.home, USERPROFILE: f.userProfile };
    const paths = resolvePaths(env);
    await assert.rejects(saveCredential("t-invest", "short", paths, { env }));
    assert.equal(existsSync(paths.credentials), false);
    const settings = await loadSettings({ ...env, TINKOFF_API_TOKEN: " " }, { paths });
    assert.equal(settings.tinvestToken, undefined);
    assert.equal(settings.mcpServers["t-invest"], undefined);
  } finally {
    f.cleanup();
  }
});

test("public onboarding choice suppresses automatic T-Invest without deleting saved or environment tokens", async () => {
  const f = fixture("ta-tinvest-public-");
  try {
    const env = {
      TRADINGAGENTS_HOME: f.home,
      USERPROFILE: f.userProfile,
      TINKOFF_API_TOKEN: "fixture-env-public-token",
    };
    const paths = resolvePaths(env);
    await saveCredential("t-invest", "fixture-stored-public-token", paths, { env });
    await saveTinvestSetup("public", paths);
    const settings = await loadSettings(env, { paths });
    assert.equal(settings.tinvestToken, env.TINKOFF_API_TOKEN);
    assert.equal(settings.mcpServers["t-invest"], undefined);
    assert.ok(settings.keys.includes("fixture-stored-public-token"));
    assert.ok(settings.keys.includes(env.TINKOFF_API_TOKEN));
    assert.equal(
      JSON.parse(readFileSync(paths.credentials, "utf8"))["t-invest"],
      "fixture-stored-public-token",
    );
    assert.deepEqual(JSON.parse(readFileSync(paths.config, "utf8")), { tinvestSetup: "public" });
    await saveTinvestSetup("connected", paths);
    assert.equal(
      (await loadSettings(env, { paths })).mcpServers["t-invest"].env.TINKOFF_API_TOKEN,
      env.TINKOFF_API_TOKEN,
    );
  } finally {
    f.cleanup();
  }
});
