// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { developmentDataAllowed } from "../dist/integrations/osengine/data-exposure.js";
import { declarationSignals, expandedModels } from "../dist/integrations/osengine/declarative-strategy.js";
import { getExperiment, getExperimentArtifact } from "../dist/integrations/osengine/experiment-store.js";

const workspace = resolve(import.meta.dirname, "../../..");
const folder = join(workspace, "work/arc/generation-topology-acceptance");
const archive = join(folder, "profile/osengine-runs");
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const protocolBytes = await readFile(join(folder, "protocol.json"));
const protocol = JSON.parse(protocolBytes.toString("utf8"));
if (
  protocol.scope !== "DEVELOPMENT_DIAGNOSTIC_ONLY" ||
  protocol.native_attempt_budget !== 5 ||
  JSON.stringify(protocol.models) !== JSON.stringify(expandedModels)
)
  throw Error("Unexpected control protocol");

async function loadRun(id, kind) {
  const meta = await getExperiment(archive, id);
  if (
    meta.kind !== kind ||
    meta.status !== "completed" ||
    meta.instrument !== "SBER" ||
    !(await developmentDataAllowed(archive, meta.instrument, meta.from_date, meta.to_date))
  )
    throw Error("Expected completed, previously reviewed development archive record");
  return meta;
}
async function checkSignals(id, declaration, generatedId) {
  const meta = await loadRun(id, "backtest");
  const request = await getExperimentArtifact(archive, id, "request.json");
  const market = await getExperimentArtifact(archive, id, "market-observations.json");
  const report = await getExperimentArtifact(archive, id, "ostester-report.json");
  if (
    request.spec.generated_id !== generatedId ||
    request.spec.ticker !== market.ticker ||
    market.timeframe !== "Day" ||
    market.timestamp_basis !== "bar_start" ||
    market.sha256 !== request.data.sha256
  )
    throw Error("Mismatched model or input data");
  const bars = market.candles.map((c) => ({
    close: c.prices[3],
    high: c.prices[1],
    low: c.prices[2],
    volume: c.prices[4],
  }));
  const signals = declarationSignals(declaration, bars, request.spec.fast, request.spec.slow);
  const index = new Map(market.candles.map((c, i) => [c.date, i]));
  const exported = report.execution_export;
  const findings = (exported?.orders ?? []).map((o) => {
    const date = o.time_create_native.slice(0, 10),
      i = index.get(date);
    const observed = signals[i] ?? null;
    const expected =
      o.side === "Buy" && o.leg === "open" ? "enter" : o.side === "Sell" && o.leg === "close" ? "exit" : null;
    return {
      ref: o.order_ref,
      archive_bar_label: o.time_create_native,
      state: o.state,
      side: o.side,
      leg: o.leg,
      expected,
      observed,
      matches: expected !== null && expected === observed,
    };
  });
  return {
    id,
    fast: request.spec.fast,
    slow: request.spec.slow,
    from: meta.from_date,
    to: meta.to_date,
    bars: bars.length,
    execution_export_complete: exported?.complete === true,
    order_count: findings.length,
    matching_order_labels: findings.filter((f) => f.matches).length,
    fill_count: exported?.rows?.length ?? null,
    net_profit_native: report.statistics_full?.profit_abs ?? null,
    mismatches: findings.filter((f) => !f.matches),
    signal_clock_basis: "NATIVE_BAR_LABEL_ONLY",
    artifact_hashes: Object.fromEntries(meta.files.map((f) => [f.name, f.sha256])),
  };
}
async function optionalRead(path) {
  try {
    return await read(path);
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error;
  }
}
const results = [];
for (const entry of await readdir(archive, { withFileTypes: true })) {
  if (!entry.isDirectory() || !/^workflow_[0-9a-f]{32}$/.test(entry.name)) continue;
  const path = join(archive, entry.name),
    plan = await read(join(path, "plan.json"));
  const model = plan.generation?.model;
  if (!expandedModels.includes(model)) throw Error("Unexpected workflow model in isolated archive");
  const generation = await optionalRead(join(path, "generation.json"));
  const initialRef = await optionalRead(join(path, "initial.json"));
  const summary = await optionalRead(join(path, "summary.json"));
  const failure = await optionalRead(join(path, "failure.json"));
  const common = {
    model,
    workflow: entry.name,
    report_contract: plan.calibration.report_contract ?? "native-filtered-v1",
    prior_workflow: plan.prior_workflow ?? null,
    plan_sha256: sha(await readFile(join(path, "plan.json"))),
    generated_id: generation?.id ?? null,
    source_sha256: generation?.source_sha256 ?? null,
    engine_sha256: generation?.compilation?.engine_sha256 ?? null,
  };
  if (!summary) {
    const initial =
      initialRef && generation
        ? await checkSignals(initialRef.run, generation.declaration, generation.id)
        : null;
    let optimizer = null;
    const id = failure?.error?.match(/opt_[a-f0-9]{32}/)?.[0];
    if (id) {
      const meta = await getExperiment(archive, id);
      if (
        meta.kind !== "optimization" ||
        meta.status !== "failed" ||
        meta.instrument !== "SBER" ||
        !(await developmentDataAllowed(archive, meta.instrument, meta.from_date, meta.to_date))
      )
        throw Error("Failed optimizer scope mismatch");
      const raw = meta.files.some((f) => f.name === "osoptimizer-report.json")
        ? await getExperimentArtifact(archive, id, "osoptimizer-report.json")
        : null;
      optimizer = {
        id,
        status: meta.status,
        phase_rows:
          raw?.fazes.map((f) => ({
            phase: f.type,
            rows: f.reports.length,
            trades: f.reports.map((r) => r.positions_count),
          })) ?? null,
        artifact_hashes: Object.fromEntries(meta.files.map((f) => [f.name, f.sha256])),
      };
    }
    results.push({
      ...common,
      status: failure ? "FAILED_ARCHIVED" : "IN_PROGRESS",
      initial,
      optimizer,
      reason: failure?.error ?? null,
    });
    continue;
  }
  if (summary.status !== "completed") throw Error("Unexpected completed workflow summary");
  if (
    summary.generated.model !== model ||
    !summary.generated.declaration ||
    summary.generated.declaration.signal !== model
  )
    throw Error("Generation declaration mismatch");
  const optimizer = await loadRun(summary.calibration, "optimization");
  const validation = await loadRun(summary.validation, "validation");
  const validationReport = await getExperimentArtifact(archive, summary.validation, "summary.json");
  const scenarios = [];
  for (const s of validationReport.scenarios) {
    if (s.status === "completed")
      scenarios.push({
        name: s.name,
        status: s.status,
        signal_check: await checkSignals(s.run, summary.generated.declaration, summary.generated.id),
      });
    else scenarios.push({ name: s.name, status: s.status, reason: s.reason });
  }
  const initial = await checkSignals(summary.initial, summary.generated.declaration, summary.generated.id);
  const workflowSummary = await readFile(join(summary.folder, "summary.json"));
  results.push({
    ...common,
    status: "COMPLETED_DEVELOPMENT_SCREENING",
    generated_id: summary.generated.id,
    source_sha256: summary.generated.source_sha256,
    engine_sha256: summary.generated.compilation.engine_sha256,
    initial,
    optimizer: {
      id: optimizer.id ?? summary.calibration,
      artifact_hashes: Object.fromEntries(optimizer.files.map((f) => [f.name, f.sha256])),
    },
    validation: {
      id: validation.id ?? summary.validation,
      verdict: validationReport.verdict,
      frozen: validationReport.frozen,
      scenarios,
      artifact_hashes: Object.fromEntries(validation.files.map((f) => [f.name, f.sha256])),
    },
    workflow_sha256: sha(workflowSummary),
  });
}
results.sort(
  (a, b) =>
    expandedModels.indexOf(a.model) - expandedModels.indexOf(b.model) ||
    a.report_contract.localeCompare(b.report_contract),
);
console.log(
  JSON.stringify(
    {
      classification: "DEVELOPMENT_DIAGNOSTIC_ONLY",
      permits_admission: false,
      protocol_sha256: sha(protocolBytes),
      results,
      notes: [
        "An order label is the native candle time, not observed exchange signal publication or actual execution.",
        "The TS predicate checks decisions; it does not reproduce exchange queue, costs or account-level corporate events.",
        "Development screening reuses previously seen data, so it is not an independent sealed holdout.",
      ],
    },
    null,
    2,
  ),
);
