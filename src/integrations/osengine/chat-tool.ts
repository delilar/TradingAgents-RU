// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { defineTool } from "../../tools/tool.js";
import { runTesterExperiment, testerInput } from "./tester.js";

export function osEngineBacktestTool(env: NodeJS.ProcessEnv, root: string, run = runTesterExperiment) {
  return defineTool({
    name: "osengine_run_backtest",
    kind: "data",
    parallelSafe: false,
    description:
      "Run a historical, long-only EMA backtest on one MOEX TQBR share in the isolated local OsTester. Use only on the user's explicit request to run a backtest. Confirm or state the requested date bounds, EMA periods, initial RUB capital, percent commission and slippage in ticks. Use source osdata for the native MoexDataServer set; source iss is a separately chosen public ISS import. The result is a historical experiment, not a trading order or an investment recommendation.",
    input: testerInput.extend({ source: z.enum(["osdata", "iss"]) }),
    output: z.record(z.string(), z.unknown()),
    label: ({ ticker, from, to }) => `${ticker} EMA ${from}–${to}`,
    async run(input, context) {
      const { run: id, strategy, data, metrics } = await run(env, input, root, context.signal);
      return {
        payload: { status: "completed", run: id, strategy, data, metrics },
        provenance: { source: "mcp:osengine/OsTester", subject: `MOEX:${data.ticker}`, as_of: data.last },
        summary: `${data.ticker}: ${data.candles} свечей, ${metrics.trades} сделок, P&L ${metrics.net_profit} ₽, отчёт ${id}`,
      };
    },
  });
}
