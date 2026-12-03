// SPDX-License-Identifier: Apache-2.0
/** Deterministic cash-only SMA trend simulation. Close signals can act only at the next open. */
export type BacktestInput = {
  dates: readonly string[];
  opens: readonly number[];
  closes: readonly number[];
  highs?: readonly number[] | undefined;
  lows?: readonly number[] | undefined;
  volumes?: readonly number[] | undefined;
  instrument_type: "stock" | "share" | "etf" | "fund" | "index";
  price_basis: "as traded" | "adjusted" | "split_adjusted" | "split_dividend_adjusted";
  strategy: { fast: number; slow: number };
  initial_cash: number;
  lot_size: number;
  commission_bps: number;
  slippage_bps: number;
  split_index: number;
  liquidate_final?: boolean;
};
export type Execution = {
  date: string;
  side: "buy" | "sell";
  quantity: number;
  market_price: number;
  execution_price: number;
  commission: number;
  slippage_cost: number;
  reason: "signal" | "benchmark_entry" | "terminal_liquidation";
  signal_date: string | null;
};
export type Segment = {
  from: string;
  through: string;
  observations: number;
  initial_cash: number;
  ending_cash: number;
  ending_quantity: number;
  ending_equity: number;
  total_return_pct: number;
  max_drawdown_pct: number;
  commissions: number;
  slippage_cost: number;
  realized_pnl: number;
  unrealized_pnl: number;
  closed_trades: number;
  executions: Execution[];
  equity: { date: string; equity: number; cash: number; quantity: number }[];
};

export function backtest(input: BacktestInput, signal?: AbortSignal) {
  signal?.throwIfAborted();
  validate(input);
  const { fast, slow } = input.strategy;
  // Each average at t uses only closes <= t. No OOS fitting or search occurs here.
  const regimes: boolean[] = [];
  let fastSum = 0;
  let slowSum = 0;
  for (let i = 0; i < input.closes.length; i++) {
    signal?.throwIfAborted();
    fastSum += input.closes[i] as number;
    slowSum += input.closes[i] as number;
    if (i >= fast) fastSum -= input.closes[i - fast] as number;
    if (i >= slow) slowSum -= input.closes[i - slow] as number;
    if (!Number.isFinite(fastSum) || !Number.isFinite(slowSum)) throw new Error("SMA arithmetic overflow");
    regimes.push(i >= slow - 1 && fastSum / fast > slowSum / slow);
  }
  const simulate = (from: number, end: number, benchmark: boolean): Segment => {
    let cash = input.initial_cash;
    let quantity = 0;
    let entryCost = 0;
    let realized = 0;
    let closed = 0;
    let peak = cash;
    let drawdown = 0;
    let commissions = 0;
    let slippageCost = 0;
    const executions: Execution[] = [];
    const equity: Segment["equity"] = [];
    const transact = (i: number, side: "buy" | "sell", market: number, reason: Execution["reason"]) => {
      const price = market * (1 + ((side === "buy" ? 1 : -1) * input.slippage_bps) / 10_000);
      const count =
        side === "buy"
          ? Math.floor(cash / (price * (1 + input.commission_bps / 10_000)) / input.lot_size) * input.lot_size
          : quantity;
      if (!Number.isSafeInteger(count)) throw new Error("Position quantity exceeds safe integer precision");
      if (!count) return;
      const gross = count * price;
      const fee = (gross * input.commission_bps) / 10_000;
      if (side === "buy") {
        cash -= gross + fee;
        entryCost = gross + fee;
        quantity = count;
      } else {
        cash += gross - fee;
        realized += gross - fee - entryCost;
        entryCost = 0;
        quantity = 0;
        closed++;
      }
      commissions += fee;
      const slip = Math.abs(price - market) * count;
      slippageCost += slip;
      executions.push({
        date: input.dates[i] as string,
        side,
        quantity: count,
        market_price: market,
        execution_price: price,
        commission: fee,
        slippage_cost: slip,
        reason,
        signal_date: reason === "signal" ? (input.dates[i - 1] as string) : null,
      });
    };
    for (let i = from; i < end; i++) {
      signal?.throwIfAborted();
      const wantsLong = benchmark || regimes[i - 1] === true;
      if (quantity === 0 && wantsLong && (!benchmark || i === from))
        transact(i, "buy", input.opens[i] as number, benchmark ? "benchmark_entry" : "signal");
      else if (quantity > 0 && !wantsLong) transact(i, "sell", input.opens[i] as number, "signal");
      if (i === end - 1 && input.liquidate_final && quantity > 0)
        transact(i, "sell", input.closes[i] as number, "terminal_liquidation");
      const value = cash + quantity * (input.closes[i] as number);
      if (!Number.isFinite(value) || cash < -1e-7)
        throw new Error("Backtest arithmetic overflow or negative cash");
      peak = Math.max(peak, value);
      drawdown = Math.max(drawdown, (peak - value) / peak);
      equity.push({ date: input.dates[i] as string, equity: value, cash, quantity });
    }
    const ending = equity.at(-1) as Segment["equity"][number];
    const totalReturn = (ending.equity / input.initial_cash - 1) * 100;
    if (!Number.isFinite(totalReturn)) throw new Error("Backtest return arithmetic overflow");
    return {
      from: input.dates[from] as string,
      through: input.dates[end - 1] as string,
      observations: end - from,
      initial_cash: input.initial_cash,
      ending_cash: cash,
      ending_quantity: quantity,
      ending_equity: ending.equity,
      total_return_pct: totalReturn,
      max_drawdown_pct: drawdown * 100,
      commissions,
      slippage_cost: slippageCost,
      realized_pnl: realized,
      unrealized_pnl: quantity ? quantity * (input.closes[end - 1] as number) - entryCost : 0,
      closed_trades: closed,
      executions,
      equity,
    };
  };
  return {
    strategy: { name: "sma_trend" as const, ...input.strategy },
    instrument_type: input.instrument_type,
    price_basis: input.price_basis,
    assumptions: [
      "Long when fast SMA exceeds slow SMA; otherwise cash. Completed close signals execute only at the next observed session open.",
      "Training and out-of-sample segments reset independently to initial cash; OOS uses past closes for warmup only. Parameters are supplied, never optimized.",
      "Benchmark buys at the first evaluated open of each segment with identical cash, lot size, fees and slippage.",
      "No leverage, shorts, taxes, interest, funding or volume-based fill model. All affordable lots fill; liquidity constraints are not simulated.",
      input.liquidate_final
        ? "Terminal liquidation is a predeclared market-on-close assumption with sell costs."
        : "Open positions remain marked at the final close; no hypothetical exit costs are deducted.",
      input.instrument_type === "index"
        ? "Index simulation is a mathematical benchmark, not a claim the index itself is directly tradable."
        : "Cash dividends are not separately modeled. Adjusted series may include synthetic reinvestment; as-traded returns exclude distributions.",
      "No annualization is reported; returns and drawdown describe only the observed period. No profitability or future-performance guarantee.",
      "Historical revisions, corporate-action adjustment timing and point-in-time data authenticity are not independently verified by this simulation.",
    ],
    split_date: input.dates[input.split_index] as string,
    training: {
      strategy: simulate(slow, input.split_index, false),
      benchmark: simulate(slow, input.split_index, true),
    },
    out_of_sample: {
      strategy: simulate(input.split_index, input.dates.length, false),
      benchmark: simulate(input.split_index, input.dates.length, true),
    },
  };
}

