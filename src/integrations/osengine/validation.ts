// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";
import { developmentDataAllowed } from "./data-exposure.js";
import { conditionalExecutionModel, NATIVE_MARKET_STRESS_MODEL } from "./execution-model.js";
import { assertPinnedNativeEngine } from "./experiment-provenance.js";
import { archiveExperiment, getExperimentArtifact } from "./experiment-store.js";
import { checkDevelopmentArchive } from "./final-registry.js";
import { generatedProfile } from "./generated-profile.js";
import { normalizeOptimizerReport, optimizerInput, phaseSchema } from "./optimizer-report.js";
import type { PinnedOsDataDataset } from "./osdata.js";
import { runTesterExperiment } from "./tester.js";
import { validationBenchmarks } from "./validation-benchmarks.js";

export const validationInput = z
  .strictObject({
    calibration_run: z.string().regex(/^opt_[0-9a-f]{32}$/),
    from: z.iso.date(),
    to: z.iso.date(),
    min_trades: z.number().int().min(1).max(1000),
    max_drawdown_percent: z.number().positive().max(100),
    commission_stress_multiplier: z.number().gt(1).max(5),
    extra_slippage_steps: z.number().int().min(1).max(30),
    native_slippage_policy: z.literal(NATIVE_MARKET_STRESS_MODEL).optional(),
    conditional_execution_model: conditionalExecutionModel.optional(),
  })
  .refine((x) => x.from < x.to, "Expected strictly increasing holdout dates");

const position = z.object({
  state: z.string(),
  close_time: z.string(),
  profit_abs: z.number(),
  volume: z.number().optional(),
  commission: z.number().optional(),
});
export function realizedEquity(raw: unknown, startCapital: number, net: number) {
  const report = z.object({ positions: z.array(position), cash_flows: z.array(z.unknown()) }).parse(raw);
  const closed = report.positions.filter((p) => p.state === "Done");
  const pnlByDate = new Map<string, number>();
  for (const p of closed) {
    const date = z.iso.date().parse(p.close_time.slice(0, 10));
    pnlByDate.set(date, (pnlByDate.get(date) ?? 0) + p.profit_abs);
  }
  let equity = startCapital,
    peak = startCapital,
    drawdown = 0;
  const months: Record<string, number> = {};
  for (const [date, pnl] of [...pnlByDate].sort(([a], [b]) => a.localeCompare(b))) {
    const month = date.slice(0, 7);
    months[month] = (months[month] ?? 0) + pnl;
    equity += pnl;
    peak = Math.max(peak, equity);
    drawdown = Math.max(drawdown, (100 * (peak - equity)) / peak);
  }
  const unsettled = report.positions.filter(
    (p) => p.state !== "Done" && !(p.volume === 0 && p.profit_abs === 0 && p.commission === 0),
  );
  const reconciled =
    Math.abs(equity - startCapital - net) < 0.0001 &&
    unsettled.length === 0 &&
    report.cash_flows.length === 0;
  const gains = Object.values(months).filter((pnl) => pnl > 0);
  const totalGains = gains.reduce((sum, pnl) => sum + pnl, 0);
  return {
    reconciled,
    closed_trades: closed.length,
    unsettled_positions: unsettled.length,
    ignored_unfilled_orders: report.positions.length - closed.length - unsettled.length,
    drawdown_percent: reconciled ? drawdown : null,
    drawdown_basis:
      "Closed positions by Moscow date, including reported commissions; no intraday mark-to-market",
    monthly_net_pnl_rub: months,
    largest_positive_month_share: totalGains > 0 ? Math.max(...gains) / totalGains : null,
  };
}

export async function runOsEngineValidation(env: NodeJS.ProcessEnv, path: string, root: string) {
  return runValidation(env, JSON.parse(await readFile(path, "utf8")), root);
}

