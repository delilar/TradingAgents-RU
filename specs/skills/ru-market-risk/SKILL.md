---
name: ru-market-risk
description: Evaluate an explicit MOEX position's market, liquidity, execution and event risks using verified bars, instrument facts and available schedules. Use for Russian position sizing, liquidity, stops, short eligibility or strategy feasibility; all missing inputs stay explicit.
metadata:
  group: Russian Market
---

This recipe applies to an explicit MOEX subject only. Resolve its board, currency, price quotation unit and lot size with ru_research instrument. Quotes may be delayed; distinguish the observation time from retrieval/cache time. Use completed sessions from price_history and existing indicators, returns_risk, correlation or portfolio tools as appropriate. A numerical result must retain its window, source, return basis and missing-session limitations.

Choose a relevant benchmark, such as MOEX:IMOEX for Russian equities when suitable, with aligned dates and a compatible price/total-return basis. Do not treat a RUB position and a foreign-currency benchmark as a common-currency comparison without a verified conversion series and explicit convention. A data-source outage or lack of bars is not evidence of illiquidity.

Assess actual traded volume, bid/ask spread and executable size when those data are available. Convert lots to securities only from a verified lot size; round a proposed position to tradable lots and state the resulting capital/risk difference. Include the applicable commission schedule, slippage and financing/borrow costs only when provided or verified; otherwise label them as scenario assumptions. Historical or hypothetical performance must identify costs, corporate-action treatment, cash distributions, data gaps and execution timing.

Use ru_research trading_schedules for the venue's available next-seven-day schedule, including source and retrieval time. It does not establish security-specific tradability, auction rules, broker access, lot availability or short-sale eligibility. Check those separately through a verified current source or report unknown. No tool in this recipe places an order.

Consider gap risk across nontrading periods, suspension/auction risk, corporate-event dates, concentration, leverage, currency exposure, collateral/liquidity constraints and restrictions relevant to the actual instrument. A stop price is a scenario, not a guaranteed fill through a gap. Keep IFRS/МСФО and RAS/РСБУ balance-sheet periods distinct. Missing Russian disclosures/news constrain event-risk conclusions. Give downside scenarios, evidence that would invalidate them and the inputs that remain unverified.
