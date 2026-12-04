// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import test from "node:test";
import { resolvePaths } from "../../dist/config/paths.js";
import { loadSettings } from "../../dist/config/settings.js";
import { fixture, run, stubEnv } from "../windows/helpers/stub.mjs";

test("portfolio command requires disclosure acknowledgement and only changes local consent", async () => {
  const f = fixture("ta-portfolio-consent-");
  try {
    const env = stubEnv(f, 1, { TINKOFF_API_TOKEN: "fixture-read-only-token" });
    const paths = resolvePaths(env);
    const original = { tinvestSetup: "connected", mcpMode: "research", custom: { keep: true } };
    writeFileSync(paths.config, JSON.stringify(original));
    const read = () => JSON.parse(readFileSync(paths.config, "utf8"));
    const command = (...args) => run(["portfolio", ...args], { env, cwd: f.cwd });
    const initially = await loadSettings(env, { paths });
    assert.equal(initially.tinvestPortfolio, undefined);
    assert.ok(!initially.mcpServers["t-invest"].allow.includes("get_portfolio"));

    const needsConsent = await command("on");
    assert.equal(needsConsent.code, 2, needsConsent.stderr);
    assert.match(needsConsent.stderr, /модели.*истории сессии/);
    assert.match(needsConsent.stderr, /portfolio on --yes/);
    assert.deepEqual(read(), original);

    const accepted = await command("on", "--yes");
    assert.equal(accepted.code, 0, accepted.stderr);
    assert.deepEqual(read(), { ...original, tinvestPortfolio: true });
    const enabled = await loadSettings(env, { paths });
    assert.equal(enabled.tinvestPortfolio, true);
    assert.ok(enabled.mcpServers["t-invest"].allow.includes("get_portfolio"));

    const disabled = await command("off");
    assert.equal(disabled.code, 0, disabled.stderr);
    assert.deepEqual(read(), { ...original, tinvestPortfolio: false });
    const settings = await loadSettings(env, { paths });
    assert.equal(settings.tinvestPortfolio, false);
    assert.ok(!settings.mcpServers["t-invest"].allow.includes("get_portfolio_accounts"));
    assert.equal(existsSync(paths.credentials), false);
  } finally {
    f.cleanup();
  }
});
