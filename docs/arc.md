# Automatic Research Campaign

ADR-0017: [Codex subscription roles](arc-codex-subscription-adr0017-report.md). Operator-only role-codex-run, managed ChatGPT, $0 incremental API spend, strict evidence contract, preflight no-paid-credit and included quota required.

ADR-0016: [reproducibility and benchmark](arc-native-replay-adr0016-report.md). Exact replay is not independent research; controlled calibration and four-arm benchmark are TEST_ONLY. Paid and additional native work require separate authorization.

ADR-0015: [native adaptive controller](arc-native-adaptive-adr0015-report.md) and [shared budgets](arc-parent-budget-adr0015.md). Commands native-adaptive-preview/prepare/start/status/pause/resume/cancel/report. Native start requires host-owned profile (OSENGINE_ARC_OWNED_PROFILE, OSENGINE_ARC_PYTHON, OSENGINE_ARC_DOTNET_ROOT, OSENGINE_ARC_PORT, OSENGINE_ARC_EXE_SHA256). Manifest freezes the exact pins, reviewed families, deadline, runtime and budget; the host session verifies native process identity before commands. No paid provider call unless separately authorized; all generated hypotheses remain development-only.

ADR-0014 checkpoint 2026-12-09: see [report](arc-autonomous-adr0014-report.md), [budget](arc-budget-adr0014.md), [intelligence](arc-intelligence-adr0014.md), [TRACEABILITY 2.1](requirements/TRACEABILITY.md). Optional stage budgets and absolute deadlines extend the preserved V1 campaign manager. Existing research CLI and chat budget-status show stage consumption, separate quota/monitoring scopes and calculated costs. A TEST_ONLY bounded compound campaign uses immutable candidates, actual settled validation fixture results, source-linked adaptive choices and resumable boundaries; real multi-family market acceptance open. Existing final and allocation admission criteria unchanged.

Latest2026-12-09: [net benchmark and parameter evidence](arc-benchmark-parameters.md), ADR-0004, traceability1.2. Frozen evidence-v2 collectors are integrated; legacy cohorts remain unchanged. Regression504pass/6skip/0fail, build/typecheck successful. Nine archived validations audited without native reruns; original90 experiments preserved. Full ARC-6 remains PARTIAL for PSR/Neff, execution stress and certified market-data evidence.

Checkpoint2026-12-09: [final cohort, exposure and admission](arc-final-admission.md). Frozen lifecycle, existing queue integration, global trial records and the central fail-closed Allocation certificate boundary are implemented. Full ARC-6 is **PARTIAL**: required real benchmark/parameter/stress/statistical evidence collectors remain open. No real final cohort or RESEARCH certificate was created;90 market experiments remain unchanged. See the versioned [traceability matrix](requirements/TRACEABILITY.md).

Status on 2026-12-06: execution/sizing hardening and the six-policy historical comparison are functionally complete. Full ARC specification acceptance remains open.

Latest checkpoint: [execution costs, dynamic sizing and capital reconciliation](arc-cost-sizing-report.md). Six actual historical passes / twelve computed fixed-fill analysis cells,455 passing tests /6 manual skips /0 failures; build and typecheck passed. The archive contains90 experiments; original83 experiment rows,460 artifact bodies and70 dataset links are unchanged. Native Market slippage behavior is now verified for the pinned candle mode. All six sizing policies match submitted and fully executed order quantities; proven zero-fill cancellations remain separate. Causal cash/position identities hold. All native terminal differences are attributed to an unavailable candle close without changing `native_reconciled=false` or admitting ACCEPT. Next: independent-final authorization and trial/exposure gate; calendar/corporate certification remains pending.

Latest2026-12-06 checkpoint: [automatic optimization and development validation](arc-staged-report.md). Pilot04 completed8 optimizer passes and3 development stress passes within the preregistered budget, with frozen21/21 parameters and unchanged50-trade/20%-drawdown criteria. Regression405 passed /6 skipped /0 failed. Archive83, previous78 unchanged. No ACCEPT; slippage execution fingerprints remained identical and are explicitly unverified.

