import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const workspace = resolve(import.meta.dirname, "../../..");
const dev = join(workspace, "work/arc/conditional-v21-runs");
const previous = join(workspace, "work/arc/sber-lot-conditional-v1-followup");
const repo = resolve(import.meta.dirname, "..");
const read = async (f) => JSON.parse(await readFile(f, "utf8"));
const sha = async (f) =>
  createHash("sha256")
    .update(await readFile(f))
    .digest("hex");
const protocol = await read(join(dev, "protocol.json"));
const lotManifest = join(repo, "docs/evidence/sber-tqbr-session-lots-2023/manifest.json");
assert.equal(await sha(lotManifest), protocol.lot_evidence_manifest_sha256);
const oldAuditPath = join(workspace, "work/arc/stop-lot-assumed_lot10-audit.json");
assert.equal(await sha(oldAuditPath), protocol.previous_audit_sha256);
const oldAudit = await read(oldAuditPath);
const priorOnly = process.argv.includes("--prior-only");
const rangeAuditFile = join(repo, "docs/evidence/sber-conditional-range-audit.json");
const evidencePrior = await read(rangeAuditFile);
const cases = evidencePrior.pairs.find((x) => x.label === "diagnostic_assumed_lot10");
const feeTol = 1e-6,
  reportRoundingTol = 0.000051;
