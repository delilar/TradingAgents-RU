# 04. Windows-совместимость upstream (статический аудит)

- Репозиторий: `C:\Users\delil\TradingAgents`, commit `121265d18d467ac717f7af99cb0d669c15d2e73c` (main, v1.0.1, 2026-11-25).
- Только статический анализ (код, `git ls-files --eol`, `package-lock.json`, `node_modules/*/package.json`). Код не менялся, ничего не запускалось.
- Серьёзность: **блокер** (не работает / невозможно установить) · **существенно** (работает с дефектом или в части сценариев) · **несущественно** (косметика / защита) · **нет** (совместимо).
- Машина аудита: Windows 11 x64, git 2.56.1, `core.autocrlf=true`, `.gitattributes` отсутствует.
- **Сверка с фактическим прогоном (05-tests-ci.md):** утверждение §1.7 и §2.1 о падении `sh scripts/*.sh` на CRLF **опровергнуто** — под Git Bash CRLF-скрипт выполняется (05 §4, F4); `npm run lint` на CRLF-checkout **подтверждён** красным — 194 диагностики `format`, все только концы строк (05 §4, F1); `npm run compile` нативно на Windows **работает** — `dist-bin/tradingagents.exe` проходит smoke с изолированным `$HOME` (05 §3, шаги 09 и 12); `npm audit` — 1 critical, `cross-spawn@7.0.6` через `@modelcontextprotocol/sdk` ← `yahoo-finance2` (05 §4, F2).

## 1. Сводка

| Категория | блокер | существенно | несущественно |
|---|---|---|---|
| Дистрибуция и установка (`curl\|sh`, npm, релизы) | 4 | 1 | 1 |
| Самообновление | 2 | 1 | 1 |
| Сборка из исходников (`bun compile`, `runtime.ts`, CRLF в checkout) | 1 | 2 | 1 |
| Дочерние процессы (`npm`, `clip`, `tar`) | 0 | 3 | 0 |
| Терминал / тема | 0 | 1 | 3 |
| Файловая система (hard-link lock, `/proc`) | 0 | 1 (условно) | 2 |
| Сеть (прокси) | 0 | 1 | 0 |
| Пути, кодировки, сигналы, env, нативные зависимости | 0 | 0 | 1 |

Главное:

1. **Windows намеренно не поддерживается как платформа дистрибуции.** `releaseAsset()` знает только `linux`/`darwin` (src/cli/updates.ts:38), установщик — только `Linux`/`Darwin` (scripts/install.sh:43-47), npm-пакет генерируется с `"os": ["darwin","linux"]` (scripts/npm-packages.ts:97), лаунчер отказывает на `win32-*` (scripts/npm/launcher.js:10,19-21), CI собирает и тестирует только linux/macos (.github/workflows/release.yml:52,102-105; build.yml:23). В README и docs слово «Windows» не встречается (grep — 0).
2. **Самообновление в текущем виде на Windows не сработает:** `fs.rename(partial, target)` поверх работающего exe (src/cli/self-update.ts:141) даёт `EPERM`/`EBUSY`; проверка `--version` запускает файл без расширения `.exe` (self-update.ts:121,139); запуск `npm` через `spawn` без shell (src/cli/update-prompt.ts:51,70) — `ENOENT` (`npm` = `npm.cmd`).
3. **Сам TS-код почти нейтрален к платформе:** нет `sh -c`, `shell: true`, `exec/execSync`, `Bun.$/Bun.spawn/Bun.which`, `/dev/null`, `umask`, `symlink` (grep по src и scripts — 0, кроме комментариев/сообщений). Все 4 вызова `child_process` в src — `spawnSync("clip")`, `execFile` для проверки скачанного бинарника, `spawn` для `npm` и `spawnSync("tar")` в CI-скрипте.
4. **Пути и домашний каталог кроссплатформенны:** `os.homedir()` + `path.join` (src/config/paths.ts:43,48), `TRADINGAGENTS_HOME` обязан быть абсолютным (paths.ts:37-44), `~` раскрывается с учётом `\\` (src/cli/commands.ts:251), `path.sep` учитывается (self-update.ts:46; src/agents/skill-dir.ts:31,47). Единственный хардкод `/` — косметический `homePath` (src/cli/output.ts:28).
5. **Нативных модулей нет:** единственный `hasInstallScript` в lockfile — `bun`, чей postinstall поддерживает `win32/x64` (node_modules/bun/install.js:357-361,519-521) и ставит `@oven/bun-windows-x64` (package-lock.json:661-674). `node-gyp`/`fsevents`/`.node`/`prebuild` — 0 вхождений. `pdfkit` и `yahoo-finance2` — чистый JS.
6. **Уже сделано под Windows:** `clip` для буфера обмена (src/cli/clipboard.ts:50), POSIX-гейты для mode-проверок (src/store/private-file.ts:19,42-45,56-64; src/store/log.ts:17,87,88,101), нормализация CRLF в Markdown-парсерах (src/agents/agent-file.ts:55; src/agents/skill-file.ts:90; src/cli/line-editor.ts:105), Enter как `\r` или `\n` и Backspace как `\b` или `\x7f` (src/cli/secret.ts:57,62). Единственный коммит с `win32` в src/scripts — `da95d50 release: TradingAgents 1.0.0` (сам TS-реврайт); остальные 6 коммитов `git log -S'win32'` — старая Python-версия (prompt_toolkit, pyproject, uv.lock).
7. **CRLF в рабочей копии:** 233 текстовых файла `i/lf w/crlf` (в т.ч. `scripts/install.sh`, `scripts/smoke.sh`, `scripts/npm/launcher.js`, `package.json`) — из-за `autocrlf=true` без `.gitattributes`. Для JS/TS/JSON безвредно; любой `sh scripts/*.sh` из такого checkout падает на `set -e…\r`.
8. **Прокси не учитываются:** `HTTPS_PROXY`/`HTTP_PROXY`/`NODE_USE_ENV_PROXY`/`ProxyAgent`/`undici` — 0 вхождений в src; везде глобальный `fetch` без dispatcher.
9. **Тема:** детекция цвета только по `NO_COLOR`/`TERM`/`COLORTERM` (src/cli/theme.ts:48-54); в Windows Terminal / PowerShell / cmd эти переменные обычно не заданы → всегда 16 цветов и акцент `"green"` вместо truecolor; `FORCE_COLOR` темой игнорируется.
10. **Login ChatGPT платформонезависим:** браузер не открывается (URL печатается в терминал, src/models/chatgpt-auth.ts:283-285), callback-сервер на `127.0.0.1:1455` с fallback на свободный порт (chatgpt-auth.ts:29,303,306), токен — в файле `~/.tauric/tradingagents/chatgpt-auth.json` (paths.ts:18,74), не в keychain.

