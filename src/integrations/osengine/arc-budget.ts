// SPDX-License-Identifier: Apache-2.0

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { arcFingerprint } from "./arc-fingerprint.js";
import { type LocalWorker, localWorkerLimits, runLocalWorker } from "./arc-local-worker.js";
import { arcDb, arcTransaction } from "./arc-storage.js";

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tokenBound = count.max(100_000_000);
const modelIdentity = {
  provider: z.string().min(1),
  model: z.string().min(1),
  modelVersion: z.string().min(1),
};
const tariff = z.strictObject({
  ...modelIdentity,
  version: z.string().min(1),
  currency: z.literal("USD"),
  inputMicrosPerMillion: count,
  outputMicrosPerMillion: count,
  reasoningMicrosPerMillion: count,
});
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
      .strictObject({ nativeInvocations: count.positive(), queueIterations: count.positive() })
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
        x.independentReserve.queueIterations <= x.maxIterations),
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
type Tariff = z.infer<typeof tariff>;
const requestSchema = z.strictObject({
  key: z.string().min(1).max(300),
  ...modelIdentity,
  tariffVersion: z.string().min(1),
  prompt: z.string().max(10_000_000),
  framingTokens: tokenBound,
  maxOutputTokens: tokenBound,
  maxReasoningTokens: tokenBound,
  maxCombinedCompletionTokens: tokenBound.optional(),
});
export type ArcLlmRequest = z.infer<typeof requestSchema>;
export interface ArcRuntimeContext {
  signal: AbortSignal;
  /** Available only to trusted adapters that explicitly launch a local Windows worker. */
  runIsolatedWorker?: (worker: LocalWorker) => Promise<void>;
}
export interface ArcLlmContext extends ArcRuntimeContext {
  /** Separate caps; adapter must cap the total if its API counts reasoning in output. */
  maxOutputTokens: number;
  maxReasoningTokens: number;
  maxCombinedCompletionTokens?: number;
}
const usageSchema = z
  .strictObject({
    inputTokens: tokenBound,
    outputTokens: tokenBound,
    reasoningTokens: tokenBound,
    reasoningIncludedInOutput: z.boolean(),
  })
  .refine(
    (x) => !x.reasoningIncludedInOutput || x.outputTokens >= x.reasoningTokens,
    "Included reasoning exceeds reported output",
  );
const receiptSchema = z.strictObject({
  ...modelIdentity,
  providerRequestId: z.string().min(1).max(1000),
  usage: usageSchema,
});
export type ArcLlmReceipt = z.infer<typeof receiptSchema>;
export interface ArcLlmResult<T> extends ArcLlmReceipt {
  value: T;
}
export type ArcLlmInvoker<T> = (context: ArcLlmContext) => Promise<ArcLlmResult<T>>;

