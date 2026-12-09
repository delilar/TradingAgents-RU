// SPDX-License-Identifier: Apache-2.0
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import {
  type ArcLlmRequest,
  type ArcLlmResult,
  CodexPreflightBlocked,
  runBudgetedLlm,
} from "../integrations/osengine/arc-budget.js";
import { arcFingerprint } from "../integrations/osengine/arc-fingerprint.js";

const record = z.record(z.string(), z.unknown());
const id = z.string().min(1).max(256);
const effortSchema = z.enum(["low", "medium", "high"]);
const integer = z.number().int().nonnegative().max(100_000_000);
const window = z.object({
  usedPercent: z.number().min(0).max(100),
  windowDurationMins: z.number().nullable(),
  resetsAt: z.number().nullable(),
});
const bucket = z.object({
  limitId: z.string().nullable(),
  primary: window.nullable(),
  secondary: window.nullable(),
  credits: z.object({ hasCredits: z.boolean(), unlimited: z.boolean() }).nullable(),
  rateLimitReachedType: z.string().nullable(),
  spendControlReached: z.boolean().nullable().optional(),
});
const rateResponse = z.object({
  ordinaryUsageAllowed: z.boolean().nullable(),
  rateLimits: bucket,
  rateLimitsByLimitId: z.record(z.string(), bucket).nullable().optional(),
});
export function subscriptionLimits(raw: unknown) {
  const limits = rateResponse.parse(raw);
  const buckets = Object.values(limits.rateLimitsByLimitId ?? {});
  const all = [limits.rateLimits, ...buckets];
  return {
    ...limits,
    allowed:
      limits.ordinaryUsageAllowed === true &&
      all.every(
        (b) =>
          b.primary !== null &&
          b.primary.usedPercent < 100 &&
          (!b.secondary || b.secondary.usedPercent < 100) &&
          b.credits?.hasCredits === false &&
          b.credits.unlimited === false &&
          b.rateLimitReachedType === null &&
          b.spendControlReached !== true,
      ),
  };
}

