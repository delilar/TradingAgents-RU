# ADR-0006: evidence for historical SBER/TQBR lot size

Observed on 2026-12-09. Scope: SBER ordinary share, ISIN RU0009029540, TQBR, dataset 2023-01-09 through 2023-12-29.

## Primary evidence and limitations

**Direct dated evidence**: [MOEX Group presentation, August 2023, slide 2](https://www.moex.com/files/45f4r2h2atbb1tff7dqmvmbqc8#page=2). Web PDF rendering returned a dated instrument-card table. Normalized fields: as-of 31.07.2023; SECID SBER; ISIN RU0009029540; BOARDID TQBR; lot size 10; RUB; ordinary stock. The acquisition was through the Web PDF extractor, not an independently downloaded and hashed PDF. This is one dated reference observation only; the presentation does not establish tick size or the start/end dates of unchanged lot size. The slide date August 2023 is not the as-of date 31.07.2023.

Other **corroborating** primary sources:

- [MOEX, dated 15 February 2023, table A-5 row 17](https://fs.moex.com/f/17780/20230215-370-uvedomlenie-krupnye-pakety-a-5-isklju.pdf#page=1). Effective 16 February 2023, removed prior entries from the large-package trading mode table, including SBER standard lot 10. Different mode, so not counted as a TQBR session observation.
- [MOEX, dated 24 August 2023](https://www.moex.com/n63388) and [28 August 2023](https://www.moex.com/n63464). September 1 changes list T+ and other modes, SBER absent. Follow-up schedules the next periodic review on 1 March 2024. This supports but does not independently establish every day's unchanging lot configuration.
- [MOEX periodic lot review principle](https://www.moex.com/a8520) describes setting the initial lot and revisiting lot sizes semi-annually in March and September. No historical revision/effective version for this principle was proved for every date of 2023, no exhaustive history of exceptions obtained.
- [MOEX, dated 21 July 2025](https://www.moex.com/n92172). SBER changes in T+ from 10 to 1 effective 1 August 2025. This does not prove when the prior size 10 began.
- [MOEX presentation, April 2020, slide 19](https://www.moex.com/files/4vankxwr3q4rpx9wgs4nnfgwmx#page=19). TQBR SBER example shows lot 10, but this is earlier than the target period and not an actual dated 2023 observation.

The MOEX ISS historical query attempted:
[historical board/security/date](https://iss.moex.com/iss/history/engines/stock/markets/shares/boards/TQBR/securities/SBER.json?from=2023-01-09&till=2023-01-09).
The Web tool could not access it; curl with permitted network did not validate the certificate (SEC_E_UNTRUSTED_ROOT); Python requests with the existing scoped trusted work/ru-ca/moex-ca-bundle.pem and redirects disabled timed out during TLS handshake (15 s). No authentic historical history body or TradeStats body was captured. The local AlgoPack runtime/source checkout did not provide a 2023 capture. No verification bypass was attempted and no apparent modern lot or unsupported daily VOL/NUMTRADES inference was used. Complete periodic or explicit daily historical instrument reference/lot records are still required for full-period coverage.

## Existing native archive read-only result

Both market observations contain 250 distinct supplied market dates (2023-01-09 to 2023-12-29). Exactly 1 date independently observed in TQBR: 2023-07-31. The other 249 dates lack this level of evidence; even if every supplied date were covered, a separate official trading calendar completeness check remains necessary.

Read-only collection against files under work/arc/candle-market-stress-v1/development/runs:

| Run | SHA-256 ostester-report.json | Native type / lot | Orders / fills | Dated lot mismatch |
| --- | --- | --- | ---: | --- |
| ta_106229457008498692607b2993c35679 | 207fa29534518a37b0d4e62045422537768a635331263b2b3afe3c06a3ba3fd7 | None / 1 | 151 / 150 | 1/1 dated fill |
| ta_4abef52a67d440b3a8ade5475a88ba5c | 73745780ed3896ee287b391690655387b611abbb2eea16b46c63f9c0c835d88c | None / 1 | 151 / 150 | 1/1 dated fill |

market-observations.json SHA-256 in both: 00e79f6a013e7075f33504d2ceea25fcbaebb2579a54eeb5998fccb5edad4a09.

The affected identical execution identity on each side is 46:47:0:0:0 at native dataset date 2023-07-31T00:00:00.0000000. Both are Buy, 1 native tester lot, native instrument_quantity=1, shares_quantity=null, reported lot_size=1. The lot mismatch is observed on the date of this fill; its share quantity is not retrospectively reconstructed. No order creation occurs on that date in either archive.

Conclusion: configurationComparison=MISMATCH, coverage=PARTIAL, unitIssues=POSITION_UNITS_NOT_STOCK,UNVERIFIED_SHARE_QUANTITY, verified=false for both sides. Lot 10 may be tested in isolated development as a historically supported hypothesis; not labelled verified across all 250 session dates. No recalculation or rewriting of old native records.

## Reproduction and interface

`collectHistoricalLotEvidence(context, nativeReport, observations?)` in src/integrations/osengine/historical-lot-evidence.ts:

- context has ticker, board, isin, from, to, marketDates (unique explicit dataset dates).
- nativeReport is the original JSON report containing execution_export.
- observations defaults to reviewed SBER_2023_LOT_OBSERVATIONS; any additional supplied observations must be externally checked direct dated evidence, not inferred from current cards or values. Structural validation of a source URL alone cannot authenticate a new observation.
- validates native links/quantity identities and stock semantics, preserves missing versus unproven shares, exact date-specific orders/fills and date coverage as separate properties. Native dates are dataset wall-clock dates rather than asserted UTC conversions. It is read-only and independent of final admission.

Unit tests: test/mcp/osengine-historical-lot-evidence.test.mjs. Test-only fixture one-day success demonstrates scope handling, not proof across the research period.

## Additional source acquisition checks (2026-12-09)

- Official [daily/monthly security-parameters archive](https://www.moex.com/ru/iratraderesultsarchive), also indexed as [a8890](https://www.moex.com/a8890), documents calendar and trading-session dates, board name, currency, SECID, ISIN, instrument type, lot size and tick size. The index describes selectable day/month downloads; it did not reveal filled parameters or historical files for 2023. A standard verified HTTPS request failed certificate verification. Repeating once with the locally validated CA bundle, hostname verification active and redirects off, returned HTTP 403 with the literal response "Access to resource was blocked." No form action or download URL could be obtained from this body. The response body SHA-256 is 43c081d5e8ddd365c254573576bfbf14ea88c53fc384cd2c195f681461cd3b61, retained locally as work/moex-ira-archive-web.html for diagnostic provenance, **not** as market evidence. No block bypass attempted.
- Official archive URL [tradestats_2023.7z](https://download.moex.com/Link/1130112338221195/tradestats_2023.7z) (indexed from moexalgo samples) was probed by HEAD only. Standard verified HTTPS failed because of a missing issuer certificate; one scoped verified CA request yielded HTTP 404, no redirect. No bulk archive was downloaded.
- Small unauthenticated [SBER TradeStats API historical request for 2023-01-09](https://apim.moex.com/iss/datashop/algopack/eq/tradestats/SBER.json?from=2023-01-09&till=2023-01-09&limit=10) with scoped CA verification and no redirects yielded HTTP 401, application/json, body message Unauthorized. No paid subscription or credentials used.
- [Official moexalgo Super Candles schema](https://github.com/moexalgo/moexalgo.github.io/blob/main/docs/description/supercandles.md) distinguishes volume in lots and trade value in rubles. In an authenticated and board-confirmed sample with positive volumes, same-scope low/high in rubles per share and verified rounding conventions, a potential indirect estimate is the integer lot compatible with trade value divided by volume times high/low. The available schema has SECID but no explicit board ID on each row. Consequently scope and full-session completeness would also have to be established. No trade values or price bounds were obtained, and this potential estimate is not an additional observation.

The above availability checks do not alter the reference corpus or the collector outcome.
