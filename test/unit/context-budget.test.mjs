import assert from "node:assert/strict";
import test from "node:test";
import { estimateTokens, fitRequestToWindow, requestChars } from "../../dist/agents/budget.js";

test("large tool overhead reduces output reserve while preserving a usable answer", () => {
  const messages = [{ role: "user", text: "Check the company" }];
  const system = "x".repeat(46_000);
  const fitted = fitRequestToWindow(32_768, system, messages, [], 8192);
  assert.ok(fitted);
  assert.ok(fitted.output >= 1024 && fitted.output < 8192);
  assert.ok(estimateTokens(requestChars(system, messages, []), fitted.output) <= 32_768);
  assert.equal(messages[0].text, "Check the company");
});

test("fitting keeps requested output and honors both input limit and minimum answer room", () => {
  assert.equal(fitRequestToWindow(32_768, "short", [], [], 8192).output, 8192);
  assert.equal(fitRequestToWindow(32_768, "x".repeat(62_000), [], [], 8192), undefined);
  assert.equal(
    fitRequestToWindow(32_768, "x".repeat(46_000), [], [], 8192, undefined, {}, 20_000),
    undefined,
  );
});

test("eligible history is elided before reducing output and the newest result remains intact", () => {
  const result = (id) => ({ name: "quote", callId: id, evidence: id, output: "a".repeat(10_000) });
  const messages = [
    { role: "tool", results: [result("e1")] },
    { role: "assistant", parts: [{ type: "text", text: "continuing" }] },
    { role: "tool", results: [result("e2")] },
  ];
  const fitted = fitRequestToWindow(32_768, "x".repeat(30_000), messages, [], 8192);
  assert.equal(fitted.output, 8192);
  assert.ok(fitted.elided);
  assert.equal(messages[0].results[0].elided, true);
  assert.equal(messages[2].results[0].output.length, 10_000);
});
