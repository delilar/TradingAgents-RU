// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { runArcCommand } from "../../dist/integrations/osengine/arc-command.js";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { importExperiments, saveWorkflowReport } from "../../dist/integrations/osengine/experiment-store.js";

// Isolated TEST_ONLY pair. No broker, native process, or operator archive.
async function fixture(t, changeStress) {
  const dir = await mkdtemp(join(tmpdir(), "arc-pair-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "runs");
  const make = async (run, steps) => {
    const ticker = "SBER",
      from = "2030-01-07",
      to = "2030-01-08",
      timeframe = "Day",
      hash = "c".repeat(64);
    const dataset = {
      ticker,
      timeframe,
      source: "MoexDataServer",
      board: "TQBR",
      name: "SBER.txt",
      setName: "Set_TEST_ONLY",
      requested_from: from,
      requested_to: to,
      sha256: "a".repeat(64),
    };
    const spec = {
      ticker,
      timeframe,
      source: "osdata",
      from,
      to,
      fast: 5,
      slow: 15,
      capital: 1000,
      commission_percent: 0,
      slippage_steps: steps,
    };
    const settings = { engine_sha256: hash, slippage_to_simple_order: steps, slippage_to_stop_order: steps };
    const time_start = from + "T00:00:00",
      time_end = to + "T00:00:00";
    const instrument = { position_ref: "p", security_type: "None", security_lot_size: 1, lot_size: 1 };
    const order = {
      ...instrument,
      order_ref: "o",
      position_symbol: dataset.name,
      time_create_native: time_start,
      quantity_unit: "NATIVE_TESTER_LOTS",
      requested_native_quantity: 1,
      executed_native_quantity: 1,
      requested_shares_quantity: null,
      executed_shares_quantity: null,
    };
    const files = {
      "request.json": { spec, data: dataset, strategy: "TEST_ONLY" },
      "dataset.json": dataset,
      "summary.json": { run, status: "completed" },
      "market-observations.json": {
        ticker,
        timeframe,
        sha256: dataset.sha256,
        time_zone: "Europe/Moscow",
        timestamp_basis: "bar_start",
        candles: [from, to].map((date) => ({ date, time: "000000", prices: [100, 101, 99, 100, 50] })),
      },
      "provenance.json": {
        strategy_version: "sha256:" + "b".repeat(64),
        engine_version: "TEST_ONLY+sha256:" + hash,
        mcp_api_version: "V2",
      },
      "tester-config.json": {
        execution: settings,
        data: { type_tester_data: "Candle", date_from: time_start, date_to: time_end },
        portfolio: { start_portfolio: 1000 },
        tab: {
          time_frame: timeframe,
          security_name: dataset.name,
          server_type: "Tester",
          commission_type: "Percent",
          commission_value: 0,
        },
        charges: {},
        parameters: {},
      },
      "ostester-report.json": {
        robots: [{ name: run, parameters: [], sources: [] }],
        tester_settings: { ...settings, time_start, time_end, start_portfolio: 1000 },
        execution_export: {
          schema_version: 1,
          provenance: "OSENGINE_MYTRADES",
          complete: true,
          engine_sha256: hash,
          position_commissions: [{ ...instrument, symbol: dataset.name }],
          orders: [order],
          rows: [
            {
              ...order,
              symbol: dataset.name,
              time_native: time_end,
              execution_id: "e",
              native_quantity: 1,
              instrument_quantity: 1,
              shares_quantity: null,
            },
          ],
        },
      },
    };
    if (steps > 0 && changeStress) changeStress(files);
    await mkdir(join(root, run), { recursive: true });
    await Promise.all(
      Object.entries(files).map(([name, data]) => writeFile(join(root, run, name), JSON.stringify(data))),
    );
  };
  const base = "ta_" + "1".repeat(32),
    stress = "ta_" + "2".repeat(32);
  await Promise.all([make(base, 0), make(stress, 3)]);
  assert.deepEqual(await importExperiments(root, root), { stored: 2, unchanged: 0, skipped: [] });
  const audit = (overrides = {}) =>
    runArcCommand({}, root, {
      operation: "audit-execution-pair",
      input: { base, stress, extra_slippage_steps: 3, ...overrides },
    });
  return { dir, root, base, stress, audit };
}

test("operator paired audit is deterministic and cannot promote incomplete evidence", async (t) => {
  const { dir, root, audit, base } = await fixture(t);
  const a = await audit(),
    b = await audit();
  assert.deepEqual(a, b);
  await assert.rejects(
    saveWorkflowReport(root, a.id, { different: true }, { reuseIdentical: true }),
    /different report/,
  );
  assert.equal(a.baseline.lot.coverage, "NONE");
  assert.equal(a.baseline.terminal.status, "NOT_APPLICABLE");
  assert.equal(a.conditional.permits_admission, false);
  await assert.rejects(audit({ stress: base }), /different archived runs/);
  await assert.rejects(audit({ extra_slippage_steps: 2 }), /paired execution design/);
  const db = new DatabaseSync(join(dir, "experiments.sqlite"));
  try {
    assert.equal(db.prepare("select count(*) as n from agent_report").get().n, 1);
    db.prepare("update artifact set body='{}' where run_id=? and name='market-observations.json'").run(base);
  } finally {
    db.close();
  }
  await assert.rejects(audit(), /damaged experiment artifact/);
});

test("operator rejects an additional change to the strategy in a cost pair", async (t) => {
  const { audit } = await fixture(t, (files) => {
    files["ostester-report.json"].robots[0].parameters = [{ name: "fast EMA1 period", value: 6 }];
  });
  await assert.rejects(audit(), /paired execution design/);
});

test("operator rejects configuration not confirmed by the loaded tester", async (t) => {
  const { audit } = await fixture(t, (files) => {
    files["tester-config.json"].execution.slippage_to_stop_order = 0;
  });
  await assert.rejects(audit(), /execution settings mismatch/);
});

test("operator paired audit refuses a sealed interval before reading its artifacts", async (t) => {
  const { root, audit } = await fixture(t);
  await recordDataExposure(root, {
    campaign: "TEST_ONLY",
    actor: "operator",
    instrument: "SBER",
    from: "2030-01-07",
    to: "2030-01-08",
    purpose: "SEALED_FINAL",
    evidence: "test protocol",
  });
  await assert.rejects(audit(), /Sealed final evidence is restricted/);
});
