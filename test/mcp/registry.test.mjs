// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { mcpTools, toolName } from "../../dist/mcp/registry.js";
import { ToolRegistry } from "../../dist/tools/registry.js";
import { inputSchema } from "../../dist/tools/tool.js";

const SANDBOX = { mode: "sandbox" };
const SCHEMA = {
  type: "object",
  properties: { symbol: { type: "string", description: "a ticker" }, limit: { type: "integer", minimum: 1 } },
  required: ["symbol"],
};

const info = (name, extra = {}) => ({
  name,
  description: `  ${name}, as the stub server tells it  `,
  inputSchema: SCHEMA,
  ...extra,
});

/** A caller that answers `answer` (a value, or a function of the call) and remembers every call. */
function callerOf(answer) {
  const calls = [];
  return {
    calls,
    call: async (...args) => {
      calls.push(args);
      return typeof answer === "function" ? answer(...args) : answer;
    },
  };
}

const byName = (tools, name) => tools.find((tool) => tool.name === toolName("srv", name));
const text = (value) => ({ content: [{ type: "text", text: value }] });
const call = (name) => ({ callId: "c1", name, args: { symbol: "SBER" } });

test("a tool is named for its server and itself, as the agents' pattern allows", () => {
  assert.equal(toolName("MOEX", "get_candles"), "moex_get_candles");
  assert.equal(toolName("alor-data", "quote.v2"), "alor_data_quote_v2");
  assert.equal(toolName("srv", "a--b__c"), "srv_a_b_c");
  assert.equal(toolName("srv", ""), "srv");
  // A leading digit gets a letter in front (the agents' pattern starts with one).
  assert.equal(toolName("1c", "get"), "t1c_get");
  assert.equal(toolName("srv", "2fast"), "srv_2fast");
  // Cyrillic is not a tool name's character: what is left of the name is what there is.
  assert.equal(toolName("моекс", "get_candles"), "get_candles");
  assert.equal(toolName("Инвест", "Свечи"), "");
  assert.equal(toolName("", ""), "");
  // A name too long keeps its start and a hash of its whole: stable, and two that differ only late stay apart.
  const long = toolName("srv", "x".repeat(100));
  assert.equal(long.length, 64);
  assert.equal(long, toolName("srv", "x".repeat(100)));
  const a = toolName("srv", `${"y".repeat(70)}a`);
  const b = toolName("srv", `${"y".repeat(70)}b`);
  assert.notEqual(a, b);
  for (const name of [
    long,
    a,
    b,
    toolName("MOEX", "get_candles"),
    toolName("1c", "get"),
    toolName("srv", ""),
  ]) {
    assert.match(name, /^[a-z][a-z0-9_]*$/);
    assert.ok(name.length <= 64, name);
  }
});

test("what the policy refuses is not a tool, and is listed with its reason", () => {
  const { tools, blocked } = mcpTools(
    "moex",
    [info("get_candles"), info("place_order"), info("create_note"), info("sandbox_post_order")],
    callerOf({}),
    { mode: "research" },
  );
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["moex_get_candles"],
  );
  assert.deepEqual(
    blocked.map(({ tool, name }) => [tool, name]),
    [
      ["place_order", "moex_place_order"],
      ["create_note", "moex_create_note"],
      ["sandbox_post_order", "moex_sandbox_post_order"],
    ],
  );
  for (const { tool, reason } of blocked) assert.ok(reason.includes(tool), reason);
  // A refused tool does not take its name from an allowed one.
  const denied = mcpTools("srv", [info("Quote.V2"), info("quote_v2")], callerOf({}), {
    mode: "research",
    deny: ["Quote.V2"],
  });
  assert.deepEqual(
    denied.tools.map((tool) => tool.name),
    ["srv_quote_v2"],
  );
  assert.deepEqual(denied.blocked, [
    { tool: "Quote.V2", name: "srv_quote_v2", reason: "Quote.V2 is denied by the policy's pattern Quote.V2" },
  ]);
});

