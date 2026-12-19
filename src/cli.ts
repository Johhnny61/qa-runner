#!/usr/bin/env node
import { spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ANALYZE_DEFAULT_CONCURRENCY,
  ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS,
  ANALYZE_DEFAULT_MODEL,
  AUTH_MANUAL_DEFAULT_TIMEOUT_MS,
  AUTH_STORAGE_STATE_REL,
  ensureOpencodeAvailable,
  inspectOpencode,
  parseAnalyzeArgs,
  parseAuthEndpointOption,
  parseAuthUrlOption,
  parseSelectorOption,
  runAnalyze,
  runManualBootstrap,
  suggestManualAuthUrl,
  type AnalyzeOptions,
  type OpencodeAvailability,
} from "./analyze.js";
import { writeJsonSchema } from "./contracts/exportJsonSchema.js";
import { TestPlanSchema, isLocalAuthHostname } from "./contracts/schema.js";
import {
  DEFAULT_ARTIFACT_ROOT,
  MANUAL_STORAGE_STATE_REL,
  RUN_AUTH_MODES,
  RunnerConfigError,
  runPlan,
  type RunAuthMode,
  type RunOverrides,
} from "./engine/runner.js";
import {
  buildPrompt,
  copyToClipboard,
  PROMPT_MODES,
  type PromptMode,
} from "./prompts.js";
import {
  findDefaultPlanPath,
  initProject,
  loadProjectConfig,
  parsePresetName,
  QA_TEST_PLAN_PATH,
  resolveRunOverrides,
  saveProjectConfig,
  type RunPresetName,
} from "./projectConfig.js";
import { createUi } from "./ui.js";
import {
  isWizardSupported,
  promptAnalyzeNextAction,
  promptRunNextAction,
  runAnalyzeWizard,
  runWizard,
  WizardCancelledError,
  type WizardAuthSelection,
} from "./wizard.js";

const EXIT_OK = 0;
const EXIT_FAILURE = 1;
const EXIT_CONFIG = 2;

const outUi = createUi(process.stdout);
const errUi = createUi(process.stderr);

const USAGE = `qa-runner — кросс-платформенный QA в терминале

Использование:
  qa <команда> [аргументы] [опции]
  qa --help

Команды:
  qa init [--force] [--opencode-config | --no-opencode-config]
      Подготовить текущую папку: определить Vite/PWA по package.json и vite.config
      (иначе режим web-url с подсказкой), создать qa/schema.json и qa/config.json
      с дефолтами (devices, orientation, serverCommand, baseUrl, disabledModules),
      добавить qa/.runs/ в .gitignore и создать безопасный шаблон opencode.json(c)
      для headless qa analyze (правила ask/deny для *.env и секретов).
      Существующие qa/config.json и opencode.json(c) сохраняются без --force;
      test-plan.json не изменяется. --no-opencode-config пропускает создание
      OpenCode-конфига (статус skipped); --opencode-config включает его явно.

  qa prompt <generate|update|fix> [--copy]
      Вывести чистый plain-text промт для ИИ с реальными путями к текущей папке
      и пакету qa-runner. Флаг --copy дополнительно копирует текст в буфер обмена ОС
      (pbcopy, wl-copy/xclip, clip); при недоступности буфера промт остаётся в stdout.
        generate   прочитать prompts/GENERATOR.md и qa/schema.json, создать qa/test-plan.json
        update     инкрементально обновить qa/test-plan.json по git diff
        fix        разобрать падения из qa/.runs/latest/report.json

  qa validate [path]
      Проверить план по схеме (по умолчанию qa/test-plan.json, затем test-plan.json).

  qa export-schema [--out <dir>]
      Записать актуальную JSON-схему в <dir>/schema.json (по умолчанию qa/).

  qa doctor [--install-opencode] [--no-interactive]
      Проверить наличие opencode CLI в PATH и известных каталогах
      (~/.opencode/bin и др.), показать путь и версию opencode --version.
      Если CLI не найден: в TTY или с --install-opencode предложит/выполнит
      установку через brew или официальный скрипт; без --install-opencode
      в не-TTY/--no-interactive вернёт ошибку с инструкцией.

  qa run [plan] [опции]
      Запустить план (по умолчанию qa/test-plan.json, затем test-plan.json).
      Без плана и без --url печатает подсказку быстрого старта и выходит с кодом 2.
      С --url без плана запускает минимальный web-url smoke (goto + checkLayout).

      Интерактивный мастер (только в TTY):
        qa run --wizard (или -i)  пресет, цель, устройства, ориентация, матрица,
                                  тестовая авторизация (A/B/C), explore/headed/record-all,
                                  сводка перед запуском
        --no-interactive          не запускать мастер и пост-меню (CI, пайпы, тесты)
        Голый qa run в TTY всегда запускает мастер сам (qa/config.json не обязателен).
        В не-TTY или при передаче любых явных флагов/аргументов мастер не запускается.
        После прогона в TTY (без --no-interactive) показывается умное меню:
        при падениях — qa report, trace первого падения (если есть trace.zip),
        qa prompt fix --copy, qa analyze для обновления локаторов или выход;
        если всё PASS — qa report или выход.

      Пресеты:
        --preset fast               ios-phone,android-phone; portrait; matrix smoke; без explore
        --preset full               all; orientation both; matrix pairwise; с explore

      Приоритет: явные флаги > --preset > qa/config.json > план.
      qa/config.json (если есть) задаёт дефолты: devices, orientation, baseUrl,
      serverCommand, disabledModules.

      Опции запуска:
        --plan <path>               Путь к плану
        --wizard, -i                Интерактивный мастер (только TTY)
        --no-interactive            Явно запретить мастер
        --preset <fast|full>        Готовый профиль запуска
        --target <type>             vite-pwa | web-url | ios-native | android-native | desktop-app
        --url <url>                 Живой URL (включает web-url и убирает serverCommand)
        --devices <list>            Классы/алиасы через запятую: all, mobile, tablets, desktop,
                                    android-phone, ios-phone, ipad, android-tablet, desktop-webkit
        --orientation <value>       portrait | landscape | both
        --flow <id>                 Только один flow id (верхнеуровневые steps — flow "main")
        --modules <list>            Allowlist плагинов/модулей через запятую
        --disable-modules <list>    Denylist плагинов/модулей (побеждает --modules)
        --matrix <strategy>         smoke | pairwise | full (по умолчанию smoke)
        --states <list>             Состояния данных: default, empty, edge, loading, error, offline
        --max-combinations <n>      Жёсткий лимит комбинаций (по умолчанию 60)
        --explore                   Включить BFS-обход UI (module-explorer)
        --max-depth <n>             Глубина обхода (по умолчанию 2)
        --max-actions <n>           Максимум действий обхода (по умолчанию 25)
        --max-time-ms <ms>          Бюджет времени обхода в мс (по умолчанию 30000)
        --allow-destructive         Разрешить обходу нажимать destructive-элементы
        --headed                    Показывать окна браузера
        --record-all                Сохранять видео и для успешных кейсов
        --update-baselines          Перезаписать эталоны qa/baselines текущими скриншотами
        --auth-mode <mode>          Стратегия тестовой авторизации: off (не менять план) |
                                    dev-bypass (A, только localhost/127.0.0.1) |
                                    staging-seed (B, seed/reset изолированного стенда) |
                                    manual-telegram (C, ручной вход + storageState) |
                                    storage-state
        --auth-seed-url <url>       Seed endpoint для staging-seed (http(s) URL или /path)
        --auth-reset-url <url>      Reset endpoint для staging-seed (http(s) URL или /path)
        --auth-allow-external       Явно подтвердить внешний/prod стенд для staging-seed
        --manual-auth               Алиас --auth-mode manual-telegram: открыть headed-браузер
        --auth-url <url>            URL для ручного входа (по умолчанию baseUrl плана/конфига)
        --auth-telegram-selector <css>  CSS-селектор кнопки Telegram (опционально)
        --auth-confirm-selector <css>   CSS-селектор подтверждения входа (опционально)
        --auth-timeout-ms <ms>      Таймаут ручного входа в мс (по умолчанию 180000)

  qa analyze [опции]
      Автоанализ проекта через headless opencode run с изоляцией контекста:
      3 изолированные задачи в qa/.tmp/ (stack-routes.json, selectors.json,
      flows.json), а с --auth-mode (off | auto | mock-session | storage-state |
      dev-bypass | staging-seed | manual-telegram) — изолированная задача auth
      в qa/.tmp/auth.json (auth-guard, ключи storage/cookies, auth-маршруты;
      без реальной БД и внешних OAuth-запросов).
      Три стратегии тестовой авторизации:
        A dev-bypass     — scaffold qa/.auth/dev-bypass.{json,md}; только DEV и
                           localhost/127.0.0.1/::1, никогда не попадает в prod-сборку.
        B staging-seed   — --auth-seed-url/--auth-reset-url для изолированного стенда;
                           внешний/prod URL блокируется (код 2) без --auth-allow-external.
        C manual-telegram — headed-bootstrap (qa auth --manual): ручной вход/клик по
                           кнопке Telegram, подтверждение Enter или селектором,
                           сохранение qa/.auth/storage-state.json (в .gitignore) и
                           подстановка target.storageStatePath в план.
      Локальная сборка qa/test-plan.json по qa/schema.json,
      проверка qa validate и точечные исправления по тексту ошибки валидатора.
      Перед запуском проверяет opencode в PATH и ~/.opencode/bin и др.;
      если CLI не найден, в TTY спросит подтверждение установки (brew или
      официальный скрипт), а в не-TTY/--no-interactive вернёт инструкцию и код 2.
      Флаг --install-opencode разрешает автоустановку без вопроса (для CI/скриптов).

      Интерактивный мастер (только в TTY):
        qa analyze --wizard (или -i)  модель, concurrency, max-fix-attempts,
                                     тестовая авторизация (--auth-mode),
                                     режим (обычный/dry-run), --keep-tmp
        --no-interactive             не запускать мастер (CI, пайпы, тесты)
        Голый qa analyze в TTY запускает мастер сам.
        В не-TTY или при передаче флагов (--model, --concurrency,
        --max-fix-attempts, --task-timeout-ms, --auth-mode, --auth-seed-url,
        --auth-reset-url, --auth-allow-external, --manual-auth, --auth-url,
        --auth-telegram-selector, --auth-confirm-selector, --auth-timeout-ms,
        --dry-run, --keep-tmp) мастер не запускается.
        После успешного анализа в TTY можно выполнить qa validate или
        qa run --preset fast.

        --model <provider/model>    Модель opencode (по умолчанию opencode/deepseek-v4.1-flash-free)
        --concurrency <n>           Параллельных воркеров (по умолчанию 2)
        --max-fix-attempts <n>      Лимит точечных исправлений (по умолчанию 2)
        --task-timeout-ms <ms>      Лимит времени одного opencode run в мс
                                    (0 или не задано — без ограничения)
        --auth-mode <mode>          Тестовая авторизация: off (по умолчанию) |
                                    auto | mock-session | storage-state |
                                    dev-bypass (A) | staging-seed (B) |
                                    manual-telegram (C).
                                    auto ищет auth-guard/маршруты и выбирает mock-session
                                    (mockRoutes + synthetic seed localStorage/sessionStorage/
                                    cookies) или storage-state (Playwright storageState
                                    qa/.auth/storage-state.json с проверкой схемы);
                                    dev-bypass — только localhost/127.0.0.1/::1 и DEV,
                                    scaffold в qa/.auth/dev-bypass.md без правки кода;
                                    staging-seed — seed/reset изолированного стенда,
                                    внешний URL требует --auth-allow-external, иначе код 2;
                                    manual-telegram — headed-вход (Telegram) и сохранение
                                    qa/.auth/storage-state.json (в .gitignore).
        --auth-seed-url <url>       Seed endpoint для staging-seed (http(s) URL или /path)
        --auth-reset-url <url>      Reset endpoint для staging-seed (http(s) URL или /path)
        --auth-allow-external       Явно подтвердить внешний/prod стенд для staging-seed
        --manual-auth               Алиас --auth-mode manual-telegram
        --auth-url <url>            URL для ручного входа (по умолчанию baseUrl плана/конфига)
        --auth-telegram-selector <css>  CSS-селектор кнопки Telegram (опционально)
        --auth-confirm-selector <css>   CSS-селектор подтверждения входа (опционально)
        --auth-timeout-ms <ms>      Таймаут ручного входа в мс (по умолчанию ${AUTH_MANUAL_DEFAULT_TIMEOUT_MS})
        --keep-tmp                  Не удалять qa/.tmp/ после завершения
        --dry-run                   Показать план задач без вызовов opencode и записи файлов
        --install-opencode          Установить opencode, если он не найден (brew или
                                    официальный скрипт), без интерактивного вопроса
        --wizard, -i                Запустить интерактивный мастер (только TTY)
        --no-interactive            Явно запретить мастер и вопросы установки

  qa auth --manual [опции]
      Ручной bootstrap тестовой сессии (стратегия C manual-telegram):
      открывает headed-браузер Playwright на baseUrl из плана/--url, опционально
      нажимает кнопку входа Telegram, ждёт подтверждения в терминале (Enter)
      или появления CSS-селектора авторизации, затем проверяет и сохраняет
      Playwright storageState в qa/.auth/storage-state.json (добавляется в
      .gitignore) и обновляет target.storageStatePath в плане.
      SIGINT/SIGTERM безопасно закрывают браузер без сохранения (код 2).
        --manual                     Обязательный флаг: ручной headed-вход
        --url <url>                  URL входа (по умолчанию baseUrl плана)
        --plan <path>                План для обновления/URL (по умолчанию qa/test-plan.json)
        --telegram-selector <css>    CSS-селектор кнопки Telegram (алиас --auth-telegram-selector)
        --confirm-selector <css>     CSS-селектор подтверждения входа (алиас --auth-confirm-selector)
        --timeout-ms <ms>            Таймаут ожидания подтверждения (по умолчанию ${AUTH_MANUAL_DEFAULT_TIMEOUT_MS})
        --no-attach                  Не обновлять план
        --no-interactive             Не ждать Enter в терминале (нужен --confirm-selector)

  qa report [опции]
      Напечатать путь report.html и открыть его в браузере ОС.
        --path <file>               Конкретный report.html (по умолчанию qa/.runs/latest/report.html)
        --run <runId>               Открыть qa/.runs/<runId>/report.html
        --root <dir>                Корень артефактов (по умолчанию qa/.runs)
        --no-open                   Только напечатать путь, не открывать браузер

  qa --help, -h
      Показать эту справку.

Примеры:
  qa init
  qa prompt generate --copy
  qa validate qa/test-plan.json
  qa run --preset fast
  qa run --wizard
  qa run --no-interactive --preset fast
  qa run --preset full --max-combinations 120
  qa run --devices mobile,tablets --orientation both --matrix pairwise
  qa run --flow login-flow --url https://staging.example.test --headed --record-all
  qa doctor
  qa analyze --dry-run
  qa analyze --wizard
  qa analyze --no-interactive --model opencode/deepseek-v4.1-flash-free --concurrency 2
  qa analyze --no-interactive --auth-mode auto
  qa analyze --no-interactive --auth-mode mock-session
  qa analyze --no-interactive --auth-mode storage-state
  qa analyze --no-interactive --auth-mode dev-bypass
  qa analyze --no-interactive --auth-mode staging-seed --auth-seed-url http://127.0.0.1:5173/api/qa/seed --auth-reset-url http://127.0.0.1:5173/api/qa/reset
  qa analyze --no-interactive --auth-mode manual-telegram --auth-url http://localhost:5173
  qa auth --manual --url http://localhost:5173
  qa auth --manual --telegram-selector '[data-testid="telegram-login"]' --confirm-selector '[data-testid="dashboard"]'
  qa analyze --install-opencode
  qa analyze --task-timeout-ms 300000
  qa prompt update
  qa prompt fix --copy
  qa report
  qa report --run <runId> --no-open
  qa export-schema --out qa/

Коды выхода: 0 — успех, 1 — есть упавшие тесты, 2 — ошибка конфигурации или аргументов.`;

