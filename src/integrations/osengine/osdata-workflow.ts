// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { open, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { developmentDataAllowed, recordDataExposure } from "./data-exposure.js";
import { saveWorkflowReport } from "./experiment-store.js";
import { assertFinalDataAccess } from "./final-registry.js";
import { prepareOsDataSet } from "./osdata.js";
import { researchTimeframes } from "./research-strategies.js";

const ticker = z
  .string()
  .regex(/^[A-Z0-9]{1,16}$/)
  .refine(
    (s) => !/^[A-Z]{2}[A-Z0-9]{9}[0-9]$/.test(s),
    "Use the exact equity ticker returned by instrument resolution",
  );
export const osdataPrepareInput = z
  .strictObject({
    ticker,
    from: z.iso.date(),
    to: z.iso.date(),
    timeframe: z.enum(researchTimeframes).default("Day"),
  })
  .refine((x) => x.from < x.to, "Increasing ISO date bounds required");
export const osdataStatusInput = z.strictObject({ id: z.string().regex(/^workflow_[a-f0-9]{32}$/) });
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const reportSchema = z
  .strictObject({
    kind: z.literal("OSDATA_PREPARATION"),
    schema_version: z.literal(1),
    id: osdataStatusInput.shape.id,
    scope: osdataPrepareInput,
    status: z.enum(["PREPARED", "FAILED_OR_UNCERTAIN"]),
    dataset: z.record(z.string(), z.unknown()).nullable(),
    reason: z.string().nullable(),
    permits_admission: z.literal(false),
  })
  .refine(
    (r) =>
      r.status === "PREPARED"
        ? r.dataset !== null && r.reason === null
        : r.dataset === null && r.reason !== null,
    "Inconsistent preparation outcome",
  );
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const boundedScope = async (root: string, spec: z.infer<typeof osdataPrepareInput>) => {
  await assertFinalDataAccess(root, spec.ticker, spec.from, spec.to);
  if (!(await developmentDataAllowed(root, spec.ticker, spec.from, spec.to)))
    throw Error("Dataset preparation and public status are development-only.");
};

/** Standalone preparation uses the native pipeline's existing exclusive port lock.
 * A development exposure is committed before any native/public historical data read.
 * The report attests to preparation at that instant, not current files after subsequent use.
 */
export async function prepareOsDataForResearch(
  env: NodeJS.ProcessEnv,
  root: string,
  input: unknown,
  signal?: AbortSignal,
  prepare: typeof prepareOsDataSet = prepareOsDataSet,
) {
  const scope = osdataPrepareInput.parse(input);
  await boundedScope(root, scope);
  signal?.throwIfAborted();
  const key = env.OSENGINE_MCP_API_KEY?.trim(),
    port = Number(env.OSENGINE_MCP_PORT ?? "6500");
  if (
    env.OSENGINE_TESTER_ISOLATED !== "1" ||
    !key ||
    /[\r\n]/.test(key) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535
  )
    throw Error("Standalone preparation requires an isolated local OsEngine and valid MCP port/key.");
  const lockPath = join(tmpdir(), `tradingagents-osengine-tester-${port}.lock`);
  const lock = await open(lockPath, "wx").catch((error) => {
    if (isRecord(error) && error.code === "EEXIST")
      throw Error("OsTester is already locked by a research operation.");
    throw error;
  });
  try {
    await boundedScope(root, scope);
    signal?.throwIfAborted();
    const id = "workflow_" + randomUUID().replaceAll("-", "");
    // Atomic exposure registration prevents an independent campaign from sealing
    // this interval after the above check while a native call is in flight.
    await recordDataExposure(root, {
      campaign: "standalone-osdata",
      actor: "data-preparation",
      instrument: scope.ticker,
      from: scope.from,
      to: scope.to,
      purpose: "DEVELOPMENT",
      evidence: id,
    });
    let dataset: Record<string, unknown> | null = null;
    let status: "PREPARED" | "FAILED_OR_UNCERTAIN" = "FAILED_OR_UNCERTAIN";
    let reason: string | null =
      "OsData preparation or tester restoration was not confirmed; do not infer completion.";
    try {
      signal?.throwIfAborted();
      const result = await prepare(env, scope, signal, { minimumCandles: 1 });
      if (
        result.ticker !== scope.ticker ||
        result.board !== "TQBR" ||
        result.requested_from !== scope.from ||
        result.requested_to !== scope.to ||
        result.timeframe !== scope.timeframe ||
        !digest.safeParse(result.sha256).success ||
        !digest.safeParse(result.quality_sha256).success ||
        !isRecord(result.quality) ||
        hash(result.quality) !== result.quality_sha256 ||
        !digest.safeParse(result.settings_sha256).success
      )
        throw Error("OsData returned a mismatched preparation identity.");
      dataset = result;
      status = "PREPARED";
      reason = null;
    } catch {
      // Backend errors may contain transport credentials. Preserve only the
      // typed failure state, not an unreviewed error string.
    }
    const report = reportSchema.parse({
      kind: "OSDATA_PREPARATION",
      schema_version: 1,
      id,
      scope,
      status,
      dataset,
      reason,
      permits_admission: false,
    });
    const stored = { report, sha256: hash(report) };
    await saveWorkflowReport(root, id, stored);
    return { ...report, sha256: stored.sha256 };
  } finally {
    try {
      await lock.close();
    } finally {
      await unlink(lockPath);
    }
  }
}

/** Returns an archived preparation result only. Never lists another workflow or
 * accesses OsEngine, files for later experiments, or sealed data.
 */
export async function getOsDataResearchStatus(root: string, input: unknown) {
  const { id } = osdataStatusInput.parse(input);
  const db = new DatabaseSync(join(dirname(root), "experiments.sqlite"), { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_report'").get())
      throw Error("Unknown dataset preparation.");
    const row = db.prepare("SELECT body FROM agent_report WHERE id=?").get(id);
    if (typeof row?.body !== "string") throw Error("Unknown dataset preparation.");
    let decoded: unknown;
    try {
      decoded = JSON.parse(row.body);
    } catch {
      throw Error("Unknown or invalid dataset preparation.");
    }
    const parsed = z.strictObject({ report: reportSchema, sha256: digest }).safeParse(decoded);
    if (!parsed.success || parsed.data.report.id !== id || hash(parsed.data.report) !== parsed.data.sha256)
      throw Error("Unknown or invalid dataset preparation.");
    const { report, sha256 } = parsed.data;
    await boundedScope(root, report.scope);
    return { ...report, sha256, checked_status: "ARCHIVED_PREPARATION_ONLY" as const };
  } finally {
    db.close();
  }
}
