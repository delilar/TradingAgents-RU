// SPDX-License-Identifier: Apache-2.0
// Synthetic responses shaped like the pinned Python Market MCP server, over actual MCP stdio.
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "market-fixture", version: "0.1.0" });
const listing = {
  ticker: "SBER",
  secid: "SBER",
  board: "TQBR",
  kind: "share",
  name: "Fixture SBER",
  currency: "RUB",
  lot: 10,
};
const envelope = (data, extra = {}) => ({
  data,
  source: "moex",
  as_of: "2026-12-02T18:45:00Z",
  stale: true,
  ...extra,
});
const result = (value) => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
server.registerTool(
  "find_instrument",
  { inputSchema: { query: z.string(), limit: z.number().optional() }, annotations: { readOnlyHint: true } },
  () => result(envelope([listing])),
);
server.registerTool(
  "get_quote",
  { inputSchema: { ticker: z.string(), board: z.string().optional() }, annotations: { readOnlyHint: true } },
  () =>
    result(
      envelope(
        { ...listing, price: "305.5", price_type: "last", updated_at: "2026-12-02T15:40:00Z", volume: 1000 },
        { delay_minutes: 15 },
      ),
    ),
);
server.registerTool(
  "get_candles",
  {
    inputSchema: {
      ticker: z.string(),
      board: z.string().optional(),
      interval: z.string(),
      date_from: z.string(),
      date_to: z.string(),
      cursor: z.string().optional(),
    },
    annotations: { readOnlyHint: true },
  },
  () =>
    result(
      envelope(
        process.env.MARKET_MANY_BARS === "1"
          ? [
              "2026-11-16",
              "2026-11-17",
              "2026-11-18",
              "2026-11-19",
              "2026-11-20",
              "2026-11-23",
              "2026-11-24",
              "2026-11-25",
              "2026-11-26",
              "2026-11-27",
              "2026-11-30",
              "2026-12-01",
            ].map((time, i) => ({
              time,
              open: 100 + i,
              high: 102 + i,
              low: 99 + i,
              close: 101 + i,
              volume: 1000,
              complete: true,
            }))
          : [
              {
                time: "2026-12-02",
                open: "303",
                high: "306",
                low: "302",
                close: "305.5",
                volume: 1000,
                complete: true,
              },
            ],
        { ticker: "SBER", board: "TQBR", interval: "day", volume_unit: "securities", stale: false },
      ),
    ),
);
process.stdin.on("end", () => process.exit(0));
await server.connect(new StdioServerTransport());
