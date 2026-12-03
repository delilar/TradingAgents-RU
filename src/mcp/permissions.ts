// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * What an MCP server's tool does to an account (ТЗ §13), and whether a mode lets the model be offered it (ТЗ §14):
 * a read tool reads, a write tool changes what the server keeps, a trade tool places or acts on real orders. The
 * decision is made here, from what the server says of the tool and from its name, before the model sees the tool;
 * the model never gets to judge it.
 */

import type { McpToolInfo } from "./registry.js";

export type ToolClass = "read" | "write" | "trade";

/** The modes of ТЗ §13 this version has; research and portfolio read, sandbox also runs sandbox tools. Live trading is not implemented, so it is not a mode. */
export type McpMode = "research" | "portfolio" | "sandbox";

/** `allow`, when given, is the whitelist of the names a mode may offer; `deny` wins over it and over the mode. */
export type McpPolicy = { mode: McpMode; allow?: readonly string[]; deny?: readonly string[] };

/** A name the server marks as running against a sandbox account, not a real one. */
const SANDBOX = /^sandbox_/i;

/** Verbs that read: a name starting with one reads whatever else it says (get_orders, get_buy_signals). */
const READS = new Set([
  "get",
  "list",
  "read",
  "search",
  "find",
  "fetch",
  "query",
  "describe",
  "lookup",
  "calc",
  "calculate",
  "check",
  "is",
  "has",
]);

/** Verbs that trade whatever they name: buy, sell_all, cancel, execute. */
const TRADING = new Set(["buy", "sell", "cancel", "execute", "place", "submit", "amend", "replace"]);

/** Verbs that change what a server keeps (create_note, delete_file, set_alarm); with a traded thing they trade (post_order). */
const WRITES = new Set([
  "create",
  "delete",
  "update",
  "set",
  "write",
  "send",
  "remove",
  "post",
  "put",
  "patch",
  "add",
  "new",
  "insert",
  "edit",
  "modify",
  "open",
  "close",
]);

const ACTS = new Set([...TRADING, ...WRITES]);

/** What is traded, singular; named with a verb that acts, the name trades (post_order, close_position). */
const TRADED = new Set(["order", "trade", "deal", "bid", "offer", "position"]);

/**
 * What a tool does. Known mutation names cannot be made readable by a server hint; a sandbox tool writes
 * to a sandbox account. Explicit mutation hints also prevent unknown tools from being treated as reads.
 * The name's words decide otherwise: a name that only names what is traded (order_book,
 * positions, orders_history) reads, since reading orders is not trading them, and no heuristic can be sure; a
 * server that wants better should say so in its annotations.
 */
export function classifyTool(info: McpToolInfo): ToolClass {
  const { name, annotations } = info;
  if (SANDBOX.test(name)) return "write";
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const [first] = words;
  // What is traded, plural or not.
  const traded = words.some((word) => TRADED.has(word.replace(/s$/, "")));
  const writesHint = annotations?.readOnlyHint === false || annotations?.destructiveHint === true;
  if (first && READS.has(first)) return writesHint ? "write" : "read";
  if (words.some((word) => TRADING.has(word))) return "trade";
  // A traded thing alone ("order", "trade") is the verb to a trader; the plural alone ("positions") is what is read.
  const acted = words.some((word) => ACTS.has(word));
  if (traded && (acted || (words.length === 1 && first !== undefined && TRADED.has(first)))) {
    return "trade";
  }
  if (words.some((word) => WRITES.has(word)) || writesHint) return "write";
  return "read";
}

/**
 * Whether `policy` lets the model be offered `info`: `deny` wins over everything, `allow` when given is a
 * whitelist, and then the class decides: read tools always, write tools only in the sandbox mode and only
 * those the server marks as sandbox tools, trade tools in no mode of this version.
 */
export function isAllowed(
  info: McpToolInfo,
  policy: McpPolicy,
): { ok: true } | { ok: false; reason: string } {
  const { name } = info;
  const denied = matched(name, policy.deny);
  if (denied) return { ok: false, reason: `${name} is denied by the policy's pattern ${denied}` };
  if (policy.allow && !matched(name, policy.allow)) {
    return { ok: false, reason: `${name} is not named by the policy's allow list` };
  }
  const what = classifyTool(info);
  if (what === "read") return { ok: true };
  if (what === "trade") {
    return { ok: false, reason: `${name} places or acts on orders, and no mode of this version trades` };
  }
  if (policy.mode === "sandbox" && SANDBOX.test(name)) return { ok: true };
  return {
    ok: false,
    reason: `${name} writes, and mode ${policy.mode} runs ${policy.mode === "sandbox" ? "only the sandbox_ tools that write" : "no tool that writes"}`,
  };
}

/** The first of `patterns` that names `name`: the name itself, or with `*` for any run of characters. */
function matched(name: string, patterns: readonly string[] | undefined): string | undefined {
  return patterns?.find((pattern) =>
    new RegExp(
      `^${pattern
        .split("*")
        .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        .join(".*")}$`,
      "i",
    ).test(name),
  );
}
