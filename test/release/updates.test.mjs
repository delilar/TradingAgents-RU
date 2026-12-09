import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { checksumOf, selfUpdate } from "../../dist/cli/self-update.js";
import { latestRelease, releaseAsset, releaseLookup, updateSource } from "../../dist/cli/updates.js";
import { configuredRelease } from "../../dist/config/release.js";

const env = { TRADINGAGENTS_RELEASE_REPOSITORY: "example-owner/ru-research" };
const url = "https://api.github.com/repos/example-owner/ru-research/releases/latest";
const asset = "tradingagents-windows-x64.exe";
const file = (name) => `https://github.com/example-owner/ru-research/releases/download/v1.0.2/${name}`;
const release = () => ({
  tag_name: "v1.0.2",
  assets: [asset, "SHA256SUMS"].map((name) => ({ name, browser_download_url: file(name) })),
});

test("RU releases default to no update source and never select upstream", () => {
  assert.equal(configuredRelease({}), undefined);
  assert.equal(releaseLookup({}), undefined);
  assert.equal(updateSource({}), undefined);
  for (const repository of [
    "TauricResearch/TradingAgents",
    "tauricresearch/tradingagents",
    "owner/repo/extra",
    "../repo",
    "owner/..",
    "owner/repo?x=1",
    "https://github.com/owner/repo",
  ]) {
    assert.equal(configuredRelease({ TRADINGAGENTS_RELEASE_REPOSITORY: repository }), undefined, repository);
  }
  assert.equal(
    configuredRelease({ ...env, TRADINGAGENTS_RELEASE_FEED: "http://example.invalid" }),
    undefined,
  );
  assert.equal(
    configuredRelease({
      ...env,
      TRADINGAGENTS_RELEASE_FEED: "https://api.github.com/repos/TauricResearch/TradingAgents/releases/latest",
    }),
    undefined,
  );
  assert.equal(configuredRelease(env).url, url);
});

test("release names retain Linux and macOS and add only Windows x64", () => {
  assert.equal(releaseAsset("win32", "x64"), asset);
  assert.equal(releaseAsset("win32", "arm64"), undefined);
  assert.equal(releaseAsset("linux", "arm64"), "tradingagents-linux-arm64");
  assert.equal(releaseAsset("darwin", "x64"), "tradingagents-darwin-x64");
});

test("only HTTPS assets of the selected fork and release tag are accepted", async () => {
  const fetcher = (r) => async () => new Response(JSON.stringify(r));
  const found = await latestRelease(url, asset, fetcher(release()), new AbortController().signal);
  assert.equal(found.version, "1.0.2");
  for (const bad of [
    `http://github.com/example-owner/ru-research/releases/download/v1.0.2/${asset}`,
    `https://github.com/TauricResearch/TradingAgents/releases/download/v1.0.2/${asset}`,
    `${file(asset)}?token=x`,
    file("wrong.exe"),
    file(asset).replace("v1.0.2", "v1.0.1"),
    file(asset).replace("/v1.0.2/", "/../../../elsewhere/v1.0.2/"),
  ]) {
    const r = release();
    r.assets[0].browser_download_url = bad;
    await assert.rejects(
      latestRelease(url, asset, fetcher(r), new AbortController().signal),
      /configured fork/,
    );
  }
  const r = release();
  r.draft = true;
  assert.equal(await latestRelease(url, asset, fetcher(r), new AbortController().signal), undefined);
});

test("Windows update refuses before file, network or executable access", async () => {
  const result = await selfUpdate({
    execPath: "Z:/nonexistent/tradingagents.exe",
    current: "1.0.1",
    lookup: { url, asset },
    lockPath: "unused",
    platform: "win32",
    arch: "x64",
    env,
    fetch: async () => {
      assert.fail("no download");
    },
  });
  assert.equal(result.kind, "refused");
  assert.match(result.reason, /never overwritten/);
  const disabled = await selfUpdate({
    execPath: "unused",
    current: "1.0.1",
    lookup: { url: "https://api.github.com/repos/TauricResearch/TradingAgents/releases/latest", asset },
    lockPath: "unused",
    env: {},
  });
  assert.equal(disabled.kind, "refused");
});

test("release validation rejects a target from a different CPU architecture before I/O", async () => {
  const result = await selfUpdate({
    execPath: "unused",
    current: "1.0.1",
    lookup: { url, asset: "tradingagents-darwin-x64" },
    lockPath: "unused",
    platform: "darwin",
    arch: "arm64",
    env,
    fetch: async () => assert.fail("mismatched architecture must not download"),
  });
  assert.equal(result.kind, "refused");
  assert.match(result.reason, /disabled/);
});

test("artifact checksums require one exact entry and accept CRLF", () => {
  const hash = "a".repeat(64);
  assert.equal(checksumOf(`${hash}  ${asset}\r\n`, asset), hash);
  assert.equal(checksumOf(`${hash}  ${asset}\n${hash}  ${asset}\n`, asset), undefined);
  assert.equal(checksumOf(`${hash}  other.exe`, asset), undefined);
});

test("configured npm builds get their own update hint; other managed files remain refused", async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "ta-ru-npm-update-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const check = async (packageDir, npmName) => {
    const target = join(temp, "node_modules", packageDir, "bin", "tradingagents");
    mkdirSync(join(target, ".."), { recursive: true });
    writeFileSync(target, "fixture");
    return selfUpdate({
      execPath: target,
      current: "1.0.1",
      lookup: { url, asset: "tradingagents-linux-x64" },
      lockPath: join(temp, "unused-lock"),
      platform: "linux",
      arch: "x64",
      env: { ...env, TRADINGAGENTS_NPM_PACKAGE: npmName },
      fetch: async () => assert.fail("managed binaries never download"),
    });
  };
  const own = await check(
    join("@example-owner", "tradingagents-ru-linux-x64"),
    "@example-owner/tradingagents-ru",
  );
  assert.equal(own.kind, "refused");
  assert.match(own.reason, /npm i -g @example-owner\/tradingagents-ru/);
  const other = await check("unrelated-package", "@example-owner/tradingagents-ru");
  assert.equal(other.kind, "refused");
  assert.doesNotMatch(other.reason, /npm i -g/);
  const similar = await check(
    join("@example-owner", "tradingagents-ru-other"),
    "@example-owner/tradingagents-ru",
  );
  assert.equal(similar.kind, "refused");
  assert.doesNotMatch(similar.reason, /npm i -g/);
  const forbidden = await check(join("@tauric", "tradingagents-linux-x64"), "@tauric/tradingagents");
  assert.equal(forbidden.kind, "refused");
  assert.doesNotMatch(forbidden.reason, /npm i -g @tauric/);
});
