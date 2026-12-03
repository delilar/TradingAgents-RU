// SPDX-License-Identifier: Apache-2.0
// Synthetic T-Invest-shaped data over the real SDK transport; never contacts a broker.
import { appendFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "moex-fixture", version: "0.0.0" });
const listing = {
  uid: "fixture-sber-uid",
  ticker: "SBER",
  name: "Fixture SBER",
  instrumentType: "share",
  classCode: "TQBR",
};
function answer(tool, data) {
  if (process.env.MOEX_CALL_LOG) appendFileSync(process.env.MOEX_CALL_LOG, `${tool}\n`);
  return { content: [{ type: "text", text: JSON.stringify(data) }] };
}
server.registerTool(
  "find_instrument",
  { inputSchema: { query: z.string() }, annotations: { readOnlyHint: true } },
  () => answer("find_instrument", { items: [listing], total: 1, truncated: false }),
);
server.registerTool(
  "get_instrument",
  { inputSchema: { instrumentId: z.string() }, annotations: { readOnlyHint: true } },
  () =>
    answer("get_instrument", {
      ...listing,
      currency: "rub",
      isin: "TEST-ISIN",
      lot: 10,
      countryOfRisk: "RU",
    }),
);
server.registerTool(
  "get_last_prices",
  { inputSchema: { instrumentIds: z.array(z.string()) }, annotations: { readOnlyHint: true } },
  () =>
    answer("get_last_prices", [
      {
        instrumentUid: listing.uid,
        found: true,
        price: 305.5,
        priceUnit: "currency",
        time: "2026-12-02T18:40:00+03:00",
      },
    ]),
);
process.stdin.on("end", () => process.exit(0));
await server.connect(new StdioServerTransport());
