import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { recordDataExposure } from "../../dist/integrations/osengine/data-exposure.js";
import { generatedWarmup } from "../../dist/integrations/osengine/generated-profile.js";
import { runGenerationTopologyCheck } from "../../dist/integrations/osengine/generation-topology.js";
import { runGenerationWorkflow } from "../../dist/integrations/osengine/generation-workflow.js";

const closed = Date.parse("2023-07-03T10:00:00Z"),
  decision = closed + 100;
const bar = (close = 100, closeTime = closed, available = closeTime) => ({
  startAt: closeTime - 3600000,
  closedAt: closeTime,
  availableAt: available,
  close,
});
const leg = (id, ticker, timeframe = "Hour1", role = "EXECUTION") => ({
  id,
  ticker,
  timeframe,
  role,
  maxAgeMs: 86400000,
  bars: [bar()],
});
const buy = (tab, shares = 10) => ({
  tab,
  side: "BUY",
  shares,
  lotSize: 10,
  tickSize: 0.01,
  slippageSteps: 2,
  commissionFraction: 0.001,
  stopPrice: 90,
});
function fixture() {
  return {
    model_version: "generation-topology-v1",
    topology: "multi_tab",
    decisionAt: decision,
    tabs: [leg("left", "SBER"), leg("right", "GAZP")],
    portfolio: { cash: 5000, capital: 5000, markMaxAgeMs: 3600000, positions: [] },
    limits: { aggregate: 3000, perInstrument: 2000, portfolioRisk: 500 },
    proposals: [buy("left"), buy("right")],
  };
}
test("equal closes and per-tab availability synchronize research proposals but never authorize native multi-tab", () => {
  const f = fixture(),
    r = runGenerationTopologyCheck(f);
  assert.equal(r.status, "SYNCHRONIZED_PLAN_ONLY");
  assert.equal(r.native_supported, false);
  assert.equal(r.reason, "NATIVE_TOPOLOGY_NOT_SUPPORTED");
  assert.equal(r.permits_order_submission, false);
  assert.equal(r.permits_admission, false);
  assert.equal(r.selected.length, 2);
  assert.ok(Math.abs(r.totals.cashDebit - 2002.4004) < 1e-8);
  assert.ok(Math.abs(r.totals.risk - 204.6) < 1e-8);
});
test("future/incomplete tabs cannot change a synchronized earlier decision", () => {
  const f = fixture(),
    old = runGenerationTopologyCheck(f);
  f.tabs[1].bars.push(bar(999, closed + 3600000));
  const r = runGenerationTopologyCheck(f);
  assert.deepEqual(r.selected, old.selected);
  assert.deepEqual(r.estimates, old.estimates);
  assert.deepEqual(r.totals, old.totals);
  f.tabs[1].bars[0].availableAt = decision + 1;
  assert.equal(runGenerationTopologyCheck(f).reason, "MISSING_OR_STALE_COMPLETED_BAR");
  f.tabs[1].bars[0] = bar(100, closed - 1800000);
  assert.equal(runGenerationTopologyCheck(f).reason, "UNSYNCHRONIZED_EQUAL_FREQUENCY_CLOSES");
});
test("MTF only selects completed higher-frequency evidence by actual availability", () => {
  const f = fixture();
  f.topology = "multi_timeframe";
  f.tabs = [leg("left", "SBER", "Hour1"), leg("daily", "SBER", "Day", "SIGNAL")];
  f.tabs[1].bars = [bar(90, closed - 3600000 * 5), bar(900, closed + 3600000 * 19)];
  f.proposals = [buy("left")];
  const r = runGenerationTopologyCheck(f);
  assert.equal(r.status, "SYNCHRONIZED_PLAN_ONLY");
  assert.equal(r.selected[1].close, 90);
  assert.equal(r.native_supported, false);
  f.proposals = [buy("daily")];
  assert.equal(runGenerationTopologyCheck(f).reason, "INVALID_EXECUTION_TAB_OR_LOT");
});
test("multiple tabs share total cash and risk; paired shorts, one missing leg or malformed scope refuse", () => {
  const f = fixture();
  f.portfolio.capital = f.portfolio.cash = 1500;
  assert.equal(runGenerationTopologyCheck(f).reason, "SHARED_CAPITAL_OR_RISK_LIMIT");
  f.portfolio.capital = f.portfolio.cash = 5000;
  f.limits.portfolioRisk = 200;
  assert.equal(runGenerationTopologyCheck(f).reason, "SHARED_CAPITAL_OR_RISK_LIMIT");
  f.limits.portfolioRisk = 500;
  f.proposals[1].side = "SHORT";
  assert.equal(runGenerationTopologyCheck(f).status, "UNSUPPORTED");
  f.proposals.pop();
  f.topology = "pairs";
  assert.equal(runGenerationTopologyCheck(f).reason, "PAIR_RULE_REQUIRED");
  f.topology = "multi_tab";
  assert.equal(runGenerationTopologyCheck(f).status, "SYNCHRONIZED_PLAN_ONLY");
  f.portfolio.positions.push({ ticker: "SBER", shares: 10, mark: 100, markAt: decision + 1, risk: 0 });
  assert.equal(runGenerationTopologyCheck(f).reason, "INVALID_OR_STALE_PORTFOLIO_MARK");
  assert.throws(() => runGenerationTopologyCheck({ ...f, code: "arbitrary C#" }));
});