/** A pinned workflow must not silently fetch a second, unpinned market series. */
export async function validationBenchmarkEvidence(
  ticker: string,
  from: string,
  to: string,
  signal: AbortSignal | undefined,
  pinned: boolean,
  fetcher = validationBenchmarks,
) {
  if (pinned) return null;
  return fetcher(ticker, from, to, signal);
}

export async function runValidation(
  env: NodeJS.ProcessEnv,
  input: unknown,
  root: string,
  signal?: AbortSignal,
  archivedCalibration = false,
  options: { expectedDataset?: PinnedOsDataDataset; expectedEngineVersion?: string } = {},
) {
  const plan = validationInput.parse(input);
  const run = `val_${randomUUID().replaceAll("-", "")}`;
  const folder = join(root, run);
  const calibration = join(root, plan.calibration_run);
  const archived = await checkDevelopmentArchive(root, plan.calibration_run);
  const calibrationFile = async (name: string) =>
    archivedCalibration || archived
      ? getExperimentArtifact(root, plan.calibration_run, name)
      : load(calibration, name);
  const spec = optimizerInput.parse(await calibrationFile("request.json"));
  if (!(await developmentDataAllowed(root, spec.ticker, spec.from, spec.to)))
    throw Error("Protected final evidence cannot be used as a development prerequisite");
  const strategy = spec.generated_id
    ? generatedProfile(spec.generated_id).strategy
    : (spec.strategy ?? "IntersectionOfTwoEma");
  if (plan.from <= spec.to) throw new Error("Final holdout must start after the entire calibration window.");
  if (
    spec.commission_percent * plan.commission_stress_multiplier > 10 ||
    spec.slippage_steps + plan.extra_slippage_steps > 100
  )
    throw new Error("Stress costs exceed the supported tester range.");
  const config = z
    .object({ phases: z.array(phaseSchema) })
    .parse(await calibrationFile("optimizer-config.json"));
  z.object({ status: z.literal("completed"), run: z.literal(plan.calibration_run) }).parse(
    await calibrationFile("summary.json"),
  );
  const phases = normalizeOptimizerReport(
    await calibrationFile("osoptimizer-report.json"),
    spec,
    config.phases,
  );
  const training = phases.filter(({ type }) => type === "InSample");
  const frozen = training.at(-1)?.candidates.find(({ eligible }) => eligible);
  const folds = training.map((phase) => {
    const selected = phase.candidates.find(({ eligible }) => eligible);
    const next = phases[phases.indexOf(phase) + 1];
    const forward = next?.type === "OutOfSample" ? next : undefined;
    const oos = forward?.candidates.find(
      ({ fast, slow }) => fast === selected?.fast && slow === selected.slow,
    );
    const neighbours = selected
      ? phase.candidates.filter(
          (candidate) =>
            (Math.abs(candidate.fast - selected.fast) === spec.fast.step &&
              candidate.slow === selected.slow) ||
            (Math.abs(candidate.slow - selected.slow) === spec.slow.step && candidate.fast === selected.fast),
        )
      : [];
    return {
      from: phase.time_start,
      to: phase.time_end,
      selected: selected ?? null,
      forward_from: forward?.time_start,
      forward_to: forward?.time_end,
      forward: oos ?? null,
      profitable_neighbours: neighbours.filter(({ eligible, net_profit }) => eligible && net_profit > 0)
        .length,
      neighbours: neighbours.length,
    };
  });
  await mkdir(folder, { recursive: true });
  const save = (name: string, value: unknown) =>
    writeFile(join(folder, name), JSON.stringify(value, null, 2));
  // Persist the selection and criteria before making any holdout request.
  await save("plan.json", { ...plan, ticker: spec.ticker, frozen, folds });

  const scenarios = [];
  if (frozen) {
    const base = {
      ticker: spec.ticker,
      from: plan.from,
      to: plan.to,
      capital: spec.capital,
      fast: frozen.fast,
      slow: frozen.slow,
      strategy: spec.strategy,
      generated_id: spec.generated_id,
      source: "osdata",
      commission_percent: spec.commission_percent,
      slippage_steps: spec.slippage_steps,
      ...(plan.native_slippage_policy ? { native_slippage_policy: plan.native_slippage_policy } : {}),
      ...(plan.conditional_execution_model
        ? { conditional_execution_model: plan.conditional_execution_model }
        : {}),
    };
    for (const [name, settings] of [
      ["base", base],
      [
        "higher_commission",
        { ...base, commission_percent: spec.commission_percent * plan.commission_stress_multiplier },
      ],
      ["higher_slippage", { ...base, slippage_steps: spec.slippage_steps + plan.extra_slippage_steps }],
    ] as const) {
      try {
        if (options.expectedEngineVersion) await assertPinnedNativeEngine(env, options.expectedEngineVersion);
        const result = await runTesterExperiment(env, settings, root, signal, options);
        const net = z.number().parse(result.metrics.net_profit);
        const equity = realizedEquity(await load(result.folder, "ostester-report.json"), spec.capital, net);
        scenarios.push({
          status: "completed" as const,
          name,
          run: result.run,
          data: result.data,
          metrics: { ...result.metrics, net_profit: net },
          equity,
          independent_equity: result.independent_equity,
          execution_coverage: result.execution_coverage,
          return_on_start_capital_percent: (100 * net) / spec.capital,
        });
      } catch (error) {
        signal?.throwIfAborted();
        scenarios.push({
          status: "unavailable" as const,
          name,
          reason: error instanceof Error ? error.message : String(error),
        });
        break;
      }
    }
  }
  const base = scenarios.find((scenario) => scenario.name === "base" && scenario.status === "completed");
  if (base?.status === "completed")
    await copyFile(join(root, base.run, "provenance.json"), join(folder, "provenance.json")).catch(() => {});
  const benchmarks =
    base?.status === "completed"
      ? await validationBenchmarkEvidence(
          spec.ticker,
          base.data.first,
          base.data.last,
          signal,
          Boolean(options.expectedDataset),
        )
      : null;
  const comparison =
    benchmarks?.status === "complete" &&
    base?.status === "completed" &&
    benchmarks.equity.start_close !== null &&
    benchmarks.equity.gross_return_percent !== null &&
    benchmarks.index.gross_return_percent !== null
      ? {
          basis:
            "Buy & hold one share and price index at the same starting notional; benchmarks before costs and distributions",
          date_from: base.data.first,
          date_to: base.data.last,
          strategy_percent: base.return_on_start_capital_percent,
          buy_hold_percent:
            (benchmarks.equity.gross_return_percent * benchmarks.equity.start_close) / spec.capital,
          index_percent:
            (benchmarks.index.gross_return_percent * benchmarks.equity.start_close) / spec.capital,
        }
      : null;
  const decision = decideValidation(plan, scenarios, folds, comparison);
  const marked = confirmMarkedValidation(
    decision,
    scenarios.map((s) => (s.status === "completed" ? s.independent_equity : null)),
    plan.max_drawdown_percent,
  );
  const { verdict, reasons } = screeningValidationVerdict(
    marked,
    scenarios.length === 3 &&
      scenarios.every((s) => s.status === "completed" && s.execution_coverage.verified),
  );
  const result = {
    status: "completed",
    verdict,
    reasons,
    run,
    strategy,
    ticker: spec.ticker,
    calibration_run: plan.calibration_run,
    frozen,
    folds,
    scenarios,
    benchmarks,
    ...(options.expectedDataset ? { benchmark_status: "UNAVAILABLE_OFFLINE_PINNED" } : {}),
    comparison,
  };
  await save("summary.json", result);
  await archiveExperiment(root, run);
  return result;
}

