import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { assertMoexSettingsIdentity, readOsDataCandles } from "../../dist/integrations/osengine/osdata.js";
import {
  compareCorporateTotalReturns,
  evaluateCorporateTotalReturn,
  evaluateCorporateTotalReturnPrefix,
} from "../../dist/integrations/osengine/osdata-corporate-ledger.js";
import {
  auditDatedMarketReferences,
  executionResolutionAudit,
  resolveOsDataListing,
} from "../../dist/integrations/osengine/osdata-market-evidence.js";
import { checkOsDataQuality } from "../../dist/integrations/osengine/osdata-quality.js";

// TEST_ONLY fixtures use real security identifiers, with invented event prices and dates.
const identity = {
  exchange: "MOEX",
  engine: "stock",
  market: "shares",
  board: "TQBR",
  ticker: "GAZP",
  isin: "RU0007661625",
};
const H = "a".repeat(64);
const stamp = (day) => `2023-02-${String(day).padStart(2, "0")}T12:00:00+03:00`;
const table = (columns, data) => ({ columns, data });
const fakeIss = async (path) => {
  if (path === "/iss/securities.json")
    return { securities: table(["secid", "isin"], [["GAZP", identity.isin]]) };
  if (path.includes("/candles.json"))
    return { candles: table(["begin", "open", "high", "low", "close", "volume"], []) };
  if (path.includes("/boards/TQBR/securities/"))
    return {
      securities: table(
        ["SECID", "BOARDID", "ISIN", "LOTSIZE", "CURRENCYID"],
        [["GAZP", "TQBR", identity.isin, 10, "RUB"]],
      ),
    };
  return {
    description: table(
      ["name", "value"],
      [
        ["SECID", "GAZP"],
        ["ISIN", identity.isin],
      ],
    ),
    boards: table(
      ["secid", "boardid", "market", "engine"],
      [
        ["GAZP", "TQBR", "shares", "stock"],
        ["GAZP", "SMAL", "shares", "stock"],
        ["GAZP", "TQBR", "bonds", "stock"],
      ],
    ),
  };
};
test("ticker or ISIN resolves exact stock board; current lot is never historical proof", async () => {
  const fromTicker = await resolveOsDataListing("MOEX:GAZP", fakeIss);
  const fromIsin = await resolveOsDataListing(identity.isin, fakeIss);
  assert.deepEqual(fromTicker.identity, identity);
  assert.deepEqual(fromIsin.identity, identity);
  assert.equal(fromTicker.current_reference.lot_size, 10);
  assert.equal(fromTicker.historical_lot_verified, false);
  await assert.rejects(resolveOsDataListing("SBER", fakeIss), /identity mismatch/);
  await assert.rejects(
    resolveOsDataListing("GAZP", async (path) => {
      const x = await fakeIss(path);
      if (x.boards) x.boards.data.push(x.boards.data[0]);
      return x;
    }),
    /ambiguous/,
  );
});
test("replay archived public GAZP reference and exact ISIN search without any market or broker requests", async () => {
  const names = {
    "gazp-reference-probe": "020f6ad80bb50debc474baf55dfdb62880954f8890e14416e77122805a6fbb2b",
    "gazp-card-probe": "324626e3cbd3839f1b0b9be21afbe33ec01c9b3aabb89eb1a8c8475103c1e1b0",
    "gazp-isin-probe": "29c02eb1945f0bac13209ee56092546cebeacf93519b33669830d79ab0d447eb",
    "gazp-isin-search-probe": "28211e17bea0e131197a2411bf13c6dd63a0cf9a922f8ae546653c4822415b35",
  };
  const fixtures = Object.fromEntries(
    await Promise.all(
      Object.entries(names).map(async ([name, hash]) => {
        const raw = await readFile(
          new URL(`../../docs/evidence/osdata-stage4/${name}.json`, import.meta.url),
        );
        assert.equal(createHash("sha256").update(raw).digest("hex"), hash);
        return [name, JSON.parse(raw.toString("utf8"))];
      }),
    ),
  );
  assert.equal(fixtures["gazp-isin-probe"].description.data.length, 0);
  const get = async (path) =>
    path === "/iss/securities.json"
      ? fixtures["gazp-isin-search-probe"]
      : path.includes("/boards/TQBR/")
        ? fixtures["gazp-card-probe"]
        : fixtures["gazp-reference-probe"];
  for (const key of ["GAZP", identity.isin]) {
    const r = await resolveOsDataListing(key, get);
    assert.deepEqual(r.identity, identity);
    assert.equal(r.current_reference.lot_size, 10);
    assert.equal(r.current_reference.currency, "RUB");
    assert.equal(r.historical_lot_verified, false);
  }
});
test("dated references distinguish lot changes, conflicts, missing days and another listing", () => {
  const dates = ["2023-02-01", "2023-02-02"];
  const row = { identity, date: dates[0], shares_per_lot: 10, volume_unit: "LOTS", source_ref: H };
  const next = { ...row, date: dates[1], shares_per_lot: 1, volume_unit: "SHARES" };
  assert.equal(auditDatedMarketReferences(identity, dates, [row]).status, "PARTIAL");
  assert.deepEqual(auditDatedMarketReferences(identity, dates, [row]).missing_dates, [dates[1]]);
  assert.equal(auditDatedMarketReferences(identity, dates, [row, next]).status, "MATCHED");
  assert.equal(
    auditDatedMarketReferences(identity, dates, [row, next, { ...row, shares_per_lot: 100 }]).status,
    "INVALID",
  );
  assert.throws(
    () =>
      auditDatedMarketReferences(identity, dates, [{ ...row, identity: { ...identity, ticker: "MOEX" } }]),
    /listing/,
  );
});
test("standalone preparation may snapshot a short valid interval without lowering tester warmup", () => {
  const bounds = { from: "2024-09-02", to: "2024-09-06" };
  const raw = Array.from({ length: 5 }, (_, i) => `2024090${i + 2},000000,100,110,90,100,1000,0`).join("\n");
  assert.deepEqual(readOsDataCandles(raw, bounds, 1), { first: bounds.from, last: bounds.to, candles: 5 });
  assert.throws(() => readOsDataCandles(raw, bounds), /insufficient coverage/);
  assert.throws(() => readOsDataCandles(raw, bounds, 6), /insufficient coverage/);
});
test("stored OsData set rejects a matching ticker on another board, ETF, bond or index", () => {
  const set = "Set_TA_GAZP_20230101_20231231";
  const valid = `Off%MoexDataServer%\nGAZP~GAZP#stock#shares#TQBR#Акции~Акции#TQBR~False~MOEX~${set}~0.01~10`;
  assert.doesNotThrow(() => assertMoexSettingsIdentity(valid, "GAZP", set));
  for (const bad of [
    valid.replaceAll("TQBR", "SMAL"),
    valid.replaceAll("TQBR", "TQTF"),
    valid.replace("#shares#", "#bonds#"),
    valid.replace("#shares#", "#index#"),
    valid.replace("~MOEX~", "~OTHER~"),
    valid.replace(set, set + "xyz"),
  ])
    assert.throws(() => assertMoexSettingsIdentity(bad, "GAZP", set), /stored listing/);
});
test("intraday coverage and 50-second compatibility remain unknown without book and phase evidence", async () => {
  const q = await checkOsDataQuality(
    { ticker: "GAZP", from: "2023-02-01", to: "2023-02-02", timeframe: "Min30" },
    [],
    undefined,
    fakeIss,
  );
  assert.equal(q.market_metadata.resolution, "MIN30_BAR");
  assert.equal(q.iss_chart.status, "not_covered");
  assert.equal(q.calendar.expected, 2);
  assert.equal(q.market_metadata.historical_lot_verified, false);
  assert.equal(q.corporate_actions.coverage, "partial");
  for (const kind of ["MINUTE_BAR", "SECOND_BAR", "TRADE_TAPE"]) {
    assert.equal(executionResolutionAudit("DAY_BAR", kind, 50000, true, false).status, "UNDETERMINED");
  }
  assert.equal(
    executionResolutionAudit("DAY_BAR", "ORDER_BOOK", 50000, true, true).status,
    "MODELED_BOOK_COMPATIBLE",
  );
  assert.equal(executionResolutionAudit("DAY_BAR", "ORDER_BOOK", 50000, false, true).status, "UNDETERMINED");
});
test("hourly ISS comparison uses complete time keys and does not certify phase history", async () => {
  const bounds = { ticker: "GAZP", from: "2023-02-01", to: "2023-02-02", timeframe: "Hour1" };
  const data = [
    { date: "2023-02-01", time: "100000", prices: [10, 12, 9, 11, 100] },
    { date: "2023-02-01", time: "110000", prices: [11, 13, 9, 12, 200] },
  ];
  const q = await checkOsDataQuality(bounds, data, undefined, async (path, query) => {
    if (!path.includes("/candles.json")) return fakeIss(path);
    assert.equal(query.interval, "60");
    return {
      candles: table(
        ["begin", "open", "high", "low", "close", "volume"],
        query.start === "0"
          ? [
              ["2023-02-01 10:00:00", 10, 12, 9, 11, 100],
              ["2023-02-01 11:00:00", 11, 13, 9, 12, 200],
            ]
          : [],
      ),
    };
  });
  assert.equal(q.iss_chart.status, "matched");
  assert.equal(q.market_metadata.complete_session_phases_verified, false);
  assert.equal(q.market_metadata.bar_availability_verified, false);
});
const split = {
  kind: "SPLIT",
  id: "split",
  available_at: stamp(1),
  effective_at: stamp(3),
  new_shares: 2,
  old_shares: 1,
};
const dividend = {
  kind: "DIVIDEND",
  id: "dv",
  available_at: stamp(1),
  entitlement_at: stamp(4),
  payment_at: stamp(6),
  net_per_share: 3,
};
const consolidation = {
  kind: "CONSOLIDATION",
  id: "consolidation",
  available_at: stamp(1),
  effective_at: stamp(7),
  new_shares: 1,
  old_shares: 2,
};
const fill = { id: "buy", time: stamp(2), quantity: 10, price: 100, fee: 2 };
const sale = { id: "sale", time: stamp(5), quantity: -10, price: 48, fee: 1 };
const from = stamp(1),
  to = stamp(7);
