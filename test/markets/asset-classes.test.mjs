// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { isInstrumentKey } from "../../dist/data/instrument-key.js";
import { marketProvider } from "../../dist/markets/moex/providers/market.js";
import { backtestTool } from "../../dist/tools/backtest.js";

const envelope = (data) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
test("MOEX-only underscore/contract syntax does not relax foreign instrument keys", () => {
  assert.ok(isInstrumentKey("MOEX:CNYRUB_TOM"));
  assert.ok(isInstrumentKey("future:MOEX:SiZ6"));
  assert.equal(isInstrumentKey("XNAS:A_B"), false);
  assert.equal(isInstrumentKey("MOEX:../x"), false);
});
test("mixed-case futures resolve to their actual SECID and retain point-based prices", async () => {
  const calls = [];
  const provider = marketProvider({
    caller: {
      call: async (_server, tool, args) => {
        calls.push({ tool, args });
        return envelope({
          source: "moex",
          as_of: "2026-12-02T12:00:00Z",
          stale: true,
          data:
            tool === "find_instrument"
              ? [{ ticker: "SiZ6", secid: "SiZ6", board: "RFUD", kind: "future", currency: "RUB", lot: 1 }]
              : {
                  ticker: "SiZ6",
                  board: "RFUD",
                  price: "90000",
                  price_type: "last",
                  currency: "RUB",
                  updated_at: "2026-12-02T12:00:00Z",
                },
        });
      },
    },
  });
  const quote = await provider.capabilities.quotes.quote("future:MOEX:SiZ6");
  assert.equal(calls[1].args.ticker, "SiZ6");
  assert.equal(quote.price_basis, "points");
  assert.equal(quote.instrument.classification.instrument_type, "future");
});
test("bond nominal-percent history and dirty cash quotes are explicitly distinct", async () => {
  const p = marketProvider({
    now: () => new Date("2026-12-03T12:00:00Z"),
    caller: {
      call: async (_s, tool) =>
        envelope({
          source: "moex",
          as_of: "2026-12-02T12:00:00Z",
          stale: true,
          ...(tool === "find_instrument"
            ? {
                data: [
                  { ticker: "BOND", secid: "BOND", board: "TQOB", kind: "bond", currency: "RUB", lot: 1 },
                ],
              }
            : tool === "get_quote"
              ? {
                  data: {
                    ticker: "BOND",
                    board: "TQOB",
                    price: "950",
                    price_pct_of_face: "93",
                    currency: "RUB",
                  },
                }
              : {
                  data: [
                    {
                      time: "2026-12-02",
                      open: "92",
                      high: "94",
                      low: "91",
                      close: "93",
                      volume: 10,
                      complete: true,
                    },
                  ],
                  ticker: "BOND",
                  board: "TQOB",
                  interval: "day",
                  price_unit: "pct_of_face",
                  volume_unit: "securities",
                }),
        }),
    },
  });
  const quote = await p.capabilities.quotes.quote("MOEX:BOND");
  const history = await p.capabilities.priceHistory.daily("MOEX:BOND", {
    from: "2026-12-02",
    to: "2026-12-02",
  });
  assert.match(quote.price_basis, /dirty/);
  assert.equal(history.price_basis, "percent_of_nominal");
});
test("source class and verified lot size cannot be relabelled to force an equity backtest", async () => {
  const series = {
    symbol: "MOEX:BOND",
    instrument_type: "bond",
    lot_size: 10,
    interval: "daily",
    price_basis: "as traded",
    dates: Array.from({ length: 10 }, (_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`),
    opens: Array(10).fill(100),
    closes: Array(10).fill(100),
  };
  const input = {
    series,
    instrument_type: "share",
    strategy: { fast: 1, slow: 2 },
    initial_cash: 10000,
    lot_size: 1,
    commission_bps: 10,
    slippage_bps: 10,
    split_date: "2026-01-07",
  };
  await assert.rejects(backtestTool().run(input, { signal: new AbortController().signal }), /outside/);
  await assert.rejects(
    backtestTool().run(
      { ...input, series: { ...series, instrument_type: "share" } },
      { signal: new AbortController().signal },
    ),
    /lot_size/,
  );
});