/** Native screening can pass its own gates; only the independent final controller
 * may grant ACCEPT. CLI, chat, generation and ARC share this archive writer. */
export function screeningValidationVerdict(
  marked: { verdict: "ACCEPT" | "REJECT" | "NEEDS_MORE_TESTING"; reasons: string[] },
  verifiedFillCoverage: boolean,
) {
  if (marked.verdict !== "ACCEPT") return marked;
  const reason = verifiedFillCoverage
    ? "Preliminary validation gates passed; independent final admission is required"
    : "Per-fill chronology, execution price and costs must be independently verified for every scenario";
  return { verdict: "NEEDS_MORE_TESTING" as const, reasons: [...marked.reasons, reason] };
}

/** Closed-trade drawdown cannot override independently observed open-position risk. */
export function confirmMarkedValidation(
  decision: { verdict: "ACCEPT" | "REJECT" | "NEEDS_MORE_TESTING"; reasons: string[] },
  audits: (null | {
    status: string;
    equity_complete: boolean;
    native_reconciled: boolean | null;
    confirmed_drawdown: number | null;
    metrics: unknown;
  })[],
  maxDrawdownPercent: number,
) {
  for (const audit of audits) {
    const metrics = z
      .object({ status: z.literal("COMPUTED"), max_drawdown: z.number().nonnegative() })
      .safeParse(audit?.metrics);
    if (metrics.success && metrics.data.max_drawdown * 100 > maxDrawdownPercent)
      return {
        verdict: "REJECT" as const,
        reasons: ["Independent marked equity exceeds the preregistered drawdown limit."],
      };
  }
  const complete =
    audits.length === 3 &&
    audits.every(
      (a) =>
        a?.status === "COMPUTED" &&
        a.equity_complete &&
        a.native_reconciled === true &&
        a.confirmed_drawdown !== null,
    );
  return decision.verdict === "ACCEPT" && !complete
    ? {
        verdict: "NEEDS_MORE_TESTING" as const,
        reasons: [
          "Independent marked equity, execution reconciliation or calendar/corporate coverage is incomplete.",
          ...decision.reasons,
        ],
      }
    : decision;
}

