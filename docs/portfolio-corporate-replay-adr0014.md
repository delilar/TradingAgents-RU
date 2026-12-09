# PORTFOLIO-CORPORATE-REPLAY-01 — ADR-0014 multileg extension

Existing shared-cash replay extended, no secondary portfolio ledger. Test-only V3 consumes exact unscaled ordered legs (partial buys/sells), validates integer dated lots and volume, rejects missing mark, stale/decreasing or daily-volume-contradictory observations, oversell, ambiguous timestamp ordering, data gaps, residual terminal inventory and insufficient common cash or caps. It never infers unavailable fills. Each funded position's average cost basis survives rebase and is released proportionally on partial exits. V2 signed source integration remains pair-only.

Two instrument synthetic fixture, 5000 initial units, 7 fills, two simultaneous positions, split 2:1 then consolidation 1:2, dated lots 10→5, one paid and one unpaid dividend. No market claim; TEST_ONLY, permits_admission=false.

| Day | Equity | Cash / receivable treatment                 |
| --- | -----: | ------------------------------------------- |
| 1   |   5015 | Cash 1975, market value 3040                |
| 2   |   5274 | Cash 2524, market value 2675, receivable 75 |
| 3   |   5335 | Cash 5320, market value 0, receivable 15    |

Total trade P&L 260, paid dividend 60, outstanding entitlement 15; capital + total 335 = 5335. Each balance component and daily equity reconciled with sum of existing independent scoped corporate ledger reports, not just final P&L. Deterministic replay verified. There is no production evidence authority, signed multi-fill source or cash-in-lieu support. Loss of any of these proofs does not change ACCEPT gates.

Independent review found an initially insufficient liquidity bound; fixed in a2f7027 (daily total must cover each observation, per-day observations nondecreasing). Covered by targeted regression. Source: [allocation-replay](../src/integrations/osengine/allocation-replay.ts), [tests](../test/mcp/osengine-allocation-multileg.test.mjs).