2026-12-06 update: [terminal reconciliation and successful two-stage screening pilot](arc-pilot03-report.md). Regression390 passed /6 skipped /0 failures;78 archived runs. Pilot03 generated and executed a linked child after a measured parent failure, stopped within two passes, and completed without ACCEPT. The earlier pre-start failure remains preserved through explicit retry proof. Full optimization/final-admission/allocation composition remains open.

Latest checkpoint: [native equity and bounded evolution report](arc-equity-loop-report.md). Final regression now380 passed /6 skipped /0 failures. The archive contains76 runs; all73 pre-checkpoint experiment and artifact records remain unchanged.

Final checkpoint verification: typecheck/build passed; 359 tests passed, six skipped, zero failures. All original 72 experiment rows and their archived artifact bodies were compared with the baseline backup and remain unchanged.

## Baseline and preservation

Baseline commit `d38de06` is published in the public repository. The original archive contained 72 experiments: 54 backtests (43 completed, 11 failed), 10 optimizations (7 completed, 3 failed), eight completed validations. Baseline regression: 331 passed, six skipped. The restricted-process run failed 24 local subprocess/server tests; the same original suite in the normal process environment passed all 331. Backup, logs and archive counts are in `work/arc/baseline` outside the source repository. The SQLite backup preserves the original experiment and artifact bytes.

## Reused infrastructure

ARC calls the existing tester, optimizer, validation, strategy registry and experiment archive. It adds `arc_*` campaign tables to the same `experiments.sqlite`, preserving schema version 1 and all original experiment rows. Paper tests remain in their deliberately separate TEST_ONLY store. Native engine actions remain sequential and retain the existing per-instance locks.

## Implemented

- Immutable protocol and explicit research partitions, lifecycle and durable queue, reservations, accounting and uncertain-operation recovery. Recovery needs external reconciliation and never blindly retries a lost native operation.
- Formal hypotheses, parent/reason links, depth and count limits, deterministic experiment fingerprinting and conservative cross-campaign deduplication.
- JSON, Markdown and CSV campaign reports, CLI and chat operations, five research agent roles and archive observation memory. Hypothesis explanations remain unconfirmed until supported by a preregistered experiment.
- Global exposure registry seeded from previous archive intervals, including failed experiments. New campaigns cannot reset observed holdout independence. Research memory excludes sealed intervals.
- Reviewed declaration models: legacy SMA/channel plus EMA, RSI reversion, Bollinger, MACD and Donchian. ADX/volume filters and ATR stops can be combined. The compiler accepts reviewed declarations only. Five generated C# combinations compiled successfully against the pinned native DLL.
- Quantitative functions for OHLCV coverage, exact-mark equity, realized/unrealized profit, lot/risk/liquidity sizing, adverse costs, benchmark alignment and deterministic financial metrics. Missing evidence returns null or NOT_APPLICABLE.
- PSR, DSR, CSCV-PBO applicability checks, reproducible stationary bootstrap, parameter and cost diagnostics and regime summaries. Primary papers and conventions are in `arc-quant-methods.md`.
- Paper full-journal reconciliation beyond the UI's last 100 events, process restart recovery, simulated prolonged disconnection, duplicate/conflicting events and persistent halt. Public polls reject quotes older than one hour or over one minute in the future and pause/cancel pending virtual orders.

## Usage

`node dist/cli/main.js research command.json`

The JSON envelope contains `operation`, optional `campaign`, `input` and `format`. Operations: create, hypothesis, plan, start, pause, resume, cancel, status, list, report, memory. Use the exported strict `arcConfig`, `arcHypothesis` and `arcPlan` schemas. Creating from a natural-language request also requires explicit structured protocol and budget; automatic intent-to-plan preparation is not complete.

