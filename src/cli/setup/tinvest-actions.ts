// SPDX-License-Identifier: Apache-2.0

import {
  loadSettings,
  type Paths,
  type Settings,
  saveCredential,
  saveTinvestSetup,
} from "../../config/index.js";
import { isRecord } from "../../config/json.js";
import { validateBuiltinTinvestToken } from "../../mcp/builtin/tinvest.js";
import type { TinvestSetupActions } from "./tinvest-flow.js";

export function needsTinvestSetup(settings: Settings): boolean {
  if (settings.tinvestSetup === "public" || settings.moex?.builtin === false) return false;
  const name = settings.moex?.providers.tinvest;
  if (!name || name !== "t-invest") return false;
  // Explicit external runtime definitions stay under their owner's own connection workflow.
  const configured = isRecord(settings.mcpServers) ? settings.mcpServers[name] : undefined;
  if (
    isRecord(configured) &&
    (!Array.isArray(configured.args) || !configured.args.includes("--internal-tinvest-mcp"))
  )
    return false;
  return true;
}

export function tinvestSetupActions({
  paths,
  say,
  added,
  signal,
}: {
  paths: Paths;
  say(text: string): void;
  added?(key: string): void;
  signal?: AbortSignal;
}): TinvestSetupActions {
  return {
    signal,
    async existing() {
      const settings = await loadSettings(process.env, { paths });
      return {
        ...(settings.tinvestToken ? { token: settings.tinvestToken } : {}),
        ...(settings.tinvestKeyFrom ? { from: settings.tinvestKeyFrom } : {}),
      };
    },
    validate: (token) => validateBuiltinTinvestToken(token, { ...(signal ? { signal } : {}) }),
    async save(token) {
      added?.(token);
      await saveCredential("t-invest", token, paths);
      // A user-entered replacement must take effect in this run even if the parent terminal has an
      // old environment value. Do not edit persistent Windows/environment settings.
      if (process.env.TINKOFF_API_TOKEN !== undefined) process.env.TINKOFF_API_TOKEN = token;
    },
    mark: (status) => saveTinvestSetup(status, paths).then(() => {}),
    say,
  };
}
