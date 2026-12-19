# Руководство пользователя qa-runner

qa-runner — консольный QA-раннер для веб-приложений (Vite/PWA и любые сайты по URL). Он запускает сценарии в Playwright на матрице устройств, тем, сетей и состояний данных, проверяет layout, motion, visual diff, консоль и сеть, умеет обходить интерфейс BFS-обходчиком и собирает самодостаточный HTML-отчёт и машиночитаемый JSON.

## 1. Первый запуск

Требования: Node.js >= 20.

```bash
npm install
npm run build
npx playwright install chromium webkit
npm link
```

После `npm link` команда `qa` доступна в PATH. Если связывать пакет не хочется, используйте `node dist/cli.js` вместо `qa` (в этом руководстве везде подразумевается `qa`).

Базовый цикл в папке проекта:

```bash
qa init                      # определить стек, создать qa/config.json, qa/schema.json, opencode.json и запись в .gitignore
qa analyze                   # автоанализ через opencode и сборка qa/test-plan.json (в TTY — мастер)
qa validate qa/test-plan.json # проверить план (обычно уже сделано внутри qa analyze)
qa run --preset fast         # быстрый прогон: ios-phone + android-phone, portrait, matrix smoke
qa report                    # открыть qa/.runs/latest/report.html
```

Если `opencode` недоступен или план удобнее готовить вручную в чате с ИИ, вместо `qa analyze` используйте `qa prompt generate --copy` и вставьте промт в ИИ-чат.

Что делает `qa init`:

- определяет тип проекта: Vite/PWA по `package.json` (зависимости или скрипты с `vite`) и `vite.config.*`; если признаков нет, включает режим `web-url` и печатает подсказку;
- создаёт папку `qa/` и записывает актуальную схему `qa/schema.json`;
- создаёт `qa/config.json` с дефолтами: `devices: ["all"]`, `orientation: "portrait"`, `serverCommand`, `baseUrl`, `disabledModules: []` (плюс `targetType`);
- безопасно добавляет `qa/.runs/` в `.gitignore`, если такой строки ещё нет;
- по умолчанию создаёт безопасный шаблон OpenCode `opencode.json` для headless-запусков `qa analyze`, если конфига ещё нет: правила `ask`/`deny` для `*.env`, ключей и секретов (`*.pem`, `*.key`, `*secret*`, `credentials`), чтобы ключи не утекали в модель; поддерживаются и существующие `opencode.jsonc` / `.opencode/opencode.json(c)` — они сохраняются без `--force`;
- флаги `--opencode-config` (явно включить, режим по умолчанию) и `--no-opencode-config` / `--skip-opencode-config` (пропустить, статус `skipped`); в сводке явно печатается статус `created` / `preserved` / `skipped`;
- не перезаписывает существующий `qa/config.json` или OpenCode-конфиг без `qa init --force` и никогда не изменяет `test-plan.json`;
- печатает актуальные следующие шаги: `qa analyze`, `qa validate`, `qa run --preset fast`, `qa report` (и запасной вариант с `qa prompt generate --copy`).

План по умолчанию ищется в `qa/test-plan.json`, затем в корневом `test-plan.json` (для совместимости). Путь можно задать явно: `qa run path/to/plan.json`. Команда `qa validate` без аргумента проверяет план по тем же правилам.

Коды выхода: `0` — успех, `1` — есть упавшие тесты, `2` — ошибка конфигурации, плана или аргументов. Если запустить `qa run` без плана и без `--url`, команда печатает подсказку про `qa init` и `qa prompt generate` и завершается с кодом `2`. Если указан `--url`, а плана нет, запускается минимальный web-url smoke: `goto /` и `checkLayout` с проверкой отсутствия горизонтального переполнения.

## 2. Vite/PWA и обычные сайты по --url

### Vite/PWA

Если `qa init` нашёл Vite, в `qa/config.json` появится:

```json
{
  "schemaVersion": 1,
  "targetType": "vite-pwa",
  "devices": ["all"],
  "orientation": "portrait",
  "serverCommand": "npm run dev -- --port 5173",
  "baseUrl": "http://localhost:5173",
  "disabledModules": []
}
```

Для цели `vite-pwa` раннер сначала проверяет, отвечает ли `baseUrl`. Если сервер уже запущен, он переиспользуется. Если нет — запускается `serverCommand`, раннер ждёт готовности до 60 секунд, а после прогона всегда останавливает процесс. `serverCommand` можно поменять в `qa/config.json` или в `target.serverCommand` плана; `baseUrl` — в конфиге или в `target.baseUrl` плана. При запуске `qa run` значения из `qa/config.json` перекрывают соответствующие значения плана, но явные флаги командной строки сильнее и конфига, и плана.

### Обычные сайты по URL

Для Next.js, React, Vue, статического сайта, staging или production-стенда используйте цель `web-url`: сервер не запускается, `serverCommand` не нужен.

```bash
# разовый прогон по готовому плану
qa run qa/test-plan.json --url https://staging.example.test

# минимальный smoke без плана (goto / + checkLayout)
qa run --url https://example.test --preset fast

# или пропишите baseUrl в qa/config.json и запускайте без --url
qa run --preset fast
```

Флаг `--url` всегда включает цель `web-url`, переопределяет `baseUrl` и удаляет `serverCommand`. Если в проекте нет Vite, `qa init` создаёт `qa/config.json` с `targetType: "web-url"`, пустыми `baseUrl` и `serverCommand` — заполните `baseUrl` вручную или используйте `--url`.

Внешние запросы по умолчанию блокируются `network-guard` (`blockExternal: true`). Домен самого `baseUrl` разрешён автоматически. Необходимые внешние хосты перечислите в `target.allowHosts` плана осознанно; всё, что можно замокать, лучше описать через `target.mockRoutes`.

## 3. Пресеты и все флаги

### Пресеты `qa run`

| Пресет | Устройства | Ориентация | Матрица | Explore |
| --- | --- | --- | --- | --- |
| `--preset fast` | `ios-phone,android-phone` | `portrait` | `smoke` | выключен |
| `--preset full` | `all` | `both` | `pairwise` | включён |

