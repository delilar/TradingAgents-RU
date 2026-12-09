// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { isAbsolute } from "node:path";
import { z } from "zod";
import {
  type ArcConfig,
  type ArcExecutionResult,
  type ArcJob,
  type ArcPlan,
  arcPlan,
  campaignStatus,
  planCampaign,
  runCampaign,
} from "./arc-core.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import type { OwnedCompile } from "./arc-local-worker.js";
import { bindOwnedNativeGuard } from "./arc-owned-guard.js";
import { arcDb, hasArcGenerationCycle } from "./arc-storage.js";

export { hasArcGenerationCycle } from "./arc-storage.js";

import { developmentDataAllowed, recordDataExposure } from "./data-exposure.js";
import { declarationCSharp } from "./declarative-strategy.js";
import { assertPinnedNativeEngine } from "./experiment-provenance.js";
import { getExperiment, getExperimentArtifact } from "./experiment-store.js";
import { checkDevelopmentArchive } from "./final-registry.js";
import { generatedTemplateIdentity } from "./generation.js";
import { generatedRobotSource } from "./generation-template.js";
import { generationWorkflowInput, runGenerationWorkflow } from "./generation-workflow.js";
import { normalizeOptimizerReport, optimizerGrid, optimizerInput, phaseSchema } from "./optimizer-report.js";
import { readPinnedOsDataSet } from "./osdata.js";
import { testerInput } from "./tester.js";
import { validationInput } from "./validation.js";