test("MTF refuses a delayed Hour1 close at its boundary, a newer signal than the execution bar, and reversed roles", () => {
  const f = fixture();
  f.topology = "multi_timeframe";
  f.proposals = [];
  const primary = leg("primary", "SBER", "Min30");
  primary.bars = [{ ...bar(), startAt: closed - 1800000 }];
  const filter = leg("filter", "SBER", "Hour1", "SIGNAL");
  filter.bars = [bar(95, closed - 3600000), bar(100, closed, decision + 1)];
  f.tabs = [primary, filter];
  const waiting = runGenerationTopologyCheck(f);
  assert.equal(waiting.reason, "EXPECTED_HIGHER_TIMEFRAME_CLOSE_MISSING");
  assert.equal(waiting.permits_order_submission, false);
  f.decisionAt++;
  assert.equal(runGenerationTopologyCheck(f).status, "SYNCHRONIZED_PLAN_ONLY");
  primary.bars = [{ ...bar(100, closed - 1800000), startAt: closed - 3600000 }];
  assert.equal(runGenerationTopologyCheck(f).reason, "SIGNAL_CLOSE_AFTER_EXECUTION_BAR");
  filter.role = "EXECUTION";
  primary.role = "SIGNAL";
  assert.equal(runGenerationTopologyCheck(f).reason, "HIGHER_TIMEFRAME_FILTER_REQUIRED");
});
test("planned sale proceeds cannot finance another leg before a confirmed fill", () => {
  const f = fixture();
  f.proposals[0].side = "SELL";
  f.portfolio.cash = 10;
  f.portfolio.capital = 1010;
  f.portfolio.positions = [{ ticker: "SBER", shares: 10, mark: 100, markAt: closed, risk: 100 }];
  assert.equal(runGenerationTopologyCheck(f).reason, "SHARED_CAPITAL_OR_RISK_LIMIT");
});

