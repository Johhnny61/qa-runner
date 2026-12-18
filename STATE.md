# qa-runner — STATE (Часть 9 — визуал, живой прогресс и таймауты qa analyze)

## Статус (Часть 9 — готова)
- Добавлен единый модуль оформления `src/ui.ts`: ANSI-цвета отключаются в не-TTY и при `NO_COLOR` (также `TERM=dumb`), есть бейджи статусов (`badge`/`statusBadge`), разделители, `stripAnsi`/`visibleWidth`/`truncateAnsi`. Подключён в `src/cli.ts`, `src/wizard.ts`, `src/analyze.ts`; новых npm-зависимостей нет.
- `qa analyze`: дефолтный таймаут воркеров `opencode run` снят (`ANALYZE_DEFAULT_TIMEOUT_MS = 0`) — воркер работает до завершения или ошибки (`exit != 0` / сигнал). Добавлен флаг `--task-timeout-ms <ms>` (0 или не задано = без ограничения); сохранена совместимость с `timeoutMs` в `AnalyzeOptions` и `QA_ANALYZE_TIMEOUT_MS`; таймаут `opencode models` остался 5 сек. Обновлены `qa --help` и `qa analyze --help`.
- `src/wizard.ts`: `rawPrompt` переписан (возврат к началу блока, `\r`, очистка `\x1b[J`, обрезка по ширине терминала с fallback 80 колонок) — при навигации стрелками нет лишних пустых строк и дублей; заголовки мастеров с разделителем; компактное меню выбора моделей (окно до 7 строк, счётчик, прокрутка, подсказка).
- `src/analyze.ts`: живой прогресс — в TTY спиннер/строка состояния «Идёт анализ...» с активными задачами и elapsed (`mm:ss`), в не-TTY редкие строки старта/завершения задач и heartbeat раз в 15 сек. При ошибке показываются код выхода/сигнал и путь к логу `qa/.tmp/<task>.log` (логи `qa/.tmp` при ошибке сохраняются, при успехе удаляются без `--keep-tmp`); в логах и ошибках фиксируются попытки исправления.
- Подсказки `qa init` обновлены на актуальный workflow: `qa analyze` → `qa validate` → `qa run --preset fast` → `qa report` (плюс запасной вариант `qa prompt generate --copy`).
- Документация: `docs/USER_GUIDE.md` обновлён (workflow, `--task-timeout-ms`, прогресс/ошибки, `NO_COLOR`).
- Проверки: `npm run build` — exit 0; `npx tsx --test tests/*.test.ts` — exit 0 (3/3); non-TTY `qa analyze --dry-run` — таймаут «без ограничения» и явный `--task-timeout-ms 1500` — «1500 мс»; fake opencode с exit 3 — exit 1, в stderr `exit 3` и `qa/.tmp/stack-routes.log`, лог сохранён; `--task-timeout-ms 120` — срабатывает таймаут; pty TTY-прогресс содержит «Идёт анализ...», elapsed и активные задачи; pty мастер `qa analyze` — компактное окно моделей, dry-run exit 0 без лишних пустых строк.

