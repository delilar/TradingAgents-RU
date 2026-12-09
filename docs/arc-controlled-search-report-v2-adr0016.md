# ARC E/F controlled benchmark v2 — independent-review correction report

[Preregistration](arc-controlled-search-preregistration-v2-adr0016.md), commit `6c4dc293f8b173076cd38f086dd8458154f5849b`, predates v2 execution. [Historical v1 report](arc-controlled-search-report-adr0016.md) and [v1 raw evidence](evidence/arc-controlled-search-ef-v1.json) are unchanged. [Full v2 evidence](evidence/arc-controlled-search-ef-v2.json) is the current deterministic reference. No new scientific tuning, native execution, real LLM or budget authorization.

## Corrections and comparison

The v2 task identity binds the exact complete generated raw corpus (8 candidates × 3 time windows per task, including unselected candidates), not just generator input names/indices. The fingerprint binds full declared fixture specification (windows, generator constants, costs, criteria, candidate set, search/anchor policies, mock pricing) and task. Only opaque dataset identity and prior archive are available to the selection loop; actual development observations enter only after the selected-candidate fingerprint has been frozen.

The v1 PF was positive/negative fractional-return sum. v2 is gross positive/absolute gross negative simulated **cash** P&L at reinvested opening equity, with unchanged PF threshold 1.2. For every evaluated trace, gross positive minus gross negative reconciles to normalized equity change within numerical tolerance. This is still a synthetic normalized-equity model with fictional closed trades; it does not prove native PF, fees, slippage, fills or trading reconciliation.

Observed v2-v1 comparison of every task and method: **zero changed discovery eligibility statuses, candidate sequences, winners, stop reasons, development or stress eligibility**. Numeric PF values and identity hashes change by design. Thus the v1 scientific interpretation and totals remain unchanged even with corrected arithmetic.

| Method             | Discovery passes /96 | Total passes /120 | Selection | Development eligibility | Development+stress eligibility | Availability at checkpoints 1/2/4/8 |
| ------------------ | -------------------: | ----------------: | --------: | ----------------------: | -----------------------------: | ----------------------------------- |
| GRID               |                   96 |               112 |         8 |                       3 |                              3 | 12/12/12/12 tasks                   |
| RANDOM             |                   96 |               112 |         8 |                       3 |                              3 | 12/12/12/12 tasks                   |
| ARC_DETERMINISTIC  |                   24 |                36 |         6 |                       3 |                              0 | 12/6/1/1 tasks                      |
| ARC_LLM_CONTROLLED |                   20 |                34 |         7 |                       3 |                              3 | 12/4/2/0 tasks                      |

Maximum allowances match; actual consumed passes do not. Checkpoint availability counts are not eligibility counts. This is not a matched-pass or statistical-superiority experiment. Synthetic controlled prior ranker still finds the injected persistent edge in 3/3 tasks while deterministic ARC misses it in 3/3. Grid/Random/controlled-anchor selected reversal candidate fails subsequent development; all arms have no eligible candidate in scarcity. All 48 task outcomes remain descriptive; DSR NOT_APPLICABLE, no ACCEPT and no independent trial-count claim. Mock usage 12 requests, 2,640 simulated tokens and USD 0.00408 computed mock tariff cost; actual paid requests/tokens/cost, native invocations and real orders all 0.

## Reproduction and archive verification

- Separate Windows x64, Node v22.22.0 dependency build, run elapsed 26.861 s. Full [regression](../test/mcp/osengine-arc-controlled-search-benchmark.test.mjs) passed 1/1 (34.077 s); checks byte SHA, reconstructed canonical scientific hashes from actual archive and replay, deep equality of all canonical fields, corpus identities for all tasks and observations against corpus/cost/gross cash P&L. Timings and runtime metadata remain outside the cross-run scientific identity, but byte SHA covers exact captured file.
- Frozen result hash `sha256:74f5fe1e7d2ba6a211e15d8388e21f62724afdc815c483755b78087e9d07f8f2`; exact archive file SHA-256 `394d236c03090cc15d9912e4ab6f50de2fe58757eb07fc8d91883337a8fdfa33`.
- After standard build, `node scripts/run-arc-controlled-benchmark.mjs` now emits v2. Its reference test uses the v2 archive, not v1. Both historical and current archives remain separately versioned.
- Actual model and market comparison remain PARTIAL/DEFERRED as in v1. See the original preregistration for the separately authorized real pilot budget proposal and prerequisites.
