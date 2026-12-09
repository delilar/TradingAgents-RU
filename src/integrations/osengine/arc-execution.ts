// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import { z } from "zod";
import {
  type ArcExecutionResult,
  type ArcJob,
  arcFingerprint,
  assertNativeBenchmarkPlanRegistration,
} from "./arc-core.js";
import { arcDb } from "./arc-storage.js";
import {
  conditionalExecutionModel,
  executionSensitivitySchema,
  nativeExecutionPolicySchema,
} from "./execution-model.js";
import { getExperimentArtifact } from "./experiment-store.js";
import { checkDevelopmentArchive } from "./final-registry.js";
import { registeredProfile } from "./generated-profile.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { normalizeOptimizerReport, optimizerGrid, optimizerInput, phaseSchema } from "./optimizer-report.js";
import { sizingPolicySchema } from "./sizing-template.js";
import { runTesterExperiment, testerInput } from "./tester.js";
import { runValidation, validationInput } from "./validation.js";

const execution = z.strictObject({
  capital: z.number().positive(),
  source: z.literal("osdata"),
  dataset_path: z.string(),
  long_only: z.literal(true),
  position_sizing: sizingPolicySchema.optional(),
  execution_model: nativeExecutionPolicySchema.optional(),
  cost_sensitivity: executionSensitivitySchema.optional(),
  comparison_id: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  conditional_execution_model: conditionalExecutionModel.optional(),
  final_cohort: z.string().optional(),
  final_candidate: z.string().optional(),
});
const hash = (bytes: Uint8Array) => `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
const equal = (a: unknown, b: unknown, name: string) => {
  if (arcFingerprint(a) !== arcFingerprint(b)) throw new Error(`Preregistered ${name} mismatch`);
};

/** Checks immutable identities before OsEngine can be contacted. Native datasets must already exist. */
export async function verifyArcExecutionIdentity(
  env: NodeJS.ProcessEnv,
  root: string,
  job: ArcJob,
  validationGeneratedId?: string,
) {
  const p = job.plan,
    e = execution.parse(p.execution);
  equal(
    p.payload.conditional_execution_model ?? null,
    e.conditional_execution_model ?? null,
    "conditional execution model",
  );
  if (env.OSENGINE_TESTER_ISOLATED !== "1") throw new Error("Isolated historical engine required");
  if (!env.OSENGINE_LOCAL_DATA_DIR || !env.OSENGINE_BINARY_FILE || !isAbsolute(e.dataset_path))
    throw new Error("Pinned local dataset and engine paths required");
  const dataRoot = await realpath(env.OSENGINE_LOCAL_DATA_DIR),
    datasetPath = await realpath(e.dataset_path);
  const child = relative(dataRoot, datasetPath);
  if (child === ".." || child.startsWith(`..${sep}`) || isAbsolute(child))
    throw new Error("Dataset must belong to isolated OsEngine data directory");
  equal(hash(await readFile(datasetPath)), p.datasetVersion, "dataset hash");
  const engineHash = hash(await readFile(env.OSENGINE_BINARY_FILE));
  if (!p.engineVersion.endsWith(`+${engineHash}`)) throw new Error("Preregistered engine hash mismatch");
  if (validationGeneratedId && p.kind !== "validation")
    throw Error("Generated calibration identity override is validation-only");
  let generatedId =
    typeof p.payload.generated_id === "string" ? p.payload.generated_id : validationGeneratedId;
  if (p.kind === "validation" && typeof p.payload.calibration_run === "string") {
    if (!(await checkDevelopmentArchive(root, p.payload.calibration_run)))
      throw Error("Archived development calibration required");
    const calibration = optimizerInput.parse(
      await getExperimentArtifact(root, p.payload.calibration_run, "request.json"),
    );
    if (generatedId && generatedId !== calibration.generated_id)
      throw Error("Generated validation identity conflicts with archived calibration");
    generatedId = calibration.generated_id;
  }
  const generated = generatedId ? await registeredProfile(root, generatedId, env) : undefined;
  const strategyPath =
    generated?.source ??
    (env.OSENGINE_STRATEGY_DIR
      ? join(env.OSENGINE_STRATEGY_DIR, `${p.strategy}.cs`)
      : p.strategy === "IntersectionOfTwoEma"
        ? env.OSENGINE_STRATEGY_FILE
        : undefined);
  if (!strategyPath || !isAbsolute(strategyPath)) throw new Error("Pinned strategy source path required");
  equal(hash(await readFile(strategyPath)), p.strategyVersion, "strategy hash");
  if (generated && generated.strategy !== p.strategy) throw new Error("Generated strategy identity mismatch");
  return { execution: e, datasetPath, engineHash };
}

export function checkedOptimizerPlan(job: ArcJob) {
  const p = job.plan,
    input = optimizerInput.parse(p.payload),
    e = execution.parse(p.execution);
  if (p.timeframe !== "Day") throw new Error("Native optimizer currently supports daily candles only");
  equal(
    {
      ticker: input.ticker,
      from: input.from,
      to: input.to,
      commission: input.commission_percent,
      slippage: input.slippage_steps,
      capital: input.capital,
    },
    {
      ticker: p.ticker,
      from: p.from,
      to: p.to,
      commission: p.commissionPercent,
      slippage: p.slippageSteps,
      capital: e.capital,
    },
    "optimizer payload",
  );
  if (!input.generated_id) equal(input.strategy ?? "IntersectionOfTwoEma", p.strategy, "strategy");
  equal(
    { fast: input.fast, slow: input.slow, phases: input.phases, filters: input.filters },
    p.parameters,
    "optimizer grid/phases/filters",
  );
  const grid = optimizerGrid(input);
  if (p.estimatedPasses !== grid.passes)
    throw new Error("Optimizer reservation must equal full grid phase estimate");
  return input;
}

/** A completed normalized native report is the accounting authority, never pass_count_estimate. */
export function reconcileOptimizerPasses(
  raw: unknown,
  config: unknown,
  input: z.output<typeof optimizerInput>,
) {
  const phases = z.object({ phases: z.array(phaseSchema) }).parse(config).phases;
  const normalized = normalizeOptimizerReport(raw, input, phases);
  return normalized.reduce((n, phase) => n + phase.candidates.length, 0);
}

async function verifyArchivedIdentity(root: string, experimentId: string, job: ArcJob, verifyDataset = true) {
  const provenance = z
    .object({ strategy_version: z.string(), engine_version: z.string(), mcp_api_version: z.literal("V2") })
    .parse(await getExperimentArtifact(root, experimentId, "provenance.json"));
  equal(provenance.strategy_version, job.plan.strategyVersion, "archived source");
  equal(provenance.engine_version, job.plan.engineVersion, "archived engine");
  if (verifyDataset) {
    const data = z
      .object({ sha256: z.string(), ticker: z.string(), timeframe: z.string().optional() })
      .parse(await getExperimentArtifact(root, experimentId, "dataset.json"));
    equal(`sha256:${data.sha256}`, job.plan.datasetVersion, "executed data");
    equal(data.ticker, job.plan.ticker, "executed instrument");
    equal(data.timeframe ?? "Day", job.plan.timeframe, "executed timeframe");
  }
}

async function validationSpec(env: NodeJS.ProcessEnv, root: string, job: ArcJob) {
  const p = job.plan,
    input = validationInput.parse(p.payload),
    e = execution.parse(p.execution);
  equal({ from: input.from, to: input.to }, { from: p.from, to: p.to }, "validation window");
  if (p.timeframe !== "Day" || p.estimatedPasses !== 3)
    throw new Error("Validation requires daily timeframe and three reserved stress passes");
  if (!(await checkDevelopmentArchive(root, input.calibration_run)))
    throw Error("Archived development calibration required");
  const spec = optimizerInput.parse(await getExperimentArtifact(root, input.calibration_run, "request.json"));
  equal(
    {
      ticker: spec.ticker,
      capital: spec.capital,
      commission: spec.commission_percent,
      slippage: spec.slippage_steps,
    },
    { ticker: p.ticker, capital: e.capital, commission: p.commissionPercent, slippage: p.slippageSteps },
    "calibration execution",
  );
  if (!spec.generated_id) equal(spec.strategy ?? "IntersectionOfTwoEma", p.strategy, "calibration strategy");
  if (input.from <= spec.to) throw new Error("Validation overlaps calibration");
  const provenance = z
    .object({ strategy_version: z.string(), engine_version: z.string() })
    .parse(await getExperimentArtifact(root, input.calibration_run, "provenance.json"));
  equal(provenance.strategy_version, p.strategyVersion, "calibration source");
  equal(provenance.engine_version, p.engineVersion, "calibration engine");
  const schedule = z
    .object({ phases: z.array(phaseSchema) })
    .parse(await getExperimentArtifact(root, input.calibration_run, "optimizer-config.json"));
  const phases = normalizeOptimizerReport(
    await getExperimentArtifact(root, input.calibration_run, "osoptimizer-report.json"),
    spec,
    schedule.phases,
  );
  z.object({ status: z.literal("completed") }).parse(
    await getExperimentArtifact(root, input.calibration_run, "summary.json"),
  );
  const selected = phases
    .filter((x) => x.type === "InSample")
    .at(-1)
    ?.candidates.find((x) => x.eligible);
  if (!selected) throw new Error("No eligible frozen calibration candidate");
  equal(
    {
      fast: selected.fast,
      slow: selected.slow,
      min_trades: input.min_trades,
      max_drawdown_percent: input.max_drawdown_percent,
      commission_stress_multiplier: input.commission_stress_multiplier,
      extra_slippage_steps: input.extra_slippage_steps,
    },
    p.parameters,
    "frozen validation parameters/criteria",
  );
  // Source resolution must use the generated id from calibration too.
  if (spec.generated_id) {
    const profile = await registeredProfile(root, spec.generated_id, env);
    equal(profile.strategy, p.strategy, "generated calibration identity");
    equal(hash(await readFile(profile.source)), p.strategyVersion, "generated calibration source");
  }
  return input;
}

/** Reviewed historical operations only. Failure after a start leaves ARC accounting unresolved. */
export async function executeArcJob(
  env: NodeJS.ProcessEnv,
  root: string,
  job: ArcJob,
): Promise<ArcExecutionResult> {
  job.signal?.throwIfAborted();
  if (job.plan.kind === "development_backtest") {
    await arcDb(root, (db) => assertNativeBenchmarkPlanRegistration(db, job.campaignId, job.plan));
  }
  if (job.plan.kind === "generation_cycle")
    throw Error(
      "Generated compound ARC requires the dedicated verified adapter; production execution unavailable",
    );
  if (job.plan.kind === "allocation")
    throw new Error(
      "Allocation requires separately validated ACCEPT candidates and portfolio preregistration",
    );
  const identity = await verifyArcExecutionIdentity(env, root, job);
  const pinned = { expectedDataset: { path: identity.datasetPath, version: job.plan.datasetVersion } };
  job.signal?.throwIfAborted();
  if (job.plan.kind === "optimization") {
    const input = checkedOptimizerPlan(job),
      result = await runOptimizerExperiment(env, input, root, job.signal, pinned);
    await verifyArchivedIdentity(root, result.run, job);
    const actualPasses = reconcileOptimizerPasses(
      await getExperimentArtifact(root, result.run, "osoptimizer-report.json"),
      await getExperimentArtifact(root, result.run, "optimizer-config.json"),
      input,
    );
    return {
      experimentId: result.run,
      actualPasses,
      actualInvocations: 1,
      verdict: "NEEDS_MORE_TESTING",
      findings: [
        {
          type: "EXPERIMENTAL_OBSERVATION",
          note: "Optimization is development evidence only",
          phases: result.phases,
        },
      ],
    };
  }
  if (job.plan.kind === "validation") {
    const input = await validationSpec(env, root, job);
    job.signal?.throwIfAborted();
    const result = await runValidation(env, input, root, job.signal, true, {
      ...pinned,
      expectedEngineVersion: job.plan.engineVersion,
    });
    if (result.scenarios.length !== 3 || result.scenarios.some((s) => s.status !== "completed"))
      throw new Error(
        `Validation ${result.run} has incomplete stress runs; reconcile attempted passes before resume`,
      );
    for (const scenario of result.scenarios)
      if (scenario.status === "completed") await verifyArchivedIdentity(root, scenario.run, job);
    return {
      experimentId: result.run,
      actualPasses: 3,
      actualInvocations: 3,
      verdict: result.verdict === "ACCEPT" ? "NEEDS_MORE_TESTING" : result.verdict,
      findings: [
        {
          type: "EXPERIMENTAL_OBSERVATION",
          nativeVerdict: result.verdict,
          note: "Development validation; final statistical/holdout gate remains mandatory",
          reasons: result.reasons,
        },
      ],
    };
  }
  const input = testerInput.parse(job.plan.payload),
    p = job.plan,
    e = execution.parse(p.execution);
  equal(input.position_sizing ?? null, e.position_sizing ?? null, "position sizing policy");
  equal(input.execution_model ?? null, e.execution_model ?? null, "execution model version and settings");
  equal(
    {
      ticker: input.ticker,
      from: input.from,
      to: input.to,
      timeframe: input.timeframe ?? "Day",
      commission: input.commission_percent,
      slippage: input.slippage_steps,
      capital: input.capital,
      source: input.source ?? "iss",
    },
    {
      ticker: p.ticker,
      from: p.from,
      to: p.to,
      timeframe: p.timeframe,
      commission: p.commissionPercent,
      slippage: p.slippageSteps,
      capital: e.capital,
      source: e.source,
    },
    "tester payload",
  );
  if (!input.generated_id) equal(input.strategy ?? "IntersectionOfTwoEma", p.strategy, "tester strategy");
  equal({ fast: input.fast, slow: input.slow }, p.parameters, "tester parameters");
  if (p.estimatedPasses !== 1) throw new Error("Tester must reserve exactly one pass");
  job.signal?.throwIfAborted();
  const result = await runTesterExperiment(env, input, root, job.signal, pinned);
  await verifyArchivedIdentity(root, result.run, job);
  const eqa = result.independent_equity;
  return {
    experimentId: result.run,
    actualPasses: 1,
    actualInvocations: 1,
    verdict: "NEEDS_MORE_TESTING",
    findings: [
      {
        type: "EXPERIMENTAL_OBSERVATION",
        metrics: result.metrics,
        ...(input.conditional_execution_model
          ? { conditional_execution_model: input.conditional_execution_model }
          : {}),
        independent_equity: {
          status: eqa.status,
          equity_complete: eqa.equity_complete,
          native_reconciled: eqa.native_reconciled,
          realized_pnl: eqa.realized_pnl,
          unrealized_pnl: eqa.unrealized_pnl,
          net_pnl: eqa.net_pnl,
          fees: eqa.fees,
          confirmed_drawdown: eqa.confirmed_drawdown,
          metrics_status: eqa.metrics_status,
        },
      },
    ],
  };
}