Приоритет настроек: явные флаги командной строки > `--preset` > `qa/config.json` > значения плана. Например, `qa run --preset fast --devices desktop --matrix pairwise` использует устройства и матрицу из флагов, а ориентацию `portrait` из пресета. Флаг `--explore` вместе с `--preset fast` включает обход (явный флаг сильнее пресета). Пресет `full` включает `module-explorer`, даже если он был перечислен в `disabledModules` конфига; явный `--disable-modules module-explorer` всё равно побеждает. Остальные `disabledModules` из конфига сохраняются.

### Интерактивный мастер

В TTY голый `qa run` без аргументов всегда сам запускает мастер — даже если `qa/config.json` уже существует (он подставит текущие дефолты). Явно: `qa run --wizard` или `qa run -i`. Мастер предлагает пресет (`fast`, `full` или «вручную»), затем цель (`vite-pwa` с `baseUrl` и `serverCommand` или `web-url` с URL), устройства (мультивыбор, можно `all`), ориентацию, матрицу, тестовую авторизацию A/B/C (`off`, `dev-bypass`, `staging-seed`, `manual-telegram`) и дополнительные опции `explore`, `headed`, `record-all`. Условные шаги: для `dev-bypass` проверяется локальный `baseUrl` (иначе код `2`); для `staging-seed` запрашиваются seed/reset URL, а внешний/prod-хост требует явного подтверждения (отказ — код `2`); для `manual-telegram` сразу открывается headed-браузер для ручного входа и сохранения `qa/.auth/storage-state.json`. Пресет заполняет устройства, ориентацию, матрицу и `explore` как начальные значения, но их можно изменить; перед запуском печатается краткая сводка выбранных параметров. Затем мастер предлагает сохранить дефолты в `qa/config.json` (`test-plan.json` не меняется). Управление: стрелки или `j`/`k`, цифры — быстрый выбор пункта; пробел — чекбоксы; Enter — подтвердить; Esc или Ctrl+C — отмена с кодом `2`. В не-TTY (CI, пайпы, тесты) и при передаче явных флагов или аргументов запуска (`--preset`, `--devices`, `--plan`, `--url`, `--no-interactive` и т.п.) мастер не запускается — прогон выполняется напрямую; `--no-interactive` запрещает его явно. В не-TTY при отсутствии плана и `--url` сохраняется прежний fallback с кодом выхода `2`. Сохранённые `matrix`, `explore`, `headed`, `recordAll` подхватываются как дефолты, но явные флаги и `--preset` по-прежнему сильнее.

После завершения `qa run` в TTY (без `--no-interactive`) показывается интерактивное пост-меню. При падениях можно открыть `qa report`, открыть trace первого падения (пункт появляется, только если найден `trace.zip`), скопировать и показать `qa prompt fix --copy`, запустить `qa analyze` для обновления локаторов и плана или выйти; если падение похоже на auth-экран (редирект/сообщение про login, auth, 401/403, «требуется вход»), появляется отдельный пункт `qa analyze --auth-mode auto — подготовить тестовую авторизацию и обновить план` (открывает мастер анализа с выбранным режимом `auto`). Код выхода прогона сохраняется (`1` при падениях). Если всё PASS — открыть отчёт или выйти (`0`). В не-TTY и с `--no-interactive` пост-меню не показывается, печатаются обычные подсказки.

### Интерактивный мастер qa analyze

В TTY голый `qa analyze` без флагов сам запускает мастер; явно — `qa analyze --wizard` или `qa analyze -i`. В не-TTY, при передаче флагов (`--model`, `--concurrency`, `--max-fix-attempts`, `--auth-mode`, `--auth-seed-url`, `--auth-reset-url`, `--auth-allow-external`, `--manual-auth`, `--auth-url`, `--auth-telegram-selector`, `--auth-confirm-selector`, `--auth-timeout-ms`, `--dry-run`, `--keep-tmp`) или с `--no-interactive` мастер не запускается. Шаги мастера:

- модель: компактный прокручиваемый список из `opencode models` (короткий таймаут до 5 секунд); `opencode/deepseek-v4.1-flash-free` всегда первый и выбран по умолчанию; при ошибке или пустом выводе остаются модель по умолчанию и ручной ввод `<provider/model>`;
- `--concurrency`: `1`, `2` (по умолчанию) или `4`;
- `--max-fix-attempts`: `0`, `1`, `2` (по умолчанию) или `3`;
- тестовая авторизация `--auth-mode`: `off` (по умолчанию), `auto`, `mock-session`, `storage-state`, `dev-bypass` (A), `staging-seed` (B) или `manual-telegram` (C). Условные шаги: для `dev-bypass` проверяется локальный `baseUrl` (не-localhost даёт код `2`); для `staging-seed` запрашиваются seed/reset URL, а внешний/prod-хост требует явного подтверждения (отказ — код `2`); для `manual-telegram` (кроме `--dry-run`) сразу открывается headed-браузер, запрашиваются URL/селекторы/таймаут и сохраняется `qa/.auth/storage-state.json`;
- режим: обычный анализ или `--dry-run` (план задач без вызовов opencode и записи файлов);
- `--keep-tmp`: да/нет.

Управление: стрелки/`j`/`k` или цифры, Enter — подтвердить, Esc или Ctrl+C — отмена с кодом `2`. После успешного обычного анализа в TTY мастер предлагает следующее действие: выйти, выполнить `qa validate` для `qa/test-plan.json` или запустить `qa run --preset fast`.

Таймаут воркеров `opencode run` по умолчанию отключён: воркер работает до завершения или ошибки (`exit != 0` / сигнал). Флаг `--task-timeout-ms <ms>` задаёт необязательный лимит на один вызов; `0` или отсутствие флага означают отсутствие ограничения. Поиск списка моделей `opencode models` по-прежнему ограничен 5 секундами.

Проверка и установка `opencode`:

- перед обычным запуском `qa analyze` (кроме `--dry-run`) ищет `opencode` в `PATH` и известных каталогах (`~/.opencode/bin`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`), затем проверяет `opencode --version`; путь и версия выводятся в сводке строкой `OpenCode: found|installed, version ..., path ...`;
- если `opencode` не найден в не-TTY или при `--no-interactive` без `--install-opencode`, команда завершается с кодом `2` и понятной инструкцией по ручной установке (без зависания и без установки);
- в TTY (без `--no-interactive`) при отсутствии `opencode` запрашивается подтверждение `[y/N]`; явный флаг `--install-opencode` разрешает автоустановку без вопроса (удобно для CI/скриптов);
- установка идёт через `brew install anomalyco/tap/opencode-v2`, если `brew` доступен в `PATH`, иначе через официальный скрипт `curl -fsSL https://opencode.ai/v2/install | bash` (при ошибке brew используется скрипт);
- после установки путь добавляется в `PATH` (и `QA_OPENCODE_BIN`) для воркеров, повторно проверяется `opencode --version`, а в сводке выводится статус `installed`; отказ от установки или ошибка установки дают код `2`;
- отдельная проверка без анализа: `qa doctor [--install-opencode] [--no-interactive]` — проверяет `opencode`, версию и при необходимости устанавливает его по тем же правилам. `--dry-run` не требует наличия `opencode` и показывает статус `OpenCode: found|missing` в сводке.

Во время анализа в TTY показывается спиннер «Идёт анализ...» с активными задачами и прошедшим временем; в не-TTY выводятся редкие строки прогресса без спама. При ошибке показываются код выхода или сигнал и путь к логу в `qa/.tmp/` (логи сохраняются для разбора).

### Тестовая авторизация для E2E (`--auth-mode`)

Для приложений с логином/защищёнными экранами `qa analyze` умеет подготовить тестовую авторизацию без реальной БД, реальных токенов и внешних OAuth/SSO-запросов:

- `--auth-mode off` — выключено (по умолчанию), задача `auth` не добавляется, поведение прежнее;
- `--auth-mode auto` — найти auth-guard/защищённые маршруты и выбрать `mock-session` (или `storage-state`, если воркер так рекомендует);
- `--auth-mode mock-session` — добавить в план `target.mockRoutes` и `target.auth.seed` (`localStorage`, `sessionStorage`, cookies) с синтетическими значениями `qa-mock-*`; `qa run` применит их к контексту браузера до загрузки страницы;
- `--auth-mode storage-state` — сгенерировать Playwright storageState в `qa/.auth/storage-state.json`, записать путь в `target.storageStatePath` и `target.auth.storageStatePath`; `qa run` проверяет файл по JSON-схеме Playwright (`cookies` + `origins[].localStorage`) перед запуском и передаёт его в `storageState` контекста.

Три стратегии тестовой авторизации (A/B/C) встроены в `qa analyze`, `qa run` и интерактивные мастера:

- **A. `dev-bypass`** (`--auth-mode dev-bypass`) — только для локальной разработки и `localhost`/`127.0.0.1`/`::1`. `qa analyze` не меняет исходный код проекта, а создаёт scaffold `qa/.auth/dev-bypass.json` и `qa/.auth/dev-bypass.md` (пример проверки `import.meta.env.DEV`/`NODE_ENV=development` + локальный хост + синтетический ключ `qa-mock-dev-bypass`), а в план пишет `target.auth.devBypass` (`devOnly: true`, `allowedHosts` только локальные) и `target.auth.seed.localStorage`. `qa run` (и `qa analyze`) блокируют режим с кодом `2`, если `baseUrl` не локальный, `NODE_ENV=production` или `devOnly !== true`. В production-сборку обход не попадает;
- **B. `staging-seed`** (`--auth-mode staging-seed --auth-seed-url <url> --auth-reset-url <url>`) — seed/reset изолированного стенда. URL могут быть абсолютными `http(s)` или путями от `/` относительно `baseUrl`. `qa analyze` сохраняет `target.auth.staging` и конфиг `qa/.auth/staging-seed.json`; `qa run` перед прогоном делает `POST` на seed, а после (в `finally`) — `POST` на reset с `{ baseUrl, reset: true }`. Внешний/prod-хост (не `localhost`/`127.0.0.1`/`::1`) блокируется с кодом `2` без явного подтверждения `--auth-allow-external` (в мастере — отдельный вопрос); подтверждение сохраняется как `target.auth.staging.allowExternal`. Ошибка seed даёт код `2`;
- **C. `manual-telegram`** (`--auth-mode manual-telegram`, алиас `--manual-auth`) — ручной вход (например, Telegram) в headed-браузере. `qa auth --manual [--url <url>] [--plan <path>] [--telegram-selector <css>] [--confirm-selector <css>] [--timeout-ms <ms>] [--no-attach] [--no-interactive]` открывает Playwright, опционально нажимает кнопку Telegram, ждёт подтверждения Enter в терминале или появления CSS-селектора, проверяет схему и непустоту (`cookies` или `origins[].localStorage`) и сохраняет `qa/.auth/storage-state.json`, добавляя `qa/.auth/` в `.gitignore`. При наличии плана `qa/.auth/storage-state.json` прописывается в `target.storageStatePath` и `target.auth` (`mode: "storage-state"`, `storageStatePath`). Пароли, OTP и секреты не автоматизируются и не логируются. `SIGINT`/`SIGTERM` безопасно закрывают браузер без сохранения (код `2`); пустой storageState, невалидная схема и не-TTY без `--confirm-selector` дают код `2`. В мастере `qa analyze`/`qa run` выбор `manual-telegram` запускает этот bootstrap до анализа/прогона; в не-TTY `qa analyze`/`qa run` могут переиспользовать уже сохранённый `qa/.auth/storage-state.json`.

При включённом режиме в `qa/.tmp/` добавляется изолированная задача `auth` с результатом `qa/.tmp/auth.json`: поиск в коде проекта auth-guard/middleware, ключей `localStorage`/`sessionStorage`/cookies, cookie-имён, login/logout/auth-маршрутов и auth API. Промт задачи запрещает обращаться к реальной БД, внешним OAuth-эндпоинтам и `.env`/секретам; в плане и сгенерированных файлах используются только синтетические placeholder-значения (`qa-mock-...`). Сгенерированные файлы сессии и scaffold (`qa/.auth/mock-session.json`, `qa/.auth/storage-state.json`, `qa/.auth/dev-bypass.{json,md}`, `qa/.auth/staging-seed.json`), а также `qa/.tmp/`, `qa/.auth-state.json`, `qa/auth-state.json` добавляются в `.gitignore` автоматически. Невалидный путь/JSON/схема `storageStatePath` дают код выхода `2`. При падении `qa run` на auth-экране пост-меню предлагает запустить `qa analyze --auth-mode auto`.

### Все команды и флаги

```text
qa init [--force] [--opencode-config | --no-opencode-config]
qa prompt <generate|update|fix> [--copy]
qa validate [path]
qa export-schema [--out <dir>]
qa doctor [--install-opencode] [--no-interactive]
qa run [plan] [опции]
qa analyze [опции]
qa auth --manual [опции]
qa report [--path <file> | --run <runId> | --root <dir>] [--no-open]
qa --help
```

Опции `qa run`:

| Флаг | Описание |
| --- | --- |
| `--plan <path>` | Путь к плану (альтернатива позиционному аргументу) |
| `--wizard`, `-i` | Интерактивный мастер в TTY (пресет, цель, устройства, ориентация, матрица, тестовая авторизация A/B/C, доп. опции, сводка перед запуском); голый `qa run` в TTY запускает его автоматически, явные флаги запускают прогон напрямую |
| `--no-interactive` | Явно запретить мастер и пост-меню после прогона (CI, пайпы, тесты) |
| `--preset <fast\|full>` | Готовый профиль запуска |
| `--target <type>` | `vite-pwa`, `web-url`, `ios-native`, `android-native`, `desktop-app` |
| `--url <url>` | Живой URL, включает `web-url` и убирает `serverCommand` |
| `--devices <list>` | Классы и алиасы через запятую: `all`, `mobile`, `tablets`, `desktop`, `android-phone`, `ios-phone`, `desktop-webkit`, `ipad`, `android-tablet` |
| `--orientation <value>` | `portrait`, `landscape`, `both` |
| `--flow <id>` | Запустить только один flow; верхнеуровневые `steps` имеют id `main` |
| `--modules <list>` | Allowlist плагинов/модулей через запятую |
| `--disable-modules <list>` | Denylist плагинов/модулей; побеждает `--modules` |
| `--matrix <strategy>` | `smoke` (по умолчанию), `pairwise`, `full` |
| `--states <list>` | Состояния данных: `default`, `empty`, `edge`, `loading`, `error`, `offline` |
| `--max-combinations <n>` | Жёсткий лимит комбинаций (по умолчанию 60) |
| `--explore` | Включить BFS-обход UI (`module-explorer`) |
| `--max-depth <n>` | Максимальная глубина обхода (по умолчанию 2) |
| `--max-actions <n>` | Максимум действий обхода (по умолчанию 25) |
| `--max-time-ms <ms>` | Бюджет времени обхода в миллисекундах (по умолчанию 30000) |
| `--allow-destructive` | Разрешить обходу кликать элементы, похожие на destructive |
| `--headed` | Показывать окна браузера |
| `--record-all` | Сохранять видео и для успешных кейсов (падения пишутся всегда) |
| `--update-baselines` | Перезаписать эталоны в `qa/baselines` текущими скриншотами |
| `--auth-mode <mode>` | Стратегия авторизации: `off` (не менять план), `dev-bypass` (A, только localhost/127.0.0.1/::1 и DEV), `staging-seed` (B, seed/reset изолированного стенда), `manual-telegram` (C, ручной вход + `qa/.auth/storage-state.json`), `storage-state` |
| `--auth-seed-url <url>`, `--auth-reset-url <url>` | Seed/reset endpoint для `staging-seed` (`http(s)` URL или `/path` от `baseUrl`) |
| `--auth-allow-external` | Явно подтвердить внешний/prod-хост для `staging-seed` (иначе код `2`) |
| `--manual-auth` | Алиас `--auth-mode manual-telegram` (headed-вход перед прогоном) |
| `--auth-url <url>`, `--auth-telegram-selector <css>`, `--auth-confirm-selector <css>`, `--auth-timeout-ms <ms>` | Параметры ручного входа для `manual-telegram` |

Плагины и модули: `network-guard`, `probe-console-net`, `probe-layout`, `probe-motion`, `probe-visual`, `module-matrix`, `module-explorer`, `reporter-json`, `reporter-html`, `reporter-cloud`. `reporter-json` и `reporter-html` включаются автоматически, если их явно не отключить через `--disable-modules`; `module-explorer` по умолчанию выключен; `reporter-cloud` — заглушка, включается только через `--modules reporter-cloud`.

Опции `qa analyze`:

| Флаг | Описание |
| --- | --- |
| `--wizard`, `-i` | Интерактивный мастер в TTY (модель, concurrency, max-fix-attempts, тестовая авторизация, режим, keep-tmp) |
| `--no-interactive` | Явно запретить мастер (CI, пайпы, тесты) и вопросы установки `opencode` |
| `--model <provider/model>` | Модель для `opencode run` (по умолчанию `opencode/deepseek-v4.1-flash-free`) |
| `--concurrency <n>` | Число параллельных воркеров (по умолчанию 2) |
| `--max-fix-attempts <n>` | Максимум точечных исправлений по ошибке `qa validate` (по умолчанию 2) |
| `--task-timeout-ms <ms>` | Необязательный лимит времени одного вызова `opencode run` в миллисекундах; `0` или отсутствие флага — без ограничения (по умолчанию) |
| `--auth-mode <mode>` | Тестовая авторизация: `off` (по умолчанию), `auto`, `mock-session`, `storage-state`, `dev-bypass` (A), `staging-seed` (B), `manual-telegram` (C). Добавляет задачу `auth` в `qa/.tmp/auth.json`, поля `target.mockRoutes`/`target.auth.seed`/`target.auth.devBypass`/`target.auth.staging` или `target.storageStatePath` (с проверкой схемы) и файлы в `qa/.auth/` (игнорируются `.gitignore`); без реальной БД и OAuth |
| `--auth-seed-url <url>`, `--auth-reset-url <url>` | Seed/reset endpoint для `staging-seed` (`http(s)` URL или `/path` от `baseUrl`) |
| `--auth-allow-external` | Явно подтвердить внешний/prod-хост для `staging-seed` (без флага — код `2`) |
| `--manual-auth` | Алиас `--auth-mode manual-telegram` (headed-вход + сохранение `qa/.auth/storage-state.json`) |
| `--auth-url <url>` | URL ручного входа (по умолчанию `baseUrl` плана/`qa/config.json`) |
| `--auth-telegram-selector <css>`, `--auth-confirm-selector <css>`, `--auth-timeout-ms <ms>` | Селектор кнопки Telegram, селектор подтверждения входа и таймаут (по умолчанию 180000 мс) для `manual-telegram` |
| `--keep-tmp` | Не удалять `qa/.tmp/` после завершения |
| `--dry-run` | Показать задачи и пути без вызовов opencode и записи файлов (наличие `opencode` не требуется) |
| `--install-opencode` | Если `opencode` не найден — установить через `brew` или официальный скрипт без вопроса (для CI/скриптов; в TTY без флага команда сама спросит подтверждение) |

Оформление CLI (цвета, бейджи статусов, разделители) включается только при выводе в TTY и автоматически отключается переменной окружения `NO_COLOR=1`.

Примеры:

```bash
qa run --preset fast
qa run --preset full --max-combinations 120
qa run --devices mobile,tablets --orientation both --matrix pairwise
qa run --states default,empty,error --max-combinations 40
qa run --flow login-flow --url https://staging.example.test --headed --record-all
qa run --modules module-explorer,probe-motion
qa run --disable-modules probe-motion,reporter-html
qa run --explore --max-depth 2 --max-actions 25 --max-time-ms 30000 --allow-destructive
qa run --record-all --update-baselines
qa doctor
qa doctor --install-opencode --no-interactive
qa analyze
qa analyze --wizard
qa analyze --no-interactive --dry-run
qa analyze --install-opencode
qa analyze --model opencode/deepseek-v4.1-flash-free --concurrency 2 --max-fix-attempts 2
qa analyze --task-timeout-ms 300000
qa analyze --no-interactive --auth-mode auto
qa analyze --no-interactive --auth-mode mock-session
qa analyze --no-interactive --auth-mode storage-state
qa analyze --no-interactive --auth-mode dev-bypass
qa analyze --no-interactive --auth-mode staging-seed --auth-seed-url http://127.0.0.1:5173/api/qa/seed --auth-reset-url http://127.0.0.1:5173/api/qa/reset
qa analyze --no-interactive --auth-mode manual-telegram --auth-url http://localhost:5173 --auth-confirm-selector '#app'
qa auth --manual --url http://localhost:5173
qa auth --manual --telegram-selector '[data-testid="telegram-login"]' --confirm-selector '[data-testid="dashboard"]'
qa run --url http://localhost:5173 --auth-mode dev-bypass --no-interactive
qa run --url https://staging.example.test --auth-mode staging-seed --auth-seed-url /api/qa/seed --auth-reset-url /api/qa/reset --auth-allow-external --no-interactive
```

### Ручной bootstrap сессии (`qa auth --manual`)

```bash
qa auth --manual [--url <url>] [--plan <path>] [--telegram-selector <css>] [--confirm-selector <css>] [--timeout-ms <ms>] [--no-attach] [--no-interactive]
```

Команда открывает headed-браузер Playwright, переходит на URL из `--url` или `target.baseUrl` плана, опционально нажимает кнопку Telegram по селектору и ждёт подтверждения входа: `Enter` в терминале (по умолчанию) или появления `--confirm-selector` (в том числе в не-TTY/CI). После подтверждения проверяет Playwright-схему и непустоту storageState, сохраняет `qa/.auth/storage-state.json`, добавляет `qa/.auth/` и временные файлы в `.gitignore`, а при наличии плана обновляет `target.storageStatePath` и `target.auth.storageStatePath` (`--no-attach` отключает обновление плана). В не-TTY без `--confirm-selector` или с `--no-interactive` без селектора команда сразу завершается с кодом `2`. `SIGINT`/`SIGTERM` безопасно закрывают браузер без сохранения файла (код `2`).

В конце каждого `qa run` в не-TTY или с `--no-interactive` печатаются три короткие подсказки: путь и команда `qa report`; при падениях — точная команда `npx playwright show-trace` для первого `trace.zip` и команда `qa prompt fix --copy`; без падений — быстрый повтор и ссылка на `qa --help`. В TTY без `--no-interactive` вместо них показывается интерактивное пост-меню: `qa report`, trace первого падения (если есть `trace.zip`), при падении на auth-экране — `qa analyze --auth-mode auto` для подготовки тестовой авторизации, `qa prompt fix --copy`, `qa analyze` или выход; при PASS — `qa report` или выход.

## 4. Как устроен qa/config.json

`qa/config.json` хранит только дефолты для CLI-запуска, а не полный план. Его создаёт `qa init`:

```json
{
  "schemaVersion": 1,
  "targetType": "vite-pwa",
  "devices": ["all"],
  "orientation": "portrait",
  "serverCommand": "npm run dev -- --port 5173",
  "baseUrl": "http://localhost:5173",
  "disabledModules": []
}
```

Поля:

| Поле | Назначение |
| --- | --- |
| `schemaVersion` | Версия формата конфига, сейчас `1` |
| `targetType` | `vite-pwa` или `web-url` (допустимы и будущие типы из схемы); определяет тип цели по умолчанию |
| `devices` | Список селекторов устройств или строка через запятую; в файле `qa init` пишется массив `["all"]` |
| `orientation` | `portrait`, `landscape` или `both` |
| `serverCommand` | Команда запуска локального сервера; пустая строка означает «не переопределять» |
| `baseUrl` | URL цели по умолчанию; пустая строка означает «не переопределять» |
| `disabledModules` | Список id модулей, отключаемых по умолчанию; массив или строка через запятую |

Если какого-то поля нет, оно не переопределяет план. Явные флаги `--url`, `--target`, `--devices`, `--orientation`, `--disable-modules`, `--explore` (и `--preset`) имеют приоритет над конфигом. `--disable-modules` из командной строки заменяет `disabledModules` из конфига, а не дополняет его. Некорректный JSON, неизвестное устройство, ориентация или неизвестный плагин дают понятную ошибку конфигурации и код выхода `2`.

`qa init --force` перезаписывает `qa/config.json` и существующий OpenCode-конфиг (`opencode.json(c)` или `.opencode/opencode.json(c)`) безопасным шаблоном (и обновляет `qa/schema.json`), но не трогает `qa/test-plan.json` и корневой `test-plan.json`. Без `--force` пользовательские настройки OpenCode сохраняются, а в сводке выводится `preserved`. Флаг `--no-opencode-config` (алиас `--skip-opencode-config`) отключает создание шаблона и выводит `skipped`; `--opencode-config` включает создание явно.

## 5. Матрица и ограничения движков

Матрица строится модулем `module-matrix` из факторов плана: устройство, ориентация, цветовая схема, `reducedMotion`, сеть, `cpuThrottle`, опциональные `locale` и `timezone`, состояние данных.

- `smoke` — одна комбинация: первые значения всех факторов. Поэтому при `devices: ["all"]` smoke берёт первое устройство (`android-phone`); пресет `fast` ставит первыми `ios-phone,android-phone`, поэтому smoke идёт по `ios-phone` (portrait), а `android-phone` попадёт в матрицу только в `pairwise`/`full` или при явном списке устройств.
- `pairwise` — жадное попарное покрытие: каждая пара значений факторов встречается хотя бы в одной комбинации. Обычно даёт десятки комбинаций вместо тысяч.
- `full` — полное декартово произведение. Если комбинаций больше `--max-combinations` (по умолчанию 60), раннер завершается с кодом `2` и подсказывает поднять лимит явно.

Устройства: пять базовых классов `android-phone`, `ios-phone`, `desktop`, `ipad`, `android-tablet`; `desktop-webkit` включается только явным указанием. Алиасы: `mobile` = оба телефона, `tablets` = оба планшета, `desktop` = desktop, `all` = пять базовых классов (без `desktop-webkit`). Десктопы всегда работают в landscape-профиле.

Состояния данных:

- `default` и `offline` встроены;
- `empty`, `edge`, `loading`, `error` должны быть описаны в `test-plan.json`: через `target.mockRoutes` (пустой ответ, длинные/специальные значения, задержка >= 2000 мс, статус >= 500 или явный маркер состояния в URL, заголовке или теле) либо через шаги `setStorage` с ключом, содержащим `state|scenario|fixture|mock`. Иначе комбинация честно получает статус `not_configured` и не запускается.

Ограничения и честные статусы:

- WebKit в Playwright — не реальный iOS Safari: нет Apple-железа, версии iOS, нативной клавиатуры, инерции скролла и реальной GPU-производительности. Это ограничение всегда показывается в отчёте.
- Chromium mobile — не реальное Android-устройство: нет OEM-браузера, радио, сенсоров и нативной производительности.
- Desktop-эмуляция запускается на машине разработчика; шрифты, GPU и устройства ввода могут отличаться.
- `cpuThrottle: 4` работает только в Chromium через CDP. В WebKit такая комбинация получает статус `skipped` с причиной, а не тихо исключается.
- Предупреждения layout (например, слишком маленький touch-target) дают статус `warn`, а не `failed`.

## 6. Разбор report.html и trace.zip

Артефакты по умолчанию лежат в `qa/.runs/`:

```text
qa/.runs/
  index.json                 # последние до 100 прогонов
  latest/report.html         # свежий HTML-отчёт
  latest/report.json         # свежий JSON-отчёт
  <runId>/report.html
  <runId>/report.json
  <runId>/<label>.webm       # видео упавшего кейса (или всех при --record-all)
  <runId>/<label>/failure.png
  <runId>/<label>/failure.json
  <runId>/<label>/trace.zip
  <runId>/<label>/...        # скриншоты, midframe, diff
```

`report.html` — один статический файл без CDN, внешних скриптов и абсолютных путей. В нём есть:

- сворачиваемый блок «Как читать отчет»: легенда статусов, объяснение `blockedExternal`, ограничения WebKit и три главные команды;
- сводка, баннер ограничений движков, usage и таблица активных/отключённых модулей;
- матрица комбинаций с фильтрами по устройству, ориентации, теме, состоянию данных и статусу;
- карта автообхода (экраны, переходы, пропущенные элементы) при `--explore`;
- карточки прогонов: шаги, SVG-график `frameDeltas` с порогом, visual diff с вкладками «Эталон / Новый / Diff», видео, `failure.png`, логи консоли, ошибки страницы, неудавшиеся запросы, битые изображения, `blockedExternal` и точная команда trace;
- у каждого упавшего теста — кнопка «Скопировать для ИИ». Она копирует готовый plain-text запрос: название теста, flow, устройство, ориентацию, ошибку, относительные пути к `report.json`, видео, скриншоту и trace, а также команду проверки `qa run --flow ... --devices ... --orientation ...`.

Статусы: `passed` — всё прошло; `failed` — есть падение шага, проверки или диагностики; `warn` — прошло с некритичными предупреждениями; `skipped` — комбинация не запускалась (например, CPU-throttle в WebKit); `not_configured` — состояние данных не описано в плане.

`blockedExternal` — запросы к внешним хостам, которые заблокировал `network-guard`, чтобы прогон не обращался к реальным внешним сервисам и базам. Если хосты перечислены в `blockedExternal`, а приложение без них ломается, добавьте нужный хост в `allowHosts` осознанно или опишите ответ через `mockRoutes`.

Как смотреть trace:

```bash
npx playwright show-trace qa/.runs/<runId>/<label>/trace.zip
# точная команда для конкретного падения есть в report.html и в подсказке после qa run
```

Команда `qa report` печатает путь к `report.html` и пытается открыть его браузером ОС (`open`, `xdg-open` или `cmd start`); при неудаче печатает путь для ручного открытия. Флаги: `--no-open` (только путь), `--run <runId>` (конкретный прогон), `--path <file>` (конкретный HTML), `--root <dir>` (другой корень артефактов). Если отчёта ещё нет, команда завершается с кодом `2` и просит сначала выполнить `qa run`.

## 7. Как подключать ИИ

Встроенные промты не содержат markdown-символов и включают реальные абсолютные пути к текущей папке проекта и пакету qa-runner (`prompts/GENERATOR.md`, `prompts/FIX_BUGS.md`, `qa/schema.json`, `dist/cli.js`).

1. `qa init` — подготовить `qa/config.json`, `qa/schema.json`, `.gitignore` и безопасный `opencode.json` для headless `qa analyze` (или `--no-opencode-config`, чтобы пропустить).
2. `qa analyze` — основной путь: headless `opencode run` в изолированных задачах собирает `qa/test-plan.json` и проверяет его через `qa validate`. Для ручной генерации в чате с ИИ используйте запасной вариант `qa prompt generate --copy`: ИИ читает `prompts/GENERATOR.md` и `qa/schema.json`, сканирует проект, создаёт `qa/test-plan.json`, перечисляет недостающие `data-testid` и добивается `qa validate qa/test-plan.json` с кодом `0`.
3. `qa validate qa/test-plan.json` (обычно уже выполнено внутри `qa analyze`) и `qa run --preset fast` — первый прогон.
4. При падениях: кнопка «Скопировать для ИИ» в `report.html`, либо `qa prompt fix --copy`. Промт содержит путь к `report.json` и краткий список id упавших прогонов; ИИ читает `prompts/FIX_BUGS.md`, только `report.json` и указанные файлы кода, не удаляет тесты, чинит причину и перезапускает только упавший flow.
5. После изменений в коде: `qa prompt update` (или `qa prompt update --copy`) — промт инкрементального обновления `qa/test-plan.json` по `git diff`.

`--copy` пытается скопировать текст в буфер обмена ОС: `pbcopy` на macOS, `wl-copy` или `xclip` на Linux, `clip` на Windows. Если буфер недоступен, ошибка не роняет команду: промт в любом случае остаётся в stdout. Служебное сообщение о копировании выводится в stderr, поэтому stdout всегда можно безопасно перенаправить в файл или другую команду.

Правила безопасности: используйте только демо-аккаунты, демо-тенанты и мок-данные; не направляйте планы на production-базу; не коммитьте секреты в `qa/test-plan.json`; мутации описывайте через `mockRoutes`.

## 8. Частые проблемы и решения

| Проблема | Решение |
| --- | --- |
| `qa: command not found` | Выполните `npm run build && npm link` в папке пакета или запускайте `node /путь/к/qa-runner/dist/cli.js` |
| `qa run` пишет «план не найден» и выходит с кодом 2 | Выполните `qa init`, затем `qa analyze` (или `qa prompt generate --copy`) и создайте `qa/test-plan.json`; либо разово укажите `qa run --url <url>` |
| Воркер `qa analyze` долго не завершается | По умолчанию таймаута нет; ограничьте один вызов явно: `qa analyze --task-timeout-ms 300000`, а при ошибке смотрите лог из сообщения в `qa/.tmp/` |
| `qa analyze` пишет, что `opencode CLI не найден`, и выходит с кодом 2 | Выполните `qa doctor --install-opencode` (или `qa analyze --install-opencode`), либо установите вручную: `brew install anomalyco/tap/opencode-v2` или `curl -fsSL https://opencode.ai/v2/install | bash`; затем перезапустите команду. В TTY можно запустить без флага — команда спросит подтверждение. Если бинарник лежит в нестандартном месте, задайте `QA_OPENCODE_BIN=/путь/к/opencode` |
| `qa analyze --no-interactive` не устанавливает `opencode` сам | Это ожидаемо: без `--install-opencode` в не-TTY/`--no-interactive` команда не задаёт вопросов и не ставит ПО. Добавьте `--install-opencode` или установите вручную |
| В терминале `qa run` задаёт вопросы мастера или показывает пост-меню | Это интерактивный режим в TTY (голый `qa run` без аргументов всегда запускает мастер, даже при наличии `qa/config.json`; после прогона показывается пост-меню); для скриптов добавьте `--no-interactive` или любые флаги запуска (`--preset fast`) |
| `qa run` падает на экране логина/авторизации или возвращает `401`/`403` | Подготовьте тестовую авторизацию: `qa analyze --no-interactive --auth-mode auto` (или `mock-session`/`storage-state`/`dev-bypass`/`staging-seed`/`manual-telegram`; в TTY можно через мастер). План получит `mockRoutes`/`seed`/`devBypass`/`staging` или `storageStatePath`, а сгенерированные файлы `qa/.auth/` будут добавлены в `.gitignore`. Реальные токены/БД не используются |
| `dev-bypass` завершился с кодом `2` | Режим разрешён только для `http(s)://localhost`, `127.0.0.1` или `::1`, при `NODE_ENV != production` и `devOnly: true` в `target.auth.devBypass`. Для внешнего/staging-стенда используйте `staging-seed` или `manual-telegram` |
| `staging-seed` пишет «blocked without explicit --auth-allow-external» (код `2`) | Seed/reset указывают на внешний/prod-хост. Убедитесь, что стенд изолированный, и передайте `--auth-allow-external` (в мастере подтвердите явно); для локального стенда используйте `localhost`/`127.0.0.1` или относительные `/path` |
| `qa auth --manual` сразу завершился с кодом `2` в CI/не-TTY | Для неинтерактивного подтверждения добавьте `--confirm-selector <css>`; либо выполните `qa auth --manual` в TTY. Для `qa analyze`/`qa run --auth-mode manual-telegram` в не-TTY можно заранее сохранить `qa/.auth/storage-state.json` |
| `qa auth --manual` пишет «storageState is empty» или ошибку схемы (код `2`) | Войдите в открытом браузере до подтверждения: в storageState должны появиться cookies или `origins[].localStorage`. Файл сохраняется только после проверки схемы и непустоты; при `SIGINT`/`SIGTERM` не сохраняется |
| `qa run` пишет `Invalid storageState schema` или `cannot read storageStatePath` (код 2) | Проверьте, что `target.storageStatePath` — относительный путь внутри проекта, файл существует и содержит валидный Playwright storageState (`{"cookies": [...], "origins": [...]}`); пересоздайте его через `qa auth --manual` или `qa analyze --auth-mode storage-state` |
| `Executable doesn't exist ... playwright` | Установите браузеры: `npx playwright install chromium webkit` |
| Все кейсы `not_configured` | Опишите состояния `empty/edge/loading/error` через `mockRoutes` или `setStorage` в плане |
| В отчёте много `blockedExternal` и приложение не работает | Добавьте действительно нужный хост в `target.allowHosts` или замокайте запрос через `mockRoutes` |
| `Matrix full: ... exceed --max-combinations=60` | Поднимите лимит явно: `--max-combinations 200` (или используйте `pairwise`) |
| WebKit-комбинации со статусом `skipped` | Это ожидаемо для `cpuThrottle: 4` (CDP есть только в Chromium); уберите throttling для WebKit или используйте Chromium |
| `qa init` не обновил `qa/config.json` или `opencode.json` | Файл уже существовал и сохранён (статус `preserved`); используйте `qa init --force` (план при этом не перезаписывается) |
| Порт 5173 занят или сервер не стартует | Если по `baseUrl` уже отвечает сервер, он переиспользуется; иначе измените `baseUrl`/`serverCommand` в `qa/config.json` или в плане |
| `qa validate` показывает ошибки схемы | Читайте сообщения с путём поля; сверяйтесь с `qa/schema.json` и `prompts/GENERATOR.md`, сырые CSS-селекторы запрещены |
| `qa report` не находит отчёт | Сначала выполните `qa run`; проверьте `--run`, `--path` или `--root`; старые отчёты в `.runs/` поддерживаются как fallback |
| Visual diff показывает отличия | Откройте вкладки «Эталон / Новый / Diff» в отчёте; если изменение ожидаемое, обновите эталоны `--update-baselines` |
| Переносы/шрифты отличаются на другой ОС | Скриншотные эталоны чувствительны к платформе; запускайте baseline-прогоны в том же окружении или задавайте допуск `maxDiffRatio` |
| `--copy` не копирует, но команда успешна | Буфер обмена недоступен (например, нет `xclip`/`wl-copy` в Linux без GUI); текст промта уже выведен в stdout |
| Ошибки консоли валят прогон | Исправьте ошибку в приложении или добавьте безопасный шаблон в `ignoreConsolePatterns` плана |
| Не удаётся открыть trace.zip | Установите зависимости и запустите точную команду из отчёта: `npx playwright show-trace <относительный путь>/trace.zip` |

## 9. Карта расширений

Архитектура разделена на контракты, драйверы, цели, плагины и репортёры.

| Слой | Где находится | Как расширять |
| --- | --- | --- |
| Схема плана | `src/contracts/schema.ts`, `qa/schema.json` | Новые поля и типы целей; после изменения схемы обновляйте `qa/schema.json` через `qa export-schema --out qa/` |
| Драйверы устройств | `src/drivers/types.ts` (`DeviceDriver`), `src/drivers/playwrightDriver.ts`, `src/drivers/devices.ts` | Будущие нативные драйверы `driver-ios-sim`, `driver-appium`, `driver-maestro` реализуют контракт `DeviceDriver` и регистрируются в целевом слое |
| Цели | `src/targets/index.ts`, `types.ts`, `vitePwaTarget.ts`, `webUrlTarget.ts`, `stubs.ts`, `serverManager.ts` | `ios-native`, `android-native`, `desktop-app` уже зарезервированы в схеме и обслуживаются заглушками; подключите реальный адаптер в `createTargetAdapter` |
| Плагины и модули | `src/plugins/index.ts`, `src/core/pluginRegistry.ts` | Плагин `QaPlugin` видов `guard`, `probe`, `module`, `reporter`; хуки `onBeforeRun`, `onContextCreate`, `onBeforeStep`, `onAfterStep`, `onAfterFlow`, `onFailure`, `onReport`; команды шагов через `commands` |
| Матрица и обход | `src/modules/matrix.ts`, `src/modules/explorer.ts` | Новые стратегии/факторы матрицы и логика BFS-обхода |
| Репортёры | `src/reporters/jsonReporter.ts`, `htmlReporter.ts`, `reportTypes.ts` | JSON-схема отчёта `schemaVersion 1`, статический HTML, облачная заглушка |
| ИИ-промты | `src/prompts.ts`, `prompts/GENERATOR.md`, `prompts/FIX_BUGS.md` | Шаблоны промтов и инструкции для агентов |
| Конфиг и пресеты | `src/projectConfig.ts` | Дефолты `qa/config.json`, автодетект стека, пресеты `fast`/`full`, слияние приоритетов |
| Оформление терминала | `src/ui.ts` | Цвета с учётом TTY/`NO_COLOR`, бейджи статусов, разделители и обрезка строк по ширине терминала |
| Облако и подписка | `src/reporters/cloudReporterStub.ts`, `src/core/entitlement.ts` | `reporter-cloud` по умолчанию выключен, проверяет `entitlement.cloudUpload` и переменную `QA_CLOUD_ENDPOINT`, готовит payload `qa-cloud-upload-request` локально и ничего не отправляет; включение: `--modules reporter-cloud`. Реальная загрузка подключается в будущем без изменения отчёта |

Будущие нативные драйверы и облачная загрузка не меняют формат плана и отчёта: план уже поддерживает `ios-native`, `android-native`, `desktop-app`, а `QaReport` и `reporter-cloud` готовы к появлению реального транспорта.