const base = {
  identity,
  from,
  to,
  capital: 2000,
  price_basis: "RAW_UNADJUSTED",
  coverage: { identity, from, to, status: "COMPLETE", source_ref: H },
  events: [split, dividend, consolidation],
  fills: [fill, sale],
  marks: [100, 100, 50, 47, 48, 48, 96].map((price, i) => ({
    time: stamp(i + 1),
    available_at: stamp(i + 1),
    price,
  })),
};
test("split and consolidation conserve exposure; cash dividend earned before sale and moved once", () => {
  const r = evaluateCorporateTotalReturn(base);
  assert.equal(r.status, "COMPUTED");
  assert.deepEqual(
    r.points.map((p) => p.cost_basis),
    [0, 1002, 1002, 1002, 501, 501, 501],
  );
  assert.deepEqual(
    r.points.map((p) => p.fees),
    [0, 2, 2, 2, 3, 3, 3],
  );
  assert.deepEqual(
    r.points.map((p) => p.trade_realized_pnl),
    [0, 0, 0, 0, -22, -22, -22],
  );
  assert.deepEqual(
    r.points.map((p) => p.realized_pnl),
    [0, 0, 0, 0, -22, 38, 38],
  );
  assert.deepEqual(
    r.points.map((p) => p.unrealized_pnl),
    [0, -2, -2, -62, -21, -21, -21],
  );
  for (const p of r.points)
    assert.equal(p.equity, base.capital + p.realized_pnl + p.unrealized_pnl + p.dividend_receivable);
  assert.deepEqual(
    r.points.map((p) => p.shares),
    [0, 10, 20, 20, 10, 10, 5],
  );
  assert.deepEqual(
    r.points.map((p) => p.dividend_receivable),
    [0, 0, 0, 60, 60, 0, 0],
  );
  assert.deepEqual(
    r.points.map((p) => p.cash),
    [2000, 998, 998, 998, 1477, 1537, 1537],
  );
  assert.deepEqual(
    r.points.map((p) => p.equity),
    [2000, 1998, 1998, 1998, 2017, 2017, 2017],
  );
  assert.equal(r.permits_admission, false);
  const { fills, ...common } = base;
  const comparison = compareCorporateTotalReturns({
    ...common,
    strategy_fills: fills,
    benchmark_fills: [fill],
  });
  assert.equal(comparison.status, "COMPUTED");
  assert.ok(Math.abs(comparison.excess_return - (2017 - 2018) / 2000) < 1e-12);
});
test("unknown, wrong-scope, contradictory, fractional and already-adjusted events block total return", () => {
  for (const altered of [
    { price_basis: "ADJUSTED" },
    { coverage: { ...base.coverage, status: "PARTIAL" } },
    { coverage: { ...base.coverage, identity: { ...identity, ticker: "SBER" } } },
    { events: [{ ...dividend, payment_at: null }] },
    { events: [{ ...dividend, net_per_share: null }] },
    { events: [{ ...dividend, available_at: stamp(5) }] },
    { events: [{ ...dividend, payment_at: stamp(3) }] },
    { events: [dividend, { ...dividend }] },
    {
      events: [
        {
          kind: "UNSUPPORTED",
          id: "u",
          available_at: stamp(1),
          effective_at: stamp(3),
          description: "cash in lieu",
        },
      ],
    },
    { events: [{ ...consolidation, old_shares: 3 }], fills: [fill] },
    { events: [{ ...split, effective_at: stamp(2) }] },
    { marks: base.marks.slice(0, -1) },
  ]) {
    const r = evaluateCorporateTotalReturn({ ...base, ...altered });
    assert.notEqual(r.status, "COMPUTED", JSON.stringify(altered));
    assert.equal(r.net_return, null);
  }
});
test("prefix retains original scoped proof; future split/payment/sale cannot alter prior state", () => {
  const result = evaluateCorporateTotalReturnPrefix(base, stamp(4));
  assert.equal(result.status, "COMPUTED");
  assert.deepEqual(result.points, evaluateCorporateTotalReturn(base).points.slice(0, 4));
  assert.equal(result.points.at(-1).dividend_receivable, 60);
  assert.equal(result.points.at(-1).dividend_cash_received, 0);
  assert.equal(
    evaluateCorporateTotalReturnPrefix({ ...base, coverage: { ...base.coverage, to: stamp(5) } }, stamp(4))
      .status,
    "INVALID",
  );
  assert.deepEqual(
    evaluateCorporateTotalReturnPrefix(
      {
        ...base,
        fills: [fill, { ...sale, price: 999 }],
        events: [split, dividend, { ...consolidation, old_shares: 9 }],
      },
      stamp(4),
    ).points,
    result.points,
  );
  const mult = [
    { ...fill, id: "one", quantity: 6, fee: 1, sequence: 1 },
    { ...fill, id: "two", quantity: 4, fee: 1, sequence: 2 },
    sale,
  ];
  assert.deepEqual(
    evaluateCorporateTotalReturn({ ...base, fills: mult }).points,
    evaluateCorporateTotalReturn(base).points,
  );
  assert.equal(
    evaluateCorporateTotalReturn({ ...base, fills: mult.map(({ sequence, ...f }) => f) }).status,
    "PARTIAL",
  );
});
