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
import { isAllowed, type McpMode, type McpPolicy } from "./permissions.js";
import { type McpCaller, type McpToolInfo, mcpTools, toolName } from "./registry.js";

/** How long the app waits for its servers before it goes on: an `npx` server downloads itself first. */
export const MCP_START_BUDGET_MS = 15_000;

export type McpService = {
  control: McpControl;
  manager: McpManager;
  /** Calls only discovered tools allowed by this session policy, including native market adapters. */
  caller: McpCaller;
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
  // An omitted allow list leaves the mode in charge; an explicit [] offers no tools.
  const policies = new Map<string, McpPolicy>(
    servers.map((server) => [
      server.name,
      {
        mode,
        ...(server.allow === undefined ? {} : { allow: server.allow }),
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
      listed.set(
        name,
        (await manager.listTools(name)).map((tool) => ({
          name: tool.name,
          inputSchema: tool.inputSchema,
          ...(tool.description === undefined ? {} : { description: tool.description }),
          ...(tool.annotations
            ? {
                annotations: {
                  ...(tool.annotations.readOnlyHint === undefined
                    ? {}
                    : { readOnlyHint: tool.annotations.readOnlyHint }),
                  ...(tool.annotations.destructiveHint === undefined
                    ? {}
                    : { destructiveHint: tool.annotations.destructiveHint }),
                },
              }
            : {}),
        })),
      );
    } catch {
      listed.delete(name);
    }
  };
  const caller: McpCaller = {
    async call(server, tool, args, signal) {
      const info = listed.get(server)?.find((info) => info.name === tool);
      if (!info) throw new Error(`MCP tool ${server}/${tool} is not available`);
      const verdict = isAllowed(info, policies.get(server) ?? { mode });
      if (!verdict.ok) throw new Error(verdict.reason);
      if (manager.states().find((state) => state.name === server)?.status !== "ready") {
        throw new Error(`MCP server "${server}" is not ready`);
      }
      return manager.call(server, tool, args, signal);
    },
  };
  // Configuration order decides collision precedence, never connection timing.
  const bridged = () => {
    const groups = new Map<string, ReturnType<typeof mcpTools>>();
    const taken = new Map<string, string>();
    for (const state of manager.states()) {
      if (state.status !== "ready") continue;
      const group = mcpTools(
        state.name,
        listed.get(state.name) ?? [],
        caller,
        policies.get(state.name) ?? { mode },
      );
      group.tools = group.tools.filter((tool) => {
        const previous = taken.get(tool.name);
        if (previous !== undefined) {
          const info = (listed.get(state.name) ?? []).find(
            (info) => toolName(state.name, info.name) === tool.name,
          );
          group.blocked.push({
            tool: info?.name ?? tool.name,
            name: tool.name,
            reason: `tool name ${tool.name} is already registered for ${previous}`,
          });
          return false;
        }
        taken.set(tool.name, state.name);
        return true;
      });
      groups.set(state.name, group);
    }
    return groups;
  };
  const service: McpService = {
    manager,
    caller,
    control: {
      mode: () => mode,
      states: manager.states,
      toolsOf(server: string): readonly McpToolRow[] {
        const infos = listed.get(server) ?? [];
        const blocked = bridged().get(server)?.blocked ?? [];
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
      return [...bridged().values()].flatMap((group) => group.tools);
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
      const settled = Promise.all(
        manager
          .states()
          .filter((state) => state.status !== "disabled")
          .map(async (state) => {
            if (state.status !== "ready") await manager.reconnect(state.name);
            await list(state.name);
          }),
      ).catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      const budget = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, options.startBudgetMs ?? MCP_START_BUDGET_MS);
      });
      try {
        await Promise.race([settled, budget]);
      } finally {
        clearTimeout(timer);
      }
    },
    close: () => manager.close(),
  };
  return service;
}