test("two tools whose names come out the same: the first keeps the name, the others are listed", () => {
  const { tools, blocked } = mcpTools(
    "srv",
    [info("quote.v2"), info("quote-v2"), info("QUOTE_V2"), info("quote_v3")],
    callerOf({}),
    SANDBOX,
  );
  assert.deepEqual(
    tools.map((tool) => tool.name),
    ["srv_quote_v2", "srv_quote_v3"],
  );
  assert.deepEqual(
    blocked.map(({ tool }) => tool),
    ["quote-v2", "QUOTE_V2"],
  );
  for (const { name, reason } of blocked) {
    assert.equal(name, "srv_quote_v2");
    assert.match(reason, /another tool of srv is already named srv_quote_v2/);
  }
});

test("a name with nothing left once written as a tool name is listed, not registered", () => {
  const { tools, blocked } = mcpTools("Инвест", [info("Свечи")], callerOf({}), SANDBOX);
  assert.deepEqual(tools, []);
  assert.deepEqual(
    blocked.map(({ tool, name }) => [tool, name]),
    [["Свечи", ""]],
  );
  assert.match(blocked[0].reason, /nothing is left/);
});

test("the server's JSON Schema becomes the tool's input schema, or a free object when it cannot", () => {
  const schemas = {
    simple: SCHEMA,
    refDefs: {
      type: "object",
      properties: { a: { $ref: "#/$defs/A" }, many: { type: "array", items: { $ref: "#/$defs/A" } } },
      $defs: { A: { type: "object", properties: { k: { type: "boolean" } }, required: ["k"] } },
    },
    oneOfInside: { type: "object", properties: { x: { oneOf: [{ type: "string" }, { type: "number" }] } } },
    noProperties: { type: "object" },
    noType: {},
    anything: true,
    stringTop: { type: "string" },
    oneOfTop: {
      oneOf: [
        { type: "object", properties: { a: { type: "string" } } },
        { type: "object", properties: { b: { type: "number" } } },
      ],
    },
    notASchema: "the server sent prose",
  };
  const { tools, blocked } = mcpTools(
    "srv",
    Object.entries(schemas).map(([name, inputSchema]) => ({ name, inputSchema })),
    callerOf({}),
    SANDBOX,
  );
  assert.deepEqual(blocked, []);
  assert.equal(tools.length, Object.keys(schemas).length);
  for (const tool of tools) {
    const schema = inputSchema(tool);
    assert.equal(schema.type, "object", tool.name);
  }
  // A converted schema keeps what the server said, and refuses what it refuses.
  const simple = byName(tools, "simple");
  const spec = inputSchema(simple);
  assert.deepEqual(spec.required, ["symbol"]);
  assert.equal(spec.properties.symbol.description, "a ticker");
  assert.equal(spec.properties.limit.minimum, 1);
  assert.deepEqual(simple.input.safeParse({ symbol: "SBER", limit: 2 }).data, { symbol: "SBER", limit: 2 });
  assert.equal(simple.input.safeParse({ limit: 2 }).success, false);
  assert.equal(simple.input.safeParse({ symbol: "SBER", limit: 0 }).success, false);
  // What the schema does not forbid goes through to the server, which validates it itself.
  const extra = simple.input.safeParse({ symbol: "SBER", other: [1, { x: 2 }] });
  assert.equal(extra.success, true);
  assert.deepEqual(extra.data, { symbol: "SBER", other: [1, { x: 2 }] });
  const refDefs = byName(tools, "refDefs").input;
  assert.equal(refDefs.safeParse({ a: { k: true }, many: [{ k: false }] }).success, true);
  assert.equal(refDefs.safeParse({ a: { k: "yes" } }).success, false);
  assert.equal(byName(tools, "oneOfInside").input.safeParse({ x: 3 }).success, true);
  assert.equal(byName(tools, "oneOfInside").input.safeParse({ x: null }).success, false);
  // What cannot be an object of arguments takes any object at all.
  for (const name of ["noType", "anything", "stringTop", "oneOfTop", "notASchema"]) {
    const free = byName(tools, name).input;
    assert.deepEqual(free.safeParse({ whatever: [1, { x: 2 }] }).data, { whatever: [1, { x: 2 }] }, name);
  }
});

