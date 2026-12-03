---
name: ru-macro-outlook
description: Build a Russian-market macro backdrop for an explicit MOEX asset or requested Russia analysis, using current verified CBR, inflation, FX and commodity evidence only when the corresponding tools are actually configured.
metadata:
  group: Russian Market
---

Apply this recipe to a requested Russian-market backdrop or an explicitly identified MOEX asset. Name the horizon and the exposures that matter for the subject rather than importing a US macro template unchanged.

For the Bank of Russia policy rate, distinguish decision date, effective date, next scheduled meeting if verified, and the source's retrieval time. Inflation has a reference period, publication date and revision status. An FX figure needs its pair, unit, observation date and convention: a central-bank reference rate is not automatically an executable exchange quote. No fixed current rate, inflation number or exchange rate belongs in this recipe.

Use optional CBR/Russian macro MCP tools only if actually offered by the running application and the discovered schema confirms the requested series. ru_research itself does not supply a CBR rate or a corporate-news feed. When a source is absent, report which parts of the backdrop are unavailable; do not fill them from memory, generic foreign-market series or invented tool names. Preserve source, as_of/reference period, publication date and retrieved_at separately.

Relate verified rates, inflation, currency and commodity evidence to the company's funding, demand, margins and valuation. Consider budget/tax changes, capital controls, sanctions and sector/geopolitical risks only with dated evidence relevant to the instrument. Identify the accounting currency and IFRS/МСФО versus RAS/РСБУ period of company figures used alongside macro data. Distinguish observed facts from conditional scenarios and mark causal interpretations as inferences.

Use quote and completed price_history for a suitable Russian benchmark when configured, preserving delay, currency, raw-price versus total-return basis and session dates. Conclude with scenarios, transmission channels, the evidence that would change them and the material coverage gaps. The existing macro workflow remains available for other markets.