## Статус (Часть 8 — готова)
- Интерактивный мастер `qa analyze` реализован в `src/wizard.ts` (`runAnalyzeWizard`, `promptAnalyzeNextAction`) и `src/analyze.ts` (`parseAnalyzeArgs`, `listOpencodeModels`, `parseOpencodeModels`) на встроенном Node readline/raw-mode; новых npm-зависимостей нет.
- Запуск: явно `--wizard`/`-i`; автоматически при голом `qa analyze` без флагов в TTY. `--no-interactive` запрещает мастер; в не-TTY или при передаче флагов (`--model`, `--concurrency`, `--max-fix-attempts`, `--dry-run`, `--keep-tmp`) мастер не запускается. Esc/Ctrl+C в мастере — отмена с кодом 2.
- Модели: вызов `opencode models` (учитывает `QA_OPENCODE_BIN`) с таймаутом до 5 сек (`ANALYZE_MODELS_TIMEOUT_MS = 5000`), парсинг ID моделей (ANSI снимается), `opencode/deepseek-v4.1-flash-free` всегда первым и выбран по умолчанию. При ошибке, таймауте или пустом выводе — fallback на модель по умолчанию и ручной ввод `<provider/model>` с валидацией.
- Пункты меню: выбор модели (список + ручной ввод), `--concurrency` (1/2/4), `--max-fix-attempts` (0/1/2/3), режим (обычный / `--dry-run`), `--keep-tmp` (да/нет). После успешного обычного анализа в TTY предлагается следующее действие: выйти, `qa validate` (`qa/test-plan.json`) или `qa run --preset fast`.
- Обратная совместимость: существующие флаги `qa analyze` и коды выхода 0/1/2 сохранены; добавлены `--wizard`, `-i`, `--no-interactive`; обновлены `qa analyze --help`, основной `qa --help`.
- Документация: `docs/USER_GUIDE.md` дополнен разделом «Интерактивный мастер qa analyze», командой в общем списке, таблицей опций `qa analyze` и примерами.
- Проверки: `npm run build` — exit 0; все 3 теста в `tests/` (`npx tsx --test tests/usability.test.ts tests/reporters.test.ts tests/modules.test.ts`) — exit 0; non-TTY `qa analyze --no-interactive --dry-run` — exit 0 без мастера; non-TTY `qa analyze --wizard --dry-run` — предупреждение и dry-run exit 0; TTY-проверки через pty: мастер dry-run — exit 0, Esc — exit 2, fallback без opencode — предупреждение + дефолт/ручной ввод, ручной ввод модели — exit 0, полный анализ с fake opencode + выбор `qa validate` — exit 0 и валидный `qa/test-plan.json`; таймаут `listOpencodeModels` срабатывает при лимите 150 мс.

## Статус (Часть 7 — готова)
- Интерактивный мастер `qa run` реализован в `src/wizard.ts` на встроенном Node readline/raw-mode; новых npm-зависимостей нет.
- Запуск: явно `--wizard`/`-i`; автоматически при голом `qa run` без `qa/config.json` и при `stdin`/`stdout` TTY. `--no-interactive` запрещает мастер; в не-TTY и при любых других флагах мастер не запускается.
- Шаги: цель `vite-pwa` (baseUrl + serverCommand) или `web-url` (URL), устройства (мультивыбор, `all` или 5 классов), ориентация, матрица, опции explore/headed/record-all, сохранение дефолтов в `qa/config.json` (да/нет; `test-plan.json` не меняется). Управление: стрелки, пробел, Enter; Esc/Ctrl+C — отмена с кодом 2.
- `src/projectConfig.ts`: `qa/config.json` поддерживает необязательные `matrix`, `explore`, `headed`, `recordAll`; добавлен `saveProjectConfig`. Приоритет явные флаги > `--preset` > config сохранён. Конфиг web-url без плана запускает встроенный smoke.
- Обновлены `qa --help`, краткая справка `qa run --help`, `docs/USER_GUIDE.md`.
- Проверки: `npm run build` — exit 0; все 3 теста в `tests/` — exit 0; `echo "" | qa run` в пустой папке — exit 2 с подсказкой, без зависания; `qa run --help` — exit 0; TTY-проверки через pty: Esc/Ctrl+C — exit 2 без изменений, мастер web-url сохранил config и выполнил минимальный smoke — exit 0.

## Статус (Часть 6 — готова)
- Часть 5.5 готова (см. раздел ниже). Часть 6 (финальная живая проверка на реальных Playwright-браузерах) готова: сборка и все тесты exit 0, демо-приложение и валидный план созданы, реальные прогоны выполнены, найденный баг с видео исправлен минимальным патчем и перепроверен.
- Итог: qa-runner 0.1.0 готов; новых npm-зависимостей нет; `fixtures/demo-app/`, `tests/`, `qa/schema.json`, `qa/baselines/` сохранены.

