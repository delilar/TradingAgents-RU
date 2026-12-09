// SPDX-License-Identifier: Apache-2.0
// Host operator only. Existing official Codex, isolated OsEngine & ARC SQLite ledger.
// Run: node scripts/run-arc-native-benchmark.mjs prepare|amend-catalog|amend-idempotency|amend-preflight|amend-preflight-v2|pilot|continue|status <workspace> <template-bin> <resource-bin> <dotnet-root>
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  arcConfig,
  campaignStatus,
  createBudgetGroup,
  createLinkedCampaign,
  sharedBudgetStatus,
} from "../dist/integrations/osengine/arc-core.js";
import { arcFingerprint } from "../dist/integrations/osengine/arc-fingerprint.js";
import {
  nativeBenchmarkEvidenceCampaigns,
  withNativeBenchmarkEvaluator,
} from "../dist/integrations/osengine/arc-native-benchmark-execution.js";
import {
  benchmarkArms,
  benchmarkCandidates,
  benchmarkPriorEvidenceIds,
  benchmarkProtocolHash,
  benchmarkSettingsHashes,
  benchmarkTasks,
  chooseNextBenchmarkCandidate,
  benchmarkSpecification as S,
  selectBenchmarkWinner,
  summarizeNativeBenchmark,
} from "../dist/integrations/osengine/arc-native-benchmark-protocol.js";
import { ownedBinFingerprint } from "../dist/integrations/osengine/arc-owned-osengine.js";
import { arcDb } from "../dist/integrations/osengine/arc-storage.js";
import { developmentDataAllowed } from "../dist/integrations/osengine/data-exposure.js";
import { readPinnedOsDataSet } from "../dist/integrations/osengine/osdata.js";
import { researchMemory } from "../dist/integrations/osengine/research-intelligence.js";
import {
  listResearchRoleReports,
  runBenchmarkResearchRoleCodex,
} from "../dist/integrations/osengine/research-role-workflow.js";

const [mode, workspace, templateArg, resourceArg, dotnetArg] = process.argv.slice(2);
assert.ok(
  [
    "prepare",
    "amend-catalog",
    "amend-idempotency",
    "amend-preflight",
    "amend-preflight-v2",
    "pilot",
    "continue",
    "status",
  ].includes(mode),
);
assert.ok(workspace);
const root = resolve(workspace),
  profile = join(root, "profile"),
  runs = join(root, "archive/osengine-runs");
const sha = async (p) =>
  createHash("sha256")
    .update(await readFile(p))
    .digest("hex");
const json = async (p) => JSON.parse((await readFile(p, "utf8")).replace(/^\uFEFF/, ""));
const put = async (name, value) =>
  writeFile(join(root, name), `${JSON.stringify(value, null, 2)}\n`, { flag: "wx" });
const exeSha256 = "f252ad08e4d255da1af63692f2a869af90e3ba7aba6f54dbed63f0fc8f2fb837";
const dllSha256 = "a40488f28e9fe5fa25323e962a23cd0ed69e7c23a49a487ef2cfde4bd96f0145";
const port = 16859,
  limit = { machineCpuPercent: 20, committedMemoryBytes: 2147483648 };
