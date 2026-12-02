# 06. Российские MCP-серверы для MOEX — аудит исходного кода

Этап 0, приложение к `docs/upstream-audit.md`. Дата аудита: 2026-12-02. Требование ТЗ §7.6: для каждого сервера изучить код и документацию, проверить лицензию, зафиксировать commit, получить **фактический** список MCP-инструментов, проверить Windows, токены и доступность данных без подписки.

Метод: только чтение. `gh api` / `gh repo view` для метаданных, `git ls-remote` для commit, `git clone --depth 1` в scratch (`C:\Users\delil\AppData\Local\hermes\cache\scratch\ta-audit-F\<name>`), чтение исходников и README, `npm view` / `pypi.org/pypi/<pkg>/json` для версий пакетов. **Серверы не запускались, пакеты не устанавливались, токены не запрашивались.** Всё, что не подтверждено кодом/документацией/выводом команд, помечено как «не подтверждено».

Окружение машины: Windows 11 x64, Node 22.22.0, npm 10.9.4, Python 3.14.9, **uv нет**, bun нет, gh 2.97.0, git 2.56.1.

---

## 1. Сводная матрица

| Сервер                                                                          | Язык / runtime                                                       | Транспорт                                           | Лицензия                                             | commit (HEAD)                                           | Инструментов                                                         | Нужен токен                                                                 | Без подписки / аккаунта                                                                                               | Windows                                                                                                                                                            | Read / Write                                                                                                               |
| ------------------------------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------- | ---------------------------------------------------- | ------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| [konstantinmk/market-mcp](https://github.com/konstantinmk/market-mcp)           | Python ≥3.12, `mcp` SDK **2.x** (uv_build)                           | stdio                                               | MIT                                                  | `8cd695488b82c2fefef97dcf2cee96cabc2cabd4`              | **7** всегда + 2 при `ENABLE_PORTFOLIO=true` = 9                     | Нет (опционально `TINVEST_TOKEN` read-only)                                 | **Да**: котировки ISS (15 мин), дневные/недельные/месячные свечи, скринер, индексы, купоны                            | README ориентирован на Windows (uv.exe, `%APPDATA%`, truststore); **uv обязателен** по README; на PyPI нет                                                         | Read (в коде белый список read-only методов)                                                                               |
| [human-turn/t-invest-mcp](https://github.com/human-turn/t-invest-mcp)           | TypeScript, Node ≥22, `@modelcontextprotocol/sdk` ^1.12              | stdio                                               | Apache-2.0                                           | `cc6c64b2e827fd13a1fb8b62af38b63b3d6b54c1` (тег v0.2.1) | **20** всегда + 2 trading + 3 sandbox = 25 (+15 prompts, 1 resource) | **Да, обязательный** `TINKOFF_API_TOKEN` (read-only достаточен)             | **Нет**: без токена процесс завершается с кодом 1                                                                     | **Да**: npm-пакет `t-invest-mcp@0.2.1`, `npx -y`; рецепт `.ps1` в `docs/secure-token.md`                                                                           | Read по умолчанию; Write (заявки) только при `TINKOFF_ALLOW_TRADING=true`; запись файлов выгрузки в `TINKOFF_OUTPUT_DIR`   |
| [diekinari/ru-finance-mcp](https://github.com/diekinari/ru-finance-mcp)         | Python ≥3.11, `mcp` ≥1.0 (FastMCP), setuptools                       | stdio (default) / streamable-http (`MCP_TRANSPORT`) | **НЕТ** (`licenseInfo: null`, файла LICENSE нет)     | `5f234f01b08016fac90a5dcca5f6414ca9a5accb`              | **22**                                                               | Нет                                                                         | **Да, полностью** (ISS MOEX + cbr.ru, без авторизации)                                                                | Код кроссплатформенный; README только POSIX (`source .venv/bin/activate`); на PyPI нет                                                                             | Read                                                                                                                       |
| [notryheart/moex-algopack-mcp](https://github.com/notryheart/moex-algopack-mcp) | Python ≥3.12, `mcp` ≥1.27.2 (FastMCP), `moexalgo`, pyarrow, uv_build | stdio (default) / streamable-http (`--transport`)   | Apache-2.0                                           | `920324e3b16cb4be83d0a2648b0ee44be74e9249`              | **9** (+3 resources)                                                 | Нет (опционально `MOEX_ALGOPACK_TOKEN` или `MOEX_USERNAME`+`MOEX_PASSWORD`) | **Частично**: `get_candles` (публичный ISS), `list_available_metrics`, ресурсы; остальные — платная подписка AlgoPack | Код кроссплатформенный; README с POSIX-путями; **uv обязателен** по README; на PyPI нет                                                                            | Read                                                                                                                       |
| [INMozel/tinkoff-trader-mcp](https://github.com/INMozel/tinkoff-trader-mcp)     | Python ≥3.10, `mcp` ≥1.0 (low-level `Server`), hatchling             | stdio                                               | MIT (текст + дисклеймер → GitHub показывает «Other») | `b81105623a47ca9bd2e74b6f31f3c22e70416835`              | **12**                                                               | **Да, обязательный** `TINKOFF_TOKEN` (read-only для анализа)                | **Нет**                                                                                                               | **Блокер**: `pip install tinkoff-trader-mcp` из README невозможен — пакета нет на PyPI, зависимость `t-tech-investments` на PyPI **карантин**; README только POSIX | Read + Write: `place_order`/`cancel_order` регистрируются **всегда**, dry-run по умолчанию; «sandbox» в коде не реализован |

Краткие метаданные GitHub (`gh api repos/<o>/<r>`), все репозитории public, не архивированы, не disabled, ветка по умолчанию `main`:

| Репозиторий                  | Создан     | Последний push       | Последний commit     | ★   | Forks | Open issues                                        | Теги                   | Размер  |
| ---------------------------- | ---------- | -------------------- | -------------------- | --- | ----- | -------------------------------------------------- | ---------------------- | ------- |
| konstantinmk/market-mcp      | 2026-09-17 | 2026-09-17T11:21:03Z | 2026-09-17T11:01:01Z | 0   | 0     | 0                                                  | нет                    | 136 КБ  |
| human-turn/t-invest-mcp      | 2026-06-12 | 2026-06-12T17:36:51Z | 2026-06-12T17:36:35Z | 3   | 1     | 2 (#1, #2 — open, обе про zstd в архивном индексе) | v0.2.1, v0.2.0, v0.1.1 | 2021 КБ |
| diekinari/ru-finance-mcp     | 2026-06-28 | 2026-07-08T09:56:51Z | 2026-07-08T09:56:51Z | 1   | 1     | 0                                                  | нет                    | 44 КБ   |
| notryheart/moex-algopack-mcp | 2026-06-10 | 2026-06-10T23:43:47Z | 2026-06-10T23:43:42Z | 2   | 0     | 0                                                  | нет                    | 131 КБ  |
| INMozel/tinkoff-trader-mcp   | 2026-05-07 | 2026-05-07T14:49:48Z | 2026-05-07T14:32:33Z | 0   | 0     | 0                                                  | нет                    | 20 КБ   |

Наличие в реестрах пакетов (проверено `npm view` / `pypi.org/pypi/<pkg>/json`):

| Пакет                                                             | npm                             | PyPI                             |
| ----------------------------------------------------------------- | ------------------------------- | -------------------------------- |
| t-invest-mcp                                                      | **0.2.1** (modified 2026-06-12) | —                                |
| market-mcp / algopack-mcp / ru-finance(-mcp) / tinkoff-trader-mcp | E404                            | HTTP 404                         |
| t-tech-investments (зависимость tinkoff-trader-mcp)               | —                               | HTTP 404 (карантин PyPI, см. §6) |

Поиск issues по слову «windows» (`gh issue list --search windows --state all`): во всех пяти репозиториях — пусто.

---

## 2. konstantinmk/market-mcp

### A. Метаданные

- Описание: «MCP-сервер рыночных данных MOEX ISS и T-Invest API (только чтение)». Топики: claude, mcp, moex, python, tinkoff-invest. Языки: Python 100 %.
- Лицензия: **MIT** — файл `LICENSE` (1090 байт), `pyproject.toml` L9 `license = "MIT"`.
- Версия пакета: `0.1.0` (`pyproject.toml` L3). Тегов релиза нет.
- commit HEAD: `8cd695488b82c2fefef97dcf2cee96cabc2cabd4`.

### B. Клон

`git clone --depth 1` в `ta-audit-F/market-mcp` — успешно.

### C. Runtime и установка

- Python `>=3.12` (`pyproject.toml` L10), `.python-version` = `3.12`.
- Зависимости (`pyproject.toml` L11–18): `aiosqlite>=0.22.1`, `httpx>=0.28.1`, **`mcp>=2.2.0`**, `pydantic>=2.13.5`, `pydantic-settings>=2.15.0`, `truststore>=0.10.4`. В `uv.lock` зафиксировано: mcp 2.2.0, mcp-types 2.2.0, httpx2 2.13.0, truststore 0.10.4, aiosqlite 0.22.1, httpx 0.28.1. Нативных модулей (psycopg, grpc, leveldb) нет.
- Build backend: **`uv_build>=0.12.15,<0.13.0`** (`pyproject.toml` L23–25). Есть `uv.lock`. Dockerfile / docker-compose — нет.
- Точка входа: `[project.scripts] market-mcp = "market_mcp.server:main"` (`pyproject.toml` L21); `src/market_mcp/server.py` L54–56 `main()` → `server.run("stdio")`.
- Документированная установка (README L5–15): PowerShell, `uv sync`; запуск `uv --directory C:\projects\market-mcp run market-mcp` (README L29–31). На PyPI пакета нет.
- Использует **новый API Python SDK 2.x**: `from mcp.server.mcpserver import MCPServer` (`server.py` L9). Модуль `mcp/server/mcpserver/` подтверждён в wheel `mcp-2.3.0-py3-none-any.whl` (список файлов колеса); `mcp/server/fastmcp.py` в 2.x остаётся как shim.

### D. Транспорт

- Только **stdio**: `server.py` L56 `server.run("stdio")`. Grep `sse_app|SSEServerTransport|streamable_http_app|StreamableHTTPServerTransport` — 0 совпадений в `src/`.

### E. Аутентификация и токены

`src/market_mcp/config.py` (pydantic-settings, читает `.env` из корня проекта — L13–18):

| Переменная                              | Назначение                                                         | По умолчанию |
| --------------------------------------- | ------------------------------------------------------------------ | ------------ |
| `TINVEST_TOKEN`                         | Токен T-Invest «только чтение» (`SecretStr`)                       | —            |
| `TINVEST_SANDBOX`                       | работать через `https://sandbox-invest-public-api.tinkoff.ru/rest` | `false`      |
| `ENABLE_PORTFOLIO`                      | регистрировать `get_portfolio`/`get_operations`                    | `false`      |
| `MOEX_BASE_URL`                         | `https://iss.moex.com/iss`                                         |              |
| `TINVEST_BASE_URL`                      | `https://invest-public-api.tinkoff.ru/rest`                        |              |
| `CACHE_PATH`                            | `~/.market-mcp/cache.db` (SQLite)                                  |              |
| `LOG_LEVEL`, `HTTP_TIMEOUT`, `MOEX_RPS` | INFO, 10 c, 5 rps                                                  |              |

- Без токена (README L17): котировки, свечи, скринер, индексы, купоны через MOEX ISS с задержкой 15 минут. С токеном: котировки в реальном времени, внутридневные свечи, стакан, дивиденды, портфель.
- Принуждение к read-only в коде: `providers/tinvest.py` L36 `READ_ONLY_METHODS: frozenset[tuple[str, str]]`, L119 `if (service, method) not in READ_ONLY_METHODS: raise` — любые методы вне белого списка (в т.ч. OrdersService.*) отклоняются до HTTP-вызова. Это REST-фасад над gRPC-методами (`CONTRACT = "tinkoff.public.invest.api.contract.v1"`, L20).
- Ошибки без токена: `domain.py` L443–444 (стакан) и L627–628 (дивиденды) → `ErrorCode.TOKEN_REQUIRED`.

### F. Инвентаризация инструментов

Регистрация: `@mcp.tool(annotations=READ_ONLY)` в `src/market_mcp/tools/market.py` (7) и `src/market_mcp/tools/portfolio.py` (2, только при `ENABLE_PORTFOLIO=true` — `server.py` L50–51). `READ_ONLY = ToolAnnotations(read_only_hint=True, destructive_hint=False, idempotent_hint=True, open_world_hint=True)` (`market.py` L13). Динамических списков нет.

| #   | Инструмент                                                             | Файл                | Что даёт                                                                                                        | Категория          | Токен                              | R/W |
| --- | ---------------------------------------------------------------------- | ------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------- | --- |
| 1   | `find_instrument(query, kind?, limit=10)`                              | market.py L71–83    | Поиск по тикеру/названию/ISIN в MOEX и справочнике Т-Инвестиций; возвращает ticker, board, figi, secid          | other (справочник) | нет                                | R   |
| 2   | `get_quote(ticker, board?)`                                            | market.py L85–93    | Цена, изменение %, объём, статус торгов; T-Invest RT при токене, иначе ISS 15 мин (`stale: true`)               | quotes             | нет (улучшает)                     | R   |
| 3   | `get_candles(ticker, interval, date_from?, date_to?, board?, cursor?)` | market.py L95–113   | OHLCV 1min…month; day/week/month — ISS без ограничений, внутридневные — T-Invest; ≤1000 за вызов, `next_cursor` | candles            | нет для day+; да для 1/5/10/15 min | R   |
| 4   | `get_orderbook(ticker, depth=10, board?)`                              | market.py L115–125  | Стакан bids/asks в лотах                                                                                        | orderbook          | **да**                             | R   |
| 5   | `screen_market(board, filters?, sort, order, limit=50, cursor?)`       | market.py L127–151  | Скринер бумаг режима торгов (TQBR/TQTF/TQCB/TQOB/CETS/RFUD) с фильтрами; ≤500 строк                             | other (скринер)    | нет                                | R   |
| 6   | `get_index(index_id=IMOEX, date_from?, date_to?, cursor?)`             | market.py L153–166  | Значение индекса и дневная история закрытий                                                                     | quotes (индексы)   | нет                                | R   |
| 7   | `get_payouts(ticker, date_from?, date_to?, board?)`                    | market.py L168–184  | Дивиденды (T-Invest, нужен токен) или купоны (ISS, без токена)                                                  | dividends          | да для акций; нет для облигаций    | R   |
| 8   | `get_portfolio(account_id?)`                                           | portfolio.py L24–33 | Стоимость, доли классов, позиции, P&L; счета маскируются `****1234`                                             | account            | **да** + `ENABLE_PORTFOLIO=true`   | R   |
| 9   | `get_operations(date_from?, date_to?, account_id?, types?, cursor?)`   | portfolio.py L35–59 | Исполненные операции: сделки, комиссии, выплаты, налоги; ≤500                                                   | account            | **да** + `ENABLE_PORTFOLIO=true`   | R   |

Итого: 7 инструментов в базовой конфигурации, 9 при `ENABLE_PORTFOLIO=true`. Торговых операций (post_order, cancel_order, sandbox-заявки) в коде нет — README L3 и белый список `tinvest.py`.

### G. Windows-совместимость

- README написан для Windows: `copy .env.example .env` (L13), `%APPDATA%\Claude\claude_desktop_config.json` (L23), «укажите полный путь к `uv.exe` (`where uv`)» (L37), установка корневого сертификата Минцифры (L110).
- `truststore` — проверка TLS российского ЦА через системное хранилище Windows (`README.md` L110, `pyproject.toml` L17).
- `.vscode/launch.json` L18/L28 и `.vscode/settings.json` L2 используют `.venv\Scripts\python.exe` — проект разрабатывался на Windows.
- Импортов `fcntl/termios/grp/pwd/resource/signal.SIGKILL` нет; `asyncio` без явной policy; httpx (не aiohttp). Кэш `~/.market-mcp/cache.db` через `Path.expanduser()` (`config.py` L40–42).
- CI (`.github/workflows`) отсутствует. Issues по Windows — нет.
- Единственное требование — **uv**: README L7 «Нужны Python 3.12+ и uv», бекэнд `uv_build`. Пакет `uv_build` есть на PyPI (0.13.12, «slimmed down version of uv containing only the build backend», без зависимостей) — теоретически позволяет pip-сборку без полного uv, **не проверялось**.

### H. Безопасность

- Хосты (`config.py` L25–26, `http.py`): `https://iss.moex.com/iss`, `https://invest-public-api.tinkoff.ru/rest`, `https://sandbox-invest-public-api.tinkoff.ru/rest`. Других внешних вызовов нет.
- Телеметрии, `eval/exec/subprocess` — нет. Логи JSON только в stderr, токен вырезается регуляркой (`logging_setup.py` L19 `\bt\.[A-Za-z0-9_\-]{20,}`) и через `register_secret` (`app.py` L29, `tinvest.py` L112). Тесты `test_units.py` L144–175 подтверждают отсутствие токена в логах.
- С токеном сервер может **только читать** (белый список методов). Вывод средств, заявки — невозможны на уровне кода. Данные счёта в SQLite не пишутся (README L108).

### I. Сопоставление с ТЗ

| Заявлено в ТЗ            | Статус       | Комментарий                                                                                                                              |
| ------------------------ | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Публичные данные MOEX    | подтверждено | `get_quote`, `get_candles` (day+), `screen_market`, `get_index`, купоны — без токена, задержка 15 мин                                    |
| Инструменты (справочник) | подтверждено | `find_instrument`                                                                                                                        |
| Исторические котировки   | подтверждено | `get_candles`; параметры периода `date_from`/`date_to`, а не `from`/`to` (README L57 объясняет: `from` — зарезервированное слово Python) |
| Брокерские данные        | подтверждено | `get_portfolio`, `get_operations` — только при `ENABLE_PORTFOLIO=true` и `TINVEST_TOKEN`                                                 |
| «только чтение»          | подтверждено | Белый список `READ_ONLY_METHODS`, инструментов записи нет                                                                                |

---

## 3. human-turn/t-invest-mcp

### A. Метаданные

- Описание GitHub пустое; `package.json` L4: «MCP server for T-Invest API (Tinkoff Investments): portfolio, market data, dividends, bonds, fundamentals, optional trading and sandbox». Языки: TypeScript 98 %, JavaScript 2 %.
- Лицензия: **Apache-2.0** — `LICENSE` (11 560 байт), `package.json` L36.
- Версия: `0.2.1` (`package.json` L3, `src/version.ts`), теги v0.2.1 / v0.2.0 / v0.1.1; npm `t-invest-mcp@0.2.1` опубликован 2026-06-12 (`.github/workflows/publish.yml` — OIDC trusted publishing по тегу `v*`).
- commit HEAD: `cc6c64b2e827fd13a1fb8b62af38b63b3d6b54c1`.
- Open issues: #1 «get_history_archive_years: JSON parse error — архивный индекс отдаётся в Content-Encoding: zstd» (2026-10-06), #2 PR «fix(bulk): форсируем gzip для архивных запросов» (2026-11-16). Оба не вмержены — **фактический баг в `get_history_archive_years`/`download_history_archive`** на HEAD.

### B. Клон

Успешно (`ta-audit-F/t-invest-mcp`). `dist/` в репозитории нет — только сборка или npm-пакет.

### C. Runtime и установка

- Node `>=22.0.0` (`package.json` L38 engines). ESM (`"type": "module"`).
- Зависимости (`package.json` L40–46): `@bufbuild/protobuf ^2.12.0`, `@modelcontextprotocol/sdk ^1.12.0`, `@tinkoff/invest-js ^1.27.1-RC4`, `fflate ^0.8.3`, `zod ^3.24.0` (своя zod 3, не peer). devDeps: typescript ^5.7, tsx ^4.19.
- `@tinkoff/invest-js@1.27.1-RC4` (npm modified 2025-02-09, engines node ≥18) — официальный gRPC-SDK Т-Банка (README L255), зависимости `@grpc/grpc-js ^1.12.2` (pure JS), `nice-grpc`, `protobufjs`, а также **`node-pre-gyp ^0.17.0`** в списке dependencies — потенциальный нативный шаг сборки, **не подтверждено** (не устанавливали).
- Точка входа: `bin: t-invest-mcp → dist/index.js`; `scripts: build=tsc, start=node dist/index.js, dev=tsx src/index.ts, clean=rm -rf dist`.
- Установка без сборки: `npx -y t-invest-mcp` (README L37–39, L49–53). Из исходников: `npm install && npm run build`.
- Dockerfile / docker-compose — нет. uv не требуется.

### D. Транспорт

- Только **stdio**: `src/index.ts` L13 `import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"`, L39 `await server.connect(new StdioServerTransport())`. `McpServer` из `@modelcontextprotocol/sdk/server/mcp.js` (L12). HTTP/SSE — нет.

### E. Аутентификация и токены

`src/client.ts` L3–9 (`config`), `src/index.ts` L5–10:

| Переменная              | Назначение                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TINKOFF_API_TOKEN`     | **обязательна**; `index.ts` L24–27: если пуста → `console.error` и `process.exit(1)`. Для базового режима достаточно read-only (README L195)      |
| `TINKOFF_SANDBOX`       | `"true"` → accounts/portfolio/orders идут в sandbox (`client.ts` L31–60 fail-closed Proxy), регистрируются `sandbox_*` tools; нужен sandbox-токен |
| `TINKOFF_ALLOW_TRADING` | `"true"` → регистрируются `place_order`/`cancel_order`; нужен full-access токен                                                                   |
| `TINKOFF_CONFIRM`       | `off` → отключает elicitation-подтверждение сделок                                                                                                |
| `TINKOFF_OUTPUT_DIR`    | корень для файловых выгрузок (`output.ts` L28–29, default `process.cwd()`)                                                                        |

- **Без токена не работает ничего**, даже рыночные данные: проверка стоит до регистрации инструментов (`index.ts` L24).
- Sandbox-режим: `client.ts` L18–33 `sandboxService()` — Proxy, который для любого метода `users`/`operations`/`orders` без явного маппинга бросает исключение (L26–30), чтобы не попасть на боевой счёт. Маппинг: `getAccounts→getSandboxAccounts`, `getPortfolio/getPositions/getOperationsByCursor→Sandbox*`, `getOrders/postOrder/cancelOrder→Sandbox*` (L38–60).

### F. Инвентаризация инструментов

Регистрация: `server.registerTool(name, {description, annotations?, inputSchema…}, handler)` в `src/tools/*.ts`; условная — `index.ts` L36–37. Всего **25** (20 + 2 + 3); `AGENTS.md` L25–26: «20 tools без флагов (16 read из `read.ts` + 3 архивных из `bulk.ts` + `get_server_info`); с `TINKOFF_ALLOW_TRADING=true` +2, с `TINKOFF_SANDBOX=true` +3».

**Read-only, регистрируются всегда (`src/tools/read.ts`, `bulk.ts`, `info.ts`):**

| #   | Инструмент                  | Файл         | Что даёт                                                                                                       | Категория              | R/W              |
| --- | --------------------------- | ------------ | -------------------------------------------------------------------------------------------------------------- | ---------------------- | ---------------- |
| 1   | `get_accounts`              | read.ts L118 | Счета владельца токена (id, name, type, status)                                                                | account                | R                |
| 2   | `get_portfolio`             | read.ts L142 | Итоги по классам активов, ожидаемая доходность, позиции с тикерами                                             | account                | R                |
| 3   | `get_operations`            | read.ts L200 | Исполненные операции (сделки, дивиденды, купоны, налоги, комиссии), курсорная пагинация, по умолчанию 365 дней | account                | R                |
| 4   | `find_instrument`           | read.ts L277 | Поиск по тикеру/ISIN/FIGI/названию → UID                                                                       | other (справочник)     | R                |
| 5   | `get_instrument`            | read.ts L315 | Карточка: лот, валюта, биржа, статус, country of risk, assetUid; для облигаций — номинал, погашение, НКД       | other (справочник)     | R                |
| 6   | `get_last_prices`           | read.ts L374 | Последние цены батчем                                                                                          | quotes                 | R                |
| 7   | `get_candles`               | read.ts L412 | OHLCV 1min…month; inline ≤ `MAX_CANDLES`, с `outputPath` — весь период                                         | candles                | R                |
| 8   | `get_order_book`            | read.ts L511 | Стакан bids/asks, last/close, лимиты                                                                           | orderbook              | R                |
| 9   | `get_dividends`             | read.ts L544 | История и анонсы дивидендов (−1…+1 год)                                                                        | dividends              | R                |
| 10  | `get_bond_coupons`          | read.ts L582 | Купонный календарь                                                                                             | dividends (купоны)     | R                |
| 11  | `get_accrued_interests`     | read.ts L620 | НКД за 30 дней                                                                                                 | dividends (НКД)        | R                |
| 12  | `get_bond_events`           | read.ts L653 | События: купоны, call/оферта, погашение, конвертация                                                           | dividends (события)    | R                |
| 13  | `get_asset_fundamentals`    | read.ts L696 | Капитализация, P/E, P/B, EV/EBITDA, ROE/ROA/ROIC, margins, debt, div yield, 52w range (по `assetUid`)          | fundamentals           | R                |
| 14  | `get_forecasts`             | read.ts L751 | Консенсус и таргеты аналитиков                                                                                 | other (прогнозы)       | R                |
| 15  | `get_trading_schedules`     | read.ts L798 | Расписание торгов на 7 дней (МСК)                                                                              | other                  | R                |
| 16  | `get_active_orders`         | read.ts L832 | Активные заявки счёта                                                                                          | account                | R                |
| 17  | `get_history_archive_years` | bulk.ts L201 | Какие годовые архивы минутных свечей существуют (год + размер). `readOnlyHint: true`                           | candles (архивы)       | R                |
| 18  | `download_history_archive`  | bulk.ts L130 | Годовой архив минутных свечек одним запросом → CSV в output root. `readOnlyHint: false` (пишет файл)           | candles (архивы)       | R + запись файла |
| 19  | `download_trades_archive`   | bulk.ts L237 | Обезличенные сделки за день → CSV. `readOnlyHint: false`                                                       | microstructure (архив) | R + запись файла |
| 20  | `get_server_info`           | info.ts L9   | Диагностика: версия, режимы, output root, archive host; без вызовов брокера                                    | other                  | R                |

**Trading (`src/tools/trading.ts`, только `TINKOFF_ALLOW_TRADING=true`):**

| #   | Инструмент     | Файл            | Что даёт                                                                                  | Категория | R/W   |
| --- | -------------- | --------------- | ----------------------------------------------------------------------------------------- | --------- | ----- |
| 21  | `place_order`  | trading.ts L57  | Buy/sell заявка в ЛОТАХ, limit/market; `destructiveHint: true`; elicitation-подтверждение | trading   | **W** |
| 22  | `cancel_order` | trading.ts L121 | Отмена заявки по id; `destructiveHint: true`                                              | trading   | **W** |

**Sandbox (`src/tools/sandbox.ts`, только `TINKOFF_SANDBOX=true`):**

| #   | Инструмент              | Файл           | Что даёт                                      | Категория | R/W             |
| --- | ----------------------- | -------------- | --------------------------------------------- | --------- | --------------- |
| 23  | `sandbox_open_account`  | sandbox.ts L12 | Открыть sandbox-счёт → accountId              | sandbox   | **W** (sandbox) |
| 24  | `sandbox_pay_in`        | sandbox.ts L32 | Положить виртуальные деньги                   | sandbox   | **W** (sandbox) |
| 25  | `sandbox_close_account` | sandbox.ts L57 | Закрыть sandbox-счёт; `destructiveHint: true` | sandbox   | **W** (sandbox) |

Итого: 20 всегда (16 `read.ts` + 3 `bulk.ts` + 1 `info.ts`) + 2 trading + 3 sandbox = **25**.

Прочее: **15 prompts** (`src/prompts.ts`: portfolio_review, payout_calendar, bond_picker, rebalance_check, position_deep_dive, tax_helper, div_screener, invest_cash, monthly_report, weekly_digest, fire_progress, feedback, weekly, monthly, quarterly), **1 resource** `portfolio-target-example` (`src/resources.ts`).

Подтверждение сделок: `trading.ts` L17–40 `confirmTrade()` — если `config.confirm` и клиент **не** объявил `elicitation`, сделка отклоняется (L20–25, fail-closed); иначе `server.server.elicitInput(..., {timeout: 120_000})`, отказ/timeout → ошибка.

### G. Windows-совместимость

- Код без POSIX-зависимостей: `node:path`, `node:fs/promises` (`output.ts` L1); `path.sep` используется в проверке границ (L36, L41).
- `docs/secure-token.md` содержит рецепт для Windows (`run-t-invest.ps1`, `"command": "powershell"`, `-File …`), но он опирается на `keyring` через `uv tool install keyring` или `pipx` — то есть требует Python+uv/pipx; на машине без uv не воспроизводится без подготовки.
- `scripts.clean = "rm -rf dist"` — только для разработки, на cmd.exe не сработает (не влияет на `npx`).
- Issues по Windows — нет. CI publish — `ubuntu-latest`, Node 24.

### H. Безопасность

- Хосты в коде: `https://invest-public-api.tbank.ru`, `https://invest-public-api.tinkoff.ru` (`src/tools/bulk.ts` L10–11, только для архивов). gRPC-эндпоинты Т-Инвест задаются внутри `@tinkoff/invest-js` (в репозитории не видны — **не подтверждено**).
- Запись файлов: все read-tools принимают `outputPath`/`outputFormat`; `src/output.ts` L32–41 разрешает путь строго внутри корня (`path.resolve`, `startsWith(root + path.sep)`, `realpath` родителя против symlink-выхода).
- Телеметрии, `eval`, child_process — нет. Токен только в `process.env` (`client.ts` L4), в логи не пишется (README L22).
- С full-access токеном + `TINKOFF_ALLOW_TRADING=true` сервер **выставляет и отменяет реальные заявки** (с elicitation-подтверждением по умолчанию). Вывод средств — инструмента нет. `sandbox_pay_in` — только виртуальные деньги sandbox.

### I. Сопоставление с ТЗ

| Заявлено в ТЗ      | Статус                                                                                                                       | Инструмент                                                                                          |
| ------------------ | ---------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Котировки          | подтверждено                                                                                                                 | `get_last_prices` (+ last/close в `get_order_book`)                                                 |
| Свечи              | подтверждено                                                                                                                 | `get_candles` (1min…month), `download_history_archive`, `get_history_archive_years`                 |
| Стакан             | подтверждено                                                                                                                 | `get_order_book`                                                                                    |
| Фундаментал        | подтверждено                                                                                                                 | `get_asset_fundamentals`                                                                            |
| Дивиденды          | подтверждено                                                                                                                 | `get_dividends`, `get_bond_coupons`, `get_accrued_interests`, `get_bond_events`                     |
| Прогнозы           | подтверждено                                                                                                                 | `get_forecasts`                                                                                     |
| Инструменты        | подтверждено                                                                                                                 | `find_instrument`, `get_instrument`                                                                 |
| Счёт (опционально) | **отличается**: инструменты счёта регистрируются всегда, опциональность — только в наличии токена (который и так обязателен) | `get_accounts`, `get_portfolio`, `get_operations`, `get_active_orders`                              |
| Sandbox            | подтверждено                                                                                                                 | `sandbox_open_account`, `sandbox_pay_in`, `sandbox_close_account` + fail-closed Proxy в `client.ts` |

---

## 4. diekinari/ru-finance-mcp

### A. Метаданные

- Описание: «MCP-сервер с данными Московской биржи, Банка России и аналитикой портфеля». Python 100 %.
- Лицензия: **отсутствует** — `gh repo view --json licenseInfo` → `null`; файла `LICENSE` в дереве нет; в `pyproject.toml` поле `license` отсутствует. По умолчанию это «all rights reserved»: использование/изменение/распространение без разрешения автора не разрешено.
- Версия: `0.1.0` (`pyproject.toml` L3). Тегов нет.
- commit HEAD: `5f234f01b08016fac90a5dcca5f6414ca9a5accb`.

### B. Клон

Успешно (`ta-audit-F/ru-finance-mcp`).

### C. Runtime и установка

- Python `>=3.11` (`pyproject.toml` L5).
- Зависимости (L6–13): `moex>=2.0.0` (библиотека aioboy — «транспорт и парсинг ISS», README L91), `cbrapi>=0.1.7`, `mcp>=1.0`, `pandas>=2.0`, `requests`, `niquests`. На PyPI сейчас: moex 2.0.0 (зависит от `aiohttp<=3.14.1`, `beautifulsoup4`, `lxml`, `niquests`, `numpy`, `pandas`, `rich`), cbrapi 0.3.1 (зависит от `ipykernel`, `lxml`, `pandas`, `requests`, `suds-py3`), niquests 3.21.3 (`wassima`, `urllib3-future`).
- Build backend: `setuptools>=68` → `pip install -e .` работает без uv. `uv.lock` нет, Dockerfile нет. На PyPI пакета нет.
- Точка входа: `python -m ru_finance.mcp_server` (`mcp_server.py` L263–264); `[project.scripts]` отсутствует.
- Документированная установка (README L34–40): POSIX only — `python3 -m venv .venv && source .venv/bin/activate`, `pip install -e .`.

### D. Транспорт

- `mcp_server.py` L32 `FastMCP("ru-finance", host=MCP_HOST, port=MCP_PORT, stateless_http=True, transport_security=TransportSecuritySettings(enable_dns_rebinding_protection=False))`; L264 `mcp.run(transport=os.environ.get("MCP_TRANSPORT", "stdio"))`.
- **По умолчанию stdio**; `MCP_TRANSPORT=streamable-http` → `http://MCP_HOST:MCP_PORT/mcp` (default 127.0.0.1:8000). SSE — нет.

### E. Аутентификация и токены

- Переменные: только `MCP_TRANSPORT`, `MCP_HOST`, `MCP_PORT`. Grep `TOKEN|API_KEY|TINKOFF` по `ru_finance/` — 0 совпадений. Ни MOEX ISS, ни cbr.ru не требуют токена.
- **Всё работает без аккаунта и подписки** (README L18: «данные с задержкой ~15 мин»).

### F. Инвентаризация инструментов

Регистрация: `@mcp.tool()` в `ru_finance/mcp_server.py`, всего **22** (совпадает с README L28 «Всего 22 инструмента» и `docs/TOOLS.md`). Динамических списков нет. Все — чтение.

| #   | Инструмент                                    | Строка | Что даёт                                                                            | Категория                | Токен | R/W |
| --- | --------------------------------------------- | ------ | ----------------------------------------------------------------------------------- | ------------------------ | ----- | --- |
| 1   | `moex_resolve(query)`                         | L47    | Бумага по тикеру/ISIN/названию → secid, engine, market, board, type                 | other (справочник)       | нет   | R   |
| 2   | `moex_quote(query)`                           | L58    | Котировка с фоллбэками LAST→MARKETPRICE/LCLOSEPRICE; bid/ask, OHLC, оборот          | quotes                   | нет   | R   |
| 3   | `moex_bond(query)`                            | L69    | Цена %, YTM, дюрация, купон, погашение, НКД                                         | fundamentals (облигации) | нет   | R   |
| 4   | `moex_candles(query, frm, till, interval=24)` | L80    | OHLCV, интервалы 1/10/60/24/7/31/4                                                  | candles                  | нет   | R   |
| 5   | `moex_history(query, frm, till)`              | L89    | Дневная история торгов                                                              | candles                  | нет   | R   |
| 6   | `moex_dividends(query)`                       | L98    | История дивидендов (value, валюта, registryclosedate)                               | dividends                | нет   | R   |
| 7   | `moex_search_endpoints(pattern)`              | L104   | Поиск ISS-эндпоинтов по подстроке → template_id                                     | other                    | нет   | R   |
| 8   | `moex_query(template_id, vars?, params?)`     | L114   | Generic-доступ к любому из ~252 эндпоинтов ISS                                      | other (generic)          | нет   | R   |
| 9   | `cbr_key_rate(first?, last?, tail=30)`        | L127   | Ключевая ставка ЦБ                                                                  | macro                    | нет   | R   |
| 10  | `cbr_ruonia(…)`                               | L137   | RUONIA overnight                                                                    | macro                    | нет   | R   |
| 11  | `cbr_ruonia_index(…)`                         | L144   | RUONIA-индекс + 1m/3m/6m                                                            | macro                    | нет   | R   |
| 12  | `cbr_ibor(…)`                                 | L154   | MIACR                                                                               | macro                    | нет   | R   |
| 13  | `cbr_currency(symbol, first, last, tail=30)`  | L161   | Курс USD/EUR/CNY к рублю                                                            | macro (FX)               | нет   | R   |
| 14  | `cbr_metals(…)`                               | L167   | Учётные цены на драгметаллы                                                         | macro                    | нет   | R   |
| 15  | `cbr_reserves(…)`                             | L174   | ЗВР                                                                                 | macro                    | нет   | R   |
| 16  | `bond_report(query)`                          | L182   | Сценарии по ставке, реальная доходность                                             | other (аналитика)        | нет   | R   |
| 17  | `rate_expectations(key_rate?)`                | L200   | Ожидания по ставке из G-кривой ОФЗ: наклон, спреды, форварды, метка cuts/hikes/flat | macro (кривая)           | нет   | R   |
| 18  | `curve_yield(years)`                          | L213   | Доходность G-кривой на сроке                                                        | macro (кривая)           | нет   | R   |
| 19  | `portfolio_snapshot(assets)`                  | L223   | Снимок портфеля из markdown-строки: стоимость, P&L, дюрация, поток                  | other (портфель, расчёт) | нет   | R   |
| 20  | `portfolio_rate_whatif(delta_pp, assets)`     | L235   | Что-if по ставке                                                                    | other (портфель)         | нет   | R   |
| 21  | `portfolio_income_calendar(assets)`           | L245   | Календарь купонов/дивидендов                                                        | dividends                | нет   | R   |
| 22  | `portfolio_movers(assets)`                    | L254   | Топ-3 вверх/вниз                                                                    | other (портфель)         | нет   | R   |

Инструментов выставления заявок и работы с брокерским счётом **нет** — портфель передаётся текстом в параметре `assets` (README L18 «не хранит личных данных»).

### G. Windows-совместимость

- Импортов `fcntl/termios/grp/pwd/resource` нет; единственный путь — `Path(__file__).parent / "icon.png"` (L25). Event loop — по умолчанию SDK (anyio), aiohttp только внутри библиотеки `moex` (асинхронные вызовы через `session.py`).
- README только POSIX: `source .venv/bin/activate` (L37), `/путь/.venv/bin/python` (L46, L55). Для Windows нужен `.venv\Scripts\python.exe -m ru_finance.mcp_server` — в докax не описано.
- Python на машине 3.14.9: `aiohttp<=3.14.1` (зависимость `moex`) — наличие wheel для Windows/3.14 **не проверялось**.
- Issues по Windows — нет. CI отсутствует.

### H. Безопасность

- Хосты в коде: `https://iss.moex.com/iss` (`session.py`); cbr.ru — внутри `cbrapi` (README L32 «сетевой доступ к iss.moex.com и cbr.ru»).
- HTTP-режим: **защита DNS-rebinding отключена** (`mcp_server.py` L42, комментарий L38–41: предполагается nginx + TLS + секретный путь/IP-allowlist). Для stdio не важно.
- Телеметрии, eval, subprocess — нет. Токенов нет → красть нечего.

### I. Сопоставление с ТЗ

| Заявлено в ТЗ   | Статус       | Инструменты                                                          |
| --------------- | ------------ | -------------------------------------------------------------------- |
| ЦБ РФ           | подтверждено | 7 × `cbr_*`                                                          |
| Макро           | подтверждено | `cbr_reserves`, `cbr_metals`, `cbr_ruonia*`, `cbr_ibor`              |
| Ключевая ставка | подтверждено | `cbr_key_rate`                                                       |
| Валютные курсы  | подтверждено | `cbr_currency` (USD/EUR/CNY)                                         |
| MOEX            | подтверждено | 8 × `moex_*` (+ generic `moex_query`)                                |
| Аналитика       | подтверждено | `bond_report`, `rate_expectations`, `curve_yield`, 4 × `portfolio_*` |

---

## 5. notryheart/moex-algopack-mcp

### A. Метаданные

- Описание: «MCP server for MOEX AlgoPack: Moscow Exchange market microstructure data for LLM agents». Топики: algopack, claude, llm, market-data, mcp, moex, python, trading. Python 100 %.
- Лицензия: **Apache-2.0** — `LICENSE` (11 549 байт), `pyproject.toml` L9–10 `license = "Apache-2.0"`, `license-files = ["LICENSE"]`.
- Версия: `0.1.0`, `Development Status :: 4 - Beta`. Тегов нет.
- commit HEAD: `920324e3b16cb4be83d0a2648b0ee44be74e9249`.

### B. Клон

Успешно (`ta-audit-F/moex-algopack-mcp`).

### C. Runtime и установка

- Python `>=3.12` (`pyproject.toml` L19), `.python-version` = `3.12`.
- Зависимости (L20–25): `mcp>=1.27.2`, `moexalgo>=2.5.10`, `pandas>=2.2`, `pyarrow>=16`, `pydantic>=2`. `uv.lock`: mcp 1.27.2, moexalgo 2.5.10, pandas 3.0.3, pyarrow 24.0.0, httpx 0.28.1.
- Нативные: `pyarrow` (Parquet-кэш, `client/cache.py` L75/L86 `engine="pyarrow"`) и `orjson` (зависимость moexalgo, Rust) — колёса для win_amd64 существуют в PyPI (факт наличия wheel для конкретной версии **не проверялся**).
- Build backend: **`uv_build>=0.11.20,<0.12.0`** (L28–29). Dockerfile нет. На PyPI пакета нет.
- Точка входа: `algopack-mcp = "algopack_mcp.__main__:main"` (L32) / `python -m algopack_mcp`; `__main__.py` L39 `server.run(transport=args.transport)`.
- Документированная установка (README L64–73): `uv sync`, `uv run python -m algopack_mcp`.

### D. Транспорт

- `__main__.py` L24–29 `--transport {stdio, streamable-http}`, default **stdio**; `streamable-http` → `http://127.0.0.1:8000/mcp` (README L116). Сервер: `FastMCP(name="moex-algopack", …)` (`server/app.py` L26–31) — API mcp 1.x.
- Логи строго в stderr (`__main__.py` L1–4, L33–37).

### E. Аутентификация и токены

`src/algopack_mcp/config.py` L40–66 `Settings.from_env()` читает **только `os.environ`** (`.env.example` есть, но загрузки `.env` в коде нет — README L78 «только из переменных окружения»):

| Переменная                                                                                                                                                   | Назначение                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------- |
| `MOEX_ALGOPACK_TOKEN`                                                                                                                                        | API-ключ из личного кабинета data.moex.com (рекомендуется)    |
| `MOEX_USERNAME` + `MOEX_PASSWORD`                                                                                                                            | логин/пароль passport.moex.com (аккаунт с подпиской AlgoPack) |
| `ALGOPACK_MCP_CACHE_DIR` (или `CACHE_DIR`)                                                                                                                   | `~/.cache/algopack-mcp`                                       |
| `ALGOPACK_MCP_CACHE_TTL_TODAY`, `_RATE_LIMIT_RPS`, `_RATE_LIMIT_BURST`, `_MAX_RETRIES`, `_BACKOFF_BASE`, `_REQUEST_TIMEOUT`, `_MAX_TABLE_ROWS`, `_LOG_LEVEL` | 300, 3, 3, 3, 0.5, 30, 50, INFO                               |

- Механика (`NOTES.md` L43–52): токен → `moexalgo.session.TOKEN`, base URL переключается на `https://apim.moex.com/iss` + `Authorization: Bearer`; логин/пароль → `moexalgo.session.authorize()` ходит на `passport.moex.com`. В `api.py` L128+ патчится `moexalgo.session.Session` (обход бага 2.5.10 с `AUTH_CERT`).
- 403 без токена → `AuthenticationError` («задайте MOEX_ALGOPACK_TOKEN…», `api.py` L206–207); 403 с токеном → `SubscriptionError` («нет активной подписки AlgoPack», L210–212).
- **Без подписки** (README L84–85): свечи, список инструментов, глоссарий; `compute_derived_metrics` для `realized_volatility`/`amihud_illiquidity` деградирует до публичных свечей с пометкой (README L61–62, `domain/metrics.py` L168/L184/L299 `candles_fallback`).
- Подписка AlgoPack — платная, покупается на data.moex.com (README L77–78 «для физлиц есть недорогой тариф»; цена **не подтверждена**).

### F. Инвентаризация инструментов

Регистрация: `@mcp.tool()` в `src/algopack_mcp/server/tools.py` — **9** инструментов; `@mcp.resource(...)` в `server/resources.py` — 3 ресурса. Динамических списков нет. Все — чтение.

| #   | Инструмент                | Строка | Что даёт                                                                                  | Категория                 | Подписка                                 | R/W |
| --- | ------------------------- | ------ | ----------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------- | --- |
| 1   | `get_tradestats`          | L85    | TradeStats: цены/объёмы/число сделок за 5 мин, buy/sell, дисбаланс агрессора (disb), VWAP | microstructure            | **да**                                   | R   |
| 2   | `get_orderstats`          | L108   | OrderStats: выставленные/снятые заявки, активность котировщиков, спуфинг                  | microstructure (заявки)   | **да**                                   | R   |
| 3   | `get_obstats`             | L130   | OBStats: спреды, ликвидность, глубина, дисбаланс стакана (`imbalance_*`)                  | microstructure (стакан)   | **да**                                   | R   |
| 4   | `get_candles`             | L154   | OHLCV из публичного ISS                                                                   | candles                   | **нет**                                  | R   |
| 5   | `get_futoi`               | L185   | Открытые позиции фьючерсов физлиц/юрлиц (FUTOI)                                           | microstructure (OI)       | **да**                                   | R   |
| 6   | `get_market_snapshot`     | L215   | Срез датасета по всем бумагам рынка за дату (скрининг)                                    | microstructure            | **да** (кроме свечей)                    | R   |
| 7   | `compute_derived_metrics` | L311   | Производные: cancel-to-trade, realized vol, Amihud и др.                                  | microstructure (метрики)  | частично (2 метрики — fallback на свечи) | R   |
| 8   | `screen_anomalies`        | L382   | Топ-N бумаг по z-score метрики                                                            | microstructure (скрининг) | **да**                                   | R   |
| 9   | `list_available_metrics`  | L491   | Машинночитаемый глоссарий датасетов/колонок/метрик                                        | other                     | нет                                      | R   |

Ресурсы: `algopack://about`, `algopack://glossary`, `algopack://tickers/{EQ|FX|FO}` (`resources.py` L55–66). Торговых операций нет.

### G. Windows-совместимость

- Импортов POSIX нет; кэш через `Path.home() / ".cache" / "algopack-mcp"` (`config.py` L22, кроссплатформенно); `pathlib` в `cache.py` L49–50, `mkdir(parents=True)` L83.
- README: примеры с POSIX-путями (`/абсолютный/путь/к/moex-algopack-mcp`, L96/L110); установка через `uv sync`. CI — `ubuntu-latest` (`ci.yml`), Windows в матрице нет. Issues по Windows — нет.
- Требование **uv** (README L66 + бекэнд `uv_build`).

### H. Безопасность

- Хосты: `iss.moex.com` (публичные свечи, датасеты без токена → 403), `apim.moex.com` (с токеном), `passport.moex.com` (логин/пароль) — все внутри `moexalgo`/`api.py`. Внешних хостов, кроме MOEX, нет.
- Учетные данные передаются сторонней библиотеке `moexalgo` (в т.ч. патч её `Session`). Телеметрии/eval/subprocess нет. Только чтение. Сервер «не публикует и не редистрибутирует данные» (README L155–158).

### I. Сопоставление с ТЗ

| Заявлено в ТЗ         | Статус                | Инструменты                                                                                                               |
| --------------------- | --------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Агрегаты торгов       | подтверждено          | `get_tradestats`, `get_market_snapshot`                                                                                   |
| Активность участников | подтверждено частично | `get_orderstats` (поток заявок), `get_futoi` (физ/юр по фьючерсам); по акциям в разрезе типов участников — **не найдено** |
| Микроструктура        | подтверждено          | `get_obstats`, `compute_derived_metrics`                                                                                  |
| Заявки                | подтверждено          | `get_orderstats`                                                                                                          |
| Дисбаланс             | подтверждено          | `disb` (tradestats), `imbalance_*` (obstats)                                                                              |
| Открытый интерес      | подтверждено          | `get_futoi` (только фьючерсы FO)                                                                                          |
| Подписка              | подтверждено          | обязательна для всего, кроме `get_candles`/`list_available_metrics`/ресурсов                                              |

---

## 6. INMozel/tinkoff-trader-mcp

### A. Метаданные

- **Репозиторий переименован**: `pyproject.toml` L38–39 указывает на `mozel-igor/tinkoff-trader-mcp` — `gh api repos/mozel-igor/tinkoff-trader-mcp` → **HTTP 404**. Фактическое имя — `INMozel/tinkoff-trader-mcp` (создан 2026-05-07).
- Описание: «Autonomous trading MCP server for Tinkoff Invest API — analysis, backtest, execution, reports». Python 100 %.
- Лицензия: файл `LICENSE` — текст MIT (Copyright (c) 2026 Hermes de Mozel) **с добавленным абзацем DISCLAIMER** (L23–25), из-за чего GitHub показывает `licenseInfo.key = "other"`. `pyproject.toml` L11 `license = { text = "MIT" }`, L15 классификатор `License :: OSI Approved :: MIT License`.
- Версия `0.1.0`. Тегов нет.
- commit HEAD: `b81105623a47ca9bd2e74b6f31f3c22e70416835`.

### B. Клон

Успешно (`ta-audit-F/tinkoff-trader-mcp`, 20 КБ, 12 исходников).

### C. Runtime и установка

- Python `>=3.10` (`pyproject.toml` L10).
- Зависимости (L21–29): `mcp>=1.0.0`, **`t-tech-investments>=0.1.0`**, `numpy>=1.26`, `pandas>=2.0`, `scipy>=1.11`, `statsmodels>=0.14`, `pydantic>=2.0`. Импорт в коде: `from t_tech.invest import Client` (`client.py` L11).
- Build backend: `hatchling`. `uv.lock` нет, Dockerfile нет. На PyPI **пакета нет** (`pypi.org/pypi/tinkoff-trader-mcp/json` → 404), на npm нет.
- **Блокер установки**: README L21 `pip install tinkoff-trader-mcp` невыполним. Зависимость `t-tech-investments` на PyPI **карантина**: страница PyPI — «This project has been quarantined by PyPI admins. It cannot be installed or modified until a security review is complete» (Project quarantined: Jan 15, 2026). Официальный SDK Т-Банка теперь ставится с отдельного индекса `pip install t-tech-investments --index-url https://opensource.tbank.ru/api/v4/projects/238/packages/pypi/simple` (документация T-Invest, найдено web_search; **на машине не проверялось**).
- Точка входа: `tinkoff-trader-mcp = "tinkoff_trader_mcp.server:main"` (L35).

### D. Транспорт

- Только **stdio**, низкоуровневый API: `from mcp.server import Server`, `from mcp.server.stdio import stdio_server` (`server.py` L9–10), `server.run(r, w, server.create_initialization_options())` (L279–280). Инструменты — статический список `TOOLS: list[Tool]` (L23–146) + `@server.list_tools()` / `@server.call_tool()` (L149, L261).

### E. Аутентификация и токены

| Переменная                            | Назначение                                                                                                       | Файл               |
| ------------------------------------- | ---------------------------------------------------------------------------------------------------------------- | ------------------ |
| `TINKOFF_TOKEN` (или `TINVEST_TOKEN`) | **обязателен**; без него `RuntimeError` при первом вызове (не при старте). README L33: read-only OK для analysis | `client.py` L28–35 |
| `TINKOFF_ACCOUNT_ID`                  | ID реального счёта для portfolio/orders                                                                          | `client.py` L40    |
| `TINKOFF_MODE`                        | `real` / `sandbox` (default `sandbox`)                                                                           | `client.py` L43–44 |
| `TINKOFF_LIVE_TRADING`                | `YES_I_KNOW` — разрешить реальные заявки                                                                         | `trading.py` L14   |

- **`TINKOFF_MODE` фактически не работает**: `is_sandbox()` определена в `client.py` L43–44, но **нигде не вызывается** (grep по `src/` — единственное упоминание). `tinkoff_client()` (L48–50) всегда создаёт `Client(get_token())` без `target=sandbox`. То есть «sandbox» в этом сервере = только dry-run в `place_order`/`cancel_order`, к sandbox-API Т-Инвеста он не обращается.
- Без токена не работает ни один инструмент (даже `list_universe` формально не ходит в API, но сервер стартует; `scan_universe`, `analyze_instrument`, `last_price`, `position_size` требуют `fetch_candles`/`get_last_price` → токен).

### F. Инвентаризация инструментов

`TOOLS` в `server.py` L23–146, диспетчер `_call()` L163–258. Всего **12**, регистрируются все всегда. Аннотаций (`readOnlyHint` и т.п.) нет.

| #   | Инструмент                                                                           | Строка | Что даёт                                                                                         | Категория           | Токен                     | R/W   |
| --- | ------------------------------------------------------------------------------------ | ------ | ------------------------------------------------------------------------------------------------ | ------------------- | ------------------------- | ----- |
| 1   | `get_portfolio`                                                                      | L24    | Позиции, P&L, cash, exposure + markdown-отчёт                                                    | account             | да                        | R     |
| 2   | `get_orders`                                                                         | L29    | Активные заявки                                                                                  | account             | да                        | R     |
| 3   | `get_operations(days=30)`                                                            | L34    | Операции                                                                                         | account             | да                        | R     |
| 4   | `scan_universe(days=365, min_turnover_rub=50e6)`                                     | L42    | Скан 27 ликвидных акций: режим, momentum, RSI, ADX                                               | strategy (скрининг) | да                        | R     |
| 5   | `analyze_instrument(ticker, days=365)`                                               | L53    | Режим, индикаторы, уровни                                                                        | strategy (анализ)   | да                        | R     |
| 6   | `find_pairs(min_corr=0.7, days=365)`                                                 | L65    | Коинтегрированные пары (Engle-Granger)                                                           | strategy (pairs)    | да                        | R     |
| 7   | `backtest_strategy(ticker, strategy, days=730, params)`                              | L76    | Бэктест: momentum_donchian, momentum_atr, mean_reversion_bb, rsi_mr, ma_cross                    | backtest            | да                        | R     |
| 8   | `position_size(ticker, capital, risk_pct=0.01, atr_mult=2)`                          | L90    | ATR-размер позиции, лоты, стоп                                                                   | risk                | да                        | R     |
| 9   | `place_order(ticker, direction, lots, order_type=limit, limit_price?, dry_run=True)` | L104   | Заявка; dry-run по умолчанию, live = env `TINKOFF_LIVE_TRADING=YES_I_KNOW` **и** `dry_run=false` | trading             | да (full-access для live) | **W** |
| 10  | `cancel_order(order_id, dry_run=True)`                                               | L120   | Отмена заявки; dry-run по умолчанию                                                              | trading             | да                        | **W** |
| 11  | `last_price(ticker)`                                                                 | L132   | Последняя цена                                                                                   | quotes              | да                        | R     |
| 12  | `list_universe`                                                                      | L141   | 27 тикеров с секторами (`universe.py` UNIVERSE)                                                  | other               | нет                       | R     |

- Торговые инструменты: `place_order` → `trading.place_order()` (`trading.py` L21–99): `cli.orders.post_order(figi, quantity, price, direction, account_id, order_type)` — **реальные заявки при full-access токене**, без elicitation-подтверждения и без флага регистрации.
- Инструментов котировок/свечей/стакана **нет** — свечи используются только внутри `backtest`/`analyze`.
- Universe — hardcoded 27 FIGI (`universe.py`), обновление `python -m tinkoff_trader_mcp.universe --refresh`.

### G. Windows-совместимость

- Код без POSIX-импортов; `asyncio.run(_run())` (`server.py` L285). `logging.basicConfig` на stdout? — нет, по умолчанию stderr.
- README только POSIX (`export TINKOFF_TOKEN=…`, L33–37); `examples/claude_desktop_config.json` — нейтральный. CI `ubuntu-latest` (`ci.yml`). Issues по Windows — нет (0 issues).
- Главный риск для Windows — не ОС, а **недоступность зависимости** (карантин PyPI).

### H. Безопасность

- Хосты: `https://www.tbank.ru/invest/settings/api/` — только ссылка в сообщении об ошибке (`client.py` L33); gRPC-таргет задаёт `t_tech` SDK (в репозитории не виден — **не подтверждено**).
- Телеметрии/eval/subprocess нет. Ошибки инструментов возвращаются в текст результата (`❌ Error in {name}: {e}`, L273) — могут содержать детали исключений SDK.
- С full-access токеном сервер может выставлять/отменять **реальные** заявки при двух условиях (env + `dry_run=false`). Вывода средств нет. С read-only токеном — только чтение и dry-run.

### I. Сопоставление с ТЗ

| Заявлено в ТЗ        | Статус                                                                                                                                                | Инструменты                                                                                                    |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| Состояние рынка      | подтверждено ограниченно                                                                                                                              | `last_price`, `scan_universe` (27 тикеров), `analyze_instrument`; свечей/стакана/индексов как инструментов нет |
| Стратегии            | подтверждено                                                                                                                                          | 5 стратегий в `backtest_strategy` (`strategies.STRATEGY_REGISTRY`)                                             |
| Бэктестинг           | подтверждено                                                                                                                                          | `backtest_strategy`                                                                                            |
| Размер позиции       | подтверждено                                                                                                                                          | `position_size`                                                                                                |
| Риск                 | подтверждено ограниченно                                                                                                                              | только ATR-размер позиции; портфельного risk-инструмента нет                                                   |
| Парный трейдинг      | подтверждено                                                                                                                                          | `find_pairs`                                                                                                   |
| Сделки (опционально) | подтверждено, **отличается**: инструменты регистрируются всегда; опциональность — через `dry_run`/env. Sandbox из README/env **в коде не реализован** | `place_order`, `cancel_order`                                                                                  |

---

## 7. MCP TypeScript SDK (`@modelcontextprotocol/sdk`)

Данные `npm view` (2026-12-02):

- **`@modelcontextprotocol/sdk@1.32.2`** — dist-tag `latest` (единственный), опубликован 2026-10-23 (`time["1.32.2"]`). Предыдущие: 1.32.1 (2026-10-05), 1.32.0 (2026-10-02), 1.31.0 (2026-09-28), 1.30.1 (2026-09-23).
- `engines.node: ">=18"` → Node 22.22.0 на машине подходит.
- `peerDependencies`: **`zod: "^3.25 || ^4.0"`**, `@cfworker/json-schema: "^4.1.1"` → совместим с zod 4.6.7 проекта. В `dependencies` входит `ajv ^8.17.1` (проекту не конфликтует: у SDK своя ajv; в проекте ajv 8.20.0), `express ^5.2.1`, `hono ^4.11.4`, `jose ^6.1.3`, `eventsource ^3.0.2`, `eventsource-parser`, `zod-to-json-schema ^3.25.1`, `cross-spawn ^7.0.5`.
- Версии 2.x у пакета `@modelcontextprotocol/sdk` **нет** (`npm view … time` не содержит 2.x). **v2 SDK — это отдельные пакеты**: `@modelcontextprotocol/client`, `@modelcontextprotocol/server`, `@modelcontextprotocol/core`, `@modelcontextprotocol/server-legacy` — все **2.4.0** (modified 2026-10-23), `engines.node >=20`, зависимость `zod ^4.2.0` (не peer).

Клиентские транспорты (документация v1: https://ts.sdk.modelcontextprotocol.io/client ; v2: https://ts.sdk.modelcontextprotocol.io/v2/clients/connect ; миграция: https://github.com/modelcontextprotocol/typescript-sdk/blob/main/docs/migration/upgrade-to-v2.md):

- **`StdioClientTransport`** (`@modelcontextprotocol/sdk/client/stdio.js`) — локальный child-процесс: `{ command, args, env, cwd, stderr }`; JSON-RPC через stdin/stdout, `stderr` по умолчанию `'inherit'`. `client.connect(transport)` сам вызывает `start()` и делает initialize. В v2 импорт `@modelcontextprotocol/client/stdio`, добавлен `maxBufferSize` (10 МБ по умолчанию).
- **`StreamableHTTPClientTransport`** (`client/streamableHttp.js`) — удалённые серверы, принимает `URL`; опции `requestInit`, resumability (`onresumptiontoken`).
- **`SSEClientTransport`** (`client/sse.js`) — **deprecated** («legacy HTTP+SSE servers»), рекомендуется как fallback при 4xx от Streamable HTTP. На серверной стороне v2 `SSEServerTransport` **удалён** (frozen-копия в `@modelcontextprotocol/server-legacy/sse`); `WebSocketClientTransport` удалён.
- Все пять серверов используют stdio (два дополнительно streamable-http) → нужен только `StdioClientTransport`.

Пример подключения stdio-сервера с env/cwd (v1, по документации):

```ts
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const transport = new StdioClientTransport({
  command: "npx",                      // или "node", "python", "uv"
  args: ["-y", "t-invest-mcp"],
  env: { TINKOFF_API_TOKEN: process.env.TINKOFF_API_TOKEN! },  // getDefaultEnvironment() не наследует весь env
  cwd: "C:/path/to/server",            // опционально
  stderr: "inherit",
});
const client = new Client({ name: "tradingagents", version: "0.0.0" });
await client.connect(transport);       // initialize handshake
const { tools } = await client.listTools();
const res = await client.callTool({ name: "get_candles", arguments: { … } });
```
Особенности Windows: `StdioClientTransport` использует `cross-spawn` (зависимость SDK), поэтому `.cmd`-обёртки (`npx.cmd`) запускаются корректно; `env` передаётся как есть — для `npx` на Windows команда должна быть `npx` (SDK резолвит через cross-spawn) либо `cmd /c npx …` — **не проверялось на машине**.

**uv на машине нет.** Требуют uv/Python для запуска на Windows:

| Сервер             | Нужен uv?                                       | Пояснение                                                                                                                                                                                                   |
| ------------------ | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| market-mcp         | **да** (по README и бекэнду `uv_build`)         | альтернатива `pip install uv_build` не проверялась; Python 3.12 (на машине 3.14.9 — `requires-python >=3.12` допускает, но `uv.lock` собран под 3.12, `truststore`/`httpx2` wheels под 3.14 не проверялись) |
| t-invest-mcp       | нет                                             | Node ≥22, `npx -y t-invest-mcp`                                                                                                                                                                             |
| ru-finance-mcp     | нет                                             | setuptools, `pip install -e .`; Python ≥3.11                                                                                                                                                                |
| moex-algopack-mcp  | **да** (по README и бекэнду `uv_build`)         | Python ≥3.12                                                                                                                                                                                                |
| tinkoff-trader-mcp | нет (hatchling), **но зависимость в карантине** | установка из PyPI невозможна без внешнего индекса T-Банка                                                                                                                                                   |

Влияние на Этап 3: для двух Python-серверов с `uv_build` либо ставим uv (`pip install uv` / `winget install astral-sh.uv`), либо проверяем pip-сборку с `uv_build`; для tinkoff-trader-mcp — отдельное решение по индексу T-Банка (вне правил этого аудита).

---

## 8. Расхождения с ТЗ

| Пункт ТЗ                                   | Расхождение                                                                                     | Где                                      |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------- | ---------------------------------------- |
| market-mcp: «брокерские данные»            | Доступны только при `ENABLE_PORTFOLIO=true` и токене; по умолчанию 7 инструментов               | `server.py` L50–51                       |
| market-mcp: параметры периода `from`/`to`  | Фактически `date_from`/`date_to`                                                                | README L57, `tools/market.py`            |
| t-invest-mcp: «опционально счёт»           | Инструменты счёта регистрируются всегда; без токена сервер не стартует вообще                   | `index.ts` L24–27, L31–35                |
| t-invest-mcp: свечи/архивы                 | `get_history_archive_years`/`download_history_archive` имеют открытый баг (zstd, issues #1/#2)  | GitHub issues                            |
| ru-finance-mcp: —                          | Лицензия отсутствует (юридическое ограничение на использование кода)                            | `gh repo view --json licenseInfo` → null |
| moex-algopack-mcp: «активность участников» | Только поток заявок и FUTOI (физ/юр по фьючерсам); по акциям в разрезе участников — нет         | `tools.py`                               |
| tinkoff-trader-mcp: «состояние рынка»      | Нет инструментов свечей/стакана/индексов; только `last_price` и анализ 27 тикеров               | `server.py` TOOLS                        |
| tinkoff-trader-mcp: «риск»                 | Только `position_size` (ATR); портфельного риска нет                                            | `server.py` L90                          |
| tinkoff-trader-mcp: sandbox                | `TINKOFF_MODE=sandbox` объявлен в README, но в коде не используется — sandbox-API не вызывается | `client.py` L43–50                       |
| tinkoff-trader-mcp: «опционально сделки»   | `place_order`/`cancel_order` регистрируются всегда; защита — `dry_run` + env, без elicitation   | `server.py` L104–131                     |
| tinkoff-trader-mcp: установка              | `pip install tinkoff-trader-mcp` из README не работает (нет на PyPI, зависимость в карантине)   | `pyproject.toml` L23, pypi.org           |
| tinkoff-trader-mcp: URL репозитория        | pyproject указывает на старое имя `mozel-igor/…` (404)                                          | `pyproject.toml` L38–39                  |

---

## 9. Главные выводы и рекомендации по порядку подключения (без проектирования)

1. **Все пять серверов живы** (не архивированы, public), но три из пяти (market-mcp, moex-algopack-mcp, tinkoff-trader-mcp) не публиковались с мая–сентября 2026; мелкие репозитории (0–3 ★). Только t-invest-mcp имеет релизные теги и публикуется в реестр (npm).
2. **Только t-invest-mcp ставится без Python/uv**: `npx -y t-invest-mcp` (Node ≥22, Apache-2.0). Он же покрывает максимум пунктов ТЗ (котировки, свечи, стакан, фундаментал, дивиденды, прогнозы, счёт, sandbox) и имеет проработанную модель безопасности (read-only по умолчанию, elicitation, fail-closed sandbox). Но **токен обязателен**, без него сервер не стартует.
3. **ru-finance-mcp — единственный полностью без токена и подписки**, 22 инструмента (ЦБ, макро, MOEX, аналитика), pip-installable. Минусы: **нет лицензии** (нельзя легально переиспользовать код без разрешения автора — но как внешний локальный сервер это вопрос к политике проекта), данные с задержкой ~15 мин, нет инструментов счёта.
4. **market-mcp** — лучший кандидат на «MOEX без токена» (котировки/свечи/скринер/индексы/купоны через ISS) с опциональным read-only токеном Т-Инвеста для стакана/дивидендов/портфеля; код принудительно read-only, README ориентирован на Windows. Требует Python 3.12 + uv (бекэнд `uv_build`) и `mcp` SDK 2.x.
5. **moex-algopack-mcp** без платной подписки AlgoPack даёт только `get_candles`, `list_available_metrics` и ресурсы — остальные 6 инструментов возвращают `SubscriptionError`. Требует Python 3.12 + uv, `moexalgo`, `pyarrow`. Подключать только при наличии подписки.
6. **tinkoff-trader-mcp — не рекомендую к подключению на данном этапе**: пакет и его зависимость `t-tech-investments` недоступны на PyPI (карантин с 2026-01-15), README-инструкция по установке не работает; торговые инструменты регистрируются всегда без elicitation; заявленный sandbox не реализован; вселенная — 27 тикеров. Лицензия MIT с дисклеймером (GitHub показывает «Other»).
7. **Транспорт**: все пять — stdio по умолчанию; ru-finance-mcp и moex-algopack-mcp дополнительно streamable-http. Для интеграции достаточно `StdioClientTransport`; HTTP-транспорты не нужны.
8. **MCP TS SDK**: `@modelcontextprotocol/sdk@1.32.2` совместим с Node 22 и zod 4 (`peerDependencies zod ^3.25 || ^4.0`); SSE-клиент deprecated, серверный SSE в v2 удалён. v2 SDK — отдельные пакеты `@modelcontextprotocol/client|server|core@2.4.0` (Node ≥20, zod 4). Для Этапа 2–3 достаточно v1.
9. **Токены**: T-Invest — везде достаточно токена «только чтение» для чтения; для `place_order` в t-invest-mcp нужен full-access (и он явно включается флагом), в tinkoff-trader-mcp — full-access + env. AlgoPack — отдельная подписка MOEX (data.moex.com). MOEX ISS и cbr.ru — без токенов.
10. **Порядок подключения** (по соотношению «покрытие ТЗ / затраты на запуск»): ① **t-invest-mcp** (npx, максимальное покрытие, нужен только read-only токен) → ② **ru-finance-mcp** (без токена, ЦБ/макро, pip) → ③ **market-mcp** (MOEX без токена + read-only портфель; нужен uv) → ④ **moex-algopack-mcp** (только если куплена подписка AlgoPack) → ⑤ **tinkoff-trader-mcp** — отложить до решения проблемы зависимости и лицензии/безопасности.

---

## 10. Не подтверждено

- **Фактическое обнаружение инструментов через MCP** (`tools/list`): серверы не запускались — список инструментов получен **только из исходного кода** (декораторы/`registerTool`/список `TOOLS`). Регистрационные имена считаны из кода; фактический ответ `tools/list` может отличаться (например, FastMCP добавляет суффиксы при коллизиях — здесь коллизий не видно).
- **Работоспособность на Windows**: не проверялась установка/запуск ни одного сервера. Для `uv_build`-серверов — не проверено, соберётся ли `pip install` с бекэндом `uv_build` без полного uv; наличие wheels под Python 3.14 для `aiohttp` (ru-finance-mcp через `moex`), `pyarrow`, `orjson` (algopack), `truststore`/`httpx2` (market-mcp) — не проверялось.
- **`@tinkoff/invest-js`**: наличие нативного шага сборки из-за `node-pre-gyp ^0.17.0` в dependencies — не проверялось; gRPC-хосты, которые SDK вызывает, в репозитории t-invest-mcp не видны.
- **t-tech-investments**: причина и срок карантина PyPI, работоспособность индекса `opensource.tbank.ru` — не проверялось (найдено через web_search).
- **Стоимость подписки AlgoPack** и наличие «недорогого тарифа для физлиц» — со слов README, не проверялось.
- **Задержка данных ISS** (15 минут) и требования T-Invest к токенам (read-only/full-access/sandbox) — со слов README серверов, документация T-Invest API не сверялась.
- **Лицензия ru-finance-mcp**: подтверждено только отсутствие файла/поля; возможно, лицензия объявлена в другом месте (коммит, ветка) — не найдено.
- **Ссылка `mozel-igor/tinkoff-trader-mcp` → `INMozel/tinkoff-trader-mcp`**: перенаправление подтверждено косвенно (404 старого имени, pyproject с прежним URL, совпадение названия/описания); официального rename-редиректа GitHub не зафиксировано.
- **Телеметрия**: проверено отсутствие явных вызовов в коде (`grep telemetry|sentry|posthog|analytics|eval|exec|subprocess` — 0 в `src/`), но поведение транзитивных зависимостей (`moexalgo`, `@tinkoff/invest-js`, `t_tech`) не анализировалось.
- **Число инструментов t-invest-mcp**: 25 по коду (20 + 2 + 3), совпадает с `AGENTS.md` L25–26; фактический `tools/list` не выполнялся.
