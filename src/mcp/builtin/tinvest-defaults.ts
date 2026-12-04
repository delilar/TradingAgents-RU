// SPDX-License-Identifier: Apache-2.0
/** In-memory native T-Invest setup; credentials never become persistent config fields. */
import { fileURLToPath } from "node:url";
import { isRecord } from "../../config/json.js";
import { type BuiltinRuntime, isCompiledBun } from "./defaults.js";

export const BUILTIN_TINVEST_SERVER = "t-invest";
export const BUILTIN_TINVEST_FLAG = "--internal-tinvest-mcp";
export const TINVEST_READ_TOOLS = [
  "find_instrument",
  "get_instrument",
  "get_last_prices",
  "get_candles",
  "get_trading_schedules",
  "get_asset_fundamentals",
  "get_dividends",
  "get_forecasts",
] as const;

export function withBuiltinTinvest<
  T extends { moex?: unknown; mcpServers?: unknown; tinvestSetup?: unknown },
>(settings: T, token?: string, runtime: BuiltinRuntime = {}): T & { moex?: unknown; mcpServers?: unknown } {
  const credential = token?.trim();
  if (!credential || /[\r\n]/.test(credential)) return settings;
  if (settings.tinvestSetup === "public") return settings;
  if (settings.moex !== undefined && !isRecord(settings.moex)) return settings;
  if (settings.mcpServers !== undefined && !isRecord(settings.mcpServers)) return settings;
  const moex = isRecord(settings.moex) ? settings.moex : {};
  if (moex.builtin !== undefined && moex.builtin !== true) return settings;
  if (moex.providers !== undefined && !isRecord(moex.providers)) return settings;
  const providers = isRecord(moex.providers) ? moex.providers : {};
  if (providers.tinvest !== undefined && providers.tinvest !== BUILTIN_TINVEST_SERVER) return settings;
  if (providers.tinvest === undefined && moex.server !== undefined && moex.server !== BUILTIN_TINVEST_SERVER)
    return settings;
  const servers = isRecord(settings.mcpServers) ? settings.mcpServers : {};
  if (Object.hasOwn(servers, BUILTIN_TINVEST_SERVER)) return settings;
  if (
    isRecord(moex.priorities) &&
    Array.isArray(moex.priorities.quotes) &&
    !moex.priorities.quotes.length &&
    Array.isArray(moex.priorities.priceHistory) &&
    !moex.priorities.priceHistory.length
  )
    return settings;
  const compiled = runtime.compiled ?? isCompiledBun(import.meta.url, process.versions.bun);
  const entry = runtime.entry ?? fileURLToPath(new URL("../../cli/main.js", import.meta.url));
  return {
    ...settings,
    moex: { ...moex, providers: { ...providers, tinvest: BUILTIN_TINVEST_SERVER } },
    mcpServers: {
      ...servers,
      [BUILTIN_TINVEST_SERVER]: {
        command: runtime.execPath ?? process.execPath,
        args: [...(compiled ? [] : [entry]), BUILTIN_TINVEST_FLAG],
        env: { TINKOFF_API_TOKEN: credential, TINKOFF_ALLOW_TRADING: "false" },
        enabled: true,
        timeoutMs: 30000,
        toolTimeoutMs: 60000,
        allow: [...TINVEST_READ_TOOLS],
        deny: ["place_order", "cancel_order", "sandbox_*"],
      },
    },
  };
}
