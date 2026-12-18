# qa-runner — STATE (Часть 5.5 из 6)

## Статус
- Часть 5 готова: report.json/report.html, cloud-заглушка, `qa report`, prompts/GENERATOR.md, README.md; сборка и тесты exit 0.
- Часть 5.5 (удобство использования) готова: `qa init`, `qa prompt generate|update|fix [--copy]`, пресеты `fast|full`, `qa/config.json`, prompts/FIX_BUGS.md, кнопка «Скопировать для ИИ» и блок «Как читать отчет» в HTML, подробный docs/USER_GUIDE.md, дружелюбный CLI. Сборка и тесты exit 0. Следующая: Часть 6.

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
