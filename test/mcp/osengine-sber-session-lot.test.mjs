// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { checkCalendar } from "../../dist/integrations/osengine/osdata-quality.js";

const directory = new URL("../../docs/evidence/sber-tqbr-session-lots-2023/", import.meta.url);

test("published MOEX schedule accounts for all 250 SBER dates, including working public holidays", async () => {
  const actual = new Set((await rows("target-daily-alignment.csv")).map((row) => row.date));
  const bounds = { ticker: "SBER", from: "2023-01-09", to: "2023-12-29" };
  const result = checkCalendar(bounds, actual);
  assert.equal(result.status, "matched");
  assert.equal(result.expected, 250);
  for (const day of ["2023-02-24", "2023-05-08", "2023-11-06"]) assert.ok(actual.has(day));
  actual.delete("2023-11-06");
  actual.add("2023-02-23");
  const changed = checkCalendar(bounds, actual);
  assert.deepEqual(changed.missing, ["2023-11-06"]);
  assert.deepEqual(changed.unexpected, ["2023-02-23"]);
  assert.equal(checkCalendar({ ...bounds, from: "2022-12-30" }, actual).status, "not_covered");
});

async function rows(file) {
  const text = await readFile(new URL(file, directory), "utf8");
  const [header, ...lines] = text.trimEnd().split(/\r?\n/);
  const keys = header.split(",");
  return lines.map((line) => {
    // These generated tables contain only dates, numbers and simple flags.
    assert.ok(!line.includes('"'));
    const values = line.split(",");
    assert.equal(values.length, keys.length);
    return Object.fromEntries(keys.map((key, i) => [key, values[i]]));
  });
}

test("each SBER research session has an independently priced shares-per-lot witness", async () => {
  const [daily, witnesses] = await Promise.all([
    rows("target-daily-alignment.csv"),
    rows("target-witness.csv"),
  ]);
  assert.equal(new Set(daily.map((row) => row.date)).size, 250);
  assert.deepEqual(
    daily.map((row) => row.date),
    witnesses.map((row) => row.begin_msk.slice(0, 10)),
  );
  for (const [index, witness] of witnesses.entries()) {
    const session = daily[index];
    assert.equal(session.first_qualified, witness.begin_msk);
    assert.equal(session.moex_daily_shares, session.osdata_daily_shares);
    assert.equal(witness.t_minute_count, "10");
    assert.equal(witness.all_expected_minutes_positive, "True");
    for (const price of ["open", "high", "low", "close"]) {
      assert.equal(Number(witness[`moex_${price}`]), Number(witness[`t_${price}`]));
    }
    const lots = Number(witness.t_volume_lots);
    const shares = Number(witness.moex_volume_shares);
    const turnover = Number(witness.moex_value_rub);
    assert.ok(lots > 0 && turnover > 0 && shares % lots === 0);
    const factor = shares / lots;
    assert.equal(Math.ceil(turnover / (lots * Number(witness.moex_high))), factor);
    assert.equal(Math.floor(turnover / (lots * Number(witness.moex_low))), factor);
    assert.equal(factor, 10);
    assert.equal(Number(session.gcd_all_moex_intraday_volumes), factor);
    assert.equal(session.qualified_integer_candidates, String(factor));
  }
});

test("coverage counts include bars that disagree or lack a matching price series", async () => {
  const daily = await rows("target-daily-alignment.csv");
  const manifest = JSON.parse(await readFile(new URL("manifest.json", directory), "utf8"));
  for (const key of ["bars", "ohlc_full_eligible", "qualified_bars", "ohlc_full_volume_disagreements"]) {
    assert.equal(
      daily.reduce((sum, row) => sum + Number(row[key]), 0),
      manifest.target_summary[key],
    );
  }
  assert.deepEqual(manifest.qualified_compatible_integers, { 10: 11594 });
  assert.deepEqual(manifest.observed_exact_integers_ohlc_full, manifest.qualified_compatible_integers);
  assert.equal(manifest.target_summary.bars, 12500);
  assert.equal(manifest.target_summary.ohlc_full_volume_disagreements, 856);
  assert.equal(Math.min(...daily.map((row) => Number(row.qualified_bars))), 8);
  assert.deepEqual(manifest.missing_target_dates, []);
  assert.equal(manifest.target.sha256, "56edebc26ac15c3691ea19d94c7aa9aae5cb592ef060cee6adea2a71d1f818fc");
});
