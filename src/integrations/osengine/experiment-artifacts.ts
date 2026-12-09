// SPDX-License-Identifier: Apache-2.0
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { join, relative } from "node:path";
import { isRecord } from "../../config/json.js";

type Row = Record<string, unknown>;
type Kind = "backtest" | "optimization" | "validation" | "allocation";

export type ExperimentArtifacts = {
  id: string;
  kind: Kind;
  status: string;
  createdAt: string;
  instrument: string | null;
  market: string | null;
  strategy: string | null;
  strategyVersion: string | null;
  engineVersion: string | null;
  mcpApiVersion: string | null;
  from: string | null;
  to: string | null;
  timeframe: string | null;
  datasets: { fingerprint: string; metadata: Row }[];
  parameters: Row | null;
  metrics: Record<string, number | null>;
  verdict: string | null;
  parentId: string | null;
  files: { name: string; sha256: string; body: string }[];
};

const FILES: Record<Kind, readonly string[]> = {
  backtest: [
    "submitted-request.json",
    "request.json",
    "tester-config.json",
    "ostester-report.json",
    "robot-journal.json",
    "summary.json",
    "failure.json",
    "provenance.json",
    "dataset.json",
    "market-observations.json",
    "calendar.json",
    "corporate-actions.json",
    "independent-equity.json",
    "terminal-reconciliation.json",
    "native-conditional-trace.json",
    "conditional-execution-evidence.json",
    "event-source.json",
    "event-ledger.json",
  ],
  optimization: [
    "request.json",
    "dataset.json",
    "optimizer-config.json",
    "osoptimizer-report.json",
    "summary.json",
    "failure.json",
    "restore-warning.json",
    "provenance.json",
  ],
  validation: ["plan.json", "summary.json", "failure.json", "provenance.json"],
  allocation: ["request.json", "inputs.json", "summary.json", "failure.json", "osengine-results.json"],
};
const INPUT: Record<Kind, readonly string[]> = {
  backtest: [
    "ticker",
    "source",
    "from",
    "to",
    "capital",
    "fast",
    "slow",
    "commission_percent",
    "slippage_steps",
    "strategy",
    "generated_id",
    "hypothesis",
    "timeframe",
    "position_sizing",
    "execution_model",
    "conditional_execution_model",
    "native_slippage_policy",
  ],
  optimization: [
    "ticker",
    "strategy",
    "generated_id",
    "hypothesis",
    "from",
    "to",
    "capital",
    "fast",
    "slow",
    "commission_percent",
    "slippage_steps",
    "phases",
    "filters",
    "report_contract",
  ],
  validation: [
    "calibration_run",
    "from",
    "to",
    "min_trades",
    "max_drawdown_percent",
    "commission_stress_multiplier",
    "extra_slippage_steps",
    "conditional_execution_model",
    "native_slippage_policy",
  ],
  allocation: ["source", "engine", "settings", "limits", "candidates"],
};
const DATASET = [
  "source",
  "ticker",
  "market",
  "board",
  "timeframe",
  "date_label",
  "requested_from",
  "requested_to",
  "first",
  "last",
  "first_timestamp",
  "last_timestamp",
  "candles",
  "omitted",
  "gaps_over_three_days",
  "calendar_verified",
  "corporate_adjustments",
  "quality",
  "name",
  "setName",
  "sha256",
] as const;
const TESTER_METRICS = [
  "net_profit",
  "net_profit_percent_osengine",
  "net_profit_percent",
  "trades",
  "deals_count",
  "commission",
  "profit_factor",
  "max_drawdown_percent_osengine",
  "max_drawdown_percent",
  "sharpe_osengine",
  "sharpe",
  "win_rate_percent",
  "capital_utilization_percent",
] as const;
const RUN_ID = /^(ta|opt|val|alloc)_[0-9a-f]{32}$/;
const MAX_FILE_BYTES = 8 * 1024 * 1024;
const MAX_TOTAL_BYTES = 24 * 1024 * 1024;
const SENSITIVE_FIELDS = new Set([
  "authorization",
  "authorizationcode",
  "headers",
  "cookie",
  "cookies",
  "setcookie",
  "credential",
  "credentials",
  "token",
  "secret",
  "sessionid",
  "history",
  "chathistory",
]);
const SECRET_FIELD_SUFFIX = /(?:apikey|apitoken|accesstoken|refreshtoken|clientsecret|password|privatekey)$/;

