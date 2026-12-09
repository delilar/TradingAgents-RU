// SPDX-License-Identifier: Apache-2.0

import { access } from "node:fs/promises";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  type ArcExecutionResult,
  type ArcExecutor,
  type ArcPlan,
  addHypothesis,
  arcFingerprint,
  arcHypothesis,
  arcPlan,
  campaignStatus,
  pinnedDatasetVersion,
  planCampaign,
  runCampaign,
  transitionCampaign,
} from "./arc-core.js";
import { checkedOptimizerPlan } from "./arc-execution.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { getExperimentArtifact } from "./experiment-store.js";
import { normalizeOptimizerReport, optimizerGrid, optimizerInput, phaseSchema } from "./optimizer-report.js";

const criteria = z.strictObject({
  min_trades: z.number().int().min(1).max(1000),
  max_drawdown_percent: z.number().positive().max(100),
  commission_stress_multiplier: z.number().gt(1).max(5),
  extra_slippage_steps: z.number().int().min(1).max(30),
});
export const stagedResearchInput = z.strictObject({
  selection_rule: z
    .literal("LATEST_IN_SAMPLE_FIRST_ELIGIBLE_NATIVE_RANK")
    .default("LATEST_IN_SAMPLE_FIRST_ELIGIBLE_NATIVE_RANK"),
  hypothesis: arcHypothesis,
  optimization: arcPlan.omit({ hypothesisId: true }).extend({ kind: z.literal("optimization") }),
  validation: arcPlan
    .omit({ hypothesisId: true, parameters: true, payload: true })
    .extend({ kind: z.literal("validation"), criteria }),
});
export type StagedResearchInput = z.infer<typeof stagedResearchInput>;
export function estimateStagedPasses(input: unknown) {
  const workflow = stagedResearchInput.parse(input),
    spec = checkedOptimizerPlan({
      id: "preregistered",
      campaignId: "not-started",
      plan: { ...workflow.optimization, hypothesisId: "not-created" },
    });
  const optimization = optimizerGrid(spec).passes;
  if (workflow.validation.estimatedPasses !== 3)
    throw new Error("Development validation must reserve all three stress passes");
  return {
    optimization,
    validation: 3 as const,
    total: optimization + 3,
    nativeInvocations: 4 as const,
    compoundJobs: 2 as const,
  };
}
type StageStatus =
  | "READY"
  | "OPTIMIZATION_PLANNED"
  | "VALIDATION_PLANNED"
  | "PAUSED"
  | "RECONCILIATION_REQUIRED"
  | "INSUFFICIENT_DATA"
  | "COMPLETED"
  | "STOPPED";
type StagedState = {
  blueprint: StagedResearchInput;
  hash: string;
  status: StageStatus;
  budget: ReturnType<typeof estimateStagedPasses>;
  hypothesisId: string | null;
  optimizationJob: string | null;
  validationJob: string | null;
  calibrationRun: string | null;
  frozen: { fast: number; slow: number } | null;
  outcome: string | null;
  reason: string | null;
};