const sha = z.string().regex(/^sha256:[0-9a-f]{64}$/);
export const arcGenerationCycleInput = z.strictObject({
  workflow: generationWorkflowInput,
  discovery_dataset_path: z.string().refine(isAbsolute),
  discovery_dataset_version: sha,
  development_dataset_path: z.string().refine(isAbsolute),
  development_dataset_version: sha,
});
type Inputs = z.infer<typeof arcGenerationCycleInput>;
type Workflow = Inputs["workflow"];
function identity(w: Workflow) {
  const g = w.generation;
  const suffix = generatedTemplateIdentity(g.model, g.declaration);
  const name = `TA_Gen_${suffix}`;
  const source = g.declaration ? declarationCSharp(name, g.declaration) : generatedRobotSource(name, g.model);
  return {
    strategy: name,
    generated_id: `gen_${suffix}`,
    strategyVersion: `sha256:${createHash("sha256").update(source).digest("hex")}`,
  };
}
function same(a: unknown, b: unknown, name: string) {
  if (arcFingerprint(a) !== arcFingerprint(b)) throw Error(`Generation cycle ${name} mismatch`);
}
function pin(config: ArcConfig, ticker: string, interval: { from: string; to: string }) {
  return config.protocol.dataset_pins?.find(
    (p) => p.ticker === ticker && p.timeframe === "Day" && p.from === interval.from && p.to === interval.to,
  )?.dataset_version;
}
export function generationCyclePlan(config: ArcConfig, hypothesisId: string, input: Inputs): ArcPlan {
  const w = input.workflow;
  const g = w.generation,
    c = w.calibration,
    v = w.control,
    i = identity(w);
  if (
    !g.force_new ||
    !g.compile ||
    !g.register ||
    g.enable_position_sizing ||
    c.strategy ||
    c.generated_id ||
    c.hypothesis
  )
    throw Error(
      "Generation cycle requires explicit reviewed generation, compile and register; no reuse or sizing override",
    );
  if (config.protocol.conditional_execution_model)
    throw Error("Generation cycle does not support conditional native policies");
  same({ from: c.from, to: c.to }, config.protocol.discovery, "discovery interval");
  same({ from: v.from, to: v.to }, config.protocol.development, "development interval");
  if (v.from <= c.to || !config.instruments.includes(c.ticker) || !config.timeframes.includes("Day"))
    throw Error("Generation cycle requires ordered pinned daily development universe");
  if (
    input.discovery_dataset_version !== pin(config, c.ticker, c) ||
    input.development_dataset_version !== pin(config, c.ticker, v)
  )
    throw Error("Generation cycle requires both exact frozen dataset pins");
  if (
    c.commission_percent !== config.protocol.commission_percent ||
    c.slippage_steps !== config.protocol.slippage_steps ||
    v.min_trades !== config.protocol.min_closed_trades ||
    v.max_drawdown_percent !== config.protocol.max_drawdown_percent ||
    v.commission_stress_multiplier <= 1 ||
    v.extra_slippage_steps < 1 ||
    c.commission_percent * v.commission_stress_multiplier > 10 ||
    c.slippage_steps + v.extra_slippage_steps > 100
  )
    throw Error("Generation cycle violates frozen execution and stress criteria");
  if (c.phases.iterations !== 2 || c.phases.last_in_sample)
    throw Error("Generation cycle requires two complete walk-forward iterations");
  const spec = optimizerInput.parse({ ...c, generated_id: i.generated_id, hypothesis: g.hypothesis });
  const passes = 1 + optimizerGrid(spec).passes + 3;
  if (
    config.budget.maxBacktestPasses < passes ||
    config.budget.maxExperimentRuns < 5 ||
    config.budget.maxIterations < 1
  )
    throw Error("Generation cycle budget cannot reserve all initial, optimizer and stress invocations");
  return {
    hypothesisId,
    kind: "generation_cycle",
    strategy: i.strategy,
    strategyVersion: i.strategyVersion,
    ticker: c.ticker,
    timeframe: "Day",
    from: c.from,
    to: c.to,
    datasetVersion: input.discovery_dataset_version,
    engineVersion: config.protocol.engine_version,
    parameters: {
      generated_id: i.generated_id,
      workflow_hash: arcFingerprint(w),
      development_dataset_version: input.development_dataset_version,
    },
    execution: {
      long_only: true,
      source: "osdata",
      capital: c.capital,
      dataset_path: input.discovery_dataset_path,
      development_dataset_path: input.development_dataset_path,
    },
    commissionPercent: c.commission_percent,
    slippageSteps: c.slippage_steps,
    estimatedPasses: passes,
    payload: input,
  };
}
export function assertGenerationCyclePlan(config: ArcConfig, plan: ArcPlan) {
  const input = arcGenerationCycleInput.parse(plan.payload);
  same(plan, generationCyclePlan(config, plan.hypothesisId, input), "immutable identity");
}
async function checkPartitions(runs: string, input: Inputs) {
  const w = input.workflow;
  if (
    !(await developmentDataAllowed(runs, w.calibration.ticker, w.calibration.from, w.calibration.to)) ||
    !(await developmentDataAllowed(runs, w.calibration.ticker, w.control.from, w.control.to))
  )
    throw Error("Generation cycle cannot access protected intervals");
}
export async function planArcGenerationCycle(
  runs: string,
  campaignId: string,
  hypothesisId: string,
  raw: unknown,
) {
  const input = arcGenerationCycleInput.parse(raw),
    campaign = await campaignStatus(runs, campaignId);
  if (
    campaign.state !== "DRAFT" ||
    campaign.jobs.length ||
    campaign.hypotheses.length !== 1 ||
    campaign.hypotheses[0]?.id !== hypothesisId
  )
    throw Error("Generation cycle requires an empty DRAFT queue with one frozen hypothesis");
  await checkPartitions(runs, input);
  return planCampaign(runs, campaignId, [generationCyclePlan(campaign.config, hypothesisId, input)]);
}
const workflowId = z.string().regex(/^workflow_[0-9a-f]{32}$/);
const initialId = z.string().regex(/^ta_[0-9a-f]{32}$/);
const optimizerId = z.string().regex(/^opt_[0-9a-f]{32}$/);
const validationId = z.string().regex(/^val_[0-9a-f]{32}$/);
const resultShape = z.object({
  status: z.literal("completed"),
  initial: initialId,
  calibration: optimizerId,
  validation: validationId,
  generated: z.object({
    status: z.literal("registered"),
    id: z.string(),
    class_name: z.string(),
    source_sha256: z.string(),
    execution: z.literal("HISTORICAL_ONLY"),
  }),
});
async function archivedIdentity(
  runs: string,
  id: string,
  p: ArcPlan,
  expectedKind: string,
  from: string,
  to: string,
  dataset: string,
) {
  if (!(await checkDevelopmentArchive(runs, id))) throw Error("Generation cycle archive missing");
  const meta = await getExperiment(runs, id);
  if (
    meta.status !== "completed" ||
    meta.kind !== expectedKind ||
    meta.strategy_version !== p.strategyVersion ||
    meta.engine_version !== p.engineVersion ||
    meta.mcp_api_version !== "V2" ||
    meta.from_date !== from ||
    meta.to_date !== to ||
    meta.timeframe !== "Day" ||
    ![p.ticker, `MOEX:${p.ticker}`].includes(String(meta.instrument))
  )
    throw Error("Generation cycle archive identity mismatch");
  const d = z
    .object({ sha256: z.string(), ticker: z.string(), timeframe: z.string().optional() })
    .parse(await getExperimentArtifact(runs, id, "dataset.json"));
  if (`sha256:${d.sha256}` !== dataset || d.ticker !== p.ticker || (d.timeframe ?? "Day") !== "Day")
    throw Error("Generation cycle archived dataset differs from its frozen pin");
}
export async function reconcileArcGenerationCycle(
  runs: string,
  p: ArcPlan,
  rawId: string,
  jobId: string,
): Promise<ArcExecutionResult> {
  const id = workflowId.parse(rawId),
    input = arcGenerationCycleInput.parse(p.payload),
    w = input.workflow,
    i = identity(w);
  await checkPartitions(runs, input);
  const report = await arcDb(runs, (db) => {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_report'").get())
      throw Error("Generation workflow report missing");
    const row = db.prepare("SELECT body,created_at FROM agent_report WHERE id=?").get(id);
    const ledger = db.prepare("SELECT campaign_id,created_at FROM arc_ledger WHERE job_id=?").get(jobId);
    if (!row || !ledger || String(row.created_at) < String(ledger.created_at))
      throw Error("Generation workflow report missing or predates reservation");
    const parsed = z
      .object({
        plan: generationWorkflowInput,
        result: resultShape,
        arc_owner: z.strictObject({ campaignId: z.string(), jobId: z.string() }),
      })
      .parse(JSON.parse(String(row.body)));
    same(parsed.arc_owner, { campaignId: String(ledger.campaign_id), jobId }, "workflow reservation owner");
    return parsed;
  });
  same(report.plan, w, "archived workflow plan");
  const r = report.result;
  same(
    { id: r.generated.id, class: r.generated.class_name, source: `sha256:${r.generated.source_sha256}` },
    { id: i.generated_id, class: i.strategy, source: i.strategyVersion },
    "archived generated identity",
  );
  await archivedIdentity(runs, r.initial, p, "backtest", p.from, p.to, p.datasetVersion);
  await archivedIdentity(runs, r.calibration, p, "optimization", p.from, p.to, p.datasetVersion);
  const initial = z
    .object({ spec: testerInput, strategy: z.string() })
    .parse(await getExperimentArtifact(runs, r.initial, "request.json"));
  const c = w.calibration;
  same(
    {
      ticker: initial.spec.ticker,
      from: initial.spec.from,
      to: initial.spec.to,
      fast: initial.spec.fast,
      slow: initial.spec.slow,
      capital: initial.spec.capital,
      commission: initial.spec.commission_percent,
      slippage: initial.spec.slippage_steps,
      generated: initial.spec.generated_id,
      strategy: initial.strategy,
    },
    {
      ticker: c.ticker,
      from: c.from,
      to: c.to,
      fast: c.fast.start,
      slow: c.slow.start,
      capital: c.capital,
      commission: c.commission_percent,
      slippage: c.slippage_steps,
      generated: i.generated_id,
      strategy: i.strategy,
    },
    "initial request",
  );
  const calibration = optimizerInput.parse(await getExperimentArtifact(runs, r.calibration, "request.json"));
  same(
    calibration,
    optimizerInput.parse({ ...c, generated_id: i.generated_id, hypothesis: w.generation.hypothesis }),
    "optimizer request",
  );
  const config = z
    .object({ phases: z.array(phaseSchema) })
    .parse(await getExperimentArtifact(runs, r.calibration, "optimizer-config.json"));
  const phases = normalizeOptimizerReport(
    await getExperimentArtifact(runs, r.calibration, "osoptimizer-report.json"),
    calibration,
    config.phases,
  );
  if (!(await checkDevelopmentArchive(runs, r.validation)))
    throw Error("Generation cycle validation archive missing");
  const validationMeta = await getExperiment(runs, r.validation);
  if (
    validationMeta.kind !== "validation" ||
    validationMeta.status !== "completed" ||
    !("parent_id" in validationMeta) ||
    validationMeta.parent_id !== r.calibration
  )
    throw Error("Generation cycle validation archive dependency mismatch");
  const storedPlan = z
    .object({ ...validationInput.shape })
    .parse(await getExperimentArtifact(runs, r.validation, "plan.json"));
  const plan = validationInput.parse(storedPlan);
  same(
    plan,
    validationInput.parse({ ...w.control, calibration_run: r.calibration }),
    "validation dependency",
  );
  const validation = z
    .object({
      status: z.literal("completed"),
      calibration_run: optimizerId,
      scenarios: z
        .array(
          z.object({
            name: z.string(),
            status: z.literal("completed"),
            run: initialId,
          }),
        )
        .max(3),
      verdict: z.enum(["ACCEPT", "REJECT", "NEEDS_MORE_TESTING"]),
    })
    .parse(await getExperimentArtifact(runs, r.validation, "summary.json"));
  same(validation.calibration_run, r.calibration, "validation calibration link");
  const selected = phases
    .filter((phase) => phase.type === "InSample")
    .at(-1)
    ?.candidates.find((candidate) => candidate.eligible);
  same(
    validation.scenarios.map((s) => s.name),
    selected ? ["base", "higher_commission", "higher_slippage"] : [],
    "three stress scenarios",
  );
  if (!selected && validation.verdict !== "NEEDS_MORE_TESTING")
    throw Error("Generation cycle invalid verdict without frozen training candidate");
  if (
    new Set(validation.scenarios.map((s) => s.run)).size !== validation.scenarios.length ||
    validation.scenarios.some((s) => s.run === r.initial)
  )
    throw Error("Generation cycle requires distinct native scenario IDs");
  await arcDb(runs, (db) => {
    const ledger = db.prepare("SELECT created_at FROM arc_ledger WHERE job_id=?").get(jobId);
    for (const archive of [
      r.initial,
      r.calibration,
      r.validation,
      ...validation.scenarios.map((s) => s.run),
    ]) {
      const row = db.prepare("SELECT created_at FROM experiment WHERE id=?").get(archive);
      if (!ledger || !row || String(row.created_at) < String(ledger.created_at))
        throw Error("Generation archive predates reservation");
    }
  });
  for (const s of validation.scenarios) {
    if (!selected) throw Error("Generation cycle cannot stress test without frozen training candidate");
    await archivedIdentity(
      runs,
      s.run,
      p,
      "backtest",
      w.control.from,
      w.control.to,
      input.development_dataset_version,
    );
    const actual = z
      .object({ spec: testerInput, strategy: z.string() })
      .parse(await getExperimentArtifact(runs, s.run, "request.json"));
    same(
      {
        generated: actual.spec.generated_id,
        strategy: actual.strategy,
        ticker: actual.spec.ticker,
        from: actual.spec.from,
        to: actual.spec.to,
        fast: actual.spec.fast,
        slow: actual.spec.slow,
        capital: actual.spec.capital,
        commission: actual.spec.commission_percent,
        slippage: actual.spec.slippage_steps,
      },
      {
        generated: i.generated_id,
        strategy: i.strategy,
        ticker: c.ticker,
        from: w.control.from,
        to: w.control.to,
        fast: selected.fast,
        slow: selected.slow,
        capital: c.capital,
        commission:
          s.name === "higher_commission"
            ? c.commission_percent * w.control.commission_stress_multiplier
            : c.commission_percent,
        slippage:
          s.name === "higher_slippage" ? c.slippage_steps + w.control.extra_slippage_steps : c.slippage_steps,
      },
      "stress scenario request",
    );
  }
  return {
    experimentId: r.validation,
    workflowId: id,
    actualPasses:
      1 + phases.reduce((n, phase) => n + phase.candidates.length, 0) + validation.scenarios.length,
    actualInvocations: 2 + validation.scenarios.length,
    verdict: validation.verdict === "ACCEPT" ? "NEEDS_MORE_TESTING" : validation.verdict,
    findings: [
      {
        type: "ARCHIVED_GENERATION_CYCLE",
        initial: r.initial,
        calibration: r.calibration,
        validation: r.validation,
      },
    ],
  };
}
/** Trusted injected adapter only. No real provider/native adapter enabled until pre-dispatch dataset pin verification exists. */
export async function runArcGenerationCycle(
  runs: string,
  campaignId: string,
  invoke: (workflow: Workflow, job: ArcJob) => Promise<string>,
) {
  if (!(await hasArcGenerationCycle(runs, campaignId))) throw Error("Unknown generation cycle controller");
  return runCampaign(runs, campaignId, async (job) => {
    if (job.plan.kind !== "generation_cycle")
      throw Error("Generation cycle controller received unrelated queue job");
    const input = arcGenerationCycleInput.parse(job.plan.payload);
    await checkPartitions(runs, input);
    await recordDataExposure(runs, {
      campaign: campaignId,
      actor: "arc-generation-cycle",
      instrument: job.plan.ticker,
      from: input.workflow.control.from,
      to: input.workflow.control.to,
      purpose: "DEVELOPMENT",
      evidence: job.id,
    });
    job.signal?.throwIfAborted();
    const id = await invoke(input.workflow, job);
    return reconcileArcGenerationCycle(runs, job.plan, id, job.id);
  });
}

