// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { calculateNetBenchmark } from "../dist/integrations/osengine/final-benchmark.js";
import {
  estimateSber2023GrossEntitlement,
  sber2023Dividend,
} from "../dist/integrations/osengine/sber-2023-corporate-actions.js";

const sha = (x) => createHash("sha256").update(x).digest("hex");
const csv = readFileSync("docs/evidence/conditional-candle-equity.csv");
const native = readFileSync(
  process.argv.slice(2).find((value) => value !== "--check") ??
    "../../work/arc/sber-lot-conditional-v1-followup/bin/Data/Set_TA_SBER_20230109_20231229/SBER/Day/SBER.txt",
);
assert.equal(sha(csv), "326bc14a0e2eaa8a10d17a8a23ba9a88f7f663a9f8fc7204ce92c0f45a849f14");
assert.equal(sha(native), "56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc");

const day = (s) => s.slice(0, 4) + "-" + s.slice(4, 6) + "-" + s.slice(6, 8);
const raw = new Map();
for (const row of native.toString().trim().split(/\r?\n/)) {
  const fields = row.split(",");
  assert.equal(fields[1], "000000");
  const date = day(fields[0]);
  assert.ok(!raw.has(date));
  raw.set(date, Number(fields[5]));
}
assert.equal(raw.size, 250);
const scope = { ticker: "SBER", board: "TQBR", from: "2023-01-09", to: "2023-12-28" };
const capital = 100000;
const event = sber2023Dividend;
// Prior independently reconstructed UTC mark labels represent 00:00 Moscow the
// day after the ISO UTC date; the UTC date prefix identifies the source session.
const groups = new Map();
for (const line of csv
  .toString()
  .replace(/^\uFEFF/, "")
  .trim()
  .split(/\r?\n/)
  .slice(1)) {
  const fields = line.split(",").map((value) => value.replace(/^"|"$/g, ""));
  assert.equal(fields.length, 14);
  const [model, scenario, run, time, basis, mark, shares, cash, value, realized, unrealized, fees, equity] =
    fields;
  const rows = groups.get(run) ?? [];
  if (basis === "COMPLETED_DAILY_BAR_CLOSE") {
    assert.match(time, /^2023-\d\d-\d\dT21:00:00\.0000000Z$/);
    assert.equal(Number(mark), raw.get(time.slice(0, 10)));
  } else assert.equal(basis, "FLAT_NATIVE_CUTOFF_NO_MARK_NEEDED");
  rows.push({
    model,
    scenario,
    run,
    time,
    basis,
    mark,
    shares: Number(shares),
    cash: Number(cash),
    value: Number(value),
    equity: Number(equity),
  });
  groups.set(run, rows);
}
assert.equal(groups.size, 6);
const eventRef = sha(JSON.stringify(event));
const runs = [];
let benchmarkRows;
for (const [run, rows] of groups) {
  const marks = rows.filter((x) => x.basis === "COMPLETED_DAILY_BAR_CLOSE");
  const dates = [...raw.keys()].filter((x) => x >= scope.from && x <= scope.to);
  assert.deepEqual(
    marks.map((x) => x.time.slice(0, 10)),
    dates,
  );
  assert.equal(marks.length, 249);
  const terminal = rows.at(-1);
  assert.equal(terminal.basis, "FLAT_NATIVE_CUTOFF_NO_MARK_NEEDED");
  assert.equal(terminal.shares, 0);
  const positions = marks.map((x) => ({ session_date: x.time.slice(0, 10), shares: x.shares }));
  const entitlement = estimateSber2023GrossEntitlement(scope, "RAW_UNADJUSTED", positions);
  assert.equal(entitlement.status, "GROSS_DIAGNOSTIC");
  assert.equal(entitlement.gross_entitlement_rub, 0);
  const exDay = marks.find((x) => x.time.startsWith("2023-05-10"));
  runs.push({
    run,
    model: terminal.model,
    scenario: terminal.scenario,
    ...entitlement,
    ex_session_close_shares: exDay.shares,
    legacy_terminal_equity_rub: terminal.equity,
    terminal_equity_effect_of_this_event_rub: 0,
  });
  benchmarkRows ??= marks;
}
const marks = benchmarkRows.map((x) => ({
  time: x.time.replace(".0000000Z", ".000Z"),
  available_at: x.time.replace(".0000000Z", ".000Z"),
  prices: { SBER: Number(x.mark) },
}));
const bounds = { from: scope.from, to: scope.to, cutoff: marks.at(-1).time };
const strictInput = {
  ...bounds,
  symbol: "SBER",
  capital,
  quantity_unit: "SHARES",
  price_currency: "RUB",
  price_basis: "RAW_UNADJUSTED",
  marks,
  strategy_points: benchmarkRows.map((x, i) => ({ time: marks[i].time, equity: x.equity })),
  calendar: null,
  // Ex-day midnight is a conservative date partition for eligibility, not an
  // observed exchange clock. Disclosure time rounded up to the next minute.
  corporate_actions: {
    ...bounds,
    status: "UNVERIFIED",
    source_ref: eventRef,
    symbol: "SBER",
    non_dividend_actions: "UNKNOWN",
    dividends: [
      {
        id: event.id,
        entitlement_at: "2023-05-10T00:00:00+03:00",
        available_at: "2023-04-21T15:46:00+03:00",
        payment_at: null,
        net_per_share: null,
      },
    ],
  },
};
const benchmarks = [0, 3].map((slippage) => {
  const strict = calculateNetBenchmark(
    {
      schema_version: 1,
      kind: "BUY_AND_HOLD",
      currency: "RUB",
      capital_fraction: 1,
      lot_size: 10,
      commission_fraction: 0.0005,
      slippage_steps: slippage,
      tick_size: 0.01,
      entry: "FIRST_AVAILABLE_MARK",
      terminal: "MARK_TO_MARKET",
      dividend_policy: "NET_CASH_AND_VERIFIED_RECEIVABLES",
    },
    strictInput,
  );
  assert.equal(strict.status, "PROVISIONAL");
  assert.equal(strict.benchmark.dividends_verified, false);
  assert.ok(strict.details.modeled_entry.quantity > 0);
  const quantity = strict.details.modeled_entry.quantity;
  const estimate = estimateSber2023GrossEntitlement(scope, "RAW_UNADJUSTED", [
    { session_date: "2023-05-08", shares: quantity },
  ]);
  const terminal = strict.details.points.at(-1);
  const gross = estimate.gross_entitlement_rub;
  return {
    slippage_steps: slippage,
    entry_price: strict.details.modeled_entry.price,
    modeled_entry_shares: quantity,
    entry_fee: strict.details.modeled_entry.fee,
    price_only_equity: terminal.equity,
    price_only_return_percent: strict.benchmark.net_return * 100,
    gross_entitlement: gross,
    gross_accrual_adjusted_equity: terminal.equity + gross,
    gross_accrual_adjusted_return_percent: ((terminal.equity + gross) / capital - 1) * 100,
    strict_benchmark_status: strict.status,
    strict_dividends_verified: false,
    gross_sensitivity_is_not_net_return: true,
    actual_receipt_date: null,
    net_dividend: null,
  };
});
const output = {
  schema_version: 1,
  scope: "DEVELOPMENT_ONLY",
  permits_admission: false,
  event,
  input_sha256: { prior_equity_csv: sha(csv), native_raw_bars: sha(native), event_json: eventRef },
  archive_position_scope: {
    ...scope,
    cutoff: bounds.cutoff,
    compared_completed_marks: 249,
    strategy_cutoff: "2023-12-29T00:01:00+03:00",
    note: "Compare only shared completed marks through session 2023-12-28; final 2023-12-29 raw candle is not causally available at archived cutoff.",
  },
  ex_event_prices: { cum_close: raw.get("2023-05-08"), ex_close: raw.get("2023-05-10") },
  runs,
  benchmark_scope: {
    capital_rub: capital,
    first_close: raw.get(scope.from),
    last_close: raw.get(scope.to),
    entry: "first completed mark; modeled cost-inclusive lot rounding",
    terminal: "marked not liquidated",
    all_event_coverage: "UNVERIFIED",
    no_interest_or_reinvestment: true,
    results: benchmarks,
  },
};
const file = "docs/evidence/sber-2023-dividend-impact-v1.json";
const body = JSON.stringify(output, null, 2) + "\n";
if (process.argv.includes("--check")) assert.equal(readFileSync(file, "utf8"), body);
else writeFileSync(file, body);
console.log(JSON.stringify({ runs: runs.length, known_dividend_effect_rub: 0, benchmarks }, null, 2));