## Часть 6 — финальная проверка
### Новые файлы
- `fixtures/demo-app/public/index.html`, `about.html`, `styles.css`, `app.js`: 2 страницы (задачи `/`, «О приложении» `/about.html`), вкладки «Задачи»/«Настройки», модалка и шторка (закрытие по Escape и кнопке), плавная анимация `odometer-value` (CSS transform transition 800ms) и намеренно телепортирующая `teleport-number` (transition: none), кнопка «Удалить» (destructive), режим `?mode=fail` (JS-ошибка + горизонтальный скролл через `fail-wide` 1800px + запрос `/api/fail`), color-scheme light/dark, `prefers-reduced-motion`, состояния данных default/empty/edge/loading(2s)/error(HTTP 500).
- `fixtures/demo-app/server.mjs`: локальный Node HTTP-сервер (порт 4173/аргумент/`PORT`), статика из `public/`, `GET /api/items` 200, `GET /api/fail` 500.
- `fixtures/demo-app/qa/test-plan.json`: валидный план (27 шагов, 1 flow `fail-mode`), target `vite-pwa` с `serverCommand: "node fixtures/demo-app/server.mjs"` (запускать из корня репозитория), mockRoutes для всех 5 data states, `--devices all` (5 базовых классов), colorScheme light/dark.

### Исправленный баг (минимальный патч)
- `src/drivers/playwrightDriver.ts`, `finalize()`: `browser.close()` вызывался до `video.saveAs()`/`delete()`, из-за чего у всех failed-кейсов видео не сохранялось (`Could not save failure video: video.saveAs: Target page, context or browser has been closed`). Патч: сохранять/удалять видео после `context.close()` и до `browser.close()`; `browser.close()` перенесён в `finally`. После `npm run build` — 0 ошибок сохранения видео, все failed-кейсы имеют непустой `.webm`.

### Команды и реальные коды возврата
- `npm run build` — exit 0.
- `npx tsx --test tests/usability.test.ts tests/reporters.test.ts tests/modules.test.ts` — exit 0 (3 файла, 3 pass).
- `qa validate fixtures/demo-app/qa/test-plan.json` — exit 0 (`steps: 27, flows: 1`).
- `qa validate fixtures/invalid-plan.json` — exit 2 (10 issues, как ожидается).
- `qa --help` — exit 0; `qa prompt generate` — exit 0; `qa prompt fix` — exit 0 (нашёл 1 упавший прогон).
- `qa report --no-open` — exit 0, печатает `Report: qa/.runs/latest/report.html`.
- `qa init` во временной подпапке — exit 0: созданы `qa/schema.json` (109279 байт, валидный JSON), `qa/config.json` (web-url, devices ["all"], portrait, пустые baseUrl/serverCommand, disabledModules []), `.gitignore` (`qa/.runs/`); удалена только сама временная подпапка.
- Проверка браузеров: Chromium 160.0.8195.19 и WebKit 27.2 запускаются; `GET /api/items` → 200, `GET /api/fail` → 500.
- Основной прогон: `qa run --plan fixtures/demo-app/qa/test-plan.json --devices all --explore --matrix pairwise --max-combinations 60 --max-actions 8 --max-depth 2 --max-time-ms 20000` — exit 1 (ожидаемо: в плане есть намеренно падающие кейсы). 25 pairwise-комбинаций × 2 flow = 50 кейсов: 15 passed, 35 failed; все 5 классов устройств (android-phone, ios-phone, desktop, ipad, android-tablet): по 3 passed / 7 failed. Explorer: 5 экранов, 30 элементов, 8 переходов, 3 skipped (destructive «Удалить» пропущена).
- Обычный сайт: `node fixtures/demo-app/server.mjs 4180` + `qa run --target web-url --url http://127.0.0.1:4180/ --devices desktop,ios-phone --explore --disable-modules probe-visual --max-actions 8 --max-depth 2 --max-time-ms 15000` — exit 0: 1/1 passed (matrix smoke = 1 комбинация, первый device), explorer 5/30/8/3, target `web-url`, probe-visual disabled.
- `qa run --plan fixtures/demo-app/qa/test-plan.json --preset fast` — exit 1 (ожидаемо: main passed, намеренный fail-mode failed; 1 passed / 1 failed, matrix smoke, ios-phone).