/** Operator-only historical adapter. Local pins are verified before reserving a native slot; the
 * generation workflow and each actual native dispatcher verify them again. No data download or
 * unverified dataset substitution is allowed. Archive settlement remains authoritative. */
export async function runPinnedNativeArcGenerationCycle(
  env: NodeJS.ProcessEnv,
  runs: string,
  campaignId: string,
  ownership?: {
    signal: AbortSignal;
    attest: () => Promise<unknown>;
    verify: (status: unknown) => unknown;
    compile?: OwnedCompile;
  },
) {
  ownership?.signal.throwIfAborted();
  await ownership?.attest();
  const campaign = await campaignStatus(runs, campaignId);
  if (["COMPLETED", "CANCELLED", "FAILED", "BUDGET_EXHAUSTED"].includes(campaign.state)) return campaign;
  const body = await arcDb(runs, (db) =>
    db
      .prepare(
        "SELECT body FROM arc_job WHERE campaign_id=? AND json_extract(body,'$.kind')='generation_cycle'",
      )
      .get(campaignId),
  );
  if (!body) throw Error("Unknown generation cycle controller");
  const p = arcPlan.parse(JSON.parse(String(body.body)));
  assertGenerationCyclePlan(campaign.config, p);
  const input = arcGenerationCycleInput.parse(p.payload);
  await checkPartitions(runs, input);
  const pins = {
    discovery: { path: input.discovery_dataset_path, version: input.discovery_dataset_version },
    development: { path: input.development_dataset_path, version: input.development_dataset_version },
    engineVersion: p.engineVersion,
  };
  await assertPinnedNativeEngine(env, pins.engineVersion);
  // Record both allowed intervals before the first candle byte is read. Each insertion
  // atomically refuses an overlapping final reservation. A competing final freeze cannot
  // overtake this preflight; a failed preflight conservatively retains development exposure.
  await recordDataExposure(runs, {
    campaign: campaignId,
    actor: "arc-compound-preflight",
    instrument: p.ticker,
    from: input.workflow.calibration.from,
    to: input.workflow.calibration.to,
    purpose: "DISCOVERY",
    evidence: p.strategyVersion,
  });
  await recordDataExposure(runs, {
    campaign: campaignId,
    actor: "arc-compound-preflight",
    instrument: p.ticker,
    from: input.workflow.control.from,
    to: input.workflow.control.to,
    purpose: "DEVELOPMENT",
    evidence: p.strategyVersion,
  });
  await readPinnedOsDataSet(env, input.workflow.calibration, pins.discovery);
  await readPinnedOsDataSet(
    env,
    {
      ticker: input.workflow.calibration.ticker,
      from: input.workflow.control.from,
      to: input.workflow.control.to,
    },
    pins.development,
  );
  // The guarded adapter does not retry an unknown native invocation; core holds its reservation.
  return runArcGenerationCycle(runs, campaignId, async (workflow, job) => {
    const signal = ownership
      ? AbortSignal.any([ownership.signal, ...(job.signal ? [job.signal] : [])])
      : job.signal;
    signal?.throwIfAborted();
    await ownership?.attest();
    const release = ownership
      ? bindOwnedNativeGuard(env, ownership.attest, ownership.verify, ownership.compile)
      : undefined;
    try {
      const result = await runGenerationWorkflow(env, workflow, runs, signal, {
        ...pins,
        arcOwner: { campaignId, jobId: job.id },
      });
      signal?.throwIfAborted();
      await ownership?.attest();
      return result.workflow_id;
    } finally {
      release?.();
    }
  });
}
