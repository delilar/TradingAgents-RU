// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
/**
 * An MCP server's tools as tools of the agents' own registry (ТЗ §5.1, §5.5): each tool the policy allows becomes
 * a data tool named `<server>_<tool>`, checked, recorded and rendered as every tool is, whose run hands the
 * arguments to `caller` and reads the answer back as the MCP spec writes it. Nothing here starts or talks to a
 * server.
 */
import { createHash } from "node:crypto";
import { z } from "zod";
import { isRecord } from "../config/json.js";
import { referenceTo } from "../tools/references.js";
import { inputSchema, type Tool } from "../tools/tool.js";
import { indented, shortened, shownOf } from "../tools/tool-text.js";
import { isAllowed, type McpPolicy } from "./permissions.js";

/** What a server lists for one of its tools; the SDK's `Tool` fits as it is. */
export type McpToolInfo = {
  name: string;
  description?: string;
  inputSchema: unknown;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
};

/** How the tools reach their server; the lifecycle's manager fits as it is. */
export type McpCaller = {
  call(server: string, tool: string, args: unknown, signal?: AbortSignal): Promise<unknown>;
};

/** A tool not offered: `tool` as its server names it, `name` as it would have had, and why. */
export type BlockedTool = { tool: string; name: string; reason: string };

/** The longest name a tool may have: a model provider's limit (OpenAI's). */
const NAME_CHARS = 64;

/** The end of a name too long to keep whole: a hash of all of it, so two such names stay apart. */
const HASH_CHARS = 8;

/**
 * The name a server's tool takes among the agents' tools: `<server>_<tool>` in lower case, every run of
 * characters a tool name cannot hold as one `_`, no more than 64 characters. A longer name keeps its start and
 * ends in a hash of its whole; a name that would start with a digit starts with `t` instead.
 */
export function toolName(server: string, tool: string): string {
  const name = `${server}_${tool}`
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  // The agents' pattern for a tool name starts with a letter.
  const plain = /^[0-9]/.test(name) ? `t${name}` : name;
  if (plain.length <= NAME_CHARS) return plain;
  const hash = createHash("sha256").update(plain).digest("hex").slice(0, HASH_CHARS);
  return `${plain.slice(0, NAME_CHARS - HASH_CHARS - 1)}_${hash}`;
}

/**
 * The tools of `server` the policy allows, ready for a ToolRegistry, and those it does not offer, each with why:
 * refused by the policy, or (the policy allowing it) left without a name of its own.
 */
export function mcpTools(
  server: string,
  infos: readonly McpToolInfo[],
  caller: McpCaller,
  policy: McpPolicy,
): { tools: Tool[]; blocked: BlockedTool[] } {
  const tools: Tool[] = [];
  const blocked: BlockedTool[] = [];
  const taken = new Set<string>();
  for (const info of infos) {
    const name = toolName(server, info.name);
    const verdict = isAllowed(info, policy);
    if (!verdict.ok) {
      blocked.push({ tool: info.name, name, reason: verdict.reason });
      continue;
    }
    // Two tools can read the same once written as a tool name (quote.v2 and quote-v2); the first keeps it.
    if (!name || taken.has(name)) {
      blocked.push({
        tool: info.name,
        name,
        reason: !name
          ? "nothing is left of its name once written as a tool name"
          : `another tool of ${server} is already named ${name}`,
      });
      continue;
    }
    taken.add(name);
    tools.push(mcpTool(server, info, name, caller));
  }
  return { tools, blocked };
}

/** One server tool as a data tool: the server is its source, its answer its payload. */
function mcpTool(server: string, info: McpToolInfo, name: string, caller: McpCaller): Tool {
  const source = `mcp:${server}/${info.name}`;
  return {
    kind: "data",
    name,
    description: `[mcp: ${server}] ${info.description?.trim() || info.name}`,
    input: inputOf(info.inputSchema),
    output: z.unknown(),
    parallelSafe: true,
    render,
    async run(input, context) {
      const answer = await caller.call(server, info.name, input, context.signal);
      const { payload, notes } = read(server, info.name, answer);
      return { payload, provenance: { source, ...(notes.length ? { notes } : {}) } };
    },
  };
}

/**
 * The server's JSON Schema as the schema the registry checks arguments with. What zod cannot convert, or what
 * is not an object of arguments, becomes any object at all: the server validates the arguments itself.
 */
