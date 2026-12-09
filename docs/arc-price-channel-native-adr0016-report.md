# ADR-0016 B — Price Channel native development pilot

The separately approved protocol ADR0016-PRICE-CHANNEL-DEVELOPMENT-01 was frozen and dispatched on 2026-12-09, in a new owned historical profile (port 16856). The previous plan, native inputs, criteria, historical archive, and paper session were untouched. [Evidence](evidence/arc-price-channel-native-adr0016.json).

- Source code ea8e3ca; exact six previously exposed daily files and settings; engine and profile fingerprints pinned. Full local Wiki catalog provisioned and checked before startup.
- User ceiling: 2 development iterations / 24 compute passes / 10 native invocations / 25 minutes / 20% CPU / 2 GiB aggregate job commit. The 4-pass independent reserve was not consumed. Actual: 1 iteration / 12 passes / 5 calls / 107.016 seconds; zero pending or uncertain reservations. No paid API or trading. Owned job empty, independently verified zero residual exact-image processes and listeners.
- Generated Price Channel robot SBER, development only: initial backtest, native optimizer and two WF folds, base/commission/slippage stress and validation archived. Frozen fast=5, slow=15; selection calibration had seven trades, net -21.523115, PF 0.754642 and native drawdown magnitude 0.075814%. Forward folds net -5.706975 and -1.96232.
- The prior controller's SMA family and this native generated family are proven separately. The requested _within-campaign_ family transition was not observed: the measured result was INSUFFICIENT_EVIDENCE, which intentionally stops the frozen adaptive policy instead of guessing a successor.

| Development scenario | Native reported P&L (RUB) | Native commission (RUB) | Actually closed / unsettled | Native reconciliation |
| -------------------- | ------------------------: | ----------------------: | --------------------------- | --------------------- |
| Base                 |                  6.802275 |                  0.4577 | 1 / 1                       | false                 |
| Double commission    |                   6.34455 |                  0.9154 | 1 / 1                       | false                 |
| Higher slippage      |                  6.802275 |                  0.4577 | 1 / 1                       | false                 |

One position remained open. The observed 0.28 RUB terminal mark difference is attributed to a daily bar closing price unavailable at the requested cutoff (native mark 319.81 vs causal 320.09 for quantity 1), not an independent reconciliation. Closed-position drawdown is null; native reported drawdown does not establish causal drawdown. Base and higher-slippage reported position fields agree after excluding opaque run identifiers. Commission changed as expected, but the slippage stress effect is unconfirmed. Local pinned data lack certified calendar, corporate actions, and comparable benchmark. Final verdict NEEDS_MORE_TESTING; no ACCEPT. The earlier viewed 2026 period remains development-only.

Archive: 6 new completed run records (4 backtests, optimizer, validation), 6 registered statistical records, 53 artifacts. Transactional import checked source hashes, artifact hashes, baseline row equality and SQLite integrity/foreign keys, with rehearsal first. Totals 182/182/1318; 176/176/1265 unchanged, no sealed exposure or synthetic production evidence.

Next: actual owned OsEngine crash/recovery validation (C) under a separate explicit, bounded operational protocol; live-model/full historical benchmark only with separate authorization and frozen tariff/data/task budget. Keep production gates closed pending required proof. No further historical dispatch performed.

CI 48354852704 finished with Ubuntu and Windows green (Windows hosted 786 pass / 8 skip, Linux 765 pass / 29 skip), macOS cancelled rather than a pass. Local full regression for the same source 788 pass / 6 skip; this pilot made no program changes.
