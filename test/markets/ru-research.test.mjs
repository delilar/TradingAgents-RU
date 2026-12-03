// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { ruResearchTool } from "../../dist/markets/ru/research.js";

const now = () => new Date("2026-12-03T12:00:00Z");
const ctx = () => ({ signal: new AbortController().signal });
const ok = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
const card = {
  uid: "uid",
  assetUid: "asset",
  ticker: "SBER",
  name: "Sber fixture",
  classCode: "TQBR",
  currency: "rub",
  lot: 10,
  isin: "fixture-isin",
  instrumentType: "share",
};
function fixture(extra = {}) {
  const calls = [];
  const tool = ruResearchTool({
    tinvestServer: "broker",
    marketServer: "public",
    now,
    caller: {
      call: async (server, tool, args, signal) => {
        calls.push({ server, tool, args, signal });
        if (extra[tool]) return extra[tool](server, args);
        if (tool === "find_instrument") return ok({ items: [card], truncated: false });
        if (tool === "get_instrument") return ok(card);
        throw new Error("unsupported fixture operation");
      },
    },
  });
  return { tool, calls };
}
test("instrument card retains identifiers and unknown eligibility instead of granting trading rights", async () => {
  const f = fixture();
  const r = await f.tool.run({ operation: "instrument", symbol: "MOEX:SBER" }, ctx());
  assert.equal(r.payload.instrument.identifiers.uid, "uid");
  assert.equal(r.payload.instrument.currency, "RUB");
  assert.equal(r.payload.instrument.lot, 10);
  assert.equal(r.payload.data.short_eligible, null);
  assert.equal(r.payload.as_of, null);
  assert.equal(r.payload.retrieved_at, now().toISOString());
});
test("fundamental snapshot is not presented as dated IFRS/RAS statements or guessed monetary scales", async () => {
  const f = fixture({
    get_asset_fundamentals: (_server, args) => {
      assert.deepEqual(args, { assetUids: ["asset"] });
      return ok([{ assetUid: "asset", revenueTtm: 100, roe: 12 }]);
    },
  });
  const r = await f.tool.run({ operation: "fundamentals", symbol: "MOEX:SBER" }, ctx());
  assert.equal(r.payload.accounting_standard, null);
  assert.equal(r.payload.period_end, null);
  assert.equal(r.payload.as_of, null);
  assert.match(JSON.stringify(r.payload), /revenueTtm/);
  assert.match(JSON.stringify(r.payload.warnings), /TTM|MRQ|IFRS|RAS/);
});
test("dividend zero placeholders stay unknown, explicit real dates/currency survive, inclusive window is forwarded", async () => {
  const f = fixture({
    get_dividends: (_server, args) => {
      assert.equal(args.instrumentId, "uid");
      assert.match(args.from, /2026-11-30T21:00/);
      return ok([
        { dividendNet: 0, yieldPercent: 0, currency: "rub", recordDate: "2026-12-02T00:00:00+03:00" },
      ]);
    },
  });
  const r = await f.tool.run(
    { operation: "dividends", symbol: "MOEX:SBER", from: "2026-12-01", to: "2026-12-02" },
    ctx(),
  );
  assert.equal(r.payload.data.items[0].amount_per_security, null);
  assert.equal(r.payload.data.items[0].currency, "RUB");
  assert.ok(r.payload.data.items[0].record_date);
  assert.equal(r.payload.data.items[0].yield_percent, null);
});
test("catalogue coverage gaps can use Market instrument lookup without treating a missing quote as coverage", async () => {
  const f = fixture({
    find_instrument: (server) =>
      server === "broker"
        ? ok({ items: [], truncated: false })
        : ok({
            data: [{ ticker: "SBER", secid: "SBER", kind: "share", board: "TQBR", currency: "RUB", lot: 10 }],
            source: "moex",
            as_of: "2026-12-02T12:00:00Z",
            stale: true,
          }),
  });
  const r = await f.tool.run({ operation: "instrument", symbol: "MOEX:SBER" }, ctx());
  assert.match(r.payload.source, /public/);
  assert.equal(r.payload.instrument.identifiers.uid, null);
  assert.match(JSON.stringify(r.payload.warnings), /Earlier configured/);
});
test("no news, missing server, bad dates, ambiguous listings and cancellation never fabricate reports", async () => {
  const f = fixture();
  const r = await f.tool.run({ operation: "news", symbol: "MOEX:SBER" }, ctx());
  assert.equal(r.payload.supported, false);
  assert.equal(r.payload.data, null);
  assert.equal(f.calls.length, 0);
  await assert.rejects(
    ruResearchTool().run({ operation: "fundamentals", symbol: "MOEX:SBER" }, ctx()),
    (e) => e.kind === "not_configured",
  );
  await assert.rejects(
    f.tool.run({ operation: "dividends", symbol: "MOEX:SBER", from: "2026-02-30" }, ctx()),
    (e) => e.kind === "invalid",
  );
  await assert.rejects(
    f.tool.run({ operation: "instrument", symbol: "AAPL" }, ctx()),
    (e) => e.kind === "unsupported",
  );
  await assert.rejects(
    f.tool.run({ operation: "instrument", symbol: "MOEX:SBER" }, { signal: AbortSignal.abort() }),
    { name: "AbortError" },
  );
});