function readCampaign(db: DatabaseSync, campaignId: string) {
  const c = db.prepare("SELECT state,started_at,config FROM arc_campaign WHERE id=?").get(campaignId);
  if (!c) throw Error("Unknown campaign");
  return {
    state: String(c.state),
    startedAt: c.started_at ? Date.parse(String(c.started_at)) : null,
    limits: arcBudgetSchema.parse(JSON.parse(String(c.config)).budget),
  };
}
export function markBudgetExhausted(db: DatabaseSync, campaignId: string, reason: string) {
  const changed = db
    .prepare(
      "UPDATE arc_campaign SET state='BUDGET_EXHAUSTED',outcome='INCONCLUSIVE' WHERE id=? AND state NOT IN ('CANCELLED','COMPLETED','FAILED','BUDGET_EXHAUSTED')",
    )
    .run(campaignId);
  if (!changed.changes) return;
  db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
    campaignId,
    new Date().toISOString(),
    JSON.stringify({ action: "BUDGET_EXHAUSTED", reason }),
  );
}
export function campaignDeadline(startedAt: number | null, limits: z.infer<typeof arcBudgetSchema>) {
  return Math.min(
    startedAt === null ? Infinity : startedAt + limits.maxWallTimeHours * 3_600_000,
    limits.deadlineUtc ? Date.parse(limits.deadlineUtc) : Infinity,
  );
}
function wallExpired(c: ReturnType<typeof readCampaign>) {
  return Date.now() >= campaignDeadline(c.startedAt, c.limits);
}
export function budgetRuntimeStatus(db: DatabaseSync, campaignId: string) {
  const c = readCampaign(db, campaignId);
  const llm = db
    .prepare(`SELECT COUNT(CASE WHEN state!='NOT_DISPATCHED' THEN 1 END) AS requests,
    COALESCE(SUM(CASE WHEN state IN ('RUNNING','UNCERTAIN') THEN reserved_tokens ELSE 0 END),0) AS reservedTokens,
    COALESCE(SUM(CASE WHEN state IN ('RUNNING','UNCERTAIN') THEN reserved_micros ELSE 0 END),0) AS reservedMicros,
    COALESCE(SUM(CASE WHEN state='SETTLED' THEN actual_tokens ELSE 0 END),0) AS actualTokens,
    COALESCE(SUM(CASE WHEN state='SETTLED' THEN actual_micros ELSE 0 END),0) AS actualMicros,
    COUNT(CASE WHEN state IN ('RUNNING','UNCERTAIN') THEN 1 END) AS pending,
    COUNT(CASE WHEN state='UNCERTAIN' THEN 1 END) AS uncertain,
    COUNT(CASE WHEN state='SETTLED' THEN 1 END) AS actualRequests,
    COUNT(CASE WHEN state='NOT_DISPATCHED' THEN 1 END) AS notDispatched
    FROM arc_llm_ledger WHERE campaign_id=?`)
    .get(campaignId);
  if (!llm) throw Error("LLM ledger aggregate unavailable");
  const native = Number(
    db
      .prepare("SELECT COUNT(*) AS n FROM arc_job WHERE campaign_id=? AND state IN ('RUNNING','UNCERTAIN')")
      .get(campaignId)?.n,
  );
  const nativeUncertain = Number(
    db.prepare("SELECT COUNT(*) AS n FROM arc_job WHERE campaign_id=? AND state='UNCERTAIN'").get(campaignId)
      ?.n,
  );
  const calls = db
    .prepare(
      "SELECT request_key,state,tariff,reservation,reserved_tokens,reserved_micros,actual_tokens,actual_micros,receipt,error FROM arc_llm_ledger WHERE campaign_id=? ORDER BY created_at,request_key",
    )
    .all(campaignId)
    .map((row) => ({
      key: row.request_key,
      state: row.state,
      tariff: JSON.parse(String(row.tariff)) as unknown,
      reservation: JSON.parse(String(row.reservation)) as unknown,
      estimatedTokens: row.reserved_tokens,
      estimatedCostMicros: row.reserved_micros,
      actualTokens: row.actual_tokens,
      actualCostMicros: row.actual_micros,
      receipt: row.receipt ? receiptSchema.parse(JSON.parse(String(row.receipt))) : null,
      error: row.error,
    }));
  const actualUsage = calls.reduce(
    (total, call) => {
      if (!call.receipt) return total;
      const u = normalized(call.receipt.usage);
      return {
        inputTokens: total.inputTokens + u.inputTokens,
        outputTokens: total.outputTokens + u.outputTokens,
        reasoningTokens: total.reasoningTokens + u.reasoningTokens,
      };
    },
    { inputTokens: 0, outputTokens: 0, reasoningTokens: 0 },
  );
  return {
    accountingVersion: "arc-runtime-budget-v1" as const,
    llm: {
      requests: Number(llm.requests),
      actualRequests: Number(llm.actualRequests),
      reservedRequests: Number(llm.pending),
      notDispatched: Number(llm.notDispatched),
      pending: Number(llm.pending),
      uncertain: Number(llm.uncertain),
      reservedTokens: Number(llm.reservedTokens),
      actualTokens: Number(llm.actualTokens),
      reservedCostMicros: Number(llm.reservedMicros),
      actualCostMicros: Number(llm.actualMicros),
      costBasis: "OBSERVED_TOKENS_TIMES_FROZEN_TARIFF" as const,
      actualUsage,
      currency: "USD" as const,
      calls,
    },
    capacity: {
      activeOrUnknownNative: native,
      nativeUncertain,
      activeOrUnknownLlm: Number(llm.pending),
      maxConcurrentLlmRequests: c.limits.maxConcurrentLlmRequests,
      maxConcurrentAgents: c.limits.maxConcurrentAgents,
    },
    monitoring: {
      scope: "Cooperative local Node process only; no OS quota or native/provider termination guarantee",
      wallElapsedMs: c.startedAt === null ? 0 : Math.max(0, Date.now() - c.startedAt),
      deadlineUtc: c.limits.deadlineUtc ?? null,
      localWorker: c.limits.localWorkerLimits
        ? {
            mechanism: "WINDOWS_JOB_OBJECT",
            scope: "Workers launched through runIsolatedWorker only",
            ...c.limits.localWorkerLimits,
          }
        : null,
      wallLimitMs: c.limits.maxWallTimeHours * 3_600_000,
      maxProcessCpuPercent: c.limits.maxProcessCpuPercent ?? null,
      maxProcessRssBytes: c.limits.maxProcessRssBytes ?? null,
      observations: db
        .prepare("SELECT * FROM arc_runtime_observation WHERE campaign_id=? ORDER BY observed_at")
        .all(campaignId),
    },
  };
}
export function hasPendingLlm(db: DatabaseSync, campaignId: string) {
  return !!db
    .prepare("SELECT 1 FROM arc_llm_ledger WHERE campaign_id=? AND state IN ('RUNNING','UNCERTAIN')")
    .get(campaignId);
}
/** Explicit recovery marks outstanding dispatches unknown; never frees their reservation. */
export function markOutstandingLlmUnknown(db: DatabaseSync, campaignId: string) {
  const changed = db
    .prepare(
      "UPDATE arc_llm_ledger SET state='UNCERTAIN',error='Recovery requires provider usage reconciliation' WHERE campaign_id=? AND state='RUNNING'",
    )
    .run(campaignId);
  if (changed.changes) pauseUnknown(db, campaignId);
}
export function assertNativeRuntimeCapacity(db: DatabaseSync, campaignId: string) {
  const status = budgetRuntimeStatus(db, campaignId);
  if (status.llm.uncertain || status.capacity.nativeUncertain)
    throw Error("Reconcile external operations before dispatch");
  if (status.capacity.activeOrUnknownNative + status.llm.pending >= status.capacity.maxConcurrentAgents)
    throw Error("ARC agent capacity unavailable");
}
function normalized(usage: ArcLlmReceipt["usage"]) {
  return {
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens - (usage.reasoningIncludedInOutput ? usage.reasoningTokens : 0),
    reasoningTokens: usage.reasoningTokens,
  };
}
function costMicros(u: ReturnType<typeof normalized>, t: Tariff) {
  const amount =
    BigInt(u.inputTokens) * BigInt(t.inputMicrosPerMillion) +
    BigInt(u.outputTokens) * BigInt(t.outputMicrosPerMillion) +
    BigInt(u.reasoningTokens) * BigInt(t.reasoningMicrosPerMillion);
  const rounded = (amount + 999_999n) / 1_000_000n;
  if (rounded > BigInt(Number.MAX_SAFE_INTEGER)) throw Error("Cost outside safe accounting range");
  return Number(rounded);
}
function pauseUnknown(db: DatabaseSync, campaignId: string) {
  db.prepare(
    "UPDATE arc_campaign SET state='PAUSED',outcome='VALIDATION_UNAVAILABLE' WHERE id=? AND state IN ('RUNNING','PAUSING','READY','DRAFT','PLANNING')",
  ).run(campaignId);
}
export class GuardInterrupted extends Error {
  constructor(
    reason: string,
    public readonly dispatched: boolean,
  ) {
    super(reason);
  }
}
/** Sample process time/RSS while work is outstanding; interruption means unknown external outcome. */
export async function withRuntimeGuard<T>(
  runs: string,
  campaignId: string,
  operationId: string,
  kind: "native" | "llm",
  execute: (context: ArcRuntimeContext) => Promise<T>,
): Promise<T> {
  const c = await arcDb(runs, (db) => readCampaign(db, campaignId)).catch(() => {
    throw new GuardInterrupted("PRE_DISPATCH_GUARD_UNAVAILABLE", false);
  });
  const started = Date.now();
  let lastTime = process.hrtime.bigint(),
    lastCpu = process.cpuUsage(),
    peakCpu = 0,
    peakRss = 0;
  let timer: NodeJS.Timeout | undefined;
  let deadlineTimer: NodeJS.Timeout | undefined;
  let closed = false,
    dispatched = false;
  const controller = new AbortController();
  const workerOwner = new AbortController();
  let workerActive = false;
  const sample = async (reason?: string) => {
    const time = process.hrtime.bigint(),
      cpu = process.cpuUsage();
    const elapsedUs = Number(time - lastTime) / 1000;
    if (elapsedUs >= 10_000)
      peakCpu = Math.max(
        peakCpu,
        ((cpu.user + cpu.system - lastCpu.user - lastCpu.system) / elapsedUs) * 100,
      );
    lastCpu = cpu;
    lastTime = time;
    peakRss = Math.max(peakRss, process.memoryUsage.rss());
    return arcDb(runs, (db) =>
      arcTransaction(db, () => {
        const current = readCampaign(db, campaignId);
        const stop =
          reason ??
          (current.state === "CANCELLED"
            ? "CAMPAIGN_CANCELLED"
            : wallExpired(current)
              ? "WALL_TIME"
              : c.limits.maxProcessRssBytes !== undefined && peakRss > c.limits.maxProcessRssBytes
                ? "PROCESS_RSS"
                : c.limits.maxProcessCpuPercent !== undefined && peakCpu > c.limits.maxProcessCpuPercent
                  ? "PROCESS_CPU"
                  : null);
        db.prepare(`INSERT INTO arc_runtime_observation VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(campaign_id,operation_id,kind) DO UPDATE SET
        elapsed_ms=excluded.elapsed_ms,rss_bytes=MAX(rss_bytes,excluded.rss_bytes),
        cpu_percent=MAX(cpu_percent,excluded.cpu_percent),observed_at=excluded.observed_at,
        reason=COALESCE(reason,excluded.reason)`).run(
          campaignId,
          operationId,
          kind,
          Date.now() - started,
          peakRss,
          peakCpu,
          new Date().toISOString(),
          stop,
        );
        if (stop && stop !== "CAMPAIGN_CANCELLED") markBudgetExhausted(db, campaignId, stop);
        return stop;
      }),
    );
  };
  try {
    const initial = await sample();
    if (initial) throw new GuardInterrupted(initial, false);
    const result = await Promise.race([
      // Deferring invocation avoids dispatch if the guard's initial check fails.
      Promise.resolve().then(() => {
        dispatched = true;
        const limits = c.limits.localWorkerLimits;
        return execute({
          signal: controller.signal,
          ...(limits && {
            runIsolatedWorker: async (worker: LocalWorker) => {
              if (workerActive) throw Error("An isolated worker is already active for this operation");
              workerActive = true;
              try {
                await runLocalWorker(
                  worker,
                  limits,
                  Math.floor(campaignDeadline(c.startedAt ?? started, c.limits)),
                  AbortSignal.any([workerOwner.signal, controller.signal]),
                );
              } finally {
                workerActive = false;
              }
            },
          }),
        });
      }),
      new Promise<never>((_, reject) => {
        const interrupt = (reason: string) => {
          if (!closed) reject(new GuardInterrupted(reason, dispatched));
        };
        const poll = () => {
          if (closed) return;
          void sample().then(
            (reason) => {
              if (reason) interrupt(reason);
              else if (!closed) timer = setTimeout(poll, 100);
            },
            () => interrupt("MONITOR_UNAVAILABLE"),
          );
        };
        timer = setTimeout(poll, 100);
        const wait = campaignDeadline(c.startedAt ?? started, c.limits) - Date.now();
        const deadline = () => {
          if (closed) return;
          if (wait > 2_147_000_000) return; // Poll still checks long campaigns.
          void sample("WALL_TIME").then(
            () => interrupt("WALL_TIME"),
            () => interrupt("MONITOR_UNAVAILABLE"),
          );
        };
        if (wait <= 2_147_000_000) deadlineTimer = setTimeout(deadline, Math.max(0, wait));
      }),
    ]);
    await sample(); // Record any last sample; a confirmed result is still authoritative.
    return result;
  } catch (error) {
    const failure =
      error instanceof GuardInterrupted
        ? new GuardInterrupted(error.message, dispatched)
        : !dispatched
          ? new GuardInterrupted("PRE_DISPATCH_GUARD_UNAVAILABLE", false)
          : error;
    controller.abort(failure);
    throw failure;
  } finally {
    closed = true;
    workerOwner.abort(new Error("Operation guard closed"));
    if (timer) clearTimeout(timer);
    if (deadlineTimer) clearTimeout(deadlineTimer);
  }
}
function settle(db: DatabaseSync, campaignId: string, key: string, raw: ArcLlmReceipt) {
  const receipt = receiptSchema.parse(raw);
  const row = db
    .prepare("SELECT * FROM arc_llm_ledger WHERE campaign_id=? AND request_key=?")
    .get(campaignId, key);
  if (!row) throw Error("Unknown LLM reservation");
  if (row.state === "NOT_DISPATCHED") throw Error("LLM reservation was never dispatched");
  const t = tariff.parse(JSON.parse(String(row.tariff)));
  if (receipt.provider !== t.provider || receipt.model !== t.model || receipt.modelVersion !== t.modelVersion)
    throw Error("Served model identity does not match frozen tariff");
  if (row.state === "SETTLED") {
    if (arcFingerprint(JSON.parse(String(row.receipt))) !== arcFingerprint(receipt))
      throw Error("Conflicting LLM settlement");
    return;
  }
  if (
    db
      .prepare(`SELECT 1 FROM arc_llm_ledger WHERE receipt IS NOT NULL
      AND json_extract(receipt,'$.provider')=? AND json_extract(receipt,'$.providerRequestId')=?
      AND (campaign_id!=? OR request_key!=?)`)
      .get(receipt.provider, receipt.providerRequestId, campaignId, key)
  )
    throw Error("Provider request ID already belongs to another reservation");
  const used = normalized(receipt.usage);
  const reservation = z
    .object({
      inputTokens: tokenBound,
      outputTokens: tokenBound,
      reasoningTokens: tokenBound,
      maxCombinedCompletionTokens: tokenBound.optional(),
    })
    .parse(JSON.parse(String(row.reservation)));
  const micros = costMicros(used, t);
  const tokens = used.inputTokens + used.outputTokens + used.reasoningTokens;
  db.prepare(
    "UPDATE arc_llm_ledger SET state='SETTLED',actual_tokens=?,actual_micros=?,receipt=?,error=NULL WHERE campaign_id=? AND request_key=?",
  ).run(tokens, micros, JSON.stringify(receipt), campaignId, key);
  if (
    used.inputTokens > reservation.inputTokens ||
    used.outputTokens > reservation.outputTokens ||
    used.reasoningTokens > reservation.reasoningTokens ||
    (reservation.maxCombinedCompletionTokens !== undefined &&
      used.outputTokens + used.reasoningTokens > reservation.maxCombinedCompletionTokens) ||
    micros > Number(row.reserved_micros)
  ) {
    db.prepare(
      "UPDATE arc_campaign SET state='FAILED',outcome='INCONCLUSIVE' WHERE id=? AND state!='CANCELLED'",
    ).run(campaignId);
    db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
      campaignId,
      new Date().toISOString(),
      JSON.stringify({ action: "LLM_BUDGET_ESTIMATE_VIOLATION", key, actual: used, tokens, micros }),
    );
  }
}
/** Trusted reconciliation only; null/missing usage is not a zero-cost settlement. */
export async function reconcileLlmReservation(
  runs: string,
  campaignId: string,
  key: string,
  receipt: ArcLlmReceipt | null,
) {
  return arcDb(runs, (db) =>
    arcTransaction(db, () => {
      if (receipt) settle(db, campaignId, key, receipt);
      else {
        const row = db
          .prepare("SELECT state FROM arc_llm_ledger WHERE campaign_id=? AND request_key=?")
          .get(campaignId, key);
        if (!row) throw Error("Unknown LLM reservation");
        if (row.state === "RUNNING" || row.state === "UNCERTAIN") {
          db.prepare(
            "UPDATE arc_llm_ledger SET state='UNCERTAIN',error='External reconciliation unavailable' WHERE campaign_id=? AND request_key=?",
          ).run(campaignId, key);
          pauseUnknown(db, campaignId);
        }
      }
      return budgetRuntimeStatus(db, campaignId);
    }),
  );
}
/** Atomically admit once, then invoke only a trusted bounded adapter. Never retries a key. */
export async function runBudgetedLlm<T>(
  runs: string,
  campaignId: string,
  raw: ArcLlmRequest,
  invoke: ArcLlmInvoker<T>,
): Promise<ArcLlmResult<T>> {
  const req = requestSchema.parse(raw);
  const admitted = await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      const c = readCampaign(db, campaignId);
      if (!["RUNNING", "DRAFT", "PLANNING", "READY"].includes(c.state))
        throw Error("Campaign is not dispatchable");
      if (
        db
          .prepare("SELECT 1 FROM arc_llm_ledger WHERE campaign_id=? AND request_key=?")
          .get(campaignId, req.key)
      )
        throw Error("LLM idempotency key already used; reconcile or retrieve its receipt");
      const t = c.limits.llmTariffs.find(
        (x) =>
          x.provider === req.provider &&
          x.model === req.model &&
          x.modelVersion === req.modelVersion &&
          x.version === req.tariffVersion,
      );
      if (!t) throw Error("Unknown frozen model/tariff version");
      const u = {
        inputTokens: Buffer.byteLength(req.prompt, "utf8") + req.framingTokens,
        outputTokens: req.maxOutputTokens,
        reasoningTokens: req.maxReasoningTokens,
        maxCombinedCompletionTokens: req.maxCombinedCompletionTokens,
      };
      tokenBound.parse(u.inputTokens);
      const tokens = u.inputTokens + u.outputTokens + u.reasoningTokens,
        micros = costMicros(u, t);
      const status = budgetRuntimeStatus(db, campaignId);
      if (status.llm.uncertain || status.capacity.nativeUncertain)
        throw Error("Reconcile external operations before dispatch");
      if (
        wallExpired(c) ||
        status.llm.requests >= c.limits.maxLlmRequests ||
        BigInt(status.llm.reservedTokens) + BigInt(status.llm.actualTokens) + BigInt(tokens) >
          BigInt(c.limits.maxTokens) ||
        BigInt(status.llm.reservedCostMicros) + BigInt(status.llm.actualCostMicros) + BigInt(micros) >
          BigInt(Math.floor(c.limits.maxApiCost * 1_000_000))
      ) {
        markBudgetExhausted(db, campaignId, "LLM_OR_WALL_LIMIT");
        return false;
      }
      if (
        status.llm.pending >= c.limits.maxConcurrentLlmRequests ||
        status.llm.pending + status.capacity.activeOrUnknownNative >= c.limits.maxConcurrentAgents
      )
        throw Error("ARC LLM/agent capacity unavailable");
      db.prepare("UPDATE arc_campaign SET started_at=COALESCE(started_at,?) WHERE id=?").run(
        new Date().toISOString(),
        campaignId,
      );
      db.prepare(
        "INSERT INTO arc_llm_ledger(campaign_id,request_key,request_hash,tariff,reservation,reserved_tokens,reserved_micros,state,created_at) VALUES(?,?,?,?,?,?,?,'RUNNING',?)",
      ).run(
        campaignId,
        req.key,
        arcFingerprint(req),
        JSON.stringify(t),
        JSON.stringify(u),
        tokens,
        micros,
        new Date().toISOString(),
      );
      return true;
    }),
  );
  if (!admitted) throw Error("BUDGET_EXHAUSTED");
  try {
    const result = await withRuntimeGuard(runs, campaignId, req.key, "llm", (context) =>
      invoke({
        ...context,
        maxOutputTokens: req.maxOutputTokens,
        maxReasoningTokens: req.maxReasoningTokens,
        ...(req.maxCombinedCompletionTokens !== undefined && {
          maxCombinedCompletionTokens: req.maxCombinedCompletionTokens,
        }),
      }),
    );
    const receipt = receiptSchema.parse({
      provider: result.provider,
      model: result.model,
      modelVersion: result.modelVersion,
      providerRequestId: result.providerRequestId,
      usage: result.usage,
    });
    await reconcileLlmReservation(runs, campaignId, req.key, receipt);
    return result;
  } catch (error) {
    if (error instanceof GuardInterrupted && !error.dispatched) {
      await arcDb(runs, (db) =>
        arcTransaction(db, () => {
          db.prepare(
            "UPDATE arc_llm_ledger SET state='NOT_DISPATCHED',actual_tokens=0,actual_micros=0,error=? WHERE campaign_id=? AND request_key=? AND state IN ('RUNNING','UNCERTAIN')",
          ).run(error.message, campaignId, req.key);
          pauseUnknown(db, campaignId);
        }),
      );
    } else {
      await reconcileLlmReservation(runs, campaignId, req.key, null);
    }
    throw error;
  }
}
