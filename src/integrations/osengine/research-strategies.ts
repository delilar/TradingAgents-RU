// SPDX-License-Identifier: Apache-2.0
export const researchStrategies = [
  "IntersectionOfTwoEma",
  "CountertrendBollinger",
  "BreakMomentum",
  "BreakPriceChannel",
] as const;
export type ResearchStrategy = (typeof researchStrategies)[number];
export const researchTimeframes = ["Day", "Min30", "Hour1"] as const;
export type ResearchTimeframe = (typeof researchTimeframes)[number];

export const researchAxes: Record<ResearchStrategy, readonly [string, string]> = {
  IntersectionOfTwoEma: ["fast EMA1 period", "slow EMA2 period"],
  CountertrendBollinger: ["Bollinger Length", "Bollinger Deviation"],
  BreakMomentum: ["Momentum Period", "Stop Value"],
  BreakPriceChannel: ["Up Line Length", "Down Line Length"],
};

export function researchPeriodsValid(
  strategy: ResearchStrategy,
  fastStart: number,
  fastStop: number,
  slowStart: number,
  slowStop: number,
) {
  if (strategy === "CountertrendBollinger")
    return fastStart >= 7 && fastStop <= 48 && slowStart >= 1 && slowStop <= 5;
  if (strategy === "BreakMomentum") return fastStart >= 10 && slowStart >= 1 && slowStop <= 20;
  if (strategy === "BreakPriceChannel")
    return fastStart >= 7 && fastStop <= 48 && slowStart >= 7 && slowStop <= 48;
  return slowStart >= 3 && fastStop < slowStart;
}

export function researchRobot(strategy: ResearchStrategy, fast: number, slow: number) {
  const fixed = {
    Regime: "OnlyLong",
    "Volume type": "Contracts",
    Volume: 1,
    "Order type": "Market",
    "Slippage %": 0,
  };
  const [first, second] = researchAxes[strategy];
  return {
    warmup:
      strategy === "BreakPriceChannel" || strategy === "IntersectionOfTwoEma" ? Math.max(fast, slow) : fast,
    parameters: { ...fixed, [first]: fast, [second]: slow },
  };
}