### Финальная проверка на диске (`qa/.runs/latest/`, после основного прогона)
- `report.json`: валидный JSON, 384291 байт; абсолютных путей `/Users/` нет; `usage` = {combinationsRun: 50, actionsExecuted: 483, videoBytes: 2048808, screenshotsCount: 65}; `engineLimitations` = 4 записи; `explorerMap.enabled = true` (5 screens, 8 transitions, 3 skipped, включая destructive «Удалить»).
- `report.html`: 495772 байта; абсолютных путей `/Users/` нет; есть матрица комбинаций (pairwise) с фильтрами, 35 тегов `<video controls>` (все src ведут на существующие `.webm`, 0 битых), карта автообхода с таблицей «Кнопка / элемент», 15 SVG-графиков `frameDeltas`, блок «Ограничения движков», сворачиваемый блок «Как читать отчет», 35 кнопок «Скопировать для ИИ».
- Артефакты: 35 failed-кейсов — у каждого непустые `<label>.webm` в корне прогона (от 1389 до 129277 байт, EBML-заголовок `1a45dfa3`), `failure.png` (минимум 26142 байта), `trace.zip` (минимум 56457 байт); 15 passed-кейсов — ни одного `.webm` (временные видео удалены), всего `.webm` в прогоне = 35 (ровно failed). Временных папок `qa-runner-video-*` и слушающих процессов демо-сервера не осталось.

### Ограничения и заметки
- WebKit/Chromium в Playwright — эмуляция, не реальный iOS Safari/Android-устройство (ограничения перечислены в отчёте).
- Matrix `smoke` по дизайну берёт одну комбинацию (первый device); для покрытия всех классов нужен `--matrix pairwise` или `full`.
- В основном прогоне падения намеренные: `fail-mode` падает во всех комбинациях (HTTP 500 / JS-ошибка / overflow / телепортация), main падает на состояниях `empty` (нет data-panel) и `error` (нет data-panel), проходит на `default`, `edge`, `loading`.
- `serverCommand` в плане демо-приложения указан относительно корня репозитория (`node fixtures/demo-app/server.mjs`).

## История Части 5.5

## Статус (Часть 5.5)
- Часть 5 готова: report.json/report.html, cloud-заглушка, `qa report`, prompts/GENERATOR.md, README.md; сборка и тесты exit 0.
- Часть 5.5 (удобство использования) готова: `qa init`, `qa prompt generate|update|fix [--copy]`, пресеты `fast|full`, `qa/config.json`, prompts/FIX_BUGS.md, кнопка «Скопировать для ИИ» и блок «Как читать отчет» в HTML, подробный docs/USER_GUIDE.md, дружелюбный CLI. Сборка и тесты exit 0. Далее выполнена Часть 6 (см. раздел выше).

