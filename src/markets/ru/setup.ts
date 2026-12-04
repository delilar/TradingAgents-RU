// SPDX-License-Identifier: Apache-2.0

import type { McpService } from "../../mcp/service.js";
import type { MoexConfiguration } from "../moex/configuration.js";
import type { RuResearchOptions } from "./capabilities.js";

export function setupRuResearch(
  config: MoexConfiguration,
  service?: Pick<McpService, "control" | "caller">,
): RuResearchOptions {
  const availableTools: Record<string, string[]> = {};
  if (!service) return { availableTools };
  const ready = new Set(
    service.control
      .states()
      .filter((state) => state.status === "ready")
      .map((state) => state.name),
  );
  const tinvestServer =
    config.providers.tinvest && ready.has(config.providers.tinvest) ? config.providers.tinvest : undefined;
  const marketServer =
    config.providers.market && ready.has(config.providers.market) ? config.providers.market : undefined;
  for (const name of new Set([tinvestServer, marketServer].filter((name): name is string => Boolean(name))))
    availableTools[name] = service.control
      .toolsOf(name)
      .filter((tool) => !tool.blocked)
      .map((tool) => tool.tool);
  return {
    ...(tinvestServer || marketServer ? { caller: service.caller } : {}),
    ...(tinvestServer ? { tinvestServer } : {}),
    ...(marketServer ? { marketServer } : {}),
    availableTools,
  };
}