const RUN_USAGE = `qa run — запуск QA-плана

Использование:
  qa run [plan] [опции]
  qa run --wizard
  qa run --no-interactive [опции]

Интерактивный мастер (только TTY):
  --wizard, -i       Пресет (fast/full/вручную), цель, устройства, ориентация,
                     матрица, тестовая авторизация A/B/C (dev-bypass/staging-seed/
                     manual-telegram), explore/headed/record-all, краткая сводка
                     перед запуском и опция сохранить дефолты в qa/config.json.
  --no-interactive   Явно запретить мастер и пост-меню (CI, пайпы, тесты).
  Голый qa run в TTY всегда запускает мастер сам (qa/config.json не обязателен).
  В не-TTY или при передаче явных флагов запуска (пресет, фильтры, --plan,
  --url и т.п.) мастер не запускается — прогон идёт напрямую.

Пост-меню после прогона (только в TTY и без --no-interactive):
  При падениях:   qa report, открыть trace первого падения (если есть trace.zip),
                  qa analyze --auth-mode auto при падении на auth-экране
                  (подготовить тестовую авторизацию), qa prompt fix --copy
                  (скопировать и показать), qa analyze для обновления локаторов
                  или выход.
  Если всё PASS:  qa report или выход.
  В не-TTY и с --no-interactive печатаются только обычные подсказки.

Тестовая авторизация из плана и флагов A/B/C:
  qa run применяет target.storageStatePath / target.auth.storageStatePath
  (проверяет JSON-схему Playwright storageState) и target.auth.seed /
  target.auth.mockRoutes (mockRoutes + synthetic seed localStorage,
  sessionStorage, cookies) — без реальной БД и внешних OAuth-запросов.
  dev-bypass (A): только localhost/127.0.0.1/::1 и DEV; иначе код 2.
  staging-seed (B): POST seed перед прогоном и reset после; внешний/prod URL
  блокируется (код 2) без --auth-allow-external или target.auth.staging.allowExternal.
  manual-telegram (C): требует qa/.auth/storage-state.json (qa auth --manual).

Основные опции:
  --plan <path>              Путь к плану (по умолчанию qa/test-plan.json)
  --preset <fast|full>       Готовый профиль запуска
  --target <type>            vite-pwa | web-url | ios-native | android-native | desktop-app
  --url <url>                Живой URL (включает web-url и убирает serverCommand)
  --devices <list>           all, mobile, tablets, desktop, ios-phone, android-phone, ipad, ...
  --orientation <value>      portrait | landscape | both
  --matrix <strategy>        smoke | pairwise | full
  --explore                  Включить BFS-обход UI
  --headed                   Показывать окна браузера
  --record-all               Сохранять видео и для успешных кейсов
  --update-baselines         Перезаписать эталоны qa/baselines
  --auth-mode <mode>         off (не менять план) | dev-bypass | staging-seed |
                             manual-telegram | storage-state
  --auth-seed-url <url>      Seed endpoint для staging-seed (http(s) URL или /path)
  --auth-reset-url <url>     Reset endpoint для staging-seed (http(s) URL или /path)
  --auth-allow-external      Явно подтвердить внешний/prod стенд для staging-seed
  --manual-auth              Алиас --auth-mode manual-telegram (headed-вход)
  --auth-url <url>           URL ручного входа
  --auth-telegram-selector <css>, --auth-confirm-selector <css>, --auth-timeout-ms <ms>
  --flow, --modules, --disable-modules, --states, --max-* — см. qa --help

Коды выхода: 0 — успех, 1 — есть упавшие тесты, 2 — ошибка конфигурации или аргументов.`;

