// SPDX-License-Identifier: Apache-2.0
import { VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES } from "../../../dist/integrations/osengine/execution-model.js";
import {
  normalizeOptimizerReport,
  optimizerInput,
} from "../../../dist/integrations/osengine/optimizer-report.js";

const engineHash = VERIFIED_CANDLE_MARKET_STRESS_ENGINE_HASHES[0];
const marker = "ARC_CANDLE_MARKET_ADVERSE_TICKS_V1";
export function nativeArchive(steps, run) {
  const ticker = "SBER",
    symbol = `${ticker}.txt`,
    from = "2030-01-01",
    to = "2030-01-04",
    tick = 0.01;
  const dataset = {
    source: "MoexDataServer",
    board: "TQBR",
    ticker,
    timeframe: "Day",
    requested_from: from,
    requested_to: to,
    name: symbol,
    sha256: "a".repeat(64),
  };
  const spec = {
    ticker,
    from,
    to,
    timeframe: "Day",
    fast: 3,
    slow: 5,
    capital: 10000,
    commission_percent: 0,
    slippage_steps: steps,
    native_slippage_policy: marker,
    source: "osdata",
  };
  const orders = [],
    rows = [];
  for (const [i, side, leg, orderDay, fillDay, reference] of [
    [0, "Buy", "open", 1, 2, 100],
    [1, "Sell", "close", 3, 4, 110],
  ]) {
    const ref = `${run}-${i}`;
    orders.push({
      order_ref: ref,
      position_ref: "position",
      position_number_native: 1,
      order_number_user_native: i + 1,
      order_number_market_native: String(i),
      bot_name: `${run}tab0`,
      position_symbol: symbol,
      side,
      leg,
      type_order: "Market",
      is_stop_or_profit: false,
      state: "Done",
      // Market's submitted price is not its realised fill or a Limit cap.
      price: reference - 0.25,
      time_create_native: `2030-01-0${orderDay}T00:00:00`,
      price_step: tick,
      requested_native_quantity: 1,
      executed_native_quantity: 1,
      security_type: "Stock",
      security_lot_size: 10,
      quantity_unit: "NATIVE_TESTER_LOTS",
      requested_shares_quantity: 10,
      executed_shares_quantity: 10,
      lot_size: 10,
      money_per_price_unit: 1,
    });
    rows.push({
      execution_id: `${ref}-t`,
      trade_number_native: String(i),
      trade_parent_order_native: String(i),
      trade_position_native: "1",
      symbol,
      order_ref: ref,
      position_ref: "position",
      position_number_native: 1,
      order_number_user_native: i + 1,
      order_number_market_native: String(i),
      bot_name: `${run}tab0`,
      position_symbol: symbol,
      side,
      leg,
      time_native: `2030-01-0${fillDay}T00:00:00`,
      native_quantity: 1,
      quantity_unit: "NATIVE_TESTER_LOTS",
      price_step: tick,
      lot_size: 10,
      shares_quantity: 10,
      price: reference + (side === "Buy" ? 1 : -1) * steps * tick,
      money_per_price_unit: 1,
    });
  }
  const net = 10 * (rows[1].price - rows[0].price);
  return {
    run,
    request: { spec, data: dataset, strategy: "IntersectionOfTwoEma" },
    dataset,
    provenance: {
      engine_version: `test+sha256:${engineHash}`,
      strategy_version: `sha256:${"b".repeat(64)}`,
      mcp_api_version: "V2",
    },
    market: {
      ticker,
      timeframe: "Day",
      sha256: dataset.sha256,
      time_zone: "Europe/Moscow",
      timestamp_basis: "bar_start",
      candles: [100, 100, 110, 110].map((p, i) => ({
        date: `2030-01-0${i + 1}`,
        time: "000000",
        prices: [p, p, p, p, 100],
      })),
    },
    report: {
      tester_settings: {
        order_execution_type: "Intersection",
        start_portfolio: 10000,
        time_start: "2030-01-01T00:00:00",
        time_end: "2030-01-04T00:00:00",
        slippage_to_simple_order: steps,
        slippage_to_stop_order: steps,
        candle_market_slippage_model: marker,
        tester_data_type: "Candle",
        engine_sha256: engineHash,
      },
      robots: [
        {
          name: run,
          parameters: [
            { name: "Order type", type: "String", value: "Market" },
            { name: "Regime", type: "String", value: "OnlyLong" },
            { name: "Volume type", type: "String", value: "Contracts" },
            { name: "Volume", type: "Decimal", value: "1" },
            { name: "Slippage %", type: "Decimal", value: "0" },
            { name: "fast EMA1 period", type: "Int", value: "3" },
            { name: "slow EMA2 period", type: "Int", value: "5" },
          ],
          sources: [
            {
              security: symbol,
              timeframe: "Day",
              portfolio: "GodMode",
              commission_type: "Percent",
              commission_value: 0,
              position_support: { stop_is_on: false, profit_is_on: false },
            },
          ],
        },
      ],
      robot_results: [{ robot: run }],
      execution_export: {
        schema_version: 1,
        provenance: "OSENGINE_MYTRADES",
        complete: true,
        engine_sha256: engineHash,
        candle_market_slippage_model: marker,
        tester_data_type: "Candle",
        orders_provenance: "NATIVE_POSITION_OPEN_CLOSE_ORDERS_INCLUDING_UNFILLED",
        issues: [],
        cutoff_native: "2030-01-04T00:00:00",
        requested_end_native: "2030-01-04T00:00:00",
        orders,
        rows,
        position_commissions: [
          {
            position_ref: "position",
            number: 1,
            bot_name: `${run}tab0`,
            symbol,
            position_state: "Done",
            open_native_quantity: 0,
            max_native_quantity: 1,
            lot_size: 10,
            security_lot_size: 10,
            security_type: "Stock",
            money_per_price_unit: 1,
            position_commission_total: 0,
            commission_type: "Percent",
            commission_value: 0,
          },
        ],
      },
      positions: [
        {
          number: 1,
          bot_name: `${run}tab0`,
          security_name: symbol,
          direction: "Long",
          state: "Done",
          volume: 1,
          profit_abs: net,
          commission: 0,
        },
      ],
      cash_flows: [],
      statistics_full: { profit_abs: net, commission: 0 },
    },
  };
}