function inputOf(schema: unknown): z.ZodType {
  try {
    const converted = z.fromJSONSchema(schema as Parameters<typeof z.fromJSONSchema>[0]);
    if (inputSchema({ input: converted }).type === "object") return converted;
  } catch {
    // Not a JSON Schema, or one zod cannot write back.
  }
  return z.record(z.string(), z.unknown());
}

type Content = { type?: unknown; text?: unknown };

/**
 * A call's result as the MCP spec writes it. A failure (`isError`) is thrown, naming the server's tool, for the
 * model to read. The structured content is the payload when there is any; else the text, parsed when it is JSON
 * (most servers write JSON as text), as `{ text }` when not, as a list when several. Content the model cannot
 * read (images, audio, resources) is counted in the notes.
 */
function read(server: string, tool: string, result: unknown): { payload: unknown; notes: string[] } {
  if (!isRecord(result)) return { payload: result, notes: [] };
  const content = Array.isArray(result.content) ? (result.content as Content[]) : [];
  const texts = content.flatMap((item) =>
    item?.type === "text" && typeof item.text === "string" ? [item.text] : [],
  );
  if (result.isError) {
    throw new Error(`${server}/${tool}: ${texts.join("\n") || "the tool failed without a message"}`);
  }
  const other = content.filter((item) => item?.type !== "text");
  const structured = result.structuredContent;
  const notes = [
    ...(other.length
      ? [
          `${other.length} content item(s) not shown as text: ${[...new Set(other.map((item) => String(item?.type)))].join(", ")}`,
        ]
      : []),
    ...(!content.length && structured === undefined ? ["the tool returned no content"] : []),
  ];
  if (structured !== undefined) return { payload: structured, notes };
  const [only] = texts;
  if (texts.length === 1 && only !== undefined) {
    try {
      return { payload: JSON.parse(only), notes };
    } catch {
      return { payload: { text: only }, notes };
    }
  }
  return { payload: texts.length ? { text: texts } : {}, notes };
}

/** A record of scalars only: a row of a table. */
function flat(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && Object.values(value).every((item) => !isRecord(item));
}

/** A value as one line: null as none, a compound value as JSON. */
function text(value: unknown): string {
  if (value === null) return "none";
  return isRecord(value) || Array.isArray(value) ? JSON.stringify(value) : String(value);
}

/** A list as a table (a column each, as render.ts writes tables), or when its items are not rows, an item a line. */
function rows(items: readonly unknown[]): string[] {
  if (items.every(flat)) {
    const columns = [...new Set(items.flatMap((item) => Object.keys(item)))];
    return [
      columns.join(","),
      ...items.map((item) =>
        columns.map((column) => (item[column] == null ? "" : text(item[column]))).join(","),
      ),
    ];
  }
  return items.map((item) => `- ${text(item)}`);
}

/** The lines of a payload: a list as rows, a record's fields a line each (what nests indented under its name), text as it came. */
function lines(payload: unknown): string[] {
  if (typeof payload === "string") return payload.split("\n");
  if (Array.isArray(payload)) return payload.length ? rows(payload) : ["value: []"];
  if (!isRecord(payload)) return [`value: ${text(payload)}`];
  return Object.entries(payload).flatMap(([key, value]) => field(key, value));
}

function field(key: string, value: unknown): string[] {
  if (value === undefined) return [];
  if (Array.isArray(value)) {
    if (!value.length) return [`${key}: []`];
    // Numbers read better as one line than one line each.
    if (value.every((item) => typeof item === "number" || typeof item === "boolean")) {
      return [`${key}: ${JSON.stringify(value)}`];
    }
    return [`${key}:`, ...rows(value)];
  }
  if (isRecord(value)) {
    const inner = lines(value);
    return inner.length ? [`${key}:`, ...indented(inner.join("\n")).split("\n")] : [`${key}: {}`];
  }
  if (typeof value === "string" && value.includes("\n")) {
    return [`${key}:`, ...indented(value).split("\n")];
  }
  return [`${key}: ${text(value)}`];
}

/**
 * The payload's lines within `room`, whole and in order, a last line saying how many are not shown and where
 * every one is. A line longer than the room (a long text in one field) is cut where it still leaves room for it.
 */
function render(payload: unknown, { id, room }: { id?: string; room: number }): string[] {
  const all = lines(payload);
  const rest = id ? `; every one is in ${referenceTo(id)}` : "";
  const cap = Math.max(1, room - `(${all.length} of ${all.length} shown${rest})`.length - 2);
  return shownOf(
    all.map((line) => (line.length > cap ? shortened(line, cap) : line)),
    room,
    id ? referenceTo(id) : undefined,
  );
}