const ANALYZE_USAGE = `qa analyze — автоанализ проекта через headless opencode run

Использование:
  qa analyze [опции]
  qa analyze --wizard
  qa analyze --no-interactive [опции]

Интерактивный мастер (только TTY):
  --wizard, -i                Модель, concurrency, max-fix-attempts, режим
                              (обычный/dry-run), тестовая авторизация (--auth-mode:
                              A dev-bypass / B staging-seed / C manual-telegram,
                              а также off/auto/mock-session/storage-state) и --keep-tmp.
  --no-interactive            Явно запретить мастер (CI, пайпы, тесты).
  Голый qa analyze в TTY запускает мастер сам.
  В не-TTY или при передаче флагов (--model, --concurrency, --max-fix-attempts,
  --task-timeout-ms, --auth-mode, --auth-seed-url, --auth-reset-url,
  --auth-allow-external, --manual-auth, --auth-url, --auth-telegram-selector,
  --auth-confirm-selector, --auth-timeout-ms, --dry-run, --keep-tmp) мастер не запускается.
  Список моделей берётся из opencode models (таймаут до 5 сек); если он
  недоступен или пуст — используется модель по умолчанию и ручной ввод.
  После успешного анализа в TTY можно сразу выбрать: выйти, qa validate
  или qa run --preset fast.

Опции:
  --model <provider/model>    Модель для opencode run
                              (по умолчанию ${ANALYZE_DEFAULT_MODEL})
  --concurrency <n>           Число параллельных воркеров (по умолчанию ${ANALYZE_DEFAULT_CONCURRENCY})
  --max-fix-attempts <n>      Максимум точечных исправлений по ошибке qa validate
                              (по умолчанию ${ANALYZE_DEFAULT_MAX_FIX_ATTEMPTS})
  --task-timeout-ms <ms>      Лимит времени на один вызов opencode run в мс
                              (0 или не задано — без ограничения; по умолчанию
                              воркер работает до завершения или ошибки)
  --auth-mode <mode>          Тестовая авторизация для E2E-прогонов:
                                off           выключено (по умолчанию)
                                auto          найти auth-guard/маршруты и выбрать
                                              mock-session или storage-state
                                mock-session  mockRoutes + synthetic seed
                                              (localStorage/sessionStorage/cookies)
                                storage-state Playwright storageState в
                                              qa/.auth/storage-state.json
                                dev-bypass    A: локальный DEV-обход только для
                                              localhost/127.0.0.1/::1; scaffold в
                                              qa/.auth/dev-bypass.{json,md}, код проекта
                                              не меняется, в prod-сборку не попадает
                                staging-seed  B: seed/reset изолированного стенда
                                              (--auth-seed-url/--auth-reset-url);
                                              внешний/prod URL блокируется (код 2)
                                              без --auth-allow-external
                                manual-telegram C: headed-вход Telegram + сохранение
                                              qa/.auth/storage-state.json (в .gitignore)
                                              и target.storageStatePath в плане
                              Добавляет изолированную задачу auth в qa/.tmp/auth.json:
                              поиск auth-guard, ключей storage/cookies и auth-маршрутов
                              в коде проекта, без реальной БД и внешних OAuth-запросов.
                              Реальные токены/секреты не используются — только
                              синтетические placeholder-значения qa-mock-*.
  --auth-seed-url <url>       Seed endpoint для staging-seed (http(s) URL или /path)
  --auth-reset-url <url>      Reset endpoint для staging-seed (http(s) URL или /path)
  --auth-allow-external       Явно подтвердить внешний/prod стенд для staging-seed
  --manual-auth               Алиас --auth-mode manual-telegram
  --auth-url <url>            URL ручного входа (по умолчанию baseUrl плана/конфига)
  --auth-telegram-selector <css>  CSS-селектор кнопки Telegram (опционально)
  --auth-confirm-selector <css>   CSS-селектор подтверждения входа (опционально)
  --auth-timeout-ms <ms>      Таймаут ручного входа в мс (по умолчанию ${AUTH_MANUAL_DEFAULT_TIMEOUT_MS})
  --keep-tmp                  Не удалять qa/.tmp/ после завершения
  --dry-run                   Показать задачи и пути без вызовов opencode и записи
  --install-opencode          Если opencode не найден — установить через brew
                              (если доступен) или официальный скрипт установки
                              (curl -fsSL https://opencode.ai/v2/install | bash)
                              без интерактивного подтверждения
  --wizard, -i                Запустить интерактивный мастер (только TTY)
  --no-interactive            Не запускать мастер и не задавать вопросов установки
  -h, --help                  Показать эту справку

Проверка opencode:
  Перед анализом (кроме --dry-run) opencode ищется в PATH и известных
  каталогах (~/.opencode/bin, ~/.local/bin, /opt/homebrew/bin, /usr/local/bin),
  затем проверяется opencode --version. Если CLI не найден:
    - в TTY без --no-interactive: запрашивается подтверждение установки;
    - в не-TTY или с --no-interactive без --install-opencode: ошибка с
      инструкцией (код 2), без зависания и без установки;
    - с --install-opencode: установка выполняется автоматически, после чего
      путь добавляется в PATH для воркеров и перепроверяется opencode --version.
  После запуска в сводке выводится статус OpenCode: found|installed и версия/путь.

Задачи в qa/.tmp/ (каждый воркер пишет только свой файл):
  stack-routes.json           package.json, vite.config, маршруты, API
  selectors.json              существующие data-testid, роли, недостающие testId
  flows.json                  короткие flows по ключевым экранам (локаторы из qa/schema.json)
  auth.json                   только с --auth-mode: auth-guard, ключи storage/cookies,
                              auth-маршруты и mockRoutes/seed для тестовой авторизации

Результат: qa/test-plan.json, проверенный qa validate; при ошибке — не более
--max-fix-attempts вызовов opencode run только с текстом ошибки валидатора.
При тестовой авторизации план получает target.mockRoutes/target.auth.seed
(mock-session), target.storageStatePath/target.auth.storageStatePath
(storage-state/manual-telegram) или target.auth.devBypass/target.auth.staging
(dev-bypass/staging-seed); сгенерированные файлы сессии кладутся в qa/.auth/
и добавляются в .gitignore.
В конце печатается краткий итог и список недостающих data-testid.

Коды выхода: 0 — успех, 1 — ошибка выполнения/opencode, 2 — ошибка аргументов или конфигурации.`;

const AUTH_USAGE = `qa auth — ручной bootstrap тестовой сессии (manual-telegram)

Использование:
  qa auth --manual [опции]

Открывает headed-браузер Playwright на baseUrl из плана/--url, опционально
нажимает кнопку входа Telegram, ждёт подтверждения в терминале (Enter) или
появления CSS-селектора авторизации, проверяет и сохраняет Playwright
storageState в ${AUTH_STORAGE_STATE_REL} (qa/.auth/ в .gitignore),
обновляет target.storageStatePath в плане. Пароли/OTP не автоматизируются
и не логируются. SIGINT/SIGTERM закрывают браузер без сохранения (код 2).

Опции:
  --manual                     Обязательный флаг ручного headed-входа
  --url <url>                  URL входа (по умолчанию baseUrl плана/конфига)
  --plan <path>                План для URL/обновления (по умолчанию qa/test-plan.json)
  --telegram-selector <css>    CSS-селектор кнопки Telegram (алиас --auth-telegram-selector)
  --confirm-selector <css>     CSS-селектор подтверждения (алиас --auth-confirm-selector)
  --timeout-ms <ms>            Таймаут ожидания подтверждения
                               (по умолчанию ${AUTH_MANUAL_DEFAULT_TIMEOUT_MS})
  --no-attach                  Не обновлять план
  --no-interactive             Не ждать Enter в терминале (нужен --confirm-selector)
  -h, --help                   Показать эту справку

Без --confirm-selector в не-TTY или с --no-interactive возвращает код 2.
Коды выхода: 0 — сессия сохранена и проверена, 2 — ошибка аргументов/URL/схемы
или прерывание сигналом.`;

const DOCTOR_USAGE = `qa doctor — проверка окружения для qa analyze

Использование:
  qa doctor [--install-opencode] [--no-interactive]

Проверяет:
  opencode CLI в PATH и известных каталогах (~/.opencode/bin, ~/.local/bin,
  /opt/homebrew/bin, /usr/local/bin), путь и версию через opencode --version.

Опции:
  --install-opencode    Если opencode не найден — установить через brew
                        (если доступен) или официальный скрипт установки
                        (curl -fsSL https://opencode.ai/v2/install | bash)
  --no-interactive      Не задавать вопросов подтверждения; без
                        --install-opencode при отсутствии opencode вернуть ошибку
  -h, --help            Показать эту справку

В TTY без --no-interactive при отсутствии opencode запрашивается подтверждение.
После установки проверяется opencode --version, путь добавляется в PATH.
Коды выхода: 0 — opencode найден/установлен, 1 — ошибка выполнения, 2 — ошибка аргументов или opencode не найден.`;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function displayPath(filePath: string): string {
  const rel = relative(process.cwd(), filePath);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : filePath;
}

