// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import test from "node:test";
import { checkOsDataQuality } from "../../dist/integrations/osengine/osdata-quality.js";
import {
  estimateSber2023GrossEntitlement,
  sber2023Dividend,
} from "../../dist/integrations/osengine/sber-2023-corporate-actions.js";

const scope = { ticker: "SBER", board: "TQBR", from: "2023-01-09", to: "2023-12-29" };
const balances = (cum, ex) => [
  { session_date: "2023-05-08", shares: cum },
  { session_date: "2023-05-10", shares: ex },
];
test("T+2 cum-date position establishes gross entitlement: ex-session buys don't create it and ex-sales retain it", () => {
  assert.equal(sber2023Dividend.last_eligible_purchase_date, "2023-05-08");
  assert.equal(sber2023Dividend.ex_date, "2023-05-10");
  assert.equal(sber2023Dividend.record_date, "2023-05-11");
  assert.equal(sber2023Dividend.settlement_cycle_at_entitlement, "T+2");
  const absent = estimateSber2023GrossEntitlement(scope, "RAW_UNADJUSTED", balances(0, 10));
  assert.equal(absent.gross_entitlement_rub, 0);
  assert.equal(absent.actual_cash_rub, 0);
  const eligible = estimateSber2023GrossEntitlement(scope, "RAW_UNADJUSTED", balances(10, 0));
  assert.equal(eligible.gross_entitlement_rub, 250);
  assert.equal(eligible.actual_cash_rub, null);
  assert.equal(eligible.net_entitlement_rub, null);
  assert.equal(eligible.permits_admission, false);
});

test("scope, incomplete cum data, and adjusted prices fail closed", () => {
  for (const basis of ["ADJUSTED", "UNKNOWN"]) {
    assert.equal(
      estimateSber2023GrossEntitlement(scope, basis, balances(10, 10)).gross_entitlement_rub,
      null,
    );
  }
  for (const scoped of [
    { ...scope, from: "2023-05-10" },
    { ...scope, to: "2023-05-08" },
    { ...scope, ticker: "SBERP" },
    { ...scope, board: "SMAL" },
    { ...scope, to: "2024-01-01" },
    { ...scope, from: "2023-02-30" },
  ]) {
    assert.equal(
      estimateSber2023GrossEntitlement(scoped, "RAW_UNADJUSTED", balances(10, 10)).status,
      "NOT_APPLICABLE",
    );
  }
  for (const marks of [
    [{ session_date: "2023-05-10", shares: 10 }],
    [],
    [...balances(10, 10), balances(10, 10)[0]],
    balances(-1, 0),
    balances(0.5, 0),
  ]) {
    assert.equal(estimateSber2023GrossEntitlement(scope, "RAW_UNADJUSTED", marks).status, "NOT_APPLICABLE");
  }
});

test("historical quality metadata identifies only scoped known gross event without promoting coverage or recognizing payment", async () => {
  const get = () => ({ candles: { columns: ["begin", "open", "high", "low", "close", "volume"], data: [] } });
  const results = await checkOsDataQuality(scope, [], undefined, get);
  assert.equal(results.corporate_actions.coverage, "partial");
  assert.equal(results.corporate_actions.prices_adjusted, false);
  assert.equal(results.corporate_actions.dividends_in_tester, false);
  const [event] = results.corporate_actions.known_events;
  assert.equal(event.amount, 25);
  assert.equal(event.amount_basis, "GROSS_PER_SHARE");
  assert.equal(event.payment_at, null);
  assert.equal(event.net_per_share, null);
  for (const scoped of [
    { ...scope, ticker: "SBERP" },
    { ...scope, to: "2023-04-20" },
    { ...scope, from: "2023-05-12" },
  ]) {
    assert.deepEqual(
      (await checkOsDataQuality(scoped, [], undefined, get)).corporate_actions.known_events,
      [],
    );
  }
});