const day = (timestamp) => String(timestamp).slice(0, 10);
const moscowEpoch = (v) => {
  assert.match(v, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?$/);
  return Date.parse(`${v.replace(/\.(\d{3})\d+/, ".$1")}+03:00`);
};
const close = (a, b, tol = feeTol) => Math.abs(a - b) <= tol;
function calc(report, market, spec) {
  const e = report.execution_export;
  assert.equal(e.complete, true, JSON.stringify(e.issues));
  assert.equal(e.provenance, "OSENGINE_MYTRADES");
  assert.equal(e.orders_provenance, "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED");
  assert.equal(e.cash_flows.length, 0);
  const orders = new Map(e.orders.map((o) => [o.order_ref, o]));
  assert.equal(orders.size, e.orders.length);
  const feesByPos = new Map(e.position_commissions.map((p) => [p.position_ref, p]));
  assert.equal(feesByPos.size, e.position_commissions.length);
  const seen = new Set(),
    fillsByPos = new Map(),
    qtyByOrder = new Map();
  const candleByDate = new Map(market.candles.map((b) => [b.date, b]));
  const fills = e.rows
    .map((r, index) => {
      assert.ok(!seen.has(r.execution_id));
      seen.add(r.execution_id);
      const o = orders.get(r.order_ref),
        p = feesByPos.get(r.position_ref);
      assert.ok(o && p && o.position_ref === r.position_ref && o.side === r.side && o.leg === r.leg);
      assert.equal(r.symbol, "SBER.txt");
      assert.equal(p.security_type, "Stock");
      assert.equal(p.lot_size, 10);
      assert.equal(r.lot_size, 10);
      assert.equal(r.price_step, 0.01);
      assert.equal(r.native_quantity, 1);
      assert.equal(r.shares_quantity, r.native_quantity * r.lot_size);
      assert.ok(Number.isFinite(r.price) && r.price > 0 && ["Buy", "Sell"].includes(r.side));
      assert.equal(r.date_time_kind, "Unspecified");
      assert.equal(p.commission_type, "Percent");
      assert.equal(p.commission_value, spec.commission_percent);
      const notional = r.shares_quantity * r.price;
      const fee = (notional * spec.commission_percent) / 100;
      if (r.commission !== null) assert.ok(close(r.commission, fee), "native per-fill fee mismatch");
      const bar = candleByDate.get(day(r.time_native));
      assert.ok(bar, "No candle for fill date");
      const f = {
        index,
        position_ref: r.position_ref,
        order_ref: r.order_ref,
        execution_id: r.execution_id,
        position_number: r.position_number_native,
        order_number: r.order_number_user_native,
        leg: r.leg,
        side: r.side,
        type: o.type_order,
        is_stop_or_profit: o.is_stop_or_profit,
        order_created_native: o.time_create_native,
        execution_time_native: r.time_native,
        execution_date_time_kind: r.date_time_kind,
        price: r.price,
        submitted_order_price: o.price,
        native_lots: r.native_quantity,
        shares: r.shares_quantity,
        notional,
        fee,
        fee_provenance:
          r.commission === null
            ? "Derived from position rate and independently reconciled with reported cumulative position commission"
            : "Native per-fill and formula matched",
        candle: {
          date: bar.date,
          open: bar.prices[0],
          high: bar.prices[1],
          low: bar.prices[2],
          close: bar.prices[3],
        },
        outside_ohlc: r.price < bar.prices[2] - 1e-8 || r.price > bar.prices[1] + 1e-8,
      };
      fillsByPos.set(r.position_ref, [...(fillsByPos.get(r.position_ref) ?? []), f]);
      qtyByOrder.set(r.order_ref, (qtyByOrder.get(r.order_ref) ?? 0) + r.native_quantity);
      return f;
    })
    .sort(
      (a, b) =>
        moscowEpoch(a.execution_time_native) - moscowEpoch(b.execution_time_native) || a.index - b.index,
    );
  const positions = e.position_commissions.map((p) => {
    const native = report.positions.find(
      (r) => p.bot_name === r.bot_name && p.number === r.number && p.symbol === r.security_name,
    );
    assert.ok(native, "Missing native position");
    const fs = fillsByPos.get(p.position_ref) ?? [];
    const bought = fs.filter((f) => f.side === "Buy"),
      sold = fs.filter((f) => f.side === "Sell");
    const buy = bought.reduce((s, f) => s + f.notional, 0),
      sell = sold.reduce((s, f) => s + f.notional, 0);
    const buyQ = bought.reduce((s, f) => s + f.shares, 0),
      sellQ = sold.reduce((s, f) => s + f.shares, 0);
    const fees = fs.reduce((s, f) => s + f.fee, 0);
    assert.ok(
      close(fees, p.position_commission_total) && close(fees, native.commission),
      "Position commission cannot reconcile",
    );
    assert.ok(buyQ >= sellQ);
    const ord = e.orders.filter((o) => o.position_ref === p.position_ref);
    assert.ok(ord.length);
    for (const o of ord)
      assert.equal(qtyByOrder.get(o.order_ref) ?? 0, o.executed_native_quantity, "Native order coverage");
    const state = p.position_state;
    assert.equal(state, native.state);
    const cashflow = sell - buy - fees;
    if (state === "Done") {
      assert.equal(buyQ, sellQ);
      assert.ok(close(native.profit_abs, cashflow), "Native closed position P&L");
    } else if (buyQ === 0) {
      assert.equal(sellQ, 0);
      assert.equal(native.profit_abs, 0);
      assert.ok(ord.every((o) => o.executed_native_quantity === 0));
    } else {
      assert.ok(
        ["Open", "Closing", "ClosingFail"].includes(state),
        `Unsupported executed exposure state: ${state}`,
      );
    }
    return {
      position_ref: p.position_ref,
      number: p.number,
      state,
      native_volume: native.volume,
      buy_shares: buyQ,
      sell_shares: sellQ,
      open_shares: buyQ - sellQ,
      fees,
      native_report_profit: native.profit_abs,
      execution_cashflow: cashflow,
      order_states: ord.map((o) => ({
        ref: o.order_ref,
        state: o.state,
        side: o.side,
        price: o.price,
        create_time: o.time_create_native,
        requested_lots: o.requested_native_quantity,
        executed_lots: o.executed_native_quantity,
      })),
      fill_ids: fs.map((f) => f.execution_id),
    };
  });
  const fees = fills.reduce((s, f) => s + f.fee, 0),
    nativeFees = report.statistics_full.commission;
  assert.ok(close(fees, nativeFees, reportRoundingTol), "Aggregate commission cannot reconcile");
  let cash = spec.capital,
    hold = 0,
    avg = 0,
    realized = 0,
    cumulativeFees = 0,
    cursor = 0,
    peak = spec.capital,
    drawdown = 0;
  const apply = (f) => {
    cash += (f.side === "Buy" ? -1 : 1) * f.notional - f.fee;
    cumulativeFees += f.fee;
    if (f.side === "Buy") {
      avg = (avg * hold + f.notional) / (hold + f.shares);
      hold += f.shares;
      realized -= f.fee;
    } else {
      assert.ok(hold >= f.shares, "Short exposure");
      hold -= f.shares;
      realized += (f.price - avg) * f.shares - f.fee;
      if (!hold) avg = 0;
    }
  };
  const cutoff = moscowEpoch(e.cutoff_native);
  const requestedEnd = moscowEpoch(e.requested_end_native);
  const points = [];
  const snapshot = (when, mark, basis) => {
    const value = hold ? mark * hold : 0;
    const unrealized = hold ? (mark - avg) * hold : 0;
    const equity = cash + value;
    assert.ok(close(equity - spec.capital, realized + unrealized));
    if (equity > peak) peak = equity;
    const dd = 100 * (1 - equity / peak);
    drawdown = Math.max(drawdown, dd);
    const point = {
      time: new Date(when).toISOString(),
      mark,
      mark_basis: basis,
      shares: hold,
      cash,
      market_value: value,
      realized_pnl: realized,
      unrealized_pnl: unrealized,
      fees: cumulativeFees,
      equity,
      drawdown_percent: dd,
    };
    points.push(point);
  };
  for (const b of market.candles) {
    const end = moscowEpoch(`${b.date}T00:00:00`) + 86400000;
    if (end > cutoff) break;
    // In a tie, prior close is first (then next-labelled bar fills); do not backdate
    // a close to its own bar start or use a close unavailable at the cutoff.
    while (cursor < fills.length && moscowEpoch(fills[cursor].execution_time_native) < end)
      apply(fills[cursor++]);
    snapshot(end, b.prices[3], "COMPLETED_DAILY_BAR_CLOSE");
  }
  while (cursor < fills.length && moscowEpoch(fills[cursor].execution_time_native) <= cutoff)
    apply(fills[cursor++]);
  assert.equal(cursor, fills.length, "Execution past native cutoff");
  const priorMark = points.at(-1);
  // Flat terminal inventory does not need a mark. If exposed after last complete bar
  // do not substitute a past mark for an unavailable current one.
  let terminal = null;
  if (hold === 0) {
    snapshot(cutoff, null, "FLAT_NATIVE_CUTOFF_NO_MARK_NEEDED");
    terminal = points.at(-1);
  } else if (priorMark?.time === new Date(cutoff).toISOString()) {
    terminal = priorMark;
  }
  const terminalAccount = {
    cash,
    shares: hold,
    fees: cumulativeFees,
    realized_pnl: realized,
    unrealized_pnl: terminal?.unrealized_pnl ?? null,
    market_value: terminal?.market_value ?? null,
    equity: terminal?.equity ?? null,
    last_completed_mark: priorMark,
    cutoff_native: e.cutoff_native,
    requested_end_native: e.requested_end_native,
    cutoff_after_requested_end_ms: cutoff - requestedEnd,
    max_observed_daily_drawdown_percent: drawdown,
    full_terminal_mark_available: terminal !== null,
    net_pnl: terminal ? terminal.equity - spec.capital : null,
    native_report_net: report.statistics_full.profit_abs,
    net_reconciled: terminal
      ? close(terminal.equity - spec.capital, report.statistics_full.profit_abs, reportRoundingTol)
      : null,
    fees_reconciled: true,
    native_pending_orders: e.orders
      .filter((o) => !["Done", "Cancel", "Fail"].includes(o.state))
      .map((o) => ({
        position_ref: o.position_ref,
        order_ref: o.order_ref,
        state: o.state,
        requested_lots: o.requested_native_quantity,
        executed_lots: o.executed_native_quantity,
        side: o.side,
        create_time: o.time_create_native,
      })),
  };
  return {
    fills,
    positions,
    points,
    terminal: terminalAccount,
    orders: e.orders.map((o) => ({
      order_ref: o.order_ref,
      position_ref: o.position_ref,
      state: o.state,
      side: o.side,
      type: o.type_order,
      conditional: o.is_stop_or_profit,
      created_native: o.time_create_native,
      price: o.price,
      requested_lots: o.requested_native_quantity,
      executed_lots: o.executed_native_quantity,
    })),
    totals: {
      fill_count: fills.length,
      order_count: e.orders.length,
      closed_positions: positions.filter((p) => p.state === "Done").length,
      turnover: fills.reduce((s, f) => s + f.notional, 0),
      fees,
      net_cumulative_closed_position_profit: positions
        .filter((p) => p.state === "Done")
        .reduce((s, p) => s + p.native_report_profit, 0),
      native_statistics: report.statistics_full,
      base_price_exit_outside_count: fills.filter((f) => f.leg === "close" && f.outside_ohlc).length,
    },
  };
}
function auditV2Trace(run, trace, ledger, spec, engineHash) {
  assert.equal(trace.run, run);
  assert.equal(trace.schema_version, 2);
  assert.equal(trace.conditional_execution_model, protocol.version);
  assert.equal(trace.engine_sha256, engineHash);
  assert.ok(Array.isArray(trace.records));
  const events = trace.records,
    counts = {};
  for (const r of events) counts[r.event_type] = (counts[r.event_type] ?? 0) + 1;
  const matches = events.filter((r) => r.event_type === "CONDITIONAL_CANDLE_MATCH");
  const executionCoverage = [],
    issues = [];
  for (const f of ledger.fills.filter((f) => f.is_stop_or_profit)) {
    const row = matches.filter(
      (t) =>
        t.order_user === f.order_number &&
        t.side === f.side &&
        t.symbol === "SBER.txt" &&
        day(t.candle_time) === f.candle.date,
    );
    if (row.length !== 1) {
      issues.push({
        execution_id: f.execution_id,
        reason: "Native v2 match count not 1",
        matches: row.length,
      });
      continue;
    }
    const m = row[0];
    const submit = events.filter(
      (t) =>
        t.event_type === "CONDITIONAL_SUBMIT" &&
        t.tab?.startsWith(run) &&
        t.order_user === f.order_number &&
        t.position === f.position_number,
    );
    if (submit.length !== 1) {
      issues.push({
        execution_id: f.execution_id,
        reason: "Native submit linkage count not 1",
        matches: submit.length,
      });
      continue;
    }
    const trigs = events.filter(
      (t) =>
        t.event_type === "CONDITIONAL_TRIGGER_V2" &&
        t.tab === submit[0].tab &&
        t.position === submit[0].position &&
        t.kind === m.kind &&
        t.trigger_time === m.trigger_time,
    );
    const trigger = trigs.length === 1 ? trigs[0] : null;
    const arm = trigger
      ? events
          .filter(
            (t) =>
              t.event_type === "CONDITIONAL_ARM_V2" &&
              t.tab === trigger.tab &&
              t.position === trigger.position &&
              t.kind === trigger.kind &&
              t.armed_time === trigger.armed_time,
          )
          .at(-1)
      : null;
    const expected = m.matching_reference + (f.side === "Buy" ? 1 : -1) * spec.slippage_steps * 0.01;
    const checks = {
      model: m.model === protocol.version,
      step: m.price_step === 0.01 && m.stop_steps === spec.slippage_steps,
      causal_trigger: !!arm && !!trigger && moscowEpoch(trigger.trigger_time) > moscowEpoch(arm.armed_time),
      trigger_and_match: !!trigger && close(trigger.matching_reference, m.matching_reference),
      base_reference_in_ohlc:
        m.matching_reference >= f.candle.low - 1e-8 && m.matching_reference <= f.candle.high + 1e-8,
      adverse_slippage: close(m.modeled_fill, expected) && close(f.price, m.modeled_fill),
      actual_outside_flag: m.outside_ohlc === f.outside_ohlc,
      quantity: m.quantity === f.native_lots,
    };
    if (Object.values(checks).some((v) => !v)) issues.push({ execution_id: f.execution_id, checks });
    executionCoverage.push({
      execution_id: f.execution_id,
      checks,
      arm,
      trigger,
      submit: submit[0],
      match: m,
    });
  }
  if (executionCoverage.length !== matches.length)
    issues.push({
      reason: "Match/filled conditional execution count mismatch",
      native_matches: matches.length,
      covered: executionCoverage.length,
    });
  return {
    native_events_by_type: counts,
    matched_conditional_executions: executionCoverage.length,
    issues,
    execution_coverage: executionCoverage,
  };
}
async function load(path, role, old) {
  const files = {};
  for (const name of await readdir(path)) {
    if (!name.endsWith(".json")) continue;
    files[name] = await sha(join(path, name));
  }
  if (old)
    for (const [name, hash] of Object.entries(oldAudit[role].artifacts))
      assert.equal(files[name], hash, name);
  const req = await read(join(path, "request.json"));
  const spec = { ...protocol[role] };
  if (old) delete spec.conditional_execution_model;
  assert.deepEqual(req.spec, spec);
  const market = await read(join(path, "market-observations.json")),
    report = await read(join(path, "ostester-report.json"));
  assert.equal(
    market.sha256,
    protocol.source_pin["Data/Set_TA_SBER_20230109_20231229/SBER/Day/SBER.txt"].toLowerCase(),
  );
  assert.equal(market.candles.length, 250);
  const traceName = files["conditional-execution-evidence.json"]
    ? "conditional-execution-evidence.json"
    : files["native-conditional-trace.json"]
      ? "native-conditional-trace.json"
      : null;
  const run = path.split(/[\\/]/).at(-1),
    ledger = calc(report, market, spec);
  const trace = traceName ? await read(join(path, traceName)) : null;
  let trace_validation = null;
  if (!old) {
    const annex = await read(join(dev, "build-annex.json"));
    assert.equal(report.tester_settings.conditional_execution_model, protocol.version);
    assert.equal(report.tester_settings.engine_sha256, annex.native_sha256);
    assert.equal(report.execution_export.engine_sha256, annex.native_sha256);
    const provenance = await read(join(path, "provenance.json"));
    assert.equal(
      provenance.strategy_version.slice(7),
      protocol.source_pin["Custom/Robots/IntersectionOfTwoEma.cs"].toLowerCase(),
    );
    assert.ok(trace, "Missing v2 trace");
    const raw = await readFile(join(dev, "native-conditional-trace.jsonl")).catch((e) => {
      if (e.code === "ENOENT" && trace.start_offset === 0 && trace.end_offset === 0) return Buffer.alloc(0);
      throw e;
    });
    const slice = raw.subarray(trace.start_offset, trace.end_offset);
    assert.equal(createHash("sha256").update(slice).digest("hex"), trace.raw_segment_sha256);
    assert.equal(
      createHash("sha256").update(raw.subarray(0, trace.end_offset)).digest("hex"),
      trace.raw_prefix_sha256,
    );
    assert.deepEqual(
      slice
        .toString("utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((x) => JSON.parse(x)),
      trace.records,
    );
    trace_validation = auditV2Trace(run, trace, ledger, spec, annex.native_sha256);
  }
  return {
    run,
    version: old ? "legacy-v1" : "osengine-causal-conditional-v2.1",
    artifacts: files,
    ...ledger,
    trace,
    trace_validation,
  };
}
const key = (f) =>
  JSON.stringify([f.leg, f.side, moscowEpoch(f.execution_time_native), f.native_lots, f.shares]);
function diff(a, b) {
  // Deterministic occurrence matching by exact execution event timestamp, leg, side and size.
  // Native IDs are process-scoped; never use ID equality as identity across experiments.
  const queue = new Map(),
    out = [];
  for (const r of b.fills) {
    const k = key(r);
    queue.set(k, [...(queue.get(k) ?? []), r]);
  }
  for (const old of a.fills) {
    const next = queue.get(key(old))?.shift() ?? null;
    out.push({
      status: next ? "MATCHED" : "OLD_ONLY",
      old,
      new: next,
      price_delta: next ? next.price - old.price : null,
      fee_delta: next ? next.fee - old.fee : null,
      notional_delta: next ? next.notional - old.notional : null,
    });
  }
  for (const rest of queue.values())
    for (const next of rest)
      out.push({
        status: "NEW_ONLY",
        old: null,
        new: next,
        price_delta: null,
        fee_delta: null,
        notional_delta: null,
      });
  return out;
}
const out = {
  schema_version: 2,
  classification: protocol.classification,
  permits_admission: false,
  protocol_sha256: await sha(join(dev, "protocol.json")),
  mark_method:
    "Independent fixed 10-share-per-lot execution ledger; percent fee reconstructed and reconciled per position and in aggregate; complete daily-close marks only, no intraday drawdown or unsupported terminal valuation. Fill labels are synthetic tester timestamps, not observed trade seconds.",
  comparisons: {},
};
for (const role of ["baseline", "stress"]) {
  const old = await load(join(previous, "runs", protocol.comparison_roles[role]), role, true);
  if (priorOnly) {
    console.log(role, JSON.stringify({ totals: old.totals, terminal: old.terminal }));
    continue;
  }
  const results = await read(join(dev, "development-results.json"));
  const row = results.out.find((r) => r.role === role && r.status === "completed");
  if (!row) {
    out.comparisons[role] = { status: "NOT_COMPLETED", v1: old };
    continue;
  }
  const next = await load(join(dev, "runs", row.run), role, false);
  const compare = diff(old, next);
  const previouslyOutside = cases[role === "baseline" ? "base" : "stress"].outside_rows;
  assert.equal(previouslyOutside.length, 15);
  const outside = previouslyOutside.map((c) => {
    const date = c.execution_candle.date;
    const matches = compare.filter(
      (x) =>
        x.old && x.old.leg === "close" && x.old.candle.date === date && close(x.old.price, c.empirical_fill),
    );
    assert.equal(matches.length, 1, date);
    return {
      date,
      previous_audit: c,
      comparison: matches[0],
      new_close_events_same_date: next.fills.filter((f) => f.leg === "close" && f.candle.date === date),
    };
  });
  const ledgerDeltas = {};
  for (const k of [
    "cash",
    "shares",
    "fees",
    "realized_pnl",
    "unrealized_pnl",
    "market_value",
    "equity",
    "net_pnl",
    "max_observed_daily_drawdown_percent",
  ]) {
    const a = old.terminal[k],
      b = next.terminal[k];
    ledgerDeltas[k] = a === null || b === null ? null : b - a;
  }
  out.comparisons[role] = {
    status: "DIAGNOSTIC_ONLY",
    v1: old,
    v2: next,
    all_fill_comparisons: compare,
    counts: Object.fromEntries(
      ["MATCHED", "OLD_ONLY", "NEW_ONLY"].map((k) => [k, compare.filter((x) => x.status === k).length]),
    ),
    previous_outside_cases: outside,
    ledger_deltas: ledgerDeltas,
  };
}
if (!priorOnly) {
  const a = out.comparisons.baseline?.v2,
    b = out.comparisons.stress?.v2;
  if (a && b)
    out.v2_baseline_to_stress = {
      all_fill_comparisons: diff(a, b),
      fee_delta: b.totals.fees - a.totals.fees,
      net_pnl_delta:
        a.terminal.net_pnl === null || b.terminal.net_pnl === null
          ? null
          : b.terminal.net_pnl - a.terminal.net_pnl,
    };
  const priorComparisonPath = join(workspace, "work/arc/conditional-v2-runs/comparison-full.json");
  assert.equal(await sha(priorComparisonPath), protocol.prior_v2.comparison_sha256);
  const priorPair = await read(priorComparisonPath);
  out.v2_v21_regression = {};
  for (const role of ["baseline", "stress"]) {
    const prior = priorPair.comparisons[role].v2,
      next = out.comparisons[role].v2;
    if (!next) {
      out.v2_v21_regression[role] = { status: "NOT_COMPLETED" };
      continue;
    }
    assert.equal(prior.run, protocol.prior_v2[role]);
    const eventDiff = diff(prior, next);
    const executionParity = eventDiff.every(
      (x) =>
        x.status === "MATCHED" &&
        close(x.price_delta, 0) &&
        close(x.fee_delta, 0) &&
        close(x.notional_delta, 0),
    );
    const ledgerKeys = [
      "cash",
      "shares",
      "fees",
      "realized_pnl",
      "unrealized_pnl",
      "market_value",
      "equity",
      "net_pnl",
      "max_observed_daily_drawdown_percent",
    ];
    const deltas = Object.fromEntries(
      ledgerKeys.map((k) => [
        k,
        prior.terminal[k] === null || next.terminal[k] === null ? null : next.terminal[k] - prior.terminal[k],
      ]),
    );
    const ledgerParity = Object.values(deltas).every((x) => x !== null && close(x, 0));
    const previousTriggers = prior.trace.records.filter((r) =>
      ["CONDITIONAL_ARM_V2", "CONDITIONAL_TRIGGER_V2", "CONDITIONAL_CANDLE_MATCH"].includes(r.event_type),
    );
    const newTriggers = next.trace.records.filter((r) =>
      ["CONDITIONAL_ARM_V2", "CONDITIONAL_TRIGGER_V2", "CONDITIONAL_CANDLE_MATCH"].includes(r.event_type),
    );
    const stable = (rows) => rows.map(({ tab, model, ...r }) => r);
    const triggerParity = JSON.stringify(stable(previousTriggers)) === JSON.stringify(stable(newTriggers));
    out.v2_v21_regression[role] = {
      prior_v2_run: prior.run,
      new_v21_run: next.run,
      execution_parity: executionParity,
      ledger_parity: ledgerParity,
      trace_parity_except_model_and_run: triggerParity,
      ledger_deltas: deltas,
      all_fill_comparisons: eventDiff,
    };
  }
  await writeFile(join(dev, "comparison-full.json"), `${JSON.stringify(out, null, 2)}\n`);
  const compact = {
    ...out,
    comparisons: Object.fromEntries(
      Object.entries(out.comparisons).map(([k, c]) => [
        k,
        {
          ...c,
          v1: { run: c.v1.run, artifacts: c.v1.artifacts, totals: c.v1.totals, terminal: c.v1.terminal },
          v2: c.v2
            ? {
                run: c.v2.run,
                artifacts: c.v2.artifacts,
                totals: c.v2.totals,
                terminal: c.v2.terminal,
                trace_summary: c.v2.trace_validation
                  ? {
                      native_events_by_type: c.v2.trace_validation.native_events_by_type,
                      matched_conditional_executions: c.v2.trace_validation.matched_conditional_executions,
                      issues: c.v2.trace_validation.issues,
                    }
                  : null,
              }
            : null,
        },
      ]),
    ),
  };
  compact.full_report_sha256 = await sha(join(dev, "comparison-full.json"));
  await writeFile(
    join(repo, "docs/evidence/conditional-v21-historical-comparison.json"),
    `${JSON.stringify(compact, null, 2)}\n`,
  );
}
