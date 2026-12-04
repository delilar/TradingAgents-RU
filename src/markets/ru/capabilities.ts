// SPDX-License-Identifier: Apache-2.0
import type { McpCaller } from "../../mcp/registry.js";

export const RESEARCH_OPERATIONS = [
  "instrument",
  "fundamentals",
  "dividends",
  "forecasts",
  "trading_schedules",
  "news",
] as const;
export type ResearchOperation = (typeof RESEARCH_OPERATIONS)[number];
export type RuResearchOptions = {
  caller?: McpCaller | undefined;
  tinvestServer?: string | undefined;
  marketServer?: string | undefined;
  /** Allowed tools of ready sources, captured when this engine is built. */
  availableTools?: Readonly<Record<string, readonly string[]>> | undefined;
  now?: (() => Date) | undefined;
};

const TINVEST: Partial<Record<ResearchOperation, readonly string[]>> = {
  instrument: ["find_instrument", "get_instrument"],
  fundamentals: ["find_instrument", "get_instrument", "get_asset_fundamentals"],
  dividends: ["find_instrument", "get_instrument", "get_dividends"],
  forecasts: ["find_instrument", "get_instrument", "get_forecasts"],
  trading_schedules: ["get_trading_schedules"],
};
const MARKET: Partial<Record<ResearchOperation, readonly string[]>> = {
  instrument: ["find_instrument"],
  dividends: ["find_instrument", "get_payouts"],
};

export function researchSources(options: RuResearchOptions, operation: ResearchOperation) {
  return [
    { name: options.tinvestServer, market: false, methods: TINVEST[operation] },
    { name: options.marketServer, market: true, methods: MARKET[operation] },
  ].flatMap(({ name, market, methods }) =>
    name &&
    methods &&
    (options.availableTools === undefined ||
      methods.every((method) => options.availableTools?.[name]?.includes(method)))
      ? [{ name, market }]
      : [],
  );
}

export function researchOperations(options: RuResearchOptions): readonly ResearchOperation[] {
  // Direct integrations without discovery metadata retain their legacy contract. The app always
  // supplies actual discovered/allowed tools, so a missing server cannot be advertised as usable.
  return options.availableTools === undefined
    ? RESEARCH_OPERATIONS
    : RESEARCH_OPERATIONS.filter((operation) => researchSources(options, operation).length > 0);
}
