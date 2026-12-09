// SPDX-License-Identifier: Apache-2.0
export type Candle = { time: string; open: number; high: number; low: number; close: number; volume: number };
const finite = (x: number) => Number.isFinite(x);
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);
export function auditCandles(
  candles: Candle[],
  expectedTimes: string[] | null,
  corporateActionsComplete: boolean | null,
) {
  const errors: string[] = [],
    seen = new Set<number>();
  candles.forEach((c, i) => {
    if (
      !Number.isFinite(Date.parse(c.time)) ||
      seen.has(Date.parse(c.time)) ||
      (i > 0 && Date.parse(c.time) <= Date.parse(candles[i - 1]!.time))
    )
      errors.push(`invalid_order_or_time:${i}`);
    seen.add(Date.parse(c.time));
    if (
      ![c.open, c.high, c.low, c.close, c.volume].every(finite) ||
      Math.min(c.open, c.low, c.close) <= 0 ||
      c.volume < 0 ||
      c.low > Math.min(c.open, c.close) ||
      c.high < Math.max(c.open, c.close)
    )
      errors.push(`invalid_ohlcv:${i}`);
  });
  const expected = expectedTimes?.map((t) => Date.parse(t)) ?? null;
  const expectedSet = expected === null ? null : new Set(expected);
  if (
    expected !== null &&
    (expected.some((t, i) => !Number.isFinite(t) || (i > 0 && t <= expected[i - 1]!)) ||
      expectedSet!.size !== expected.length)
  )
    errors.push("invalid_expected_calendar");
  const missing = expectedTimes?.filter((t) => !seen.has(Date.parse(t))) ?? null;
  const unexpected =
    expectedSet === null
      ? null
      : candles.filter((c) => !expectedSet.has(Date.parse(c.time))).map((c) => c.time);
  return {
    valid:
      candles.length > 0 &&
      errors.length === 0 &&
      missing?.length === 0 &&
      unexpected?.length === 0 &&
      corporateActionsComplete === true,
    errors,
    missing,
    unexpected,
    calendar: expectedTimes === null ? "UNVERIFIED" : "CHECKED",
    corporate_actions: corporateActionsComplete === true ? "COMPLETE" : "UNVERIFIED",
    observations: candles.length,
  };
}
export type Fill = { time: string; symbol: string; quantity: number; price: number; fee: number };
export function markToMarket(
  initialCapital: number,
  fills: Fill[],
  marks: { time: string; prices: Record<string, number> }[],
  reportedNet: number | null = null,
) {
  if (!(initialCapital > 0) || !finite(initialCapital)) throw Error("Invalid initial capital");
  const ordered = [...fills].sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  if (
    ordered.some(
      (f) =>
        !Number.isFinite(Date.parse(f.time)) ||
        !f.symbol ||
        f.quantity === 0 ||
        ![f.quantity, f.price, f.fee].every(finite) ||
        f.price <= 0 ||
        f.fee < 0,
    )
  )
    throw Error("Invalid fill");
  if (
    marks.some(
      (m, i) =>
        !Number.isFinite(Date.parse(m.time)) ||
        (i > 0 && Date.parse(m.time) <= Date.parse(marks[i - 1]!.time)),
    )
  )
    throw Error("Marks must be strictly ordered");
  let cash = initialCapital,
    realized = 0,
    cursor = 0,
    fees = 0;
  const positions = new Map<string, { quantity: number; cost: number }>();
  const points = marks.map((m) => {
    while (cursor < ordered.length && Date.parse(ordered[cursor]!.time) <= Date.parse(m.time)) {
      const f = ordered[cursor++]!,
        p = positions.get(f.symbol) ?? { quantity: 0, cost: 0 };
      // Historical long-only ledger. Negative inventory is rejected rather than silently misvalued.
      if (p.quantity + f.quantity < -1e-9) throw Error("Short inventory unsupported");
      if (f.quantity > 0) {
        p.cost += f.quantity * f.price;
        p.quantity += f.quantity;
      } else {
        const basis = p.quantity === 0 ? 0 : p.cost / p.quantity;
        realized += -f.quantity * (f.price - basis);
        p.cost += f.quantity * basis;
        p.quantity += f.quantity;
      }
      realized -= f.fee;
      fees += f.fee;
      cash -= f.quantity * f.price + f.fee;
      positions.set(f.symbol, p);
    }
    let marketValue = 0,
      cost = 0;
    const missing: string[] = [];
    const holdings: {
      symbol: string;
      quantity: number;
      cost_basis: number;
      average_price: number;
      mark_price: number | null;
      market_value: number | null;
    }[] = [];
    for (const [symbol, p] of positions)
      if (Math.abs(p.quantity) > 1e-9) {
        const price = m.prices[symbol];
        const available = price !== undefined && finite(price) && price > 0;
        if (!available) missing.push(symbol);
        else marketValue += p.quantity * price;
        cost += p.cost;
        holdings.push({
          symbol,
          quantity: p.quantity,
          cost_basis: p.cost,
          average_price: p.cost / p.quantity,
          mark_price: available ? price : null,
          market_value: available ? p.quantity * price : null,
        });
      }
    return {
      time: m.time,
      cash,
      realized_pnl: realized,
      unrealized_pnl: missing.length ? null : marketValue - cost,
      equity: missing.length ? null : cash + marketValue,
      missing,
      holdings,
      market_value: missing.length ? null : marketValue,
      cost_basis: cost,
      fees_to_date: fees,
    };
  });
  const last = points.at(-1),
    complete = cursor === ordered.length && points.length > 0 && points.every((p) => p.equity !== null);
  const net = complete ? last!.equity! - initialCapital : null;
  const processedAll = cursor === ordered.length;
  return {
    points,
    realized_pnl: processedAll ? (last?.realized_pnl ?? null) : null,
    unrealized_pnl: processedAll ? (last?.unrealized_pnl ?? null) : null,
    snapshot_realized_pnl: last?.realized_pnl ?? null,
    snapshot_unrealized_pnl: last?.unrealized_pnl ?? null,
    net_pnl: net,
    reconciled: complete && (reportedNet === null || Math.abs(net! - reportedNet) <= 1e-6),
    unprocessed_fills: ordered.length - cursor,
  };
}
export function positionSize(x: {
  capital: number;
  price: number;
  lot: number;
  risk_fraction: number;
  stop_distance: number;
  max_capital_fraction: number;
  available_volume: number | null;
  max_volume_fraction: number;
}) {
  if (
    !Object.values(x)
      .filter((v) => v !== null)
      .every((v) => finite(v as number)) ||
    x.capital <= 0 ||
    x.price <= 0 ||
    !Number.isInteger(x.lot) ||
    x.lot < 1 ||
    x.stop_distance <= 0 ||
    x.risk_fraction <= 0 ||
    x.risk_fraction > 1 ||
    x.max_capital_fraction <= 0 ||
    x.max_capital_fraction > 1 ||
    x.max_volume_fraction <= 0 ||
    x.max_volume_fraction > 1 ||
    (x.available_volume !== null && x.available_volume < 0)
  )
    throw Error("Invalid sizing inputs");
  if (x.available_volume === null) return { quantity: null, lots: null, reason: "Liquidity unavailable" };
  const quantity =
    Math.floor(
      Math.min(
        (x.capital * x.risk_fraction) / x.stop_distance,
        (x.capital * x.max_capital_fraction) / x.price,
        x.available_volume * x.max_volume_fraction,
      ) / x.lot,
    ) * x.lot;
  return { quantity, lots: quantity / x.lot, reason: null };
}
export function executionCost(x: {
  quantity: number;
  price: number;
  commission_fraction: number;
  slippage_steps: number;
  tick_size: number;
}) {
  if (
    !Object.values(x).every(finite) ||
    x.quantity === 0 ||
    x.price <= 0 ||
    x.commission_fraction < 0 ||
    x.slippage_steps < 0 ||
    x.tick_size <= 0
  )
    throw Error("Invalid execution inputs");
  const fill_price = x.price + Math.sign(x.quantity) * x.slippage_steps * x.tick_size;
  if (fill_price <= 0) throw Error("Invalid stressed price");
  const commission = Math.abs(x.quantity) * fill_price * x.commission_fraction,
    slippage = Math.abs(x.quantity) * x.slippage_steps * x.tick_size;
  return { fill_price, commission, slippage, total_cost: commission + slippage };
}
export function financialMetrics(
  equity: (number | null)[],
  periodsPerYear: number,
  closedPnl: number[] | null = null,
  riskFreePerPeriod = 0,
) {
  if (
    !finite(periodsPerYear) ||
    periodsPerYear <= 0 ||
    !finite(riskFreePerPeriod) ||
    (closedPnl !== null && !closedPnl.every(finite))
  )
    throw Error("Invalid frequency");
  if (equity.length < 2 || equity.some((v) => v === null || !finite(v) || v <= 0))
    return { status: "NOT_APPLICABLE", reason: "Complete positive marked equity required" } as const;
  const e = equity as number[],
    returns = e.slice(1).map((v, i) => v / e[i]! - 1),
    excess = returns.map((r) => r - riskFreePerPeriod),
    mean = sum(excess) / returns.length;
  const variance = returns.length > 1 ? sum(excess.map((r) => (r - mean) ** 2)) / (returns.length - 1) : null;
  let peak = e[0]!,
    dd = 0;
  for (const v of e) {
    peak = Math.max(peak, v);
    dd = Math.max(dd, (peak - v) / peak);
  }
  const annual = (e.at(-1)! / e[0]!) ** (periodsPerYear / returns.length) - 1,
    downside = Math.sqrt(sum(excess.map((r) => Math.min(0, r) ** 2)) / returns.length);
  const grossLoss = closedPnl === null ? null : -sum(closedPnl.filter((p) => p < 0)),
    grossGain = closedPnl === null ? null : sum(closedPnl.filter((p) => p > 0));
  return {
    status: "COMPUTED",
    returns,
    net_return: e.at(-1)! / e[0]! - 1,
    annual_return: annual,
    max_drawdown: dd,
    sharpe:
      variance !== null && variance > 0 ? (mean / Math.sqrt(variance)) * Math.sqrt(periodsPerYear) : null,
    volatility: variance === null ? null : Math.sqrt(variance * periodsPerYear),
    sortino: downside > 0 ? (mean / downside) * Math.sqrt(periodsPerYear) : null,
    calmar: dd > 0 ? annual / dd : null,
    profit_factor: grossLoss !== null && grossLoss > 0 ? grossGain! / grossLoss : null,
    closed_trades: closedPnl?.length ?? null,
  } as const;
}
export function compareBenchmark(
  strategy: (number | null)[],
  benchmark: (number | null)[],
  sameDates: boolean,
  totalReturnVerified: boolean,
) {
  if (
    !sameDates ||
    strategy.length !== benchmark.length ||
    strategy.length < 2 ||
    [...strategy, ...benchmark].some((v) => v === null || !finite(v) || v <= 0)
  )
    return { status: "NOT_APPLICABLE", reason: "Aligned complete positive equity required" };
  return {
    status: "COMPUTED",
    excess_return: strategy.at(-1)! / strategy[0]! - benchmark.at(-1)! / benchmark[0]!,
    basis: totalReturnVerified ? "TOTAL_RETURN" : "PRICE_ONLY_DIVIDENDS_UNVERIFIED",
  };
}
