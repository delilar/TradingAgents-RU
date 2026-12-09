// SPDX-License-Identifier: Apache-2.0
// Offline archived evidence collector. Run after npm run build. Does not open SQLite or the tester.
// Canonical repo formatting: npx biome format --write docs/evidence/sber-conditional-range-audit.json
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { auditConditionalRangePair } from "../dist/integrations/osengine/conditional-range-audit.js";

const workspace = process.argv[2] ?? resolve(import.meta.dirname, "../../..");
const arc = resolve(workspace, "work/arc");
const sha = (body) => createHash("sha256").update(body).digest("hex");
async function get(path) {
  const body = await readFile(resolve(arc, path));
  return { parsed: JSON.parse(body.toString("utf8")), sha256: sha(body) };
}
const specs = [
  {
    label: "original",
    audit: "stop-lot-original-audit.json",
    archive: "candle-market-stress-v1/development/runs",
    source: "candle-market-stress-v1/src/project/OsEngine",
    robot: "candle-market-stress-v1/development/bin/Custom/Robots/IntersectionOfTwoEma.cs",
    traced: false,
    nativeSourceHashes: [
      "24bac27aaa82c220cbce6d0a01d1e4e2c9ee529b1b368d463a6f1016935adf0b",
      "78ed42ada7842bf9c398a7ebce3a8ff5b38f8106cbaf2ba084c9d561187ac9e5",
    ],
    lineMap: {
      matching: "1639-1714",
      fill: "2784-2839",
      syntheticTrades: "6954-7114",
      activation: "7233-7278",
      roundedClose: "6560-6595",
      rounding: "6893-6927",
    },
  },
  {
    label: "diagnostic_assumed_lot10",
    audit: "stop-lot-assumed_lot10-audit.json",
    archive: "sber-lot-conditional-v1-followup/runs",
    source: "sber-lot-conditional-v1/src/project/OsEngine",
    robot: "sber-lot-conditional-v1-followup/bin/Custom/Robots/IntersectionOfTwoEma.cs",
    traced: true,
    nativeSourceHashes: [
      "447af6729bb16937f0fa5aff340ee9bc85d840019298d1d998a5a4a85ca013f2",
      "d47abb5ba76049bcc36c2cca608c2f381914d1be70e545b36d1dbc55b433c637",
    ],
    lineMap: {
      matching: "1653-1736",
      fill: "2806-2861",
      syntheticTrades: "6976-7136",
      activation: "7256-7302",
      roundedClose: "6560-6610",
      rounding: "6900-6934",
    },
  },
];
const results = [];
for (const spec of specs) {
  const archivedAudit = await get(spec.audit);
  const audit = archivedAudit.parsed;
  const artifacts = {};
  async function load(role) {
    const run = audit[role].run;
    const archive = { run };
    for (const [name, file] of Object.entries({
      request: "request.json",
      dataset: "dataset.json",
      market: "market-observations.json",
      report: "ostester-report.json",
      provenance: "provenance.json",
      ...(spec.traced ? { trace: "native-conditional-trace.json" } : {}),
    })) {
      const artifact = await get(`${spec.archive}/${run}/${file}`);
      archive[name] = artifact.parsed;
      assert.equal(artifact.sha256, audit[role].artifacts[file], `${run}: ${file}`);
      artifacts[run] ??= {};
      artifacts[run][file] = artifact.sha256;
    }
    return archive;
  }
  const base = await load("baseline"),
    stress = await load("stress");
  const analysis = auditConditionalRangePair({
    base,
    stress,
    extraSlippageSteps: audit.input.extra_slippage_steps,
  });
  assert.equal(analysis.status, "DEVELOPMENT_DIAGNOSTICS_ONLY", JSON.stringify(analysis));
  for (const [role, run] of [
    ["baseline", analysis.base],
    ["stress", analysis.stress],
  ]) {
    assert.equal(run.outside_count, audit.conditional[`${role}_outside_ohlc_count`]);
    assert.equal(run.outside_count, 15);
    assert.equal(run.conditional_fills_checked, 75);
    assert.equal(run.outside_retained_reference_count, 15);
    assert.equal(run.outside_prior_entry_close_exceeds_profit_target_count, 15);
    assert.equal(run.outside_close_to_open_crosses_target_count, 0);
    assert.equal(run.outside_native_profit_trace_count, spec.traced ? 15 : 0);
    assert.ok(
      run.outside_rows.every(
        (r) =>
          r.side === "Sell" &&
          r.fill_location === "BELOW_LOW" &&
          r.formula_candidate === "Profit" &&
          r.execution_candle_entirely_above_profit_target &&
          r.activation_price_equals_candle_open === (spec.traced ? true : null),
      ),
    );
  }
  const stressByDate = new Map(analysis.stress.outside_rows.map((r) => [r.execution_candle.date, r]));
  for (const b of analysis.base.outside_rows) {
    const s = stressByDate.get(b.execution_candle.date);
    assert.ok(s);
    assert.ok(Math.abs(s.entry_price - b.entry_price - 0.03) < 1e-7);
    assert.ok(Math.abs(s.formula_candidate_price - b.formula_candidate_price - 0.03015) < 1e-7);
    assert.ok(Math.abs(s.submitted_reference - b.submitted_reference - 0.03) < 1e-7);
    assert.equal(s.empirical_fill, b.empirical_fill);
    assert.equal(b.formula_rounded_reference, b.submitted_reference);
    assert.equal(s.formula_rounded_reference, s.submitted_reference);
  }
  const sourcePins = [];
  for (const [file, sections] of [
    [
      `${spec.source}/Market/Servers/Tester/TesterServer.cs`,
      {
        CheckOrdersInCandleTest: spec.lineMap.matching,
        ExecuteOnBoardOrder: spec.lineMap.fill,
        CheckCandles: spec.lineMap.syntheticTrades,
      },
    ],
    [
      `${spec.source}/OsTrader/Panels/Tab/BotTabSimple.cs`,
      {
        CheckStop_LongProfit: spec.lineMap.activation,
        CloseDeal: spec.lineMap.roundedClose,
        RoundPrice: spec.lineMap.rounding,
        CloseAtProfitMarket: "5124-5171",
      },
    ],
    [spec.robot, { CandleFinishedEvent: "165-208", LogicClosePosition: "255-303" }],
  ]) {
    const hash = sha(await readFile(resolve(arc, file)));
    sourcePins.push({ path: `work/arc/${file}`, sha256: hash, sections });
  }
  assert.deepEqual(
    sourcePins.slice(0, 2).map((p) => p.sha256),
    spec.nativeSourceHashes,
  );
  assert.equal(sourcePins[2].sha256, base.provenance.strategy_version.slice(7));
  results.push({
    label: spec.label,
    prior_audit: { path: `work/arc/${spec.audit}`, sha256: archivedAudit.sha256, workflow: audit.id },
    engine: audit.engine,
    dataset_sha256: audit.dataset_sha256,
    source_pins: sourcePins,
    artifacts,
    ...analysis,
  });
}
const evidence = {
  schema_version: 1,
  scope: "RESEARCH_DEVELOPMENT_NOT_HOLDOUT_OR_EXECUTION_ADMISSION",
  permits_admission: false,
  interpretation: {
    native:
      "Conditional Sell fallback substitutes Open iff High < submitted; otherwise retains submitted, even below Low. ExecuteOnBoardOrder subtracts stopSteps*PriceStep; no OHLC clamp.",
    robot:
      "Pinned IntersectionOfTwoEma runs OnlyLong, Market, profit/stop 0.5%; LogicClosePosition is invoked on CandleFinishedEvent and only arms an already Open position. CloseAtProfitMarket stores identical redline and requested reference, CloseDeal rounds to tick.",
    observed:
      "In each run all 15 outside references were below the entire fill candle, previous bar was entry bar and its close was already beyond candidate profit level. Therefore a close-to-open threshold-crossing gap is not observed. Diagnostic trace independently confirms Profit and activation price matching open; archive without trace records formula fit but not independently observed trigger kind/price. Exact arming time is not traced; no exchange tick sequence is inferred from synthetic OHLC events.",
    stress:
      "Entry repricing shifts candidate target up ~0.03015 RUB, rounded target up 0.03, which cancels 3*0.01 RUB stop slippage. These unchanged closes do not establish slippage robustness.",
  },
  pairs: results,
};
const output =
  process.argv[3] ?? resolve(import.meta.dirname, "../docs/evidence/sber-conditional-range-audit.json");
await writeFile(output, `${JSON.stringify(evidence, null, 2)}\n`);
for (const pair of results)
  console.log(pair.label, pair.base.outside_count, pair.stress.outside_count, pair.trigger_identity_verified);