const disabled = [
  "shell_tool",
  "unified_exec",
  "apps",
  "plugins",
  "multi_agent",
  "multi_agent_v2",
  "browser_use",
  "computer_use",
  "in_app_browser",
  "goals",
  "hooks",
] as const;
const allowedEnv =
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|HOME|USERPROFILE|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|CODEX_HOME|LANG|LC_ALL)$/i;
type Rpc = Record<string, unknown>;
const obj = (v: unknown) => record.parse(v);
export type CodexSession = {
  request(method: string, params?: Rpc): Promise<unknown>;
  notify(method: string, params?: Rpc): void;
  nextEvent(): Promise<Rpc>;
  close(): void;
};
type Open = (cwd: string, disabledMcp: readonly string[], signal: AbortSignal) => CodexSession;
export function officialCodexAppServer(executable: string): Open {
  if (!isAbsolute(executable)) throw Error("Use an absolute official Codex executable path");
  return (cwd, mcp, signal) => {
    const args = [
      "app-server",
      "--stdio",
      "-c",
      'model_provider="openai"',
      "-c",
      'forced_login_method="chatgpt"',
      "-c",
      'web_search="disabled"',
      "-c",
      "mcp_servers={}",
      "-c",
      'service_tier="default"',
      ...disabled.flatMap((f) => ["--disable", f]),
      ...mcp.flatMap((name) => ["-c", `mcp_servers.${name}.enabled=false`]),
    ];
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => allowedEnv.test(k)));
    const child = spawn(executable, args, { cwd, env, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    child.stderr.resume(); // Never archive transport stderr; it can contain private configuration.
    child.stdin.on("error", () => fail());
    let nextId = 0,
      failed = false;
    const responses = new Map<number, { ok: (v: unknown) => void; bad: (e: Error) => void }>();
    const events: Rpc[] = [];
    let waiter: { ok: (v: Rpc) => void; bad: (e: Error) => void } | null = null;
    function fail() {
      if (failed) return;
      failed = true;
      const e = Error("Codex App Server stopped or emitted an invalid/unexpected message");
      for (const r of responses.values()) r.bad(e);
      responses.clear();
      waiter?.bad(e);
      waiter = null;
      child.kill();
    }
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    child.once("error", fail);
    child.once("exit", fail);
    rl.once("close", fail);
    const abort = () => fail();
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const send = (v: Rpc) => {
      if (failed) throw Error("Codex App Server unavailable");
      child.stdin.write(`${JSON.stringify(v)}\n`);
    };
    rl.on("line", (line) => {
      try {
        if (line.length > 2_000_000) throw Error("Oversized event");
        const m = obj(JSON.parse(line));
        // Never grant server-initiated approvals, tool input or OAuth-token refresh.
        if (typeof m.method === "string" && "id" in m) {
          fail();
          return;
        }
        if (typeof m.id === "number") {
          const r = responses.get(m.id);
          if (!r) throw Error("Unexpected RPC reply");
          responses.delete(m.id);
          if (m.error) r.bad(Error("Codex App Server rejected RPC"));
          else r.ok(m.result);
        } else if (typeof m.method === "string") {
          if (waiter) {
            const w = waiter;
            waiter = null;
            w.ok(m);
          } else {
            if (events.length >= 4000) throw Error("Too many Codex events");
            events.push(m);
          }
        }
      } catch {
        fail();
      }
    });
    return {
      request(method, params = {}) {
        return new Promise((ok, bad) => {
          const n = ++nextId;
          responses.set(n, { ok, bad });
          try {
            send({ id: n, method, params });
          } catch (e) {
            responses.delete(n);
            bad(e);
          }
        });
      },
      notify(method, params = {}) {
        send({ method, params });
      },
      nextEvent() {
        const event = events.shift();
        if (event) return Promise.resolve(event);
        if (failed) return Promise.reject(Error("Codex App Server unavailable"));
        return new Promise((ok, bad) => {
          if (waiter) throw Error("Concurrent notification reader");
          waiter = { ok, bad };
        });
      },
      close() {
        signal.removeEventListener("abort", abort);
        rl.close();
        child.stdin.end();
        fail();
      },
    };
  };
}
async function start(open: Open, cwd: string, mcp: readonly string[], signal: AbortSignal) {
  const s = open(cwd, mcp, signal);
  try {
    await s.request("initialize", { clientInfo: { name: "tradingagents_ru_arc", version: "1.0.0" } });
    s.notify("initialized");
    return s;
  } catch (e) {
    s.close();
    throw e;
  }
}
function checkConfig(raw: unknown) {
  const c = obj(obj(raw).config);
  const f = obj(c.features);
  if (
    c.model_provider !== "openai" ||
    c.forced_login_method !== "chatgpt" ||
    c.web_search !== "disabled" ||
    disabled.some((k) => f[k] !== false)
  )
    throw Error("Codex tool/auth policy not confirmed");
  const servers = obj(c.mcp_servers ?? {});
  return Object.entries(servers)
    .filter(([, v]) => obj(v).enabled !== false)
    .map(([name]) => {
      if (!/^[A-Za-z0-9_-]{1,100}$/.test(name)) throw Error("Unrecognized MCP server identity");
      return name;
    });
}
function assertNoHooks(raw: unknown) {
  const data = z
    .array(z.object({ hooks: z.array(z.object({ enabled: z.boolean() })), errors: z.array(z.unknown()) }))
    .parse(obj(raw).data);
  if (data.some((d) => d.errors.length || d.hooks.some((h) => h.enabled)))
    throw Error("Inherited Codex hooks are not disabled");
}
async function checkedSession(open: Open, cwd: string, signal: AbortSignal) {
  let phase = "initialize";
  let s: CodexSession | undefined;
  try {
    s = await start(open, cwd, [], signal);
    phase = "config";
    const enabled = checkConfig(await s.request("config/read", { cwd, includeLayers: false }));
    if (enabled.length) {
      phase = "restart_without_mcp";
      s.close();
      s = await start(open, cwd, enabled, signal);
    }
    phase = "verify_config";
    if (checkConfig(await s.request("config/read", { cwd, includeLayers: false })).length)
      throw Error("Codex MCP isolation not confirmed");
    phase = "hooks";
    assertNoHooks(await s.request("hooks/list", { cwds: [cwd] }));
    phase = "managed_account";
    const account = obj(obj(await s.request("account/read", { refreshToken: false })).account);
    if (account.type !== "chatgpt") throw Error("Codex managed ChatGPT login required");
    phase = "included_usage";
    const limits = subscriptionLimits(await s.request("account/rateLimits/read"));
    if (!limits.allowed) throw Error("Included subscription quota or no-credit condition not confirmed");
    return { s, planType: typeof account.planType === "string" ? account.planType : null, limits };
  } catch {
    s?.close();
    throw new CodexPreflightBlocked(`CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:${phase}`);
  }
}
/** Read-only quota refresh; never creates a thread, starts a turn, or spends a credit. */
export async function checkCodexSubscriptionQuota(open: Open, signal: AbortSignal) {
  const cwd = await mkdtemp(join(tmpdir(), "arc-codex-quota-"));
  let session: CodexSession | undefined;
  try {
    const checked = await checkedSession(open, cwd, signal);
    session = checked.s;
    return {
      ...checked.limits,
      planType: checked.planType,
      authMode: "chatgpt" as const,
      observedAt: new Date().toISOString(),
    };
  } finally {
    session?.close();
    await rmdir(cwd).catch(() => {});
  }
}
const usageSchema = z.object({
  totalTokens: integer,
  inputTokens: integer,
  outputTokens: integer,
  reasoningOutputTokens: integer,
});
function usage(raw: unknown) {
  const u = usageSchema.parse(raw);
  if (u.totalTokens !== u.inputTokens + u.outputTokens || u.reasoningOutputTokens > u.outputTokens)
    throw Error("Unconfirmed Codex token accounting");
  return {
    inputTokens: u.inputTokens,
    outputTokens: u.outputTokens,
    reasoningTokens: u.reasoningOutputTokens,
    reasoningIncludedInOutput: true,
  };
}
export async function invokeCodexSubscription(
  open: Open,
  request: ArcLlmRequest,
  outputSchema: Rpc,
  signal: AbortSignal,
): Promise<ArcLlmResult<unknown>> {
  if (
    request.provider !== "codex" ||
    request.model !== request.modelVersion ||
    !/^gpt-[a-z0-9.-]+$/.test(request.model)
  )
    throw new CodexPreflightBlocked("Invalid Codex catalog identity");
  const effort = effortSchema.parse(request.reasoningEffort);
  const cwd = await mkdtemp(join(tmpdir(), "arc-codex-role-"));
  const startTime = Date.now();
  let stage = "account_and_config";
  let s: CodexSession | undefined,
    dispatched = false;
  try {
    const checked = await checkedSession(open, cwd, signal);
    s = checked.s;
    stage = "thread_isolation";
    const thread = obj(
      await s.request("thread/start", {
        model: request.model,
        modelProvider: "openai",
        serviceTier: "default",
        cwd,
        approvalPolicy: "never",
        sandbox: "read-only",
        ephemeral: true,
        baseInstructions:
          "You are a text-only research role. Interpret only the included evidence. Do not use tools, inspect files, spawn agents, or interact with accounts.",
        developerInstructions: "Return a JSON object matching the provided schema. No actions or tools.",
      }),
    );
    const threadId = id.parse(obj(thread.thread).id);
    if (
      thread.model !== request.model ||
      thread.modelProvider !== "openai" ||
      thread.approvalPolicy !== "never" ||
      obj(thread.sandbox).type !== "readOnly" ||
      !Array.isArray(thread.instructionSources) ||
      thread.instructionSources.length ||
      (thread.serviceTier !== null && thread.serviceTier !== "default")
    )
      throw Error("Codex thread identity or isolation not confirmed");
    assertNoHooks(await s.request("hooks/list", { threadId }));
    // Recheck immediately before model dispatch. Do not consume paid balances or reset credits.
    stage = "subscription_credits";
    const before = subscriptionLimits(await s.request("account/rateLimits/read"));
    if (!before.allowed) throw Error("Codex included quota unavailable");
    signal.throwIfAborted();
    dispatched = true;
    const turn = obj(
      await s.request("turn/start", {
        threadId,
        input: [{ type: "text", text: request.prompt }],
        cwd,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", networkAccess: false },
        model: request.model,
        effort,
        serviceTierForTurn: "default",
        outputSchema,
      }),
    );
    const turnId = id.parse(obj(turn.turn).id);
    let tokens: ReturnType<typeof usage> | null = null,
      answer: string | undefined,
      complete = false;
    for (;;) {
      signal.throwIfAborted();
      const ev = await s.nextEvent(),
        p = obj(ev.params ?? {});
      if (p.threadId !== threadId) continue;
      if (String(ev.method).startsWith("hook/")) throw Error("Unexpected Codex hook event");
      if (p.turnId != null && p.turnId !== turnId) continue;
      if (ev.method === "model/rerouted" || ev.method === "error" || ev.method === "model/verification")
        throw Error("Codex turn interrupted, limited or rerouted");
      if (ev.method === "thread/tokenUsage/updated") tokens = usage(obj(p.tokenUsage).total);
      if (ev.method === "item/started" || ev.method === "item/completed") {
        const item = obj(p.item);
        if (!["userMessage", "agentMessage", "reasoning"].includes(String(item.type)))
          throw Error("Unexpected Codex tool or side effect");
        if (ev.method === "item/completed" && item.type === "agentMessage")
          answer = z.string().max(30000).parse(item.text);
      }
      if (ev.method === "turn/completed") {
        const t = obj(p.turn);
        if (t.id !== turnId || t.status !== "completed")
          throw Error("Codex turn failed or subscription limit reached");
        complete = true;
      }
      if (complete && tokens && answer !== undefined) break;
    }
    if (!tokens || answer === undefined) throw Error("Unavailable Codex turn usage or final response");
    let after: ReturnType<typeof subscriptionLimits> | null = null;
    try {
      after = subscriptionLimits(await s.request("account/rateLimits/read"));
    } catch {
      /* No further dispatch without next preflight. */
    }
    let value: unknown = null;
    let responseFormat: "JSON" | "FENCED_JSON" | "INVALID" = "INVALID";
    try {
      value = JSON.parse(answer);
      responseFormat = "JSON";
    } catch {
      // A single whole JSON code fence is transport decoration; the original
      // strict local role schema and evidence membership remain mandatory.
      const fence = /^\s*```(?:json)?\s*\n([\s\S]*?)\n```\s*$/i.exec(answer);
      if (fence)
        try {
          value = JSON.parse(fence[1] ?? "");
          responseFormat = "FENCED_JSON";
        } catch {
          /* Invalid output is still settled. */
        }
    }
    return {
      provider: "codex",
      model: request.model,
      modelVersion: request.modelVersion,
      providerRequestId: `codex:${threadId}:${turnId}`,
      usage: tokens,
      value,
      subscription: {
        authMode: "chatgpt",
        reasoningEffort: effort,
        durationMs: Date.now() - startTime,
        modelIdentityBasis: "CODEX_CATALOG_SLUG_NOT_DEPLOYMENT_VERSION",
        threadId,
        turnId,
        limitsBefore: { ...before, planType: checked.planType },
        limitsAfter: after,
        responseSha256: createHash("sha256").update(answer).digest("hex"),
        responseFormat,
      },
    };
  } catch (error) {
    if (error instanceof CodexPreflightBlocked && !dispatched) throw error;
    if (!dispatched) throw new CodexPreflightBlocked(`CODEX_SUBSCRIPTION_PREFLIGHT_BLOCKED:${stage}`);
    throw Error("CODEX_SUBSCRIPTION_TURN_UNCERTAIN_OR_LIMITED");
  } finally {
    s?.close();
    await rmdir(cwd).catch(() => {
      /* Preserve unexpected files for operator inspection. */
    });
  }
}
export function runBudgetedCodexSubscription(
  runs: string,
  campaignId: string,
  request: ArcLlmRequest,
  outputSchema: Rpc,
  open: Open,
) {
  const req = {
    ...request,
    responseSchemaHash: `sha256:${arcFingerprint(outputSchema)}`,
    framingTokens: request.framingTokens + Buffer.byteLength(JSON.stringify(outputSchema), "utf8"),
  };
  return runBudgetedLlm(runs, campaignId, req, (ctx) =>
    invokeCodexSubscription(
      open,
      req,
      outputSchema,
      AbortSignal.any([ctx.signal, AbortSignal.timeout(180_000)]),
    ),
  );
}
