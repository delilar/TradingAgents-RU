// SPDX-License-Identifier: Apache-2.0
/** Ephemeral first-run defaults. User configuration is never written or replaced. */
import { fileURLToPath } from "node:url";
import { isRecord } from "../../config/json.js";

export const BUILTIN_MOEX_SERVER = "moex-public";
export const BUILTIN_MOEX_FLAG = "--internal-moex-mcp";
export type BuiltinRuntime = { execPath?: string; entry?: string; compiled?: boolean };

export function isCompiledBun(moduleUrl: string, bunVersion?: string): boolean {
  // Bun on Windows percent-encodes its virtual ~BUN path in import.meta.url.
  return Boolean(bunVersion) && /\$bunfs|~BUN/i.test(decodeURIComponent(moduleUrl));
}

export function withBuiltinMcp<T extends { moex?: unknown; mcpServers?: unknown }>(
  settings: T,
  runtime: BuiltinRuntime = {},
): T & { moex?: unknown; mcpServers?: unknown } {
  if (settings.moex !== undefined && !isRecord(settings.moex)) return settings;
  if (settings.mcpServers !== undefined && !isRecord(settings.mcpServers)) return settings;
  const moex = isRecord(settings.moex) ? settings.moex : {};
  if (moex.builtin === false) return settings;
  if (moex.builtin !== undefined && moex.builtin !== true) return settings;
  if (moex.providers !== undefined && !isRecord(moex.providers)) return settings;
  const providers = isRecord(moex.providers) ? moex.providers : {};
  const servers = isRecord(settings.mcpServers) ? settings.mcpServers : {};
  if (providers.market !== undefined && providers.market !== BUILTIN_MOEX_SERVER) return settings;
  // Before this default existed, the conventional external alias was market-mcp.
  if (providers.market === undefined && Object.hasOwn(servers, "market-mcp")) return settings;
  if (
    isRecord(moex.priorities) &&
    Array.isArray(moex.priorities.quotes) &&
    moex.priorities.quotes.length === 0 &&
    Array.isArray(moex.priorities.priceHistory) &&
    moex.priorities.priceHistory.length === 0
  )
    return settings;
  const compiled = runtime.compiled ?? isCompiledBun(import.meta.url, process.versions.bun);
  const entry = runtime.entry ?? fileURLToPath(new URL("../../cli/main.js", import.meta.url));
  const server = {
    command: runtime.execPath ?? process.execPath,
    args: [...(compiled ? [] : [entry]), BUILTIN_MOEX_FLAG],
    enabled: true,
    timeoutMs: 30000,
    toolTimeoutMs: 60000,
    allow: ["find_instrument", "get_quote", "get_candles"],
  };
  return {
    ...settings,
    moex: { ...moex, providers: { ...providers, market: BUILTIN_MOEX_SERVER } },
    mcpServers: {
      ...servers,
      ...(!Object.hasOwn(servers, BUILTIN_MOEX_SERVER) ? { [BUILTIN_MOEX_SERVER]: server } : {}),
    },
  };
}
