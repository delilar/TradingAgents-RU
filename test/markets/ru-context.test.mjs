// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { ruContextTool } from "../../dist/markets/ru/context.js";

const context = () => ({ signal: new AbortController().signal });
const fixture = (reply, extra = {}) => {
  const calls = [];
  const tool = ruContextTool({
    financeServer: "macro",
    algopackServer: "micro",
    now: () => new Date("2026-12-03T12:00:00Z"),
    caller: {
      call: async (...args) => {
        calls.push(args);
        return reply;
      },
    },
    ...extra,
  });
  return { tool, calls };
};
const answer = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });

test("FastMCP structured string wrapper keeps parsed rows and aggregation header", async () => {
  const body = 'SBER · строк всего: 300, показано: 50 · источник: кэш\n```json\n[{"vol":123}]\n```';
  const f = fixture({ structuredContent: { result: body }, content: [{ type: "text", text: body }] });
  const r = await f.tool.run(
    {
      operation: "microstructure",
      ticker: "SBER",
      dataset: "tradestats",
      from: "2026-12-01",
      to: "2026-12-02",
      limit: 30,
    },
    context(),
  );
  assert.deepEqual(r.payload.data, [{ vol: 123 }]);
  assert.match(r.payload.source_header, /300, показано: 50/);
  assert.match(r.payload.source_header, /кэш/);
});
test("macro observations retain actual units and source date instead of retrieval time", async () => {
  const f = fixture(
    answer({ latest: 12.5, latest_date: "2026-12-01", series: [{ date: "2026-12-01", value: 12.5 }] }),
  );
  const r = await f.tool.run({ operation: "key_rate", limit: 30 }, context());
  assert.equal(f.calls[0][0], "macro");
  assert.equal(f.calls[0][1], "cbr_key_rate");
  assert.equal(r.payload.unit, "percent per year");
  assert.equal(r.payload.observed_date, "2026-12-01");
  assert.equal(r.payload.as_of, null);
  assert.equal(r.payload.retrieved_at, "2026-12-03T12:00:00.000Z");
});
test("FX arguments require actual period and preserve zero observations without inventing values", async () => {
  const f = fixture(answer({ latest: 0, latest_date: "2026-12-01", series: [] }));
  await assert.rejects(
    f.tool.run({ operation: "currency", currency: "USD", limit: 2 }, context()),
    /requires/,
  );
  const r = await f.tool.run(
    { operation: "currency", currency: "USD", from: "2026-11-01", to: "2026-12-01", limit: 2 },
    context(),
  );
  assert.equal(r.payload.data.latest, 0);
  assert.equal(r.payload.unit, "RUB per 1 USD");
  assert.equal(f.calls[0][2].first_date, "2026-11-01");
});
test("AlgoPack JSON fence retains truncation header and unknown units", async () => {
  const f = fixture({
    content: [
      {
        type: "text",
        text: '📊 SBER · tradestats · строк всего: 300, показано: 50 (1 час)\n```json\n[{"vol":123}]\n```',
      },
    ],
  });
  const r = await f.tool.run(
    {
      operation: "microstructure",
      ticker: "SBER",
      dataset: "tradestats",
      from: "2026-12-01",
      to: "2026-12-02",
      limit: 30,
    },
    context(),
  );
  assert.equal(f.calls[0][1], "get_tradestats");
  assert.equal(f.calls[0][2].format, "json");
  assert.equal(r.payload.data[0].vol, 123);
  assert.equal(r.payload.unit, null);
  assert.match(r.payload.source_header, /300/);
});
test("subscription denial, unknown format, absent server and cancellation never become fake data", async () => {
  const paid = fixture({ content: [{ type: "text", text: "❗ Subscription required" }] });
  await assert.rejects(
    paid.tool.run({ operation: "metrics_catalog", limit: 30 }, context()),
    (e) => e.kind === "not_configured",
  );
  await assert.rejects(
    fixture({ content: [{ type: "text", text: "not JSON" }] }).tool.run(
      { operation: "key_rate", limit: 30 },
      context(),
    ),
    (e) => e.kind === "unavailable",
  );
  await assert.rejects(
    ruContextTool().run({ operation: "key_rate", limit: 30 }, context()),
    (e) => e.kind === "not_configured",
  );
  const stopped = context();
  stopped.signal = AbortSignal.abort();
  const f = fixture(answer({}));
  await assert.rejects(f.tool.run({ operation: "key_rate", limit: 30 }, stopped), { name: "AbortError" });
  assert.equal(f.calls.length, 0);
});
