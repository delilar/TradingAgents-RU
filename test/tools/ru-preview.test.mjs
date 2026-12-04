// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { renderRuResearch } from "../../dist/markets/ru/presentation.js";
import { EvidenceStore } from "../../dist/tools/evidence-store.js";
import { previewOf } from "../../dist/tools/preview.js";
import { ToolRegistry } from "../../dist/tools/registry.js";

const payload = {
  operation: "instrument",
  symbol: "MOEX:SBER",
  source: "mcp:moex-public/find_instrument",
  supported: true,
  instrument: {
    symbol: "MOEX:SBER",
    name: "Сбербанк",
    currency: "RUB",
    lot: 10,
    identifiers: { board: "TQBR", isin: "RU0009029540", uid: null },
  },
  data: { trading_status: "normal", short_eligible: null },
  retrieved_at: "2026-12-04T09:00:00Z",
  as_of: null,
};

test("pretty JSON fallback never presents empty braces as a research result", () => {
  assert.equal(previewOf(payload, { text: JSON.stringify(payload, null, 2), year: 2026 }), undefined);
});

test("bounded research rendering supplies a readable three-line instrument card and source", () => {
  const rows = renderRuResearch(payload, { room: 650, id: "e1" });
  assert.ok(rows.join("\n").length < 750);
  const preview = previewOf(payload, { text: rows.join("\n"), summary: "MOEX:SBER: instrument", year: 2026 });
  const text = preview.rows.flat().join("\n");
  for (const field of ["MOEX:SBER", "Сбербанк", "TQBR", "RUB", "lot 10", "RU0009029540", "mcp:moex-public"])
    assert.ok(text.includes(field), `missing ${field}`);
  assert.doesNotMatch(text, /^\s*[{}]\s*$/m);
});

test("long research data is bounded and retains an evidence reference rather than empty card output", () => {
  const big = {
    ...payload,
    data: { metrics: Array.from({ length: 100 }, (_, i) => ({ metric: `metric${i}`, value: i })) },
  };
  const rendered = renderRuResearch(big, { room: 650, id: "e1" }).join("\n");
  assert.match(rendered, /MOEX:SBER/);
  assert.match(rendered, /e1/);
  assert.ok(rendered.length < 750);
  assert.equal(big.data.metrics.length, 100);
});

test("research card respects tiny body budgets without changing the stored data", () => {
  for (const room of [0, 8, 30, 120, 650]) {
    const rows = renderRuResearch(payload, { room, id: "e1" });
    assert.ok(rows.join("\n").length <= room);
  }
  assert.equal(payload.instrument.name, "Сбербанк");
});

test("ToolRegistry keeps a complete research payload while presenting compact rows", async () => {
  const tool = {
    name: "ru_preview_fixture",
    kind: "data",
    parallelSafe: true,
    input: z.object({}),
    output: z.unknown(),
    render: renderRuResearch,
    run: async () => ({ payload, provenance: { source: payload.source }, summary: "MOEX:SBER: instrument" }),
  };
  const registry = new ToolRegistry([tool]);
  const evidence = new EvidenceStore();
  const signal = new AbortController().signal;
  const result = await registry.execute({ callId: "c1", name: tool.name, args: {} }, new Set([tool.name]), {
    signal,
    evidence: evidence.scope("t1", "r1", 1, signal),
  });
  assert.equal(result.failure, undefined);
  assert.match(result.output, /trading_status/);
  assert.match(result.preview.rows.flat().join(" "), /MOEX:SBER.*Сбербанк/);
  assert.equal(payload.data.short_eligible, null);
  assert.equal(payload.instrument.identifiers.isin, "RU0009029540");
  assert.deepEqual(evidence.get(result.evidence).payload, payload);
});