/** Import app-created JSON reports, without walking arbitrary subdirectories or reading credentials/history. */
export async function readExperimentArtifacts(root: string, id: string): Promise<ExperimentArtifacts | null> {
  const prefix = RUN_ID.exec(id)?.[1];
  if (!prefix) return null;
  const kind: Kind =
    prefix === "ta"
      ? "backtest"
      : prefix === "opt"
        ? "optimization"
        : prefix === "val"
          ? "validation"
          : "allocation";
  const rootInfo = await existsInfo(root);
  if (!rootInfo) return null;
  if (!rootInfo.isDirectory() || rootInfo.isSymbolicLink())
    throw new Error("Unsafe OsEngine experiments directory.");
  const base = await realpath(root);
  const runPath = join(base, id);
  const runInfo = await existsInfo(runPath);
  if (!runInfo) return null;
  if (!runInfo.isDirectory() || runInfo.isSymbolicLink() || relative(base, await realpath(runPath)) !== id)
    throw new Error("Unsafe OsEngine experiment directory.");
  if (
    !(await existsInfo(join(runPath, "summary.json"))) &&
    !(await existsInfo(join(runPath, "failure.json")))
  )
    return null;

  const files: ExperimentArtifacts["files"] = [];
  const json = new Map<string, Row>();
  let bytes = 0;
  let earliest = Infinity;
  for (const name of FILES[kind]) {
    const file = await readJson(runPath, name, Math.min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - bytes));
    if (!file) continue;
    if (file.value.run !== undefined && file.value.run !== id)
      throw new Error(`OsEngine artifact ${name} belongs to another experiment.`);
    files.push({ name, body: file.body, sha256: file.sha256 });
    json.set(name, file.value);
    bytes += file.size;
    earliest = Math.min(earliest, file.mtimeMs);
  }
  const summary = json.get("summary.json");
  const failure = json.get("failure.json");
  if (!summary && !failure) return null;
  const currentRun = await existsInfo(runPath);
  if (
    !currentRun?.isDirectory() ||
    currentRun.isSymbolicLink() ||
    !sameIdentity(runInfo, currentRun) ||
    relative(base, await realpath(runPath)) !== id
  )
    throw new Error("Unsafe OsEngine experiment directory.");
  const provenance = json.get("provenance.json");
  const request = json.get("request.json") ?? json.get("submitted-request.json");
  if (
    kind === "allocation" &&
    (request?.source !== "archived" || (summary ?? failure)?.source !== "archived")
  )
    return null;
  const plan = json.get("plan.json");
  const spec = kind === "validation" ? plan : kind === "backtest" ? object(request?.spec) : request;
  const scenarios = kind === "validation" ? rows(summary?.scenarios) : [];
  const data =
    kind === "validation"
      ? scenarios.flatMap((entry) => rows([entry.data]))
      : rows([summary?.data, request?.data, json.get("dataset.json")]);
  const datasets = new Map<string, Row>();
  for (const item of data) {
    const fingerprint = string(item.sha256)?.toLowerCase();
    if (fingerprint && /^[0-9a-f]{64}$/.test(fingerprint) && !datasets.has(fingerprint))
      datasets.set(fingerprint, pick(item, DATASET));
  }
  if (kind === "allocation")
    for (const evidence of rows(summary?.evidence)) {
      for (const role of ["calibration", "evaluation"] as const) {
        const fingerprint = string(evidence[`${role}_fingerprint`]);
        if (fingerprint && /^[0-9a-f]{64}$/.test(fingerprint) && !datasets.has(fingerprint))
          datasets.set(fingerprint, { role });
      }
    }
  const firstDataset = data[0];
  const board = string(firstDataset?.board);
  const parentId =
    kind === "validation" ? (string(plan?.calibration_run) ?? string(summary?.calibration_run)) : null;
  const parameters = spec ? pick(spec, INPUT[kind]) : null;
  const verdict = string(summary?.verdict);

  return {
    id,
    kind,
    status: failure ? "failed" : (string(summary?.status) ?? "unknown"),
    createdAt:
      timestamp(request?.created_at) ??
      timestamp(plan?.created_at) ??
      timestamp(summary?.created_at) ??
      timestamp(failure?.created_at) ??
      new Date(earliest).toISOString(),
    instrument:
      string(spec?.ticker) ?? string(plan?.ticker) ?? string(summary?.ticker) ?? string(firstDataset?.ticker),
    market:
      string(firstDataset?.market) ??
      (board === "TQBR" || board === "SNDX" || kind === "allocation" ? "MOEX" : null),
    strategy:
      string(summary?.strategy) ??
      string(request?.strategy) ??
      string(plan?.strategy) ??
      (kind === "allocation" ? "HRP" : null),
    strategyVersion:
      string(provenance?.strategy_version) ??
      string(summary?.strategy_version) ??
      string(request?.strategy_version) ??
      string(plan?.strategy_version),
    engineVersion:
      string(provenance?.engine_version) ??
      string(request?.osengine_version) ??
      string(summary?.osengine_version) ??
      string(plan?.osengine_version),
    mcpApiVersion:
      string(provenance?.mcp_api_version) ??
      string(summary?.mcp_api_version) ??
      string(request?.mcp_api_version) ??
      string(plan?.mcp_api_version),
    from: date(spec?.from) ?? date(firstDataset?.requested_from),
    to: date(spec?.to) ?? date(firstDataset?.requested_to),
    timeframe: string(firstDataset?.timeframe),
    datasets: Array.from(datasets, ([fingerprint, metadata]) => ({ fingerprint, metadata })),
    parameters: parameters && Object.keys(parameters).length > 0 ? parameters : null,
    metrics: extractMetrics(kind, summary, scenarios),
    verdict: verdict && ["ACCEPT", "REJECT", "NEEDS_MORE_TESTING"].includes(verdict) ? verdict : null,
    parentId: parentId && /^opt_[0-9a-f]{32}$/.test(parentId) ? parentId : null,
    files,
  };
}