function joinRelativePath(...parts: string[]): string {
  return parts
    .flatMap((part) => part.replace(/\\/g, "/").split("/"))
    .filter((part) => part && part !== ".")
    .join("/");
}

const INIT_USAGE = `qa init — подготовка проекта к запуску QA

Использование:
  qa init [--force] [--opencode-config | --no-opencode-config]

Создаёт:
  qa/schema.json              JSON-схема плана
  qa/config.json              дефолты проекта (Vite/PWA или web-url)
  opencode.json(c)            безопасный шаблон OpenCode для headless qa analyze
                              (по умолчанию; ask/deny для *.env и секретов)
  .gitignore                  добавляет qa/.runs/

Опции:
  --opencode-config           создать OpenCode-конфиг, если его ещё нет (режим по умолчанию)
  --no-opencode-config        не создавать OpenCode-конфиг (статус skipped)
  --skip-opencode-config      алиас для --no-opencode-config
  --force                     перезаписать существующие qa/config.json и OpenCode-конфиг
  -h, --help                  показать эту справку

Существующие qa/config.json и opencode.json(c) сохраняются без --force
(статус preserved); test-plan.json не изменяется.
Коды выхода: 0 — успех, 1 — ошибка выполнения, 2 — ошибка аргументов или конфигурации.`;

async function initCommand(args: readonly string[]): Promise<number> {
  let force = false;
  let opencodeConfig = true;
  for (const arg of args) {
    if (arg === "--force") {
      force = true;
    } else if (arg === "--opencode-config") {
      opencodeConfig = true;
    } else if (arg === "--no-opencode-config" || arg === "--skip-opencode-config") {
      opencodeConfig = false;
    } else if (arg === "-h" || arg === "--help") {
      console.log(INIT_USAGE);
      return EXIT_OK;
    } else {
      console.error(`Unknown option for qa init: ${arg}\n${INIT_USAGE}`);
      return EXIT_CONFIG;
    }
  }
  const result = await initProject(process.cwd(), { force, opencodeConfig });
  const detection = result.detection;
  console.log(`${outUi.bold("Тип проекта:")} ${detection.targetType} (${detection.reason})`);
  if (detection.targetType === "web-url") {
    console.log(
      outUi.dim(
        "Подсказка: Vite/PWA не обнаружен, выбран режим web-url. Укажите baseUrl в qa/config.json или запускайте qa run --url <url>.",
      ),
    );
  }
  console.log(`${outUi.bold("Schema:")} ${displayPath(result.schemaPath)}`);
  if (result.configWritten) {
    const action = result.configExisted ? "overwritten with --force" : "created";
    console.log(`${outUi.bold("Config:")} ${displayPath(result.configPath)} (${action})`);
  } else {
    console.log(
      `${outUi.bold("Config:")} ${displayPath(result.configPath)} already exists (preserved; use --force to overwrite)`,
    );
  }
  const opencodeAction =
    result.opencodeConfigStatus === "created"
      ? result.opencodeConfigExisted
        ? "created; overwritten with --force"
        : "created"
      : result.opencodeConfigStatus === "preserved"
        ? "preserved; use --force to overwrite"
        : "skipped";
  console.log(
    `${outUi.bold("OpenCode config:")} ${displayPath(result.opencodeConfigPath)} (${opencodeAction})`,
  );
  if (result.existingPlans.length > 0) {
    console.log(`${outUi.bold("Existing plan preserved:")} ${result.existingPlans.join(", ")}`);
  }
  console.log(
    result.gitignoreAdded
      ? `${outUi.bold(".gitignore:")} added qa/.runs/`
      : `${outUi.bold(".gitignore:")} qa/.runs/ already present`,
  );
  console.log(outUi.heading("Дальше:"));
  console.log(`  ${outUi.cyan("1. qa analyze")}            — автоанализ проекта и сборка qa/test-plan.json`);
  console.log(`  ${outUi.cyan("2. qa validate")}           — проверить qa/test-plan.json`);
  console.log(`  ${outUi.cyan("3. qa run --preset fast")}  — первый прогон`);
  console.log(`  ${outUi.cyan("4. qa report")}             — открыть отчёт`);
  console.log(
    outUi.dim("  Без opencode: qa prompt generate --copy → qa validate → qa run --preset fast"),
  );
  if (detection.targetType === "web-url") {
    console.log(
      outUi.dim("Для обычного сайта: укажите baseUrl в qa/config.json или запускайте qa run --url <url>."),
    );
  }
  return EXIT_OK;
}

async function promptCommand(args: readonly string[]): Promise<number> {
  let mode: PromptMode | undefined;
  let copy = false;
  for (const arg of args) {
    if (arg === "--copy") {
      copy = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log("Usage: qa prompt <generate|update|fix> [--copy]");
      return EXIT_OK;
    } else if ((PROMPT_MODES as readonly string[]).includes(arg)) {
      if (mode !== undefined) {
        console.error(`qa prompt accepts only one mode (got "${mode}" and "${arg}")\nUsage: qa prompt <generate|update|fix> [--copy]`);
        return EXIT_CONFIG;
      }
      mode = arg as PromptMode;
    } else {
      console.error(`Unknown argument for qa prompt: ${arg}\nUsage: qa prompt <generate|update|fix> [--copy]`);
      return EXIT_CONFIG;
    }
  }
  if (!mode) {
    console.error("Usage: qa prompt <generate|update|fix> [--copy]");
    return EXIT_CONFIG;
  }
  const text = await buildPrompt(mode, { cwd: process.cwd() });
  process.stdout.write(text);
  if (copy) {
    const copied = await copyToClipboard(text);
    if (copied.ok) {
      console.error(`Скопировано в буфер обмена (${copied.command}). Промт также выведен в stdout.`);
    } else {
      console.error("Буфер обмена недоступен; промт выведен в stdout.");
    }
  }
  return EXIT_OK;
}

async function validatePlan(args: readonly string[]): Promise<number> {
  if (args.includes("-h") || args.includes("--help")) {
    console.log("Usage: qa validate [path]\n  Validates a plan (default: qa/test-plan.json, then test-plan.json).");
    return EXIT_OK;
  }
  if (args.length > 1 || args.some((arg) => arg.startsWith("--"))) {
    console.error("Usage: qa validate [path]");
    return EXIT_CONFIG;
  }
  const filePath = resolve(process.cwd(), args[0] ?? findDefaultPlanPath(process.cwd()) ?? QA_TEST_PLAN_PATH);
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
  } catch (error) {
    console.error(`Config error: cannot read ${displayPath(filePath)}: ${errorMessage(error)}`);
    return EXIT_CONFIG;
  }

  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    console.error(`Config error: invalid JSON in ${displayPath(filePath)}: ${errorMessage(error)}`);
    return EXIT_CONFIG;
  }

  const parsed = TestPlanSchema.safeParse(data);
  if (!parsed.success) {
    const { issues } = parsed.error;
    console.error(`Config error: ${displayPath(filePath)} does not match schema (${issues.length} issues):`);
    for (const issue of issues.slice(0, 20)) {
      const issuePath = issue.path.length > 0 ? issue.path.map(String).join(".") : "(root)";
      console.error(`  ${issuePath}: ${issue.message}`);
    }
    if (issues.length > 20) console.error(`  ... and ${issues.length - 20} more`);
    return EXIT_CONFIG;
  }

  console.log(
    `OK: ${displayPath(filePath)} is valid (steps: ${parsed.data.steps.length}, flows: ${parsed.data.flows.length})`,
  );
  return EXIT_OK;
}

async function exportSchema(args: readonly string[]): Promise<number> {
  let outDir: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      console.log("Usage: qa export-schema [--out <dir>]\n  Writes <dir>/schema.json (default dir: qa).");
      return EXIT_OK;
    }
    if (arg === "--out") {
      const value = args[index + 1];
      if (!value) {
        console.error("Usage: qa export-schema --out <dir>");
        return EXIT_CONFIG;
      }
      outDir = value;
      index += 1;
    } else if (arg.startsWith("--out=")) {
      const value = arg.slice("--out=".length);
      if (!value) {
        console.error("Usage: qa export-schema --out <dir>");
        return EXIT_CONFIG;
      }
      outDir = value;
    } else {
      console.error("Usage: qa export-schema --out <dir>");
      return EXIT_CONFIG;
    }
  }

  const file = await writeJsonSchema(outDir ?? "qa");
  console.log(`Schema written: ${displayPath(file)}`);
  return EXIT_OK;
}

/** Best-effort OS browser launch; never throws, resolves false on any failure. */
function tryOpenInBrowser(filePath: string): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let command: string;
    let args: string[];
    if (process.platform === "darwin") {
      command = "open";
      args = [filePath];
    } else if (process.platform === "win32") {
      command = "cmd";
      args = ["/c", "start", "", filePath];
    } else {
      command = "xdg-open";
      args = [filePath];
    }
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let child: ReturnType<typeof spawn> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      try {
        child?.unref();
      } catch {
        // Child may already be gone.
      }
      resolvePromise(ok);
    };
    timer = setTimeout(() => finish(true), 2000);
    try {
      child = spawn(command, args, {
        stdio: "ignore",
        detached: process.platform !== "win32",
      });
      child.once("error", () => finish(false));
      child.once("exit", (code) => finish(code === 0));
    } catch {
      finish(false);
    }
  });
}