Optimizer and development validation execution pin engine, robot and dataset bytes before calling existing pipelines. Reservations include optimizer phases; actual usage comes from normalized native reports. Partial or ambiguous execution retains reservations and requires reconciliation. Screening is always NEEDS_MORE_TESTING. ARC ACCEPT is deliberately blocked until the independent sealed-final gate is integrated.

## Pilot 01

The preregistered technical campaign `arc_2a5f39a3e451412c8511b566c50b3566` used SBER daily historical OsData from 2023-01-09 through 2023-12-29, EMA 10/30, capital 100,000 RUB, 0.05% commission and one slippage step. Budget: one hypothesis, one experiment, one backtest pass, 15 minutes, zero LLM/API budget. Protocol hashes and complete inputs were saved before dispatch.

It completed with NO_ACCEPTED_CANDIDATES and exactly one charged pass. Archived run `ta_dcef106b6e3f4f7a961baecbba732f07` reported 76 trades and -56.890605 RUB net profit. These are native report values, not independently reconciled total-return performance. The archive now contains 73 experiments. The pilot verifies persistence and historical screening, not the full optimization/independent-validation/evolution/portfolio cycle. This previously observed historical interval is not fresh holdout.

## Remaining acceptance work

### Equity and bounded evolution checkpoint

New backtests now preserve `dataset.json`, the exact-hash-normalized candle snapshot `market-observations.json`, and `independent-equity.json` in the existing SQLite artifact archive. Existing experiments are audited through an append-only, separately identified workflow report, never rewritten. `research` supports `audit-run`, `loop-plan` and `loop-run` envelopes in addition to previous commands.

Native OsEngine requires the additive patch `native/osengine/patches/arc-executions.patch` to export actual MyTrades, position commission settings, conversion/lot metadata and native cutoff. Percent commissions are explicitly labeled as a verified model, not invented native execution fees. The normalizer checks every position, executed volume, inventory and per-position total commission. Unknown conversion or incomplete exports are rejected. Calendar/corporate coverage is still provisional and confirmed drawdown remains unavailable until that coverage is supplied. Bar-close marks are included only when available by the historical cutoff.

The new marked validation gate prevents closed-position equity from hiding excessive marked drawdown. Complete execution reconciliation alone does not establish complete calendar or corporate-action coverage and cannot promote an uncertain candidate.

Automatic evolution is a bounded reviewed-robot screening cycle. It ranks a fully preregistered pool using the request, requires cited archive parameters, and creates a linked child from a different family only after observed negative profit, reported insufficient trades or deterministic rejection. It preserves the pool, cursor and intermediate pauses and never retries an unknown external operation. This is a constrained deterministic planner; general autonomous LLM hypothesis creation and the optimization/independent-final/allocation research loop remain unfinished.

Frozen optional `protocol.dataset_pins` allows exact separate discovery/development candle identities keyed by ticker, timeframe and date bounds. Collection labels cannot replace candle hashes. Tests enforce no duplicate/overlapping pins and consistent use by both core and loop.

The old SBER pilot and an archived run with five closed positions plus one open position were audited read-only. Both aggregate PnL and fees match the old reports; exact MtM correctly remains NOT_APPLICABLE because the old archive has no executed-trade ledger. No synthetic fills were derived from average position prices.

Regression after this checkpoint: 378 passed, six skipped, zero failures; typecheck and build passed. A prior run overlapped a subagent rebuild and produced two transient failures; the final run was performed with builds serialized and passed.

