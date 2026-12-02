// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * The `mcpServers` field of config.json, read without throwing. Each server is checked on its own, so
 * a broken one is reported and the rest still work (spec 5.6). In `env` and `headers` values, `${NAME}`
 * stands for a variable of the environment the app runs in: the app reads no .env file itself.
 */
import { resolve as resolvePath } from "node:path";
import { z } from "zod";
import { isRecord } from "../config/json.js";

/** A server's name: how its tools are addressed (`name/tool`) and how /mcp lists it. */
export const MCP_SERVER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;
/** Connecting and initializing may take this long by default: an npx server downloads itself first. */
export const MCP_CONNECT_TIMEOUT_MS = 30_000;
/** One tool call may take this long by default. */
export const MCP_TOOL_TIMEOUT_MS = 60_000;
/** `${NAME}`: the only substitution, in `env` and `headers` values. */
const VARIABLE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const stringMap = z.record(z.string(), z.string());

export const mcpServerConfigSchema = z
  .object({
    transport: z.enum(["stdio", "http"]).default("stdio"),
    command: z.string().min(1).optional(),
    args: z.array(z.string()).default([]),
    cwd: z.string().min(1).optional(),
    url: z.url().optional(),
    headers: stringMap.default({}),
    env: stringMap.default({}),
    enabled: z.boolean().default(true),
    timeoutMs: z.number().int().positive().optional(),
    toolTimeoutMs: z.number().int().positive().optional(),
    allow: z.array(z.string()).default([]),
    deny: z.array(z.string()).default([]),
  })
  .superRefine((server, context) => {
    const issue = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    if (server.transport === "stdio" && !server.command)
      issue("command", 'transport "stdio" needs "command"');
    if (server.transport === "http" && !server.url) issue("url", 'transport "http" needs "url"');
    if (server.transport === "stdio" && server.url) issue("url", '"url" goes with transport "http"');
    if (server.transport === "http" && server.command)
      issue("command", '"command" goes with transport "stdio"');
  });

/** One server as config.json may describe it; `mcpServersSchema` checks a whole `mcpServers` field. */
export type McpServerConfig = z.infer<typeof mcpServerConfigSchema>;
export const mcpServersSchema = z.record(z.string().regex(MCP_SERVER_NAME), mcpServerConfigSchema);

/** A server as its connection needs it: defaults filled in, `${NAME}` substituted, `cwd` absolute. */
export type ResolvedMcpServer = {
  readonly name: string;
  readonly transport: "stdio" | "http";
  readonly command: string | undefined;
  readonly args: string[];
  readonly cwd: string | undefined;
  readonly url: string | undefined;
  readonly headers: Record<string, string>;
  readonly env: Record<string, string>;
  readonly enabled: boolean;
  readonly timeoutMs: number;
  readonly toolTimeoutMs: number;
  /** Tool name patterns (`*` allowed) of this server that the user may call without asking. */
  readonly allow: string[];
  /** The ones it may never call. */
  readonly deny: string[];
};

/** A server that cannot be used, and why; `missingEnv` names the variables it waits for (spec 5.7). */
export type McpConfigProblem = {
  name: string;
  message: string;
  transport?: "stdio" | "http";
  missingEnv?: string[];
};

/** The servers that can be started and, separately, the ones that cannot: neither list stops the other. */
export function resolveMcpServers(
  value: unknown,
  env: NodeJS.ProcessEnv,
  baseDir: string,
): { servers: ResolvedMcpServer[]; problems: McpConfigProblem[] } {
  const servers: ResolvedMcpServer[] = [];
  const problems: McpConfigProblem[] = [];
  if (!isRecord(value)) {
    if (value !== undefined) {
      problems.push({ name: "mcpServers", message: "must be an object of servers by name" });
    }
    return { servers, problems };
  }
  for (const [name, config] of Object.entries(value)) {
    const transport = isRecord(config) && config.transport === "http" ? "http" : "stdio";
    const problem = (message: string, extra: Omit<McpConfigProblem, "name" | "message"> = {}) => {
      problems.push({ name, message, transport, ...extra });
    };
    if (!MCP_SERVER_NAME.test(name)) {
      problem('the name must start with a letter or digit and contain only letters, digits, "_" and "-"');
      continue;
    }
    const parsed = mcpServerConfigSchema.safeParse(config);
    if (!parsed.success) {
      problem(parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
      continue;
    }
    const settings = parsed.data;
    const missing = new Set<string>();
    const fill = (text: string) =>
      text.replace(VARIABLE, (whole: string, variable: string) => {
        const found = env[variable];
        if (found === undefined) missing.add(variable);
        return found ?? whole;
      });
    const fillAll = (values: Record<string, string>) =>
      Object.fromEntries(Object.entries(values).map(([key, text]) => [key, fill(text)]));
    const headers = fillAll(settings.headers);
    const serverEnv = fillAll(settings.env);
    if (missing.size > 0) {
      const missingEnv = [...missing].sort();
      problem(`needs ${missingEnv.join(", ")} set in the environment`, { missingEnv });
      continue;
    }
    servers.push({
      name,
      transport: settings.transport,
      command: settings.command,
      args: settings.args,
      cwd: settings.cwd === undefined ? undefined : resolvePath(baseDir, settings.cwd),
      url: settings.url,
      headers,
      env: serverEnv,
      enabled: settings.enabled,
      timeoutMs: settings.timeoutMs ?? MCP_CONNECT_TIMEOUT_MS,
      toolTimeoutMs: settings.toolTimeoutMs ?? MCP_TOOL_TIMEOUT_MS,
      allow: settings.allow,
      deny: settings.deny,
    });
  }
  return { servers, problems };
}
