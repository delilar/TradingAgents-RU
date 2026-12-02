// SPDX-License-Identifier: Apache-2.0
/**
 * What the `/mcp` commands need of the running servers. The service that starts them (`service.ts`) provides
 * it; a command reads it through its context and never reaches into the engine.
 */

import type { McpServerState } from "./lifecycle.js";
import type { McpMode } from "./permissions.js";

/** One tool of a server: the name the server gave it, the name the agents know it by, and why it is not offered. */
export type McpToolRow = {
  tool: string;
  name: string;
  blocked?: string;
};

export type McpControl = {
  /** The mode that decides which tools are offered (research, portfolio or sandbox). */
  mode(): McpMode;
  /** Every configured server, those that failed to resolve from the configuration included. */
  states(): readonly McpServerState[];
  /** A server's tools, offered and blocked alike; empty for a server there is no configuration for. */
  toolsOf(server: string): readonly McpToolRow[];
  /** Connects a server again; resolves with what it came to, never rejects. */
  reconnect(server: string): Promise<McpServerState>;
  /** Starts a server, or closes it and keeps it out of the session. */
  setEnabled(server: string, enabled: boolean): Promise<void>;
};