/** Best-effort trace viewer launch; resolves false if the command cannot be started. */
function openTraceInViewer(traceFile: string, traceRel: string): Promise<boolean> {
  console.log(`Trace: ${traceRel}`);
  console.log(`Команда: npx playwright show-trace ${traceRel}`);
  return new Promise<boolean>((resolvePromise) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      resolvePromise(ok);
    };
    timer = setTimeout(() => finish(true), 1500);
    try {
      const child = spawn(
        process.platform === "win32" ? "npx.cmd" : "npx",
        ["playwright", "show-trace", traceFile],
        {
          stdio: "ignore",
          detached: process.platform !== "win32",
        },
      );
      child.once("error", () => finish(false));
      child.once("spawn", () => {
        try {
          child.unref();
        } catch {
          // Child may already be gone.
        }
        finish(true);
      });
    } catch {
      finish(false);
    }
  }).then((ok) => {
    if (!ok) {
      console.log("Не удалось открыть trace viewer. Запустите команду выше вручную.");
    }
    return ok;
  });
}

async function reportCommand(args: readonly string[]): Promise<number> {
  let rootDir: string | undefined;
  let pathArg: string | undefined;
  let runId: string | undefined;
  let noOpen = false;
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: qa report [options]\n  --path <file>   Open a specific report.html (default: qa/.runs/latest/report.html)\n  --run <runId>   Open qa/.runs/<runId>/report.html\n  --root <dir>    Artifacts root for lookup (default: qa/.runs)\n  --no-open       Only print the report path",
      );
      return EXIT_OK;
    }
    if (arg === "--no-open") {
      noOpen = true;
      continue;
    }
    if (arg === "--path" || arg === "--run" || arg === "--root") {
      const value = args[index + 1];
      if (!value) {
        console.error(`Option ${arg} requires a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (arg === "--path") pathArg = value;
      else if (arg === "--run") runId = value;
      else rootDir = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--path=") || arg.startsWith("--run=") || arg.startsWith("--root=")) {
      const equals = arg.indexOf("=");
      const flag = arg.slice(0, equals);
      const value = arg.slice(equals + 1);
      if (!value) {
        console.error(`Option ${flag} requires a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (flag === "--path") pathArg = value;
      else if (flag === "--run") runId = value;
      else rootDir = value;
      continue;
    }
    console.error(`Unknown option: ${arg}\n${USAGE}`);
    return EXIT_CONFIG;
  }

  const cwd = process.cwd();
  const defaultRoot = resolve(cwd, DEFAULT_ARTIFACT_ROOT);
  let reportPath: string;
  if (pathArg) {
    reportPath = resolve(cwd, pathArg);
  } else if (runId) {
    const root = resolve(cwd, rootDir ?? DEFAULT_ARTIFACT_ROOT);
    reportPath = resolve(root, runId, "report.html");
  } else {
    const root = resolve(cwd, rootDir ?? DEFAULT_ARTIFACT_ROOT);
    reportPath = resolve(root, "latest", "report.html");
  }
  if (!existsSync(reportPath) && !pathArg && !runId && rootDir === undefined) {
    const legacy = resolve(cwd, ".runs", "latest", "report.html");
    if (existsSync(legacy)) reportPath = legacy;
  }
  if (!existsSync(reportPath)) {
    console.error(
      `Config error: report not found: ${displayPath(reportPath)} (expected ${displayPath(resolve(defaultRoot, "latest", "report.html"))}). Run "qa run" first.`,
    );
    return EXIT_CONFIG;
  }

  console.log(`Report: ${displayPath(reportPath)}`);
  if (noOpen) return EXIT_OK;
  const opened = await tryOpenInBrowser(reportPath);
  if (opened) {
    console.log(`Opened report.html in the default browser: ${displayPath(reportPath)}`);
  } else {
    console.log(`Could not open a browser automatically. Open this file manually: ${reportPath}`);
  }
  return EXIT_OK;
}

const RUN_VALUE_FLAGS = new Set([
  "--plan",
  "--preset",
  "--target",
  "--url",
  "--devices",
  "--orientation",
  "--flow",
  "--modules",
  "--disable-modules",
  "--matrix",
  "--states",
  "--max-combinations",
  "--max-depth",
  "--max-actions",
  "--max-time-ms",
  "--auth-mode",
  "--auth-seed-url",
  "--auth-reset-url",
  "--auth-url",
  "--auth-telegram-selector",
  "--auth-confirm-selector",
  "--auth-timeout-ms",
]);

const RUN_BOOLEAN_FLAGS = new Set([
  "--wizard",
  "--no-interactive",
  "--headed",
  "--record-all",
  "--update-baselines",
  "--explore",
  "--allow-destructive",
  "--auth-allow-external",
  "--manual-auth",
]);

function parseRunAuthMode(value: string): RunAuthMode {
  if ((RUN_AUTH_MODES as readonly string[]).includes(value)) return value as RunAuthMode;
  throw new RunnerConfigError(
    `Invalid value for --auth-mode: "${value}" (expected ${RUN_AUTH_MODES.join(" | ")})`,
  );
}

function parseIntegerFlag(flag: string, value: string, min: number): number {
  if (!/^\d+$/.test(value)) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min) {
    throw new RunnerConfigError(`Invalid value for ${flag}: "${value}" (expected integer >= ${min})`);
  }
  return parsed;
}

type MutableOverrides = { -readonly [K in keyof RunOverrides]: RunOverrides[K] };

const AUTH_FAILURE_PATTERN =
  /\b(?:login|log-in|signin|sign-in|auth|oauth|sso|unauthorized|unauthenticated|forbidden|access denied|login required|auth guard|session expired)\b|\b(?:401|403)\b|авторизац|логин|требуется вход/i;

function isAuthFailureSummary(summary: {
  readonly cases: readonly unknown[];
  readonly report?: { readonly runs?: readonly unknown[] } | undefined;
}): boolean {
  const failedCases = summary.cases.filter(
    (entry) =>
      typeof entry === "object" &&
      entry !== null &&
      (entry as { status?: unknown }).status === "failed",
  );
  if (failedCases.length === 0) return false;
  const chunks: string[] = [];
  for (const entry of failedCases) {
    const record = entry as Record<string, unknown>;
    for (const key of ["error", "reason", "label", "flowId"]) {
      const value = record[key];
      if (typeof value === "string") chunks.push(value);
    }
    if (Array.isArray(record.steps)) {
      for (const step of record.steps) {
        if (typeof step === "string") {
          chunks.push(step);
        } else if (step && typeof step === "object") {
          const stepRecord = step as Record<string, unknown>;
          for (const key of ["action", "error", "message", "url", "target", "name"]) {
            const value = stepRecord[key];
            if (typeof value === "string") chunks.push(value);
            else if (value && typeof value === "object") {
              try {
                chunks.push(JSON.stringify(value));
              } catch {
                // Ignore non-serializable metadata.
              }
            }
          }
        }
      }
    }
  }
  for (const run of summary.report?.runs ?? []) {
    if (!run || typeof run !== "object") continue;
    const record = run as Record<string, unknown>;
    if (record.status !== "failed") continue;
    for (const key of ["error", "reason", "flowId", "url", "steps", "diagnostics"]) {
      const value = record[key];
      if (typeof value === "string") chunks.push(value);
      else if (value !== undefined) {
        try {
          chunks.push(JSON.stringify(value));
        } catch {
          // Ignore non-serializable metadata.
        }
      }
    }
  }
  return AUTH_FAILURE_PATTERN.test(chunks.join("\n"));
}

function printRunStartHint(): void {
  console.error("Config error: план не найден (ожидался qa/test-plan.json или test-plan.json).");
  console.error("Быстрый старт:");
  console.error("  1. qa init");
  console.error("  2. qa prompt generate --copy");
  console.error("  3. qa run --preset fast");
  console.error("  4. qa report");
  console.error("Или разовый прогон без плана: qa run --url https://example.test");
}

