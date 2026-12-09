# ADR-0017 — Codex subscription implementation and live role smoke

## Architecture

The existing TradingAgents ChatGPT provider uses the app's own direct Responses client. It remains available for existing use cases; ARC Codex uses the official installed **Codex App Server (stdio JSON-RPC)** instead. See the [official App Server documentation](https://learn.chatgpt.com/docs/app-server), [authentication](https://learn.chatgpt.com/docs/auth), and generated local protocol contract from CLI 0.167.0. No OAuth token extraction, direct HTTP endpoint invocation, API key or paid credit redemption.

The operator CLI research operation is `role-codex-run` with `OSENGINE_ARC_CODEX_EXECUTABLE` set to the absolute installed official binary. Existing `role-reports` and `budget-status` show receipts. The operation is deliberately not an autonomous model tool. Freeze `provider: "codex"`, model slug (both model and modelVersion because deployment hash is not available), effort low/medium/high and zero increment subscription tariff, `billingMode: "chatgpt_subscription"`. Example model gpt-6.2-sol.

The adapter uses managed ChatGPT account status, requires backend ordinary included usage true and no available paid credits, rejects unknown or exhausted quota or a changed model, rechecks constraints just before turn/start. Uses isolated ephemeral working directory, no shell/unified exec/apps/plugins/multi-agent/browser/computer/goal tools, no hooks (disabled and independently checked through hooks/list before and after thread creation), no web search and all inherited enabled MCP entries explicitly disabled with effective-config verification. Never passes the research archive path to the model; input is the existing filtered role evidence. No fallback or automatic retry. Model output is not authority to dispatch or admit. Standard tier only. Quota snapshots are observations, not a guarantee against concurrent changes in other clients, and token caps are local reservation/violation checks rather than provider-enforced caps.

Ledger uses existing transactional reserve/settle and idempotency. $0 is additional API spend, not the cost of the user's subscription. Receipt records token categories, requested model/catalog slug and effort, elapsed time, safe limit snapshots, original response hash/format and thread/turn identifier (private local archive). No usage or unknown outcome is not zero usage: sent requests retain uncertainty and pause; verified pre-dispatch refusal does not debit compute/tokens and pauses. Final known exhausted/unavailable quota pauses in the same SQLite settlement transaction; a valid last interpretation can still be archived, never dispatchable. Direct API cost accounting remains unchanged.

## Actual smoke

[Sanitized evidence](evidence/arc-codex-subscription-adr0017.json). Four isolated operator attempts on copies of the 182-experiment archive; only three dispatched actual subscription turns, no native passes, not part of a real market benchmark.

| Attempt                                       | Result                                                                                            | Actual tokens |     Time |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------- | ------------: | -------: |
| Initial preflight                             | NOT_DISPATCHED, paused                                                                            |             0 |        — |
| gpt-6.2-sol low                               | SETTLED; model output rejected by local schema/evidence validator                                 |        11,597 | 27.078 s |
| Revised contract gpt-6.2-sol low              | SETTLED; REVIEW_REQUIRED (valid structured interpretation, no proposal due insufficient evidence) |        11,138 |  9.690 s |
| Post-review Research Director gpt-6.2-sol low | SETTLED; REVIEW_REQUIRED (valid abstention), hooks verified off                                   |        11,139 | 10.796 s |

Three turns, 33,874 reported tokens (32,705 input, 1,169 combined output; 0 reasoning output reported); $0 incremental API spend. Managed ChatGPT mode, ordinary usage permitted, quota display 56% before/after; paid credit availability false. No claim that displayed 56% is exact cost of either turn. First failure preserved. Second rejection was not reclassified. New schema binds exact allowed evidence IDs; final structured output correctly abstained. Original 182/182/1318 research archive unchanged.

## Benchmark boundary

Prior four-arm TEST_ONLY v2 unchanged. Native physical comparison still requires a frozen paired dataset, candidate universe and actual native evaluation runner sharing one existing transactional budget group across every arm. Maximum 480 physical passes total (not per arm), including development/stress; $0 paid API and no credit redemption. A real benchmark must not count the smoke as independent strategy evidence, and must stop when the Codex arm cannot produce legally admissible research evidence rather than substituting a deterministic proposal as an LLM result. No actual native benchmark dispatch in this step.

Full benchmark has not been measured. Do not present fixture results, two real role responses, or availability of 480 passes as completion of native four-arm comparative research.

Independent review verified the baseline copies, exact usage receipts and idempotency; requested inherited hook isolation and atomic quota pause. Both were corrected, with real post-review Director smoke and 48 focused regression tests. The prior full Windows regression before these narrow follow-up fixes passed 797/6, build, lint and executable smoke; a new final CI check is required for the amended code.

## Physical-pass budget discrepancy

Validated [unactivated shared-budget template](evidence/arc-benchmark-subscription-budget-template-adr0017.json) using existing arcBudgetSchema: maxBacktestPasses=480, maxExperimentRuns=480, maxApiCost=0, subscription-only tariff, 12 proposed role turns and a conservative local token budget. The earlier illustrative 12×4×(8+2)=480 assumes two validation passes. The existing native validation adapter actually executes base, higher commission, and higher slippage (three), hence an exhaustive 12×4×(8+3)=528 would violate the user ceiling. Before any native dispatch register a balanced physical plan without deleting required stress scenarios; e.g. 10 paired tasks ×4 arms ×(8+3)=440 plus at most 40 explicitly separate diagnostics, if chosen and frozen before results. No candidate-task plan or benchmark group activated yet. No change to the original ACCEPT criteria.

## Final local verification

Windows amended source: 799 passed, 6 skipped, 0 failed (805 total). TS typecheck, lint 0 errors, build, standalone executable compile and smoke passed. Previous warnings remain unchanged. Focused budget/role suite 48/48. Source 6ae2ba08ec96df2450052c9f3ad52470a3036f3d; later budget-envelope documentation does not change program code.

GitHub [CI 48367928349](https://github.com/delilar/TradingAgents-RU/actions/runs/48367928349) separate codex/arc-subscription-ci-2026-12-09 branch. macOS 776/29/0, lint, typecheck, compile and smoke passed. Ubuntu attempt failed in unrelated existing execution-pair test teardown (ENOTEMPTY removing its temp directory), not a Codex test; targeted retry unavailable while entire workflow remains active. Hosted Windows in progress at checkpoint; do not mark remote regression green until confirmed. Scan of 781 staged files before publication: 0 blocked paths and 0 credential pattern matches.
