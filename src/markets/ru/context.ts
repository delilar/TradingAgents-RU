// SPDX-License-Identifier: Apache-2.0
/** Optional macro/microstructure MCP adapters, bound to verified external tool contracts. */
import { z } from "zod";
import { isRecord } from "../../config/json.js";
import { DataError } from "../../data/errors.js";
import type { McpCaller } from "../../mcp/registry.js";
import { defineTool, ToolRefusalError } from "../../tools/tool.js";
import { shownOf } from "../../tools/tool-text.js";

export type RuContextOptions = {
  caller?: McpCaller | undefined;
  financeServer?: string | undefined;
  algopackServer?: string | undefined;
  now?: (() => Date) | undefined;
};
const day = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/)
  .refine((value) => {
    const ms = Date.parse(`${value}T00:00:00Z`);
    return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === value;
  }, "a real calendar day");
const datasets = ["tradestats", "orderstats", "obstats", "futoi"] as const;

export function ruContextTool(options: RuContextOptions = {}) {
  return defineTool({
    name: "ru_context",
    kind: "data",
    parallelSafe: true,
    description:
      "Russian macro data through configured RU Finance MCP (CBR key rate, RUONIA, official FX history) and optional AlgoPack microstructure/glossary. Requires actual available servers; paid data is not replaced with fabricated observations. Preserves unknown as-of and units, source format, truncation metadata and subscription errors. No news, trades or portfolio access.",
    input: z.object({
      operation: z.enum(["key_rate", "ruonia", "currency", "microstructure", "metrics_catalog"]),
      from: day.optional(),
      to: day.optional(),
      currency: z.enum(["USD", "EUR", "CNY"]).optional(),
      ticker: z
        .string()
        .regex(/^[A-Za-z0-9_.-]{1,32}$/)
        .optional(),
      dataset: z.enum(datasets).optional(),
      limit: z.number().int().min(1).max(365).default(30),
    }),
    output: z.unknown(),
    async run(input, { signal }) {
      signal.throwIfAborted();
      if (input.from && input.to && input.from > input.to)
        throw new ToolRefusalError("from must not be later than to");
      const macro = ["key_rate", "ruonia", "currency"].includes(input.operation);
      const server = macro ? options.financeServer : options.algopackServer;
      if (!options.caller || !server)
        throw new DataError("not_configured", `${macro ? "RU Finance" : "AlgoPack"} MCP is not configured`, {
          source: "ru_context",
        });
      let tool: string;
      let args: Record<string, unknown>;
      if (input.operation === "currency") {
        if (!input.currency || !input.from || !input.to)
          throw new ToolRefusalError("currency requires currency, from and to");
        tool = "cbr_currency";
        args = { symbol: input.currency, first_date: input.from, last_date: input.to, tail: input.limit };
      } else if (macro) {
        tool = input.operation === "key_rate" ? "cbr_key_rate" : "cbr_ruonia";
        args = {
          ...(input.from ? { first_date: input.from } : {}),
          ...(input.to ? { last_date: input.to } : {}),
          tail: input.limit,
        };
      } else if (input.operation === "metrics_catalog") {
        tool = "list_available_metrics";
        args = input.dataset ? { dataset: input.dataset } : {};
      } else {
        if (!input.dataset || !input.ticker || !input.from || !input.to)
          throw new ToolRefusalError("microstructure requires dataset, ticker, from and to");
        tool = `get_${input.dataset}`;
        args = { ticker: input.ticker, start: input.from, end: input.to, format: "json" };
      }
      const raw = await options.caller.call(server, tool, args, signal);
      signal.throwIfAborted();
      if (!isRecord(raw))
        throw new DataError("unavailable", "MCP returned an invalid result envelope", { source: server });
      const text = Array.isArray(raw.content)
        ? raw.content
            .filter(isRecord)
            .flatMap((item) => (item.type === "text" && typeof item.text === "string" ? [item.text] : []))
            .join("\n")
        : "";
      if (raw.isError || text.trimStart().startsWith("❗")) {
        const subscription = /подпис|subscription|credentials|token/i.test(text);
        throw new DataError(
          subscription ? "not_configured" : "unavailable",
          text || `${server}/${tool} failed`,
          {
            source: `mcp:${server}/${tool}`,
            code: subscription ? "subscription_required" : "context_source_error",
          },
        );
      }
      let data: unknown = raw.structuredContent;
      let header: string | null = null;
      // FastMCP 1.30 wraps a string return in structuredContent.result while also sending text.
      // Parse that verified string format just like text-only servers, retaining aggregation headers.
      let body = text;
      if (
        typeof data === "string" ||
        (isRecord(data) && typeof data.result === "string" && Object.keys(data).length === 1)
      ) {
        body = typeof data === "string" ? data : String(data.result);
        data = undefined;
      }
      if (data === undefined) {
        const fenced = /```json\s*([\s\S]*?)\s*```/.exec(body);
        if (fenced) header = body.slice(0, fenced.index).trim() || null;
        try {
          data = JSON.parse(fenced?.[1] ?? body);
        } catch {
          throw new DataError("unavailable", "Source did not return its verified JSON format", {
            source: `mcp:${server}/${tool}`,
          });
        }
      }
      if (isRecord(data) && data.error)
        throw new DataError("unavailable", "Source returned an error payload", {
          source: `mcp:${server}/${tool}`,
        });
      const source = `mcp:${server}/${tool}`;
      const warnings = macro
        ? ["CBR series is dated by observation; retrieval time is not its publication time."]
        : [
            "AlgoPack rows may be aggregated/downsampled; retain the source header and consult the metric glossary for units.",
            "No subscription entitlement or completeness is inferred from a returned sample.",
          ];
      const observed =
        macro && isRecord(data) && typeof data.latest_date === "string" ? data.latest_date : null;
      const payload = {
        operation: input.operation,
        source,
        observed_date: observed,
        as_of: null,
        retrieved_at: (options.now ?? (() => new Date()))().toISOString(),
        unit: macro
          ? input.operation === "currency"
            ? `RUB per 1 ${input.currency}`
            : "percent per year"
          : null,
        currency: input.operation === "currency" ? "RUB" : null,
        source_header: header,
        data,
        warnings,
      };
      return {
        payload,
        provenance: { source, ...(observed ? { as_of: observed } : {}), notes: warnings },
        summary: `${input.operation}: ${server}`,
      };
    },
    render(payload, { room }) {
      return shownOf(JSON.stringify(payload, null, 2).split("\n"), room);
    },
  });
}