test("the tools register with the agents' ToolRegistry and reach the model as specs", () => {
  const { tools } = mcpTools("moex", [info("get_candles"), info("place_order")], callerOf({}), SANDBOX);
  const registry = new ToolRegistry(tools);
  assert.deepEqual(
    registry.list().map((tool) => tool.name),
    ["moex_get_candles"],
  );
  assert.equal(registry.kindOf("moex_get_candles"), "data");
  assert.equal(registry.kindOf("moex_place_order"), undefined);
  const [spec] = registry.specs(["moex_get_candles"]);
  assert.equal(spec.name, "moex_get_candles");
  assert.equal(spec.description, "[mcp: moex] get_candles, as the stub server tells it");
  assert.equal(spec.inputSchema.type, "object");
  assert.deepEqual(spec.inputSchema.required, ["symbol"]);
  assert.equal(registry.parallelSafe([call("moex_get_candles")]), true);
  // A tool with no description of its own is described by its name.
  assert.match(
    mcpTools("moex", [info("echo", { description: undefined })], callerOf({}), SANDBOX).tools[0].description,
    /^\[mcp: moex\] echo$/,
  );
});

test("a call reaches the server with the model's arguments and comes back with its provenance", async () => {
  const caller = callerOf(text('{"close": 301.5, "note": "hi"}'));
  const { tools } = mcpTools("moex", [info("get_candles")], caller, SANDBOX);
  const registry = new ToolRegistry(tools);
  const signal = new AbortController().signal;
  const outcome = await registry.execute(
    { ...call("moex_get_candles"), args: { symbol: "SBER", extra: 1 } },
    new Set(["moex_get_candles"]),
    { signal },
  );
  assert.equal(outcome.failure, undefined);
  assert.equal(outcome.truncated, false);
  assert.equal(outcome.source, "mcp:moex/get_candles");
  assert.match(
    outcome.output,
    /^moex_get_candles SBER 1\nsource: mcp:moex\/get_candles\nclose: 301\.5\nnote: hi$/,
  );
  // The server's own name for the tool, the arguments as the model gave them, and the run's cancellation.
  assert.deepEqual(caller.calls, [["moex", "get_candles", { symbol: "SBER", extra: 1 }, signal]]);
  const answer = await tools[0].run({ symbol: "SBER" }, { signal });
  assert.deepEqual(answer.provenance, { source: "mcp:moex/get_candles" });
  assert.deepEqual(answer.payload, { close: 301.5, note: "hi" });
});

test("arguments the server's schema refuses never reach the server", async () => {
  const caller = callerOf(text("ok"));
  const { tools } = mcpTools("moex", [info("get_candles")], caller, SANDBOX);
  const outcome = await new ToolRegistry(tools).execute(
    { ...call("moex_get_candles"), args: { symbol: 5 } },
    new Set(["moex_get_candles"]),
    { signal: new AbortController().signal },
  );
  assert.equal(outcome.failure, "invalid_arguments");
  assert.match(outcome.output, /The arguments do not fit moex_get_candles/);
  assert.equal(caller.calls.length, 0);
});

