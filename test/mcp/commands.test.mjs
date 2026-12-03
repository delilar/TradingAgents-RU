// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import { COMMANDS } from "../../dist/cli/commands.js";
import { listMarkdown } from "../../dist/cli/list.js";

const mcp = COMMANDS.find((command) => command.name === "mcp");
const help = COMMANDS.find((command) => command.name === "help");
const status = COMMANDS.find((command) => command.name === "status");

/** Lets a command's awaited action finish: it runs on after `run` has returned. */
const settled = () => new Promise((resolve) => setImmediate(resolve));

/** A context that records what a command says and does; `control` is its McpControl, when it has one. */
function fakeContext(control, info = {}) {
  const said = { lists: [], lines: [], notices: [] };
  const context = {
    info: { version: "1.2.3", model: "m", provider: "p", data: "d", tauricKey: false, sync: "off", ...info },
    say: (lines) => said.lines.push(lines),
    list: (list) => said.lists.push(list),
    notice: (level, text) => said.notices.push({ level, text }),
    flow: () => assert.fail("/mcp opens no flow"),
    answer: () => undefined,
    copy: () => ({}),
    exit: () => {},
    transcript: () => "",
    report: () => undefined,
    setup: () => {},
    newSession: () => {},
    resume: () => {},
    mcp: control,
  };
  return { context, said };
}

/** Four servers, one in each state a person can act on. */
const STATES = [
  { name: "t-invest", status: "ready", transport: "stdio", tools: 3 },
  { name: "moex-algopack", status: "disabled", transport: "http", tools: 0 },
  {
    name: "t-invest-bad",
    status: "error",
    transport: "stdio",
    tools: 0,
    error: 'MCP server "t-invest-bad": TINKOFF_API_TOKEN is not set',
    missingEnv: ["TINKOFF_API_TOKEN"],
  },
  { name: "slow", status: "connecting", transport: "http", tools: 0 },
];

/** The tools of the ready and the disabled server, as the tool bridge names them. */
const TOOLS = {
  "t-invest": [
    { tool: "get_candles", name: "t_invest_get_candles" },
    { tool: "find_instrument", name: "t_invest_find_instrument" },
    {
      tool: "place_order",
      name: "t_invest_place_order",
      blocked: "place_order is denied by the policy's pattern place_order",
    },
  ],
  "moex-algopack": [{ tool: "algopack_data", name: "algopack_data" }],
};

/**
 * An McpControl over the standard servers (or `states`) and tools, doing what the manager does to them;
 * `calls` records what it was asked. `reject`: every action rejects, as a broken control would.
 */
function fakeControl({ states = STATES, tools = TOOLS, reject = false } = {}) {
  states = structuredClone(states);
  const calls = [];
  const named = (name) => {
    const state = states.find((candidate) => candidate.name === name);
    assert.ok(state, `the control is asked about ${name}, which is configured`);
    return state;
  };
  return {
    calls,
    mode: () => "research",
    states: () => states,
    toolsOf: (server) => tools[server] ?? [],
    async reconnect(name) {
      calls.push(["reconnect", name]);
      if (reject) throw new Error("boom");
      return named(name);
    },
    async setEnabled(name, enabled) {
      calls.push(["setEnabled", name, enabled]);
      const state = named(name);
      if (reject) throw new Error("boom");
      // A server that failed to resolve from the configuration cannot be started.
      if (enabled && state.missingEnv) {
        throw new Error(`MCP server "${name}" cannot be enabled: ${state.error}`);
      }
      Object.assign(state, enabled ? { status: "ready", tools: 2 } : { status: "disabled", tools: 0 });
    },
  };
}

/** A context over `control` (the standard one by default), with what it said as Markdown lines. */
function setup(control = fakeControl(), info) {
  const { context, said } = fakeContext(control, info);
  return { context, said, control, lines: () => said.lists.flatMap(listMarkdown) };
}

test("/mcp is registered, runs while a turn is under way, and /help lists it", () => {
  assert.ok(mcp, "COMMANDS has mcp");
  assert.equal(mcp.whileRunning, true);
  const { context, lines } = setup();
  help.run(context, "");
  assert.ok(lines().includes(`- /mcp: ${mcp.summary}`));
});

test("/status reads live MCP state and falls back to the session's line without a control", () => {
  const withLine = setup(fakeControl(), { mcp: "1 of 4 ready, 3 tools" });
  status.run(withLine.context, "");
  assert.ok(withLine.lines().includes("- mcp: 1 of 4 ready, 2 tools allowed"));
  const fallback = fakeContext(undefined, { mcp: "saved line" });
  status.run(fallback.context, "");
  assert.ok(fallback.said.lists.flatMap(listMarkdown).includes("- mcp: saved line"));
  const without = fakeContext(undefined);
  status.run(without.context, "");
  assert.equal(
    without.said.lists.flatMap(listMarkdown).some((line) => line.startsWith("- mcp:")),
    false,
  );
});