function validate(input: BacktestInput): void {
  const n = input.dates.length;
  if (!Number.isInteger(n) || n < 5 || n > 100_000)
    throw new Error("Backtest needs 5 to 100000 observations");
  if (!["stock", "share", "etf", "fund", "index"].includes(input.instrument_type))
    throw new Error("Backtest supports stock/share, ETF/fund and index only; no bond or future price units");
  if (!["as traded", "adjusted", "split_adjusted", "split_dividend_adjusted"].includes(input.price_basis))
    throw new Error(
      "Explicit compatible price_basis must be as traded or a recognized adjusted equity basis",
    );
  for (const period of [input.strategy.fast, input.strategy.slow])
    if (!Number.isInteger(period) || period < 1 || period > 5000)
      throw new Error("SMA periods must be integers from 1 to 5000");
  if (input.strategy.fast >= input.strategy.slow) throw new Error("Fast SMA must be shorter than slow SMA");
  if (
    !Number.isInteger(input.split_index) ||
    input.split_index < input.strategy.slow + 2 ||
    input.split_index > n - 2
  )
    throw new Error(
      "Need at least two evaluated observations on each side of the chronological split after warmup",
    );
  if (!Number.isFinite(input.initial_cash) || input.initial_cash <= 0 || input.initial_cash > 1e15)
    throw new Error("initial_cash must be finite, positive and <= 1e15");
  if (!Number.isSafeInteger(input.lot_size) || input.lot_size < 1)
    throw new Error("lot_size must be a positive safe integer");
  for (const cost of [input.commission_bps, input.slippage_bps])
    if (!Number.isFinite(cost) || cost < 0 || cost >= 10_000)
      throw new Error("Cost rates must be finite basis points from 0 to less than 10000");
  for (let i = 0; i < n; i++) {
    const date = input.dates[i] as string;
    const parsed = new Date(`${date}T00:00:00Z`);
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(parsed.getTime()) ||
      parsed.toISOString().slice(0, 10) !== date ||
      (i > 0 && date <= (input.dates[i - 1] as string))
    )
      throw new Error("Dates must be valid, unique ISO session dates in increasing order");
  }
  for (const [name, values, zero] of [
    ["opens", input.opens, false],
    ["closes", input.closes, false],
    ["highs", input.highs, false],
    ["lows", input.lows, false],
    ["volumes", input.volumes, true],
  ] as const) {
    if (values === undefined) continue;
    if (
      values.length !== n ||
      values.some(
        (value) => typeof value !== "number" || !Number.isFinite(value) || (zero ? value < 0 : value <= 0),
      )
    )
      throw new Error(
        `${name} must contain one finite ${zero ? "nonnegative" : "positive"} value per session; missing data cannot be silently dropped`,
      );
  }
  for (let i = 0; i < n; i++) {
    const open = input.opens[i] as number;
    const close = input.closes[i] as number;
    const high = input.highs?.[i];
    const low = input.lows?.[i];
    if (high !== undefined && high < Math.max(open, close, low ?? 0))
      throw new Error("High is below another OHLC price");
    if (low !== undefined && low > Math.min(open, close, high ?? Infinity))
      throw new Error("Low is above another OHLC price");
    if (input.initial_cash / open > Number.MAX_SAFE_INTEGER)
      throw new Error("Position quantities would exceed safe integer precision");
  }
}
