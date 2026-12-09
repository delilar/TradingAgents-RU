import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { builtinCatalog } from "../../dist/agents/catalog.js";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { listExperiments } from "../../dist/integrations/osengine/experiment-store.js";
import {
  decideValidation,
  realizedEquity,
  runValidation,
  screeningValidationVerdict,
  validationBenchmarkEvidence,
} from "../../dist/integrations/osengine/validation.js";

test("pinned validation never fetches an unpinned benchmark; legacy validation retains its provider", async () => {
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return { status: "fixture" };
  };
  assert.equal(
    await validationBenchmarkEvidence("SBER", "2021-01-01", "2021-12-31", undefined, true, fetcher),
    null,
  );
  assert.equal(calls, 0);
  assert.deepEqual(
    await validationBenchmarkEvidence("SBER", "2021-01-01", "2021-12-31", undefined, false, fetcher),
    { status: "fixture" },
  );
  assert.equal(calls, 1);
});

test("validation agent is enabled only with its isolated tool and cannot invoke the optimizer", () => {
  assert.equal(
    builtinCatalog().agents.some(({ name }) => name === "validation"),
    false,
  );
  const agent = builtinCatalog(["osengine_validate_ema", "osengine_optimize_ema"]).agents.find(
    ({ name }) => name === "validation",
  );
  assert.deepEqual(agent.tools, ["osengine_validate_ema"]);
});

test("validation computes a drawdown even when every closed position loses", () => {
  const result = realizedEquity(
    {
      cash_flows: [],
      positions: [
        { state: "Done", close_time: "2025-02-01T00:00:00", profit_abs: -10 },
        { state: "Done", close_time: "2025-03-01T00:00:00", profit_abs: -15 },
        { state: "Opening", close_time: "2025-03-01T00:00:00", profit_abs: 0, volume: 0, commission: 0 },
      ],
    },
    100,
    -25,
  );
  assert.equal(result.reconciled, true);
  assert.equal(result.ignored_unfilled_orders, 1);
  assert.equal(result.drawdown_percent, 25);
  assert.deepEqual(result.monthly_net_pnl_rub, { "2025-02": -10, "2025-03": -15 });
  assert.equal(realizedEquity({ positions: [], cash_flows: [1] }, 100, 0).drawdown_percent, null);
});

test("validation requires independent evidence and emits all three verdicts", () => {
  const limits = { min_trades: 3, max_drawdown_percent: 2 };
  const equity = { reconciled: true, closed_trades: 4, drawdown_percent: 1 };
  const scenario = { status: "completed", equity, metrics: { net_profit: 10 } };
  const fold = { forward: { trades: 4, net_profit: 3 }, profitable_neighbours: 1 };
  const benchmark = { strategy_percent: 4, buy_hold_percent: 3, index_percent: 2 };
  assert.equal(
    decideValidation(limits, [scenario, scenario, scenario], [fold, fold], benchmark).verdict,
    "ACCEPT",
  );
  assert.equal(decideValidation(limits, [scenario], [fold], benchmark).verdict, "NEEDS_MORE_TESTING");
  assert.equal(
    decideValidation(limits, [{ ...scenario, metrics: { net_profit: -1 } }], [], null).verdict,
    "REJECT",
  );
  const preliminary = decideValidation(limits, [scenario, scenario, scenario], [fold, fold], benchmark);
  assert.equal(screeningValidationVerdict(preliminary, true).verdict, "NEEDS_MORE_TESTING");
  assert.match(screeningValidationVerdict(preliminary, true).reasons.at(-1), /independent final admission/);
  assert.match(screeningValidationVerdict(preliminary, false).reasons.at(-1), /Per-fill/);
  assert.equal(
    screeningValidationVerdict({ verdict: "REJECT", reasons: ["Failure"] }, true).verdict,
    "REJECT",
  );
});

test("validation rejects overlapping holdout dates before connecting to OsEngine", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-validation-")),
    root = join(folder, "runs");
  const id = `opt_${"a".repeat(32)}`;
  try {
    await mkdir(join(root, id), { recursive: true });
    await writeFile(
      join(root, id, "request.json"),
      JSON.stringify({
        ticker: "SBER",
        from: "2024-01-01",
        to: "2024-12-31",
        fast: { start: 8, stop: 10, step: 2 },
        slow: { start: 30, stop: 34, step: 4 },
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 1,
      }),
    );
    await assert.rejects(
      runValidation(
        {},
        {
          calibration_run: id,
          from: "2024-12-31",
          to: "2025-05-30",
          min_trades: 3,
          max_drawdown_percent: 0.25,
          commission_stress_multiplier: 2,
          extra_slippage_steps: 2,
        },
        root,
      ),
      /entire calibration/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("calibration storage honours protected intervals and immutable archive artifacts", async () => {
  const folder = await mkdtemp(join(tmpdir(), "ta-validation-storage-")),
    root = join(folder, "runs"),
    id = `opt_${"a".repeat(32)}`;
  const request = {
    ticker: "SBER",
    from: "2024-01-01",
    to: "2024-12-31",
    fast: { start: 8, stop: 10, step: 2 },
    slow: { start: 30, stop: 34, step: 4 },
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
  };
  const validation = {
    calibration_run: id,
    from: "2024-12-31",
    to: "2025-05-30",
    min_trades: 3,
    max_drawdown_percent: 0.25,
    commission_stress_multiplier: 2,
    extra_slippage_steps: 2,
  };
  try {
    await mkdir(join(root, id), { recursive: true });
    // Stored and local requests deliberately disagree. The archived hash-verified request
    // determines the interval and rejects overlap before accessing any native tool.
    await writeFile(join(root, id, "request.json"), JSON.stringify({ ...request, to: "2024-12-01" }));
    await listExperiments(root);
    const db = new DatabaseSync(join(folder, "experiments.sqlite"));
    try {
      db.prepare("INSERT INTO experiment VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(
        id,
        "optimization",
        "completed",
        "2025-01-01T00:00:00Z",
        "SBER",
        "MOEX",
        null,
        null,
        null,
        null,
        request.from,
        request.to,
        "Day",
        "{}",
        "{}",
        null,
        null,
      );
      const body = JSON.stringify(request);
      db.prepare("INSERT INTO artifact VALUES(?,?,?,?)").run(
        id,
        "request.json",
        createHash("sha256").update(body).digest("hex"),
        body,
      );
    } finally {
      db.close();
    }
    await assert.rejects(runValidation({}, validation, root), /entire calibration/);
    await recordDataExposure(root, {
      campaign: "TEST_ONLY",
      actor: "independent",
      instrument: "SBER",
      from: request.from,
      to: request.to,
      purpose: "SEALED_FINAL",
      evidence: "TEST_ONLY-calibration",
    });
    await assert.rejects(runValidation({}, validation, root), /Protected final evidence/);
    const legacy = `opt_${"b".repeat(32)}`;
    await mkdir(join(root, legacy));
    await writeFile(join(root, legacy, "request.json"), JSON.stringify(request));
    await assert.rejects(
      runValidation({}, { ...validation, calibration_run: legacy }, root),
      /Protected final evidence/,
    );
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
