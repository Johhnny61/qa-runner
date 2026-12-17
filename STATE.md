# qa-runner — STATE (Часть 3 из 6)

## Статус
- Часть 3 готова: 4 подключаемых плагина-зонда, интеграция в runner/actionRunner/cli, pixel diff, сборка exit 0. Следующая: Часть 4.

## Плагины (src/plugins/, регистрация в src/plugins/index.ts)
- `probe-console-net`: pageerror, unhandledrejection (init-script), console.error, HTTP >= 400; привязка к шагу/действию; фильтры ignoreConsolePatterns, blockedExternal, mockRoutes >= 400, dataState error/offline, network offline, globalChecks; onAfterStep/onAfterFlow бросают ошибку -> markFailure + видео. Экспорт: getConsoleNetEvents, getUnresolvedConsoleNetEvents, decideConsoleNetEvent.
- `probe-layout`: горизонтальный скролл (scrollWidth > innerWidth + 1) с виновником (tag/classes/testId/rect.right), пустой/отсутствующий rootSelector, зависший лоадер (aria-busy/data-loading > maxLoadingMs, MutationObserver-трекер), битые img (complete && naturalWidth === 0), мелкие touch-цели < 36px как WARN. Запуск: onAfterStep(goto), команда checkLayout, перед screenshot, финальная проверка runner.
- `probe-motion`: команды checkMotion и checkReducedMotion. Сэмплы computed style[property] + rect до/mid(sampleAtRatio)/после триггера (auto/none/tap/hover/focus), getAnimations, rAF frameDeltas/p95/max/фризы > maxFrameMs, PerformanceObserver('longtask') с проверкой supportedEntryTypes (WebKit skip), горизонтальный дрейф ширины (tabular-nums hint, maxHorizontalDriftPx), FAIL при start===end и телепортации mid==start/end, captureMidframe -> artifacts/motion/*-mid.png. Reduced motion: emulateMedia reduce, проверка computed transition/animation duration.
- `probe-visual`: команда screenshot; ждёт document.fonts.ready, caret hide, ждёт конечные анимации (midframe не ждёт), применяет maskTargets; эталоны через ArtifactStore (LocalArtifactStore(cwd)) в qa/baselines/<device>/<state-or-theme>/<flow>/<name>.png; NEW_BASELINE без эталона; pixelmatch+pngjs diff, diff PNG в artifacts/.../diffs; --update-baselines перезаписывает.
- `src/plugins/index.ts`: PROBE_PLUGIN_IDS, PROBE_PLUGINS, ALL_PLUGINS (network-guard + 4 зонда), createPluginRegistry(), реэкспорт API.
- Пакеты добавлены: pixelmatch@8 (ISC в package), pngjs@7 (MIT), @types/pngjs (dev).

## Интеграция
- `src/core/pluginRegistry.ts`: QaPluginHooks.onAfterFlow, QaPlugin.commands (QaCommand/QaCommandResult).
- `src/core/artifactStore.ts`: LocalArtifactStore.read(), опциональный ArtifactStore.read? для эталонов.
- `src/engine/actionRunner.ts`: команды плагинов владеют checkLayout/checkMotion/checkReducedMotion/screenshot; при отключении через --disable-modules шаг получает SKIPPED; hookMeta.activeStep/lastStep, StepResult.details.
- `src/engine/runner.ts`: createPluginRegistry, hookMeta (artifacts, baselineStore, artifactPrefix, deviceClass/orientation/colorScheme/dataState/reducedMotion/network/flowId/hasTouch/isMobile/updateBaselines/selectedPlugins), onAfterFlow, пропуск дублирующих console/net проверок при активном probe-console-net, финальный overflow через probe-layout.
- `src/cli.ts` + `RunOverrides`: флаг --update-baselines; `src/contracts/schema.ts`: опциональные поля checkMotion (trigger, property, sampleAtRatio, durationMs, maxFrameMs, maxHorizontalDriftPx, captureMidframe...), screenshot (maskTargets, maxDiffRatio, pixelThreshold), checkLayout.maxLoadingMs; qa/schema.json переэкспортирован.

## Проверка
- `npm run build` — exit 0.
- `qa export-schema --out qa` и `qa validate fixtures/valid-sample-plan.json` — OK; invalid-plan exit 2.
- Node-проверка: реестр содержит network-guard + 4 probe с командами; disable-modules отключает все 4; ActionRunner возвращает SKIPPED для checkLayout/checkMotion/checkReducedMotion/screenshot; pixel diff (0% и 100%, diffPng), baseline path, frame stats, фильтры console-net работают.
- Браузерные бинарники не установлены; реальный прогон браузера не выполнялся (будет в Части 6).
