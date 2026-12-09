// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { z } from "zod";
import { previewTestOnlySignedCorporateAllocation } from "./allocation.js";
import { resumeDeferredAllocation } from "./allocation-deferred.js";
import {
  type ArcJob,
  addHypothesis,
  arcConfig,
  campaignReport,
  campaignStatus,
  checkResearchPlanDuplicate,
  createCampaign,
  listCampaigns,
  planCampaign,
  runCampaign,
  transitionCampaign,
} from "./arc-core.js";
import { executeArcJob } from "./arc-execution.js";
import { prepareResearchLoop, runResearchLoop } from "./arc-loop.js";
import {
  hasNativeAdaptiveChild,
  nativeAdaptiveStatus,
  prepareNativeAdaptive,
  previewNativeAdaptive,
  recoverNativeAdaptive,
  runNativeAdaptive,
  transitionNativeAdaptive,
} from "./arc-native-adaptive.js";
import { preflightResearchLoop } from "./arc-preflight.js";
import {
  hasStagedResearch,
  prepareStagedResearch,
  runStagedResearch,
  stagedResearchInput,
} from "./arc-staged.js";
import { preflightStagedResearch } from "./arc-staged-preflight.js";
import { arcDb, hasArcGenerationCycle } from "./arc-storage.js";
import {
  hasCostSizingComparison,
  planCostSizingWorkflow,
  runCostSizingWorkflow,
} from "./cost-sizing-workflow.js";
import { developmentDataAllowed, seedArchiveExposure } from "./data-exposure.js";
import { auditArchivedEquity } from "./equity-audit.js";
import { prepareEventResearch, runEventResearch } from "./event-research-workflow.js";
import { auditExchangeClock } from "./exchange-clock-audit.js";
import { runExchangeLedgerFixture } from "./exchange-ledger.js";
import { auditExecutionPair } from "./execution-pair-audit.js";
import { saveWorkflowReport } from "./experiment-store.js";
import { finalPreparation, getFinalCohort } from "./final-registry.js";
import { attachFinalV4MarketEvidence } from "./final-v4-source.js";
import {
  assessFinalWorkflow,
  authorizeFinalWorkflow,
  finalReference,
  freezeFinalWorkflow,
  hasFinalWorkflow,
  planFinalWorkflow,
  prepareFinalV4Commitment,
  runFinalWorkflow,
} from "./final-workflow.js";
import { runGenerationTopologyCheck } from "./generation-topology.js";
import { researchMemory } from "./research-intelligence.js";
import { prepareResearchIntent, previewResearchIntent } from "./research-intent.js";
import { listResearchRoleReports, runResearchRoleCodex } from "./research-role-workflow.js";

export const arcCommandInput = z.strictObject({
  operation: z.enum([
    "create",
    "hypothesis",
    "plan",
    "start",
    "pause",
    "resume",
    "cancel",
    "status",
    "budget-status",
    "compare-campaigns",
    "intent-preview",
    "intent-prepare",
    "role-reports",
    "role-codex-run",
    "list",
    "report",
    "memory",
    "loop-plan",
    "loop-run",
    "audit-run",
    "audit-execution-pair",
    "audit-exchange-clock",
    "test-exchange-ledger",
    "test-corporate-allocation",
    "event-plan",
    "event-run",
    "generation-topology-check",
    "native-resource-check",
    "native-adaptive-preview",
    "native-adaptive-prepare",
    "native-adaptive-start",
    "native-adaptive-status",
    "native-adaptive-pause",
    "native-adaptive-resume",
    "native-adaptive-cancel",
    "native-adaptive-report",
    "native-adaptive-recover",
    "generation-cycle-plan",
    "generation-cycle-run",
    "preflight",
    "staged-preflight",
    "staged-plan",
    "staged-run",
    "comparison-plan",
    "comparison-run",
    "final-freeze",
    "final-plan",
    "final-authorize",
    "final-run",
    "final-assess",
    "final-status",
    "final-v4-preparation",
    "final-v4-market-proof",
  ]),
  campaign: z.string().optional(),
  input: z.unknown().optional(),
  format: z.enum(["json", "markdown", "csv"]).default("json"),
});

async function checkedPreflight(env: NodeJS.ProcessEnv, root: string, input: unknown) {
  const report = await preflightResearchLoop(env, root, input);
  const audit = `workflow_${randomUUID().replaceAll("-", "")}`;
  await saveWorkflowReport(root, audit, { kind: "ARC_PREFLIGHT", report });
  return { ...report, audit };
}

