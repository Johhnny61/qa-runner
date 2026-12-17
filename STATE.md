# qa-runner — STATE (Часть 5 из 6)

## Статус
- Часть 5 готова: report.json/report.html, cloud-заглушка, `qa report`, prompts/GENERATOR.md, README.md; сборка и тесты exit 0. Следующая: Часть 6.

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
