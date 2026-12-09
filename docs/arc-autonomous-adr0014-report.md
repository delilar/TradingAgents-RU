# ADR-0014 — контрольная точка OSENGINE-1.0 и ARC-1.0

Дата 2026-12-09. Ветка codex/arc-autonomous-2026-12-09, parent 189da51. Базовая линия Windows 726 pass/6 skip, Linux 713/19, lint 0. Архив: 140 experiments, 140 trials, 947 artifacts. [ADR](adr/0014-arc-autonomous-and-reliability.md), [TRACEABILITY](requirements/TRACEABILITY.md), [GAPS](requirements/GAPS.md).

## Технические результаты

- A — [runtime](arc-budget-adr0014.md): транзакционное распределение стадий, deadline, hard Windows Job Object для собственных процессов, принудительное прекращение дерева; доверенный transport receipt с frozen tariff. Внешний OsEngine без процесса-владельца не включён в quota; real provider validation остаётся отдельной задачей. Платные запросы не выполнялись.
- B/C — [intelligence](arc-intelligence-adr0014.md): структурированный intent из явно заданных требований, read-only prior memory, предположения отделены от наблюдений; 140-record copy, 134 visible, 34 prior. Bounded TEST_ONLY полный compound с измеряемой причиной перехода, сохраняемым протоколом и восстановлением. Не утверждается наличие реального рынка.
- D — [topology diagnostics](generation-reliability-adr0014.md): ограниченное исследование прежних событий и native startup; блокировки непроверенных MTF/Pair сохранены.
- E — [shared corporate accounting](portfolio-corporate-replay-adr0014.md): 7 exact legs, два инструмента, paid/receivable, split/consolidation/dated lot; итог 5335 из 5000 (260 trade P&L + 60 paid + 15 receivable). Проверка по независимому scoped ledger на каждом дне. TEST_ONLY, без производственной сертификации.
- ARC-9 — новый compare-campaigns через штатный JSON CLI/chat: операционные снимки 2–10 разных незакрытых кампаний, бюджет/инструменты/версия протокола; результаты и ranking намеренно не включены. Closed Holdout/final workflow не допускаются. Проверено на изолированной БД.

## Исследование и сохранность

- Primary experiment archive unchanged: [all original rows verified](evidence/arc-autonomous-adr0014-archive-integrity.json). Checkpoint SHA256 b845ff908b7317b45fb1c695db2fe605f027b00502213390037e465a9bc9ac05. No synthetic records imported into market experiments.
- All prior baselines SHA256 match manifest. No paid operation, real order, real holdout or real final certificate was created.
- Paper separate protocol and storage left unchanged; final operational review depends on actual observation duration.

## Независимое ревью и локальная регрессия

Windows: 752 tests, 746 pass / 6 skip / 0 fail; production build and typecheck successful (151.5 s test suite). Lint: 0 errors; 318 warnings / 186 infos. Initial formatter violations were corrected without disabling rules. The tested code changes add 20 tests to the baseline. Native execution evidence and controlled fixtures are distinguished.

Cross-review corrections: V3 replay rejects pre-fill cumulative volume inconsistent with totals; runtime no longer charges negative development or silently exceeds combined token caps; stage scheduling includes aggregate limits; Windows deadline watchdog covers process creation; a separate independent invocation/iteration reserve protects local headroom but cannot transfer to final campaigns; compound enforces cross-campaign depth, frozen manifest, post-insert hypothesis identity and absolute deadline. Archive evidence is read-only. See focused reports.

## Финальная трёхплатформенная приёмка

Source revision 170b35b, separate [CI branch](https://github.com/delilar/TradingAgents-RU/tree/codex/arc-autonomous-ci-2026-12-09). [GitHub CI 48332056664](https://github.com/delilar/TradingAgents-RU/actions/runs/48332056664) all three success. [Machine-readable evidence](evidence/arc-autonomous-adr0014-regression.json).

| Platform            | Passed | Skipped | Failed |
| ------------------- | -----: | ------: | -----: |
| Local Windows final |    746 |       6 |      0 |
| GitHub Windows      |    744 |       8 |      0 |
| GitHub Linux        |    732 |      20 |      0 |
| GitHub macOS        |    732 |      20 |      0 |

Hosted Windows first exposed a canonical path false negative in the existing pinned OsData test. Fix 170b35b preserves exact derived path, realpath, engine pin and SHA verification, adds a junction regression; repeated Windows 746/6 and final all-platform CI green. Build, typecheck, lint (0 errors), compile and smoke all passed. Platform-specific and local resource skips differ by environment. Paper protocol hash still unchanged; observed values in evidence are a read-only interim snapshot, not endurance admission.

## Остатки исходных этапов

ARC-6 FINAL-REAL-01 and EXEC-SBER-50S require trusted sufficient real evidence (no rerun or development against closed Holdout). ARC-7 real native multi-family adaptive and non-reproducible topology remain partial. ARC-8 PA-REAL-01 waits independently validated ACCEPT; the shared ledger path remains technically tested. ARC-9 underlying UI/CLI support expanded; operational comparison is not a quantitative ranking. ARC-10 full new market campaign depends on dedicated native tester ownership and verified pins; mock pilot is distinct. ARC-11 current local and CI results recorded separately, endurance pending. Absence of ACCEPT is not a technical blocker.