1. Connect normalized native executions to the quantitative equity and cost engines, prove open-position reconciliation, apply lot/risk sizing to generated native robots, and supply comprehensive historical calendar/corporate-action coverage. Native Sharpe/PF and identical slippage outcomes remain untrusted evidence.
2. Connect automatic request interpretation, memory-driven hypothesis planning and bounded evolution into one executable research loop, with transactional accounting of LLM tokens/API cost and explicit CPU/RAM admission limits. Existing maximum walltime is checked between jobs; in-flight resource enforcement remains limited.
3. Complete independent sealed-final authorization and trial/exposure registry, criteria enforcement, and reproducible false-ACCEPT calibration on many no-edge simulations. Current formulas are individually tested but not a complete research admission policy.
4. Integrate generated robot workflows and deferred allocation into ARC with compound pass reservations, automatic candidate dependency resolution and portfolio report linkage. No ACCEPT candidate or real portfolio was created.
5. Finish safe synchronized multi-tab/MTF support. Native pair optimization is excluded by the pinned factory; unsupported topologies remain explicitly unavailable.
6. Extend the pilot through optimization, development validation, failure analysis and a reasoned child hypothesis; then repeat full end-to-end regression and interruption/reproducibility checks. Multi-day real public-feed operation remains unverified.

Absence of ACCEPT is a quantitative outcome, not a blocker for platform development. No real orders are permitted by ARC.

## ADR-0005 historical update — 2026-12-09

Statistical evidence v3 records a reconstruction of 249 SBER returns, but zero registry series were suitable for estimating trial independence. The global registry contains 90 archived records (74 COMPLETED, 16 FAILED); separately, the ARC queue contains 17 arc_job records, not additional independent trials. See the [report](arc-psr-native-stress.md) for limitations. These results do not establish IID, independent trials, effective trial count or real admission. Verified real series and trial design, certified market data and supported native execution stress remain necessary. The report records the actual native build and run status; ARC-6 remains PARTIAL and the original requirements remain unchanged.

Итог нативной проверки ADR-0005. Механизм проскальзывания подтверждён для обычного Candle Market. Два новых эксперимента на SBER сохранены в SQLite, всего 92. Для смешанной стратегии остаются открытыми stop/profit, исторические единицы инструмента и сверка капитала. [Отчёт](arc-psr-native-stress.md)

## Денежная сверка и условные заявки

Операторская команда `audit-execution-pair` читает два архивных прогона разработки, проверяет единственное изменение в настройках проскальзывания и сохраняет воспроизводимый результат в SQLite. Для SBER за 2023 год результат содержит проверку исторического лота, исполнения условных заявок и учёт активной заявки в момент окончания теста. [Пример команды и фактические результаты](arc-sber-stops-terminal.md)

## ADR-0013 runtime checkpoint

See [current report](arc-runtime-adr0013-report.md), [budget contract](arc-runtime-budget-adr0013.md) and [TRACEABILITY 2.0](requirements/TRACEABILITY.md).

- `research` JSON operation `budget-status`, or chat tool `research_budget_status_campaign`, reports actual/reserved native passes and invocations, LLM usage and tariff, capacity, uncertain reservations and the local-process monitoring scope. Usage without a trusted provider receipt remains unknown.
- `intent-preview` takes an existing empty DRAFT campaign and explicit capital, discovery dataset pins/paths and reviewed source versions. `intent-prepare` requires the returned `preview_hash` as `expected_preview_hash`; `loop-run` accepts its immutable `loop`. No inferred data, budget or final results.
- `role-reports` lists validated, unconfirmed role interpretations. The role API accepts only a trusted bounded adapter; real external provider usage metering remains unverified.
- Operator-only `generation-cycle-plan` takes `{hypothesis_id, cycle}`, where `cycle` contains the existing `generationWorkflowInput` under `workflow`, `discovery_dataset_path`, `discovery_dataset_version`, `development_dataset_path`, `development_dataset_version`. Declare exact matching dataset pins and engine hash in the campaign, plus the initial + full optimizer grid + three stress reserves. `generation-cycle-run` dispatches only this owner-bound frozen job, with an isolated engine and exact existing local canonical OsData files. The generic `start` action cannot bypass this controller. The pinned route never downloads unpinned data/benchmarks. Native cached byte attestation remains unavailable; independent final admission is separate.

The first actual SBER development compound completed 12/12 passes and 5/5 native invocations, no unresolved reservation, REJECT. All six new experiments are archived. The original criteria were not relaxed; no real orders or closed final exposure occurred.
