// SPDX-License-Identifier: Apache-2.0

import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { arcBudgetSchema, campaignDeadline, count, modelIdentity, tariff } from "./arc-budget-schema.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import { type LocalWorker, runLocalWorker } from "./arc-local-worker.js";
import {
  assertSharedCapacity,
  failBudgetGroup,
  groupForCampaign,
  sharedProviderUsage,
} from "./arc-shared-budget.js";
import { arcDb, arcTransaction } from "./arc-storage.js";

export { arcBudgetSchema, campaignDeadline, stagePassLimits } from "./arc-budget-schema.js";

const tokenBound = count.max(100_000_000);
type Tariff = z.infer<typeof tariff>;
const requestSchema = z.strictObject({
  key: z.string().min(1).max(300),
  ...modelIdentity,
  tariffVersion: z.string().min(1),
  prompt: z.string().max(10_000_000),
  responseSchemaHash: z
    .string()
    .regex(/^sha256:[0-9a-f]{64}$/)
    .optional(),
  framingTokens: tokenBound,
  maxOutputTokens: tokenBound,
  maxReasoningTokens: tokenBound,
  maxCombinedCompletionTokens: tokenBound.optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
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
  subscription: z
    .strictObject({
      authMode: z.literal("chatgpt"),
      reasoningEffort: z.enum(["low", "medium", "high"]),
      durationMs: count,
      modelIdentityBasis: z.literal("CODEX_CATALOG_SLUG_NOT_DEPLOYMENT_VERSION"),
      threadId: z.string().min(1).max(256),
      turnId: z.string().min(1).max(256),
      limitsBefore: z.record(z.string(), z.unknown()),
      limitsAfter: z.record(z.string(), z.unknown()).nullable(),
      responseSha256: z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .optional(),
      responseFormat: z.enum(["JSON", "FENCED_JSON", "INVALID"]).optional(),
    })
    .optional(),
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
    group: groupForCampaign(db, campaignId),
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
function runtimeDeadline(c: ReturnType<typeof readCampaign>, fallback: number | null = null) {
  return Math.min(
    campaignDeadline(c.startedAt ?? fallback, c.limits),
    c.group ? Date.parse(c.group.deadlineUtc) : Infinity,
  );
}
function wallExpired(c: ReturnType<typeof readCampaign>) {
  return Date.now() >= runtimeDeadline(c);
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
      costBasis: c.limits.llmTariffs.some((t) => t.billingMode === "chatgpt_subscription")
        ? c.limits.llmTariffs.every((t) => t.billingMode === "chatgpt_subscription")
          ? ("CHATGPT_SUBSCRIPTION_NO_INCREMENTAL_API_SPEND" as const)
          : ("MIXED_SUBSCRIPTION_AND_FROZEN_API_TARIFF" as const)
        : ("OBSERVED_TOKENS_TIMES_FROZEN_TARIFF" as const),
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
  const group = groupForCampaign(db, campaignId);
  if (group) assertSharedCapacity(group, sharedProviderUsage(db, group.id), "native");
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
/** Trusted Codex adapter attests that no turn/start RPC was issued. Runtime guard
 * interruptions are still conservative, even during local preflight. */
export class CodexPreflightBlocked extends Error {}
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
            : current.group?.failure
              ? "SHARED_BUDGET_FAILED"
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
                  Math.floor(runtimeDeadline(c, started)),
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
        const wait = runtimeDeadline(c, started) - Date.now();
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
  if ((t.billingMode === "chatgpt_subscription") !== (receipt.subscription !== undefined))
    throw Error("Subscription receipt required only for Codex subscription accounting");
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
      reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
    })
    .parse(JSON.parse(String(row.reservation)));
  if (receipt.subscription && receipt.subscription.reasoningEffort !== reservation.reasoningEffort)
    throw Error("Codex reasoning effort differs from the frozen reservation");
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
    failBudgetGroup(db, campaignId, "LLM_BUDGET_ESTIMATE_VIOLATION");
    db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
      campaignId,
      new Date().toISOString(),
      JSON.stringify({ action: "LLM_BUDGET_ESTIMATE_VIOLATION", key, actual: used, tokens, micros }),
    );
  } else if (receipt.subscription && receipt.subscription.limitsAfter?.allowed !== true) {
    pauseUnknown(db, campaignId);
    db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
      campaignId,
      new Date().toISOString(),
      JSON.stringify({ action: "PAUSE", reason: "CODEX_SUBSCRIPTION_QUOTA_NOT_CONFIRMED_AFTER_TURN", key }),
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
      if (t.billingMode === "chatgpt_subscription" && !req.reasoningEffort)
        throw Error("Freeze Codex reasoning effort before dispatch");
      const group = c.group;
      if (group && !group.budget.llmTariffs.some((frozen) => arcFingerprint(frozen) === arcFingerprint(t)))
        throw Error("Tariff differs from frozen shared budget");
      if (
        group &&
        db
          .prepare(`SELECT 1 FROM arc_llm_ledger l JOIN arc_budget_member m ON m.campaign_id=l.campaign_id
        WHERE m.group_id=? AND l.request_key=?`)
          .get(group.id, req.key)
      )
        throw Error("Shared LLM idempotency key already used; reconcile or retrieve its receipt");
      const u = {
        inputTokens: Buffer.byteLength(req.prompt, "utf8") + req.framingTokens,
        outputTokens: req.maxOutputTokens,
        reasoningTokens: req.maxReasoningTokens,
        maxCombinedCompletionTokens: req.maxCombinedCompletionTokens,
        ...(req.reasoningEffort ? { reasoningEffort: req.reasoningEffort } : {}),
      };
      tokenBound.parse(u.inputTokens);
      const tokens = u.inputTokens + u.outputTokens + u.reasoningTokens,
        micros = costMicros(u, t);
      const status = budgetRuntimeStatus(db, campaignId);
      if (status.llm.uncertain || status.capacity.nativeUncertain)
        throw Error("Reconcile external operations before dispatch");
      if (group) {
        const shared = sharedProviderUsage(db, group.id);
        assertSharedCapacity(group, shared, "llm");
        if (
          shared.requests >= group.budget.maxLlmRequests ||
          BigInt(shared.actualTokens) + BigInt(shared.reservedTokens) + BigInt(tokens) >
            BigInt(group.budget.maxTokens) ||
          BigInt(shared.actualCostMicros) + BigInt(shared.reservedCostMicros) + BigInt(micros) >
            BigInt(Math.floor(group.budget.maxApiCost * 1_000_000))
        ) {
          markBudgetExhausted(db, campaignId, "SHARED_LLM_LIMIT");
          return false;
        }
      }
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
      ...(result.subscription ? { subscription: result.subscription } : {}),
    });
    await reconcileLlmReservation(runs, campaignId, req.key, receipt);
    return result;
  } catch (error) {
    if (
      (error instanceof GuardInterrupted && !error.dispatched) ||
      (req.provider === "codex" && error instanceof CodexPreflightBlocked)
    ) {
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