test("/mcp: the subcommands and the servers in a few words", () => {
  const { context, said, lines } = setup();
  mcp.run(context, "");
  assert.equal(said.notices.length, 0);
  assert.deepEqual(lines(), [
    "- /mcp status: every server: its state, transport, tools and errors, and the mode",
    "- /mcp tools [server]: each tool as the agents name it, and why one is not offered",
    "- /mcp reconnect <server>: connect a server again",
    "- /mcp enable <server>: start a server, or keep it in the session",
    "- /mcp disable <server>: close a server and keep it out of the session",
    "",
    "- servers: 1 of 4 ready, 2 tools allowed",
  ]);
});

test("/mcp status: the mode, then every server's name, state, tools, transport, error and missing variables", () => {
  const { context, said, lines } = setup();
  mcp.run(context, "status");
  assert.equal(said.notices.length, 0);
  assert.deepEqual(lines(), [
    "- mode: research",
    "- servers: 1 of 4 ready, 2 tools allowed",
    "",
    "- t-invest: ready, 3 tools, stdio",
    "- moex-algopack: disabled, 0 tools, http",
    '- t-invest-bad: error, 0 tools, stdio (MCP server "t-invest-bad": TINKOFF_API_TOKEN is not set; needs TINKOFF_API_TOKEN set in the environment)',
    "- slow: connecting, 0 tools, http",
  ]);
  // What keeps a server from working is its row's warning, drawn as one.
  const rows = said.lists[0].sections.at(-1).rows;
  assert.deepEqual(
    rows.map((row) => row.warn),
    [
      undefined,
      undefined,
      'MCP server "t-invest-bad": TINKOFF_API_TOKEN is not set; needs TINKOFF_API_TOKEN set in the environment',
      undefined,
    ],
  );
});

test("/mcp tools: every server's tools as the agents name them, the server's own name when it differs, and why one is blocked", () => {
  const { context, lines } = setup();
  mcp.run(context, "tools");
  assert.deepEqual(lines(), [
    "**t-invest**",
    "",
    "- t_invest_get_candles: → get_candles",
    "- t_invest_find_instrument: → find_instrument",
    "- t_invest_place_order: → place_order (place_order is denied by the policy's pattern place_order)",
    "",
    "**moex-algopack**",
    "",
    "- algopack_data",
    "",
    "**t-invest-bad**",
    "",
    "",
    "no tools (error)",
    "",
    "**slow**",
    "",
    "",
    "no tools (connecting)",
  ]);
});

test("/mcp tools <server>: that server's tools, its name in any case; an unknown server is a notice", () => {
  const one = setup();
  mcp.run(one.context, "tools t-invest");
  assert.deepEqual(one.lines(), [
    "**t-invest**",
    "",
    "- t_invest_get_candles: → get_candles",
    "- t_invest_find_instrument: → find_instrument",
    "- t_invest_place_order: → place_order (place_order is denied by the policy's pattern place_order)",
  ]);
  mcp.run(one.context, "tools  T-INVEST");
  assert.equal(one.lines().length, 10);

  const none = setup();
  mcp.run(none.context, "tools nope");
  assert.deepEqual(none.said.lists, []);
  assert.deepEqual(none.said.notices, [
    { level: "warn", text: "No MCP server named nope: /mcp status lists them." },
  ]);
});

test("/mcp reconnect <server>: awaits reconnect, then says what the server came to", async () => {
  const { context, said, control } = setup();
  mcp.run(context, "reconnect t-invest");
  await settled();
  assert.deepEqual(control.calls, [["reconnect", "t-invest"]]);
  assert.deepEqual(said.lines, [
    ["t-invest reconnected, 3 tools discovered. Use /new, /resume or /model to refresh the session's tools."],
  ]);
  assert.deepEqual(said.notices, []);

  // A server that fails again: its error, as an error notice.
  const broken = setup();
  mcp.run(broken.context, "reconnect t-invest-bad");
  await settled();
  assert.deepEqual(broken.control.calls, [["reconnect", "t-invest-bad"]]);
  assert.deepEqual(broken.said.lines, []);
  assert.deepEqual(broken.said.notices, [
    {
      level: "error",
      text: 't-invest-bad did not reconnect: MCP server "t-invest-bad": TINKOFF_API_TOKEN is not set.',
    },
  ]);

  // A disabled server is not connected again: the way to start it is named.
  const off = setup();
  mcp.run(off.context, "reconnect moex-algopack");
  await settled();
  assert.deepEqual(off.said.notices, [
    { level: "warn", text: "moex-algopack is disabled: /mcp enable moex-algopack starts it." },
  ]);

  // A control that rejects (it is not meant to) is said, not left to end the process.
  const rejected = setup(fakeControl({ reject: true }));
  mcp.run(rejected.context, "reconnect t-invest");
  await settled();
  assert.deepEqual(rejected.said.notices, [{ level: "error", text: "t-invest did not reconnect: boom." }]);
});

