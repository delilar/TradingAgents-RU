import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { z } from "zod";
import {
  developmentDataAllowed,
  recordDataExposure,
} from "../../dist/integrations/osengine/data-exposure.js";
import {
  guardRussianHistoricalTool,
  guardRussianPriceHistory,
  guardRussianQuotes,
} from "../../dist/integrations/osengine/market-exposure-guard.js";

const date = () => new Date("2030-01-02T00:00:00Z");
const context = { signal: new AbortController().signal };
async function fixture(action) {
  const folder = await mkdtemp(join(tmpdir(), "TEST_ONLY-market-exposure-"));
  try {
    await action(join(folder, "runs"), folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
const window = { from: "2028-02-01", to: "2028-02-29" };
const seal = (runs, instrument = "TEST_SBER") =>
  recordDataExposure(runs, {
    campaign: "TEST_ONLY-final",
    actor: "independent",
    instrument,
    ...window,
    purpose: "SEALED_FINAL",
    evidence: "closed-fixture",
  });

test("normalized price history checks and records exact MOEX windows before calling providers", () =>
  fixture(async (runs, folder) => {
    let calls = 0;
    const history = {
      daily: async () => ++calls,
      dailyPair: async () => ++calls,
      intraday: async () => ++calls,
      referenceRates: async () => ++calls,
    };
    const guarded = guardRussianPriceHistory(history, runs);
    await seal(runs);
    for (const key of ["MOEX:TEST_SBER", "security:MOEX:TEST_SBER"]) {
      await assert.rejects(guarded.daily(key, window), /sealed-period/);
    }
    await assert.rejects(guarded.dailyPair(["MOEX:TEST_GAZP", "MOEX:TEST_SBER"], window), /sealed-period/);
    assert.equal(calls, 0);
    await guarded.daily("XNAS:TEST_SBER", window);
    assert.equal(calls, 1);
    await guarded.daily("MOEX:TEST_SBER", { from: "2028-01-01", to: "2028-01-31" });
    assert.equal(calls, 2);
    const db = new DatabaseSync(join(folder, "experiments.sqlite"), { readOnly: true });
    try {
      const rows = db
        .prepare(
          "SELECT instrument,from_date,to_date,actor FROM arc_data_exposure WHERE purpose='DEVELOPMENT'",
        )
        .all();
      assert.ok(
        rows.some(
          (r) => r.instrument === "TEST_SBER" && r.from_date === "2028-01-01" && r.to_date === "2028-01-31",
        ),
      );
      assert.ok(!rows.some((r) => r.instrument === "XNAS:TEST_SBER"));
    } finally {
      db.close();
    }
    // A later first-use authorization cannot reuse a generic observation.
    await assert.rejects(
      recordDataExposure(runs, {
        campaign: "later",
        actor: "independent",
        instrument: "TEST_SBER",
        from: "2028-01-20",
        to: "2028-01-21",
        purpose: "SEALED_FINAL",
        evidence: "later",
      }),
      /already exposed/,
    );
  }));

test("known direct candle/event tools guard broker-opaque IDs and exact MOEX date ranges", () =>
  fixture(async (runs) => {
    await seal(runs);
    let calls = 0;
    const stub = (name, aliases) =>
      guardRussianHistoricalTool(
        {
          name,
          kind: "data",
          description: "TEST_ONLY",
          input: z.unknown(),
          parallelSafe: true,
          run: async () => {
            calls++;
            return { payload: {}, provenance: { source: "TEST_ONLY" } };
          },
        },
        runs,
        date,
        aliases,
      );
    const moex = stub("moex_public_get_candles"),
      broker = stub("t_invest_get_candles");
    await assert.rejects(
      moex.run({ ticker: "TEST_SBER", date_from: window.from, date_to: window.to }, context),
      /sealed-period/,
    );
    await assert.rejects(
      moex.run({ ticker: "RU0009029540", date_from: window.from, date_to: window.to }, context),
      /sealed-period/,
    );
    await assert.rejects(
      stub("market_mcp_get_candles").run(
        { ticker: "TEST_SBER", date_from: window.from, date_to: window.to },
        context,
      ),
      /sealed-period/,
    );
    await assert.rejects(
      stub("market_mcp_get_payouts").run({ ticker: "TEST_SBER" }, context),
      /Specify date_from and date_to/,
    );
    await assert.rejects(
      stub("custom_provider_get_candles", { market: "custom-provider" }).run(
        { ticker: "TEST_SBER", date_from: window.from, date_to: window.to },
        context,
      ),
      /sealed-period/,
    );
    await assert.rejects(
      stub("broker_alias_get_candles", { tinvest: "broker-alias" }).run(
        { instrumentId: "opaque", from: window.from, to: window.to },
        context,
      ),
      /sealed-period/,
    );
    await assert.rejects(
      stub("broker_alias_get_candles", { tinvest: "broker-alias" }).run({ instrumentId: "opaque" }, context),
      /Specify from and to/,
    );
    await assert.rejects(
      broker.run(
        { instrumentId: "opaque_id", from: "2028-01-31T22:00:00Z", to: "2028-02-29T21:00:00Z" },
        context,
      ),
      /sealed-period/,
    );
    await assert.rejects(
      stub("ru_research").run({ operation: "dividends", symbol: "MOEX:TEST_SBER", ...window }, context),
      /sealed-period/,
    );
    await assert.rejects(
      stub("ru_context").run({ operation: "microstructure", ticker: "TEST_SBER", ...window }, context),
      /sealed-period/,
    );
    await assert.rejects(
      stub("moex_algopack_get_obstats").run(
        { ticker: "TEST_SBER", start: window.from, end: window.to },
        context,
      ),
      /sealed-period/,
    );
    assert.equal(calls, 0);
    await moex.run({ ticker: "TEST_GAZP", date_from: window.from, date_to: window.to }, context);
    await broker.run({ instrumentId: "opaque_id", from: "2029-01-01", to: "2029-01-02" }, context);
    await stub("ru_research").run({ operation: "instrument", symbol: "MOEX:TEST_SBER" }, context);
    await stub("market_mcp_get_candles").run(
      { ticker: "TEST_GAZP", date_from: window.from, date_to: window.to },
      context,
    );
    assert.equal(calls, 4);
    assert.equal(await developmentDataAllowed(runs, "TEST_GAZP", "2029-01-01", "2029-01-02"), true);
    await assert.rejects(
      recordDataExposure(runs, {
        campaign: "later",
        actor: "independent",
        instrument: "TEST_GAZP",
        from: "2029-01-01",
        to: "2029-01-02",
        purpose: "SEALED_FINAL",
        evidence: "later",
      }),
      /already exposed/,
    );
  }));

test("current quotes check actual stale source dates before model-visible output", () =>
  fixture(async (runs) => {
    await seal(runs);
    let calls = 0;
    let reportedDate = "2028-02-15T17:00:00+03:00";
    const response = () => ({
      data: { price: 100, price_time: reportedDate },
      source: "TEST_ONLY",
      notes: [],
      after: [],
    });
    const quotes = guardRussianQuotes(
      {
        quote: async () => {
          calls++;
          return response();
        },
        many: async (keys) => {
          calls++;
          return {
            ...response(),
            data: { quotes: keys.map((instrument) => ({ instrument, quote: response().data })), errors: [] },
          };
        },
      },
      runs,
      date,
    );
    await assert.rejects(quotes.quote("MOEX:TEST_SBER"), /sealed-period/);
    await assert.rejects(quotes.many(["MOEX:TEST_SBER"]), /sealed-period/);
    assert.equal(calls, 2);
    reportedDate = "2030-01-02T12:00:00+03:00";
    assert.equal((await quotes.quote("MOEX:TEST_SBER")).data.price, 100);
    assert.equal((await quotes.quote("XNAS:TEST_SBER")).data.price, 100);
    const direct = guardRussianHistoricalTool(
      {
        name: "moex_public_get_quote",
        kind: "data",
        description: "TEST_ONLY",
        input: z.unknown(),
        parallelSafe: true,
        run: async () => ({
          payload: { data: { price: 100, updated_at: "2028-02-15T17:00:00+03:00" } },
          provenance: { source: "TEST_ONLY" },
        }),
      },
      runs,
      date,
    );
    await assert.rejects(direct.run({ ticker: "TEST_SBER" }, context), /sealed-period/);
  }));