const tariff = {
  provider: "codex",
  model: S.model,
  modelVersion: S.modelVersion,
  version: S.tariffVersion,
  currency: "USD",
  billingMode: "chatgpt_subscription",
  inputMicrosPerMillion: 0,
  outputMicrosPerMillion: 0,
  reasoningMicrosPerMillion: 0,
};
function datasetPath(task, phase) {
  const period = task[phase];
  const set = `Set_TA_${task.ticker}_${period.from.replaceAll("-", "")}_${period.to.replaceAll("-", "")}`;
  return join(profile, "bin/Data", set, task.ticker, "Day", `${task.ticker}.txt`);
}
function cfg(task, deadline, role = false) {
  return arcConfig.parse({
    name: `ADR0017 paired ${task.id}${role ? " roles" : ""}`,
    request: "Frozen paired DEVELOPMENT benchmark of reviewed strategy candidates. No final admission.",
    mode: "STRATEGY_DISCOVERY",
    market: "MOEX",
    instruments: [task.ticker],
    timeframes: ["Day"],
    protocol: {
      id: `ADR0017-PAIR-${task.id}`,
      version: 1,
      discovery: { from: task.discovery.from, to: task.discovery.to },
      development: { from: task.development.from, to: task.development.to },
      holdout: null,
      data_source: "Pinned local OsData TQBR",
      dataset_version: "ADR0017 pinned paired daily corpus",
      engine_version: `2.0.2.0+sha256:${dllSha256}`,
      dataset_pins: [task.discovery, task.development].map((x) => ({
        ticker: task.ticker,
        timeframe: "Day",
        from: x.from,
        to: x.to,
        dataset_version: x.datasetVersion,
      })),
      commission_percent: S.commissionPercent,
      slippage_steps: S.slippageSteps,
      benchmark: "cash",
      min_closed_trades: S.criteria.minClosedTrades,
      max_drawdown_percent: S.criteria.maxDrawdownPercent,
      min_profit_factor: S.criteria.minProfitFactor,
      require_sealed_holdout: false,
      require_cost_stress: true,
      multiple_testing_control: true,
    },
    budget: {
      maxHypotheses: 11,
      maxExperimentRuns: 11,
      maxBacktestPasses: 11,
      maxIterations: 11,
      maxWallTimeHours: 2,
      deadlineUtc: deadline,
      maxHypothesisDepth: 0,
      maxLlmRequests: role ? 17 : 0,
      maxTokens: role ? 1700000 : 0,
      maxApiCost: 0,
      maxConcurrentLlmRequests: 1,
      maxConcurrentAgents: 1,
      llmTariffs: role ? [tariff] : [],
    },
    execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
  });
}
const outcomeName = (task, arm) => `outcome-${task.id}-${arm}.json`;
async function outcomes() {
  const names = (await readdir(root)).filter((n) => /^outcome-task-.*\.json$/.test(n)).sort();
  return Promise.all(names.map((n) => json(join(root, n))));
}
async function checkProfile(manifest, first) {
  assert.equal(manifest.protocolHash, benchmarkProtocolHash);
  assert.equal(await sha(join(root, "base182.sqlite")), manifest.baseSha);
  assert.equal(await sha(join(profile, "bin/OsEngine.dll")), dllSha256);
  assert.equal(await sha(join(profile, "bin/OsEngine.exe")), exeSha256);
  assert.equal(await ownedBinFingerprint(manifest.templateBin), manifest.inventory);
  if (first) assert.equal(await ownedBinFingerprint(join(profile, "bin")), manifest.inventory);
  for (const [strategy, digest] of Object.entries(manifest.sourcePins))
    assert.equal(`sha256:${await sha(join(root, "reviewed-sources", `${strategy}.cs`))}`, digest);
  for (const task of benchmarkTasks)
    for (const phase of ["discovery", "development"]) {
      const pin = task[phase];
      const path = datasetPath(task, phase);
      const checked = await readPinnedOsDataSet(
        {
          OSENGINE_TESTER_ISOLATED: "1",
          OSENGINE_LOCAL_DATA_DIR: join(profile, "bin/Data"),
          OSENGINE_BINARY_FILE: join(profile, "bin/OsEngine.dll"),
        },
        { ticker: task.ticker, timeframe: "Day", from: pin.from, to: pin.to },
        { path, version: pin.datasetVersion },
      );
      assert.ok(await developmentDataAllowed(runs, task.ticker, pin.from, pin.to));
      assert.equal(checked.settings_sha256, manifest.dataSettings[`${task.ticker}-${phase}`]);
    }
}
if (mode === "prepare") {
  assert.ok(templateArg && resourceArg && dotnetArg);
  const templateBin = resolve(templateArg),
    resourceBin = resolve(resourceArg),
    dotnetRoot = resolve(dotnetArg);
  assert.equal(
    await sha(join(root, "base182.sqlite")),
    "5f3661ce6e5955d9a2d796074440863ad4d68201f7f878789533472fd5399e24",
  );
  assert.equal(await sha(join(root, "archive/experiments.sqlite")), await sha(join(root, "base182.sqlite")));
  const inventory = await ownedBinFingerprint(templateBin);
  assert.equal(await ownedBinFingerprint(join(profile, "bin")), inventory);
  const sourcePins = await json(join(root, "source-pins.json")),
    dataSettings = {};
  for (const task of benchmarkTasks)
    for (const phase of ["discovery", "development"]) {
      const pin = task[phase],
        path = datasetPath(task, phase);
      const d = await readPinnedOsDataSet(
        {
          OSENGINE_TESTER_ISOLATED: "1",
          OSENGINE_LOCAL_DATA_DIR: join(profile, "bin/Data"),
          OSENGINE_BINARY_FILE: join(profile, "bin/OsEngine.dll"),
        },
        { ticker: task.ticker, timeframe: "Day", from: pin.from, to: pin.to },
        { path, version: pin.datasetVersion },
      );
      assert.ok(await developmentDataAllowed(runs, task.ticker, pin.from, pin.to));
      assert.equal(d.settings_sha256, benchmarkSettingsHashes[task.ticker][phase]);
      dataSettings[`${task.ticker}-${phase}`] = d.settings_sha256;
    }
  const prior = await researchMemory(runs, { before: "2024-01-01", ids: new Set(benchmarkPriorEvidenceIds) });
  assert.deepEqual(prior.evidence.map((x) => x.id).sort(), [...benchmarkPriorEvidenceIds].sort());
  const budget = {
    maxHypotheses: 480,
    maxExperimentRuns: 480,
    maxBacktestPasses: 480,
    maxIterations: 480,
    maxWallTimeHours: 2,
    maxHypothesisDepth: 2,
    maxLlmRequests: 170,
    maxTokens: 17000000,
    maxApiCost: 0,
    maxConcurrentLlmRequests: 1,
    maxConcurrentAgents: 1,
    llmTariffs: [tariff],
  };
  assert.equal(
    benchmarkTasks.length * benchmarkArms.length * (S.maxSearchPassesPerArm + S.maxValidationPassesPerArm),
    440,
  );
  const manifest = {
    classification: "DEVELOPMENT_REPEATED_PAIRED_NATIVE_RESEARCH_ONLY",
    protocolHash: benchmarkProtocolHash,
    protocol: S,
    baseSha: await sha(join(root, "base182.sqlite")),
    inventory,
    sourcePins,
    dataSettings,
    priorHash: arcFingerprint(prior.evidence),
    budget,
    templateBin,
    resourceBin,
    dotnetRoot,
    port,
    limit,
    diagnosticReserve: {
      limit: 40,
      used: 0,
      policy: "No automatic dispatch; separate preregister, no tuned results or reallocation",
    },
    operatorHash: await sha(new URL(import.meta.url)),
    engine: { exeSha256, dllSha256 },
  };
  const groupId = `adaptive_${arcFingerprint(manifest).slice(0, 32)}`;
  await checkProfile(manifest, true);
  await put("prepared.json", { manifest, groupId });
  console.log(
    JSON.stringify({
      state: "PREPARED_NOT_DISPATCHED",
      groupId,
      protocolHash: benchmarkProtocolHash,
      prior: prior.evidence.length,
      total: 440,
      diagnostic: 40,
      maxRoleTurns: 170,
    }),
  );
  process.exit(0);
}
const prepared = await json(join(root, "prepared.json")),
  frozenManifest = prepared.manifest,
  groupId = prepared.groupId;
