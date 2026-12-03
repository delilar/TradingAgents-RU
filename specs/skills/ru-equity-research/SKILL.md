---
name: ru-equity-research
description: Research an explicitly identified MOEX equity using configured MCP market data and ru_research for instrument facts, available fundamental snapshots, dividends and analyst forecasts. Use for a Russian company's business, valuation, financial results or corporate events; keep foreign-market workflows intact.
metadata:
  group: Russian Market
---

Apply this recipe to an explicit MOEX listing, for example MOEX:SBER, after resolving ambiguity with the user or a verified instrument lookup. A bare ticker such as T can identify a foreign listing; do not silently reinterpret it as MOEX:T. Preserve SECID, board, UID/asset UID, ISIN and FIGI when actually supplied. Unknown identifiers stay unknown.

Start with ru_research operation instrument, quote and completed daily price_history. Record currency, lot size, source, trade/observation time, source as_of/cache time, retrieval time and any delay. For fundamentals, dividends and forecasts, call the corresponding ru_research operation only as needed. If the configured server or required permission is absent, explain the missing coverage. The read-only tool does not place orders.

Fundamentals from T-Invest are provider snapshots. Establish IFRS/МСФО versus RAS/РСБУ, consolidated versus separate accounts, fiscal/TTM/MRQ period, period end, publication date, restatement status, currency and monetary scale from issuer evidence before combining figures or computing comparisons. The verified snapshot does not expose every one of these attributes. Keep them null/unknown rather than calling a snapshot a financial filing, assuming millions of RUB, annualizing a quarter, or mixing parent-company and consolidated earnings. Ratios and percentage scales must be confirmed before conversion. Missing values do not become zero. Cite the recorded evidence and mark derived calculations and inferences.

Separate announced, recommended, shareholder-approved and paid dividends. A provider's payout row alone does not establish all these states, tax treatment or the holder's entitlement. Distinguish last-buy, record and payment dates and the per-security amount/currency. Review dilution, splits, buybacks, reorganizations and other corporate actions through verified issuer disclosures. Raw price returns and total returns including distributions answer different questions.

Russian corporate news/disclosure coverage is currently unsupported by ru_research. If an optional source is offered, inspect its actual schema and dates before use; otherwise name the event-coverage gap. No headlines is not evidence of no events. Analyst targets are dated opinions, not guaranteed returns. Finish with the business/valuation evidence, explicit uncertainties and missing records that would change the assessment.
