// SPDX-License-Identifier: Apache-2.0
/**
 * The application's MCP servers: started once the settings are read, closed on every way out, and reached
 * by the `/mcp` commands through `control`. The model is offered a server's tools when an engine is built
 * (`tools()` is read by the CLI's engine builder), so a server that reconnects or is enabled in the chat
 * reaches the model from the next engine: /new, /resume or a switch of model. The engine of the running
 * session is not touched, since its tool list is fixed when it is built.
 */
import type { Tool } from "../tools/tool.js";
import { resolveMcpServers } from "./configuration.js";
import type { McpControl, McpToolRow } from "./control.js";
import { createMcpManager, type McpManager } from "./lifecycle.js";
import type { McpMode, McpPolicy } from "./permissions.js";
import { mcpTools, type McpToolInfo, toolName } from "./registry.js";

/** How long the app waits for its servers before it goes on: an `npx` server downloads itself first. */
export const MCP_START_BUDGET_MS = 15_000;

export type McpService = {
  control: McpControl;
  manager: McpManager;
  /** The tools of every ready server that the policy allows, as the agents' registry takes them. */
  tools(): Tool[];
  /** The servers in a few words ("2 of 3 ready, 27 tools"). */
  summary(): string;
  /** Starts every server and waits no longer than the budget; never throws. */
  start(): Promise<void>;
  close(): Promise<void>;
};

export type McpServiceOptions = {
  /** Another start budget, for a test. */
  startBudgetMs?: number;
  /** The servers' stderr, line by line (see createMcpManager). */
  log?: (line: string) => void;
};

/** What the service needs of the settings: config.json's `mcpServers`, and `mcpMode` when the file sets it. */
export type McpSettings = { mcpServers?: unknown; mcpMode?: McpMode };

/**
 * The service for `settings`, or undefined when the configuration names no server: the app then runs as
 * it did without MCP. A server the configuration cannot use is one of the manager's error states, for
 * /mcp to show; it stops nothing.
 */
export function mcpServiceFromSettings(
  settings: McpSettings,
  env: NodeJS.ProcessEnv,
  baseDir: string,
  options: McpServiceOptions = {},
): McpService | undefined {
  if (settings.mcpServers === undefined) return undefined;
  const { servers, problems } = resolveMcpServers(settings.mcpServers, env, baseDir);
  const manager = createMcpManager({ servers, problems, ...(options.log ? { log: options.log } : {}) });
  const mode: McpMode = settings.mcpMode ?? "research";
  // An empty `allow` would be a whitelist naming nothing: it is left out, as if unset.
  const policies = new Map<string, McpPolicy>(
    servers.map((server) => [
      server.name,
      {
        mode,
        ...(server.allow.length ? { allow: server.allow } : {}),
        ...(server.deny.length ? { deny: server.deny } : {}),
      },
    ]),
  );
  /** What each server listed when it last became ready: `tools()` reads it, so it stays synchronous. */
  const listed = new Map<string, readonly McpToolInfo[]>();
  const list = async (name: string) => {
    if (manager.states().find((state) => state.name === name)?.status !== "ready") {
      listed.delete(name);
      return;
    }
    try {
      listed.set(name, await manager.listTools(name));
    } catch {
      listed.delete(name);
    }
  };
  const refresh = async () => {
    await Promise.all(
      manager.states()
        .filter((state) => state.status === "ready")
        .map((state) => list(state.name)),
    );
  };
  const service: McpService = {
    manager,
    control: {
      mode: () => mode,
      states: manager.states,
      toolsOf(server: string): readonly McpToolRow[] {
        const infos = listed.get(server) ?? [];
        const { blocked } = mcpTools(server, infos, manager, policies.get(server) ?? { mode });
        return infos.map((info) => {
          const refused = blocked.find((row) => row.tool === info.name);
          return {
            tool: info.name,
            name: toolName(server, info.name),
            ...(refused ? { blocked: refused.reason } : {}),
          };
        });
      },
      // Listed again once the manager is done, so tools() knows the server as it is now.
      async reconnect(name) {
        const state = await manager.reconnect(name);
        await list(name);
        return state;
      },
      async setEnabled(name, enabled) {
        await manager.setEnabled(name, enabled);
        await list(name);
      },
    },
    tools() {
      const ready = new Set(
        manager.states()
          .filter((state) => state.status === "ready")
          .map((state) => state.name),
      );
      return [...listed].flatMap(([name, infos]) =>
        ready.has(name) ? mcpTools(name, infos, manager, policies.get(name) ?? { mode }).tools : [],
      );
    },
    summary() {
      const states = manager.states();
      const ready = states.filter((state) => state.status === "ready").length;
      const tools = service.tools().length;
      return `${ready} of ${states.length} ready, ${tools} tool${tools === 1 ? "" : "s"}`;
    },
    async start() {
      // A server still connecting at the budget goes on in the background: ready for the next engine, or
      // in error, and never a failure of the app.
      const settled = manager.start().then(refresh);
      let timer: NodeJS.Timeout | undefined;
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.startBudgetMs ?? MCP_START_BUDGET_MS);
      });
      try {
        await Promise.race([settled, budget.then(refresh)]);
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => manager.close(),
  };
  return service;
}
