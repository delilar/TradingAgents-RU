// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { backtest } from "../compute/backtest.js";
import { defineTool, ToolRefusalError, wholeResult } from "./tool.js";

const seriesSchema = z.object({
  symbol: z.string(),
  instrument_type: z.string().nullable().optional(),
  lot_size: z.number().nullable().optional(),
  interval: z.literal("daily"),
  price_basis: z.enum(["as traded", "adjusted", "split_adjusted", "split_dividend_adjusted"]),
  dates: z.array(z.string()).min(5).max(100_000),
  opens: z.array(z.number()),
  closes: z.array(z.number()),
  highs: z.array(z.number()).optional(),
  lows: z.array(z.number()).optional(),
  volumes: z.array(z.number()).optional(),
});

export function backtestTool() {
  return defineTool({
    name: "backtest_strategy",
    kind: "compute",
    parallelSafe: true,
    description:
      "Deterministic long/cash SMA trend backtest of one daily price_history result referenced whole. Requires complete opens/closes, an explicit compatible price basis and asset type. Signals at completed closes execute at NEXT session open. Includes commissions, adverse slippage, lots, a chronological train/OOS split and matched buy-and-hold benchmark. No optimization, shorts, leverage, dividend cashflows or liquidity fill model. Index results are hypothetical, not a directly tradable instrument.",
    input: z.object({
      series: wholeResult("Daily price_history result with complete opens and closes"),
      instrument_type: z.enum(["stock", "share", "etf", "fund", "index"]),
      strategy: z.object({
        fast: z.number().int().min(1).max(5000),
        slow: z.number().int().min(2).max(5000),
      }),
      initial_cash: z.number().positive().max(1e15),
      lot_size: z.number().int().positive().default(1),
      commission_bps: z.number().min(0).lt(10_000),
      slippage_bps: z.number().min(0).lt(10_000),
      split_date: z
        .string()
        .describe("First out-of-sample session date, exactly present in the supplied series"),
      liquidate_final: z.boolean().default(false),
    }),
    output: z.unknown(),
    async run(input, { signal }) {
      const parsed = seriesSchema.safeParse(input.series);
      if (!parsed.success)
        throw new ToolRefusalError(
          "Backtest requires complete daily OHLC prices with explicit as traded/adjusted basis; missing prices/volume or incompatible units must be resolved before testing",
        );
      const series = parsed.data;
      if (
        series.instrument_type &&
        !["stock", "share", "etf", "fund", "index"].includes(series.instrument_type)
      )
        throw new ToolRefusalError(
          "The source classifies this instrument outside the equity/index backtest model",
        );
      if (
        series.instrument_type &&
        ["index"].includes(series.instrument_type) !== (input.instrument_type === "index")
      )
        throw new ToolRefusalError("instrument_type must agree with the source's index classification");
      if (series.lot_size && input.lot_size !== series.lot_size)
        throw new ToolRefusalError("lot_size must agree with the source instrument card");
      const split = series.dates.indexOf(input.split_date);
      if (split < 0)
        throw new ToolRefusalError("split_date must be a session exactly present in this history");
      try {
        const result = backtest({ ...series, ...input, split_index: split }, signal);
        return {
          payload: { symbol: series.symbol, ...result },
          provenance: { source: "computed", subject: series.symbol, as_of: series.dates.at(-1) as string },
          summary: `${series.symbol}: OOS ${result.out_of_sample.strategy.total_return_pct.toFixed(2)}%, benchmark ${result.out_of_sample.benchmark.total_return_pct.toFixed(2)}%`,
        };
      } catch (error) {
        if (signal.aborted) throw error;
        throw new ToolRefusalError(error instanceof Error ? error.message : String(error));
      }
    },
    render(payload) {
      const value = payload as ReturnType<typeof backtest> & { symbol: string };
      return [
        value.symbol,
        ...value.assumptions,
        ...(["training", "out_of_sample"] as const).flatMap((name) => {
          const segment = value[name];
          return [
            `${name}: ${segment.strategy.from} through ${segment.strategy.through}`,
            `strategy return ${segment.strategy.total_return_pct.toFixed(4)}%; benchmark ${segment.benchmark.total_return_pct.toFixed(4)}%; drawdown ${segment.strategy.max_drawdown_pct.toFixed(4)}%; commissions ${segment.strategy.commissions.toFixed(4)}; slippage ${segment.strategy.slippage_cost.toFixed(4)}; ending quantity ${segment.strategy.ending_quantity}. Full executions/equity are recorded in this result.`,
          ];
        }),
      ];
    },
  });
}