async function withStagedStore<T>(runs: string, fn: Parameters<typeof arcDb<T>>[1]) {
  return arcDb(runs, (db) => {
    db.exec(`CREATE TABLE IF NOT EXISTS arc_staged (
      campaign_id TEXT PRIMARY KEY REFERENCES arc_campaign(id), blueprint TEXT NOT NULL, blueprint_hash TEXT NOT NULL,
      status TEXT NOT NULL, budget TEXT NOT NULL, hypothesis_id TEXT, optimization_job TEXT, validation_job TEXT,
      calibration_run TEXT, frozen TEXT, outcome TEXT, reason TEXT
    ) STRICT;`);
    if (
      !db
        .prepare("PRAGMA table_info(arc_staged)")
        .all()
        .some((column) => column.name === "reason")
    )
      db.exec("ALTER TABLE arc_staged ADD COLUMN reason TEXT");
    return fn(db);
  });
}
async function load(runs: string, campaign: string): Promise<StagedState | null> {
  return withStagedStore(runs, (db) => {
    const row = db.prepare("SELECT * FROM arc_staged WHERE campaign_id=?").get(campaign);
    return row
      ? {
          blueprint: stagedResearchInput.parse(JSON.parse(String(row.blueprint))),
          hash: String(row.blueprint_hash),
          status: String(row.status) as StageStatus,
          budget: JSON.parse(String(row.budget)) as StagedState["budget"],
          hypothesisId: row.hypothesis_id === null ? null : String(row.hypothesis_id),
          optimizationJob: row.optimization_job === null ? null : String(row.optimization_job),
          validationJob: row.validation_job === null ? null : String(row.validation_job),
          calibrationRun: row.calibration_run === null ? null : String(row.calibration_run),
          frozen: row.frozen === null ? null : (JSON.parse(String(row.frozen)) as StagedState["frozen"]),
          outcome: row.outcome === null ? null : String(row.outcome),
          reason: row.reason === null ? null : String(row.reason),
        }
      : null;
  });
}
async function save(runs: string, campaign: string, s: StagedState) {
  await withStagedStore(runs, (db) =>
    arcTransaction(db, () =>
      db
        .prepare(
          `UPDATE arc_staged SET status=?,hypothesis_id=?,optimization_job=?,validation_job=?,calibration_run=?,frozen=?,outcome=?,reason=? WHERE campaign_id=? AND blueprint_hash=?`,
        )
        .run(
          s.status,
          s.hypothesisId,
          s.optimizationJob,
          s.validationJob,
          s.calibrationRun,
          s.frozen ? JSON.stringify(s.frozen) : null,
          s.outcome,
          s.reason,
          campaign,
          s.hash,
        ),
    ),
  );
}

