// SPDX-License-Identifier: Apache-2.0
import { createHash, randomUUID } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { z } from "zod";
import { experimentId, getExperimentArtifact, saveWorkflowReport } from "./experiment-store.js";
import { auditNativeEquity } from "./native-equity.js";
import { parseOsDataCandles } from "./osdata.js";
import { auditTerminalReconciliation } from "./terminal-reconciliation.js";

/** Append a separately identified audit. Never edit/rearchive the source experiment. */
export async function auditArchivedEquity(env: NodeJS.ProcessEnv, runs: string, input: unknown) {
  const id = experimentId.parse(input);
  if (!id.startsWith("ta_")) throw new Error("Equity audit requires a historical backtest id");
  const request = z
    .object({
      spec: z.object({
        capital: z.number().positive(),
        ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
        from: z.iso.date(),
        to: z.iso.date(),
        timeframe: z.enum(["Day", "Hour1", "Min30"]).optional(),
      }),
      data: z.object({
        setName: z.string().regex(/^Set_[A-Za-z0-9_]+$/),
        source: z.literal("MoexDataServer"),
        sha256: z.string().regex(/^[0-9a-f]{64}$/),
      }),
    })
    .parse(await getExperimentArtifact(runs, id, "request.json"));
  const report = await getExperimentArtifact(runs, id, "ostester-report.json");
  const { spec, data } = request,
    timeframe = spec.timeframe ?? "Day";
  if (!env.OSENGINE_LOCAL_DATA_DIR || !isAbsolute(env.OSENGINE_LOCAL_DATA_DIR))
    throw new Error("Verified local native dataset directory required");
  const root = await realpath(env.OSENGINE_LOCAL_DATA_DIR);
  const path = await realpath(join(root, data.setName, spec.ticker, timeframe, `${spec.ticker}.txt`));
  const child = relative(root, path);
  if (child.startsWith("..") || isAbsolute(child))
    throw new Error("Dataset escaped local historical directory");
  const bytes = await readFile(path);
  if (createHash("sha256").update(bytes).digest("hex") !== data.sha256)
    throw new Error("Archived dataset hash mismatch");
  const candles = parseOsDataCandles(bytes.toString("utf8"), spec, timeframe);
  const result = auditNativeEquity(report, {
    capital: spec.capital,
    ticker: spec.ticker,
    timeframe,
    candles,
    moexRubleSharesVerified: true,
  });
  const auditId = `workflow_${randomUUID().replaceAll("-", "")}`;
  const terminal = auditTerminalReconciliation(report, result, {
    ticker: spec.ticker,
    timeframe,
    time_zone: "Europe/Moscow",
    timestamp_basis: "bar_start",
    candles,
  });
  const evidence = {
    audit: auditId,
    source_experiment: id,
    dataset_sha256: data.sha256,
    equity: result,
    terminal_reconciliation: terminal,
  };
  await saveWorkflowReport(runs, auditId, evidence);
  return evidence;
}