assert.equal(`adaptive_${arcFingerprint(frozenManifest).slice(0, 32)}`, groupId);
const amendmentFile = "catalog-amendment-v2.json",
  amendmentPath = join(root, amendmentFile);
async function treeHashes(dir, prefix = "") {
  const out = {};
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const key = `${prefix}${entry.name}`;
    if (entry.isDirectory()) Object.assign(out, await treeHashes(join(dir, entry.name), `${key}/`));
    else {
      assert.ok(entry.isFile());
      out[key] = await sha(join(dir, entry.name));
    }
  }
  return out;
}
async function verifyCatalogCorrection() {
  const templateBin = join(root, "corrected-template-bin"),
    retired = join(root, "profile-failed-original");
  assert.equal(await ownedBinFingerprint(frozenManifest.templateBin), frozenManifest.inventory);
  const old = await treeHashes(frozenManifest.templateBin),
    corrected = await treeHashes(templateBin);
  const files = [...new Set([...Object.keys(old), ...Object.keys(corrected)])]
    .filter((k) => old[k] !== corrected[k])
    .sort();
  const expected = [
    "BotsDescription.txt",
    ...Object.keys(frozenManifest.sourcePins).map((x) => `Custom/Robots/${x}.cs`),
  ].sort();
  assert.deepEqual(files, expected);
  assert.equal(
    corrected["BotsDescription.txt"],
    await sha(join(frozenManifest.resourceBin, "BotsDescription.txt")),
  );
  for (const [strategy, digest] of Object.entries(frozenManifest.sourcePins)) {
    assert.equal(old[`Custom/Robots/${strategy}.cs`], undefined);
    assert.equal(`sha256:${corrected[`Custom/Robots/${strategy}.cs`]}`, digest);
  }
  const closed = await json(join(retired, "owned-closed.json"));
  assert.equal(closed.controllerId, groupId);
  assert.equal(closed.jobEmpty, true);
  return {
    groupId,
    originalManifestHash: arcFingerprint(frozenManifest),
    protocolHash: benchmarkProtocolHash,
    operatorHash: await sha(new URL(import.meta.url)),
    templateBin,
    inventory: await ownedBinFingerprint(templateBin),
    retiredClosedSha: await sha(join(retired, "owned-closed.json")),
    previousAmendmentSha: await sha(join(root, "catalog-amendment.json")),
    changes: files.map((file) => ({ file, before: old[file] ?? null, after: corrected[file] })),
  };
}
if (mode === "amend-catalog") {
  assert.ok(!existsSync(amendmentPath));
  const a = await verifyCatalogCorrection();
  assert.equal(await ownedBinFingerprint(join(profile, "bin")), a.inventory);
  await checkProfile({ ...frozenManifest, templateBin: a.templateBin, inventory: a.inventory }, true);
  await put(amendmentFile, a);
  console.log(JSON.stringify({ state: "CATALOG_RECOVERY_PREREGISTERED", ...a }));
  process.exit(0);
}
const keyAmendmentFile = "idempotency-amendment.json",
  keyAmendmentPath = join(root, keyAmendmentFile);
