// SPDX-License-Identifier: Apache-2.0

type Candle = { date: string; prices: readonly number[] };
export type SberDailySignal = {
  date: string;
  close: number;
  ema_fast: number;
  ema_slow: number;
  ready: boolean;
  eligible: boolean;
};

const scale = 100000000n;

/** System.Decimal Math.Round(..., 8), midpoint to even. All EMA arithmetic
 * here is exact fixed point, avoiding binary floating-point ties. */
function divideRoundEven(numerator: bigint, denominator: bigint): bigint {
  const negative = numerator < 0n;
  const abs = negative ? -numerator : numerator;
  const q = abs / denominator;
  const r = abs % denominator;
  const rounded = 2n * r > denominator || (2n * r === denominator && q % 2n === 1n) ? q + 1n : q;
  return negative ? -rounded : rounded;
}

function scaledPrice(price: number | undefined): bigint {
  if (
    price === undefined ||
    !Number.isFinite(price) ||
    price <= 0 ||
    price >= 1_000_000 ||
    Number(price.toFixed(8)) !== price
  )
    throw Error("Unsupported SBER close precision or range");
  return BigInt(price.toFixed(8).replace(".", ""));
}

function emaSeries(prices: readonly bigint[], period: number): bigint[] {
  const n = BigInt(period);
  const alpha = divideRoundEven(2n * scale, n + 1n);
  const result: bigint[] = [];
  for (let index = 0; index < prices.length; index++) {
    let value = 0n;
    if (index === period) {
      // The native Ema.cs seeds at index == Length, using indices 1..Length
      // (not the first Length observations and not index Length-1).
      value = divideRoundEven(
        prices.slice(1, period + 1).reduce((a, b) => a + b, 0n),
        n,
      );
    } else if (index > period) {
      const previous = result[index - 1]!;
      const close = prices[index]!;
      value = divideRoundEven(previous * scale + alpha * (close - previous), scale);
    }
    result.push(value);
  }
  return result;
}

/**
 * Reproduce the long entry price predicate of the pinned IntersectionOfTwoEma
 * (fast 5, slow 15) on completed, ascending daily raw close observations.
 * Does not authorize an order, check position/time-of-day state, or infer an
 * executable next price. Every result uses only its own and preceding bars.
 */
export function sberDailySignals(candles: readonly Candle[]): SberDailySignal[] {
  const prices = candles.map(({ date, prices }, i) => {
    if (
      !/^\d{4}-\d{2}-\d{2}$/.test(date) ||
      !Number.isFinite(Date.parse(date)) ||
      new Date(date).toISOString().slice(0, 10) !== date ||
      (i > 0 && date <= candles[i - 1]!.date)
    )
      throw Error("Invalid or unordered daily session date");
    return scaledPrice(prices[3]);
  });
  const fast = emaSeries(prices, 5);
  const slow = emaSeries(prices, 15);
  return candles.map(({ date }, i) => {
    const f = fast[i]!;
    const s = slow[i]!;
    const p = prices[i]!;
    // _tab_CandleFinishedEvent exits while Count <= either period.
    const ready = i + 1 > 15;
    return {
      date,
      close: Number(p) / Number(scale),
      ema_fast: Number(f) / Number(scale),
      ema_slow: Number(s) / Number(scale),
      ready,
      eligible: ready && f > s && p > f,
    };
  });
}
