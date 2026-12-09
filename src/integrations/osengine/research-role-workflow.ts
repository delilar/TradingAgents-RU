// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import {
  type ArcChatCompletionTransport,
  runBudgetedStructuredChatCompletion,
} from "../../models/arc-chat-completion.js";
import { officialCodexAppServer, runBudgetedCodexSubscription } from "../../models/arc-codex-subscription.js";
import { type ArcLlmContext, type ArcLlmRequest, type ArcLlmResult, runBudgetedLlm } from "./arc-budget.js";
import { campaignStatus } from "./arc-core.js";
import { arcFingerprint } from "./arc-fingerprint.js";
import { arcDb, arcTransaction } from "./arc-storage.js";
import { critiqueResearchProposal, researchMemory, researchRoles } from "./research-intelligence.js";
import { researchPeriodsValid, researchStrategies } from "./research-strategies.js";

const reference = z.string().regex(/^(?:ta|opt|val|alloc)_[0-9a-f]{32}$/);
const role = z.enum(["director", "market", "generator", "critic", "failure"]);
export const researchRoleInput = z.strictObject({
  role,
  key: z.string().min(1).max(240),
  provider: z.string().min(1),
  model: z.string().min(1),
  modelVersion: z.string().min(1),
  tariffVersion: z.string().min(1),
  evidenceIds: z.array(reference).min(1).max(25),
  framingTokens: z.number().int().nonnegative(),
  maxOutputTokens: z.number().int().positive(),
  maxReasoningTokens: z.number().int().nonnegative(),
  maxCombinedCompletionTokens: z.number().int().positive().optional(),
  reasoningEffort: z.enum(["low", "medium", "high"]).optional(),
});
const roleOutput = z.strictObject({
  summary: z.string().min(10).max(3000),
  evidenceIds: z.array(reference).min(1).max(25),
  proposals: z
    .array(
      z.strictObject({
        mechanism: z.string().min(20).max(2000),
        refutation: z.string().min(10).max(2000),
        requiredData: z.array(z.string().min(1).max(80)).min(1).max(12),
        evidenceIds: z.array(reference).min(1).max(25),
      }),
    )
    .max(5),
});
const benchmarkCandidate = z
  .strictObject({
    id: z.string().regex(/^[A-Za-z0-9_.:-]{1,100}$/),
    strategy: z.enum(researchStrategies),
    ticker: z.string().regex(/^[A-Z0-9]{1,16}$/),
    fast: z.number().int().positive(),
    slow: z.number().int().positive(),
  })
  .refine((c) => researchPeriodsValid(c.strategy, c.fast, c.fast, c.slow, c.slow));
export const benchmarkRoleContextSchema = z.strictObject({
  benchmarkId: z.string().min(1).max(160),
  taskId: z.string().min(1).max(80),
  candidates: z.array(benchmarkCandidate).min(1).max(8),
  priorIds: z.array(reference).min(1).max(25),
  measurements: z.array(z.strictObject({ candidateId: z.string(), experimentId: reference })).max(8),
  previousDecisionKey: z.string().min(1).max(240).optional(),
});
export type BenchmarkRoleContext = z.infer<typeof benchmarkRoleContextSchema>;
const benchmarkRoleOutput = roleOutput.extend({
  action: z.enum(["PROPOSE", "ABSTAIN", "APPROVE", "REJECT", "CONTINUE", "STOP"]),
  candidateId: z.string().nullable(),
});
type BenchmarkRoleOutput = z.infer<typeof benchmarkRoleOutput>;

