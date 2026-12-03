// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { backtestTool } from "../../dist/tools/backtest.js";
import { ToolRegistry } from "../../dist/tools/registry.js";

const context = () => ({ signal: new AbortController().signal });
const input = () => ({
  series: {
    symbol: "MOEX:SBER",
    interval: "daily",
    price_basis: "as traded",
    dates: Array.from({ length: 10 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`),
    opens: Array(10).fill(10),
    closes: Array.from({ length: 10 }, (_, i) => i + 8),
  },
  instrument_type: "share",
  strategy: { fast: 1, slow: 2 },
  initial_cash: 1000,
  lot_size: 1,
  commission_bps: 10,
  slippage_bps: 5,
  split_date: "2026-01-07",
  liquidate_final: false,
});
test("compute tool returns explicit OOS, benchmark and retained detailed equity/executions", async () => {
  const tool = backtestTool();
  const result = await tool.run(input(), context());
  assert.equal(tool.name, "backtest_strategy");
  assert.equal(tool.kind, "compute");
  assert.equal(result.payload.split_date, "2026-01-07");
  assert.equal(result.payload.symbol, "MOEX:SBER");
  assert.equal(result.payload.out_of_sample.strategy.equity.length, 4);
  assert.equal(result.provenance.source, "computed");
  assert.equal(result.provenance.subject, "MOEX:SBER");
  assert.ok(tool.render(result.payload, { room: 5000 }).join("\n").includes("out_of_sample"));
});
test("tool refuses missing opens/close, intraday, rate/bond bases and nonexistent split", async () => {
  const tool = backtestTool();
  for (const patch of [
    { series: { ...input().series, opens: [null, ...Array(9).fill(10)] } },
    { series: { ...input().series, interval: "1h" } },
    { series: { ...input().series, price_basis: "points" } },
    { split_date: "2026-01-20" },
  ])
    await assert.rejects(tool.run({ ...input(), ...patch }, context()), /Backtest|split_date/);
});
test("registry exposes an object input and applies defaults before execution", async () => {
  const tool = backtestTool();
  const registry = new ToolRegistry([tool]);
  assert.equal(registry.specs(["backtest_strategy"])[0].inputSchema.type, "object");
  const args = input();
  delete args.lot_size;
  delete args.liquidate_final;
  const parsed = tool.input.parse(args);
  assert.equal(parsed.lot_size, 1);
  assert.equal(parsed.liquidate_final, false);
  const reply = await tool.run(parsed, context());
  assert.ok(reply.payload.out_of_sample.strategy.ending_quantity > 0);
});
test("tool forwards cancellation rather than translating it into a successful result", async () => {
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(backtestTool().run(input(), { signal: controller.signal }), { name: "AbortError" });
});