async function checkedStagedPreflight(
  env: NodeJS.ProcessEnv,
  root: string,
  input: unknown,
  campaignId?: string,
) {
  const parsed = z.strictObject({ campaign: arcConfig, workflow: stagedResearchInput }).parse(input);
  for (const plan of [parsed.workflow.optimization, parsed.workflow.validation])
    if (!(await developmentDataAllowed(root, plan.ticker, plan.from, plan.to)))
      throw new Error("Staged development research intersects sealed control data");
  await arcDb(root, (db) =>
    checkResearchPlanDuplicate(
      db,
      { ...parsed.workflow.optimization, hypothesisId: "not-created" },
      campaignId,
    ),
  );
  const report = await preflightStagedResearch(env, root, parsed);
  const audit = `workflow_${randomUUID().replaceAll("-", "")}`;
  await saveWorkflowReport(root, audit, { kind: "ARC_STAGED_PREFLIGHT", report });
  return { ...report, audit };
}

/** Only reviewed historical entry points can execute. No caller-selected code or MCP method. */
export async function executeCampaignJob(env: NodeJS.ProcessEnv, root: string, job: ArcJob) {
  const campaign = await campaignStatus(root, job.campaignId);
  if (
    job.plan.kind === "validation" &&
    (job.plan.payload.min_trades !== campaign.config.protocol.min_closed_trades ||
      job.plan.payload.max_drawdown_percent !== campaign.config.protocol.max_drawdown_percent)
  )
    throw new Error("Validation thresholds conflict with frozen campaign protocol");
  return executeArcJob(env, root, job);
}

