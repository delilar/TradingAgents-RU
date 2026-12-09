// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { type ArcLlmRequest, runBudgetedLlm } from "../integrations/osengine/arc-budget.js";

const tokens = z.number().int().nonnegative().max(100_000_000);
// Restrict to standard text, default service tier, uncached prompt and no prediction/audio.
// Other pricing categories require distinct tariff semantics before settlement.
const response = z.object({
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
  choices: z.tuple([z.object({ message: z.object({ role: z.literal("assistant"), content: z.string() }) })]),
});

interface CompletionRequest {
  model: string;
  messages: [{ role: "user"; content: string }];
  n: 1;
  stream: false;
  service_tier: "default";
  max_completion_tokens: number;
}
/** Inject a host-owned transport. This module has no credential or network client. */
export async function runBudgetedChatCompletion(
  runs: string,
  campaign: string,
  input: ArcLlmRequest,
  transport: (body: CompletionRequest, signal: AbortSignal) => Promise<unknown>,
) {
  const req = { ...input };
  if (
    req.provider !== "openai" ||
    !/-\d{4}-\d{2}-\d{2}$/.test(req.modelVersion) ||
    !(req.model === req.modelVersion || req.model === req.modelVersion.slice(0, -11))
  )
    throw Error("A matching dated OpenAI model snapshot is required");
  if (req.framingTokens < 64) throw Error("Single-message request requires a conservative framing allowance");
  // The endpoint exposes a combined completion cap. Each reserved category must cover
  // the worst case in which the entire completion consists of that category.
  const cap = Math.min(
    req.maxOutputTokens,
    req.maxReasoningTokens,
    req.maxCombinedCompletionTokens ?? Infinity,
  );
  if (cap < 1) throw Error("Separate visible and reasoning budgets must cover the combined cap");
  return runBudgetedLlm(runs, campaign, { ...req, maxCombinedCompletionTokens: cap }, async ({ signal }) => {
    const data = response.parse(
      await transport(
        {
          model: req.modelVersion,
          messages: [{ role: "user", content: req.prompt }],
          n: 1,
          stream: false,
          service_tier: "default",
          max_completion_tokens: cap,
        },
        signal,
      ),
    );
    const u = data.usage;
    if (
      data.model !== req.modelVersion ||
      u.total_tokens !== u.prompt_tokens + u.completion_tokens ||
      u.completion_tokens_details.reasoning_tokens > u.completion_tokens
    )
      throw Error("Inconsistent model or token usage in completion response");
    return {
      value: data.choices[0].message.content,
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
