// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * One connection to an MCP server on the official SDK: stdio (a child process) or Streamable HTTP,
 * every step under the limit the config names. A connection that fails is closed before the error is
 * thrown, so no child process outlives it.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { RequestOptions } from "@modelcontextprotocol/sdk/shared/protocol.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { ErrorCode, McpError, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { APP_NAME, VERSION } from "../contracts/product.js";
import type { ResolvedMcpServer } from "./configuration.js";

/** How much of a failed server's stderr is quoted in the error: its end, where the reason is. */
const STDERR_QUOTED = 2000;
/** What `call` reads of the SDK's result. */
type ToolResult = { isError?: boolean; content?: readonly { type: string; text?: string }[] };

/** A connected server; `close` is the only way its process ends. */
export type McpClient = {
  readonly server: string;
  /** Every tool the server offers now, all pages; each with its input schema and annotations. */
  listTools(signal?: AbortSignal): Promise<Tool[]>;
  /** The tool's result; rejected when the tool reports an error (`isError`) or runs past `toolTimeoutMs`. */
  call(tool: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
  close(): Promise<void>;
};

export type McpConnectOptions = {
  /** Streamable HTTP only: the fetch the transport uses (a stub in tests). */
  fetch?: typeof fetch;
  /** stdio only: what the server writes to stderr, as it comes. */
  stderr?: (chunk: Buffer) => void;
  /** Cancels the connection: `close()` of the manager aborts it rather than wait out the timeout. */
  signal?: AbortSignal;
};

/** A step that ran past its limit; its message already says which. */
class PastLimit extends Error {}

/**
 * Connect and initialize `server`. Resolves once the server answered `initialize`; rejected with the
 * server named and, when it wrote any, the end of its stderr.
 */
export async function connectMcp(
  server: ResolvedMcpServer,
  options: McpConnectOptions = {},
): Promise<McpClient> {
  const client = new Client({ name: APP_NAME, version: VERSION });
  let stderr = "";
  let transport: Transport | undefined;
  try {
    // shortcut: legacy SSE transport is not supported, add SSEClientTransport when a server needs it.
    const opened = makeTransport(server, options, (text) => {
      stderr = (stderr + text).slice(-STDERR_QUOTED);
    });
    transport = opened;
    await limited(
      `MCP server "${server.name}" timed out after ${server.timeoutMs} ms while connecting`,
      server.timeoutMs,
      options.signal,
      (request) => client.connect(opened, request),
    );
  } catch (error) {
    await transport?.close().catch(() => {});
    throw explain(error, `MCP server "${server.name}" failed to connect`, stderr);
  }
  return {
    server: server.name,
    async listTools(signal) {
      const tools: Tool[] = [];
      let cursor: string | undefined;
      do {
        const page = await limited(
          `MCP server "${server.name}" timed out after ${server.timeoutMs} ms listing tools`,
          server.timeoutMs,
          AbortSignal.any([abortable(options.signal), abortable(signal)]),
          (request) => client.listTools({ cursor }, request),
        );
        tools.push(...page.tools);
        cursor = page.nextCursor;
      } while (cursor);
      return tools;
    },
    async call(tool, args, signal) {
      // The SDK's own type is a union with a server answering outside the specification; that one is passed on as is.
      const result = (await limited(
        `MCP server "${server.name}" tool "${tool}" timed out after ${server.toolTimeoutMs} ms`,
        server.toolTimeoutMs,
        AbortSignal.any([abortable(options.signal), abortable(signal)]),
        (request) =>
          client.callTool(
            { name: tool, arguments: (args ?? {}) as Record<string, unknown> },
            undefined,
            request,
          ),
      ).catch((error: unknown) => {
        // The connection stays: one slow tool says nothing about the others, and the request was cancelled.
        throw explain(error, `MCP server "${server.name}" tool "${tool}" failed`);
      })) as ToolResult;
      if (result.isError) {
        const text = (result.content ?? []).flatMap((item) => (item.type === "text" ? [item.text] : []));
        throw new Error(
          `MCP server "${server.name}" tool "${tool}" failed: ${text.join("\n") || "(no text)"}`,
        );
      }
      return result;
    },
    close: () => client.close(),
  };
}

/** `signal`, or one that never aborts: `AbortSignal.any` takes no undefined. */
function abortable(signal: AbortSignal | undefined): AbortSignal {
  return signal ?? new AbortController().signal;
}

function makeTransport(
  server: ResolvedMcpServer,
  options: McpConnectOptions,
  keep: (text: string) => void,
): Transport {
  if (server.transport === "http") {
    return new StreamableHTTPClientTransport(new URL(server.url ?? ""), {
      requestInit: { headers: server.headers },
      ...(options.fetch && { fetch: options.fetch }),
    });
  }
  const transport = new StdioClientTransport({
    command: server.command ?? "",
    args: server.args,
    env: server.env,
    stderr: "pipe",
    ...(server.cwd && { cwd: server.cwd }),
  });
  // The SDK starts close without awaiting it when initialization fails. Its stdio close clears
  // the child reference before waiting for exit, so a second close would otherwise return early.
  // Share the first cleanup promise so timeout/cancellation never outruns child termination.
  const close = transport.close.bind(transport);
  let closing: Promise<void> | undefined;
  transport.close = () => (closing ??= close());
  // Reading stderr keeps the child from blocking on a full pipe; the text goes to the log, and the end
  // of it into a failed connection's error.
  transport.stderr?.on("data", (chunk: Buffer) => {
    keep(chunk.toString());
    options.stderr?.(chunk);
  });
  return transport;
}

/**
 * One SDK request under a time limit. The SDK reports its own timeout and a cancelled request as the
 * same error; the caller's signal, if any, tells them apart.
 */
async function limited<T>(
  message: string,
  limitMs: number,
  signal: AbortSignal | undefined,
  request: (options: RequestOptions) => Promise<T>,
): Promise<T> {
  try {
    return await request({ timeout: limitMs, ...(signal && { signal }) });
  } catch (error) {
    const cancelled = signal?.aborted === true;
    if (!cancelled && error instanceof McpError && error.code === ErrorCode.RequestTimeout) {
      throw new PastLimit(message, { cause: error });
    }
    throw error;
  }
}

/** The failure with the server (and tool) named, and the end of the server's stderr when it wrote any. */
function explain(error: unknown, context: string, stderr = ""): Error {
  const reason = error instanceof PastLimit ? error.message : `${context}: ${describe(error)}`;
  const tail = stderr.trim().slice(-STDERR_QUOTED);
  return new Error(tail ? `${reason}; stderr: ${tail}` : reason, { cause: error });
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
