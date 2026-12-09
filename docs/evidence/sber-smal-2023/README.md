# SBER SMAL: independent secondary lot-size constraints

Observed 2026-12-09 for SBER/SMAL and SBER/TQBR 2023-01-09 to 2023-12-29. This is a **conditional lower-bound cross-check**, not a direct historical lot-size observation and not a new admission criterion. No final run or native report was modified.

## Inputs and reproducibility

- `sources-manifest.json`: source URLs, exact byte lengths and SHA-256 per JSON response body, and separately the TQBR daily GCD cross-check input.
- `smal-daily-lot-bounds.csv`: 250 dated rows (including dates that remain ambiguous); `smal-daily-lot-bounds-summary.json`: aggregate counts and dated candidate sets.
- `replay.py`: validates source hashes, date identity, board identity, positive integral volumes, pagination totals, unique minute timestamps and candidate inequalities. From the workspace root, run:

```powershell
python outputs/TradingAgents-RU/docs/evidence/sber-smal-2023/replay.py --source work/arc/sber-lot-followup/official --gcd work/arc/sber-lot-followup/crosscheck/target-daily-alignment.csv --output outputs/TradingAgents-RU/docs/evidence/sber-smal-2023
```

Raw captured exchange data is retained in workspace `work/arc/sber-lot-followup/official`, not bundled in this repository directory. The manifest supplies precise HTTPS URLs if authorized reacquisition is needed; no credentials were used. HTTPS verification was active with the scoped RU CA, redirects disabled. Source market responses are 3 SMAL daily pages (250), 9 SMAL minute pages (4,440), and 3 TQBR daily pages (250). Both modes use SECID SBER. SMAL minute volumes sum exactly to daily reported volume on all 250 dates; minute values also reconcile to daily reported RUB values within 3e-11 RUB (serialized floating-point precision). Every day has positive SMAL trades. The independent intraday TQBR cross-check dated GCD is 10 on every studied date.

## Conditions and derivation

The [MOEX current SMAL description](https://www.moex.com/s1433) describes a mode in which each order is smaller than the main standard lot, and the SMAL minimum lot is one share. [MOEX Plaza-2 gateway, 2022-04-01, p.25](https://ftp.moex.com/pub/ClientsAPI/Spectra/CGate/prod/Scheme/6.18/docs/p2micexgate_ru.pdf#page=25), error 11857, documents the same constraint operationally; its authentic PDF was independently fetched and hashed. The [MOEX 2023-07-31 transition notes](https://www.moex.com/s3511) identify SMAL as the odd-lot board and state that instrument-admission conditions did not change at the settlement-cycle transition. [2023 rules archive register](https://www.moex.com/ru/documents/17019) identifies the applicable Part II revisions by effective dates; the full 2022 and 2023 PDFs were not retrieved in this check (403). For the derivation, the absence of special exchange exceptions allowing odd-lot orders at or above the main lot, the consistent board-level units, and the absence of intraday standard-lot changes are assumptions; these calculations do not establish them independently for every 2023 date.

For candidate main lot `L > 1`, if every SMAL print is a positive integer of shares bounded by `L − 1`, a candle of volume `V_i` can require no fewer than `ceil(V_i / (L−1))` trades. A non-flat candle also requires at least the number of distinct O/H/L/C prices, with one further print if its opening price equals its closing price: the same price executes at both ends. Define `P_i` as that OHLC lower bound. Then a candidate `L` is inconsistent if the sum over the day's disjoint minutes of `max(ceil(V_i / (L−1)), P_i)` exceeds the daily reported `NUMTRADES`. The weaker volume-only test is also reported. Because all reported TQBR 10-minute volumes are integral shares and divisible by 10, their per-date GCD of 10 restricts the main lot to the positive integer divisors `{1,2,5,10}` under the assumption that these are true sums of standard lots that day. Positive odd-lot trading excludes `1` under the SMAL bound; the other candidates are constrained by the minute-derived inequalities. These necessary constraints are not sufficient to reconstruct individual prints or a complete feasible trade allocation.

## Results

- Volume-only minute bound rules out `L=2` on 249 and `L=5` on 65 of 250 dates. Daily-average bound alone rules out `L=5` on 8 dates.
- With the distinct-price/endpoints lower bound, `L=2` is ruled out on 249 dates and `L=5` on 91 dates. `L=10` remains compatible with these necessary inequalities on every studied date; this does not mean it is proven on every date.
- Combined conditional candidate sets: `{10}` on 91 dates; `{5,10}` on 158 dates; `{2,5,10}` on one date, 2023-11-06 (nine SMAL one-share trades). The output deliberately preserves the 159 ambiguous dates instead of inferring a constant lot across them. The proposed main-lot size 10 is only independently corroborated under these stated conditions, and this cross-check is subordinate to any effective-dated primary TQBR instrument/lot decisions or authenticated direct archival reference observations.
