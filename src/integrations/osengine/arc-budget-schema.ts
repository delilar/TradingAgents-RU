// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { localWorkerLimits } from "./arc-local-worker.js";

export const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const modelIdentity = {
  provider: z.string().min(1),
  model: z.string().min(1),
  modelVersion: z.string().min(1),
};
export const tariff = z
  .strictObject({
    ...modelIdentity,
    version: z.string().min(1),
    currency: z.literal("USD"),
    inputMicrosPerMillion: count,
    outputMicrosPerMillion: count,
    reasoningMicrosPerMillion: count,
    billingMode: z.literal("chatgpt_subscription").optional(),
  })
  .refine(
    (t) =>
      t.provider === "codex"
        ? t.billingMode === "chatgpt_subscription" &&
          t.inputMicrosPerMillion === 0 &&
          t.outputMicrosPerMillion === 0 &&
          t.reasoningMicrosPerMillion === 0
        : t.billingMode === undefined,
    "Codex requires subscription-only zero incremental API spend",
  );
export const stagePassLimits = z.strictObject({
  screening: count,
  detailed: count,
  development: count,
  independent: count.positive(),
});
export const arcBudgetSchema = z
  .strictObject({
    maxHypotheses: count.positive(),
    maxExperimentRuns: count.positive(),
    maxBacktestPasses: count.positive(),
    maxIterations: count.positive(),
    localWorkerLimits: localWorkerLimits.optional(),
    stagePassLimits: stagePassLimits.optional(),
    independentReserve: z
      .strictObject({
        nativeInvocations: count.positive(),
        queueIterations: count.positive(),
        hypotheses: count.optional(),
      })
      .optional(),
    deadlineUtc: z.iso.datetime().optional(),
    maxWallTimeHours: z.number().positive(),
    maxHypothesisDepth: count,
    maxLlmRequests: count.default(0),
    maxTokens: count.default(0),
    maxApiCost: z
      .number()
      .nonnegative()
      .max(Number.MAX_SAFE_INTEGER / 1_000_000)
      .default(0),
    maxConcurrentLlmRequests: count.positive().default(1),
    maxConcurrentAgents: count.positive().default(1),
    maxProcessCpuPercent: z.number().positive().optional(),
    maxProcessRssBytes: count.positive().optional(),
    llmTariffs: z.array(tariff).max(100).default([]),
  })
  .refine(
    (x) =>
      !x.stagePassLimits ||
      Object.values(x.stagePassLimits).reduce((n, limit) => n + BigInt(limit), 0n) <=
        BigInt(x.maxBacktestPasses),
    "Stage allocations exceed total backtest pass limit",
  )
  .refine(
    (x) =>
      !x.independentReserve ||
      (x.independentReserve.nativeInvocations <= x.maxExperimentRuns &&
        x.independentReserve.queueIterations <= x.maxIterations &&
        (x.independentReserve.hypotheses ?? 0) <= x.maxHypotheses),
    "Independent reserve exceeds campaign budget",
  )
  .refine(
    (x) =>
      new Set(
        x.llmTariffs.map((t) =>
          arcFingerprint({
            provider: t.provider,
            model: t.model,
            modelVersion: t.modelVersion,
            version: t.version,
          }),
        ),
      ).size === x.llmTariffs.length,
    "Duplicate tariff identity",
  );

export function campaignDeadline(startedAt: number | null, limits: z.infer<typeof arcBudgetSchema>) {
  return Math.min(
    startedAt === null ? Infinity : startedAt + limits.maxWallTimeHours * 3_600_000,
    limits.deadlineUtc ? Date.parse(limits.deadlineUtc) : Infinity,
  );
}
