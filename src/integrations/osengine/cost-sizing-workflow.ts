// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { z } from "zod";
import {
  type ArcExecutor,
  addHypothesis,
  arcFingerprint,
  arcHypothesis,
  campaignStatus,
  checkResearchPlanDuplicate,
  planCampaign,
  runCampaign,
  transitionCampaign,
} from "./arc-core.js";
import { buildCostSizingPlans, costSizingComparisonInput, costSizingExecutor } from "./arc-cost-sizing.js";
import { verifyArcExecutionIdentity } from "./arc-execution.js";
import { openReadOnlyPreflightSession } from "./arc-preflight.js";
import { hasStagedResearch } from "./arc-staged.js";
import { arcDb } from "./arc-storage.js";
import { loadCostSizingEvidence } from "./cost-sizing-evidence.js";
import { developmentDataAllowed } from "./data-exposure.js";
import { saveWorkflowReport } from "./experiment-store.js";
import { registeredProfile } from "./generated-profile.js";
import { parseOsDataCandles } from "./osdata.js";
import { testerInput } from "./tester.js";

export const costSizingWorkflowInput = z.strictObject({
  pool: costSizingComparisonInput,
  hypothesis: arcHypothesis,
});
const record = z.record(z.string(), z.unknown());
export async function hasCostSizingComparison(runs: string, id: string) {
  return arcDb(
    runs,
    (db) =>
      !!db
        .prepare(
          "SELECT id FROM arc_job WHERE campaign_id=? AND json_extract(body,'$.execution.comparison_id') IS NOT NULL LIMIT 1",
        )
        .get(id),
  );
}
function manifest(input: z.infer<typeof costSizingWorkflowInput>, hypothesisId: string) {
  return buildCostSizingPlans(input.pool, hypothesisId, (sizing) => ({
    ...input.pool.basePayload,
    position_sizing: { schema_version: 1, model: sizing.model, limits: input.pool.sizing_limits },
  }));
}
async function controllerFree(runs: string, id: string) {
  if (await hasStagedResearch(runs, id)) throw new Error("Campaign already belongs to staged research");
  await arcDb(runs, (db) => {
    if (
      db.prepare("SELECT name FROM sqlite_master WHERE name='arc_loop'").get() &&
      db.prepare("SELECT campaign_id FROM arc_loop WHERE campaign_id=?").get(id)
    )
      throw new Error("Campaign already belongs to screening loop");
  });
}

/** All policies and analysis costs are recorded before the first physical run. */
export async function planCostSizingWorkflow(env: NodeJS.ProcessEnv, runs: string, id: string, raw: unknown) {
  const input = costSizingWorkflowInput.parse(raw),
    c = await campaignStatus(runs, id);
  await controllerFree(runs, id);
  if (c.state !== "DRAFT" || c.jobs.length || c.hypotheses.length)
    throw new Error("Comparison requires a new empty campaign");
  const preview = manifest(input, "preflight"),
    pool = input.pool;
  if (
    c.config.budget.maxBacktestPasses < preview.budget.nativePasses ||
    c.config.budget.maxExperimentRuns < preview.budget.physicalExperimentRuns ||
    c.config.budget.maxIterations < preview.budget.totalTasks
  )
    throw new Error("Budget must cover native runs and separately declared deterministic repricings");
  if (!(await developmentDataAllowed(runs, pool.ticker, pool.from, pool.to)))
    throw new Error("Comparison intersects sealed data");
  for (const plan of preview.plans) {
    const spec = testerInput.parse(plan.payload);
    if (!spec.generated_id || !spec.position_sizing || !spec.execution_model || spec.fast >= spec.slow)
      throw new Error("Comparison requires the reviewed sized SMA template and declared policies");
    const profile = await registeredProfile(runs, spec.generated_id);
    if (!profile.positionSizingEnabled) throw new Error("Comparison robot lacks the reviewed sizing engine");
    const identity = await verifyArcExecutionIdentity(env, runs, { id: "preflight", campaignId: id, plan });
    const bars = parseOsDataCandles(
      await readFile(identity.datasetPath, "utf8"),
      spec,
      spec.timeframe ?? "Day",
    );
    const risk = spec.position_sizing.model;
    const warmup = Math.max(
      spec.fast,
      spec.slow,
      risk.mode === "atr_risk"
        ? risk.atr_period + 1
        : risk.mode === "volatility_normalized"
          ? risk.vol_period + 1
          : 0,
    );
    if (bars.length < warmup + 20) throw new Error("Comparison dataset lacks signal/risk warmup");
    await arcDb(runs, (db) => checkResearchPlanDuplicate(db, plan, id));
  }
  const native = await openReadOnlyPreflightSession(env);
  try {
    await native.ping();
    const terminal = record.parse(await native.call("terminal_get_status"));
    if (terminal.mode !== "IsTester" || `${terminal.version}` !== pool.engineVersion.split("+sha256:")[0])
      throw new Error("Comparison requires its pinned historical tester");
    const bots = await native.call("bot_get_list"),
      list = Array.isArray(bots) ? bots : record.parse(bots).bots;
    const state = record.parse(await native.call("tester_get_status"));
    if (
      !Array.isArray(list) ||
      list.length ||
      !(
        state.regime === "NotActive" ||
        (state.regime === "Pause" && state.progress_percent === 100 && state.is_already_started === false)
      )
    )
      throw new Error("Comparison tester is busy");
    const robot = record.parse(await native.call("wiki_robot_info", { class_name: pool.strategy }));
    if (robot.class_name !== pool.strategy) throw new Error("Reviewed sizing robot unavailable");
    const mapping = record.parse(
      await native.call("wiki_securities_mapping_info", {
        query: pool.ticker,
        connector: "MoexDataServer",
        exact: true,
        limit: 10,
      }),
    );
    const matches = Array.isArray(mapping.results)
      ? mapping.results.filter((x) => {
          const r = record.safeParse(x);
          if (!r.success) return false;
          const s = record.safeParse(r.data.security);
          return (
            r.data.is_data_feed_supported === true &&
            s.success &&
            s.data.name === pool.ticker &&
            String(s.data.nameClass).endsWith("#TQBR")
          );
        })
      : [];
    if (matches.length !== 1) throw new Error("Comparison lacks a unique public TQBR mapping");
  } finally {
    await native.close();
  }
  const h = await addHypothesis(runs, id, input.hypothesis),
    prepared = manifest(input, h.id);
  await saveWorkflowReport(runs, `workflow_${randomUUID().replaceAll("-", "")}`, {
    kind: "COST_SIZING_PREREGISTRATION",
    campaign: id,
    pool_hash: prepared.poolHash,
    input,
    budget: prepared.budget,
    plan_hashes: prepared.plans.map(arcFingerprint),
  });
  await planCampaign(runs, id, prepared.plans);
  return { campaign: await campaignStatus(runs, id), pool_hash: prepared.poolHash, budget: prepared.budget };
}

