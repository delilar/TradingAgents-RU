// SPDX-License-Identifier: Apache-2.0
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { generationInput, runGeneration } from "./generation.js";
import { optimizerInput } from "./optimizer-report.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { runTesterExperiment } from "./tester.js";
import { runValidation, validationInput } from "./validation.js";
import { saveWorkflowReport } from "./experiment-store.js";

export const generationWorkflowInput = z.strictObject({
  generation: generationInput,
  calibration: optimizerInput,
  control: z.strictObject({
    from: validationInput.shape.from, to: validationInput.shape.to, min_trades: validationInput.shape.min_trades,
    max_drawdown_percent: validationInput.shape.max_drawdown_percent,
    commission_stress_multiplier: validationInput.shape.commission_stress_multiplier,
    extra_slippage_steps: validationInput.shape.extra_slippage_steps,
  }),
});

export async function runGenerationWorkflow(env: NodeJS.ProcessEnv, raw: unknown, root: string, signal?: AbortSignal) {
  const input = generationWorkflowInput.parse(raw);
  if (input.control.from <= input.calibration.to) throw new Error("Generated strategy requires control after all calibration data.");
  const id = `workflow_${randomUUID().replaceAll("-", "")}`;
  const folder = join(root, id);
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) => writeFile(join(folder, name), JSON.stringify(value, null, 2));
  await save("plan.json", input);
  try {
    const generated = await runGeneration(env, input.generation, root, signal);
    await save("generation.json", generated);
    const identity = generated.status === "reuse_existing" ? { strategy: generated.selected_strategy }
      : "id" in generated && generated.status === "registered" ? { generated_id: generated.id }
      : undefined;
    if (!identity) throw new Error("Workflow requires a compiled and registered robot.");
    const calibration = { ...input.calibration, hypothesis: input.generation.hypothesis, strategy: undefined, generated_id: undefined, ...identity };
    const { phases: _phases, filters: _filters, ...initialSpec } = calibration;
    const initial = await runTesterExperiment(env, { ...initialSpec, fast: calibration.fast.start, slow: calibration.slow.start,
      source: "osdata" }, root, signal);
    const optimized = await runOptimizerExperiment(env, calibration, root, signal);
    const validated = await runValidation(env, { ...input.control, calibration_run: optimized.run }, root, signal);
    const result = { status: "completed", generated, initial: initial.run, calibration: optimized.run,
      validation: validated.run, verdict: validated.verdict, folder };
    await save("summary.json", result);
    await saveWorkflowReport(root, id, { plan: input, result });
    return result;
  } catch (error) {
    const failure = { status: "failed", error: error instanceof Error ? error.message : String(error) };
    await save("failure.json", failure);
    await saveWorkflowReport(root, id, { plan: input, failure });
    throw error;
  }
}
