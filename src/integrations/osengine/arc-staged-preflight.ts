// SPDX-License-Identifier: Apache-2.0
import { readFile } from "node:fs/promises";
import { z } from "zod";
import { type ArcPlan, arcConfig, arcFingerprint, pinnedDatasetVersion } from "./arc-core.js";
import { checkedOptimizerPlan, verifyArcExecutionIdentity } from "./arc-execution.js";
import { openReadOnlyPreflightSession, type PreflightReadSession } from "./arc-preflight.js";
import { stagedResearchInput } from "./arc-staged.js";
import { generatedWarmup, registeredProfile } from "./generated-profile.js";
import { optimizerGrid } from "./optimizer-report.js";
import { parseOsDataCandles } from "./osdata.js";
import { researchRobot, researchStrategies } from "./research-strategies.js";

/** Filesystem-only readiness. No native state changes, reservations or network calls. */
export async function validateStagedBudgetAndIdentity(env: NodeJS.ProcessEnv, root: string, input: unknown) {
  const { campaign: c, workflow: w } = z
    .strictObject({ campaign: arcConfig, workflow: stagedResearchInput })
    .parse(input);
  const optimization = { ...w.optimization, hypothesisId: "preflight" },
    validation = { ...w.validation, hypothesisId: "preflight", parameters: {}, payload: {} };
  const job = { id: "preflight", campaignId: "not-created", plan: optimization };
  const spec = checkedOptimizerPlan(job),
    grid = optimizerGrid(spec),
    criteria = w.validation.criteria;
  const generated = spec.generated_id ? await registeredProfile(root, spec.generated_id, env) : undefined;
  if (generated?.positionSizingEnabled)
    throw Error("Staged optimizer does not support the dynamic-sizing generated template");
  if (generated && generated.strategy !== optimization.strategy)
    throw Error("Generated strategy class differs from the frozen staged identity");
  const strategy = generated ? undefined : z.enum(researchStrategies).parse(optimization.strategy);
  if (spec.phases.iterations !== 2 || spec.phases.last_in_sample)
    throw Error("Staged protocol requires two complete Walk-Forward iterations");
  if (
    criteria.min_trades !== c.protocol.min_closed_trades ||
    criteria.max_drawdown_percent !== c.protocol.max_drawdown_percent
  )
    throw Error("Development criteria differ from immutable campaign protocol");
  if (
    !Number.isFinite(criteria.commission_stress_multiplier) ||
    criteria.commission_stress_multiplier <= 1 ||
    criteria.commission_stress_multiplier > 5 ||
    !Number.isInteger(criteria.extra_slippage_steps) ||
    criteria.extra_slippage_steps < 1 ||
    criteria.extra_slippage_steps > 30 ||
    spec.commission_percent * criteria.commission_stress_multiplier > 10 ||
    spec.slippage_steps + criteria.extra_slippage_steps > 100
  )
    throw Error("Stress costs exceed supported native bounds");
  if (validation.estimatedPasses !== 3)
    throw Error("Development validation must reserve all three base and stress passes");
  if (validation.from <= optimization.to) throw Error("Development validation overlaps optimization");
  if (
    validation.from !== c.protocol.development.from ||
    validation.to !== c.protocol.development.to ||
    optimization.from !== c.protocol.discovery.from ||
    optimization.to !== c.protocol.discovery.to
  )
    throw Error("Staged windows must match exact frozen discovery and development partitions");
  const same = (a: unknown, b: unknown, label: string) => {
    if (arcFingerprint(a) !== arcFingerprint(b)) throw Error(`Staged ${label} mismatch`);
  };
  same(
    {
      ticker: optimization.ticker,
      timeframe: optimization.timeframe,
      strategy: optimization.strategy,
      strategyVersion: optimization.strategyVersion,
      engineVersion: optimization.engineVersion,
      capital: optimization.execution.capital,
    },
    {
      ticker: validation.ticker,
      timeframe: validation.timeframe,
      strategy: validation.strategy,
      strategyVersion: validation.strategyVersion,
      engineVersion: validation.engineVersion,
      capital: validation.execution.capital,
    },
    "cross-stage identity",
  );
  const verified = [];
  for (const plan of [optimization, validation]) {
    if (
      !c.instruments.includes(plan.ticker) ||
      !c.timeframes.includes(plan.timeframe) ||
      plan.timeframe !== "Day"
    )
      throw Error("Staged native optimization/development requires declared daily universe");
    if (
      plan.datasetVersion !== pinnedDatasetVersion(c, plan) ||
      plan.engineVersion !== c.protocol.engine_version ||
      plan.commissionPercent !== c.protocol.commission_percent ||
      plan.slippageSteps !== c.protocol.slippage_steps
    )
      throw Error("Staged plan differs from frozen execution and dataset pins");
    const identity = await verifyArcExecutionIdentity(
      env,
      root,
      {
        id: "preflight",
        campaignId: "not-created",
        plan: plan as ArcPlan,
      },
      plan.kind === "validation" ? spec.generated_id : undefined,
    );
    const candles = parseOsDataCandles(
      await readFile(identity.datasetPath, "utf8"),
      { from: plan.from, to: plan.to },
      plan.timeframe,
    );
    const warmup = generated
      ? Math.max(spec.fast.stop, generatedWarmup(generated.model, spec.slow.stop))
      : researchRobot(z.enum(researchStrategies).parse(strategy), spec.fast.stop, spec.slow.stop).warmup;
    if (candles.length < warmup + 20) throw Error("Insufficient candles after maximum grid warmup");
    verified.push({
      ticker: plan.ticker,
      timeframe: plan.timeframe,
      from: plan.from,
      to: plan.to,
      datasetVersion: plan.datasetVersion,
      strategyVersion: plan.strategyVersion,
      engineVersion: plan.engineVersion,
      candles: candles.length,
    });
  }
  const budget = {
    optimization: grid.passes,
    development_validation: 3,
    total_passes: grid.passes + 3,
    compound_jobs: 2,
    native_invocations: 4,
    optimizer_combinations: grid.keys.size,
    walk_forward_phases: grid.phases,
  };
  if (
    c.budget.maxBacktestPasses < budget.total_passes ||
    c.budget.maxExperimentRuns < budget.native_invocations ||
    c.budget.maxHypotheses < 1 ||
    c.budget.maxIterations < 2
  )
    throw Error("Campaign budget cannot reserve complete optimization plus all validation stresses");
  const result = {
    status: "FILES_VERIFIED" as const,
    inputHash: arcFingerprint({ campaign: c, workflow: w }),
    budget,
    verified,
    selection_rule: "LATEST_IN_SAMPLE_FIRST_ELIGIBLE_NATIVE_RANK",
    limitations: [
      "No live MCP readiness, native reservation or execution has occurred.",
      "maxExperimentRuns covers four native invocations including the three validation tester runs; compound queue job count is two.",
      "Read-only database exposure/repeat checks must be performed by campaign policy before execution.",
      "No ACCEPT or sealed-holdout access is implied.",
    ],
  };
  return { ...result, reportHash: arcFingerprint(result) };
}

