// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { mcpServiceFromSettings } from "../../dist/mcp/service.js";
import { MOCK, ROOT, SILENT_ARGS } from "./helpers/servers.mjs";

const config = (extra = {}) => ({ command: process.execPath, args: [MOCK], timeoutMs: 5000, ...extra });
const service = (servers, options) =>
  mcpServiceFromSettings({ mcpServers: servers }, process.env, ROOT, options);

test("no MCP field leaves the original application setup unchanged", () => {
  assert.equal(mcpServiceFromSettings({}, process.env, ROOT), undefined);
});

test("discovery, deny policy, native adapter caller and disable apply to existing wrappers", async () => {
  const mcp = service({ market: config({ deny: ["add"] }) });
  try {
    await mcp.start();
    assert.equal(mcp.control.states()[0].status, "ready");
    assert.ok(mcp.tools().some((t) => t.name === "market_echo"));
    assert.ok(!mcp.tools().some((t) => t.name === "market_add"));
    assert.ok(!mcp.tools().some((t) => t.name === "market_place_order"));
    await assert.rejects(mcp.caller.call("market", "add", { a: 1, b: 2 }), /denied/);
    await assert.rejects(mcp.caller.call("market", "place_order", {}), /no mode/);
    await assert.rejects(mcp.caller.call("market", "not_discovered", {}), /not available/);
    const wrapper = mcp.tools().find((t) => t.name === "market_echo");
    const answer = await mcp.caller.call("market", "echo", { text: "SBER" });
    assert.equal(answer.content[0].text, "SBER");
    await mcp.control.setEnabled("market", false);
    assert.deepEqual(mcp.tools(), []);
    await assert.rejects(
      wrapper.run({ text: "SBER" }, { signal: new AbortController().signal }),
      /not available|not ready/,
    );
    await mcp.control.setEnabled("market", true);
    assert.ok(mcp.tools().some((t) => t.name === "market_echo"));
    await mcp.control.reconnect("market");
    assert.equal(mcp.control.states()[0].status, "ready");
    await mcp.close();
    await assert.rejects(
      wrapper.run({ text: "SBER" }, { signal: new AbortController().signal }),
      /not available|not ready/,
    );
  } finally {
    await mcp.close();
  }
});

test("failed and malformed servers leave independent servers usable", async () => {
  const mcp = service({
    good: config(),
    failed: config({ env: { MOCK_CRASH: "1" } }),
    bad: { transport: "http" },
  });
  try {
    await mcp.start();
    assert.equal(mcp.control.states().find((s) => s.name === "good").status, "ready");
    assert.equal(mcp.control.states().find((s) => s.name === "failed").status, "error");
    assert.equal(mcp.control.states().find((s) => s.name === "bad").status, "error");
    assert.match(mcp.summary(), /^1 of 3 ready/);
  } finally {
    await mcp.close();
  }
});

test("startup budget is bounded and closing cancels a server still initializing", async () => {
  const mcp = service({ slow: config({ args: SILENT_ARGS, timeoutMs: 30000 }) }, { startBudgetMs: 30 });
  const began = Date.now();
  await mcp.start();
  assert.ok(Date.now() - began < 3000);
  await mcp.close();
  assert.deepEqual(mcp.tools(), []);
});

test("cross-server normalized name collisions cannot duplicate registry keys", async () => {
  const mcp = service({ "a-b": config(), a_b: config() });
  try {
    await mcp.start();
    const names = mcp.tools().map((t) => t.name);
    assert.equal(new Set(names).size, names.length);
    assert.ok(mcp.control.toolsOf("a-b").some((row) => row.tool === "echo" && !row.blocked));
    assert.match(
      mcp.control.toolsOf("a_b").find((row) => row.tool === "echo").blocked,
      /already registered for a-b/,
    );
  } finally {
    await mcp.close();
  }
});

test("an explicit empty allow list offers and calls no tools", async () => {
  const mcp = service({ market: config({ allow: [] }) });
  try {
    await mcp.start();
    assert.equal(mcp.control.states()[0].status, "ready");
    assert.deepEqual(mcp.tools(), []);
    await assert.rejects(mcp.caller.call("market", "echo", { text: "SBER" }), /allow list/);
  } finally {
    await mcp.close();
  }
});

test("a healthy server is discovered independently of a peer still initializing", async () => {
  const mcp = service(
    { good: config(), slow: config({ args: SILENT_ARGS, timeoutMs: 30000 }) },
    { startBudgetMs: 4000 },
  );
  const began = Date.now();
  try {
    await mcp.start();
    assert.ok(Date.now() - began < 8000);
    assert.equal(mcp.control.states().find((s) => s.name === "slow").status, "connecting");
    assert.ok(mcp.tools().some((t) => t.name === "good_echo"));
    const result = await mcp.caller.call("good", "echo", { text: "ok" });
    assert.equal(result.content[0].text, "ok");
  } finally {
    await mcp.close();
  }
});
