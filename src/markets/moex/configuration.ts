// SPDX-License-Identifier: Apache-2.0
/** Typed MOEX provider aliases and priorities; old {server} configurations keep their meaning. */
import { z } from "zod";
import { MCP_SERVER_NAME } from "../../mcp/configuration.js";

const providerId = z.enum(["tinvest", "market"]);
export type MoexProviderId = z.infer<typeof providerId>;
const serverName = z.string().regex(MCP_SERVER_NAME);
const priority = z
  .array(providerId)
  .max(2)
  .refine((ids) => new Set(ids).size === ids.length);
const schema = z
  .object({
    builtin: z.boolean().optional(),
    server: serverName.optional(),
    providers: z
      .object({ tinvest: serverName.nullable().optional(), market: serverName.nullable().optional() })
      .strict()
      .optional(),
    priorities: z
      .object({ quotes: priority.optional(), priceHistory: priority.optional() })
      .strict()
      .optional(),
    context: z
      .object({ finance: serverName.nullable().optional(), algopack: serverName.nullable().optional() })
      .strict()
      .optional(),
  })
  .strict();

export type MoexConfiguration = {
  builtin?: boolean;
  providers: Partial<Record<MoexProviderId, string>>;
  priorities: { quotes: MoexProviderId[]; priceHistory: MoexProviderId[] };
  context?: { finance?: string | null | undefined; algopack?: string | null | undefined };
};

export function resolveMoexConfiguration(value: unknown): { config: MoexConfiguration; problems: string[] } {
  const priorities: MoexConfiguration["priorities"] = {
    quotes: ["tinvest", "market"],
    priceHistory: ["market", "tinvest"],
  };
  const parsed = schema.safeParse(value === undefined ? {} : value);
  if (!parsed.success) {
    // Values are never repeated: an invalid field may contain a credential pasted into the wrong place.
    return {
      config: { providers: {}, priorities },
      problems: parsed.error.issues.map(
        (issue) =>
          `moex.${issue.path.join(".") || "configuration"} is invalid; normalized MOEX providers are disabled until corrected`,
      ),
    };
  }
  const { server, providers, priorities: chosen } = parsed.data;
  const names = {
    tinvest: providers?.tinvest === undefined ? (server ?? "t-invest") : providers.tinvest,
    market: providers?.market === undefined ? "market-mcp" : providers.market,
  };
  return {
    config: {
      ...(parsed.data.builtin === undefined ? {} : { builtin: parsed.data.builtin }),
      providers: Object.fromEntries(Object.entries(names).filter(([, name]) => name !== null)),
      priorities: {
        quotes: chosen?.quotes ?? priorities.quotes,
        priceHistory: chosen?.priceHistory ?? priorities.priceHistory,
      },
      ...(parsed.data.context ? { context: parsed.data.context } : {}),
    },
    problems: [],
  };
}