test("a result is read as the MCP spec writes it", async () => {
  const run = async (result) => {
    const { tools } = mcpTools("moex", [info("echo")], callerOf(result), SANDBOX);
    return tools[0].run({ symbol: "SBER" }, { signal: new AbortController().signal });
  };
  // Structured content is the payload when there is any.
  const structured = await run({
    content: [{ type: "text", text: '{"a":1}' }],
    structuredContent: { a: 1, b: [1, 2] },
  });
  assert.deepEqual(structured, { payload: { a: 1, b: [1, 2] }, provenance: { source: "mcp:moex/echo" } });
  assert.deepEqual((await run({ structuredContent: [] })).payload, []);
  // One text that is JSON is the value it writes; one that is not is kept as text; several are a list.
  assert.deepEqual((await run(text("[1, 2]"))).payload, [1, 2]);
  assert.deepEqual((await run(text("hello"))).payload, { text: "hello" });
  assert.deepEqual(
    (
      await run({
        content: [
          { type: "text", text: "a" },
          { type: "text", text: "b" },
        ],
      })
    ).payload,
    { text: ["a", "b"] },
  );
  // What the model cannot read is counted in the notes, and no content is said.
  const image = { type: "image", data: "AAAA", mimeType: "image/png" };
  const withImage = await run({
    content: [image, { type: "text", text: "chart" }, { type: "resource", resource: { uri: "file:///a" } }],
  });
  assert.deepEqual(withImage.payload, { text: "chart" });
  assert.deepEqual(withImage.provenance.notes, ["2 content item(s) not shown as text: image, resource"]);
  const none = await run({ content: [] });
  assert.deepEqual(none.payload, {});
  assert.deepEqual(none.provenance.notes, ["the tool returned no content"]);
  // A result that is not the spec's shape is the payload as it came.
  assert.deepEqual((await run("raw")).payload, "raw");
});

test("a failure the server reports reaches the model with the server's tool named", async () => {
  const failed = { content: [{ type: "text", text: "no such symbol" }], isError: true };
  await assert.rejects(
    mcpTools("moex", [info("echo")], callerOf(failed), SANDBOX).tools[0].run(
      {},
      { signal: new AbortController().signal },
    ),
    /^Error: moex\/echo: no such symbol$/,
  );
  const { tools } = mcpTools("moex", [info("echo")], callerOf(failed), SANDBOX);
  const outcome = await new ToolRegistry(tools).execute(call("moex_echo"), new Set(["moex_echo"]), {
    signal: new AbortController().signal,
  });
  assert.equal(outcome.failure, "failed");
  assert.equal(outcome.output, "moex_echo failed: moex/echo: no such symbol");
  assert.equal(
    (
      await new ToolRegistry(
        mcpTools("moex", [info("echo")], callerOf({ isError: true }), SANDBOX).tools,
      ).execute(call("moex_echo"), new Set(["moex_echo"]), { signal: new AbortController().signal })
    ).output,
    "moex_echo failed: moex/echo: the tool failed without a message",
  );
});

test("a cancelled call stops waiting, and the server is given the run's cancellation", async () => {
  const controller = new AbortController();
  const seen = [];
  const caller = {
    call: (_server, _tool, _args, signal) => {
      seen.push(signal);
      return new Promise(() => {});
    },
  };
  const registry = new ToolRegistry(mcpTools("moex", [info("echo")], caller, SANDBOX).tools);
  const allowed = new Set(["moex_echo"]);
  const running = registry.execute(call("moex_echo"), allowed, { signal: controller.signal });
  controller.abort();
  assert.equal((await running).failure, "cancelled");
  assert.deepEqual(seen, [controller.signal]);
  // A run cancelled before it starts is answered without calling the server.
  const early = await registry.execute(call("moex_echo"), allowed, { signal: AbortSignal.abort() });
  assert.equal(early.failure, "cancelled");
  assert.equal(seen.length, 1);
});

