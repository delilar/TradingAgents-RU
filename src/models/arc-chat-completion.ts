// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { type ArcLlmRequest, runBudgetedLlm } from "../integrations/osengine/arc-budget.js";
import { arcFingerprint } from "../integrations/osengine/arc-fingerprint.js";

const tokens = z.number().int().nonnegative().max(100_000_000);
// Restrict to standard text, default service tier, uncached prompt and no prediction/audio.
// Other pricing categories require distinct tariff semantics before settlement.
const responseReceipt = z.object({
  object: z.literal("chat.completion"),
  id: z.string().min(1).max(1000),
  model: z.string().min(1),
  service_tier: z.literal("default"),
  usage: z.strictObject({
    prompt_tokens: tokens,
    completion_tokens: tokens,
    total_tokens: tokens,
    prompt_tokens_details: z.strictObject({
      cached_tokens: z.literal(0),
      audio_tokens: z.literal(0).optional(),
    }),
    completion_tokens_details: z.strictObject({
      reasoning_tokens: tokens,
      audio_tokens: z.literal(0).optional(),
      accepted_prediction_tokens: z.literal(0).optional(),
      rejected_prediction_tokens: z.literal(0).optional(),
    }),
  }),
});
const responseContent = z.object({
  choices: z.tuple([
    z.object({
      finish_reason: z.string().optional(),
      message: z.object({
        role: z.literal("assistant"),
        content: z.string(),
        refusal: z.null().optional(),
        tool_calls: z.array(z.unknown()).max(0).optional(),
      }),
    }),
  ]),
});

export interface ChatCompletionSchema {
  name: string;
  schema: Record<string, unknown>;
}
interface StructuredResponseFormat {
  type: "json_schema";
  json_schema: ChatCompletionSchema & { strict: true };
}
export interface CompletionRequest {
  model: string;
  messages: [{ role: "user"; content: string }];
  n: 1;
  stream: false;
  service_tier: "default";
  max_completion_tokens: number;
  response_format?: StructuredResponseFormat;
}
/** Trusted host-owned, one-shot transport: no credential access or built-in HTTP client.
 * The transport must not retry or fabricate a completion/usage envelope. */
export type ArcChatCompletionTransport = (body: CompletionRequest, signal: AbortSignal) => Promise<unknown>;

function content(raw: unknown, structured: boolean) {
  const parsed = responseContent.safeParse(raw);
  if (!parsed.success) return null;
  const choice = parsed.data.choices[0];
  // For Structured Outputs, only a completed answer is a usable interpretation.
  // Retain compatibility with historical text-only wire receipts without finish_reason.
  if (choice.finish_reason !== "stop" && (structured || choice.finish_reason !== undefined)) return null;
  return choice.message.content;
}

async function complete(
  runs: string,
  campaign: string,
  input: ArcLlmRequest,
  transport: ArcChatCompletionTransport,
  format?: StructuredResponseFormat,
) {
  const req = { ...input };
  if (
    req.provider !== "openai" ||
    !/-\d{4}-\d{2}-\d{2}$/.test(req.modelVersion) ||
    !(req.model === req.modelVersion || req.model === req.modelVersion.slice(0, -11))
  )
    throw Error("A matching dated OpenAI model snapshot is required");
  if (req.framingTokens < 64) throw Error("Single-message request requires a conservative framing allowance");
  if (req.responseSchemaHash !== undefined)
    throw Error("Response schema identity is owned by the wire adapter");
  if (format) {
    // Charge the worst-case schema bytes in addition to existing single-message framing.
    // Persist the exact schema/format identity in the reservation request hash.
    req.framingTokens += Buffer.byteLength(JSON.stringify({ response_format: format }), "utf8");
    req.responseSchemaHash = `sha256:${arcFingerprint(format)}`;
  }
  // The endpoint exposes a combined completion cap. Each reserved category must cover
  // the worst case in which the entire completion consists of that category.
  const cap = Math.min(
    req.maxOutputTokens,
    req.maxReasoningTokens,
    req.maxCombinedCompletionTokens ?? Infinity,
  );
  if (cap < 1) throw Error("Separate visible and reasoning budgets must cover the combined cap");
  return runBudgetedLlm(runs, campaign, { ...req, maxCombinedCompletionTokens: cap }, async ({ signal }) => {
    const raw = await transport(
      {
        model: req.modelVersion,
        messages: [{ role: "user", content: req.prompt }],
        n: 1,
        stream: false,
        service_tier: "default",
        max_completion_tokens: cap,
        ...(format && { response_format: format }),
      },
      signal,
    );
    // A trustworthy accounting envelope is required regardless of the output's quality.
    const data = responseReceipt.parse(raw);
    const u = data.usage;
    if (
      data.model !== req.modelVersion ||
      u.total_tokens !== u.prompt_tokens + u.completion_tokens ||
      u.completion_tokens_details.reasoning_tokens > u.completion_tokens
    )
      throw Error("Inconsistent model or token usage in completion response");
    return {
      value: content(raw, !!format),
      provider: req.provider,
      model: req.model,
      modelVersion: data.model,
      providerRequestId: data.id,
      usage: {
        inputTokens: u.prompt_tokens,
        outputTokens: u.completion_tokens,
        reasoningTokens: u.completion_tokens_details.reasoning_tokens,
        reasoningIncludedInOutput: true,
      },
    };
  });
}

/** Text-only completion, using the host-owned trusted transport. */
export async function runBudgetedChatCompletion(
  runs: string,
  campaign: string,
  input: ArcLlmRequest,
  transport: ArcChatCompletionTransport,
) {
  const result = await complete(runs, campaign, input, transport);
  if (result.value === null) throw Error("Unusable completion content; provider usage was settled");
  return { ...result, value: result.value };
}

/** Structured output is distinct from accounting. An unusable answer returns null only
 * after its trustworthy usage is settled. Missing/contradictory usage leaves the reservation
 * UNCERTAIN. No schema fallback, guessed token counts or replacement request is issued. */
export async function runBudgetedStructuredChatCompletion(
  runs: string,
  campaign: string,
  input: ArcLlmRequest,
  transport: ArcChatCompletionTransport,
  schema: ChatCompletionSchema,
) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(schema.name)) throw Error("Invalid structured response schema name");
  const format: StructuredResponseFormat = {
    type: "json_schema",
    json_schema: { name: schema.name, strict: true, schema: structuredClone(schema.schema) },
  };
  const result = await complete(runs, campaign, input, transport, format);
  let value: unknown = null;
  if (result.value !== null) {
    try {
      value = JSON.parse(result.value) as unknown;
    } catch {
      // JSON content may be invalid even when the financial envelope is authoritative.
    }
  }
  return { ...result, value };
}