## 2. shell-скрипты

### 2.1 `scripts/install.sh` (110 строк) — что делает

`set -euf; umask 022` (15-16) → проверка аргумента-версии (24-33) → `https://` или `file://` (35-38) → отказ от root (41) → `uname -s`/`uname -m` → `<os>-<arch>` (43-52) → отказ musl через `ldd` (53-55) → `curl`, `sha256sum|shasum` (58-65) → каталог `$HOME/.local/bin` или `TRADINGAGENTS_INSTALL_DIR` (67-73) → `mktemp -d`, trap (74-79) → `fetch` через `curl -q --proto '=https,file'` (83-90) → сверка SHA256SUMS (93-96) → `cp` + `chmod 755` во временный `.tradingagents.$$`, запуск `--version` (99-103) → `mv -f` на место (104) → подсказка про `PATH` (107-110). Bash-измов нет — это POSIX `sh`.

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| install.sh:1 | `#!/bin/sh` | В cmd/PowerShell shebang не работает, интерпретатора `sh` нет (есть только в Git Bash/MSYS2) | блокер | PowerShell-скрипт `install.ps1` или установка через npm |
| install.sh:15-16 | `set -euf` / `umask 022` | В рабочей копии файл CRLF (`git ls-files --eol`: `i/lf w/crlf`) → `sh` читает `set -euf\r` и падает до любых проверок | блокер (из checkout) | `.gitattributes`: `*.sh text eol=lf` |
| install.sh:41 | `id -u` | В Git Bash есть; вне MSYS — нет | несущественно | — |
| install.sh:43-47 | `case $(uname -s)` → `Linux\|Darwin`, иначе `fail` | На Windows (`MINGW64_NT-…`, `MSYS_NT-…`) — отказ «not supported»; намеренно | блокер | ветка `MINGW*`\|`MSYS*`\|`CYGWIN*` → `os=windows` + asset `tradingagents-windows-x64.exe` |
| install.sh:53-55 | `ldd --version \| grep -qi musl` | только для `os=linux` | нет | — |
| install.sh:58-65 | `curl`, `sha256sum` или `shasum` | `curl.exe` есть в Windows ≥ 10 1803; `sha256sum` вне MSYS отсутствует (наличие в Git Bash не подтверждено) | существенно | `certutil -hashfile <file> SHA256` / PowerShell `Get-FileHash` |
| install.sh:67-73 | `$HOME/.local/bin` | В Git Bash `HOME` задан; в cmd/PowerShell — нет → «HOME is not set» (если не задан `TRADINGAGENTS_INSTALL_DIR`) | существенно | `%LOCALAPPDATA%\Programs\tradingagents` или `%USERPROFILE%\.local\bin` |
| install.sh:74-79 | `mktemp -d`, `$$`, `trap … EXIT/INT/TERM` | POSIX; в cmd аналогов нет | существенно | `New-Item` во `%TEMP%`, `try/finally` |
| install.sh:83-87 | `curl -q --fail --silent --show-error --location --proto '=https,file' --proto-redir '=https' --connect-timeout 20 --max-time 600` | `curl.exe` поддерживает эти флаги | нет | — |
| install.sh:99-104 | `mkdir -p`, `cp`, `chmod 755`, `"$partial" --version`, `mv -f` | Скачанный файл — Linux/macOS-бинарник, на Windows не запускается (102) → отказ «does not start on this system»; `chmod` в MSYS почти no-op; `mv -f` поверх работающего exe невозможен | блокер | запуск `tradingagents-windows-x64.exe --version` без `chmod` |
| install.sh:107-110 | `case :$PATH:` с `:`-разделителем, `export PATH="…:$PATH"` | `PATH` в Windows разделён `;`; подсказка всегда предлагает bash-синтаксис | несущественно | `%PATH%` / `setx` |

Итог: `curl -fsSL … \| sh` на Windows нативно невозможен (нет `sh`), а в Git Bash завершается отказом на `uname -s`, и даже при обходе — на запуске чужого бинарника. Публикуемый с tauric.ai скрипт — тот же файл (release.yml:56 копирует `scripts/install.sh`).

### 2.2 `scripts/smoke.sh` (67 строк)

Проверяет собранный бинарник в CI: нет `_debugStack` (16), `--version`/`--help` (21-22), поднимает stub-сервер `node -e '…' &` (26-40), `trap 'kill "$stub"' EXIT` (41), ждёт файл с портом (42), запускает `-p` с `TRADINGAGENTS_HOME`/`TRADINGAGENTS_BASE_URL`/… (43-44), проверяет `.env`/`bunfig.toml` не читаются (53-66).

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| smoke.sh:1,11-14 | `#!/bin/sh`, `set -eu`, `$(cd "$(dirname "$1")" && pwd)/$(basename "$1")` | нужен `sh`; CRLF в checkout → падает на `set -eu\r` | блокер (как CI-шаг на Windows); несущественно для пользователей | порт на `scripts/smoke.ts` (node) |
| smoke.sh:16,21-22 | `grep -aq _debugStack "$bin"`, `"$bin" --version \| grep -qE` | `grep` вне MSYS отсутствует | существенно | `node:fs` + `RegExp` |
| smoke.sh:26-41 | `node -e '…' &`, `$!`, `trap 'kill'` | одинарные кавычки несовместимы с cmd; `$!`/`trap` — POSIX | существенно | `child_process.spawn` + `server.close()` в `finally` |
| smoke.sh:42-44 | `sleep 1`, `$(cat "$scratch/port")`, `VAR=… "$bin" -p …` | префиксные env-присваивания — POSIX | существенно | `spawn(…, { env: { …process.env, …} })` |
| smoke.sh:53-66 | `cd`, перенаправления `>`, `case "$out" in "Sync is not set"*)` | POSIX | нет (в `sh`) | — |

