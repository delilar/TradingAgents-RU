// SPDX-License-Identifier: Apache-2.0
import { compareIdentity, getExperiment, recordReplay } from "./experiment-store.js";
import { runOptimizerExperiment } from "./optimizer.js";
import { runTesterExperiment } from "./tester.js";
import { runValidation } from "./validation.js";
import { runAllocation } from "./allocation.js";

export async function replayExperiment(env: NodeJS.ProcessEnv, runs: string, id: string) {
  const original = await getExperiment(runs, id);
  if (original.status !== "completed" || !original.parameters) throw new Error("Only completed experiments with an archived request can be replayed.");
  const repeated = original.kind === "allocation"
    ? await runAllocation(env, original.parameters, runs)
    : original.kind === "validation"
    ? await runValidation(env, original.parameters, runs, undefined, true)
    : original.kind === "optimization"
      ? await runOptimizerExperiment(env, original.parameters, runs)
      : await runTesterExperiment(env, original.parameters, runs);
  const archived = await getExperiment(runs, repeated.run);
  const identity = compareIdentity(original, archived);
  await recordReplay(runs, id, repeated.run, identity);
  return { original: id, repeated: repeated.run, identity };
}