async function runCommand(args: readonly string[]): Promise<number> {
  const cliOverrides: MutableOverrides = {};
  const positional: string[] = [];
  let presetName: RunPresetName | undefined;
  let wizardRequested = false;
  let noInteractive = false;
  let authUrl: string | undefined;
  let authTelegramSelector: string | undefined;
  let authConfirmSelector: string | undefined;
  let authTimeoutMs: number | undefined;

  const setValue = (flag: string, value: string): boolean => {
    switch (flag) {
      case "--plan":
        cliOverrides.planPath = value;
        return true;
      case "--preset":
        presetName = parsePresetName(value);
        return true;
      case "--target":
        cliOverrides.target = value;
        return true;
      case "--url":
        cliOverrides.url = value;
        return true;
      case "--devices":
        cliOverrides.devices = value;
        return true;
      case "--orientation":
        cliOverrides.orientation = value;
        return true;
      case "--flow":
        cliOverrides.flow = value;
        return true;
      case "--modules":
        cliOverrides.modules = value;
        return true;
      case "--disable-modules":
        cliOverrides.disableModules = value;
        return true;
      case "--matrix":
        cliOverrides.matrix = value;
        return true;
      case "--states":
        cliOverrides.states = value;
        return true;
      case "--max-combinations":
        cliOverrides.maxCombinations = parseIntegerFlag(flag, value, 1);
        return true;
      case "--max-depth":
        cliOverrides.maxDepth = parseIntegerFlag(flag, value, 0);
        return true;
      case "--max-actions":
        cliOverrides.maxActions = parseIntegerFlag(flag, value, 0);
        return true;
      case "--max-time-ms":
        cliOverrides.maxTimeMs = parseIntegerFlag(flag, value, 1);
        return true;
      case "--auth-mode":
        cliOverrides.authMode = parseRunAuthMode(value);
        return true;
      case "--auth-seed-url":
        cliOverrides.authSeedUrl = parseAuthEndpointOption(flag, value);
        return true;
      case "--auth-reset-url":
        cliOverrides.authResetUrl = parseAuthEndpointOption(flag, value);
        return true;
      case "--auth-url":
        authUrl = parseAuthUrlOption(flag, value);
        return true;
      case "--auth-telegram-selector":
        authTelegramSelector = parseSelectorOption(flag, value);
        return true;
      case "--auth-confirm-selector":
        authConfirmSelector = parseSelectorOption(flag, value);
        return true;
      case "--auth-timeout-ms":
        authTimeoutMs = parseIntegerFlag(flag, value, 1000);
        return true;
      default:
        return false;
    }
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      console.log(RUN_USAGE);
      return EXIT_OK;
    }
    if (arg === "-i") {
      wizardRequested = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    const inlineValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
    if (RUN_BOOLEAN_FLAGS.has(flag)) {
      if (inlineValue !== undefined) {
        console.error(`Flag ${flag} does not take a value\n${USAGE}`);
        return EXIT_CONFIG;
      }
      if (flag === "--wizard") wizardRequested = true;
      else if (flag === "--no-interactive") noInteractive = true;
      else if (flag === "--headed") cliOverrides.headed = true;
      else if (flag === "--record-all") cliOverrides.recordAll = true;
      else if (flag === "--update-baselines") cliOverrides.updateBaselines = true;
      else if (flag === "--explore") cliOverrides.explore = true;
      else if (flag === "--allow-destructive") cliOverrides.allowDestructive = true;
      else if (flag === "--auth-allow-external") cliOverrides.authAllowExternal = true;
      else if (flag === "--manual-auth") cliOverrides.authMode = "manual-telegram";
      continue;
    }
    if (!RUN_VALUE_FLAGS.has(flag)) {
      console.error(`Unknown option: ${flag}\n${USAGE}`);
      return EXIT_CONFIG;
    }
    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = args[index];
    }
    if (!value) {
      console.error(`Option ${flag} requires a value\n${USAGE}`);
      return EXIT_CONFIG;
    }
    if (!setValue(flag, value)) {
      console.error(`Unknown option: ${flag}\n${USAGE}`);
      return EXIT_CONFIG;
    }
  }

  if (positional.length > 1) {
    console.error(`qa run accepts at most one plan path\n${USAGE}`);
    return EXIT_CONFIG;
  }
  if (positional.length === 1 && cliOverrides.planPath === undefined) {
    cliOverrides.planPath = positional[0]!;
  }

  const cwd = process.cwd();
  let config = await loadProjectConfig(cwd);
  const defaultPlan = findDefaultPlanPath(cwd);
  const tty = isWizardSupported();
  // Bare `qa run` in a TTY always goes through the wizard; any explicit flag
  // or positional argument means a direct scripted/non-interactive invocation.
  const autoWizard = args.length === 0 && tty;
  let wizardAuth: WizardAuthSelection | undefined;
  let wizardManualBootstrapDone = false;

  if (!noInteractive && (wizardRequested || autoWizard)) {
    if (!tty) {
      if (wizardRequested) {
        console.error("Интерактивный мастер недоступен: stdin/stdout не TTY. Продолжаю без мастера.");
      }
    } else {
      try {
        const wizard = await runWizard({
          cwd,
          ...(config ? { config } : {}),
          ...(presetName ? { preset: presetName } : {}),
        });
        config = wizard.config;
        // The wizard already applied the selected preset and any manual changes.
        presetName = undefined;
        if (wizard.auth !== undefined) {
          wizardAuth = wizard.auth;
          wizardManualBootstrapDone = wizard.auth.manualBootstrapDone === true;
        }
        if (wizard.save) {
          const savedPath = await saveProjectConfig(cwd, wizard.config);
          console.log(`Config saved: ${displayPath(savedPath)}`);
        }
      } catch (error) {
        if (error instanceof WizardCancelledError) {
          console.error("Мастер отменён. Настройки не изменены.");
          return EXIT_CONFIG;
        }
        throw error;
      }
    }
  }

  const resolved: MutableOverrides = { ...resolveRunOverrides(cliOverrides, config, presetName) };
  if (wizardAuth !== undefined) {
    resolved.authMode = wizardAuth.authMode;
    if (wizardAuth.authSeedUrl !== undefined) resolved.authSeedUrl = wizardAuth.authSeedUrl;
    if (wizardAuth.authResetUrl !== undefined) resolved.authResetUrl = wizardAuth.authResetUrl;
    if (wizardAuth.authAllowExternal === true) resolved.authAllowExternal = true;
    if (wizardAuth.authStorageStatePath !== undefined) {
      resolved.authStorageStatePath = wizardAuth.authStorageStatePath;
    }
  }
  if (resolved.planPath === undefined) {
    if (defaultPlan) {
      resolved.planPath = defaultPlan;
    } else if (resolved.url !== undefined) {
      resolved.urlOnlyFallback = true;
    } else if (resolved.target === "web-url" && resolved.baseUrl) {
      // A wizard-saved web-url config can run the built-in smoke without a plan.
      resolved.url = resolved.baseUrl;
      resolved.urlOnlyFallback = true;
    } else {
      printRunStartHint();
      return EXIT_CONFIG;
    }
  }

  if (resolved.authMode === "manual-telegram" && !wizardManualBootstrapDone) {
    const manualUrl =
      authUrl ??
      resolved.url ??
      resolved.baseUrl ??
      config?.baseUrl ??
      suggestManualAuthUrl(cwd, resolved.planPath);
    const interactiveAllowed = tty && !noInteractive;
    const stateFile = resolve(cwd, MANUAL_STORAGE_STATE_REL);
    // In CI/non-TTY without an explicit selector, reuse an already saved session
    // instead of requiring the browser; the runner still validates its schema.
    const reuseSavedState =
      !interactiveAllowed && authConfirmSelector === undefined && existsSync(stateFile);
    if (!reuseSavedState) {
      await runManualBootstrap({
        cwd,
        ...(manualUrl !== undefined ? { url: manualUrl } : {}),
        ...(resolved.planPath !== undefined ? { planPath: resolved.planPath } : {}),
        ...(authTelegramSelector !== undefined ? { telegramSelector: authTelegramSelector } : {}),
        ...(authConfirmSelector !== undefined ? { confirmSelector: authConfirmSelector } : {}),
        ...(authTimeoutMs !== undefined ? { timeoutMs: authTimeoutMs } : {}),
        ...(noInteractive ? { noInteractive: true } : {}),
      });
    }
  }

  const summary = await runPlan(resolved satisfies RunOverrides);
  const extra = [
    summary.skipped ? `${summary.skipped} skipped` : "",
    summary.notConfigured ? `${summary.notConfigured} not configured` : "",
  ].filter(Boolean);
  console.log(
    `Run ${summary.runId}: ${summary.passed}/${summary.total} passed, ${summary.failed} failed` +
      (extra.length > 0 ? `, ${extra.join(", ")}` : ""),
  );
  if (summary.matrix) {
    console.log(
      `Matrix ${summary.matrix.strategy}: total=${summary.matrix.totalRuns} max-combinations=${summary.matrix.maxCombinations}`,
    );
  }
  for (const item of summary.cases) {
    if (item.status === "passed") {
      console.log(
        `${outUi.statusBadge("passed")} ${item.label}${item.video ? ` video=${item.video}` : ""}`,
      );
    } else if (item.status === "SKIPPED") {
      console.log(
        `${outUi.statusBadge("skipped")} ${item.label}: ${item.reason ?? "skipped"}`,
      );
    } else if (item.status === "NOT_CONFIGURED") {
      console.log(
        `${outUi.statusBadge("not_configured")} ${item.label}: ${item.reason ?? "data state not described in test-plan.json"}`,
      );
    } else {
      console.log(
        `${outUi.statusBadge("failed")} ${item.label}: ${item.error ?? "unknown error"}`,
      );
    }
  }
  if (summary.explorer) {
    const explorer = summary.explorer;
    console.log(
      `Explorer: ${explorer.screens.length} screens, ${explorer.elements.length} elements, ` +
        `${explorer.transitions.length} transitions, ${explorer.skipped.length} skipped` +
        `${explorer.artifact ? ` artifact=${explorer.artifact}` : ""}` +
        `${explorer.error ? ` error=${explorer.error}` : ""}`,
    );
  }
  console.log(`Artifacts: ${summary.artifactRoot}/${summary.runId}`);
  const reportModules = summary.report?.modules ?? [];
  const htmlEnabled = reportModules.some((module) => module.id === "reporter-html" && module.enabled);
  const jsonEnabled = reportModules.some((module) => module.id === "reporter-json" && module.enabled);
  const artifactRootRel = summary.report?.artifactRoot ?? DEFAULT_ARTIFACT_ROOT;
  const reportHtmlRel = joinRelativePath(artifactRootRel, "latest", "report.html");
  if (htmlEnabled) {
    console.log(`Report: ${reportHtmlRel}`);
  }
  if (jsonEnabled) {
    console.log(`Report JSON: ${joinRelativePath(artifactRootRel, "latest", "report.json")}`);
  }

  const interactivePostMenu = tty && !noInteractive;
  if (!interactivePostMenu) {
    console.log(outUi.heading("Подсказки:"));
    console.log(`  1. Открыть отчёт: qa report (${reportHtmlRel})`);
    if (summary.failed > 0) {
      const failedRun = summary.report?.runs.find((run) => run.status === "failed");
      let traceCommand = failedRun?.artifacts.traceCommand;
      if (!traceCommand && failedRun?.artifacts.trace) {
        traceCommand = `npx playwright show-trace ${joinRelativePath(artifactRootRel, failedRun.artifacts.trace)}`;
      }
      if (!traceCommand) {
        const failedCase = summary.cases.find((item) => item.status === "failed" && item.failureDir);
        if (failedCase?.failureDir) {
          traceCommand = `npx playwright show-trace ${joinRelativePath(artifactRootRel, failedCase.failureDir, "trace.zip")}`;
        }
      }
      if (!traceCommand) {
        traceCommand = `npx playwright show-trace ${joinRelativePath(artifactRootRel, "latest", "trace.zip")}`;
      }
      console.log(`  2. Trace первого падения: ${traceCommand}`);
      console.log("  3. Разобрать падения с ИИ: qa prompt fix --copy");
    } else {
      console.log("  2. Быстрый прогон: qa run --preset fast");
      console.log("  3. Все команды и флаги: qa --help");
    }
  } else {
    const traceCandidates: string[] = [];
    const addTraceCandidate = (rel: string): void => {
      if (rel && !traceCandidates.includes(rel)) traceCandidates.push(rel);
    };
    const failedRun = summary.report?.runs.find((run) => run.status === "failed");
    if (failedRun?.artifacts.trace) {
      addTraceCandidate(joinRelativePath(artifactRootRel, failedRun.artifacts.trace));
    }
    const failedCase = summary.cases.find((item) => item.status === "failed" && item.failureDir);
    if (failedCase?.failureDir) {
      addTraceCandidate(joinRelativePath(artifactRootRel, failedCase.failureDir, "trace.zip"));
    }
    for (const run of summary.report?.runs ?? []) {
      if (run.status === "failed" && run.artifacts.trace) {
        addTraceCandidate(joinRelativePath(artifactRootRel, run.artifacts.trace));
      }
    }
    for (const item of summary.cases) {
      if (item.status === "failed" && item.failureDir) {
        addTraceCandidate(joinRelativePath(artifactRootRel, item.failureDir, "trace.zip"));
      }
    }
    const traceRel = traceCandidates.find((rel) => existsSync(resolve(cwd, rel)));
    const hasAuthFailure = summary.failed > 0 && isAuthFailureSummary(summary);
    try {
      const action = await promptRunNextAction({
        hasFailures: summary.failed > 0,
        hasTrace: traceRel !== undefined,
        hasAuthFailure,
      });
      if (action === "report") {
        await reportCommand([]);
      } else if (action === "trace" && traceRel !== undefined) {
        await openTraceInViewer(resolve(cwd, traceRel), traceRel);
      } else if (action === "prompt-fix") {
        await promptCommand(["--copy"]);
      } else if (action === "analyze-auth") {
        await analyzeCommand(["--wizard", "--auth-mode", "auto"]);
      } else if (action === "analyze") {
        await analyzeCommand(["--wizard"]);
      }
    } catch (error) {
      if (!(error instanceof WizardCancelledError)) throw error;
    }
  }
  return summary.exitCode;
}

