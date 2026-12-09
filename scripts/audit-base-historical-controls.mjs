// SPDX-License-Identifier: Apache-2.0
import { writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { arcFingerprint } from "../dist/integrations/osengine/arc-fingerprint.js";
import { developmentDataAllowed } from "../dist/integrations/osengine/data-exposure.js";
import { getExperiment, getExperimentArtifact } from "../dist/integrations/osengine/experiment-store.js";

// Previously exposed development controls fixed by discovery-20261205-01.
const controls = [
  "ta_f2d6033810d8420e97e847c95cad2ca7",
  "ta_1de88d9305fe460194d40431570f0865",
  "ta_f6c24858c6254eddae6c77f80ed800c4",
  "ta_0122c914ce0748619572833b3f008b58",
];
const root = resolve(import.meta.dirname, "../../../work/osoptimizer/osengine-runs");
const rows = [];
for (const id of controls) {
  const m = await getExperiment(root, id);
  if (!(await developmentDataAllowed(root, m.instrument, m.from_date, m.to_date)))
    throw Error("Development scope not available");
  const req = await getExperimentArtifact(root, id, "request.json");
  const report = await getExperimentArtifact(root, id, "ostester-report.json");
  const config = await getExperimentArtifact(root, id, "tester-config.json");
  const provenance = await getExperimentArtifact(root, id, "provenance.json");
  if (
    m.instrument !== req.spec.ticker ||
    m.timeframe !== req.data.timeframe ||
    m.strategy_id !== req.spec.strategy ||
    m.from_date !== req.data.requested_from ||
    m.to_date !== req.data.requested_to
  )
    throw Error("Archived configuration mismatch");
  const evidence = Object.fromEntries(m.files.map((x) => [x.name, x.sha256]));
  const native = report.statistics_full ?? {};
  rows.push({
    id,
    ticker: m.instrument,
    timeframe: m.timeframe,
    strategy: m.strategy_id,
    from: m.from_date,
    to: m.to_date,
    candle_count: req.data.candles,
    source: req.data.source,
    board: req.data.board,
    dataset_sha256: req.data.sha256,
    strategy_version: provenance.strategy_version,
    engine_version: provenance.engine_version,
    config_fingerprint: arcFingerprint(config),
    native_report_metrics: {
      profit_abs: native.profit_abs ?? null,
      commission: native.commission ?? null,
      trades: native.trades ?? null,
    },
    market_observations: m.files.some((f) => f.name === "market-observations.json"),
    native_execution_export: report.execution_export?.complete === true,
    calendar_verified: req.data.calendar_verified === true,
    corporate_adjustments: req.data.corporate_adjustments ?? null,
    verified_exchange_execution: false,
    confirmed_equity: null,
    status: "DEVELOPMENT_DIAGNOSTIC_ONLY",
    evidence,
  });
}
const result = {
  classification: "EXISTING_DEVELOPMENT_NATIVE_CONTROLS",
  new_experiments: 0,
  permits_admission: false,
  rows,
};
const text = JSON.stringify(result, null, 2) + "\n";
if (process.argv[2]) await writeFile(resolve(process.argv[2]), text);
else process.stdout.write(text);
