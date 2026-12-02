# 05. Тестовая система, CI и базовый прогон upstream на Windows 11

- Репозиторий: `C:\Users\delil\TradingAgents`, commit `121265d18d467ac717f7af99cb0d669c15d2e73c` (`main`, v1.0.1, 2026-11-25), Apache-2.0.
- Машина: Windows 11 x64; Node v22.22.0, npm 10.9.4, TypeScript 7.0.2, Biome 2.6.8, bun 1.4.5; git-bash 5.3.15 (MSYS); `core.autocrlf=true`, `.gitattributes` в репозитории отсутствует.
- Провенанс (ТЗ §3.2 «зафиксировать результаты», §2 «провалы сохранять»). Шаги 01–13 выполнил сабагент «tests-ci» 2026-12-02 22:05–22:09; сырые логи лежат в `%LOCALAPPDATA%\hermes\cache\scratch\ta-audit-E\` (каталог эфемерный, ключевые выдержки — в приложении А). Сабагент погиб по HTTP 429 провайдера, не написав отчёт; отчёт собран родителем из его логов. Шаг 00 и пробы (приложение Б) выполнены родителем лично в 22:15–22:22. Ничего не перезапускалось «до зелёного», исходники не правились: `git status --porcelain` показывает только неотслеживаемые `docs/`.
- Не проверялось: интерактивный TUI (нет TTY), сценарии с реальными API-ключами, `npm audit fix` (не применялся — этап аудита), Linux/macOS.

## 1. Тестовая система upstream

| Факт                                                                                                                         | Доказательство                                                                                                                                                                                                                   |
| ---------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Автоматизированных тестов нет: 0 файлов `*.test.*` / `*.spec.*`, 0 каталогов `tests/` / `__tests__/`, 0 импортов test-runner | `git ls-files \| grep -ciE '\.(test\|spec)\.(ts\|tsx\|js\|mjs\|cjs)$'` → 0; `git ls-files \| grep -cE '(^\|/)__tests__/\|^(tests?\|test)/'` → 0; grep `from "vitest\|jest\|mocha\|bun:test\|node:test"` по `src` и `scripts` → 0 |
| Скрипта `test` нет                                                                                                           | `package.json` scripts: `ci:install`, `build`, `compile`, `typecheck`, `lint`, `format`                                                                                                                                          |
| Тесты были у Python-версии и исчезли при TS-реврайте                                                                         | `git show --stat d46c052` «test: fix tests that failed on Windows and macOS (#1506, #1485, #1541)» правит `tests/test_*.py`; в дереве `121265d` каталога `tests/` нет                                                            |
| Качество upstream проверяет только CI: 5 шагов, Linux                                                                        | `.github/workflows/build.yml:33-38` (§2)                                                                                                                                                                                         |
| Единственный end-to-end тест — `scripts/smoke.sh`                                                                            | §2                                                                                                                                                                                                                               |

Вывод для ТЗ §16.1 («запуск оригинальных тестов»): оригинальных тестов нет. Регрессионная база = `ci:install → typecheck → lint → compile → smoke.sh`. Тесты, которые ТЗ требует для наших изменений, создаются с нуля вместе с инфраструктурой (runner, конфиг, мок-MCP-серверы).

## 2. CI и `smoke.sh`

`.github/workflows/build.yml` (push в `main` и PR; `runs-on: ubuntu-latest`; `TRADINGAGENTS_NO_UPDATE_CHECK=1`): checkout → Node 22 → `npm run ci:install` → `npm run typecheck` → `npm run lint` → `npm run compile` → `sh scripts/smoke.sh dist-bin/tradingagents "$RUNNER_TEMP/smoke"` (`build.yml:33-38`). Windows-раннера нет; остальные workflows — в отчёте по CI/документации.

`sh scripts/smoke.sh <executable> <scratch dir>` — 67 строк, POSIX `sh` + `node` + `grep`:

1. в бинарнике нет `_debugStack` (React production-сборка) — `smoke.sh:16`;
2. `--version` — semver, `--help` содержит `tradingagents -p` — `:21-22`;
3. поднимает stub OpenAI-compatible SSE-сервер (`node -e`, `127.0.0.1:0`), `trap 'kill "$stub"' EXIT` — `:26-41`;
4. `"$bin" -p "Say the smoke answer."` с `TRADINGAGENTS_HOME=$scratch/home`, `TRADINGAGENTS_BASE_URL`, `TRADINGAGENTS_MODEL=stub`, `TRADINGAGENTS_SYNC=off`, `TRADINGAGENTS_NO_UPDATE_CHECK=1`; ответ должен содержать `The smoke answer.` — `:43-51`;
5. из каталога с `.env` (`TRADINGAGENTS_SYNC=on`) и `bunfig.toml`: `sync status` → `Sync is not set` (файлы не читаются) — `:53-66`.

Особенность: `TRADINGAGENTS_HOME` изолирует конфиг приложения, но не общий каталог skills `~/.agents/skills` (`src/config/paths.ts:46-48`) — см. F3.

## 3. Базовый прогон

| #   | Команда                                                                  | exit  | время | Результат                                                                                                                      |
| --- | ------------------------------------------------------------------------ | ----- | ----- | ------------------------------------------------------------------------------------------------------------------------------ |
| 00  | `npm ci` (буквально по ТЗ §4.4)                                          | 0     | 20 с  | 207 пакетов; postinstall пакета `bun` отработал → `node_modules/bun/bin/bun.exe` 1.4.5                                         |
| 00  | `npm run build`                                                          | 0     | 4 с   | `dist/cli/main.js`                                                                                                             |
| 00  | `node dist/cli/main.js --version`                                        | 0     | —     | `1.0.1`                                                                                                                        |
| 01  | `npm ci --ignore-scripts`                                                | 0     | 23 с  | 207 пакетов                                                                                                                    |
| 02  | `node node_modules/bun/install.js` (второй шаг `ci:install`)             | 0     | 1 с   | `bun.exe` установлен                                                                                                           |
| 03  | `npm run build`                                                          | 0     | 4 с   | ok                                                                                                                             |
| 04  | `npm run typecheck`                                                      | 0     | 4 с   | ok                                                                                                                             |
| 05  | `npm run lint` (`biome check .`)                                         | **1** | 2 с   | **194 диагностики `format`** (20 показано, 174 скрыто лимитом), 217 файлов проверено                                           |
| 05b | `biome check . --line-ending=crlf --max-diagnostics=50`                  | 0     | <1 с  | чисто → все 194 — только концы строк                                                                                           |
| 06  | `node dist/cli/main.js --help` / `-h`                                    | 0     | 2,7 с | usage                                                                                                                          |
| 06  | `--version` / `-v`                                                       | 0     | 3,0 с | `1.0.1`                                                                                                                        |
| 06  | `--bogus-flag`                                                           | 2     | 3,1 с | `Unknown option '--bogus-flag'. …` + usage (корректно)                                                                         |
| 07  | `bash scripts/smoke.sh` без аргументов                                   | 1     | 0 с   | `$1: unbound variable` — ошибка вызова, не платформа                                                                           |
| 08  | то же через `tr -d '\r' < scripts/smoke.sh \| bash`, без аргументов      | 1     | 0 с   | то же                                                                                                                          |
| 09  | `npm run compile`                                                        | 0     | 8 с   | `compiled dist-bin/tradingagents` → `dist-bin/tradingagents.exe` (≈120 МБ); `git status` чист — generated-файлы не разъехались |
| 10  | smoke (LF-копия скрипта), `dist-bin/tradingagents.exe`, реальный `$HOME` | 1     | 3 с   | `This question needs more context than the model has`                                                                          |
| 11  | smoke (оригинальный скрипт с CRLF), то же                                | 1     | 3 с   | то же; скрипт дошёл до запуска бинарника                                                                                       |
| 12  | smoke LF, `USERPROFILE` → пустой fakehome                                | **0** | 4 с   | `0s, 1 tokens in, 1 out` → `smoke: …/tradingagents.exe`                                                                        |
| 13  | smoke LF, fakehome + копия `~/.agents/skills`                            | 1     | 3 с   | падает снова — причина подтверждена                                                                                            |

`npm ls --depth=0`: дерево согласовано (нет extraneous/missing/invalid). Висящих процессов `npm`/`tsc`/`bun` после прогонов нет.

## 4. Найденные ошибки и ограничения (Windows 11)

**F1. `npm run lint` красный на Windows-checkout — блокер для Windows в CI-матрице, не для запуска.** При `core.autocrlf=true` и отсутствии `.gitattributes` рабочая копия — CRLF (`git ls-files --eol`: `i/lf w/crlf` для `package.json`, `scripts/smoke.sh`, `scripts/install.sh`, `src/cli/main.tsx`); Biome форматирует с `lineEnding: lf` → в каждом диффе строки заканчиваются `␍`. С `--line-ending=crlf` — 0 диагностик. Кандидат исправления (Этап 1): `.gitattributes` (`* text=auto`, `*.sh text eol=lf`). `biome.json` ради этого не менять.

**F2. `npm audit`: 1 critical — `cross-spawn 7.0.0–7.0.6`**, GHSA-ghv9-86vm-4v8m «Command injection on Windows when spawning batch files». Путь: `yahoo-finance2@4.0.6` → `@modelcontextprotocol/sdk@1.32.2` → `cross-spawn@7.0.6`. Уязвимость Windows-специфичная и лежит на пути запуска дочерних процессов — том же, которым MCP-клиент стартует stdio-серверы. `npm audit fix` доступен, не применялся. Закрыть до Этапа 2 (MCP Core). Попутный факт: официальный MCP TS SDK уже есть в дереве зависимостей (транзитивно, через `yahoo-finance2`).

**F3. smoke падает на этой машине из-за пользовательского `~/.agents/skills`.** Приложение читает общий каталог skills `~/.agents/skills` рядом с пользовательскими (`src/config/paths.ts:46-48`, послойность — `src/agents/catalog.ts:6`). На машине там 6 skills openspec (105 КБ); они попадают в промпт, и stub-модель с окном по умолчанию 32 768 не вмещает вопрос. С `USERPROFILE` без `.agents/skills` — зелёный (шаг 12), с его копией — красный (шаг 13). Последствия: (а) регрессионные прогоны обязаны изолировать домашний каталог; (б) `TRADINGAGENTS_HOME` этим каталогом не управляет; (в) это же — готовая точка расширения skills без правки ядра (см. 02-agents-tools-skills).

**F4. Опровержение к 04-windows-compat §1.7 и §2.1.** Утверждение «`sh scripts/*.sh` из CRLF-checkout падает на `set -e…\r`» неверно для Git Bash: проба `set -eu\r\necho ok\r\n` даёт exit 0 и под `bash`, и под `sh`; шаг 11 — оригинальный CRLF-скрипт дошёл до запуска бинарника. Реальное препятствие для `.sh` на Windows — отсутствие `sh`/`grep` вне MSYS (F5), а не CRLF.

**F5. `smoke.sh` нативно (PowerShell/cmd) не запускается** — нужны POSIX `sh`, `grep -a`, `trap`, `$!`. Работает только через Git Bash. Для Windows-раннера в CI хватит `shell: bash` (GitHub Actions даёт его на `windows-latest`); порт на Node — по желанию.

**F6. Провайдер OpenAI-compatible без `contextWindow` в конфиге** → на каждый запуск предупреждение и окно 32 768 по умолчанию (шаги 10–13). Касается напрямую: тестовые модели подключаются как `openai-compatible`, `contextWindow` надо задавать явно.

**F7. Холодный старт CLI ≈ 2,7–3,0 с** на `--version`/`--help` (Node + ESM + 207 пакетов). Не дефект; ориентир для таймаутов тестов.

Ограничение аудита: шаги 07/08 вызваны без аргументов — их exit 1 не платформенный дефект; корректные вызовы — шаги 10–13.

## 5. Чем проверять регрессию (без API-ключей)

Зелёные сигналы (commit `121265d`, Windows 11):

- `npm ci` → 0; `npm run build` → 0; `npm run typecheck` → 0; `npm run compile` → 0;
- `node dist/cli/main.js --version` → `1.0.1`, exit 0; `--bogus-flag` → exit 2;
- `sh scripts/smoke.sh dist-bin/tradingagents.exe <scratch>` с изолированным `USERPROFILE` → `smoke: …`, exit 0 (Git Bash);
- `biome check . --line-ending=crlf` → 0 (пока нет `.gitattributes`; после него — обычный `npm run lint`).

Красные по окружающей среде (не регрессия кода): `npm run lint` на CRLF-checkout (F1); `smoke.sh` при непустом `~/.agents/skills` (F3); `npm audit` (F2).

## Приложение А. Выдержки из логов сабагента (22:05–22:09)

```text
01 npm ci --ignore-scripts             exit=0 dur=23s   added 207 packages, and audited 208 packages / 1 critical severity vulnerability
02 node node_modules/bun/install.js    exit=0 dur=1s
03 npm run build                       exit=0 dur=4s
04 npm run typecheck                   exit=0 dur=4s
05 npm run lint                        exit=1 dur=2s    Found 194 errors. Checked 217 files in 198ms. Diagnostics not shown: 174.
05b biome check . --line-ending=crlf   exit=0           Checked 217 files in 194ms. No fixes applied.
06 --help / -h                         exit=0 2724/2694 ms
06 --version / -v                      exit=0 3004/2681 ms   1.0.1
06 --bogus-flag                        exit=2 3086 ms   Unknown option '--bogus-flag'.
09 npm run compile                     exit=0 dur=8s    compiled dist-bin/tradingagents
10 smoke LF, real $HOME                exit=1 dur=3s    This question needs more context than the model has; ask a narrower one or start a new session.
11 smoke CRLF original                 exit=1 dur=3s    (то же)
12 smoke LF, USERPROFILE=fakehome      exit=0 dur=4s    0s, 1 tokens in, 1 out / smoke: /c/Users/delil/TradingAgents/dist-bin/tradingagents.exe
13 smoke LF, fakehome2 + ~/.agents/skills   exit=1 dur=3s   (как 10)
```

## Приложение Б. Пробы родителя (22:15–22:22)

```text
npm ci                                 exit=0 dur=20s   added 207 packages … 1 critical severity vulnerability
node_modules/bun/bin/bun.exe --version → 1.4.5
npm run build                          exit=0 dur=4s    dist/cli/main.js 18704 bytes
node dist/cli/main.js --version        → 1.0.1, exit=0
npm audit                              cross-spawn 7.0.0 - 7.0.6  Severity: critical  GHSA-ghv9-86vm-4v8m  node_modules/cross-spawn
printf 'set -eu\r\necho ok\r\n' | bash → ok, exit=0; то же файлом под bash и под sh → exit=0
git config core.autocrlf → true
git ls-files --eol scripts/smoke.sh scripts/install.sh package.json src/cli/main.tsx → i/lf w/crlf (все четыре)
```