### 2.3 CRLF (autocrlf=true без `.gitattributes`)

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| `.gitattributes` | отсутствует (`ls` → not found; `git ls-files \| grep gitattributes` → пусто) | все текстовые файлы в рабочей копии CRLF: `git ls-files --eol \| grep -c w/crlf` = 233 | существенно (для `.sh`) / нет (для JS/TS/JSON) | `.gitattributes`: `* text=auto`, `*.sh text eol=lf` |
| scripts/install.sh, scripts/smoke.sh, scripts/npm/launcher.js, package.json | `i/lf w/crlf attr/` | `sh`/`bash` падают на `\r`; `node launcher.js` и `tsc` CRLF переносят без ошибок | см. выше | — |
| licenses/OFL-EncodeSansExpanded.txt | `i/crlf w/crlf` (закоммичен с CRLF) | копируется в npm-пакеты как есть (npm-packages.ts:53-56) | нет | — |
| biome.json:21-24 | `formatter` без `lineEnding` | по умолчанию Biome ожидает `lf` → на CRLF-checkout `npm run lint` вероятно покажет формат-расхождения по всем файлам (запуск не выполнялся — не подтверждено) | несущественно (dev) | задать `lineEnding` или добавить `.gitattributes` |

## 3. Bash / child_process в TS

Grep по `src` и `scripts` (`*.ts`, `*.tsx`, `*.js`): `sh -c` — 0; `bash` — 0; `exec(`/`execSync` — 0 (все совпадения — `RegExp.prototype.exec`); `shell: true` — 0; `Bun.$`/`Bun.spawn`/`Bun.which` — 0; `/dev/null` — 0; `umask` — только комментарий self-update.ts:231; `symlink` — только сообщения об ошибках (src/config/settings.ts:511; src/contracts/messages.ts:687) и `lstat`-проверки.

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/clipboard.ts:8,50,58-65 | `spawnSync("clip", [], { input: text, stdio: ["pipe","ignore","ignore"], timeout })` | `clip.exe` читает stdin в кодовой странице консоли (по умолчанию CP866/CP1251), а Node пишет UTF-8 → кириллица в буфере искажается (статическое заключение; динамика не проверялась) | существенно (кириллица) | UTF-16LE с BOM через `iconv`-подобную конвертацию, либо `powershell -NoProfile -Command Set-Clipboard`, либо `chcp 65001` перед запуском |
| src/cli/clipboard.ts:47-53 | инструменты `tmux`, `pbcopy`, `wl-copy`, `xclip`, `clip.exe` (WSL) | выбор по env/платформе; на `win32` — только `clip` | нет | — |
| src/cli/self-update.ts:12,237-243 | `execFile(file, ["--version"], { timeout })` без shell | запускает `.tradingagents.<pid>` без `.exe` (self-update.ts:121); `CreateProcess` через libuv с полным путём может запустить PE без расширения — не подтверждено; `.cmd`/`.bat` так запускать нельзя | существенно | расширение `.exe` на `win32` (`process.platform === "win32" ? ".exe" : ""`) |
| src/cli/update-prompt.ts:9,51-52,68-73 | `way.command.split(" ")` → `["npm","i","-g","@tauric/tradingagents"]`; `spawn(file, args, { stdio: "inherit" })` без shell | на Windows `npm` — это `npm.cmd`; `spawn` без shell не разрешает `.cmd` → `ENOENT` (а Node ≥ 22 с фиксом CVE-2024-27980 даёт `EINVAL` для `.cmd` без `shell: true`) | существенно (после появления Windows-сборки в npm) | `spawn(process.execPath, [npmCli, "i", "-g", …])` или `shell: true` с фиксированной командой без пользовательских частей |
| scripts/npm/launcher.js:6,37 | `spawn(executable, argv, { stdio: "inherit" })` | сам по себе совместим, но launcher отказывает на `win32-*` (launcher.js:10,19-21) | блокер (по дизайну) | добавить `windows-x64`/`windows-arm64` в `TARGETS` и пакет `@tauric/tradingagents-windows-x64` |
| scripts/runtime.ts:9,54-56 | `spawnSync("tar", ["-xzf", archive, "-C", into, "package/bin/bun"])`, путь `package/bin/bun` | в Windows-пакете бинарник — `package/bin/bun.exe` (package-lock.json:1288), путь не совпадёт; `tar.exe` в Windows ≥ 10 есть (bsdtar), но `PACKAGES` (runtime.ts:16-21) не знает `bun-windows-x64` → кросс-компиляция под Windows невозможна | существенно (для кросс-сборки) | добавить `"bun-windows-x64": "@oven/bun-windows-x64"` и суффикс `.exe` по целевой ОС |
| scripts/npm-packages.ts:64,85 | `chmodSync(…, 0o755)` | CI-скрипт под ubuntu; на Windows меняет только read-only бит | нет | — |
| src/cli/self-update.ts:178-186; src/store/lock.ts:150-154 | `process.kill(pid, 0)` | Node поддерживает сигнал `0` на Windows (проверка существования) | нет | — |
| src/cli/self-update.ts:232 | `fs.chmod(path, 0o755)` без POSIX-гейта | на Windows no-op (кроме read-only бита) | нет | — |
| scripts/npm/launcher.js:50 | `process.kill(process.pid, signal)` (`SIGHUP`/`SIGTERM`) | Node на Windows эмулирует эти сигналы | нет | — |
| src/cli/main.tsx:1; scripts/npm/launcher.js:1 | `#!/usr/bin/env node` | npm создаёт `.cmd`-шим; в Git Bash шим — `sh`-скрипт | нет | — |
| scripts/npm-packages.ts:21 | `import.meta.dirname` | Node ≥ 20.11 | нет | — |

Долгоживущие дочерние процессы: `detached`, `tree-kill`, `process.on("exit")` — 0 вхождений. Все дочерние либо синхронны с `timeout` (clipboard), либо с `timeout` + `SIGTERM` (execFile), либо ждут `exit` (spawn inherit). Callback-сервер login закрывается в `finish` (chatgpt-auth.ts:237-248). По коду ничего не должно «висеть».

## 4. Переменные окружения

