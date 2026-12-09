# ADR-0014 — ARC autonomous research and bounded execution

Date: 2026-12-09. Proposed on separate branch codex/arc-autonomous-2026-12-09, baseline 189da51; OSENGINE-1.0 and ARC-1.0 frozen.

Baseline: Windows 726 pass/6 skip; Linux 713/19; lint zero; SQLite 140 experiments/140 trials/947 artifacts. Read-only backup SHA256 b845ff908b7317b45fb1c695db2fe605f027b00502213390037e465a9bc9ac05.

- ARC-1: enforce stage reserves, deadlines, locally owned process containment, and trusted usage receipts. External engines and providers outside process containment are not represented as OS hard quotas. No paid calls without a budget.
- ARC-4/5: structured intent, archived evidence citations, and measured adaptive choices within immutable policy and budgets. No closed Holdout or production admission from fixtures.
- GENERATION-TOPOLOGY-01: bounded isolated diagnosis of native multi-tab timing/reproducibility; retain native fail-closed gate and Pair restriction.
- PORTFOLIO-CORPORATE-REPLAY-01: extend existing shared cash engine for ordered dated multi-leg exact execution, preserving V2 pair behavior. No reconstructed or fractionally scaled fills for the new path. Preserve production signed admission restrictions; verify with independent existing single-instrument corporate ledger plus manual aggregate reconciliation.
- F: full regression, independent review, preserve archive and paper, isolated CI branch; report actual coverage not estimates.

No real trading; no changes to historical experiments or acceptance gates.

## Implementation checkpoint

See [technical report](../arc-autonomous-adr0014-report.md) and [TRACEABILITY 2.1](../requirements/TRACEABILITY.md) for completed scopes, TEST_ONLY boundaries, external dependencies and cross-review corrections.

### CI portability follow-up

Windows hosted runner reproduced a false-negative exact-path comparison in pinned OsData (CI 48330425749, job 148397109498). Commit 170b35b accepts the explicit configured root alias or its canonical path only for the exact derived suffix; realpath, exact candle/settings containment, engine identity and content fingerprints remain mandatory. A junction fixture tests the accepted root alias and refusal of an unconfigured alias. This does not relax market-data or ACCEPT evidence.
