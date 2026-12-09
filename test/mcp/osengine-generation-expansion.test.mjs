import assert from "node:assert/strict";
import test from "node:test";
import {
  declarationCSharp,
  declarationSchema,
  declarationSignals,
  expandedModels,
} from "../../dist/integrations/osengine/declarative-strategy.js";
import { analyzeGeneratedSource, generationInput } from "../../dist/integrations/osengine/generation.js";
import { generatedRobotSource } from "../../dist/integrations/osengine/generation-template.js";

const bars = Array.from({ length: 180 }, (_, i) => {
  const close = 100 + Math.sin(i / 7) * 12 + i * 0.03;
  return { close, high: close + 1, low: close - 1, volume: 100 + (i % 9) * 30 };
});
test("expanded declarations are causal for signals, filters and stops", () => {
  for (const signal of expandedModels) {
    const d = { signal, filters: ["adx_trend", "volume"], atr_stop: true };
    const full = declarationSignals(d, bars, 5, 15);
    assert.deepEqual(declarationSignals(d, bars.slice(0, 120), 5, 15), full.slice(0, 120));
    assert.ok(full.every((s) => ["warmup", "enter", "exit", "hold"].includes(s)));
  }
});
test("all expanded models integrate with generation and exact source review", () => {
  for (const model of expandedModels) {
    assert.equal(
      generationInput.parse({
        model,
        hypothesis: "Test a preregistered completed candle hypothesis",
        compile: false,
      }).model,
      model,
    );
    const name = "TA_Gen_0123456789abcdef";
    const source = generatedRobotSource(name, model);
    assert.equal(analyzeGeneratedSource(source, name, model).passed, true);
    assert.equal(analyzeGeneratedSource(source + " malicious", name, model).passed, false);
  }
});
test("arbitrary code and unsupported topology rejected before generation", () => {
  assert.throws(() => declarationSchema.parse({ signal: "ema_cross", code: "evil" }));
  assert.throws(() => declarationSchema.parse({ signal: "ema_cross", topology: "pairs" }));
  assert.throws(() => declarationCSharp("Injected class {}", { signal: "ema_cross" }));
  assert.throws(() => declarationSchema.parse({ signal: "ema_cross", filters: ["volume", "volume"] }));
});
test("volume filter refuses missing market volume", () =>
  assert.throws(() =>
    declarationSignals(
      { signal: "ema_cross", filters: ["volume"] },
      bars.map(({ volume, ...b }) => b),
      5,
      15,
    ),
  ));
test("different signal families react to oscillating completed data", () => {
  for (const signal of expandedModels) {
    const fixture = bars.map((b, i) => (i === 90 ? { ...b, close: 40, low: 39, high: 41 } : b));
    const outcomes = declarationSignals({ signal }, fixture, 10, 30);
    assert.ok(outcomes.includes("exit"), signal);
    assert.ok(outcomes.includes("enter"), signal);
  }
});