export function parameterFixture(center = [10, 32]) {
  const development_run = "val_" + "a".repeat(32);
  const calibration_run = "opt_" + "b".repeat(32);
  const selection = {
    development_run,
    ticker: "SBER",
    timeframe: "Day",
    fast: center[0],
    slow: center[1],
    capital: 100000,
    commission_percent: 0.05,
    slippage_steps: 1,
    strategy_version: "sha256:" + "c".repeat(64),
    engine_version: "1.0+sha256:" + "d".repeat(64),
    holdout_from: "2026-11-01",
    source: "MoexDataServer",
    board: "TQBR",
    min_trades: 3,
  };
  const provenance = {
    strategy_version: selection.strategy_version,
    engine_version: selection.engine_version,
    mcp_api_version: "V2",
  };
  const request = optimizerInput.parse({
    ticker: selection.ticker,
    from: "2026-01-01",
    to: "2026-08-01",
    capital: selection.capital,
    commission_percent: selection.commission_percent,
    slippage_steps: selection.slippage_steps,
    fast: { start: 8, stop: 12, step: 2 },
    slow: { start: 30, stop: 34, step: 2 },
    phases: { iterations: 2, last_in_sample: true },
    filters: { min_trades: 3 },
  });
  const phases = [
    { type: "InSample", time_start: "2026-01-01T00:00:00", time_end: "2026-03-01T00:00:00", days: 60 },
    { type: "OutOfSample", time_start: "2026-03-02T00:00:00", time_end: "2026-04-01T00:00:00", days: 30 },
    { type: "InSample", time_start: "2026-04-02T00:00:00", time_end: "2026-08-01T00:00:00", days: 120 },
  ];
  const dataset = {
    setName: "Set_TA_SBER_20260101_20260801",
    ticker: "SBER",
    board: "TQBR",
    timeframe: "Day",
    source: "MoexDataServer",
    requested_from: request.from,
    requested_to: request.to,
    first: request.from,
    last: request.to,
    sha256: "e".repeat(64),
  };
  const config = {
    storage: { is_loaded: true, time_min: phases[0].time_start, time_max: phases[2].time_end },
    data: { source_type: "Set", set_name: dataset.setName.slice(4), type_tester_data: "Candle" },
    bot: { is_loaded: true, strategy_name: "IntersectionOfTwoEma" },
    tab: { tab_type: "Simple", security_name: "SBER.txt", time_frame: "Day" },
    costs: {
      commission_type: "Percent",
      commission_value: selection.commission_percent,
      order_execution_type: "Intersection",
      slippage_to_simple_order: selection.slippage_steps,
      slippage_to_stop_order: selection.slippage_steps,
      start_deposit: selection.capital,
      clearing: [],
      non_trade_periods: [],
    },
    charges: { dividends_is_on: false, margin_regime: "Off", taxes_is_on: false },
    parameters: [
      {
        name: "fast EMA1 period",
        ...request.fast,
        value: request.fast.start,
        step_type: "Absolute",
        on: true,
      },
      {
        name: "slow EMA2 period",
        ...request.slow,
        value: request.slow.start,
        step_type: "Absolute",
        on: true,
      },
      ...Object.entries({
        Regime: "OnlyLong",
        "Volume type": "Contracts",
        Volume: 1,
        "Order type": "Market",
        "Slippage %": 0,
      }).map(([name, value]) => ({ name, value, on: false })),
    ],
    filters: {
      filter_profit_is_on: false,
      filter_middle_profit_is_on: false,
      filter_deals_count_is_on: true,
      filter_deals_count_value: 3,
      filter_profit_factor_is_on: false,
      filter_profit_factor_value: 0,
      filter_max_draw_down_is_on: false,
      filter_max_draw_down_value: 0,
    },
    phases,
    passCount: 27,
  };
  const reportRows = (last) =>
    [8, 10, 12].flatMap((fast) =>
      [30, 32, 34].map((slow) => {
        const profit = last && fast === 8 && slow === 32 ? -1000 : last ? 1000 : 20000;
        return {
          parameters: [
            { name: "fast EMA1 period", value: fast },
            { name: "slow EMA2 period", value: slow },
            { name: "Regime", value: "OnlyLong" },
            { name: "Volume", value: 1 },
          ],
          positions_count: 5,
          total_profit: profit,
          total_profit_percent: profit / 1000,
          max_draw_down: -0.02,
          profit_factor: fast === center[0] && slow === center[1] ? 3 : 1.1,
          sharp_ratio: 1.0,
          // Native reports have no authoritative eligible flag: normalization derives it.
          eligible: true,
        };
      }),
    );
  const report = {
    is_partial: false,
    fazes_count: 3,
    reports_count: 27,
    fazes: phases.map((phase, i) => ({ ...phase, reports: reportRows(i === 2) })),
  };
  const frozen = normalizeOptimizerReport(report, request, phases).at(-1).candidates[0];
  const plan = {
    calibration_run,
    ticker: selection.ticker,
    from: "2026-08-02",
    to: "2026-10-31",
    min_trades: 3,
    frozen,
    folds: phases
      .filter((p) => p.type === "InSample")
      .map((p) => ({ from: p.time_start, to: p.time_end, selected: frozen })),
  };
  const summary = {
    status: "completed",
    run: development_run,
    ticker: selection.ticker,
    strategy: "IntersectionOfTwoEma",
    calibration_run,
    frozen,
    folds: plan.folds,
    scenarios: [
      {
        name: "base",
        status: "completed",
        run: "backtest_" + "f".repeat(32),
        data: {
          ...dataset,
          requested_from: plan.from,
          requested_to: plan.to,
          first: plan.from,
          last: plan.to,
          sha256: "a".repeat(64),
        },
      },
    ],
  };
  return {
    selection,
    development: { plan, summary, provenance: { ...provenance } },
    optimizer: {
      request,
      config,
      report,
      dataset,
      provenance: { ...provenance },
      summary: {
        status: "completed",
        run: calibration_run,
        strategy: "IntersectionOfTwoEma",
        independent_validation: "not_performed",
        pass_count_estimate: 27,
        data: { ...dataset },
      },
    },
  };
}