/** Uses the existing queue, reservation accounting, archive and recovery semantics. */
export async function runCostSizingWorkflow(
  env: NodeJS.ProcessEnv,
  runs: string,
  id: string,
  raw: unknown,
  execute: ArcExecutor,
) {
  const input = costSizingWorkflowInput.parse(raw),
    poolHash = arcFingerprint(input.pool),
    c = await campaignStatus(runs, id);
  await controllerFree(runs, id);
  const planned = await arcDb(runs, (db) =>
    db.prepare("SELECT body FROM arc_job WHERE campaign_id=?").all(id),
  );
  if (
    planned.length !== input.pool.sizing.length ||
    planned.some((row) => JSON.parse(String(row.body)).execution.comparison_id !== poolHash)
  )
    throw new Error("Comparison differs from immutable planned pool");
  if (
    c.hypotheses.length !== 1 ||
    arcFingerprint(arcHypothesis.parse(c.hypotheses[0]!.body)) !== arcFingerprint(input.hypothesis)
  )
    throw new Error("Comparison hypothesis is immutable");
  if (c.state === "PAUSED") {
    if (c.jobs.some((j) => j.state === "RUNNING" || j.state === "UNCERTAIN"))
      return { campaign: c, reason: "RECONCILIATION_REQUIRED" };
    await transitionCampaign(runs, id, "resume");
  }
  const result = await runCampaign(
    runs,
    id,
    costSizingExecutor(input.pool, execute, (run) => loadCostSizingEvidence(runs, run)),
  );
  const summaries = result.jobs.map((job) => ({
    id: job.id,
    state: job.state,
    experiment_id: job.experiment_id,
    actual_passes: job.actual_passes,
    error: job.error,
    comparisons:
      typeof job.result === "string"
        ? (JSON.parse(job.result).findings ?? [])
            .filter((f: Record<string, unknown>) => f.type === "PREREGISTERED_COST_SIZING_COMPARISON")
            .map(
              (f: {
                comparison: {
                  status: string;
                  reason: string | null;
                  sizing_id: string;
                  cells: {
                    cost_id: string;
                    repriced: { status: string; net_pnl_adjustment: number | null };
                  }[];
                };
              }) => ({
                status: f.comparison.status,
                reason: f.comparison.reason,
                sizing_id: f.comparison.sizing_id,
                cells: f.comparison.cells.map((cell) => ({
                  cost_id: cell.cost_id,
                  status: cell.repriced.status,
                  net_pnl_adjustment: cell.repriced.net_pnl_adjustment,
                })),
              }),
            )
        : [],
  }));
  const report = {
    campaign_id: result.id,
    state: result.state,
    outcome: result.outcome,
    budget: result.budget,
    pool_hash: poolHash,
    jobs: summaries,
    limitation:
      "Corrected cells are fixed-actual-fill sensitivities, never native facts or independent validation.",
  };
  await saveWorkflowReport(runs, `workflow_${randomUUID().replaceAll("-", "")}`, {
    kind: "COST_SIZING_REPORT",
    report,
  });
  return report;
}
