// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * Every configured MCP server, started together and independently: a server that fails ends in its own
 * "error" state and the application goes on (spec 5.6). The tool bridge calls `call`.
 */
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { connectMcp, type McpClient } from "./client.js";
import type { McpConfigProblem, ResolvedMcpServer } from "./configuration.js";

/** A server as /mcp shows it: `tools` is how many it offered when it last connected. */
export type McpServerState = {
  name: string;
  status: "disabled" | "connecting" | "ready" | "error" | "closed";
  transport: "stdio" | "http";
  tools: number;
  error?: string;
  missingEnv?: string[];
};

export type McpManager = {
  /** Connects every enabled server in parallel; resolves when each is ready or in error, never rejects. */
  start(signal?: AbortSignal): Promise<void>;
  states(): McpServerState[];
  listTools(name: string, signal?: AbortSignal): Promise<Tool[]>;
  /** Structurally what the tool bridge calls: `call(server, tool, args, signal)`. */
  call(name: string, tool: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
  /** Closes the server, if open, and connects it again. */
  reconnect(name: string): Promise<McpServerState>;
  /** Starts the server now, or closes it. */
  setEnabled(name: string, enabled: boolean): Promise<void>;
  /** Closes every server; the manager is not meant to be used after it. */
  close(): Promise<void>;
};

export type McpManagerOptions = {
  servers: ResolvedMcpServer[];
  problems?: McpConfigProblem[];
  /** The connector, replaced in tests. */
  connect?: typeof connectMcp;
  /** The servers' stderr, line by line, with the values of their `env` masked. */
  log?: (line: string) => void;
};

type Entry = {
  config: ResolvedMcpServer | undefined;
  enabled: boolean;
  client: McpClient | undefined;
  launching: Promise<McpServerState> | undefined;
  state: McpServerState;
};

/** Values shorter than this are flags, not secrets; masking them would make every message unreadable. */
const SECRET_MIN = 8;

export function createMcpManager(options: McpManagerOptions): McpManager {
  const connect = options.connect ?? connectMcp;
  const life = new AbortController();
  const entries = new Map<string, Entry>();
  for (const problem of options.problems ?? []) {
    entries.set(problem.name, {
      config: undefined,
      enabled: false,
      client: undefined,
      launching: undefined,
      state: {
        name: problem.name,
        status: "error",
        transport: problem.transport ?? "stdio",
        tools: 0,
        error: `MCP server "${problem.name}": ${problem.message}`,
        ...(problem.missingEnv && { missingEnv: problem.missingEnv }),
      },
    });
  }
  for (const config of options.servers) {
    entries.set(config.name, {
      config,
      enabled: config.enabled,
      client: undefined,
      launching: undefined,
      state: {
        name: config.name,
        status: config.enabled ? "closed" : "disabled",
        transport: config.transport,
        tools: 0,
      },
    });
  }

  const entry = (name: string): Entry => {
    const found = entries.get(name);
    if (!found) throw new Error(`MCP server "${name}" is not configured`);
    return found;
  };
  const put = (
    server: Entry,
    status: McpServerState["status"],
    extra: Partial<Omit<McpServerState, "name" | "status" | "transport">> = {},
  ) => {
    server.state = { name: server.state.name, status, transport: server.state.transport, tools: 0, ...extra };
    return server.state;
  };
  const secrets = (config: ResolvedMcpServer) =>
    [
      ...new Set([
        ...[...Object.values(config.env), ...Object.values(config.headers)].filter(
          (value) => value.length >= SECRET_MIN,
        ),
        // Servers may echo only the token, without the Authorization scheme.
        ...Object.values(config.headers).flatMap((value) => {
          const bearer = /^Bearer\s+(.+)$/i.exec(value)?.[1];
          return bearer ? [bearer] : [];
        }),
      ]),
    ].sort((a, b) => b.length - a.length);
  const redact = (text: string, hide: string[]) =>
    hide.reduce((out, secret) => out.replaceAll(secret, "***"), text);
  const disconnect = async (server: Entry) => {
    const client = server.client;
    server.client = undefined;
    await client?.close().catch(() => {});
  };
  /** stderr comes in chunks of any size; the log gets lines, each with its server named and secrets masked. */
  const logger = (config: ResolvedMcpServer) => {
    const hide = secrets(config);
    let pending = "";
    return (chunk: Buffer) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines)
        if (line.trim()) options.log?.(redact(`[${config.name}] ${line.trimEnd()}`, hide));
    };
  };

  const launch = (server: Entry, signal?: AbortSignal): Promise<McpServerState> => {
    const config = server.config;
    if (!config) return Promise.resolve(server.state);
    put(server, "connecting");
    const hide = secrets(config);
    const abort = signal ? AbortSignal.any([life.signal, signal]) : life.signal;
    server.launching = (async () => {
      try {
        const client = await connect(config, { stderr: logger(config), signal: abort });
        server.client = client;
        const tools = await client.listTools(abort);
        return put(server, "ready", { tools: tools.length });
      } catch (error) {
        await disconnect(server);
        // Closed while still connecting is not a failure of the server.
        return life.signal.aborted
          ? put(server, "closed")
          : put(server, "error", {
              error: redact(error instanceof Error ? error.message : String(error), hide),
            });
      } finally {
        server.launching = undefined;
      }
    })();
    return server.launching;
  };
  const connected = (name: string): McpClient => {
    const server = entry(name);
    if (!server.client) throw new Error(`MCP server "${name}" is not connected (${server.state.status})`);
    return server.client;
  };

  /** Requests can fail long after startup; their errors reach tool evidence and the model too. */
  const request = async <T>(
    name: string,
    signal: AbortSignal | undefined,
    run: () => Promise<T>,
  ): Promise<T> => {
    try {
      return await run();
    } catch (error) {
      // Keep the caller's cancellation recognizable and preserve its original reason.
      if (signal?.aborted && error instanceof Error && error.name === "AbortError") throw error;
      const config = entries.get(name)?.config;
      const original = error instanceof Error ? error.message : String(error);
      const safe = redact(original, config ? secrets(config) : []);
      if (safe === original) throw error;
      const masked = new Error(safe);
      if (error instanceof Error) masked.name = redact(error.name, config ? secrets(config) : []);
      // Do not retain the original as a cause or stack: both can contain the credential.
      throw masked;
    }
  };

  return {
    async start(signal) {
      // Already running servers are left alone: start is safe to repeat.
      const pending = [...entries.values()].filter(
        (s) => s.enabled && s.state.status !== "ready" && !s.launching,
      );
      await Promise.all(pending.map((s) => launch(s, signal)));
    },
    states: () => [...entries.values()].map((s) => s.state),
    // Both reject, never throw synchronously: a caller that only awaits gets every failure as a rejection.
    listTools: async (name, signal) => request(name, signal, () => connected(name).listTools(signal)),
    call: async (name, tool, args, signal) =>
      request(name, signal, () => connected(name).call(tool, args, signal)),
    async reconnect(name) {
      const server = entry(name);
      await server.launching;
      if (!server.config || !server.enabled) return server.state;
      await disconnect(server);
      return launch(server);
    },
    async setEnabled(name, enabled) {
      const server = entry(name);
      if (!server.config) {
        if (enabled) throw new Error(`MCP server "${name}" cannot be enabled: ${server.state.error}`);
        return;
      }
      server.enabled = enabled;
      await server.launching;
      if (!enabled) {
        await disconnect(server);
        put(server, "disabled");
      } else if (server.state.status !== "ready") {
        await launch(server);
      }
    },
    async close() {
      // Aborting first ends every connection still being made, so close waits for no timeout.
      life.abort();
      await Promise.all(
        [...entries.values()].map(async (s) => {
          await s.launching;
          if (s.client) put(s, "closed");
          await disconnect(s);
        }),
      );
    },
  };
}