test("multi-timeframe declaration uses completed primary and higher timeframe filters", () => {
  const f = fixture(),
    history = (values, last, step) =>
      values.map((price, i) => {
        const b = bar(price, last - (values.length - 1 - i) * step);
        return { ...b, high: price + 1, low: price - 1, volume: 100 };
      });
  f.topology = "multi_timeframe";
  f.tabs = [leg("primary", "SBER", "Hour1"), leg("daily", "SBER", "Day", "SIGNAL")];
  f.tabs[0].bars = history([95, 96, 97, 98, 99, 100], closed, 3600000);
  f.tabs[1].bars = history([95, 96, 97, 98, 99, 100], closed - 3600000 * 5, 86400000);
  f.proposals = [buy("primary")];
  f.signalRule = {
    kind: "declarative_tabs",
    combination: "primary_and_filters",
    declarations: ["primary", "daily"].map((tab) => ({
      tab,
      declaration: { signal: "ema_cross" },
      fast: 2,
      slow: 3,
    })),
  };
  const r = runGenerationTopologyCheck(f);
  assert.equal(r.signal_result.execution_decisions[0].decision, "enter");
  assert.equal(r.status, "SYNCHRONIZED_PLAN_ONLY");
  f.tabs[1].bars = history([105, 104, 103, 102, 101, 100], closed - 3600000 * 5, 86400000);
  const denied = runGenerationTopologyCheck(f);
  assert.equal(denied.signal_result.execution_decisions[0].decision, "hold");
  assert.equal(denied.reason, "PROPOSAL_CONFLICTS_WITH_SYNCHRONIZED_SIGNAL");
});
test("synchronized pair spread compares current close to strictly prior paired closes", () => {
  const f = fixture();
  f.topology = "pairs";
  f.signalRule = {
    kind: "pair_log_ratio_zscore",
    left: "left",
    right: "right",
    lookback: 3,
    entryZ: 2,
    exitZ: 0.5,
  };
  f.proposals = [];
  f.tabs[0].bars = [100, 101, 99, 120].map((p, i) => bar(p, closed - (3 - i) * 3600000));
  f.tabs[1].bars = [100, 100, 100, 100].map((p, i) => bar(p, closed - (3 - i) * 3600000));
  const r = runGenerationTopologyCheck(f);
  assert.equal(r.signal_result.action, "SHORT_LEFT_LONG_RIGHT");
  assert.equal(r.signal_result.reference_count, 3);
  assert.equal(r.status, "UNSUPPORTED");
  assert.equal(r.permits_order_submission, false);
  f.tabs[0].bars.push(bar(1, closed + 3600000));
  assert.deepEqual(runGenerationTopologyCheck(f).signal_result, r.signal_result);
  f.tabs[1].bars.splice(1, 1);
  assert.equal(runGenerationTopologyCheck(f).reason, "PAIR_HISTORY_NOT_SYNCHRONIZED");
});
test("two unrelated balanced buys cannot be represented as a pair without an explicit rule", () => {
  const f = fixture();
  f.topology = "pairs";
  const r = runGenerationTopologyCheck(f);
  assert.equal(r.status, "UNSUPPORTED");
  assert.equal(r.reason, "PAIR_RULE_REQUIRED");
  assert.equal(r.permits_order_submission, false);
});

test("expanded native warmup matches reviewed C# and generation rejects an unavailable final interval before compilation", async () => {
  for (const model of [
    "ema_cross",
    "rsi_mean_reversion",
    "bollinger_bands",
    "macd_momentum",
    "donchian_breakout",
  ])
    assert.equal(generatedWarmup(model, 15), 30);
  assert.equal(generatedWarmup("sma_cross", 15), 15);
  const home = await mkdtemp(join(tmpdir(), "ta-topology-workflow-"));
  try {
    const root = join(home, "runs");
    await recordDataExposure(root, {
      campaign: "test-seal",
      actor: "operator",
      instrument: "SBER",
      from: "2023-07-03",
      to: "2023-08-31",
      purpose: "SEALED_FINAL",
      evidence: "synthetic test only",
    });
    const plan = {
      generation: {
        model: "ema_cross",
        hypothesis: "Declared deterministic completed EMA signals for a synthetic test",
        compile: true,
        register: true,
      },
      calibration: {
        ticker: "SBER",
        from: "2023-01-03",
        to: "2023-05-31",
        fast: { start: 5, stop: 6, step: 1 },
        slow: { start: 15, stop: 15, step: 1 },
        capital: 100000,
        commission_percent: 0.05,
        slippage_steps: 0,
      },
      control: {
        from: "2023-07-03",
        to: "2023-08-31",
        min_trades: 1,
        max_drawdown_percent: 10,
        commission_stress_multiplier: 2,
        extra_slippage_steps: 3,
      },
    };
    await assert.rejects(runGenerationWorkflow({}, plan, root), /protected final intervals/);
    await assert.rejects(stat(join(home, "generated-strategies")), /ENOENT/);
    await assert.rejects(
      runGenerationWorkflow(
        {},
        {
          ...plan,
          calibration: { ...plan.calibration, strategy: "IntersectionOfTwoEma" },
        },
        root,
      ),
      /derives the calibration identity/,
    );
    await assert.rejects(
      runGenerationWorkflow(
        {},
        {
          ...plan,
          generation: { ...plan.generation, register: false },
        },
        root,
      ),
      /requires compilation and registration/,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});
