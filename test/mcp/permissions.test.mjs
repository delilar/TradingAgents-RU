// Copyright 2026 Tauric Research
// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import { classifyTool, isAllowed } from "../../dist/mcp/permissions.js";

const tool = (name, annotations) => ({ name, inputSchema: { type: "object" }, annotations });

test("a tool is read, write or trade by what its server says of it, else by the words of its name", () => {
  const table = [
    ["place_order", "trade"],
    ["cancel_order", "trade"],
    ["post_order", "trade"],
    ["create_order", "trade"],
    ["delete_order", "trade"],
    ["close_position", "trade"],
    ["submit_bid", "trade"],
    ["buy", "trade"],
    ["market_buy", "trade"],
    ["sell_all", "trade"],
    ["cancel", "trade"],
    ["execute", "trade"],
    ["trade", "trade"],
    ["order", "trade"],
    ["sandbox_post_order", "write"],
    ["sandbox_delete_everything", "write"],
    ["create_note", "write"],
    ["delete_file", "write"],
    ["update_note", "write"],
    ["set_alarm", "write"],
    ["write_file", "write"],
    ["send_message", "write"],
    ["remove_tag", "write"],
    ["post_tweet", "write"],
    ["put_key", "write"],
    ["patch_doc", "write"],
    ["open_file", "write"],
    ["run_backtest", "read"],
    ["calculate_position_size", "read"],
    ["get_candles", "read"],
    ["get_orders", "read"],
    ["get_buy_signals", "read"],
    ["get_order_book", "read"],
    ["orders_history", "read"],
    ["order_book", "read"],
    ["positions", "read"],
    ["portfolio_positions", "read"],
    ["echo", "read"],
  ];
  for (const [name, expected] of table) assert.equal(classifyTool(tool(name)), expected, name);
  // Server hints cannot authorize mutation names, and explicit mutation hints are respected.
  assert.equal(classifyTool(tool("place_order", { readOnlyHint: true })), "trade");
  assert.equal(classifyTool(tool("get_candles", { readOnlyHint: false, destructiveHint: false })), "write");
  assert.equal(classifyTool(tool("place_order", { destructiveHint: true })), "trade");
});

test("camelCase mutation names and contradictory hints cannot authorize live trading or writes", () => {
  for (const name of [
    "placeOrder",
    "cancelOrder",
    "postOrder",
    "closePosition",
    "marketBuy",
    "submitBid",
    "executeTrade",
  ]) {
    assert.equal(classifyTool(tool(name, { readOnlyHint: true })), "trade", name);
    for (const mode of ["research", "portfolio", "sandbox"]) {
      assert.equal(isAllowed(tool(name, { readOnlyHint: true }), { mode }).ok, false, `${mode}: ${name}`);
    }
  }
  assert.equal(classifyTool(tool("updateNote", { readOnlyHint: true })), "write");
  for (const annotations of [
    { readOnlyHint: false },
    { destructiveHint: true },
    { readOnlyHint: true, destructiveHint: true },
  ]) {
    assert.equal(classifyTool(tool("opaqueOperation", annotations)), "write");
    assert.equal(isAllowed(tool("opaqueOperation", annotations), { mode: "research" }).ok, false);
  }
  for (const name of [
    "get_orders",
    "getOrders",
    "get_buy_signals",
    "getBuySignals",
    "calculatePositionSize",
  ]) {
    assert.equal(isAllowed(tool(name), { mode: "research" }).ok, true, name);
  }
});

test("research and portfolio modes offer read tools only", () => {
  for (const mode of ["research", "portfolio"]) {
    assert.deepEqual(isAllowed(tool("get_candles"), { mode }), { ok: true });
    assert.deepEqual(isAllowed(tool("positions"), { mode }), { ok: true });
    const refused = [tool("create_note"), tool("place_order"), tool("sandbox_post_order")];
    for (const info of refused) {
      const verdict = isAllowed(info, { mode });
      assert.equal(verdict.ok, false, `${mode}: ${info.name}`);
      // The reason names the tool, so the person reading the log knows which one to look at.
      assert.ok(verdict.reason.includes(info.name), verdict.reason);
    }
    assert.match(isAllowed(tool("place_order"), { mode }).reason, /orders/);
    assert.match(isAllowed(tool("create_note"), { mode }).reason, /writes/);
  }
});

test("sandbox mode also runs the tools the server marks as sandbox tools, and still no trade", () => {
  const policy = { mode: "sandbox" };
  assert.deepEqual(isAllowed(tool("get_candles"), policy), { ok: true });
  assert.deepEqual(isAllowed(tool("sandbox_post_order"), policy), { ok: true });
  assert.deepEqual(isAllowed(tool("sandbox_cancel_order"), policy), { ok: true });
  assert.equal(isAllowed(tool("post_order"), policy).ok, false);
  assert.equal(isAllowed(tool("create_note"), policy).ok, false);
});

test("deny wins over allow and over the mode; allow, when given, is a whitelist that unlocks nothing", () => {
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", deny: ["get_candles"] }).ok, false);
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", deny: ["get_*"] }).ok, false);
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", deny: ["*candles*"] }).ok, false);
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", deny: ["GET_CANDLES"] }).ok, false);
  assert.deepEqual(isAllowed(tool("echo"), { mode: "research", deny: ["get_*"] }), { ok: true });
  assert.deepEqual(
    isAllowed(tool("sandbox_post_order"), {
      mode: "sandbox",
      allow: ["sandbox_*"],
      deny: ["sandbox_post_*"],
    }),
    { ok: false, reason: "sandbox_post_order is denied by the policy's pattern sandbox_post_*" },
  );
  assert.deepEqual(isAllowed(tool("get_candles"), { mode: "research", allow: ["get_*"] }), { ok: true });
  assert.equal(isAllowed(tool("echo"), { mode: "research", allow: ["get_*"] }).ok, false);
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", allow: [] }).ok, false);
  // An allow list cannot make a write tool readable.
  assert.equal(isAllowed(tool("create_note"), { mode: "research", allow: ["create_note"] }).ok, false);
  // A pattern is the whole name: a dot is a dot, and "get" is not "get_candles".
  assert.equal(isAllowed(tool("get_candles"), { mode: "research", deny: ["get"] }).ok, true);
  assert.equal(isAllowed(tool("quote.v2"), { mode: "research", deny: ["quote.v2"] }).ok, false);
  assert.equal(isAllowed(tool("quoteXv2"), { mode: "research", deny: ["quote.v2"] }).ok, true);
});

test("a mode this version does not have runs no tool that writes", () => {
  assert.equal(isAllowed(tool("get_candles"), { mode: "live" }).ok, true);
  assert.equal(isAllowed(tool("create_note"), { mode: "live" }).ok, false);
  assert.equal(isAllowed(tool("sandbox_post_order"), { mode: "live" }).ok, false);
});