## Часть 5.5 — удобство использования
- `src/projectConfig.ts`: `detectProject` (Vite/PWA по package.json и vite.config.*, иначе web-url с подсказкой), `defaultProjectConfig`, `loadProjectConfig` (валидация qa/config.json: schemaVersion, targetType, devices, orientation, http(s) baseUrl, serverCommand, disabledModules), `resolveRunOverrides` (приоритет: явные CLI-флаги > `--preset` > `qa/config.json` > план), `RUN_PRESETS` (`fast`: ios-phone,android-phone + portrait + smoke + без explore; `full`: all + both + pairwise + explore), `initProject` (qa/schema.json через writeJsonSchema, qa/config.json с дефолтами, безопасное добавление `qa/.runs/` в `.gitignore`, не трогает test-plan.json и существующий config без `--force`), `findDefaultPlanPath` (qa/test-plan.json, затем legacy test-plan.json).
- `src/prompts.ts`: plain-text промты generate/update/fix без markdown-символов, реальные абсолютные пути к cwd и пакету (`resolvePackageRoot`), generate/update ссылаются на prompts/GENERATOR.md, qa/schema.json, `qa validate qa/test-plan.json` (exit 0) и недостающие data-testid; update использует git diff; fix читает только qa/.runs/latest/report.json и выводит краткий список id упавших прогонов (до 12 + «ещё N»), ссылается на prompts/FIX_BUGS.md; `copyToClipboard` (pbcopy / wl-copy, xclip / clip, таймаут 1.5с) с fallback: промт всегда в stdout, статус в stderr.
- `prompts/FIX_BUGS.md`: читать только report.json и указанные файлы кода, не удалять тесты и не ослаблять проверки, чинить причину, перезапускать только упавший flow, отчитаться о причине и файлах.
- `prompts/GENERATOR.md`: путь плана обновлён на `qa/test-plan.json`.
- `src/cli.ts`: команды `init [--force]`, `prompt <generate|update|fix> [--copy]`; `run --preset`; USAGE с описанием всех команд/флагов и примерами; при отсутствии плана и `--url` — подсказка `qa init` + `qa prompt generate` и exit 2; `qa run --url <url>` без плана запускает минимальный встроенный smoke (goto / + checkLayout no-horizontal-overflow); в конце `qa run` 3 подсказки (qa report + report.html, при падениях точная команда `npx playwright show-trace <первый trace.zip>` и `qa prompt fix --copy`, без падений — `qa run --preset fast` и `qa --help`); `--help` для validate/export-schema/report/init/prompt; `--url` с некорректным URL даёт понятную ошибку и exit 2.
- `src/engine/runner.ts`: RunOverrides получил baseUrl/serverCommand/urlOnlyFallback; applyOverrides применяет config-дефолты, `--url` перекрывает всё и включает web-url (удаляет serverCommand), валидация http(s) baseUrl для web-url/vite-pwa; createMinimalWebPlan для запуска без плана.
- `src/reporters/htmlReporter.ts`: сворачиваемый `<details id="how-to-read">` «Как читать отчет» (легенда статусов passed/failed/warn/skipped/not_configured, объяснение blockedExternal, ограничения WebKit, 3 главные команды); у каждого failed-прогона кнопка «Скопировать для ИИ» + скрытая readonly textarea с plain-text промтом (`buildCopyForAiPrompt`: тест, flow, устройство, ориентация, тема, состояние данных, ошибка, относительные пути report.json/видео/скриншот/trace, команда проверки `qa run --flow ... --devices ... --orientation ...`); inline JS с navigator.clipboard и fallback через execCommand('copy') + textarea offscreen, без внешних скриптов, всё экранируется escapeHtml.
- Документация: README.md сокращён до быстрого старта на 1 экран (установка, npm link, цикл из 4 команд, ссылка на гайд); создан docs/USER_GUIDE.md (9 разделов: первый запуск, Vite/PWA и --url, пресеты и все флаги, config.json, матрица и ограничения движков, report.html и trace.zip, подключение ИИ, частые проблемы, карта расширений); package.json `files` дополнен `prompts` и `docs`; новых npm-зависимостей нет.

## Проверка Части 5.5
- `npm run build` — exit 0.
- `npx tsx tests/usability.test.ts` — exit 0 (новый тест): init (Vite и web-url, schema/config/.gitignore, сохранение config и test-plan без --force, --force), приоритеты config/preset/CLI, `--explore` и `disabledModules`, ошибки конфига, поиск плана, plain-text промты generate/update/fix и список упавших, HTML «Как читать отчет» + кнопка/промт только у failed + XSS + отсутствие внешних скриптов и абсолютных путей, CLI `--help`/exit 2 без плана/некорректный --url/init.
- `npx tsx tests/reporters.test.ts` и `npx tsx tests/modules.test.ts` — exit 0 (без регрессий).
- `npm link` + `qa --help` — exit 0; `qa prompt generate|update|fix` — exit 0, markdown-символов нет; `qa init` в отдельной временной папке создал qa/schema.json (валидная схема плана), qa/config.json (web-url, devices ["all"], orientation portrait, serverCommand/baseUrl пустые, disabledModules []), .gitignore (`qa/.runs/`), напечатал шаги `qa prompt generate --copy`, `qa run --preset fast`, `qa report`.
- `qa init --force` перезаписывает только qa/config.json; существующий qa/test-plan.json сохраняется. `qa run` без плана и без `--url` — exit 2 с подсказкой.