type GateScenario =
  | { status: "unavailable" }
  | { status: "completed"; equity: ReturnType<typeof realizedEquity>; metrics: { net_profit: number } };
type GateFold = { forward: null | { trades: number; net_profit: number }; profitable_neighbours: number };
type Comparison = { strategy_percent: number; buy_hold_percent: number; index_percent: number };
export function decideValidation(
  plan: { min_trades: number; max_drawdown_percent: number },
  scenarios: GateScenario[],
  folds: GateFold[],
  comparison: Comparison | null,
) {
  const sufficient = scenarios.filter(
    (s): s is Extract<GateScenario, { status: "completed" }> =>
      s.status === "completed" && s.equity.reconciled && s.equity.closed_trades >= plan.min_trades,
  );
  if (
    sufficient.some(
      (s) => s.metrics.net_profit <= 0 || (s.equity.drawdown_percent ?? 0) > plan.max_drawdown_percent,
    )
  )
    return {
      verdict: "REJECT" as const,
      reasons: ["A holdout scenario with sufficient closed trades failed the profit or drawdown threshold."],
    };
  if (
    sufficient.length !== 3 ||
    folds.length < 2 ||
    folds.some(({ forward }) => !forward || forward.trades < plan.min_trades) ||
    !comparison
  )
    return {
      verdict: "NEEDS_MORE_TESTING" as const,
      reasons: ["There is insufficient comparable holdout, stress, walk-forward or benchmark evidence."],
    };
  if (
    folds.some(
      ({ forward, profitable_neighbours }) => (forward?.net_profit ?? 0) <= 0 || profitable_neighbours === 0,
    ) ||
    comparison.strategy_percent <= Math.max(comparison.buy_hold_percent, comparison.index_percent)
  )
    return {
      verdict: "REJECT" as const,
      reasons: ["Walk-forward, neighbour stability or benchmark criteria failed."],
    };
  return {
    verdict: "ACCEPT" as const,
    reasons: ["Historical holdout, stress, walk-forward and benchmark thresholds passed."],
  };
}

async function load(folder: string, name: string): Promise<unknown> {
  return JSON.parse(await readFile(join(folder, name), "utf8"));
}
