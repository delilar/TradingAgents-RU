import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reconcileLlmReservation, runBudgetedLlm } from "../../dist/integrations/osengine/arc-budget.js";
import {
  campaignStatus,
  createCampaign,
  recoverCampaign,
} from "../../dist/integrations/osengine/arc-core.js";

const moduleUrl = new URL("../../dist/integrations/osengine/arc-budget.js", import.meta.url).href;
const tariff = {
  provider: "TEST_ONLY",
  model: "worker",
  modelVersion: "v1",
  version: "price-v1",
  currency: "USD",
  inputMicrosPerMillion: 1_000_000,
  outputMicrosPerMillion: 1_000_000,
  reasoningMicrosPerMillion: 1_000_000,
};
const request = (key) => ({
  key,
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  tariffVersion: tariff.version,
  prompt: "fixture",
  framingTokens: 10,
  maxOutputTokens: 10,
  maxReasoningTokens: 5,
});
const receipt = (key) => ({
  providerRequestId: `worker-${key}`,
  provider: tariff.provider,
  model: tariff.model,
  modelVersion: tariff.modelVersion,
  usage: { inputTokens: 3, outputTokens: 2, reasoningTokens: 1, reasoningIncludedInOutput: true },
});
const config = {
  name: "TEST_ONLY isolated runtime process",
  request: "Test budget reservation across separate local workers",
  mode: "STRATEGY_DISCOVERY",
  market: "MOEX",
  instruments: ["SBER"],
  timeframes: ["Day"],
  protocol: {
    id: "TEST_ONLY",
    version: 1,
    discovery: { from: "2020-01-01", to: "2020-12-31" },
    development: { from: "2021-01-01", to: "2021-12-31" },
    holdout: null,
    data_source: "TEST_ONLY",
    dataset_version: "TEST_ONLY",
    engine_version: "TEST_ONLY",
    commission_percent: 0.05,
    slippage_steps: 1,
    benchmark: "cash",
    min_closed_trades: 1,
    max_drawdown_percent: 20,
    min_profit_factor: 1.2,
    require_sealed_holdout: false,
    require_cost_stress: true,
    multiple_testing_control: true,
  },
  budget: {
    maxHypotheses: 1,
    maxExperimentRuns: 1,
    maxBacktestPasses: 1,
    maxIterations: 1,
    maxWallTimeHours: 1,
    maxHypothesisDepth: 0,
    maxLlmRequests: 1,
    maxTokens: 100,
    maxApiCost: 1,
    maxConcurrentLlmRequests: 2,
    maxConcurrentAgents: 2,
    llmTariffs: [tariff],
  },
  execution: { liveTradingEnabled: false, maxConcurrentOsEngineJobs: 1 },
};

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "arc-budget-process-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runs = join(dir, "runs"),
    campaign = await createCampaign(runs, config);
  return { runs, id: campaign.id };
}

function launch(t, runs, id, key, crash) {
  const script = `import {runBudgetedLlm} from ${JSON.stringify(moduleUrl)};
const [runs,id,rawReq,rawReceipt,crash]=process.argv.slice(1);
try { await runBudgetedLlm(runs,id,JSON.parse(rawReq),async()=>{
  process.stdout.write('DISPATCH\\n');
  if(crash==='yes') await new Promise(()=>setInterval(()=>{},1000));
  await new Promise(r=>setTimeout(r,150));
  return {...JSON.parse(rawReceipt),value:'TEST_ONLY'};
}); process.stdout.write('SETTLED\\n'); }
catch(error) { process.stdout.write('DENIED:'+String(error.message)+'\\n'); }`;
  const child = spawn(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      script,
      runs,
      id,
      JSON.stringify(request(key)),
      JSON.stringify(receipt(key)),
      crash ? "yes" : "no",
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
  });
  let output = "",
    errors = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (s) => {
    output += s;
  });
  child.stderr.on("data", (s) => {
    errors += s;
  });
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, output, errors }));
  return { child, done, output: () => output };
}

test("two separate local processes cannot both consume one LLM request reservation", {
  timeout: 20000,
}, async (t) => {
  const { runs, id } = await fixture(t);
  const a = launch(t, runs, id, "a", false),
    b = launch(t, runs, id, "b", false);
  const children = await Promise.all([a.done, b.done]);
  assert.ok(
    children.every((c) => c.code === 0),
    JSON.stringify(children),
  );
  const outputs = children.map((c) => c.output).join("\n");
  assert.equal((outputs.match(/DISPATCH\n/g) ?? []).length, 1);
  assert.equal((outputs.match(/SETTLED\n/g) ?? []).length, 1);
  assert.match(outputs, /DENIED:BUDGET_EXHAUSTED/);
  const status = await campaignStatus(runs, id);
  assert.equal(status.state, "BUDGET_EXHAUSTED");
  assert.equal(status.budget.llm.requests, 1);
  assert.equal(status.budget.llm.actualTokens, 5);
  assert.equal(status.budget.llm.reservedTokens, 0);
});

test("real local worker termination after dispatch preserves the unknown reservation on restart", {
  timeout: 20000,
}, async (t) => {
  const { runs, id } = await fixture(t);
  const worker = launch(t, runs, id, "crash", true);
  const deadline = Date.now() + 10000;
  while (!worker.output().includes("DISPATCH\n")) {
    assert.equal(worker.child.exitCode, null, "Worker exited before durable reservation");
    assert.equal(worker.child.signalCode, null, "Worker stopped before durable reservation");
    assert.ok(Date.now() < deadline, "Worker did not reach dispatch before timeout");
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.equal((await campaignStatus(runs, id)).budget.llm.reservedTokens, 32);
  assert.equal(worker.child.kill(), true);
  await worker.done;
  await recoverCampaign(runs, id, async () => assert.fail("No native work to recover"));
  let status = await campaignStatus(runs, id);
  assert.equal(status.budget.llm.uncertain, 1);
  assert.equal(status.budget.llm.reservedTokens, 32);
  assert.equal(status.budget.llm.actualTokens, 0);
  await assert.rejects(
    runBudgetedLlm(runs, id, request("crash"), async () => assert.fail("Must not retry after crash")),
  );
  await reconcileLlmReservation(runs, id, "crash", receipt("crash"));
  await reconcileLlmReservation(runs, id, "crash", receipt("crash"));
  status = await campaignStatus(runs, id);
  assert.equal(status.budget.llm.uncertain, 0);
  assert.equal(status.budget.llm.reservedTokens, 0);
  assert.equal(status.budget.llm.actualTokens, 5);
  assert.equal(status.budget.llm.requests, 1);
});