test("/mcp enable|disable <server>: awaits setEnabled, then says what the server came to", async () => {
  const on = setup();
  mcp.run(on.context, "enable moex-algopack");
  await settled();
  assert.deepEqual(on.control.calls, [["setEnabled", "moex-algopack", true]]);
  assert.deepEqual(on.said.lines, [
    [
      "moex-algopack enabled for this app session, 2 tools discovered. Use /new, /resume or /model to refresh the session's tools.",
    ],
  ]);
  assert.deepEqual(on.said.notices, []);

  const off = setup();
  mcp.run(off.context, "disable t-invest");
  await settled();
  assert.deepEqual(off.control.calls, [["setEnabled", "t-invest", false]]);
  assert.deepEqual(off.said.lines, [["t-invest disabled for this app session."]]);
  assert.deepEqual(off.said.notices, []);

  // A server that cannot be enabled (it is not in the configuration): the rejection is said.
  const refused = setup();
  mcp.run(refused.context, "enable t-invest-bad");
  await settled();
  assert.deepEqual(refused.said.lines, []);
  assert.deepEqual(refused.said.notices, [
    {
      level: "error",
      text: 't-invest-bad did not start: MCP server "t-invest-bad" cannot be enabled: MCP server "t-invest-bad": TINKOFF_API_TOKEN is not set.',
    },
  ]);
});

test("/mcp: a missing server, an unknown subcommand and an unknown server are notices with a way forward", () => {
  for (const sub of ["reconnect", "enable", "disable"]) {
    const { context, said, control } = setup();
    mcp.run(context, sub);
    assert.deepEqual(said.notices, [{ level: "warn", text: `Usage: /mcp ${sub} <server>` }], sub);
    assert.deepEqual(control.calls, [], sub);
  }
  const unknown = setup();
  mcp.run(unknown.context, "frobnicate t-invest");
  assert.deepEqual(unknown.said.notices, [
    { level: "warn", text: "frobnicate is not an /mcp subcommand; /mcp lists them." },
  ]);
  const unnamed = setup();
  mcp.run(unnamed.context, "enable nope");
  assert.deepEqual(unnamed.said.notices, [
    { level: "warn", text: "No MCP server named nope: /mcp status lists them." },
  ]);
  assert.deepEqual(unnamed.control.calls, []);
});

test("/mcp without an McpControl: every form says no server is configured and where to name them", async () => {
  for (const args of [
    "",
    "status",
    "tools",
    "tools t-invest",
    "reconnect t-invest",
    "enable t-invest",
    "frobnicate",
  ]) {
    const { context, said } = fakeContext(undefined);
    mcp.run(context, args);
    await settled();
    assert.deepEqual(said.lists, [], args);
    assert.deepEqual(said.lines, [], args);
    assert.equal(said.notices.length, 1, args);
    assert.equal(said.notices[0].level, "warn", args);
    assert.match(
      said.notices[0].text,
      /^No MCP servers are configured: name them under "mcpServers" in .*config\.json; config\/mcp\.example\.json shows how\.$/,
    );
  }
});

test("/mcp rejects extra arguments before taking any action and trims surrounding whitespace", async () => {
  for (const args of [
    "status t-invest",
    "tools t-invest extra",
    "enable t-invest extra",
    "disable t-invest extra",
    "reconnect t-invest extra",
  ]) {
    const { context, said, control } = setup();
    mcp.run(context, args);
    await settled();
    assert.equal(said.notices.length, 1, args);
    assert.match(said.notices[0].text, /^Usage: \/mcp /, args);
    assert.deepEqual(control.calls, [], args);
  }
  const trimmed = setup();
  mcp.run(trimmed.context, "  reconnect\tT-INVEST  ");
  await settled();
  assert.deepEqual(trimmed.control.calls, [["reconnect", "t-invest"]]);
});

test("server names differing in case select the exact name, while ambiguous case fails safely", async () => {
  const control = fakeControl({
    states: [
      { name: "market", status: "ready", transport: "stdio", tools: 1 },
      { name: "MARKET", status: "ready", transport: "stdio", tools: 1 },
    ],
  });
  const { context, said } = setup(control);
  mcp.run(context, "disable MARKET");
  await settled();
  assert.deepEqual(control.calls, [["setEnabled", "MARKET", false]]);
  assert.equal(control.states()[0].status, "ready");
  mcp.run(context, "disable Market");
  await settled();
  assert.equal(control.calls.length, 1);
  assert.match(said.notices.at(-1).text, /More than one MCP server matches/);
});

test("/status reflects disabled servers immediately, without stale session info", async () => {
  const { context, control, lines } = setup(undefined, { mcp: "stale" });
  await control.setEnabled("t-invest", false);
  status.run(context, "");
  assert.ok(lines().includes("- mcp: 0 of 4 ready, 0 tools allowed"));
});
