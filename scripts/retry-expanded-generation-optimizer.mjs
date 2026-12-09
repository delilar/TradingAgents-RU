// SPDX-License-Identifier: Apache-2.0
// Operator-only continuation of failed, already exposed generation controls.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { arcFingerprint } from "../dist/integrations/osengine/arc-fingerprint.js";
import { developmentDataAllowed } from "../dist/integrations/osengine/data-exposure.js";
import {
  getExperiment,
  getExperimentArtifact,
  saveWorkflowReport,
} from "../dist/integrations/osengine/experiment-store.js";
import { loadGeneratedStrategy } from "../dist/integrations/osengine/generation.js";
import { runOptimizerExperiment } from "../dist/integrations/osengine/optimizer.js";
import { runValidation } from "../dist/integrations/osengine/validation.js";

const base = resolve(import.meta.dirname, "../../../work/arc/generation-topology-acceptance");
const archive = join(base, "profile/osengine-runs");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const nativePort = process.env.OSENGINE_MCP_PORT;
if (
  nativePort !== "16523" ||
  resolve(process.env.OSENGINE_EXPERIMENT_HOME ?? ".") !== join(base, "profile") ||
  resolve(process.env.OSENGINE_LOCAL_DATA_DIR ?? ".") !== join(base, "bin/Data") ||
  resolve(process.env.OSENGINE_GENERATED_DIR ?? ".") !== join(base, "bin/Custom/Robots") ||
  process.env.OSENGINE_TESTER_ISOLATED !== "1"
)
  throw Error("The exact isolated historical instance is required");
const protocol = await read(join(base, "retry-protocol.json"));
if (
  protocol.contract !== "full-grid-local-filter-v2" ||
  protocol.classification !== "DEVELOPMENT_DIAGNOSTIC_ONLY" ||
  protocol.attempt_budget !== protocol.attempts.length ||
  protocol.attempts.length > 5
)
  throw Error("Invalid fixed retry protocol");
for (const attempt of protocol.attempts) {
  const old = join(archive, attempt.prior_workflow);
  const [plan, generated, failure, initial] = await Promise.all(
    ["plan.json", "generation.json", "failure.json", "initial.json"].map((n) => read(join(old, n))),
  );
  if (
    plan.generation.model !== attempt.model ||
    !failure.error.includes("complete training grid") ||
    attempt.initial !== initial.run ||
    failure.completed.initial !== initial.run ||
    generated.id !== attempt.generated_id ||
    !failure.error.includes(attempt.failed_optimizer)
  )
    throw Error("Prior workflow or failure does not match fixed retry");
  const robot = await loadGeneratedStrategy(archive, generated.id);
  if (robot.status !== "registered" || robot.source_sha256 !== generated.source_sha256)
    throw Error("Exact reviewed existing registered source required");
  const priorInitial = await getExperiment(archive, initial.run);
  const priorFailed = await getExperiment(archive, attempt.failed_optimizer);
  const priorRequest = await getExperimentArtifact(archive, initial.run, "request.json");
  if (
    priorInitial.status !== "completed" ||
    priorFailed.status !== "failed" ||
    priorRequest.spec.generated_id !== generated.id ||
    priorRequest.spec.from !== plan.calibration.from ||
    priorRequest.spec.to !== plan.calibration.to ||
    !(await developmentDataAllowed(
      archive,
      plan.calibration.ticker,
      plan.calibration.from,
      plan.calibration.to,
    )) ||
    !(await developmentDataAllowed(archive, plan.calibration.ticker, plan.control.from, plan.control.to))
  )
    throw Error("Control is not a verified development continuation");
  const id = "workflow_" + arcFingerprint({ protocol, attempt }).slice(0, 32);
  const out = join(archive, id);
  // Directory creation is a one-shot claim: a crash/uncertain run cannot replay.
  await mkdir(out);
  const retryPlan = {
    ...plan,
    calibration: { ...plan.calibration, report_contract: protocol.contract },
    prior_workflow: attempt.prior_workflow,
    initial: initial.run,
    prior_failed_optimizer: attempt.failed_optimizer,
    classification: protocol.classification,
  };
  const save = (name, value) => writeFile(join(out, name), JSON.stringify(value, null, 2), { flag: "wx" });
  await save("plan.json", retryPlan);
  await save("generation.json", generated);
  await save("initial.json", initial);
  let optimization = null,
    validation = null;
  try {
    optimization = await runOptimizerExperiment(
      process.env,
      {
        ...retryPlan.calibration,
        generated_id: generated.id,
        hypothesis: plan.generation.hypothesis,
      },
      archive,
    );
    await save("calibration.json", { run: optimization.run });
    validation = await runValidation(
      process.env,
      { ...plan.control, calibration_run: optimization.run },
      archive,
    );
    const result = {
      status: "completed",
      generated,
      initial: initial.run,
      calibration: optimization.run,
      validation: validation.run,
      verdict: validation.verdict,
      folder: out,
      prior_workflow: attempt.prior_workflow,
      report_contract: protocol.contract,
    };
    await save("summary.json", result);
    await saveWorkflowReport(archive, id, { plan: retryPlan, result });
    console.log(
      JSON.stringify({
        id,
        model: attempt.model,
        status: result.status,
        initial: initial.run,
        calibration: optimization.run,
        validation: validation.run,
        verdict: validation.verdict,
      }),
    );
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replaceAll(
      process.env.OSENGINE_MCP_API_KEY || "\u0000",
      "***",
    );
    const failure = {
      status: "failed",
      error: message,
      completed: { generation: generated.id, initial: initial.run, calibration: optimization?.run ?? null },
    };
    await save("failure.json", failure);
    await saveWorkflowReport(archive, id, { plan: retryPlan, failure });
    console.log(JSON.stringify({ id, model: attempt.model, ...failure }));
  }
}