## Отчёты (src/reporters/)
- reportTypes.ts: QaReport schemaVersion 1 (projectId, runId, startedAt, durationMs, usage{combinationsRun, actionsExecuted, videoBytes, screenshotsCount}, engineLimitations[], modulesUsed[], modules[], target, summary, matrix[], explorerMap, runs[]); buildQaReport + validateReportStructure + isRelativeStoreKey + createPathSanitizer; все пути — относительные ArtifactStore-ключи, абсолютные пути (artifactRoot/cwd/home/tmp) в текстах заменяются на относительные/~ /<tmp>.
- Статусы runs/matrix: passed | failed | warn (layout WARN) | skipped | not_configured; exitCode 1 при failed>0. matrix строится из runs; explorerMap из module-explorer (screens/transitions/skipped).
- runs[]: шаги, motion (frameDeltas, threshold, start/mid/end, horizontalDriftPx, midframeArtifact), visualDiffs (baseline/screenshot/diff), artifacts (video, failureScreenshot, failureJson, trace, traceCommand `npx playwright show-trace <relative>`), diagnostics (console/page/failedRequests/brokenImages), blockedExternal.
- jsonReporter.ts (id reporter-json, defaultEnabled): qa/.runs/<runId>/report.json, qa/.runs/latest/report.json, upsert qa/.runs/index.json (до 100 прогонов).
- htmlReporter.ts (id reporter-html, defaultEnabled): один статический HTML без CDN/внешних скриптов; сводка, баннер ограничений движков (WebKit != реальный iOS Safari), usage + модули active/disabled, фильтры матрицы (device/orientation/theme/state/status), SVG-график frameDeltas с порогом, visual diff Эталон/Новый/Diff, explorer-карта, для failed: <video controls>, failure.png, логи, blockedExternal, точная команда trace; все строки экранируются escapeHtml, inline JS статический.
- cloudReporterStub.ts (id reporter-cloud, defaultEnabled false): prepareCloudPayload только готовит payload (kind qa-cloud-upload-request), проверяет entitlement.cloudUpload и QA_CLOUD_ENDPOINT, ничего не отправляет; включается `--modules reporter-cloud`.

## Интеграция
- runner.ts: default artifactRoot = qa/.runs (DEFAULT_ARTIFACT_ROOT); собирает diagnostics/blockedExternal по кейсу; строит QaReport и кладёт в reportMeta.report + artifacts для onReport; RunSummary.report; reporters автоматически добавляются к --modules, если не отключены --disable-modules.
- plugins/index.ts: REPORTER_PLUGINS/REPORTER_PLUGIN_IDS в ALL_PLUGINS и registry; reporter-json/html активны по умолчанию.
- cli.ts: qa run печатает Report/Report JSON пути; qa report [--path|--run|--root|--no-open] печатает путь report.html и пытается открыть через open/xdg-open/cmd start (таймаут 2с, безопасный fallback при ошибке).
- schema.ts не менялся; новых зависимостей нет.

## Документация
- prompts/GENERATOR.md: универсальная инструкция агенту (Vite/PWA, любые URL/Next/React/Vue, будущие native): скан проекта, target.type, mockRoutes + data states, demo/DB-защита, только testId/role/label/text, список отсутствующих data-testid, инкрементальные обновления по git diff, qa validate до exit 0.
- README.md (рус.): установка, запуск Vite/PWA и --url, 5 классов устройств + desktop-webkit, модули/флаги (video --record-all, matrix, explore), отчёты, точки расширения native/subscription.

## Проверка
- `npm run build` — exit 0.
- `npx tsx tests/reporters.test.ts` — exit 0: структура QaReport, относительные пути, XSS-экранирование, фильтры/график/diff/падения, cloud stub, реестр плагинов.
- `npx tsx tests/modules.test.ts` — exit 0 (без регрессий).
- CLI: `qa validate fixtures/valid-sample-plan.json` OK; `qa export-schema --out qa/` OK; `qa run ... --url ...` (браузеры не установлены: кейс failed, отчёты созданы в qa/.runs/latest, exit 1, абсолютных путей в отчёте нет); `qa report` с фейковым open и с пустым PATH (fallback), `qa report --no-open`, отсутствующий отчёт -> exit 2.
- Реальный браузерный прогон не выполнялся (бинарники Playwright не установлены; Часть 6).