export async function runArcCommand(env: NodeJS.ProcessEnv, root: string, input: unknown) {
  const c = arcCommandInput.parse(input);
  if (c.operation === "native-resource-check") {
    const { checkOwnedNativeResources } = await import("./arc-owned-osengine.js");
    return checkOwnedNativeResources(env);
  }
  if (c.operation === "preflight") return checkedPreflight(env, root, c.input);
  if (c.operation === "staged-preflight") return checkedStagedPreflight(env, root, c.input);
  if (c.operation === "create") {
    // Ensure existing archive schema exists before conservative exposure import.
    await researchMemory(root);
    await seedArchiveExposure(root);
    return createCampaign(root, c.input);
  }
  if (c.operation === "list") return listCampaigns(root);
  if (c.operation === "compare-campaigns") {
    if (c.campaign || c.format !== "json")
      throw Error("Comparison needs JSON and explicit campaign IDs in input");
    const { campaigns } = z
      .strictObject({
        campaigns: z.array(z.string().min(1).max(100)).min(2).max(10),
      })
      .parse(c.input);
    if (new Set(campaigns).size !== campaigns.length) throw Error("Duplicate comparison campaign");
    const rows = [];
    for (const id of campaigns) {
      const state = await campaignStatus(root, id);
      // Never make closed control outcomes or their performance comparable to research agents.
      if (state.config.protocol.holdout || (await hasFinalWorkflow(root, id)))
        throw Error("Comparison is restricted to campaigns without closed controls");
      rows.push({
        campaign: id,
        state: state.state,
        protocol_hash: state.protocolHash,
        data_source: state.config.protocol.data_source,
        market: state.config.market,
        instruments: state.config.instruments,
        timeframes: state.config.timeframes,
        discovery: state.config.protocol.discovery,
        development: state.config.protocol.development,
        hypotheses: state.hypotheses.length,
        planned_jobs: state.jobs.length,
        runs: state.budget.runs,
        actual_passes: state.budget.actualPasses,
        reserved_passes: state.budget.reservedPasses,
        stage_passes: state.budget.stagePasses,
      });
    }
    return {
      classification: "OPERATIONAL_COMPARISON_ONLY",
      permits_admission: false,
      performance_comparable: false,
      campaigns: rows,
      limitations: [
        "Counts are operational snapshots, not investment results or performance rankings.",
        "Data source and protocol versions may differ; no closed control data is included.",
      ],
    };
  }
  if (c.operation === "memory") return researchMemory(root);
  if (c.operation === "audit-run") return auditArchivedEquity(env, root, c.input);
  if (c.operation === "audit-execution-pair") return auditExecutionPair(root, c.input);
  if (c.operation === "audit-exchange-clock") return auditExchangeClock(root, c.input);
  if (c.operation === "test-exchange-ledger") return runExchangeLedgerFixture(c.input);
  if (c.operation === "test-corporate-allocation") return previewTestOnlySignedCorporateAllocation(c.input);
  if (c.operation === "event-plan") return prepareEventResearch(root, c.input);
  if (c.operation === "event-run") return runEventResearch(root, c.input);
  if (c.operation === "generation-topology-check") return runGenerationTopologyCheck(c.input);
  if (c.operation === "native-adaptive-preview") return previewNativeAdaptive(root, c.input);
  if (c.operation === "native-adaptive-prepare") {
    const reviewed = z
      .strictObject({ spec: z.unknown(), approved_hash: z.string().regex(/^[a-f0-9]{64}$/) })
      .parse(c.input);
    return prepareNativeAdaptive(root, reviewed.spec, reviewed.approved_hash);
  }
  if (!c.campaign) throw new Error("Campaign id required");
  if (c.operation === "native-adaptive-status" || c.operation === "native-adaptive-report")
    return nativeAdaptiveStatus(root, c.campaign);
  if (c.operation === "native-adaptive-recover") return recoverNativeAdaptive(root, c.campaign);
  if (c.operation === "native-adaptive-pause" || c.operation === "native-adaptive-cancel")
    return transitionNativeAdaptive(
      root,
      c.campaign,
      c.operation === "native-adaptive-pause" ? "pause" : "cancel",
    );
  if (c.operation === "native-adaptive-start" || c.operation === "native-adaptive-resume") {
    const opts = z.strictObject({ steps: z.number().int().min(1).max(10).optional() }).parse(c.input ?? {});
    if (c.operation === "native-adaptive-resume") {
      const resumed = await transitionNativeAdaptive(root, c.campaign, "resume");
      if (resumed.active_driver) return resumed;
    }
    return runNativeAdaptive(env, root, c.campaign, opts.steps);
  }
  if (
    [
      "hypothesis",
      "plan",
      "start",
      "resume",
      "pause",
      "cancel",
      "generation-cycle-plan",
      "generation-cycle-run",
      "staged-plan",
      "staged-run",
      "comparison-plan",
      "comparison-run",
      "loop-plan",
      "loop-run",
      "intent-prepare",
    ].includes(c.operation) &&
    (await hasNativeAdaptiveChild(root, c.campaign))
  )
    throw Error("Use the owning adaptive campaign; standalone child dispatch is forbidden");
  if (c.operation === "final-v4-preparation") return prepareFinalV4Commitment(root, c.campaign, c.input);
  if (c.operation === "final-freeze") return freezeFinalWorkflow(root, c.campaign, c.input);
  if (c.operation === "final-plan") return planFinalWorkflow(root, c.campaign, c.input);
  if (c.operation === "final-authorize") return authorizeFinalWorkflow(root, c.campaign, c.input);
  if (c.operation === "final-v4-market-proof") return attachFinalV4MarketEvidence(root, c.campaign, c.input);
  if (c.operation === "final-run" || c.operation === "final-assess") {
    const result =
      c.operation === "final-run"
        ? await runFinalWorkflow(root, c.campaign, c.input, (job) => executeCampaignJob(env, root, job))
        : await assessFinalWorkflow(root, c.campaign, c.input);
    if (
      result.state === "CONSUMED" &&
      !(await arcDb(
        root,
        (db) => !!db.prepare("SELECT job_id FROM arc_resource WHERE name='osengine'").get(),
      ))
    )
      await resumeDeferredAllocation(env, root);
    return result;
  }
  if (c.operation === "final-status") {
    const ref = finalReference.parse(c.input),
      cohort = await getFinalCohort(root, ref.cohort);
    if (cohort.protocol.campaign !== c.campaign) throw Error("Final cohort belongs to another campaign");
    return {
      cohort: cohort.id,
      state: cohort.state,
      protocol_hash: cohort.protocol_hash,
      candidates: cohort.candidates.map((row) => ({ candidate: row.candidate_id, state: row.state })),
      readiness: await finalPreparation(root, cohort.id),
    };
  }
  if (c.operation === "generation-cycle-plan") {
    const campaignId = c.campaign;
    if (
      (await hasFinalWorkflow(root, c.campaign)) ||
      (await hasCostSizingComparison(root, c.campaign)) ||
      (await hasStagedResearch(root, c.campaign)) ||
      (await arcDb(
        root,
        (db) =>
          !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='arc_loop'").get() &&
          !!db.prepare("SELECT 1 FROM arc_loop WHERE campaign_id=?").get(campaignId),
      ))
    )
      throw Error("Campaign already belongs to another frozen research workflow");
    const input = z.strictObject({ hypothesis_id: z.string().min(1), cycle: z.unknown() }).parse(c.input);
    const { planArcGenerationCycle } = await import("./arc-generation-cycle.js");
    return planArcGenerationCycle(root, c.campaign, input.hypothesis_id, input.cycle);
  }
  if (c.operation === "generation-cycle-run") {
    const { runPinnedNativeArcGenerationCycle } = await import("./arc-generation-cycle.js");
    return runPinnedNativeArcGenerationCycle(env, root, c.campaign);
  }
  if (
    [
      "hypothesis",
      "plan",
      "start",
      "resume",
      "intent-prepare",
      "loop-plan",
      "loop-run",
      "staged-plan",
      "staged-run",
      "comparison-plan",
      "comparison-run",
    ].includes(c.operation) &&
    (await hasArcGenerationCycle(root, c.campaign))
  )
    throw Error(
      "Campaign belongs to the verified compound generation adapter; generic dispatch is unavailable",
    );
  if (
    [
      "hypothesis",
      "plan",
      "start",
      "resume",
      "intent-prepare",
      "loop-plan",
      "loop-run",
      "staged-plan",
      "staged-run",
      "comparison-plan",
      "comparison-run",
    ].includes(c.operation) &&
    (await hasFinalWorkflow(root, c.campaign))
  )
    throw Error("Campaign belongs to final validation; use the operator final workflow");
  if (
    [
      "hypothesis",
      "plan",
      "start",
      "resume",
      "intent-prepare",
      "loop-plan",
      "loop-run",
      "staged-plan",
      "staged-run",
    ].includes(c.operation) &&
    (await hasCostSizingComparison(root, c.campaign))
  )
    throw new Error("Campaign belongs to the immutable cost/sizing comparison; continue with comparison-run");
  if (c.operation === "comparison-plan") return planCostSizingWorkflow(env, root, c.campaign, c.input);
  if (c.operation === "comparison-run")
    return runCostSizingWorkflow(env, root, c.campaign, c.input, (job) => executeCampaignJob(env, root, job));
  if (
    ["hypothesis", "plan", "start", "resume", "intent-prepare", "loop-plan", "loop-run"].includes(
      c.operation,
    ) &&
    (await hasStagedResearch(root, c.campaign))
  )
    throw new Error(
      "This campaign belongs to the staged workflow. Continue with staged-run and its frozen blueprint; pause, cancel and status remain available.",
    );
  if (c.operation === "staged-plan" || c.operation === "staged-run") {
    const campaign = await campaignStatus(root, c.campaign);
    if (
      c.operation === "staged-plan" ||
      (["DRAFT", "READY", "PAUSED"].includes(campaign.state) &&
        !campaign.jobs.some((j) => j.state === "RUNNING" || j.state === "UNCERTAIN"))
    )
      await checkedStagedPreflight(env, root, { campaign: campaign.config, workflow: c.input }, c.campaign);
    return c.operation === "staged-plan"
      ? prepareStagedResearch(root, c.campaign, c.input)
      : runStagedResearch(root, c.campaign, c.input, (job) => executeCampaignJob(env, root, job));
  }
  if (c.operation === "intent-preview") return previewResearchIntent(root, c.campaign, c.input);
  if (c.operation === "intent-prepare") return prepareResearchIntent(root, c.campaign, c.input);
  if (c.operation === "role-reports") return listResearchRoleReports(root, c.campaign);
  if (c.operation === "role-codex-run") {
    if (!env.OSENGINE_ARC_CODEX_EXECUTABLE)
      throw Error("Configure host-owned official OSENGINE_ARC_CODEX_EXECUTABLE");
    return runResearchRoleCodex(root, c.campaign, c.input, env.OSENGINE_ARC_CODEX_EXECUTABLE);
  }
  if (c.operation === "loop-plan") {
    const campaign = await campaignStatus(root, c.campaign);
    await checkedPreflight(env, root, { campaign: campaign.config, loop: c.input, campaign_id: c.campaign });
    return prepareResearchLoop(root, c.campaign, c.input);
  }
  if (c.operation === "loop-run") {
    const campaign = await campaignStatus(root, c.campaign);
    if (
      ["DRAFT", "READY", "PAUSED"].includes(campaign.state) &&
      !campaign.jobs.some((j) => j.state === "RUNNING" || j.state === "UNCERTAIN")
    )
      await checkedPreflight(env, root, {
        campaign: campaign.config,
        loop: c.input,
        campaign_id: c.campaign,
      });
    return runResearchLoop(root, c.campaign, c.input, (job) => executeCampaignJob(env, root, job));
  }
  if (c.operation === "hypothesis") return addHypothesis(root, c.campaign, c.input);
  if (c.operation === "plan") {
    const inputs = z.array(z.record(z.string(), z.unknown())).parse(c.input);
    if (inputs.some((p) => p.kind === "generation_cycle"))
      throw Error(
        "Generated compound ARC requires the dedicated verified adapter; production execution unavailable",
      );
    return planCampaign(root, c.campaign, inputs);
  }
  if (c.operation === "status") return campaignStatus(root, c.campaign);
  if (c.operation === "budget-status") {
    const status = await campaignStatus(root, c.campaign);
    return { campaign: status.id, state: status.state, limits: status.config.budget, ...status.budget };
  }
  if (c.operation === "report") return campaignReport(root, c.campaign, c.format);
  if (c.operation === "start")
    return runCampaign(root, c.campaign, (job) => executeCampaignJob(env, root, job));
  if (c.operation === "resume") {
    await transitionCampaign(root, c.campaign, "resume");
    return runCampaign(root, c.campaign, (job) => executeCampaignJob(env, root, job));
  }
  return transitionCampaign(root, c.campaign, c.operation);
}
