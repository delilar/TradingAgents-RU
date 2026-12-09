// SPDX-License-Identifier: Apache-2.0

import { isDeepStrictEqual } from "node:util";
import { isRecord } from "../../config/json.js";
import { runAllocation } from "./allocation.js";
import { replayEventResearch } from "./event-research-workflow.js";
import { compareIdentity, getExperiment, getExperimentArtifact, recordReplay } from "./experiment-store.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { runTesterExperiment } from "./tester.js";
import { runValidation } from "./validation.js";

export async function replayExperiment(env: NodeJS.ProcessEnv, runs: string, id: string) {
  const original = await getExperiment(runs, id);
  if (original.engine_version === "arc-exchange-event-v3") return replayEventResearch(runs, id);
  if (original.status !== "completed" || !original.parameters)
    throw new Error("Only completed experiments with an archived request can be replayed.");
  let parameters = original.parameters;
  if (isRecord(parameters) && (original.kind === "backtest" || original.kind === "validation")) {
    const file = original.kind === "backtest" ? "request.json" : "plan.json";
    if (original.files.some((f) => f.name === file)) {
      const archived = await getExperimentArtifact(runs, id, file);
      const spec = original.kind === "backtest" && isRecord(archived) ? archived.spec : archived;
      if (isRecord(spec)) {
        const resolved = { ...parameters };
        for (const key of ["native_slippage_policy", "conditional_execution_model"]) {
          if (key in parameters && !isDeepStrictEqual(parameters[key], spec[key]))
            throw new Error("Archived native execution policy differs from experiment parameters");
          if (key in spec) resolved[key] = spec[key];
        }
        parameters = resolved;
      }
    }
  }
  const repeated =
    original.kind === "allocation"
      ? await runAllocation(env, parameters, runs)
      : original.kind === "validation"
        ? await runValidation(env, parameters, runs, undefined, true)
        : original.kind === "optimization"
          ? await runOptimizerExperiment(env, parameters, runs)
          : await runTesterExperiment(env, parameters, runs);
  const archived = await getExperiment(runs, repeated.run);
  const identity = compareIdentity({ ...original, parameters }, archived);
  await recordReplay(runs, id, repeated.run, identity);
  return { original: id, repeated: repeated.run, identity };
}
