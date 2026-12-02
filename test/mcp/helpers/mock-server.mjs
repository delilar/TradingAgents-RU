// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
//
// A small MCP server for the tests, on the official SDK: stdio, or Streamable HTTP on a free port of
// 127.0.0.1 when MOCK_HTTP_PORT_FILE names the file to write the port to. Its tools cover what the
// client has to handle (schemas, annotations, structured content, errors, slowness); the MOCK_*
// variables of its environment select the failure modes. It exits when its stdin closes.

import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

process.stdin.resume();
process.stdin.on("end", () => process.exit(0));

// Exit before initialize: a server that does not start (MOCK_CLOSE_STDERR says why on stderr first).
if (process.env.MOCK_CRASH || process.env.MOCK_CLOSE_STDERR) {
  if (process.env.MOCK_CLOSE_STDERR) {
    process.stderr.write(
      `${process.env.MOCK_STDERR_TEXT ?? "mock-server: exiting, MOCK_CLOSE_STDERR is set"}\n`,
    );
  }
  process.exit(1);
}
// Exit before initialize the first time only: the file marks the attempt.
if (process.env.MOCK_CRASH_ONCE && !existsSync(process.env.MOCK_CRASH_ONCE)) {
  writeFileSync(process.env.MOCK_CRASH_ONCE, "");
  process.exit(1);
}

const server = new McpServer({ name: "mock-server", version: "0.0.0" });
const text = (value) => ({ content: [{ type: "text", text: value }] });

server.registerTool(
  "echo",
  {
    description: "Answers with its text.",
    annotations: { readOnlyHint: true },
    inputSchema: { text: z.string() },
  },
  ({ text: value }) => text(`${process.env.MOCK_ECHO_PREFIX ?? ""}${value}`),
);
server.registerTool("add", { inputSchema: { a: z.number().int(), b: z.number().int() } }, ({ a, b }) =>
  text(String(a + b)),
);
server.registerTool(
  "fail",
  { annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: { message: z.string() } },
  ({ message }) => ({ isError: true, content: [{ type: "text", text: message }] }),
);
// Answers after `ms` milliseconds, sooner when cancelled: the client's cancellation reaches `signal`.
server.registerTool("slow", { inputSchema: { ms: z.number().int() } }, async ({ ms }, { signal }) => {
  await new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true },
    );
  });
  return text("done");
});
server.registerTool(
  "get_time",
  { description: "The current time, ISO.", annotations: { readOnlyHint: true } },
  () => text(new Date().toISOString()),
);
server.registerTool(
  "place_order",
  { annotations: { destructiveHint: true }, inputSchema: { ticker: z.string(), qty: z.number().int() } },
  () => ({ isError: true, content: [{ type: "text", text: "trading is disabled in the mock" }] }),
);
server.registerTool(
  "candles",
  {
    inputSchema: { ticker: z.string(), days: z.number().int().min(1).max(28) },
    outputSchema: { candles: z.array(z.object({ date: z.string(), close: z.number() })) },
  },
  ({ ticker, days }) => ({
    content: [{ type: "text", text: `${days} candles for ${ticker}` }],
    structuredContent: {
      candles: Array.from({ length: days }, (_, i) => ({
        date: `2026-01-${String(i + 1).padStart(2, "0")}`,
        close: 100 + i,
      })),
    },
  }),
);

if (process.env.MOCK_HTTP_PORT_FILE) {
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await server.connect(transport);
  createServer((req, res) => transport.handleRequest(req, res)).listen(0, "127.0.0.1", function () {
    writeFileSync(process.env.MOCK_HTTP_PORT_FILE, String(this.address().port));
  });
} else {
  await server.connect(new StdioServerTransport());
}
