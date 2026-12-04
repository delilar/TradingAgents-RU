// SPDX-License-Identifier: Apache-2.0
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { LoggingMessageNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { isRecord } from "../../config/json.js";
import { APP_NAME, VERSION } from "../../contracts/product.js";

const READS = ["ping", "terminal_get_status", "wiki_robots_list"] as const;
const TIMEOUT_MS = 8_000;

/** Probe the local V2 endpoint without giving agents or shell callers a general OsEngine command channel. */
export async function probeOsEngine(env: NodeJS.ProcessEnv, fetcher: typeof fetch = fetch) {
  const key = env.OSENGINE_MCP_API_KEY?.trim();
  if (!key || /[\r\n]/.test(key)) throw new Error("Укажите OSENGINE_MCP_API_KEY в окружении.");
  const port = env.OSENGINE_MCP_PORT ?? "6500";
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65_535)
    throw new Error("OSENGINE_MCP_PORT должен быть номером порта от 1 до 65535.");
  const endpoint = new URL(`http://localhost:${Number(port)}/api/v2/mcp`);
  let sseOpened = false;
  let eventCount = 0;
  const transport = new StreamableHTTPClientTransport(endpoint, {
    requestInit: { headers: { "X-Api-Key": key } },
    fetch: async (input, init) => {
      const method = init?.method ?? "GET";
      const response = await fetcher(input, {
        ...init,
        redirect: "error",
        ...(method === "DELETE" ? { signal: AbortSignal.timeout(3_000) } : {}),
      });
      if (
        method === "GET" &&
        response.ok &&
        response.headers.get("content-type")?.includes("text/event-stream")
      )
        sseOpened = true;
      return response;
    },
  });
  // OsEngine V2 asks for a client logging capability in addition to the standard MCP capabilities.
  const capabilities = { experimental: {}, logging: {} };
  const client = new Client({ name: APP_NAME, version: VERSION }, { capabilities });
  client.setNotificationHandler(LoggingMessageNotificationSchema, () => {
    eventCount++;
  });
  const request = { timeout: TIMEOUT_MS };
  let stage = "initialize";
  try {
    await client.connect(transport, request);
    if (!transport.sessionId) throw new Error("сервер не выдал Mcp-Session-Id");
    stage = "tools/list";
    const inventory = new Map<string, Awaited<ReturnType<typeof client.listTools>>["tools"][number]>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      if (cursors.size > 50) throw new Error("слишком много страниц инструментов");
      const page = await client.listTools(cursor ? { cursor } : {}, request);
      for (const tool of page.tools) inventory.set(tool.name, tool);
      cursor = page.nextCursor;
      if (cursor && cursors.has(cursor)) throw new Error("сервер повторил курсор страницы");
      if (cursor) cursors.add(cursor);
    } while (cursor);
    const checks: {
      tool: string;
      status: "ok" | "missing" | "requires_arguments" | "unexpected_result" | "failed";
    }[] = [];
    let terminalMode: string | null = null;
    for (const tool of READS) {
      const schema = inventory.get(tool)?.inputSchema;
      if (!schema || schema.required?.length) {
        checks.push({ tool, status: schema ? "requires_arguments" : "missing" });
        continue;
      }
      try {
        const result = await client.callTool({ name: tool, arguments: {} }, undefined, request);
        if (result.isError) {
          checks.push({ tool, status: "failed" });
          continue;
        }
        const data = payload(result);
        if (
          tool === "terminal_get_status" &&
          isRecord(data) &&
          typeof data.mode === "string" &&
          /^Is[A-Za-z]{1,36}$/.test(data.mode)
        )
          terminalMode = data.mode;
        const valid =
          tool === "ping"
            ? data === "pong"
            : tool === "terminal_get_status"
              ? isRecord(data)
              : Array.isArray(data) || isRecord(data);
        checks.push({ tool, status: valid ? "ok" : "unexpected_result" });
      } catch {
        checks.push({ tool, status: "failed" });
      }
    }
    return {
      endpoint: endpoint.href,
      discovered: inventory.size,
      checks,
      terminalMode,
      sseOpened,
      eventCount,
    };
  } catch (error) {
    const status = isRecord(error) ? error.code : undefined;
    const hint =
      status === 401 || status === 403
        ? "Проверьте ключ доступа."
        : "Проверьте, что OsEngine запущен и MCP V2 включён.";
    throw new Error(`OsEngine MCP V2: сбой на этапе ${stage}. ${hint}`);
  } finally {
    await transport.terminateSession().catch(() => {});
    await client.close().catch(() => {});
  }
}

function payload(result: Record<string, unknown>): unknown {
  if (result.structuredContent !== undefined) return result.structuredContent;
  const item = Array.isArray(result.content) ? result.content[0] : undefined;
  if (!isRecord(item) || item.type !== "text" || typeof item.text !== "string") return undefined;
  try {
    return JSON.parse(item.text);
  } catch {
    return item.text;
  }
}
