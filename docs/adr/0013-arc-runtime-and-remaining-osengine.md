# ADR-0013 — продолжение OSENGINE-1.0 и ARC-1

Дата: 2026-12-09. Статус: предложено к реализации по прямому указанию пользователя; отдельная ветка `codex/arc-runtime-2026-12-09`, исходные ТЗ неизменны.

Контрольная линия: GitHub CI [48308335568](https://github.com/delilar/TradingAgents-RU/actions/runs/48308335568), commit `3b0662baec1932c61c7df3f2a2ec46b5f2d53891`. Windows 666 pass/8 skip, Linux 655/19, macOS 655/19, lint 0 errors. Основной SQLite архив содержит 134 эксперимента, 134 статистические записи и 894 артефакта. Контрольная копия создана отдельно: SHA256 `a84caf331c0215b6cd1933c2eb51d75d4137a79c62f9de20b96718c47ed77e74`.

## Проблемы и предложенное решение

- PORTFOLIO-CORPORATE-REPLAY-01: существующий TEST_ONLY dividend shared cash не покрывает split/rebase, датированные лоты и полную signed v4 интеграцию с общим replay. Расширять текущие ledger и replay, подтверждать происхождение и сверку единиц/денежных потоков, не разблокировать production непроверенными источниками.
- GENERATION-TOPOLOGY-01: причинная плановая синхронизация проверена, но native multi-tab исполнение не подтверждено. Отдельно исследовать MCP V2 tester и optimizer, изолировать проверочные экземпляры и подтверждать только поддержанные конфигурации. Нативный отказ не заменять синтетическим успехом.
- ARC-1 (§§4, 13, 15): существующий Budget Manager резервирует проходы native jobs, но не обеспечивает транзакционные LLM/API reservations, in-flight контроль времени и ресурсов, безопасный неопределённый расход. Расширить существующие SQLite ledger/resource/queue, явно различить учёт, мониторинг и жёсткие гарантии ОС. Не освобождать неопределённую бронь при потере связи. Версионировать цены и привязать usage к idempotency identity.
- ARC research intelligence: существующие роли являются описаниями, bounded loop принимает уже подготовленный пул. Следующий независимый шаг — структурировать пользовательское намерение без выдумывания бюджета/периодов, использовать только открытые архивные наблюдения, детерминированно критиковать предложения и передавать согласованный пул существующему loop. LLM-предложения не являются измеренными результатами, а вызовы требуют нового Budget Manager.

Зависимости: A — signed v4/ledger, B — нативный MCP V2 и проверенные модели топологии, C — SQLite транзакции и существующий lifecycle. Paper soak, closed Holdout и EXEC-SBER-50S не затрагиваются. Приёмка: focused deterministic tests, независимое ревью, регрессия и сравнение всех прежних строк архива. Реальные торговые операции запрещены.

## Результат реализации

[Сводный отчёт](../arc-runtime-adr0013-report.md) фиксирует проверенные ограничения. Signed corporate v4 и native multi-tab TEST_ONLY не расширяют production gate. Native invocation accounting отделён от queue iterations, тарифы версионированы, known pre-dispatch rejection не удерживает бронь; LLM usage требует доверенного served-model receipt. Внутренний generation-cycle использует общий ARC budget и архивные доказательства; специализированный operator adapter строго проверяет local pins перед каждым dispatch; его нативная приёмка остаётся ограниченной. Статус компонентной приёмки — TRACEABILITY 2.0 и GAPS.

Фактический признак выполненного bounded historical compound: SBER/TQBR development, `arc_dd65233994b6488ab4fc1ff40456d1ca`, 12/12 passes, 5/5 native invocations, закрытые резервы, REJECT без ACCEPT. Проверка pinned file/engine/selected Set, запрет unpinned benchmark fetch и job-scoped archive ownership прошли; loaded native bytes не аттестованы. В основной архив append-only добавлено 6 экспериментов, 6 trials и 53 артефакта. Windows 726/6, Linux 713/19, 0 fail, lint 0 errors. [Доказательства](../evidence/arc-runtime-adr0013-regression.json).