/** Controller detection is read-only and does not initialize an archive or reserve resources. */
export async function hasStagedResearch(runs: string, campaignId: string): Promise<boolean> {
  const file = join(dirname(runs), "experiments.sqlite");
  try {
    await access(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='arc_staged'").get())
      return false;
    return !!db.prepare("SELECT 1 FROM arc_staged WHERE campaign_id=?").get(campaignId);
  } finally {
    db.close();
  }
}

/** Registers the entire optimization + three-stress envelope before any native execution. */
export async function prepareStagedResearch(runs: string, campaignId: string, input: unknown) {
  const blueprint = stagedResearchInput.parse(input),
    hash = arcFingerprint(blueprint);
  const controlledByLoop = await arcDb(
    runs,
    (db) =>
      !!db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='arc_loop'").get() &&
      !!db.prepare("SELECT 1 FROM arc_loop WHERE campaign_id=?").get(campaignId),
  );
  if (controlledByLoop)
    throw new Error(
      "Campaign is already controlled by the screening research loop; create a separate staged campaign",
    );
  const existing = await load(runs, campaignId);
  if (existing) {
    if (existing.hash !== hash) throw new Error("Staged research blueprint is immutable");
    return existing;
  }
  const c = await campaignStatus(runs, campaignId),
    budget = estimateStagedPasses(blueprint);
  if (c.state !== "DRAFT" || c.jobs.length || c.hypotheses.length)
    throw new Error("Staged research requires a new empty campaign");
  if (
    c.config.budget.maxBacktestPasses < budget.total ||
    c.config.budget.maxExperimentRuns < budget.nativeInvocations ||
    c.config.budget.maxIterations < budget.compoundJobs
  )
    throw new Error("Frozen campaign budget cannot cover optimization and all three validation scenarios");
  for (const p of [blueprint.optimization, blueprint.validation]) {
    const window = p.kind === "validation" ? c.config.protocol.development : c.config.protocol.discovery;
    if (
      !c.config.instruments.includes(p.ticker) ||
      p.timeframe !== "Day" ||
      !c.config.timeframes.includes(p.timeframe) ||
      p.from < window.from ||
      p.to > window.to ||
      p.from >= p.to
    )
      throw new Error("Staged plan violates frozen dataset partitions/universe");
    if (
      p.datasetVersion !== pinnedDatasetVersion(c.config, p) ||
      p.engineVersion !== c.config.protocol.engine_version ||
      p.commissionPercent !== c.config.protocol.commission_percent ||
      p.slippageSteps !== c.config.protocol.slippage_steps
    )
      throw new Error("Staged plan conflicts with frozen protocol identity/costs");
  }
  const opt = blueprint.optimization,
    dev = blueprint.validation;
  if (
    dev.from <= opt.to ||
    dev.ticker !== opt.ticker ||
    dev.timeframe !== opt.timeframe ||
    dev.strategy !== opt.strategy ||
    dev.strategyVersion !== opt.strategyVersion ||
    dev.engineVersion !== opt.engineVersion
  )
    throw new Error("Development validation must follow calibration with the same frozen robot identity");
  if (
    dev.execution.capital !== opt.execution.capital ||
    dev.execution.source !== opt.execution.source ||
    dev.execution.long_only !== opt.execution.long_only
  )
    throw new Error("Development validation must preserve capital/source/long-only execution rules");
  if (
    dev.criteria.min_trades !== c.config.protocol.min_closed_trades ||
    dev.criteria.max_drawdown_percent !== c.config.protocol.max_drawdown_percent
  )
    throw new Error("Development validation criteria differ from frozen policy");
  if (
    opt.commissionPercent * dev.criteria.commission_stress_multiplier > 10 ||
    opt.slippageSteps + dev.criteria.extra_slippage_steps > 100
  )
    throw new Error("Development stress costs exceed native tester bounds");
  if (blueprint.hypothesis.parentId)
    throw new Error("Initial staged hypothesis cannot depend on another campaign");
  const s: StagedState = {
    blueprint,
    hash,
    status: "READY",
    budget,
    hypothesisId: null,
    optimizationJob: null,
    validationJob: null,
    calibrationRun: null,
    frozen: null,
    outcome: null,
    reason: null,
  };
  await withStagedStore(runs, (db) =>
    db
      .prepare("INSERT INTO arc_staged VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        campaignId,
        JSON.stringify(blueprint),
        hash,
        s.status,
        JSON.stringify(budget),
        null,
        null,
        null,
        null,
        null,
        null,
        null,
      ),
  );
  return s;
}

/** Reads only optimizer archive training output; no closed final holdout is used to choose parameters. */
export async function resolveStagedCandidate(
  runs: string,
  calibrationRun: string,
  workflow: StagedResearchInput,
) {
  const expected = optimizerInput.parse(workflow.optimization.payload),
    spec = optimizerInput.parse(await getExperimentArtifact(runs, calibrationRun, "request.json"));
  if (arcFingerprint(spec) !== arcFingerprint(expected))
    throw new Error("Completed calibration request does not match immutable staged optimization");
  const summary = z
    .object({ status: z.literal("completed"), run: z.literal(calibrationRun) })
    .parse(await getExperimentArtifact(runs, calibrationRun, "summary.json"));
  void summary;
  const schedule = z
    .object({ phases: z.array(phaseSchema) })
    .parse(await getExperimentArtifact(runs, calibrationRun, "optimizer-config.json"));
  const phases = normalizeOptimizerReport(
    await getExperimentArtifact(runs, calibrationRun, "osoptimizer-report.json"),
    spec,
    schedule.phases,
  );
  const candidate = phases
    .filter((phase) => phase.type === "InSample")
    .at(-1)
    ?.candidates.find((candidate) => candidate.eligible);
  if (
    candidate &&
    ![
      candidate.fast,
      candidate.slow,
      candidate.net_profit,
      candidate.profit_factor,
      candidate.sharpe,
      candidate.max_drawdown_percent,
    ].every(Number.isFinite)
  )
    throw new Error("Native candidate contains non-finite selection metrics");
  return candidate ? { fast: candidate.fast, slow: candidate.slow } : null;
}
type CandidateResolver = (
  runs: string,
  calibrationRun: string,
  workflow: StagedResearchInput,
) => Promise<{ fast: number; slow: number } | null>;

function validationPlan(s: StagedState): ArcPlan {
  if (!s.hypothesisId || !s.calibrationRun || !s.frozen)
    throw new Error("Frozen candidate and calibration reference are required");
  const { criteria, ...template } = s.blueprint.validation;
  return {
    ...template,
    hypothesisId: s.hypothesisId,
    parameters: { ...s.frozen, ...criteria },
    payload: { calibration_run: s.calibrationRun, from: template.from, to: template.to, ...criteria },
  };
}

async function auditedInsufficientOutcome(runs: string, campaignId: string, s: StagedState) {
  if (!s.calibrationRun || s.validationJob)
    throw new Error("Cannot claim no candidate after validation planning");
  if ((await resolveStagedCandidate(runs, s.calibrationRun, s.blueprint)) !== null)
    throw new Error("Insufficient-data outcome disagrees with normalized archival candidate selection");
  await withStagedStore(runs, (db) =>
    arcTransaction(db, () => {
      const current = db.prepare("SELECT state,outcome FROM arc_campaign WHERE id=?").get(campaignId);
      if (
        current?.state !== "COMPLETED" ||
        db.prepare("SELECT id FROM arc_job WHERE campaign_id=? AND state!='COMPLETED'").get(campaignId)
      )
        throw new Error("Cannot override unresolved campaign outcome");
      if (current.outcome === "INSUFFICIENT_DATA") return;
      db.prepare("UPDATE arc_campaign SET outcome='INSUFFICIENT_DATA' WHERE id=? AND state='COMPLETED'").run(
        campaignId,
      );
      db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
        campaignId,
        new Date().toISOString(),
        JSON.stringify({
          action: "NO_PREREGISTERED_CANDIDATE",
          reason: s.reason,
          calibrationRun: s.calibrationRun,
          selectionRule: s.blueprint.selection_rule,
          blueprintHash: s.hash,
        }),
      );
    }),
  );
  return campaignStatus(runs, campaignId);
}