function formatOpencodeSummary(status: OpencodeAvailability): string {
  const parts: string[] = [status.status];
  if (status.version !== undefined) parts.push(`version ${status.version}`);
  if (status.path !== undefined) parts.push(`path ${status.path}`);
  return parts.join(", ");
}

async function doctorCommand(args: readonly string[]): Promise<number> {
  let installOpencode = false;
  let noInteractive = false;
  for (const arg of args) {
    if (arg === "--install-opencode") {
      installOpencode = true;
    } else if (arg === "--no-interactive") {
      noInteractive = true;
    } else if (arg === "-h" || arg === "--help") {
      console.log(DOCTOR_USAGE);
      return EXIT_OK;
    } else {
      console.error(`Unknown option for qa doctor: ${arg}\n${DOCTOR_USAGE}`);
      return EXIT_CONFIG;
    }
  }
  const tty = isWizardSupported();
  const status = await ensureOpencodeAvailable({
    cwd: process.cwd(),
    installOpencode,
    noInteractive,
    interactive: tty,
    onStatus: (message) => console.log(message),
  });
  console.log(`OpenCode: ${formatOpencodeSummary(status)}`);
  console.log("qa doctor: OK");
  return EXIT_OK;
}

async function analyzeCommand(args: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseAnalyzeArgs(args);
  } catch (error) {
    if (error instanceof RunnerConfigError) {
      console.error(`Config error: ${error.message}\n${ANALYZE_USAGE}`);
      return EXIT_CONFIG;
    }
    throw error;
  }
  if (parsed.help) {
    console.log(ANALYZE_USAGE);
    return EXIT_OK;
  }

  let options: AnalyzeOptions = { ...parsed.options };
  if (options.authMode === "staging-seed") {
    if (options.authSeedUrl === undefined || options.authResetUrl === undefined) {
      console.error(
        `Config error: --auth-mode staging-seed требует --auth-seed-url и --auth-reset-url (http(s) URL или /path)\n${ANALYZE_USAGE}`,
      );
      return EXIT_CONFIG;
    }
    if (options.authAllowExternal !== true) {
      for (const [label, endpoint] of [
        ["--auth-seed-url", options.authSeedUrl],
        ["--auth-reset-url", options.authResetUrl],
      ] as const) {
        if (endpoint.startsWith("/") && !endpoint.startsWith("//")) continue;
        let host: string;
        try {
          host = new URL(endpoint).hostname;
        } catch {
          console.error(`Config error: ${label}: "${endpoint}" не является http(s) URL или /path\n${ANALYZE_USAGE}`);
          return EXIT_CONFIG;
        }
        if (!isLocalAuthHostname(host)) {
          console.error(
            `Config error: staging-seed ${label} указывает на внешний/prod хост "${host}". ` +
              "Отправка seed/reset заблокирована без явного флага --auth-allow-external (код 2).",
          );
          return EXIT_CONFIG;
        }
      }
    }
  }
  if (options.authMode === "dev-bypass" && process.env.NODE_ENV === "production") {
    console.error(
      "Config error: dev-bypass запрещён при NODE_ENV=production (локальный обход не должен попадать в production-сборку).",
    );
    return EXIT_CONFIG;
  }
  const cwd = process.cwd();
  let defaultAuthUrl: string | undefined = options.authUrl ?? suggestManualAuthUrl(cwd);
  if (defaultAuthUrl === undefined) {
    const projectConfig = await loadProjectConfig(cwd);
    if (projectConfig?.baseUrl && projectConfig.baseUrl.trim().length > 0) {
      defaultAuthUrl = projectConfig.baseUrl.trim();
    }
  }
  let manualBootstrapDone = false;
  const tty = isWizardSupported();
  let opencodeStatus: OpencodeAvailability;
  if (options.dryRun === true) {
    opencodeStatus = await inspectOpencode({
      cwd,
      ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
    });
  } else {
    opencodeStatus = await ensureOpencodeAvailable({
      cwd,
      ...(options.opencodeBin !== undefined ? { opencodeBin: options.opencodeBin } : {}),
      installOpencode: options.installOpencode === true,
      noInteractive: parsed.noInteractive,
      interactive: tty,
      onStatus: (message) => console.log(message),
    });
    if (opencodeStatus.path !== undefined) {
      options = { ...options, opencodeBin: opencodeStatus.path };
    }
  }
  const shouldWizard = !parsed.noInteractive && (parsed.wizard || args.length === 0);
  if (shouldWizard) {
    if (!tty) {
      if (parsed.wizard) {
        console.error("Интерактивный мастер недоступен: stdin/stdout не TTY. Продолжаю без мастера.");
      }
    } else {
      try {
        const wizard = await runAnalyzeWizard({
          cwd,
          defaults: options,
          ...(defaultAuthUrl !== undefined ? { defaultAuthUrl } : {}),
        });
        const { manualAuthDone, ...wizardOptions } = wizard;
        options = { ...options, ...wizardOptions };
        manualBootstrapDone = manualAuthDone === true;
      } catch (error) {
        if (error instanceof WizardCancelledError) {
          console.error("Мастер отменён. Настройки не изменены.");
          return EXIT_CONFIG;
        }
        throw error;
      }
    }
  }

  // Non-wizard manual-telegram: perform the same headed bootstrap before analysis
  // (or reuse an already validated qa/.auth/storage-state.json in CI/non-TTY).
  if (options.authMode === "manual-telegram" && options.dryRun !== true && !manualBootstrapDone) {
    const stateFile = resolve(cwd, AUTH_STORAGE_STATE_REL);
    const stateExists = existsSync(stateFile);
    const manualUrl = options.authUrl ?? defaultAuthUrl;
    const interactiveAllowed = tty && !parsed.noInteractive;
    const selectorAllowed = options.authConfirmSelector !== undefined;
    if (manualUrl !== undefined && (interactiveAllowed || selectorAllowed)) {
      await runManualBootstrap({
        cwd,
        url: manualUrl,
        ...(options.authTelegramSelector !== undefined
          ? { telegramSelector: options.authTelegramSelector }
          : {}),
        ...(options.authConfirmSelector !== undefined
          ? { confirmSelector: options.authConfirmSelector }
          : {}),
        ...(options.authTimeoutMs !== undefined ? { timeoutMs: options.authTimeoutMs } : {}),
        ...(!interactiveAllowed ? { noInteractive: true } : {}),
      });
    } else if (!stateExists) {
      if (manualUrl === undefined) {
        throw new RunnerConfigError(
          'Manual auth требует URL: укажите --auth-url <url> или создайте план с target.baseUrl, либо заранее выполните "qa auth --manual".',
        );
      }
      throw new RunnerConfigError(
        "Manual auth в не-TTY/--no-interactive требует --auth-confirm-selector <css> или заранее сохранённого qa/.auth/storage-state.json (qa auth --manual).",
      );
    }
  }

  const result = await runAnalyze({
    ...options,
    cwd,
  });

  if (result.dryRun) {
    console.log("[dry-run] Вызовы opencode run и запись файлов не выполнялись.");
    console.log(`  Модель: ${result.model}`);
    console.log(`  OpenCode: ${formatOpencodeSummary(opencodeStatus)}`);
    console.log(`  Concurrency: ${result.concurrency}, max-fix-attempts: ${result.maxFixAttempts}`);
    console.log(
      `  Timeout на шаг: ${result.timeoutMs > 0 ? `${result.timeoutMs} мс` : "без ограничения"}`,
    );
    if ((result.authMode ?? "off") !== "off") {
      console.log(`  Авторизация: auth-mode=${result.authMode} (задача auth -> qa/.tmp/auth.json)`);
    }
    console.log(`  Временная папка: ${result.tmpDirRel}/${result.keepTmp ? " (будет сохранена)" : ""}`);
    console.log(`  План: ${result.planPathRel}`);
    console.log("  Задачи:");
    for (const task of result.tasks) {
      console.log(`    - ${task.id} -> ${task.outputPathRel}`);
    }
    return EXIT_OK;
  }

  console.log(
    `${outUi.green("Анализ завершён:")} ${result.planPathRel} валиден (шагов: ${result.steps}, flows: ${result.flows})`,
  );
  console.log(
    `Модель: ${result.model}; concurrency: ${result.concurrency}; ` +
      `исправлений: ${result.fixAttemptsUsed}/${result.maxFixAttempts}; ` +
      `проверок qa validate: ${result.validationAttempts}`,
  );
  console.log(`OpenCode: ${formatOpencodeSummary(opencodeStatus)}`);
  if ((result.authMode ?? "off") !== "off") {
    console.log(`Авторизация: ${result.authSummary ?? `режим=${result.authMode}`}`);
  }
  console.log(
    `Найдено: маршрутов ${result.stats.routes}, API ${result.stats.api}, ` +
      `data-testid ${result.stats.testIds}, flows ${result.flows}`,
  );
  if (result.keepTmp) {
    console.log(`Временная папка сохранена: ${result.tmpDirRel}/`);
  } else if (result.tmpRemoved) {
    console.log(`Временная папка удалена: ${result.tmpDirRel}/`);
  } else {
    console.log(`Временная папка не удалена: ${result.tmpDirRel}/`);
  }
  if (result.missingTestIds.length === 0) {
    console.log("Недостающие data-testid: нет");
  } else {
    console.log(`Недостающие data-testid (${result.missingTestIds.length}):`);
    for (const entry of result.missingTestIds) {
      const id = entry.suggestedTestId ?? entry.element ?? "(без имени)";
      const details: string[] = [];
      if (entry.screen) details.push(`экран ${entry.screen}`);
      if (entry.element && entry.element !== id) details.push(entry.element);
      if (entry.reason) details.push(entry.reason);
      console.log(`  - ${id}${details.length > 0 ? ` — ${details.join("; ")}` : ""}`);
    }
  }
  if (tty) {
    try {
      const nextAction = await promptAnalyzeNextAction();
      if (nextAction === "validate") {
        return await validatePlan([result.planPathRel]);
      }
      if (nextAction === "run-fast") {
        return await runCommand(["--preset", "fast"]);
      }
    } catch (error) {
      if (error instanceof WizardCancelledError) {
        console.log("Выход.");
        return EXIT_OK;
      }
      throw error;
    }
  }
  return EXIT_OK;
}