async function existsInfo(path: string): Promise<Stats | undefined> {
  try {
    return await lstat(path);
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readJson(root: string, name: string, limit: number) {
  const path = join(root, name);
  const listed = await existsInfo(path);
  if (!listed) return undefined;
  const unsafe = () => new Error(`Unsafe OsEngine artifact: ${name}.`);
  if (
    !listed.isFile() ||
    listed.isSymbolicLink() ||
    listed.nlink !== 1 ||
    relative(root, await realpath(path)) !== name
  )
    throw unsafe();
  if (listed.size > limit) throw new Error(`OsEngine artifact size limit exceeded: ${name}.`);

  const handle = await open(path, "r");
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.nlink !== 1 || !sameFile(before, listed)) throw unsafe();
    // Limit actual bytes read even if a competing process appends data after stat().
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const { bytesRead } = await handle.read(buffer, size, buffer.length - size, size);
      if (bytesRead === 0) break;
      size += bytesRead;
    }
    const after = await handle.stat();
    const current = await existsInfo(path);
    if (
      !current?.isFile() ||
      current.isSymbolicLink() ||
      size !== before.size ||
      !sameFile(before, after) ||
      !sameFile(after, current) ||
      after.nlink !== 1 ||
      current.nlink !== 1 ||
      relative(root, await realpath(path)) !== name
    )
      throw unsafe();
    const raw = buffer.subarray(0, size);
    const body = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(raw);
    let value: unknown;
    try {
      value = JSON.parse(body.replace(/^\uFEFF/, ""));
    } catch {
      throw new Error(`Invalid OsEngine JSON artifact: ${name}.`);
    }
    if (!isRecord(value)) throw new Error(`Expected an OsEngine JSON object: ${name}.`);
    if (hasSensitiveField(value)) throw unsafe();
    return {
      value,
      body,
      size,
      sha256: createHash("sha256").update(raw).digest("hex"),
      mtimeMs: after.mtimeMs,
    };
  } finally {
    await handle.close();
  }
}

