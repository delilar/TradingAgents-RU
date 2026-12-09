// SPDX-License-Identifier: Apache-2.0
import { z } from "zod";
import { generatedProfile } from "./generated-profile.js";
import { normalizeOptimizerReport, optimizerGrid, optimizerInput, phaseSchema } from "./optimizer-report.js";
import { researchAxes } from "./research-strategies.js";

export const PARAMETER_EVIDENCE_POLICY = "last-development-is-axis-step-v1";
const basis = "NATIVE_OPTIMIZER_SUMMARY_NOT_MTM" as const;
const sha = /^sha256:[0-9a-f]{64}$/;
const date = z.iso.date();
const object = z.record(z.string(), z.unknown());
type Row = Record<string, unknown>;
type Direction = "FAST_DOWN" | "FAST_UP" | "SLOW_DOWN" | "SLOW_UP";
type Outcome = {
  direction: Direction;
  fast: number;
  slow: number;
  net_return: number | null;
  trades: number | null;
  native_net_profit: number | null;
  reason: string | null;
};
type Omission = Pick<Outcome, "direction" | "fast" | "slow"> & { reason: "OUTSIDE_FROZEN_GRID" };
type Status = "COMPLETE" | "INSUFFICIENT_DATA" | "INVALID_EXPERIMENT";

export type ParameterEvidenceInput = {
  selection: {
    development_run: string;
    ticker: string;
    timeframe: string;
    fast: number;
    slow: number;
    capital: number;
    commission_percent: number;
    slippage_steps: number;
    strategy_version: string;
    engine_version: string;
    holdout_from: string;
    source: string;
    board: string;
    min_trades: number;
  };
  development: { summary?: unknown; plan?: unknown; provenance?: unknown };
  optimizer: {
    request?: unknown;
    config?: unknown;
    report?: unknown;
    summary?: unknown;
    provenance?: unknown;
    dataset?: unknown;
  };
};

class EvidenceError extends Error {
  constructor(
    readonly status: Exclude<Status, "COMPLETE">,
    message: string,
  ) {
    super(message);
  }
}
function invalid(message: string): never {
  throw new EvidenceError("INVALID_EXPERIMENT", message);
}
function missing(message: string): never {
  throw new EvidenceError("INSUFFICIENT_DATA", message);
}
function row(raw: unknown, label: string): Row {
  if (raw === null || raw === undefined) missing(label + " absent");
  const result = object.safeParse(raw);
  if (!result.success) invalid(label + " malformed");
  return result.data;
}
function match(raw: Row, expected: Row, label: string) {
  for (const [key, value] of Object.entries(expected)) {
    if (raw[key] === undefined || raw[key] === null) missing(label + "." + key + " absent");
    if (raw[key] !== value) invalid(label + "." + key + " differs from frozen identity");
  }
}
function day(raw: unknown, label: string) {
  if (raw === undefined || raw === null) missing(label + " missing date");
  if (typeof raw !== "string") invalid(label + " invalid date");
  const result = date.safeParse(raw.slice(0, 10));
  if (!result.success) invalid(label + " invalid date");
  return result.data;
}

/**
 * Reconstruct the frozen one-axis, one-grid-step neighbourhood from the last
 * calibration InSample phase. All artifacts must be read through the caller's
 * immutable archive/hash verification; this pure function does not load data,
 * schedule native passes, select a new winner, or evaluate final admission.
 */