/** A model's reviewed candidate is a proposal, not authority to execute. */
export function benchmarkRoleDecisionValid(
  role: string,
  v: BenchmarkRoleOutput,
  context: BenchmarkRoleContext,
  previous?: BenchmarkRoleOutput,
) {
  const known = new Set(context.candidates.map((c) => c.id)),
    measured = new Set(context.measurements.map((m) => m.candidateId));
  const candidate = v.candidateId !== null && known.has(v.candidateId) && !measured.has(v.candidateId);
  const latest = context.measurements.at(-1)?.experimentId;
  const dataAvailable = v.proposals.every(
    (p) => p.requiredData.length === 1 && p.requiredData[0] === "OHLCV",
  );
  if (!dataAvailable) return false;
  if (role === "generator")
    return (
      (v.action === "PROPOSE" && candidate && v.proposals.length === 1) ||
      (v.action === "ABSTAIN" && v.candidateId === null && v.proposals.length === 0)
    );
  if (role === "critic")
    return (
      previous !== undefined &&
      ((v.action === "APPROVE" &&
        candidate &&
        v.candidateId === previous.candidateId &&
        v.proposals.length === 0) ||
        (v.action === "REJECT" && v.candidateId === null && v.proposals.length === 0))
    );
  if (role === "failure")
    return (
      latest !== undefined &&
      v.evidenceIds.includes(latest) &&
      ((v.action === "CONTINUE" &&
        candidate &&
        v.proposals.length === 1 &&
        v.proposals[0]?.evidenceIds.includes(latest)) ||
        (v.action === "STOP" && v.candidateId === null && v.proposals.length === 0))
    );
  return false;
}