function sameFile(a: Stats, b: Stats) {
  return sameIdentity(a, b) && a.size === b.size && a.mtimeMs === b.mtimeMs && a.ctimeMs === b.ctimeMs;
}

function sameIdentity(a: Stats, b: Stats) {
  return a.dev === b.dev && a.ino === b.ino;
}

function hasSensitiveField(value: unknown): boolean {
  const pending = [value];
  while (pending.length > 0) {
    const item = pending.pop();
    if (Array.isArray(item)) {
      for (const child of item) pending.push(child);
    } else if (isRecord(item)) {
      for (const [field, child] of Object.entries(item)) {
        const name = field.replace(/[^a-z0-9]/gi, "").toLowerCase();
        if (SENSITIVE_FIELDS.has(name) || SECRET_FIELD_SUFFIX.test(name)) return true;
        pending.push(child);
      }
    }
  }
  return false;
}

function extractMetrics(kind: Kind, summary: Row | undefined, scenarios: Row[]) {
  const metrics: ExperimentArtifacts["metrics"] = {};
  const add = (name: string, value: unknown) => {
    if (value === null || (typeof value === "number" && Number.isFinite(value))) metrics[name] = value;
  };
  const copy = (row: Row | undefined, keys: readonly string[], prefix = "") => {
    for (const name of keys) add(`${prefix}${name}`, row?.[name]);
  };

  if (kind === "backtest") copy(object(summary?.metrics), TESTER_METRICS);
  if (kind === "allocation")
    copy(object(summary?.replay), [
      "initial_capital",
      "final_equity",
      "drawdown_fraction",
      "return_fraction",
      "max_concurrent",
    ]);
  if (kind === "optimization") {
    add("pass_count_estimate", summary?.pass_count_estimate);
    if (Array.isArray(summary?.phases)) {
      const phases = rows(summary.phases);
      add("phase_count", phases.length);
      add(
        "reported_passes",
        phases.reduce((total, phase) => total + rows(phase.candidates).length, 0),
      );
      const training = phases.filter((phase) => phase.type === "InSample").at(-1);
      const best = rows(training?.candidates).find((candidate) => candidate.eligible === true);
      copy(
        best,
        [
          "fast",
          "slow",
          "trades",
          "net_profit",
          "net_profit_percent",
          "max_drawdown_percent",
          "profit_factor",
          "sharpe",
        ],
        "best_in_sample_",
      );
    }
  }
  if (kind === "validation") {
    for (const name of ["base", "higher_commission", "higher_slippage"]) {
      const scenario = scenarios.find((entry) => entry.name === name && entry.status === "completed");
      if (!scenario) continue;
      const prefix = name === "base" ? "" : `${name}_`;
      copy(object(scenario.metrics), TESTER_METRICS, prefix);
      add(`${prefix}return_on_start_capital_percent`, scenario.return_on_start_capital_percent);
      add(`${prefix}realized_drawdown_percent`, object(scenario.equity)?.drawdown_percent);
    }
    copy(object(summary?.comparison), ["strategy_percent", "buy_hold_percent", "index_percent"]);
  }
  return metrics;
}

function pick(row: Row, keys: readonly string[]): Row {
  return Object.fromEntries(keys.flatMap((key) => (Object.hasOwn(row, key) ? [[key, row[key]]] : [])));
}

function rows(value: unknown): Row[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function object(value: unknown): Row | undefined {
  return isRecord(value) ? value : undefined;
}

function string(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= 256 ? value.trim() : null;
}

function date(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || !Number.isFinite(Date.parse(value)))
    return null;
  return new Date(value).toISOString().slice(0, 10) === value ? value : null;
}

function timestamp(value: unknown): string | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T/.test(value) || !Number.isFinite(Date.parse(value)))
    return null;
  return new Date(value).toISOString();
}