export function collectParameterEvidence(input: ParameterEvidenceInput) {
  const { selection: picked, development, optimizer } = input;
  const neighbours: Outcome[] = [],
    omissions: Omission[] = [];
  const bindings: Row = { development_run: picked.development_run, selection: { ...picked } };
  const reasons: string[] = [];
  const finish = (status: Status) => ({
    status,
    policy: PARAMETER_EVIDENCE_POLICY,
    basis,
    bindings,
    reasons,
    neighbours,
    omissions,
    parameter_neighbour_returns: neighbours.length ? neighbours.map((n) => n.net_return) : null,
    positive_fraction:
      status === "COMPLETE"
        ? neighbours.filter((n) => n.net_return !== null && n.net_return > 0).length / neighbours.length
        : null,
  });
  try {
    const request = row(optimizer.request, "Optimizer request");
    const parsedSpec = optimizerInput.safeParse(request);
    if (!parsedSpec.success) invalid("Optimizer request is not a valid frozen optimizer specification");
    const spec = parsedSpec.data;
    bindings.grid = {
      fast: spec.fast,
      slow: spec.slow,
      from: spec.from,
      to: spec.to,
      filters: spec.filters,
      phases: spec.phases,
    };
    const grid = optimizerGrid(spec);
    if (!grid.keys.has(`${picked.fast}/${picked.slow}`))
      invalid("Frozen candidate is not in the complete calibration grid");
    for (const [direction, fast, slow] of [
      ["FAST_DOWN", picked.fast - spec.fast.step, picked.slow],
      ["FAST_UP", picked.fast + spec.fast.step, picked.slow],
      ["SLOW_DOWN", picked.fast, picked.slow - spec.slow.step],
      ["SLOW_UP", picked.fast, picked.slow + spec.slow.step],
    ] as const) {
      if (!grid.keys.has(`${fast}/${slow}`))
        omissions.push({ direction, fast, slow, reason: "OUTSIDE_FROZEN_GRID" });
      else
        neighbours.push({
          direction,
          fast,
          slow,
          net_return: null,
          trades: null,
          native_net_profit: null,
          reason: "UNVERIFIED_SOURCE",
        });
    }

    const devSummary = row(development.summary, "Development summary");
    const devPlan = row(development.plan, "Development plan");
    if (typeof devPlan.calibration_run !== "string") missing("Development calibration link absent");
    if (!/^opt_[0-9a-f]{32}$/.test(devPlan.calibration_run)) invalid("Development calibration link invalid");
    const calibration = devPlan.calibration_run;
    bindings.calibration_run = calibration;
    const profile = spec.generated_id ? generatedProfile(spec.generated_id) : undefined;
    const strategy = profile?.strategy ?? spec.strategy ?? "IntersectionOfTwoEma";
    const names = profile?.axes ?? researchAxes[spec.strategy ?? "IntersectionOfTwoEma"];
    match(
      devSummary,
      {
        status: "completed",
        run: picked.development_run,
        calibration_run: calibration,
        strategy,
        ticker: picked.ticker,
      },
      "Development summary",
    );
    match(devPlan, { ticker: picked.ticker }, "Development plan");
    const planFrom = day(devPlan.from, "Development plan start"),
      planTo = day(devPlan.to, "Development plan end");
    const sealed = day(picked.holdout_from, "Sealed holdout start");
    if (!(spec.to < planFrom && planFrom < planTo && planTo < sealed))
      invalid("Calibration and validation windows must end strictly before sealed holdout");
    const devChoice = row(devPlan.frozen, "Development plan selection"),
      summaryChoice = row(devSummary.frozen, "Development summary selection");
    const selectedIdentity = { fast: picked.fast, slow: picked.slow, eligible: true };
    match(devChoice, selectedIdentity, "Development plan selection");
    match(summaryChoice, selectedIdentity, "Development summary selection");

    if (!sha.test(picked.strategy_version) || !/\+sha256:[0-9a-f]{64}$/.test(picked.engine_version))
      missing("Frozen strategy or engine content hash unavailable");
    const versionIdentity = {
      strategy_version: picked.strategy_version,
      engine_version: picked.engine_version,
      mcp_api_version: "V2",
    };
    match(row(development.provenance, "Development provenance"), versionIdentity, "Development provenance");
    match(row(optimizer.provenance, "Optimizer provenance"), versionIdentity, "Optimizer provenance");
    bindings.versions = versionIdentity;
    match(
      request,
      {
        ticker: picked.ticker,
        capital: picked.capital,
        commission_percent: picked.commission_percent,
        slippage_steps: picked.slippage_steps,
      },
      "Optimizer request",
    );
    if (picked.timeframe !== "Day" || picked.source !== "MoexDataServer" || picked.board !== "TQBR")
      invalid("Optimizer selection is not from the same daily MoexDataServer TQBR source");
    if (!Array.isArray(devSummary.scenarios)) missing("Development native scenario archive absent");
    const bases = devSummary.scenarios
      .map((s) => row(s, "Development scenario"))
      .filter((s) => s.name === "base");
    if (bases.length !== 1) {
      if (bases.length > 1) invalid("Development scenario contains duplicate native base runs");
      missing("Development native base scenario unavailable");
    }
    match(bases[0]!, { status: "completed" }, "Development native base scenario");
    const baseData = row(bases[0]!.data, "Development native dataset");
    match(
      baseData,
      {
        ticker: picked.ticker,
        source: picked.source,
        board: picked.board,
        timeframe: picked.timeframe,
        requested_from: planFrom,
        requested_to: planTo,
      },
      "Development native dataset",
    );
    const devFirst = day(baseData.first, "Development base first"),
      devLast = day(baseData.last, "Development base last");
    if (devFirst < planFrom || devLast > planTo || devFirst >= devLast || devLast >= sealed)
      invalid("Development native dataset overlaps an unintended window");
    if (typeof baseData.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(baseData.sha256))
      missing("Development native dataset fingerprint absent");
    bindings.development_dataset = {
      run: bases[0]!.run,
      sha256: baseData.sha256,
      first: devFirst,
      last: devLast,
      source: baseData.source,
      board: baseData.board,
    };
    const data = row(optimizer.dataset, "Optimizer dataset");
    if (typeof data.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(data.sha256))
      missing("Optimizer dataset fingerprint unavailable");
    if (typeof data.setName !== "string" || !data.setName.startsWith("Set_"))
      missing("Optimizer dataset set identity unavailable");
    match(
      data,
      {
        ticker: picked.ticker,
        source: picked.source,
        board: picked.board,
        timeframe: picked.timeframe,
        requested_from: spec.from,
        requested_to: spec.to,
      },
      "Optimizer dataset",
    );
    const first = day(data.first, "Dataset first"),
      last = day(data.last, "Dataset last");
    if (first < spec.from || last > spec.to || first >= last || last >= sealed)
      invalid("Optimizer dataset bounds conflict with frozen development window");
    const dataIdentity = {
      sha256: data.sha256,
      setName: data.setName,
      ticker: picked.ticker,
      source: picked.source,
      board: picked.board,
      timeframe: picked.timeframe,
      requested_from: spec.from,
      requested_to: spec.to,
      first,
      last,
    };
    bindings.dataset = dataIdentity;
    const summary = row(optimizer.summary, "Optimizer summary");
    match(
      summary,
      {
        status: "completed",
        run: calibration,
        strategy,
        independent_validation: "not_performed",
        pass_count_estimate: grid.passes,
      },
      "Optimizer summary",
    );
    match(row(summary.data, "Optimizer summary dataset"), dataIdentity, "Optimizer summary dataset");

    const config = row(optimizer.config, "Optimizer config");
    match(config, { passCount: grid.passes }, "Optimizer config");
    match(
      row(config.data, "Optimizer data config"),
      { source_type: "Set", set_name: data.setName.slice(4), type_tester_data: "Candle" },
      "Optimizer data config",
    );
    const storage = row(config.storage, "Optimizer storage");
    match(storage, { is_loaded: true }, "Optimizer storage");
    if (
      day(storage.time_min, "Optimizer storage start") !== first ||
      day(storage.time_max, "Optimizer storage end") !== last
    )
      invalid("Optimizer loaded data bounds conflict with dataset identity");
    match(
      row(config.bot, "Optimizer bot config"),
      { is_loaded: true, strategy_name: strategy },
      "Optimizer bot config",
    );
    match(
      row(config.tab, "Optimizer tab config"),
      { tab_type: "Simple", security_name: picked.ticker + ".txt", time_frame: picked.timeframe },
      "Optimizer tab config",
    );
    match(
      row(config.costs, "Optimizer costs"),
      {
        commission_type: "Percent",
        commission_value: picked.commission_percent,
        order_execution_type: "Intersection",
        slippage_to_simple_order: picked.slippage_steps,
        slippage_to_stop_order: picked.slippage_steps,
        start_deposit: picked.capital,
      },
      "Optimizer costs",
    );
    for (const key of ["clearing", "non_trade_periods"]) {
      const values = row(config.costs, "Optimizer costs")[key];
      if (!Array.isArray(values)) missing("Optimizer costs." + key + " unavailable");
      if (values.length) invalid("Optimizer costs." + key + " differs from configured execution");
    }
    match(
      row(config.charges, "Optimizer charges"),
      { dividends_is_on: false, margin_regime: "Off", taxes_is_on: false },
      "Optimizer charges",
    );
    if (!Array.isArray(config.parameters)) missing("Optimizer grid configuration absent");
    const parameters = config.parameters.map((p) => row(p, "Optimizer parameter"));
    if (parameters.filter((p) => p.on === true).length !== 2) invalid("Optimizer grid active axes mismatch");
    for (const expected of [
      { name: names[0], ...spec.fast, value: spec.fast.start, step_type: "Absolute", on: true },
      { name: names[1], ...spec.slow, value: spec.slow.start, step_type: "Absolute", on: true },
      ...Object.entries({
        Regime: "OnlyLong",
        "Volume type": "Contracts",
        Volume: 1,
        "Order type": "Market",
        "Slippage %": 0,
      }).map(([name, value]) => ({ name, value, on: false })),
    ]) {
      const same = parameters.filter((p) => p.name === expected.name);
      if (!same.length) missing("Optimizer parameter not archived: " + expected.name);
      if (same.length !== 1) invalid("Duplicate optimizer configuration parameter");
      match(same[0]!, expected, "Optimizer parameter " + expected.name);
    }
    match(
      row(config.filters, "Optimizer filters"),
      {
        filter_profit_is_on: false,
        filter_middle_profit_is_on: false,
        filter_deals_count_is_on: true,
        filter_deals_count_value: spec.filters.min_trades,
        filter_profit_factor_is_on: spec.filters.min_profit_factor !== undefined,
        filter_profit_factor_value: spec.filters.min_profit_factor ?? 0,
        filter_max_draw_down_is_on: spec.filters.max_drawdown_percent !== undefined,
        filter_max_draw_down_value: -(spec.filters.max_drawdown_percent ?? 0),
      },
      "Optimizer filters",
    );

    const parsedPhases = z.array(phaseSchema).safeParse(config.phases);
    if (!parsedPhases.success) missing("Optimizer phase schedule unavailable");
    const phases = parsedPhases.data;
    if (phases.length !== grid.phases)
      invalid("Optimizer phase schedule count conflicts with frozen configuration");
    for (const [i, phase] of phases.entries()) {
      const from = day(phase.time_start, "Phase start"),
        to = day(phase.time_end, "Phase end");
      if (
        phase.type !== (i % 2 === 0 ? "InSample" : "OutOfSample") ||
        from < first ||
        to > last ||
        phase.time_start >= phase.time_end ||
        to >= sealed ||
        (i === 0 && from !== first)
      )
        invalid("Optimizer phase schedule is outside the frozen development dataset");
    }
    const phaseIndex = phases.findLastIndex((p) => p.type === "InSample");
    bindings.phase = { index: phaseIndex, ...phases[phaseIndex] };
    const rawReport = row(optimizer.report, "Optimizer report");
    if (!Array.isArray(rawReport.fazes)) missing("Native optimizer phase report unavailable");
    const nativePhases = rawReport.fazes.map((p) => row(p, "Native optimizer phase"));
    // Window conflicts are invalid even when the native result has missing rows.
    for (const [i, native] of nativePhases.entries()) {
      const expected = phases[i];
      if (!expected) invalid("Unexpected native optimizer phase");
      match(
        native,
        {
          type: expected.type,
          time_start: expected.time_start,
          time_end: expected.time_end,
          days: expected.days,
        },
        "Native optimizer phase",
      );
      if (Array.isArray(native.reports))
        for (const raw of native.reports) {
          const nativeRow = row(raw, "Native candidate row");
          if (!Array.isArray(nativeRow.parameters)) continue;
          const reported = nativeRow.parameters.map((p) => row(p, "Native candidate parameter"));
          if (new Set(reported.map((p) => p.name)).size !== reported.length)
            invalid("Duplicate native candidate parameter name");
          for (const [name, value] of Object.entries({
            Regime: "OnlyLong",
            "Volume type": "Contracts",
            Volume: 1,
            "Order type": "Market",
            "Slippage %": 0,
          })) {
            const actual = reported.find((p) => p.name === name);
            if (actual && actual.value !== value)
              invalid("Native candidate fixed execution parameter differs: " + name);
          }
        }
    }
    let normalized: ReturnType<typeof normalizeOptimizerReport>;
    try {
      normalized = normalizeOptimizerReport(rawReport, spec, phases);
    } catch (error) {
      const description = error instanceof Error ? error.message : String(error);
      if (/unexpected or duplicate|different phase window/i.test(description)) invalid(description);
      const nativeRows = nativePhases[phaseIndex]?.reports;
      for (const n of neighbours) {
        const present =
          Array.isArray(nativeRows) &&
          nativeRows.some((raw: unknown) => {
            const candidate = object.safeParse(raw);
            const params = candidate.success
              ? z
                  .array(z.object({ name: z.string(), value: z.unknown() }))
                  .safeParse(candidate.data.parameters)
              : undefined;
            return (
              params?.success &&
              params.data.some((p) => p.name === names[0] && p.value === n.fast) &&
              params.data.some((p) => p.name === names[1] && p.value === n.slow)
            );
          });
        n.reason = present ? "INCOMPLETE_NATIVE_GRID" : "MISSING_OR_PRUNED_FROM_IN_SAMPLE";
      }
      missing("Complete native optimizer report unavailable: " + description);
    }
    const train = normalized[phaseIndex]!;
    const selected = train.candidates.find((c) => c.eligible);
    if (!selected || selected.fast !== picked.fast || selected.slow !== picked.slow)
      invalid("Frozen selection differs from last InSample optimizer ranking");
    match(devChoice, selected, "Development plan selection");
    match(summaryChoice, selected, "Development summary selection");
    if (devPlan.min_trades === undefined || devPlan.min_trades === null)
      missing("Development trade threshold absent");
    const validatedTrades = z.number().int().positive().safeParse(devPlan.min_trades);
    if (!validatedTrades.success || !Number.isInteger(picked.min_trades) || picked.min_trades <= 0)
      invalid("Development or final threshold is not a positive integer");
    const requiredTrades = Math.max(validatedTrades.data, picked.min_trades, spec.filters.min_trades);
    bindings.frozen = selected;
    const trainingPhase = phases[phaseIndex]!;
    for (const [label, value] of [
      ["Development plan", devPlan],
      ["Development summary", devSummary],
    ] as const) {
      if (!Array.isArray(value.folds) || value.folds.length < 1)
        missing(label + " fold evidence unavailable");
      if (value.folds.length !== phases.filter((p) => p.type === "InSample").length)
        invalid(label + " fold count mismatch");
      const fold = row(value.folds.at(-1), label + " last fold");
      match(fold, { from: trainingPhase.time_start, to: trainingPhase.time_end }, label + " last fold");
      match(row(fold.selected, label + " last fold selection"), selected, label + " last fold selection");
    }
    bindings.required_trades = requiredTrades;
    bindings.phase = {
      ...row(bindings.phase, "Phase binding"),
      eligible_count: train.eligible_count,
      grid_size: grid.keys.size,
    };
    for (const n of neighbours) {
      const candidate = train.candidates.find((c) => c.fast === n.fast && c.slow === n.slow);
      if (!candidate) {
        n.reason = "MISSING_OR_PRUNED_FROM_IN_SAMPLE";
        continue;
      }
      n.trades = candidate.trades;
      n.native_net_profit = candidate.net_profit;
      if (candidate.trades < requiredTrades) n.reason = "INSUFFICIENT_TRADES";
      else if (!candidate.eligible) n.reason = "INELIGIBLE_OPTIMIZER_FILTER";
      else {
        n.net_return = candidate.net_profit / spec.capital;
        if (!Number.isFinite(n.net_return))
          invalid("Native neighbour return cannot be represented as a finite number");
        n.reason = null;
      }
    }
    if (!neighbours.length || neighbours.some((n) => n.net_return === null)) {
      reasons.push(
        "All admissible neighbour outcomes must be available and meet native eligibility and trade requirements",
      );
      return finish("INSUFFICIENT_DATA");
    }
    return finish("COMPLETE");
  } catch (error) {
    const status = error instanceof EvidenceError ? error.status : "INVALID_EXPERIMENT";
    reasons.push(error instanceof Error ? error.message : String(error));
    // No partly computed values qualify when provenance or grid validation fails.
    for (const n of neighbours) {
      n.net_return = null;
      if (status === "INVALID_EXPERIMENT") n.reason = "INVALID_SOURCE";
    }
    return finish(status);
  }
}