/** Sequential staged runner. An uncertain native operation is never resubmitted automatically. */
export async function runStagedResearch(
  runs: string,
  campaignId: string,
  input: unknown,
  execute: ArcExecutor,
  resolve: CandidateResolver = resolveStagedCandidate,
) {
  const s = await prepareStagedResearch(runs, campaignId, input);
  let c = await campaignStatus(runs, campaignId);
  const result = () => {
    const unresolved = c.jobs.some((job) => job.state === "RUNNING" || job.state === "UNCERTAIN");
    const optimization = c.jobs.find((job) => job.id === s.optimizationJob),
      validation = c.jobs.find((job) => job.id === s.validationJob);
    const actualNativeInvocations = unresolved
      ? null
      : (optimization?.state === "COMPLETED" && Number(optimization.actual_passes) > 0 ? 1 : 0) +
        (validation?.state === "COMPLETED" && validation.actual_passes === 3 ? 3 : 0);
    return { campaign: c, staged: { ...s, actualNativeInvocations } };
  };
  if (["COMPLETED", "CANCELLED", "FAILED", "BUDGET_EXHAUSTED"].includes(c.state)) {
    if (c.state === "COMPLETED" && s.status === "INSUFFICIENT_DATA")
      c = await auditedInsufficientOutcome(runs, campaignId, s);
    return result();
  }
  if (c.jobs.some((job) => job.state === "RUNNING" || job.state === "UNCERTAIN")) {
    s.status = "RECONCILIATION_REQUIRED";
    await save(runs, campaignId, s);
    return result();
  }
  if (c.state === "PAUSING") c = await runCampaign(runs, campaignId, execute);
  const adopt = async (kind: "optimization" | "validation") =>
    arcDb(runs, (db) => {
      const rows = db
        .prepare("SELECT id,body FROM arc_job WHERE campaign_id=? ORDER BY rowid")
        .all(campaignId);
      const expected =
        kind === "optimization"
          ? s.blueprint.optimization
          : (({ hypothesisId: _hyp, ...plan }) => plan)(validationPlan(s));
      return rows.find((row) => {
        const { hypothesisId: _hyp, ...plan } = arcPlan.parse(JSON.parse(String(row.body)));
        return arcFingerprint(plan) === arcFingerprint(expected);
      });
    });
  for (;;) {
    c = await campaignStatus(runs, campaignId);
    if (["CANCELLED", "FAILED", "BUDGET_EXHAUSTED"].includes(c.state)) {
      s.status = "STOPPED";
      await save(runs, campaignId, s);
      return result();
    }
    const allowedPlans = [s.blueprint.optimization];
    const expectedValidation = s.hypothesisId && s.calibrationRun && s.frozen ? validationPlan(s) : null;
    const ownPlans = await arcDb(runs, (db) =>
      db.prepare("SELECT body FROM arc_job WHERE campaign_id=?").all(campaignId),
    );
    for (const row of ownPlans) {
      const { hypothesisId: _hyp, ...plan } = arcPlan.parse(JSON.parse(String(row.body)));
      const { hypothesisId: _valHyp, ...valIdentity } = expectedValidation ?? { hypothesisId: "" };
      if (
        !allowedPlans.some((expected) => arcFingerprint(expected) === arcFingerprint(plan)) &&
        (!expectedValidation || arcFingerprint(valIdentity) !== arcFingerprint(plan))
      )
        throw new Error("Unregistered job would consume reserved staged workflow budget");
    }
    if (!s.hypothesisId) {
      s.hypothesisId = (await addHypothesis(runs, campaignId, s.blueprint.hypothesis)).id;
      await save(runs, campaignId, s);
    }
    if (!s.optimizationJob) {
      const orphan = await adopt("optimization");
      s.optimizationJob = orphan
        ? String(orphan.id)
        : (
            await planCampaign(runs, campaignId, [
              { ...s.blueprint.optimization, hypothesisId: s.hypothesisId },
            ])
          )[0]!.id;
      s.status = "OPTIMIZATION_PLANNED";
      await save(runs, campaignId, s);
    }
    c = await campaignStatus(runs, campaignId);
    const optimization = c.jobs.find((job) => job.id === s.optimizationJob);
    if (optimization?.state === "COMPLETED" && !s.calibrationRun) {
      const output = z
        .object({
          experimentId: z.string().regex(/^opt_[0-9a-f]{32}$/),
          actualPasses: z.number().int().positive(),
          verdict: z.enum(["NEEDS_MORE_TESTING", "REJECT"]),
        })
        .parse(JSON.parse(String(optimization.result)));
      s.calibrationRun = output.experimentId;
      s.frozen = await resolve(runs, s.calibrationRun, s.blueprint);
      if (s.frozen) {
        const grid = optimizerGrid(optimizerInput.parse(s.blueprint.optimization.payload));
        if (
          !Number.isInteger(s.frozen.fast) ||
          !Number.isInteger(s.frozen.slow) ||
          !grid.keys.has(`${s.frozen.fast}/${s.frozen.slow}`)
        )
          throw new Error("Frozen candidate is outside preregistered optimization grid");
      }
      if (!s.frozen) {
        s.status = "INSUFFICIENT_DATA";
        s.outcome = "INSUFFICIENT_DATA";
        s.reason =
          "No candidate meets preregistered exploratory filters in the latest completed in-sample phase";
        await save(runs, campaignId, s);
        break;
      }
      await save(runs, campaignId, s);
    }
    if (s.calibrationRun && s.frozen && !s.validationJob) {
      const orphan = await adopt("validation");
      s.validationJob = orphan
        ? String(orphan.id)
        : (await planCampaign(runs, campaignId, [validationPlan(s)]))[0]!.id;
      s.status = "VALIDATION_PLANNED";
      await save(runs, campaignId, s);
    }
    c = await campaignStatus(runs, campaignId);
    const validation = s.validationJob ? c.jobs.find((job) => job.id === s.validationJob) : null;
    if (validation?.state === "COMPLETED") {
      z.object({
        experimentId: z.string().regex(/^val_[0-9a-f]{32}$/),
        actualPasses: z.literal(3),
        verdict: z.enum(["NEEDS_MORE_TESTING", "REJECT"]),
      }).parse(JSON.parse(String(validation.result)));
      s.status = "COMPLETED";
      s.outcome = "NO_ACCEPTED_CANDIDATES";
      await save(runs, campaignId, s);
      break;
    }
    if (c.state === "PAUSED") await transitionCampaign(runs, campaignId, "resume");
    let internalPause = false;
    c = await runCampaign(runs, campaignId, async (job) => {
      const output = await execute(job),
        current = await campaignStatus(runs, campaignId);
      if (current.state === "RUNNING") {
        await transitionCampaign(runs, campaignId, "pause");
        internalPause = true;
      }
      return output;
    });
    if (c.state !== "PAUSED" || !internalPause) {
      s.status = c.jobs.some((job) => job.state === "UNCERTAIN") ? "RECONCILIATION_REQUIRED" : "PAUSED";
      await save(runs, campaignId, s);
      return result();
    }
  }
  c = await campaignStatus(runs, campaignId);
  if (c.state === "PAUSED" && !c.jobs.some((job) => job.state !== "COMPLETED")) {
    await transitionCampaign(runs, campaignId, "resume");
    c = await runCampaign(runs, campaignId, execute);
  }
  if (c.state === "COMPLETED" && s.status === "INSUFFICIENT_DATA" && s.calibrationRun && !s.validationJob) {
    c = await auditedInsufficientOutcome(runs, campaignId, s);
  }
  return result();
}