/** Optional live read-only readiness layer, sharing the existing connector allowlist. */
export async function preflightStagedResearch(
  env: NodeJS.ProcessEnv,
  root: string,
  input: unknown,
  factory: (env: NodeJS.ProcessEnv) => Promise<PreflightReadSession> = openReadOnlyPreflightSession,
) {
  const files = await validateStagedBudgetAndIdentity(env, root, input),
    session = await factory(env);
  const object = z.record(z.string(), z.unknown());
  try {
    await session.ping();
    const terminal = object.parse(await session.call("terminal_get_status"));
    if (
      terminal.mode !== "IsTester" ||
      files.verified.some((p) => p.engineVersion.split("+sha256:")[0] !== terminal.version)
    )
      throw Error("Historical terminal version or mode differs from frozen plan");
    const list = await session.call("bot_get_list");
    const bots = Array.isArray(list) ? list : object.parse(list).bots;
    if (!Array.isArray(bots) || bots.length) throw Error("Historical tester contains pre-existing robots");
    const tester = object.parse(await session.call("tester_get_status"));
    if (
      tester.regime !== "NotActive" &&
      !(tester.regime === "Pause" && tester.progress_percent === 100 && tester.is_already_started === false)
    )
      throw Error("Historical tester is already active");
    for (const ticker of new Set(files.verified.map((p) => p.ticker))) {
      const mapping = object.parse(
        await session.call("wiki_securities_mapping_info", {
          query: ticker,
          connector: "MoexDataServer",
          exact: true,
          limit: 10,
        }),
      );
      const matches = Array.isArray(mapping.results)
        ? mapping.results.filter((row) => {
            const r = object.safeParse(row);
            if (!r.success) return false;
            const security = object.safeParse(r.data.security);
            return (
              r.data.is_data_feed_supported === true &&
              security.success &&
              security.data.name === ticker &&
              String(security.data.nameClass).endsWith("#TQBR")
            );
          })
        : [];
      if (matches.length !== 1) throw Error("No unique native public TQBR mapping");
    }
    const parsed = z.strictObject({ campaign: arcConfig, workflow: stagedResearchInput }).parse(input);
    const strategy = parsed.workflow.optimization.strategy;
    const generatedId =
      typeof parsed.workflow.optimization.payload.generated_id === "string"
        ? parsed.workflow.optimization.payload.generated_id
        : undefined;
    // Custom script wiki discovery is deliberately not allowed: the exact compiled/registered
    // local source was verified above, and the existing tester/optimizer verify actual loading.
    const robot = generatedId
      ? {
          class_name: (await registeredProfile(root, generatedId, env)).strategy,
          scope: "REGISTERED_SOURCE_ONLY",
        }
      : object.parse(await session.call("wiki_robot_info", { class_name: strategy }));
    if (robot.class_name !== strategy) throw Error("Reviewed native robot is unavailable");
    return {
      ...files,
      status: "READY" as const,
      readiness_scope: "READ_ONLY_SNAPSHOT_NOT_A_RESERVATION",
      readiness_hash: arcFingerprint({ files: files.reportHash, terminal, tester, robot }),
    };
  } catch (error) {
    throw new Error(
      (error instanceof Error ? error.message : String(error)).replaceAll(
        env.OSENGINE_MCP_API_KEY ?? "\u0000",
        "***",
      ),
    );
  } finally {
    await session.close();
  }
}