// Structural subset supported by strict Chat Completions. The stricter local Zod schema
// remains authoritative for length, count, reference syntax and evidence membership.
const roleWireSchema = {
  name: "arc_research_role_v1",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["summary", "evidenceIds", "proposals"],
    properties: {
      summary: { type: "string" },
      evidenceIds: { type: "array", items: { type: "string" } },
      proposals: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          required: ["mechanism", "refutation", "requiredData", "evidenceIds"],
          properties: {
            mechanism: { type: "string" },
            refutation: { type: "string" },
            requiredData: { type: "array", items: { type: "string" } },
            evidenceIds: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
};

export type ResearchRoleInvoker = (prompt: string, context: ArcLlmContext) => Promise<ArcLlmResult<unknown>>;

/** Persisted interpretation history; the ordinary campaign status never needs to expose raw prompts. */
export async function listResearchRoleReports(runs: string, campaignId: string) {
  await campaignStatus(runs, campaignId);
  return arcDb(runs, (db) =>
    db
      .prepare(`SELECT created_at,body FROM arc_decision WHERE campaign_id=?
    AND json_extract(body,'$.type')='RESEARCH_ROLE_INTERPRETATION' ORDER BY id`)
      .all(campaignId)
      .map((row) => ({ created_at: row.created_at, report: JSON.parse(String(row.body)) as unknown })),
  );
}

/** Provider-neutral bounded LLM interpretation. The adapter is trusted application code, not an
 * LLM-controlled tool; it is required to supply actual usage. No raw user request, artifact body,
 * local path, secret or sealed window is passed to the model. Outputs cannot create jobs. */
export async function runResearchRole(
  runs: string,
  campaignId: string,
  raw: unknown,
  invoke: ResearchRoleInvoker,
) {
  return interpretRole(runs, campaignId, raw, "TRUSTED_HOST_INVOKER", (request) =>
    runBudgetedLlm(runs, campaignId, request, (context) => invoke(request.prompt, context)),
  );
}

/** OpenAI Chat Completions path: one explicit host-owned transport and a strict built-in
 * contract. Neither the campaign nor model content can supply a transport or schema. */
export async function runResearchRoleChatCompletion(
  runs: string,
  campaignId: string,
  raw: unknown,
  transport: ArcChatCompletionTransport,
) {
  return interpretRole(runs, campaignId, raw, "OPENAI_STRUCTURED_CHAT_COMPLETION", (request) =>
    runBudgetedStructuredChatCompletion(runs, campaignId, request, transport, roleWireSchema),
  );
}

/** Official managed-login Codex transport; the host, never the model, selects the executable. */
export async function runResearchRoleCodex(
  runs: string,
  campaignId: string,
  raw: unknown,
  executable: string,
) {
  const input = researchRoleInput.parse(raw);
  if (input.provider !== "codex" || !input.reasoningEffort)
    throw Error("Frozen Codex subscription identity and effort required");
  const properties = roleWireSchema.schema.properties;
  const evidence = { type: "array", items: { type: "string", enum: input.evidenceIds } };
  const schema = {
    ...roleWireSchema.schema,
    properties: {
      ...properties,
      evidenceIds: evidence,
      proposals: {
        ...properties.proposals,
        items: {
          ...properties.proposals.items,
          properties: { ...properties.proposals.items.properties, evidenceIds: evidence },
        },
      },
    },
  };
  return interpretRole(runs, campaignId, input, "CODEX_CHATGPT_SUBSCRIPTION", (request) =>
    runBudgetedCodexSubscription(runs, campaignId, request, schema, officialCodexAppServer(executable)),
  );
}

/** Host-only benchmark specialization. A frozen paired task supplies a finite
 * reviewed universe; the model can choose or abstain but cannot create jobs. */
export async function runBenchmarkResearchRoleCodex(
  runs: string,
  campaignId: string,
  raw: unknown,
  executable: string,
  rawContext: unknown,
  verifyEvidenceScope: (context: BenchmarkRoleContext) => Promise<ReadonlySet<string>>,
) {
  const input = researchRoleInput.parse(raw),
    context = benchmarkRoleContextSchema.parse(rawContext);
  if (
    input.provider !== "codex" ||
    !input.reasoningEffort ||
    !["generator", "critic", "failure"].includes(input.role)
  )
    throw Error("Benchmark requires frozen Codex generator/critic/failure role");
  if (
    new Set(context.candidates.map((c) => c.id)).size !== context.candidates.length ||
    new Set(context.priorIds).size !== context.priorIds.length ||
    new Set(context.measurements.map((m) => m.candidateId)).size !== context.measurements.length ||
    new Set(context.measurements.map((m) => m.experimentId)).size !== context.measurements.length ||
    context.measurements.some((m) => !context.candidates.some((c) => c.id === m.candidateId))
  )
    throw Error("Invalid frozen benchmark universe or measurement identity");
  const own = await verifyEvidenceScope(context);
  if (context.measurements.some((m) => !own.has(m.experimentId)))
    throw Error("Benchmark measurement not owned and settled for this arm");
  const expected = new Set([...context.priorIds, ...context.measurements.map((m) => m.experimentId)]);
  if (expected.size !== input.evidenceIds.length || input.evidenceIds.some((id) => !expected.has(id)))
    throw Error("Benchmark role must receive exact frozen prior and own measures");
  if (input.role === "generator" && (context.measurements.length || context.previousDecisionKey))
    throw Error("Initial role cannot inspect prior decisions or measured results");
  let previous: BenchmarkRoleOutput | undefined;
  if (context.previousDecisionKey) {
    const reports = await listResearchRoleReports(runs, campaignId);
    const matches = reports
      .map((x) =>
        z
          .object({
            key: z.string(),
            status: z.literal("REVIEW_REQUIRED"),
            role,
            benchmark_scope: z.object({ benchmarkId: z.string(), taskId: z.string() }),
            content: benchmarkRoleOutput,
          })
          .safeParse(x.report),
      )
      .filter((x) => x.success)
      .map((x) => x.data)
      .filter(
        (x) =>
          x.key === context.previousDecisionKey &&
          x.benchmark_scope.benchmarkId === context.benchmarkId &&
          x.benchmark_scope.taskId === context.taskId,
      );
    if (matches.length !== 1) throw Error("Benchmark previous role result is not uniquely archived");
    const p = matches[0];
    if (
      !p ||
      (input.role === "critic" && !["PROPOSE", "CONTINUE"].includes(p.content.action)) ||
      (input.role === "failure" &&
        (p.role !== "critic" ||
          p.content.action !== "APPROVE" ||
          p.content.candidateId !== context.measurements.at(-1)?.candidateId))
    )
      throw Error("Benchmark previous role result is not the required causal decision");
    previous = p.content;
  }
  if (input.role !== "generator" && !previous)
    throw Error("Benchmark role requires preceding archived decision");
  const props = roleWireSchema.schema.properties,
    evidence = { type: "array", items: { type: "string", enum: input.evidenceIds } };
  const schema = {
    ...roleWireSchema.schema,
    required: [...roleWireSchema.schema.required, "action", "candidateId"],
    properties: {
      ...props,
      evidenceIds: evidence,
      proposals: {
        ...props.proposals,
        items: {
          ...props.proposals.items,
          properties: {
            ...props.proposals.items.properties,
            evidenceIds: evidence,
            requiredData: { type: "array", items: { type: "string", enum: ["OHLCV"] } },
          },
        },
      },
      action: {
        type: "string",
        enum:
          input.role === "generator"
            ? ["PROPOSE", "ABSTAIN"]
            : input.role === "critic"
              ? ["APPROVE", "REJECT"]
              : ["CONTINUE", "STOP"],
      },
      candidateId: { type: ["string", "null"], enum: [null, ...context.candidates.map((c) => c.id)] },
    },
  };
  return interpretRole(
    runs,
    campaignId,
    input,
    "CODEX_CHATGPT_SUBSCRIPTION",
    (request) =>
      runBudgetedCodexSubscription(runs, campaignId, request, schema, officialCodexAppServer(executable)),
    { context, own, ...(previous ? { previous } : {}) },
  );
}

async function interpretRole(
  runs: string,
  campaignId: string,
  raw: unknown,
  adapter: "TRUSTED_HOST_INVOKER" | "OPENAI_STRUCTURED_CHAT_COMPLETION" | "CODEX_CHATGPT_SUBSCRIPTION",
  complete: (request: ArcLlmRequest) => Promise<ArcLlmResult<unknown>>,
  benchmark?: { context: BenchmarkRoleContext; own: ReadonlySet<string>; previous?: BenchmarkRoleOutput },
) {
  const input = researchRoleInput.parse(raw),
    c = await campaignStatus(runs, campaignId);
  // Initial planning must precede discovery; failure interpretation after observed jobs may use
  // development evidence but never the declared holdout, even before a global seal exists.
  const requested = new Set(input.evidenceIds);
  if (requested.size !== input.evidenceIds.length) throw Error("Duplicate research evidence reference");
  const completedIds = new Set(
    c.jobs.flatMap((j) =>
      j.state === "COMPLETED" && typeof j.experiment_id === "string" ? [j.experiment_id] : [],
    ),
  );
  if (benchmark) for (const id of benchmark.own) completedIds.add(id);
  // Only an actually settled own campaign experiment can add post-discovery failure evidence.
  // A queued job or unrelated archive run is not evidence that this stage was reached.
  const cutoff =
    input.role === "failure" || (benchmark && benchmark.context.measurements.length > 0)
      ? {
          through: c.config.protocol.development.to,
          priorOnlyBefore: c.config.protocol.discovery.from,
          completedIds,
          ids: requested,
        }
      : { before: c.config.protocol.discovery.from, ids: requested };
  const memory = await researchMemory(runs, cutoff);
  const observations = memory.evidence.filter((e) => requested.has(e.id));
  if (observations.length !== requested.size) throw Error("Research role evidence is unknown or protected");
  const known = new Set(observations.map((e) => e.id));
  // Only reviewed strategy IDs, numeric metrics from the archive, and canonical subjects are sent.
  // Keep arbitrary archived text and unreviewed keys out of the model context.
  const safeEvidence = observations.map((e) => {
    const params = z
      .object({ fast: z.number().optional(), slow: z.number().optional() })
      .safeParse(e.parameters);
    return {
      id: e.id,
      instrument:
        typeof e.instrument === "string" && /^[A-Z0-9:_.-]{1,32}$/.test(e.instrument) ? e.instrument : null,
      strategy: researchStrategies.find((s) => s === e.strategy) ?? null,
      timeframe: ["Day", "Hour1", "Min30"].find((s) => s === e.timeframe) ?? null,
      status: ["completed", "failed"].find((s) => s === e.status) ?? null,
      verdict: ["REJECT", "NEEDS_MORE_TESTING"].find((s) => s === e.verdict) ?? null,
      from: typeof e.from === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.from) ? e.from : null,
      to: typeof e.to === "string" && /^\d{4}-\d{2}-\d{2}$/.test(e.to) ? e.to : null,
      net_profit: e.metrics.net_profit ?? null,
      trades: e.metrics.closed_trades ?? e.metrics.trades ?? null,
      profit_factor: e.metrics.profit_factor ?? null,
      max_drawdown_percent: e.metrics.max_drawdown_percent ?? null,
      ...(benchmark
        ? {
            native_reported_trade_count: e.metrics.trades ?? null,
            native_reported_drawdown_percent: e.metrics.max_drawdown_percent_osengine ?? null,
            parameters: {
              fast: params.success ? (params.data.fast ?? null) : null,
              slow: params.success ? (params.data.slow ?? null) : null,
            },
            provenance: e.reproducibility,
          }
        : {}),
    };
  });
  const prompt = JSON.stringify({
    contract: "ARC_ROLE_REVIEW_V1",
    role: input.role,
    instruction: researchRoles[input.role],
    mandate:
      "Return JSON with summary, evidenceIds, proposals (mechanism/refutation/requiredData/evidenceIds). All model claims are unconfirmed interpretations. Cite only listed evidence. No orders, execution, final admission, or overriding the frozen protocol." +
      (adapter === "CODEX_CHATGPT_SUBSCRIPTION"
        ? " Return only one JSON object, no surrounding prose. A short summary (10–3000 characters); 1–25 exact evidence IDs; at most 5 proposals; mechanism 20–2000 characters; refutation 10–2000; 1–12 short requiredData strings; 1–25 distinct exact evidence IDs per proposal. An empty proposals array is permitted when evidence is inadequate. Do not rename or shorten IDs."
        : ""),
    campaign: {
      mode: c.config.mode,
      market: c.config.market,
      instruments: c.config.instruments,
      timeframes: c.config.timeframes,
      discovery: c.config.protocol.discovery,
      development: c.config.protocol.development,
      min_closed_trades: c.config.protocol.min_closed_trades,
    },
    observations: safeEvidence,
    ...(benchmark
      ? {
          benchmark: {
            taskId: benchmark.context.taskId,
            candidates: benchmark.context.candidates,
            measured: benchmark.context.measurements,
            previousDecision: benchmark.previous ?? null,
            evidenceMeaning:
              'Prior results are previously exposed historical observations, not independent profitability evidence; cross-instrument and different timeframe evidence is not the same as current instrument data. Native reported trade count and drawdown may be unreconciled; absent metrics stay null. A falsifiable hypothesis can be warranted by a prior negative result, but not asserted profitable. You may abstain. All choices stay within the reviewed listed candidates. The available market input is pinned daily OHLCV only; every proposal must request exactly ["OHLCV"]. If requiring other data, abstain or reject.',
            decisionRule:
              input.role === "generator"
                ? "PROPOSE one unmeasured candidateId and exactly one hypothesis proposal citing allowed actual evidence; otherwise ABSTAIN null and empty proposals."
                : input.role === "critic"
                  ? "APPROVE exactly the preceding candidateId if its hypothesis has a falsifiable basis and permissible data; otherwise REJECT null; do not generate another proposal. In either case proposals must be empty."
                  : "Assess the latest own measured run and explicitly cite its experimentId. CONTINUE with one different unmeasured candidateId and one falsifiable proposal citing that result; or STOP null with empty proposals.",
          },
        }
      : {}),
  });
  const requestKey = `role:${input.role}:${input.key}`;
  const result = await complete({
    key: requestKey,
    provider: input.provider,
    model: input.model,
    modelVersion: input.modelVersion,
    tariffVersion: input.tariffVersion,
    prompt,
    framingTokens: input.framingTokens,
    maxOutputTokens: input.maxOutputTokens,
    maxReasoningTokens: input.maxReasoningTokens,
    ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(input.maxCombinedCompletionTokens !== undefined && {
      maxCombinedCompletionTokens: input.maxCombinedCompletionTokens,
    }),
  });
  const settled = await campaignStatus(runs, campaignId);
  const call = settled.budget.llm.calls.find((entry) => entry.key === requestKey);
  if (call?.state !== "SETTLED" || !call.receipt) throw Error("Missing settled role usage receipt");
  const accounting = {
    adapter,
    request_key: requestKey,
    tariff_version: input.tariffVersion,
    tariff: call.tariff,
    receipt: call.receipt,
    actual_tokens: call.actualTokens,
    actual_cost_micros: call.actualCostMicros,
    cost_basis: settled.budget.llm.costBasis,
    ...(adapter === "CODEX_CHATGPT_SUBSCRIPTION"
      ? {
          prompt_version: benchmark ? "ARC-CODEX-BENCHMARK-ROLE-V1" : "ARC-CODEX-ROLE-V1",
          prompt_sha256: arcFingerprint(prompt),
          output_contract_version: benchmark
            ? "ARC_RESEARCH_ROLE_CODEX_BENCHMARK_V1"
            : "ARC_RESEARCH_ROLE_CODEX_EVIDENCE_V1",
        }
      : {}),
  };
  const dispatchable = ["RUNNING", "DRAFT", "PLANNING", "READY"].includes(settled.state);
  // The terminal receipt and quota pause are committed together. A validated
  // final interpretation can still be archived while paused; it grants no authority.
  const archivableAfterQuotaPause =
    settled.state === "PAUSED" &&
    call.receipt.subscription !== undefined &&
    call.receipt.subscription.limitsAfter?.allowed !== true;
  const interpretable = dispatchable || archivableAfterQuotaPause;
  const parsed = (benchmark ? benchmarkRoleOutput : roleOutput).safeParse(result.value);
  const valid =
    interpretable &&
    parsed.success &&
    (!benchmark ||
      ("action" in parsed.data &&
        benchmarkRoleDecisionValid(
          input.role,
          benchmarkRoleOutput.parse(parsed.data),
          benchmark.context,
          benchmark.previous,
        ))) &&
    parsed.data.evidenceIds.every((id) => known.has(id)) &&
    parsed.data.proposals.every(
      (p) =>
        critiqueResearchProposal({ ...p, usesSealedResults: false }, known).decision ===
        "ELIGIBLE_FOR_PLANNING",
    );
  const report =
    valid && parsed.success
      ? {
          type: "RESEARCH_ROLE_INTERPRETATION",
          role: input.role,
          classification: "LLM_ASSUMPTION",
          status: "REVIEW_REQUIRED",
          key: input.key,
          model: input.model,
          modelVersion: input.modelVersion,
          tariffVersion: input.tariffVersion,
          accounting,
          content: parsed.data,
          ...(benchmark
            ? {
                benchmark_scope: {
                  benchmarkId: benchmark.context.benchmarkId,
                  taskId: benchmark.context.taskId,
                },
                benchmark_context_hash: arcFingerprint(benchmark.context),
                benchmark_previous_decision_key: benchmark.context.previousDecisionKey ?? null,
              }
            : {}),
          evidence: safeEvidence.filter(
            (e) =>
              parsed.data.evidenceIds.includes(e.id) ||
              parsed.data.proposals.some((p) => p.evidenceIds.includes(e.id)),
          ),
          observation_basis: "DEVELOPMENT_ARCHIVE",

          permits_execution: false,
          permits_admission: false,
        }
      : {
          type: "RESEARCH_ROLE_INTERPRETATION",
          role: input.role,
          classification: "LLM_ASSUMPTION",
          status: "REJECTED_MODEL_OUTPUT",
          key: input.key,
          reason: interpretable
            ? "INVALID_STRUCTURE_OR_EVIDENCE_REFERENCE"
            : "CAMPAIGN_NOT_DISPATCHABLE_AFTER_SETTLEMENT",
          ...(adapter === "CODEX_CHATGPT_SUBSCRIPTION"
            ? {
                local_validation: !parsed.success
                  ? parsed.error.issues.map((i) => ({ code: i.code, path: i.path.map(String) }))
                  : {
                      evidence_ids_known: parsed.data.evidenceIds.every((id) => known.has(id)),
                      proposal_checks: parsed.data.proposals.map(
                        (p) => critiqueResearchProposal({ ...p, usesSealedResults: false }, known).reasons,
                      ),
                    },
              }
            : {}),
          accounting,
          permits_execution: false,
          permits_admission: false,
        };
  await arcDb(runs, (db) =>
    arcTransaction(db, () => {
      db.prepare("INSERT INTO arc_decision(campaign_id,created_at,body) VALUES(?,?,?)").run(
        campaignId,
        new Date().toISOString(),
        JSON.stringify(report),
      );
    }),
  );
  return report;
}
