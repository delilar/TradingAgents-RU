// SPDX-License-Identifier: Apache-2.0

import assert from "node:assert/strict";
import test from "node:test";
import {
  collectHistoricalLotEvidence,
  SBER_2023_LOT_OBSERVATIONS,
} from "../../dist/integrations/osengine/historical-lot-evidence.js";

function fixture({ lot = 10, type = "Stock", dates = ["2023-07-31"], share = lot } = {}) {
  const context = {
    ticker: "SBER",
    board: "TQBR",
    isin: "RU0009029540",
    from: dates[0],
    to: dates.at(-1),
    marketDates: dates,
  };
  const position = {
    position_ref: "p",
    symbol: "SBER.txt",
    lot_size: lot,
    security_lot_size: lot,
    security_type: type,
  };
  const native = {
    execution_export: {
      schema_version: 1,
      provenance: "OSENGINE_MYTRADES",
      complete: true,
      position_commissions: [position],
      orders: [
        {
          ...position,
          order_ref: "o",
          position_symbol: position.symbol,
          time_create_native: `${dates[0]}T10:00:00`,
          quantity_unit: "NATIVE_TESTER_LOTS",
          requested_native_quantity: 1,
          executed_native_quantity: 1,
          requested_shares_quantity: share,
          executed_shares_quantity: share,
        },
      ],
      rows: [
        {
          execution_id: "e",
          order_ref: "o",
          position_ref: "p",
          symbol: position.symbol,
          position_symbol: position.symbol,
          time_native: `${dates[0]}T10:05:00`,
          quantity_unit: "NATIVE_TESTER_LOTS",
          lot_size: lot,
          native_quantity: 1,
          shares_quantity: share,
          instrument_quantity: lot,
        },
      ],
    },
  };
  return { context, native };
}

test("exact dated stock units pass only the supplied date", () => {
  const { context, native } = fixture();
  const result = collectHistoricalLotEvidence(context, native);
  assert.equal(result.verified, true);
  assert.equal(result.coverage, "ALL_SUPPLIED_MARKET_DATES");
  assert.equal(result.configurationComparison, "MATCH");
  assert.equal(result.datedFills, 1);
  assert.equal(result.datedFillMismatches, 0);
});

test("same lot but uncovered dates never extrapolate reference coverage", () => {
  const { context, native } = fixture({ dates: ["2023-07-31", "2023-08-01"] });
  const result = collectHistoricalLotEvidence(context, native);
  assert.equal(result.verified, false);
  assert.equal(result.coverage, "PARTIAL");
  assert.deepEqual(result.missingDates, ["2023-08-01"]);
});

test("1-lot/None configuration stays mismatched, null shares are not rewritten", () => {
  const { context, native } = fixture({ lot: 1, type: "None", share: null });
  const snapshot = structuredClone(native);
  const result = collectHistoricalLotEvidence(context, native);
  assert.deepEqual(native, snapshot);
  assert.equal(result.verified, false);
  assert.equal(result.configurationComparison, "MISMATCH");
  assert.equal(result.datedOrderMismatches, 1);
  assert.equal(result.datedFillMismatches, 1);
  assert.deepEqual(result.unitIssues, ["POSITION_UNITS_NOT_STOCK", "UNVERIFIED_SHARE_QUANTITY"]);
});

test("modern lot and wrong ticker are not historical evidence", () => {
  const { context, native } = fixture();
  const item = SBER_2023_LOT_OBSERVATIONS[0];
  const modern = { ...item, date: "2025-08-01", shares_per_lot: 1 };
  const other = { ...item, ticker: "SBERP" };
  const result = collectHistoricalLotEvidence(context, native, [modern, other]);
  assert.equal(result.verified, false);
  assert.equal(result.coverage, "NONE");
  assert.deepEqual(result.observations, []);
});

test("conflicting references, nonofficial source, forged identity and absent dates fail closed", () => {
  const { context, native } = fixture();
  const item = SBER_2023_LOT_OBSERVATIONS[0];
  assert.throws(
    () => collectHistoricalLotEvidence(context, native, [item, { ...item, shares_per_lot: 1 }]),
    /Conflicting historical lot evidence/,
  );
  assert.throws(() =>
    collectHistoricalLotEvidence(context, native, [{ ...item, source: "https://notmoex.com" }]),
  );
  native.execution_export.rows[0].order_ref = "unknown";
  assert.throws(
    () => collectHistoricalLotEvidence(context, native),
    /Native fill\/order unit identity mismatch/,
  );
  native.execution_export.rows[0].order_ref = "o";
  native.execution_export.rows[0].time_native = "2023-08-01T12:00:00";
  assert.throws(() => collectHistoricalLotEvidence(context, native), /outside market dates/);
});

test("matching numeric lot does not validate inconsistent quantities", () => {
  const { context, native } = fixture();
  native.execution_export.rows[0].shares_quantity = 1;
  native.execution_export.rows[0].instrument_quantity = 1;
  const result = collectHistoricalLotEvidence(context, native);
  assert.equal(result.configurationComparison, "MATCH");
  assert.equal(result.verified, false);
  assert.deepEqual(result.unitIssues, ["NATIVE_INSTRUMENT_QUANTITY_MISMATCH", "UNVERIFIED_SHARE_QUANTITY"]);
});