async function verifyIdempotencyCorrection(catalog) {
  const current = await verifyCatalogCorrection();
  assert.deepEqual({ ...current, operatorHash: catalog.operatorHash }, catalog);
  const pilot = await json(join(root, "pilot-result.json"));
  assert.equal(pilot.groupId, groupId);
  assert.equal(pilot.report.observedCells, 4);
  const proofFile = join(root, "idempotency-failure-proof.json"),
    proof = await json(proofFile);
  assert.equal(proof.error, "Shared LLM idempotency key already used; reconcile or retrieve its receipt");
  assert.equal(proof.group.id, groupId);
  assert.equal(proof.group.llm.requests, pilot.group.llm.requests);
  assert.equal(proof.group.native.actualPasses, pilot.group.native.actualPasses);
  return {
    groupId,
    protocolHash: benchmarkProtocolHash,
    priorCatalogAmendmentSha: await sha(amendmentPath),
    failureProofSha: await sha(proofFile),
    pilotSha: await sha(join(root, "pilot-result.json")),
    operatorHash: current.operatorHash,
    change:
      "Preserve task-01 settled role keys; scope subsequent role keys by frozen task ID; no semantic prompt/evidence/budget change",
  };
}
let manifest = frozenManifest;
if (existsSync(amendmentPath) && mode !== "status") {
  const a = await json(amendmentPath);
  let operatorHash = a.operatorHash;
  if (mode === "amend-idempotency") {
    assert.ok(!existsSync(keyAmendmentPath));
    const g = await sharedBudgetStatus(runs, groupId);
    const proof = await json(join(root, "idempotency-failure-proof.json"));
    assert.deepEqual(g.native, proof.group.native);
    assert.deepEqual(g.llm, proof.group.llm);
    const fix = await verifyIdempotencyCorrection(a);
    await put(keyAmendmentFile, fix);
    console.log(JSON.stringify({ state: "IDEMPOTENCY_RECOVERY_PREREGISTERED", ...fix }));
    process.exit(0);
  }
  if (existsSync(keyAmendmentPath)) {
    const fix = await json(keyAmendmentPath),
      verified = await verifyIdempotencyCorrection(a);
    const retryFile = "preflight-amendment.json",
      retryPath = join(root, retryFile);
    const verifyRetry = async () => {
      assert.deepEqual({ ...verified, operatorHash: fix.operatorHash }, fix);
      const failurePath = join(root, "preflight-failure-proof.json"),
        failure = await json(failurePath);
      assert.equal(failure.group.id, groupId);
      assert.equal(failure.error, "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:subscription_credits");
      return {
        groupId,
        protocolHash: benchmarkProtocolHash,
        previousOperatorAmendmentSha: await sha(keyAmendmentPath),
        failureSha: await sha(failurePath),
        operatorHash: verified.operatorHash,
        change:
          "Resolve an operator-authorized one-shot alias only for a NOT_DISPATCHED role; retain original causal decision and group limits",
      };
    };
    if (mode === "amend-preflight") {
      assert.ok(!existsSync(retryPath));
      const g = await sharedBudgetStatus(runs, groupId),
        failure = await json(join(root, "preflight-failure-proof.json"));
      assert.deepEqual(g.native, failure.group.native);
      assert.deepEqual(g.llm, failure.group.llm);
      const r = await verifyRetry();
      await put(retryFile, r);
      console.log(JSON.stringify({ state: "PREFLIGHT_RECOVERY_PREREGISTERED", ...r }));
      process.exit(0);
    }
    if (existsSync(retryPath)) {
      const r = await json(retryPath),
        v = await verifyRetry();
      const nextFile = "preflight-amendment-v2.json",
        nextPath = join(root, nextFile);
      const verifyNext = async () => {
        assert.deepEqual({ ...v, operatorHash: r.operatorHash }, r);
        const proofPath = join(root, "preflight-included-usage-proof.json"),
          proof = await json(proofPath);
        assert.equal(proof.group.id, groupId);
        assert.equal(proof.error, "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:included_usage");
        return {
          groupId,
          protocolHash: benchmarkProtocolHash,
          priorAmendmentSha: await sha(retryPath),
          proofSha: await sha(proofPath),
          operatorHash: v.operatorHash,
          change:
            "Both documented pre-turn quota read stages support one-shot confirmed NOT_DISPATCHED retry; never retry an uncertain turn",
        };
      };
      if (mode === "amend-preflight-v2") {
        assert.ok(!existsSync(nextPath));
        const g = await sharedBudgetStatus(runs, groupId),
          p = await json(join(root, "preflight-included-usage-proof.json"));
        assert.deepEqual(g.native, p.group.native);
        assert.deepEqual(g.llm, p.group.llm);
        const n = await verifyNext();
        await put(nextFile, n);
        console.log(JSON.stringify({ state: "PREFLIGHT_RECOVERY_V2_PREREGISTERED", ...n }));
        process.exit(0);
      }
      if (existsSync(nextPath)) {
        const n = await json(nextPath);
        assert.deepEqual(n, await verifyNext());
        operatorHash = n.operatorHash;
      } else {
        assert.deepEqual(r, v);
        operatorHash = r.operatorHash;
      }
    } else {
      assert.deepEqual(fix, verified);
      operatorHash = fix.operatorHash;
    }
  } else assert.deepEqual(a, await verifyCatalogCorrection());
  manifest = { ...frozenManifest, operatorHash, templateBin: a.templateBin, inventory: a.inventory };
}
if (mode === "status") {
  let group = null;
  try {
    group = await sharedBudgetStatus(runs, groupId);
  } catch {
    /* not activated */
  }
  console.log(
    JSON.stringify(
      { groupId, group, outcomes: await outcomes(), report: summarizeNativeBenchmark(await outcomes(), 0) },
      null,
      2,
    ),
  );
  process.exit(0);
}
const binary = process.env.OSENGINE_ARC_CODEX_EXECUTABLE;
assert.ok(binary);
assert.equal(await sha(new URL(import.meta.url)), manifest.operatorHash);
await checkProfile(manifest, !existsSync(join(profile, "owned-attempt.json")));
const prior = await researchMemory(runs, { before: "2024-01-01", ids: new Set(benchmarkPriorEvidenceIds) });
assert.equal(arcFingerprint(prior.evidence), manifest.priorHash);
await createBudgetGroup(runs, groupId, manifest.budget);
const group = await sharedBudgetStatus(runs, groupId);
const deadline = Date.parse(group.deadlineUtc);
assert.ok(deadline > Date.now());
const owned = {
  profileRoot: profile,
  pythonExecutable: execFileSync("python", ["-I", "-S", "-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  }).trim(),
  dotnetRoot: manifest.dotnetRoot,
  port,
  exeSha256,
  dllSha256,
  mode: "IsTester",
  startupTimeoutMs: 25000,
  controllerId: groupId,
  resourceSourceBin: manifest.resourceBin,
  reprovision: { templateBin: manifest.templateBin, readyBinSha256: manifest.inventory },
};
const fetchOrig = globalThis.fetch;
globalThis.fetch = (url, init) => {
  assert.equal(new URL(url instanceof Request ? url.url : url).origin, `http://localhost:${port}`);
  return fetchOrig(url, { ...init, redirect: "error" });
};
async function verifiedObservations(task, arm) {
  return (await nativeBenchmarkEvidenceCampaigns(runs, groupId, task.id, arm)).map((x) => x.observation);
}
function roleReceipt(report, role) {
  assert.equal(report.status, "REVIEW_REQUIRED");
  assert.equal(report.role, role);
  assert.equal(report.model, S.model);
  assert.equal(report.modelVersion, S.modelVersion);
  assert.equal(report.accounting.adapter, "CODEX_CHATGPT_SUBSCRIPTION");
  assert.equal(report.accounting.actual_cost_micros, 0);
  const rec = report.accounting.receipt;
  assert.equal(rec.provider, "codex");
  assert.equal(rec.subscription.authMode, "chatgpt");
  assert.equal(rec.subscription.reasoningEffort, S.reasoningEffort);
  return {
    role,
    status: "REVIEW_REQUIRED",
    model: S.model,
    paidCostMicros: 0,
    reportHash: arcFingerprint(report),
    receiptHash: arcFingerprint(rec),
    requestKey: report.accounting.request_key,
  };
}
function scopedRoleKey(task, key) {
  return task.id === benchmarkTasks[0].id ? key : `${task.id}:${key}`;
}
async function authorizedRoleKey(task, campaign, logicalKey) {
  const base = scopedRoleKey(task, logicalKey);
  return arcDb(runs, (db) => {
    const aliases = db
      .prepare("SELECT body FROM arc_decision WHERE campaign_id=? ORDER BY id")
      .all(campaign)
      .map((x) => JSON.parse(x.body))
      .filter(
        (x) =>
          x.action === "CODEX_SUBSCRIPTION_QUOTA_RECHECK" &&
          typeof x.retryKey === "string" &&
          typeof x.key === "string" &&
          x.key.endsWith(`:${base}`),
      );
    if (!aliases.length) return base;
    assert.equal(aliases.length, 1);
    const x = aliases[0];
    assert.equal(x.retryKey, `${x.key}:retry1`);
    const original = db
      .prepare(
        "SELECT state,error,actual_tokens,actual_micros,receipt FROM arc_llm_ledger WHERE campaign_id=? AND request_key=?",
      )
      .get(campaign, x.key);
    assert.equal(original.state, "NOT_DISPATCHED");
    assert.ok(
      [
        "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:subscription_credits",
        "CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:included_usage",
      ].includes(original.error),
    );
    assert.equal(original.actual_tokens, 0);
    assert.equal(original.actual_micros, 0);
    assert.equal(original.receipt, null);
    return `${base}:retry1`;
  });
}
async function callRole(task, campaign, role, logicalKey, observations, previousDecisionKey) {
  const key = await authorizedRoleKey(task, campaign, logicalKey);
  const existing = (await listResearchRoleReports(runs, campaign)).filter((x) => x.report.key === key);
  if (existing.length > 1) throw Error("Duplicate role report");
  if (existing.length === 1) return existing[0].report;
  const context = {
    benchmarkId: groupId,
    taskId: task.id,
    candidates: benchmarkCandidates(task).map(({ timeframe, ...x }) => x),
    priorIds: [...benchmarkPriorEvidenceIds],
    measurements: observations.map((o) => ({ candidateId: o.candidateId, experimentId: o.experimentId })),
    ...(previousDecisionKey
      ? { previousDecisionKey: await authorizedRoleKey(task, campaign, previousDecisionKey) }
      : {}),
  };
  const evidenceIds = [...context.priorIds, ...context.measurements.map((m) => m.experimentId)];
  const input = {
    role,
    key,
    provider: "codex",
    model: S.model,
    modelVersion: S.modelVersion,
    tariffVersion: S.tariffVersion,
    reasoningEffort: S.reasoningEffort,
    evidenceIds,
    framingTokens: 40000,
    maxOutputTokens: 16000,
    maxReasoningTokens: 16000,
    maxCombinedCompletionTokens: 32000,
  };
  const report = await runBenchmarkResearchRoleCodex(runs, campaign, input, binary, context, async (ctx) => {
    const member = await arcDb(runs, (db) =>
      db.prepare("SELECT group_id,logical_key FROM arc_budget_member WHERE campaign_id=?").get(campaign),
    );
    assert.equal(member.group_id, groupId);
    assert.equal(member.logical_key, `benchmark:${task.id}:ARC_LLM_CODEX:roles`);
    assert.equal(ctx.benchmarkId, groupId);
    assert.equal(ctx.taskId, task.id);
    const all = await verifiedObservations(task, "ARC_LLM_CODEX");
    const actual = all
      .filter((x) => x.phase === "DISCOVERY")
      .map((x) => ({ candidateId: x.candidateId, experimentId: x.experimentId }));
    assert.deepEqual(ctx.measurements, actual);
    return new Set(actual.map((x) => x.experimentId));
  });
  return report;
}
async function runArm(task, arm, evaluate) {
  const filename = outcomeName(task, arm);
  if (existsSync(join(root, filename))) {
    const old = await json(join(root, filename));
    assert.deepEqual([...old.observations, ...old.validation], await verifiedObservations(task, arm));
    return old;
  }
  const start = Date.now();
  const all = await verifiedObservations(task, arm),
    observations = all.filter((x) => x.phase === "DISCOVERY"),
    validation = all.filter((x) => x.phase !== "DISCOVERY");
  let status = "COMPLETE",
    stopReason = null,
    roleCampaign = null;
  const c = cfg(task, group.deadlineUtc, false);
  const common = {
    task,
    arm,
    config: c,
    discoveryDatasetPath: datasetPath(task, "discovery"),
    developmentDatasetPath: datasetPath(task, "development"),
    capital: S.capital,
    commissionStressMultiplier: S.commissionStressMultiplier,
    extraSlippageSteps: S.extraSlippageSteps,
  };
  const evalOne = async (candidate, phase, llmHypothesis) =>
    evaluate({
      ...common,
      candidate,
      phase,
      strategyVersion: manifest.sourcePins[candidate.strategy],
      ...(llmHypothesis ? { llmHypothesis } : {}),
    });
  if (arm === "ARC_LLM_CODEX")
    roleCampaign = (
      await createLinkedCampaign(
        runs,
        groupId,
        `benchmark:${task.id}:ARC_LLM_CODEX:roles`,
        cfg(task, group.deadlineUtc, true),
      )
    ).id;
  if (!validation.length) {
    while (observations.length < 8) {
      let candidate = null,
        llmHypothesis = null;
      if (arm !== "ARC_LLM_CODEX") {
        candidate = chooseNextBenchmarkCandidate(task, arm, observations);
        if (!candidate) break;
      } else {
        const n = observations.length,
          rr = n ? "failure" : "generator",
          pKey = `proposal-${n}`;
        const proposal = await callRole(
          task,
          roleCampaign,
          rr,
          pKey,
          observations,
          n ? `critic-${n - 1}` : undefined,
        );
        if ((await campaignStatus(runs, roleCampaign)).state === "PAUSED")
          throw Error("CODEX_SUBSCRIPTION_PAUSED");
        if (proposal.status !== "REVIEW_REQUIRED") {
          status = "REJECTED";
          stopReason = "MODEL_OUTPUT_REJECTED";
          break;
        }
        if (proposal.content.action === "ABSTAIN" || proposal.content.action === "STOP") {
          status = n ? "COMPLETE" : "ABSTAINED";
          stopReason = proposal.content.action;
          break;
        }
        const cKey = `critic-${n}`,
          critic = await callRole(task, roleCampaign, "critic", cKey, observations, pKey);
        if ((await campaignStatus(runs, roleCampaign)).state === "PAUSED")
          throw Error("CODEX_SUBSCRIPTION_PAUSED");
        if (critic.status !== "REVIEW_REQUIRED" || critic.content.action !== "APPROVE") {
          status = "REJECTED";
          stopReason = "CRITIC_REJECTED";
          break;
        }
        const decision = {
          candidateId: proposal.content.candidateId,
          proposer: roleReceipt(proposal, rr),
          critic: {
            ...roleReceipt(critic, "critic"),
            candidateId: critic.content.candidateId,
            approved: true,
          },
        };
        candidate = chooseNextBenchmarkCandidate(task, arm, observations, decision);
        if (!candidate) throw Error("Approved Codex hypothesis not executable under frozen rules");
        const h = proposal.content.proposals[0];
        assert.ok(h);
        llmHypothesis = {
          ...h,
          modelVersion: S.modelVersion,
          promptVersion: "ARC-CODEX-BENCHMARK-ROLE-V1",
          proposalReportHash: arcFingerprint(proposal),
          criticReportHash: arcFingerprint(critic),
          roleCampaignId: roleCampaign,
          proposalKey: proposal.key,
          criticKey: critic.key,
        };
      }
      const o = await evalOne(candidate, "DISCOVERY", llmHypothesis);
      observations.push(o);
      console.log(
        JSON.stringify({ task: task.id, arm, phase: "DISCOVERY", candidate: candidate.id, observation: o }),
      );
    }
    // At the search ceiling the last measured observation must still be interpreted by real LLM.
    if (arm === "ARC_LLM_CODEX" && observations.length === 8) {
      const f = await callRole(task, roleCampaign, "failure", "proposal-8", observations, "critic-7");
      if ((await campaignStatus(runs, roleCampaign)).state === "PAUSED")
        throw Error("CODEX_SUBSCRIPTION_PAUSED");
      stopReason =
        f.status === "REVIEW_REQUIRED" && f.content.action === "STOP"
          ? "FINAL_SEARCH_CEILING_ANALYSIS"
          : "FINAL_SEARCH_CEILING_ANALYSIS_REJECTED";
      if (stopReason === "FINAL_SEARCH_CEILING_ANALYSIS_REJECTED") status = "REJECTED";
    }
  }
  const winner = selectBenchmarkWinner(observations);
  if (winner) {
    const candidate = benchmarkCandidates(task).find((x) => x.id === winner.candidateId);
    assert.ok(candidate);
    for (const phase of ["DEVELOPMENT_BASE", "DEVELOPMENT_COMMISSION", "DEVELOPMENT_SLIPPAGE"].slice(
      validation.length,
    )) {
      const o = await evalOne(candidate, phase);
      validation.push(o);
      console.log(JSON.stringify({ task: task.id, arm, phase, candidate: candidate.id, observation: o }));
    }
  }
  const llm = roleCampaign ? (await campaignStatus(runs, roleCampaign)).budget.llm : null;
  if (llm) {
    assert.equal(llm.actualCostMicros, 0);
    assert.equal(llm.pending, 0);
  }
  const outcome = {
    taskId: task.id,
    arm,
    status,
    observations,
    validation,
    elapsedMs: Date.now() - start,
    llmRequests: llm?.actualRequests ?? 0,
    llmTokens: llm?.actualTokens ?? 0,
    paidCostMicros: 0,
    stopReason,
    roleCampaign,
  };
  summarizeNativeBenchmark([outcome], 0);
  await put(filename, outcome);
  console.log(
    JSON.stringify({
      task: task.id,
      arm,
      state: status,
      search: observations.length,
      validation: validation.length,
      stopReason,
    }),
  );
  return outcome;
}
try {
  await withNativeBenchmarkEvaluator(
    { runs, groupId, owned, strategySourceDir: join(root, "reviewed-sources"), limits: limit, deadline },
    async (evaluate) => {
      for (const task of mode === "pilot" ? benchmarkTasks.slice(0, 1) : benchmarkTasks) {
        for (const arm of S.dispatchOrder) await runArm(task, arm, evaluate);
        const snapshot = summarizeNativeBenchmark(await outcomes(), 0),
          g = await sharedBudgetStatus(runs, groupId);
        assert.ok(g.used.passes <= 440 && g.used.nativeInvocations <= 440 && g.used.costMicros === 0);
        console.log(
          JSON.stringify({
            task: task.id,
            state: "TASK_COMPLETED",
            physical: g.native.actualPasses,
            llm: g.llm.requests,
            report: snapshot,
          }),
        );
      }
    },
  );
  const report = summarizeNativeBenchmark(await outcomes(), 0),
    g = await sharedBudgetStatus(runs, groupId);
  await put(mode === "pilot" ? "pilot-result.json" : "benchmark-result.json", {
    protocolHash: benchmarkProtocolHash,
    groupId,
    report,
    group: g,
  });
  console.log(
    JSON.stringify({
      state: "SESSION_COMPLETE",
      groupId,
      physical: g.native.actualPasses,
      llmRequests: g.llm.requests,
      paidCostMicros: g.llm.actualCostMicros,
    }),
  );
} catch (error) {
  const g = await sharedBudgetStatus(runs, groupId).catch(() => null);
  const report = summarizeNativeBenchmark(await outcomes(), 0);
  await put(`failure-${Date.now()}.json`, {
    error: String(error.message).slice(0, 500),
    group: g,
    report,
  });
  throw error;
}