Все переменные, читаемые в src (grep `env\.[A-Z_]{3,}`): `TERM`, `TMUX`, `NO_COLOR`, `COLORTERM`, `WSL_DISTRO_NAME`, `WAYLAND_DISPLAY`, `VTE_VERSION`, `TERM_PROGRAM`, `STY`, `SSH_TTY`, `SSH_CONNECTION`, `LC_CTYPE`, `LC_ALL`, `LANG`, `DISPLAY`, `COLORFGBG` + `TRADINGAGENTS_*` (src/config/env.ts:15-24) и `*_API_KEY` (env.ts:27-34).

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/config/paths.ts:8,37-44; src/cli/commands.ts:7,251; src/cli/output.ts:7,27 | `os.homedir()`, `TRADINGAGENTS_HOME` (обязан быть абсолютным) | `homedir()` = `%USERPROFILE%`; `process.env.HOME` нигде не читается (0 вхождений) | нет | — |
| — | `XDG_*`, `APPDATA`, `LOCALAPPDATA` | 0 вхождений; данные лежат в `%USERPROFILE%\.tauric\tradingagents` (paths.ts:43), а не в `%APPDATA%` | несущественно (не конвенция Windows, но работает) | при желании `%APPDATA%\tauric\tradingagents` на `win32` |
| — | `TMPDIR`/`TEMP`, `os.tmpdir()` | в src не используются (только в node_modules/bun/install.js:142) | нет | — |
| scripts/install.sh:107-110 | `PATH` через `:` | в Windows `;` | несущественно | — |
| src/cli/theme.ts:48-54 | `NO_COLOR`, `TERM === "dumb"`, `COLORTERM === "truecolor"\|"24bit"`, `/256/.test(TERM)` | в Windows Terminal / PowerShell / cmd `TERM` и `COLORTERM` обычно не заданы → `"16"`; `FORCE_COLOR` (chalk/Ink) темой не учитывается → акцент `"green"` вместо `#14c290` (theme.ts:39) | существенно (вид) | учитывать `WT_SESSION`, `TERM_PROGRAM=vscode`, `FORCE_COLOR=1/2/3` (как `supports-color`) |
| src/cli/theme.ts:42-43 | `unicode` по `LC_ALL`/`LC_CTYPE`/`LANG` | на Windows не заданы → `locale === ""` → `unicode = true` | нет | — |
| src/cli/theme.ts:57-62 | фон по `COLORFGBG` | на Windows не задан → `"unknown"` | несущественно | — |
| src/cli/clipboard.ts:32-34,48,89 | `TMUX`, `STY`, `TERM`, `SSH_CONNECTION`/`SSH_TTY`, `TERM_PROGRAM`, `VTE_VERSION` | в Windows не заданы → локальный путь → `clip` | нет | — |
| — | `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `NODE_USE_ENV_PROXY` | 0 вхождений в src; `fetch` везде глобальный, без `dispatcher`/`ProxyAgent` | существенно (сети с прокси) | документировать `NODE_USE_ENV_PROXY=1` (Node ≥ 24) либо передавать `fetch`-обёртку с прокси в AI SDK/`openapi-fetch` |
| src/config/env.ts:27-34 | `OPENAI_API_KEY`, `GEMINI_API_KEY`… | имена env на Windows нечувствительны к регистру; Node нормализует | нет | — |

## 5. Пути

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/output.ts:28 | `path.startsWith(\`${home}/\`)` — хардкод `/` | пути от `path.join` содержат `\`, поэтому `~` в сообщениях (`cli.keyStored`, `setup.signedInAs`) на Windows не подставляется | несущественно | `` `${home}${sep}` `` |
| src/config/paths.ts:43,48,72-81 | `join(homedir(), ".tauric", APP_NAME)`, `join(home, …)` | кроссплатформенно; каталог `.tauric` на Windows — обычное имя | нет | — |
| src/cli/commands.ts:251 | `resolve(path === "~" ? homedir() : path.replace(/^~(?=[/\\])/, homedir()))` | учтён `\\` | нет | — |
| src/cli/self-update.ts:46,50-55 | `NPM_PLATFORM_DIR` через `sep`; `MANAGED` = `node_modules`, `Cellar`, `homebrew`, `linuxbrew`, `nix/store` | пути scoop/chocolatey/winget (`\scoop\`, `\ProgramData\chocolatey\`, `\WinGet\`) не распознаны как «управляемые пакетным менеджером» → будет предложено `self`-обновление вместо отказа | несущественно | добавить Windows-пути в `MANAGED` |
| src/agents/skill-dir.ts:31,47 | `normalize(file).split(sep).join("/")` | кроссплатформенно | нет | — |
| src/store/lock.ts:161-166 | `` readFile(`/proc/${pid}/stat`) `` | на Windows путь превращается в `C:\proc\<pid>\stat` → `ENOENT` → `{}` (try/catch) → время старта процесса неизвестно, защита от повторного использования PID слабее | несущественно | `process.memoryUsage`-независимый способ: `wmic`/`Get-Process StartTime` — или оставить как есть |
| src/cli/self-update.ts:121; scripts/install.sh:75 | `.tradingagents.<pid>` (без расширения) | запускается через `execFile` (см. §3) | существенно | `.exe` на `win32` |
| src/cli/updates.ts:40; scripts/install.sh:56; scripts/npm-packages.ts:59-63 | имя asset `tradingagents-<os>-<arch>`, в npm-пакете `bin/tradingagents` | на Windows исполняемому файлу нужен `.exe`; npm создаст `tradingagents.cmd`, ссылающийся на `bin/tradingagents` без `.exe` → `spawn` без shell не запустит | существенно | `tradingagents-windows-x64.exe`, в пакете `bin/tradingagents.exe` |
| src/config/paths.ts:14-31 | имена файлов (`config.json`, `sessions`, `memory`, …) | нет конфликтов регистра | нет | — |
| — | `file://` | только install.sh:36 (проверка схемы URL) | нет | — |
| — | кавычки в командах, пробелы, кириллица в `%USERPROFILE%` | все `spawn`/`execFile` без shell (Node сам экранирует аргументы); `install.sh` всюду квотирует; `homedir()` с кириллицей → Unicode API | нет | — |
| — | case-insensitive FS (`SKILL.md` vs `skill.md`, имена агентов из имён файлов — src/agents/catalog.ts) | детально не проверялось | не проверено | — |

## 6. Кодировки

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/agents/agent-file.ts:55; src/agents/skill-file.ts:90; src/cli/line-editor.ts:105 | `text.replace(/\r\n/g, "\n")`, `/\r\n?/g` | CRLF в пользовательских `.md` обрабатывается | нет | — |
| src/agents/skill-file.ts:13,112 | `yaml` `parse()` (frontmatter) | YAML-парсер переносит CRLF | нет | — |
| src/config/history.ts:22; src/store/log.ts:34-37,57 | `split("\n")` + `JSON.parse(line)` | файлы пишет само приложение (`\n`); `JSON.parse` терпит хвостовой `\r` | нет | — |
| — | BOM (`\uFEFF`) | обработок нет (grep — 0); `config.json`/`credentials.json`, сохранённые Блокнотом/`Out-File` с BOM, упадут в `JSON.parse` (src/store/private-file.ts:46 → callers) | несущественно | `text.replace(/^\uFEFF/, "")` при чтении |
| — | `os.EOL` | 0 вхождений; везде `"\n"` (log.ts:103,117; history.ts:40; writeAtomic пишет как есть) | нет | — |
| src/cli/report/pdf.ts:14,149-151 | `fonts.generated.json` (base64) → `Buffer.from(…, "base64")` → `doc.registerFont` | бинарные данные, кодировка не участвует; `pdfkit` чистый JS | нет | — |
| scripts/npm-packages.ts:51,55 | `readFileSync(…)` без `utf8` (LICENSE, тексты лицензий) → `Buffer` → `writeFileSync` | копия байт в байт | нет | — |
| src/cli/secret.ts:71,110; src/cli/updates.ts:215; src/store/lock.ts:127; src/store/private-file.ts:46; src/store/log.ts:34,55; scripts/runtime.ts:44 | `setEncoding("utf8")` / `readFile(…, "utf8")` | TTY-ввод в Node на Windows читается через Unicode API → UTF-8; вывод в консоль — `WriteConsoleW` | нет | — |
| src/cli/output.ts:13,17 | `process.stdout.write(printable(text))` (UTF-8 строки) | при перенаправлении в файл — UTF-8 байты | нет | — |

## 7. Сигналы

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/main.tsx:362-368,378-379 | headless: `process.on("SIGINT"/"SIGTERM", stop)`, второй сигнал → `process.exit(143\|130)` | Ctrl+C → `SIGINT` работает; `SIGTERM` на Windows доставляется только через `process.kill` из другого Node-процесса (`taskkill` без `/F` шлёт `WM_CLOSE`, не сигнал) | нет | — |
| src/cli/main.tsx:206-208,235; 434-436,454 | setup: `process.on("SIGINT", () => ui.cancel())` | то же | нет | — |
| src/cli/main.tsx:404-406,410; src/cli/interactive.tsx:192 | TUI: `exitOnCtrlC: false`, `SIGINT` → `controls.interrupt`; Ctrl+C как ввод через Ink `useInput` (src/cli/ChatApp.tsx:838 `key.ctrl && character === "c"`) | кроссплатформенно | нет | — |
| src/cli/secret.ts:57-62,70 | raw mode: `\r`/`\n` → Enter, `\u0003` → отмена, `\u0004` → конец, `\b`/`\u007f` → Backspace; `setRawMode` | в raw mode на Windows Ctrl+C приходит как `0x03`, Backspace — `0x08`/`0x7f`: оба учтены | нет | — |
| src/cli/setup/setup-actions.ts:76,88 | `process.on("SIGINT", onSignal)` → `stop.abort()` | кроссплатформенно | нет | — |
| src/cli/subcommands.ts:7,119-126 | `readline.createInterface` для `[y/N]` | кроссплатформенно | нет | — |
| src/cli/main.tsx:480 | `process.exit()` при `endNow` | кроссплатформенно | нет | — |
| scripts/npm/launcher.js:40-51 | `SIGTERM`/`SIGHUP` → `child.kill`; `SIGINT` игнорируется (дочерний получает от терминала); `process.kill(process.pid, signal)` | в Windows Ctrl+C получают оба процесса одной консоли — тот же результат | нет | — |

## 8. Терминал

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/main.tsx:125; src/cli/subcommands.ts:33,115,168 | `process.stdin.isTTY` / `process.stdout.isTTY` | кроссплатформенно | нет | — |
| src/cli/main.tsx:438 | `process.stdout.columns` | кроссплатформенно | нет | — |
| src/cli/interactive.tsx:96,99 | `themeFrom(process.env)`; `chalk.level = 0` только при `colours === "none"` | см. §4: на Windows Terminal всегда 16 цветов | существенно | учитывать `WT_SESSION`/`FORCE_COLOR` |
| src/cli/interactive.tsx:140 | `"\u001b[2J\u001b[H"` (ED 2 + CUP) | Windows ≥ 10 с VT-обработкой (libuv включает `ENABLE_VIRTUAL_TERMINAL_PROCESSING`) — работает | нет | — |
| src/cli/interactive.tsx:189-196 | Ink: `incrementalRendering: true`, `kittyKeyboard: { mode: "auto" }` | Windows Terminal не поддерживает kitty keyboard protocol → Shift+Enter не отличим от Enter (fallback Enter) | несущественно | — |
| node_modules/ink/build/ink.js:34,48-50,499 | `isWindowsConsole = process.platform === "win32"` — полная очистка кадра, обход артефактов консоли | Ink 8 уже учитывает Windows | нет | — |
| node_modules/ink/build/ink.js:135,326 | `stdout.on("resize")` + `useWindowSize()` (ChatApp.tsx:221; form/Form.tsx:76) | Node генерирует `resize` на Windows | нет | — |
| src/cli/clipboard.ts:30-38 | OSC 52 `\u001b]52;c;…\u0007`, обёртки tmux/screen | Windows Terminal ≥ 1.22 поддерживает OSC 52; conhost/cmd — нет (fallback `clip`) | несущественно | — |
| src/cli/links.ts:21 | гиперссылки OSC 8 `\u001b]8;;…` | Windows Terminal поддерживает | нет | — |
| src/cli/output.ts:8-9,33,36; src/cli/markdown.ts | `string-width`, `wrap-ansi` | чистый JS | нет | — |
| src/cli/Composer.tsx:15-20 | `BOX_MIN = { columns: 24, rows: 10 }` — рамки только при достаточном размере | узкая консоль — без рамок | нет | — |
| src/cli/secret.ts:71 | `setEncoding("utf8")` на stdin | ввод кириллицы в raw mode — динамика не проверялась | не проверено | — |

## 9. Нативные зависимости (package-lock.json, 246 пакетов)

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| package-lock.json:1269-1305 | `node_modules/bun` 1.4.5 — единственный `hasInstallScript: true`; `os` включает `win32`; `bin: bin/bun.exe`, `bin/bunx.exe`; `optionalDependencies` включают `@oven/bun-windows-x64` и `bun-windows-aarch64` | postinstall поддерживает Windows | нет | — |
| node_modules/bun/install.js:265,357-374,419-421,519-521 | таблица платформ: `win32/x64` → `bun-windows-x64` → `bin/bun.exe`; `win32/arm64`; `isRosetta2` (`sysctl`) только на `darwin`; `optimizeBun` → `rename` в `bin/bun.exe` + `link` (fallback `copy`) для `bunx.exe`; подсказка при отказе — `powershell -c "irm bun.sh/install.ps1 \| iex"` | кроссплатформенно; в клоне уже стоят `node_modules/bun/bin/bun.exe`, `bunx.exe`, `node_modules/@oven/bun-windows-x64` (`ls`) | нет | — |
| package-lock.json:661-674, 647-660 | `@oven/bun-windows-x64`, `@oven/bun-windows-aarch64` (`optional`, `os: win32`) | есть | нет | — |
| package-lock.json:232-399 | `@biomejs/cli-win32-x64`, `cli-win32-arm64` (`optional`, `dev`) | есть | нет | — |
| — | `node-gyp`, `gyp`, `prebuild`, `binding.gyp`, `fsevents`, `.node`, `node-addon-api` | 0 вхождений | нет | — |
| package-lock.json: pdfkit 0.20.2 | зависимости `@noble/ciphers`, `@noble/hashes`, `fflate`, `fontkit`, `linebreak`, `png-js` | чистый JS | нет | — |
| package-lock.json: yahoo-finance2 4.0.6 | `@deno/shim-deno`, `@modelcontextprotocol/sdk`, `fetch-mock-cache`, `json-schema`, `tough-cookie`, `tough-cookie-file-store`, `zod`; `engines.node >= 22` | чистый JS | нет | — |
| package.json:8-10,18 | `engines.node >= 22`; `ci:install = npm ci --ignore-scripts && node node_modules/bun/install.js` | `--ignore-scripts` отключает все install-скрипты, postinstall bun запускается явно через `node` — кроссплатформенно | нет | — |
| node_modules/ink/package.json | ink 8.0.0, chalk 6.0.1 | чистый JS | нет | — |

## 10. Сеть

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/data/tauric/transport.ts:60-63 | `fetch(request, { signal: AbortSignal.any([request.signal, AbortSignal.timeout(REQUEST_MS.tauric)]) })` | кроссплатформенно; таймаут есть | нет | — |
| src/models/chatgpt-auth.ts:383-387,430-434,507-514,534-544 | `fetchImpl(url, { redirect: "error", signal: AbortSignal.timeout(REQUEST_MS.signIn) })` | кроссплатформенно | нет | — |
| src/models/chatgpt.ts:31,65-68; src/models/hosted.ts:153-160 | AI SDK провайдеры получают глобальный `fetch` (`fetching(fetch)`) | кроссплатформенно | нет | — |
| src/cli/updates.ts:70,188; src/cli/self-update.ts:124-127,196,224 | GitHub API / релизы: `redirect: "error"`, `AbortSignal.timeout(updateCheck\|updateDownload)`; отказ не-https (self-update.ts:195,198) | кроссплатформенно | нет | — |
| — | прокси | 0 вхождений (см. §4) | существенно | — |
| — | открытие браузера (`open`, `xdg-open`, `start`, `cmd /c start`, `rundll32`) | 0 вхождений в src/scripts — браузер не открывается | нет | — |

## 11. Авторизация (`login chatgpt`)

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/subcommands.ts:29-68 | `loginChatGPT`: `hiddenLines` при `stdin.isTTY`, `auth.signIn({ say, signal, pasted })` | кроссплатформенно | нет | — |
| src/models/chatgpt-auth.ts:28-29,265-306 | callback-сервер `createServer`, `listen(1455, "127.0.0.1")`, при занятом порту — `listen(0)`; URL авторизации печатается в терминал (`say(url)`, 283-285) | loopback-слушатель — без запроса Firewall (для 127.0.0.1 Windows не спрашивает); браузер открывает пользователь сам | нет | — |
| src/models/chatgpt-auth.ts:286-293; src/cli/subcommands.ts:33-35 | запасной путь: вставка адреса `…/auth/callback?…` в терминал (`pasted`) | кроссплатформенно | нет | — |
| src/config/paths.ts:18,74; src/models/chatgpt-auth.ts:551-564 | токены в `chatgpt-auth.json` через `readPrivate`/`writePrivate` | файл, не keychain; на Windows проверки mode пропущены (private-file.ts:42-45,56-64) — защита только ACL профиля пользователя (NTFS по умолчанию закрывает `C:\Users\<user>` от других пользователей) | нет | — |
| src/store/private-file.ts:80-98 | `writeAtomic`: временный файл `O_EXCL` + `fsync` + `rename` поверх | `rename` поверх существующего файла на Windows работает (MoveFileEx REPLACE_EXISTING) | нет | — |
| src/models/chatgpt-auth.ts:567-586; src/store/lock.ts:69-86 | блокировка refresh через `Lock.acquire(\`${path}.lock\`)`: черновик + **`fs.link(draft, path)`** | NTFS: hard link работает; FAT32/exFAT/некоторые сетевые и синхронизируемые каталоги → `EPERM`/`ENOTSUP`, который `publish` не ловит (ловит только `EEXIST`, lock.ts:79) → refresh/`login` упадут с ошибкой | существенно (условно: не-NTFS) | fallback на `fs.open(path, "wx")` при `EPERM`/`ENOTSUP`/`EACCES` |
| src/engine/session.ts:675-687; src/engine/memory.ts:287,434-439 | та же `Lock` для сессий и памяти + `hostname()` | то же | существенно (условно) | то же |

## 12. Самообновление

| файл:строка | конструкция | воздействие на Windows | серьёзность | замена |
|---|---|---|---|---|
| src/cli/updates.ts:28-41 | `releaseAsset()`: `({ linux, darwin })[platform]` → на `win32` `undefined` → `releaseLookup()` → `undefined` | проверка обновлений отключается (main.tsx:191-192), `tradingagents update` отвечает «none» (self-update.ts:117) — по дизайну | блокер (функция) | добавить `win32: "windows"` и суффикс `.exe` |
| src/cli/self-update.ts:102-116 | `realpath(execPath)`, `basename(target).startsWith("tradingagents")`, `access(dir, W_OK)` | `tradingagents.exe` проходит проверку имени | нет | — |
| src/cli/self-update.ts:121,136,139 | partial `.tradingagents.<pid>` без `.exe`; `run(partial, ["--version"])` | запуск без расширения — не подтверждён (см. §3) | существенно | `.exe` на `win32` |
| src/cli/self-update.ts:141,144 | `fs.rename(partial, target)`; `finally { fs.rm(partial, { force: true }) }` | на Windows образ запущенного exe заблокирован: rename → `EPERM`/`EBUSY`; `rm` частично скачанного/переименованного файла тоже может упасть и скрыть исходную ошибку | блокер | «переименовать старый в `.old` → переименовать новый на место → удалить `.old` при следующем старте» либо обновление через `npm i -g` / отдельный `.exe.new` |
| src/cli/self-update.ts:162-186 | lock обновления: `writeFile(path, pid, { flag: "wx" })`, `process.kill(pid, 0)` | атомарно и на Windows | нет | — |
| src/cli/update-prompt.ts:50-58,68-73; src/config/release.ts:23 | npm-путь: `NPM_UPDATE_COMMAND = "npm i -g @tauric/tradingagents"`, `split(" ")` → `spawn("npm", …)` без shell | на Windows `npm.cmd` без shell не запускается | существенно | `spawn(process.execPath, [npmCli, …])` / `shell: true` |
| src/cli/update-prompt.ts:32 | команда в подсказке: `` `${APP_NAME} update` `` | нейтрально | нет | — |
| src/config/release.ts:17; src/cli/changelog.generated.ts:59; README.md:50; docs/install.md:8 | `INSTALL_COMMAND = "curl -fsSL https://tauric.ai/tradingagents/install.sh \| sh"` — показывается в сообщениях `update.notRelease`/`update.unwritable` | на Windows команда неприменима | несущественно | платформо-зависимая константа |
| scripts/runtime.ts:16-21,54-56 | кросс-компиляция: нет `bun-windows-x64`, распаковка `package/bin/bun` через `tar` | см. §3 | существенно | — |
| scripts/npm-packages.ts:27-32,97,112 | `TARGETS` без Windows; `"os": ["darwin","linux"]`; README пакета «Builds are for macOS and Linux» | npm откажет на Windows (`EBADPLATFORM`) даже при ручной публикации | блокер | добавить `windows-x64`/`windows-arm64`, `os: […,"win32"]`, `bin/tradingagents.exe` |
| scripts/npm/launcher.js:10-21 | `TARGETS = ["darwin-arm64","darwin-x64","linux-arm64","linux-x64"]`, отказ «there is no build for win32-x64» | блокер | добавить `windows-*` |

## 13. Уже кроссплатформенное (включая все 12 упоминаний platform/child_process/homedir)

12 упоминаний `process.platform|win32|child_process|homedir` в src/scripts и их статус:

| файл:строка | что | статус |
|---|---|---|
| src/cli/clipboard.ts:8 | `import { spawnSync }` | см. §3 (`clip`) |
| src/cli/clipboard.ts:50 | `else if (platform === "win32") tools.push(["clip", []])` | сделано под Windows |
| src/cli/clipboard.ts:72 | `platform = process.platform` (DI-параметр по умолчанию) | нейтрально |
| src/cli/commands.ts:7,251 | `homedir()` + `~` с `[/\\]` | кроссплатформенно |
| src/cli/output.ts:7,27 | `homePath(path, home = homedir())` | хардкод `/` (§5) |
| src/cli/self-update.ts:12 | `import { execFile }` | см. §12 |
| src/cli/update-prompt.ts:9 | `import { spawn }` | см. §12 |
| src/cli/updates.ts:35 | `platform: NodeJS.Platform = process.platform` → `releaseAsset` | Windows исключён |
| src/config/paths.ts:8,43,48 | `join(homedir(), …)` | кроссплатформенно |
| src/store/log.ts:17 | `const POSIX = process.platform !== "win32"` (гейт `chmod`, `O_NOFOLLOW`) | сделано под Windows |
| src/store/private-file.ts:19 | `const POSIX = …` (гейт проверок uid/mode/`O_NOFOLLOW`/fsync каталога) | сделано под Windows (документировано в шапке, строка 5) |
| scripts/runtime.ts:9 | `import { spawnSync }` (`tar`) | см. §3 |

`git log -S'win32' --oneline` (весь репозиторий, 519 коммитов): `da95d50 release: TradingAgents 1.0.0` (единственный, затрагивающий src/scripts: clipboard.ts, updates.ts, log.ts, private-file.ts) и 6 коммитов старой Python-версии (`3f6c082` prompt_toolkit, `0b61eff` uv.lock, `50c82a2` pyproject.toml, `6cd3517` Ollama, `d4dadb8`, `da84ef4`). Отдельных «Windows-фиксов» после реврайта нет.

Прочее кроссплатформенное: `path.join/resolve` без конкатенации (единственный хардкод — output.ts:28); `path.sep` (self-update.ts:46; skill-dir.ts:31,47); `writeAtomic` через `rename` (private-file.ts:80-98); `JSON.parse` файлов с `\r`; `AbortSignal.timeout` везде; отсутствие `sh -c`/`shell: true`/`Bun.$`/`/dev/null`; `isTTY`-проверки; `setEncoding("utf8")`; `printable()` фильтрует управляющие символы (src/contracts/printable.ts); Ink 8 с Windows-обработкой; нативных модулей нет; postinstall bun поддерживает `win32`.

## 14. Установка на Windows: что именно не сработает

| Способ | Что происходит | где |
|---|---|---|
| `curl -fsSL https://tauric.ai/tradingagents/install.sh \| sh` | нативно — нет `sh` (cmd/PowerShell); в Git Bash — `uname -s` = `MINGW64_NT-…` → «is not supported»; из checkout — дополнительно CRLF → `set -euf\r`; asset `tradingagents-windows-x64(.exe)` в релизе отсутствует | install.sh:1,15,43-47,56,102; release.yml:52 |
| `npm i -g @tauric/tradingagents` | публикуемый `package.json` имеет `"os": ["darwin","linux"]` → `EBADPLATFORM` на Windows; при `--force` — launcher «there is no build for win32-x64» | npm-packages.ts:97; launcher.js:10,19-21 |
| `npm run compile` (нативно на Windows) | `tsc` → `dist/`; `bun scripts/compile.ts` — `bun.exe` ставится postinstall (работает), `Bun.build.compile` без `target` и `outfile = "dist-bin/tradingagents"` без `.exe`; `bun-windows-x64` есть в типах Bun (node_modules/bun-types/bun.d.ts:3178) — сама компиляция возможна, результат не проверялся | compile.ts:17,21-48 |
| кросс-компиляция под Windows (`compile.ts … bun-windows-x64 <runtime>`) | `scripts/runtime.ts` не знает `bun-windows-x64`, распаковывает `package/bin/bun` вместо `bun.exe`, вызывает системный `tar` | runtime.ts:16-21,54-56 |
| CI `sh scripts/smoke.sh` на `windows-latest` | нужен `sh`, `grep`, `$!`, `trap` | smoke.sh:1,16,26-41 |
| `tradingagents update` на Windows-бинарнике | `releaseAsset()` → `undefined` → «none»; при добавлении платформы — `rename` поверх работающего exe → `EPERM` | updates.ts:38; self-update.ts:117,141 |
| `npm run lint` на CRLF-checkout | вероятно, format-расхождения (Biome default `lf`) — не подтверждено | biome.json:21-24 |
| Из исходников (`npm ci --ignore-scripts && node node_modules/bun/install.js && npm run build && node dist/cli/main.js`) | статических препятствий не найдено: Node ≥ 22, ESM, чистые JS-зависимости | package.json:8-10,18-19 |

## 15. Кандидаты изменений для Этапа 1 (по приоритету, без реализации)

**P0 — без этого Windows не целевая платформа**

1. Платформа в релизах: `win32` → `"windows"` в `releaseAsset()` (src/cli/updates.ts:38-40) + суффикс `.exe`; `uname`-ветка в install.sh:43-47 и имя asset (install.sh:56,90); `TARGETS` и `os`/`cpu`/`bin` в scripts/npm-packages.ts:27-32,59-64,97; `TARGETS` в scripts/npm/launcher.js:10; матрица release.yml:52,102-105.
2. `.gitattributes` (`* text=auto`, `*.sh text eol=lf`) — убирает CRLF в `scripts/*.sh` и (вероятно) расхождения Biome на Windows-checkout.
3. Самообновление exe на Windows: схема «переименовать старый → поставить новый → удалить старый при следующем старте» (или обновление только через `npm i -g`), расширение `.exe` для partial (self-update.ts:121,139).
4. Запуск `npm` из Node на Windows: `process.execPath` + `npm-cli.js` или `shell: true` с фиксированной командой (update-prompt.ts:68-73).

**P1 — работает, но с дефектом**

5. `clip.exe` и кириллица: кодировка stdin (UTF-16LE / `Set-Clipboard` / `chcp`), clipboard.ts:58-65.
6. Тема: учитывать `WT_SESSION`/`TERM_PROGRAM`/`FORCE_COLOR` в `colourLevel()` (theme.ts:48-54) → truecolor в Windows Terminal; фон — `unknown` (theme.ts:57-62).
7. Прокси: документировать `NODE_USE_ENV_PROXY` (Node ≥ 24) либо передавать `fetch` с прокси/dispatcher в AI SDK и `openapi-fetch` (transport.ts:60; chatgpt.ts:31; hosted.ts:153-160).
8. `scripts/runtime.ts`: `bun-windows-x64` → `@oven/bun-windows-x64`, `package/bin/bun.exe` (runtime.ts:16-21,54-56).
9. `smoke.sh` → `scripts/smoke.ts` на Node (spawn, http-сервер, env), чтобы CI мог запускать на `windows-latest`; добавить Windows в build.yml:23.

**P2 — косметика и устойчивость**

10. `homePath` — `${home}${sep}` (output.ts:28); `MANAGED` — добавить `\scoop\`, `\ProgramData\chocolatey\`, `\WinGet\` (self-update.ts:49-55); `INSTALL_COMMAND` по платформе (release.ts:17).
11. `Lock.publish`: fallback на `open(…, "wx")` при `EPERM`/`ENOTSUP`/`EACCES` (lock.ts:75-81) для FAT32/exFAT/сетевых каталогов.
12. BOM при чтении JSON-файлов (`^\uFEFF`) — Notepad/PowerShell (private-file.ts:46 → callers).
13. `case-insensitive` FS: аудит совпадения имён `SKILL.md`/агентов с разным регистром (skill-dir.ts; catalog.ts) — не проверено.

## 16. Не проверено (динамика)

- Запуск TUI в Windows Terminal / conhost / PowerShell: отрисовка, `resize`, Ctrl+C, Shift+Enter (kitty), OSC 52, гиперссылки.
- Ввод кириллицы в raw mode (`readHidden`) и в композере; вывод кириллицы в консоль и при перенаправлении `-p > file`.
- `clip.exe` с UTF-8 stdin (кодировка кириллицы в буфере).
- `bun scripts/compile.ts` нативно на Windows (появляется ли `.exe`, запускается ли результат), `npm run compile`.
- Поведение `rename` поверх работающего `.exe` и запуск PE без расширения (self-update.ts:121,139,141).
- Hard-link `fs.link` на FAT32/exFAT/OneDrive/сетевых каталогах; `npm run lint` на CRLF-checkout.
- Учёт `HTTPS_PROXY` глобальным `fetch` в Node 22 и в Bun (`NODE_USE_ENV_PROXY` — только Node ≥ 24; для Bun не подтверждено).
- Firewall-запрос при `listen(127.0.0.1:1455)` (ожидается отсутствие).
- Достижимость GitHub API / Tauric / Yahoo / OpenAI из сети с прокси.
- Наличие `sha256sum` в Git Bash (для install.sh).