async function authCommand(args: readonly string[]): Promise<number> {
  let manual = false;
  let url: string | undefined;
  let planPath: string | undefined;
  let telegramSelector: string | undefined;
  let confirmSelector: string | undefined;
  let timeoutMs: number | undefined;
  let attach = true;
  let noInteractive = false;

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "-h" || arg === "--help") {
      console.log(AUTH_USAGE);
      return EXIT_OK;
    }
    if (arg === "--manual") {
      manual = true;
      continue;
    }
    if (arg === "--no-attach") {
      attach = false;
      continue;
    }
    if (arg === "--no-interactive") {
      noInteractive = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      console.error(`Unexpected argument for qa auth: ${arg}\n${AUTH_USAGE}`);
      return EXIT_CONFIG;
    }
    const equals = arg.indexOf("=");
    const flag = equals >= 0 ? arg.slice(0, equals) : arg;
    const inlineValue = equals >= 0 ? arg.slice(equals + 1) : undefined;
    const valueFlags = new Set([
      "--url",
      "--plan",
      "--telegram-selector",
      "--auth-telegram-selector",
      "--confirm-selector",
      "--auth-confirm-selector",
      "--timeout-ms",
      "--auth-timeout-ms",
    ]);
    if (!valueFlags.has(flag)) {
      console.error(`Unknown option for qa auth: ${arg}\n${AUTH_USAGE}`);
      return EXIT_CONFIG;
    }
    let value = inlineValue;
    if (value === undefined) {
      index += 1;
      value = args[index];
    }
    if (value === undefined || value.length === 0) {
      console.error(`Option ${flag} requires a value\n${AUTH_USAGE}`);
      return EXIT_CONFIG;
    }
    if (flag === "--url") {
      url = parseAuthUrlOption(flag, value);
    } else if (flag === "--plan") {
      planPath = value;
    } else if (flag === "--telegram-selector" || flag === "--auth-telegram-selector") {
      telegramSelector = parseSelectorOption(flag, value);
    } else if (flag === "--confirm-selector" || flag === "--auth-confirm-selector") {
      confirmSelector = parseSelectorOption(flag, value);
    } else {
      if (!/^\d+$/.test(value)) {
        console.error(`Invalid value for ${flag}: "${value}" (expected integer >= 1000)`);
        return EXIT_CONFIG;
      }
      const parsed = Number(value);
      if (!Number.isSafeInteger(parsed) || parsed < 1000) {
        console.error(`Invalid value for ${flag}: "${value}" (expected integer >= 1000)`);
        return EXIT_CONFIG;
      }
      timeoutMs = parsed;
    }
  }

  if (!manual) {
    console.error(`Config error: qa auth поддерживает только --manual\n${AUTH_USAGE}`);
    return EXIT_CONFIG;
  }

  const result = await runManualBootstrap({
    cwd: process.cwd(),
    ...(url !== undefined ? { url } : {}),
    ...(planPath !== undefined ? { planPath } : {}),
    ...(telegramSelector !== undefined ? { telegramSelector } : {}),
    ...(confirmSelector !== undefined ? { confirmSelector } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    attach,
    ...(noInteractive ? { noInteractive: true } : {}),
  });
  console.log(
    `qa auth: OK — ${result.storageStateRel} (cookies=${result.cookies}, localStorage=${result.origins})` +
      (result.planUpdated !== undefined ? `, план обновлён: ${result.planUpdated}` : ""),
  );
  return EXIT_OK;
}

export async function main(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...args] = argv;
  try {
    switch (command) {
      case "init":
        return await initCommand(args);
      case "prompt":
        return await promptCommand(args);
      case "validate":
        return await validatePlan(args);
      case "export-schema":
        return await exportSchema(args);
      case "doctor":
        return await doctorCommand(args);
      case "run":
        return await runCommand(args);
      case "analyze":
        return await analyzeCommand(args);
      case "auth":
        return await authCommand(args);
      case "report":
        return await reportCommand(args);
      case "-h":
      case "--help":
        console.log(USAGE);
        return EXIT_OK;
      case undefined:
        console.error(USAGE);
        return EXIT_CONFIG;
      default:
        console.error(`Unknown command: ${command}\n${USAGE}`);
        return EXIT_CONFIG;
    }
  } catch (error) {
    if (error instanceof RunnerConfigError) {
      console.error(
        error.message.startsWith("Config error:")
          ? `${errUi.red("Config error:")}${error.message.slice("Config error:".length)}`
          : `${errUi.red("Config error:")} ${error.message}`,
      );
      return EXIT_CONFIG;
    }
    if (typeof error === "object" && error !== null && (error as { code?: unknown }).code === "NOT_IMPLEMENTED") {
      console.error(errorMessage(error));
      return EXIT_CONFIG;
    }
    console.error(`${errUi.red("Error:")} ${errorMessage(error)}`);
    return EXIT_FAILURE;
  }
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  main().then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      console.error(`Error: ${errorMessage(error)}`);
      process.exitCode = EXIT_FAILURE;
    },
  );
}
