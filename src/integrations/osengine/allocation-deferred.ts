// SPDX-License-Identifier: Apache-2.0
import { mkdir, open, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { runAllocation } from "./allocation.js";
import { allocationSettings } from "./allocation-math.js";
import { replayLimits } from "./allocation-replay.js";
import { getExperiment, getExperimentArtifact } from "./experiment-store.js";
import { listFinalAdmissions, withFinalAdmissionAccess } from "./final-admission.js";
import { runTesterExperiment } from "./tester.js";

export const deferredAllocationInput = z
  .strictObject({
    task: z.literal("PA-REAL-01"),
    settings: allocationSettings,
    limits: replayLimits,
    evaluation_from: z.iso.date(),
    evaluation_to: z.iso.date(),
    instruments: z
      .array(
        z.strictObject({
          ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
          lot_size: z.number().int().positive(),
          sector: z.string().min(1).max(80),
        }),
      )
      .min(2)
      .max(20),
  })
  .refine(
    (x) =>
      x.evaluation_from < x.evaluation_to &&
      new Set(x.instruments.map(({ ticker }) => ticker)).size === x.instruments.length,
    "Use increasing evaluation dates and unique instruments",
  );
const taskPath = (root: string) => join(dirname(root), "allocation-deferred.json");

async function save(root: string, value: unknown) {
  const temporary = `${taskPath(root)}.${process.pid}.tmp`;
  await writeFile(temporary, JSON.stringify(value, null, 2));
  await rename(temporary, taskPath(root));
}

export async function configureDeferredAllocation(root: string, input: unknown) {
  const plan = deferredAllocationInput.parse(input);
  await mkdir(dirname(root), { recursive: true });
  await save(root, { status: "WAITING_FOR_ACCEPT", plan, attempts: [] });
  return deferredAllocationStatus(root);
}

export async function deferredAllocationStatus(root: string) {
  try {
    return JSON.parse(await readFile(taskPath(root), "utf8")) as unknown;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { status: "NOT_CONFIGURED", task: "PA-REAL-01" };
    throw error;
  }
}

export async function resumeDeferredAllocation(env: NodeJS.ProcessEnv, root: string) {
  if (env.OSENGINE_DEFERRED_ACTIVE === "1") return;
  let task: { status: string; plan: z.output<typeof deferredAllocationInput>; attempts: unknown[] };
  try {
    const value = JSON.parse(await readFile(taskPath(root), "utf8"));
    task = {
      status: z.string().parse(value.status),
      plan: deferredAllocationInput.parse(value.plan),
      attempts: z.array(z.unknown()).parse(value.attempts),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (task.status === "COMPLETED") return;
  const lockPath = `${taskPath(root)}.lock`;
  const lock = await open(lockPath, "wx").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "EEXIST") return undefined;
    throw error;
  });
  if (!lock) return;
  try {
    const matches = [];
    for (const validationId of await listFinalAdmissions(root))
      matches.push(
        await withFinalAdmissionAccess(root, validationId, () => getExperiment(root, validationId)),
      );
    const picked: { validation_run: string; test_run: string; lot_size: number; sector: string }[] = [];
    const names = new Set<string>();
    const eligible: {
      validation: string;
      training: Awaited<ReturnType<typeof getExperiment>>;
      instrument: z.output<typeof deferredAllocationInput>["instruments"][number];
      identity: string;
    }[] = [];
    for (const row of matches) {
      const instrument = task.plan.instruments.find(({ ticker }) => ticker === row.instrument);
      if (!instrument || names.has(instrument.ticker)) continue;
      const summary = z
        .object({
          scenarios: z.array(z.object({ name: z.string(), status: z.string(), run: z.string().optional() })),
        })
        .parse(
          await withFinalAdmissionAccess(root, String(row.id), () =>
            getExperimentArtifact(root, String(row.id), "summary.json"),
          ),
        );
      const base = summary.scenarios.find(({ name, status }) => name === "base" && status === "completed");
      if (!base?.run) continue;
      const training = await withFinalAdmissionAccess(root, String(row.id), () =>
        getExperiment(root, base.run!),
      );
      if (!training.to_date || String(training.to_date) >= task.plan.evaluation_from || !training.parameters)
        continue;
      const identity = `${training.from_date}/${training.to_date}/${training.timeframe}`;
      if (eligible.length && eligible[0]?.identity !== identity) continue;
      eligible.push({ validation: String(row.id), training, instrument, identity });
      names.add(instrument.ticker);
    }
    if (eligible.length < 2) {
      await save(root, { ...task, status: "WAITING_FOR_ACCEPT", eligible_count: eligible.length });
      return;
    }
    const nested = { ...env, OSENGINE_DEFERRED_ACTIVE: "1" };
    for (const { validation, training, instrument } of eligible) {
      const parameters = z.record(z.string(), z.unknown()).parse(training.parameters);
      const repeated = await runTesterExperiment(
        nested,
        { ...parameters, from: task.plan.evaluation_from, to: task.plan.evaluation_to },
        root,
      );
      picked.push({
        validation_run: validation,
        test_run: repeated.run,
        lot_size: instrument.lot_size,
        sector: instrument.sector,
      });
    }
    const result = await runAllocation(
      nested,
      {
        source: "archived",
        engine: "osengine",
        settings: task.plan.settings,
        limits: task.plan.limits,
        candidates: picked,
      },
      root,
    );
    await save(root, { ...task, status: "COMPLETED", allocation_run: result.run, candidates: picked });
  } catch (error) {
    await save(root, {
      ...task,
      status: "RETRY_REQUIRED",
      attempts: [
        ...task.attempts,
        { at: new Date().toISOString(), error: error instanceof Error ? error.message : String(error) },
      ],
    });
  } finally {
    await lock.close();
    await unlink(lockPath);
  }
}
