// SPDX-License-Identifier: Apache-2.0

import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { developmentDataAllowed } from "./data-exposure.js";
import { assertPinnedNativeEngine } from "./experiment-provenance.js";
import { saveWorkflowReport } from "./experiment-store.js";
import { generatedWarmup } from "./generated-profile.js";
import { generationInput, runGeneration } from "./generation.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { optimizerInput } from "./optimizer-report.js";
import { type PinnedOsDataDataset, readPinnedOsDataSet } from "./osdata.js";
import { runTesterExperiment } from "./tester.js";
import { runValidation, validationInput } from "./validation.js";

export const generationWorkflowInput = z.strictObject({
  generation: generationInput,
  calibration: optimizerInput,
  control: z.strictObject({
    from: validationInput.shape.from,
    to: validationInput.shape.to,
    min_trades: validationInput.shape.min_trades,
    max_drawdown_percent: validationInput.shape.max_drawdown_percent,
    commission_stress_multiplier: validationInput.shape.commission_stress_multiplier,
    extra_slippage_steps: validationInput.shape.extra_slippage_steps,
  }),
});

export async function runGenerationWorkflow(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  root: string,
  signal?: AbortSignal,
  pins?: {
    discovery: PinnedOsDataDataset;
    development: PinnedOsDataDataset;
    engineVersion: string;
    arcOwner?: { campaignId: string; jobId: string };
  },
) {
  const input = generationWorkflowInput.parse(raw);
  if (input.control.from <= input.calibration.to)
    throw new Error("Generated strategy requires control after all calibration data.");
  if (input.generation.enable_position_sizing)
    throw Error(
      "Generated workflow optimizer does not support dynamic sizing; use the reviewed single-bot historical tester.",
    );
  if (input.calibration.strategy || input.calibration.generated_id || input.calibration.hypothesis)
    throw Error(
      "Generation workflow derives the calibration identity and hypothesis from the generation request.",
    );
  if (
    (!input.generation.compile || !input.generation.register) &&
    !(input.generation.model === "price_channel" && !input.generation.force_new)
  )
    throw Error("Generation workflow requires compilation and registration before native testing.");
  if (
    !(await developmentDataAllowed(
      root,
      input.calibration.ticker,
      input.calibration.from,
      input.calibration.to,
    )) ||
    !(await developmentDataAllowed(root, input.calibration.ticker, input.control.from, input.control.to))
  )
    throw Error("Generated research workflow cannot access protected final intervals.");
  // Pin both periods before generating or compiling any source. Each actual native dispatcher
  // rechecks the selected canonical OsData file before configuration and immediately before start.
  if (pins) {
    await assertPinnedNativeEngine(env, pins.engineVersion);
    await readPinnedOsDataSet(env, input.calibration, pins.discovery, signal);
    await readPinnedOsDataSet(
      env,
      { ticker: input.calibration.ticker, from: input.control.from, to: input.control.to },
      pins.development,
      signal,
    );
  }
  const id = `workflow_${randomUUID().replaceAll("-", "")}`;
  const folder = join(root, id);
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2));
  await save("plan.json", input);
  if (pins?.arcOwner) await save("arc-owner.json", pins.arcOwner);
  const completed: { generation?: string; initial?: string; calibration?: string; validation?: string } = {};
  try {
    const generated = await runGeneration(env, input.generation, root, signal);
    await save("generation.json", generated);
    const identity =
      generated.status === "reuse_existing"
        ? { strategy: generated.selected_strategy }
        : "id" in generated && generated.status === "registered"
          ? { generated_id: generated.id }
          : undefined;
    if (!identity) throw new Error("Workflow requires a compiled and registered robot.");
    completed.generation = identity.generated_id ?? identity.strategy!;
    if (pins) await assertPinnedNativeEngine(env, pins.engineVersion);
    const calibration = {
      ...input.calibration,
      hypothesis: input.generation.hypothesis,
      strategy: undefined,
      generated_id: undefined,
      ...identity,
    };
    const {
      phases: _phases,
      filters: _filters,
      report_contract: _reportContract,
      ...initialSpec
    } = calibration;
    const initial = await runTesterExperiment(
      env,
      { ...initialSpec, fast: calibration.fast.start, slow: calibration.slow.start, source: "osdata" },
      root,
      signal,
      pins ? { expectedDataset: pins.discovery } : undefined,
    );
    completed.initial = initial.run;
    await save("initial.json", {
      run: initial.run,
      required_warmup: generatedWarmup(input.generation.model, calibration.slow.start),
    });
    if (pins) await assertPinnedNativeEngine(env, pins.engineVersion);
    const optimized = await runOptimizerExperiment(
      env,
      calibration,
      root,
      signal,
      pins ? { expectedDataset: pins.discovery } : undefined,
    );
    completed.calibration = optimized.run;
    await save("calibration.json", { run: optimized.run });
    const validated = await runValidation(
      env,
      { ...input.control, calibration_run: optimized.run },
      root,
      signal,
      Boolean(pins),
      pins ? { expectedDataset: pins.development, expectedEngineVersion: pins.engineVersion } : undefined,
    );
    completed.validation = validated.run;
    const result = {
      status: "completed",
      generated,
      initial: initial.run,
      calibration: optimized.run,
      validation: validated.run,
      verdict: validated.verdict,
      workflow_id: id,
      folder,
    };
    await save("summary.json", result);
    await saveWorkflowReport(root, id, {
      plan: input,
      result,
      ...(pins?.arcOwner ? { arc_owner: pins.arcOwner } : {}),
    });
    return result;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replaceAll(
      env.OSENGINE_MCP_API_KEY || "\u0000",
      "***",
    );
    const failure = { status: "failed", error: message, completed };
    await save("failure.json", failure);
    await saveWorkflowReport(root, id, {
      plan: input,
      failure,
      ...(pins?.arcOwner ? { arc_owner: pins.arcOwner } : {}),
    });
    throw error;
  }
}