test("a list of records is a table, a record its fields, text as it came, all within the room", async () => {
  const candles = [
    { date: "2026-01-02", close: 301.5 },
    { date: "2026-01-03", close: 302, note: "x" },
  ];
  const record = {
    symbol: "SBER",
    meta: { exchange: "MOEX", board: "TQBR" },
    closes: [1, 2, 3],
    tags: ["a", "b"],
    empty: [],
    nothing: {},
    when: null,
    list: [1, { a: 2 }],
  };
  const caller = callerOf((_server, tool) =>
    tool === "candles" ? { structuredContent: candles } : text(JSON.stringify(record)),
  );
  const { tools } = mcpTools("moex", [info("candles"), info("record"), info("story")], caller, SANDBOX);
  const registry = new ToolRegistry(tools);
  const allowed = new Set(tools.map((tool) => tool.name));
  const context = { signal: new AbortController().signal };
  const table = await registry.execute(call("moex_candles"), allowed, context);
  assert.equal(
    table.output.split("\n").slice(2).join("\n"),
    "date,close,note\n2026-01-02,301.5,\n2026-01-03,302,x",
  );
  const fields = await registry.execute(call("moex_record"), allowed, context);
  assert.equal(
    fields.output.split("\n").slice(2).join("\n"),
    [
      "symbol: SBER",
      "meta:",
      "  exchange: MOEX",
      "  board: TQBR",
      "closes: [1,2,3]",
      "tags:",
      "- a",
      "- b",
      "empty: []",
      "nothing: {}",
      "when: none",
      "list:",
      "- 1",
      '- {"a":2}',
    ].join("\n"),
  );
  const story = callerOf(text("line one\nline two"));
  const prose = await new ToolRegistry(mcpTools("moex", [info("story")], story, SANDBOX).tools).execute(
    call("moex_story"),
    new Set(["moex_story"]),
    context,
  );
  assert.equal(prose.output.split("\n").slice(2).join("\n"), "text:\n  line one\n  line two");
  // A long list keeps its newest rows within the budget and says how many are not shown.
  const many = callerOf({ structuredContent: Array.from({ length: 300 }, (_, i) => ({ i, v: i * 1.5 })) });
  const page = await new ToolRegistry(mcpTools("moex", [info("many")], many, SANDBOX).tools).execute(
    call("moex_many"),
    new Set(["moex_many"]),
    context,
    600,
  );
  assert.equal(page.truncated, false);
  assert.ok(page.chars <= 600, String(page.chars));
  assert.match(page.output, /\ni,v\n0,0\n1,1.5\n/);
  assert.match(page.output, /\n\(\d+ of 301 shown\)$/);
  // A long text in one field fills the room rather than being left out whole.
  const [tool] = mcpTools("moex", [info("long")], callerOf(text("x".repeat(500))), SANDBOX).tools;
  const lines = tool.render({ text: "x".repeat(500) }, { room: 60 });
  assert.equal(lines.length, 1);
  assert.ok(lines[0].length <= 60, lines[0]);
  assert.ok(lines[0].endsWith("…"));
  // Nothing is rendered past the room, whatever the payload.
  for (const [payload, room] of [
    [record, 120],
    [candles, 60],
    ["a\nb\nc\nd", 60],
    [[], 50],
    [{}, 50],
    [null, 50],
  ]) {
    const written = tool.render(payload, { room });
    assert.ok(
      written.join("\n").length <= room,
      `${JSON.stringify(payload)} in ${room}: ${written.join("\\n").length}`,
    );
  }
  // Numbers read better on one line than one line each.
  assert.deepEqual(tool.render({ a: [1], b: [2] }, { id: "e7", room: 1000 }), ["a: [1]", "b: [2]"]);
  // A list too long for the room keeps its first rows and says how many are not shown.
  const tags = Array.from({ length: 10 }, () => "a");
  assert.deepEqual(tool.render({ tags }, { room: 30 }), ["tags:", "- a", "(2 of 11 shown)"]);
  assert.deepEqual(tool.render({ tags }, { room: 1000 }), ["tags:", ...tags.map(() => "- a")]);
  assert.deepEqual(tool.render(null, { room: 50 }), ["value: none"]);
});
