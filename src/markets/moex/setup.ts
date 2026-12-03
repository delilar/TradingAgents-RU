// SPDX-License-Identifier: Apache-2.0
/** Bind configured provider aliases to discovered MCP servers without bypassing their caller policy. */
import type { DataProvider } from "../../data/capabilities.js";
import type { McpService } from "../../mcp/service.js";
import type { MoexConfiguration, MoexProviderId } from "./configuration.js";
import { marketProvider } from "./providers/market.js";
import { tinvestProvider } from "./providers/tinvest.js";
import type { MoexProviders } from "./routing.js";

export function setupMoexProviders(config: MoexConfiguration, service?: McpService): MoexProviders {
  if (!service) return {};
  // Include failed/connecting configured servers so a fallback can record why the preferred source failed.
  const configured = new Set(
    service.control
      .states()
      .filter((state) => state.status !== "disabled")
      .map((state) => state.name),
  );
  const providers = new Map<MoexProviderId, DataProvider>();
  for (const id of ["tinvest", "market"] as const) {
    const server = config.providers[id];
    if (!server || !configured.has(server)) continue;
    providers.set(
      id,
      id === "tinvest"
        ? tinvestProvider({ caller: service.caller, server })
        : marketProvider({ caller: service.caller, server }),
    );
  }
  const chain = (ids: MoexProviderId[]) =>
    ids.flatMap((id) => {
      const provider = providers.get(id);
      return provider ? [provider] : [];
    });
  return { quotes: chain(config.priorities.quotes), priceHistory: chain(config.priorities.priceHistory) };
}
