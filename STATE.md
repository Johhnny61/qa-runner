# qa-runner — STATE (Часть 4 из 6)

## Статус
- Часть 4 готова: модули module-matrix и module-explorer, интеграция в runner/cli/playwrightDriver, сборка exit 0, unit-тесты exit 0. Следующая: Часть 5.

## module-matrix (src/modules/matrix.ts, id: module-matrix, defaultEnabled)
- Плагин зарегистрирован в src/plugins/index.ts (ALL_PLUGINS/MODULE_PLUGINS), отключается через --disable-modules module-matrix (тогда legacy-прогон по профилям с первыми значениями).
- Комбинации: device x orientation x colorScheme x reducedMotion x network x cpuThrottle x locale? x timezone? x dataState.
- Стратегии: smoke (по умолчанию, 1 быстрый набор), pairwise (жадный all-pairs, проверка покрытия всех пар, 24 строки на 224 пары для sample-плана), full (декартово произведение, total runs в логе, hard cap --max-combinations по умолчанию 60, MatrixCombinationLimitError exit 2).
- dataState: default/offline встроены; empty/edge/loading/error ищутся в test-plan.json (mockRoutes по маркеру/5xx/delay>=2000/пустой или edge-ответ, setStorage-значение состояния). Ненайденное состояние -> запись NOT_CONFIGURED (не пропускается молча); loading-задержка нормализуется в 2-3с (2500ms), error без 5xx получает 500.
- WebKit + cpuThrottle=4 -> SKIPPED с причиной (CDP только Chromium). stateMockRoutes ставятся перед базовыми; localStorage инжектится через addInitScript.
- Экспорт: generateMatrixPlan, generateMatrixCombinations, generatePairwiseAssignments/Tuples, verifyPairwiseCoverage, findDataStateSetup, applyDataStateSetup, mergeMockRoutes, MatrixCombinationLimitError, matrixPlugin.

## module-explorer (src/modules/explorer.ts, id: module-explorer, включается --explore)
- BFS-обход видимых интерактивных элементов (same-origin a[href], button, role=button/tab/switch, checkbox/radio, select, menu/accordion-триггеры); работает на vite-pwa и любом --url.
- Подпись состояния: URL + открытые dialog/role=dialog/aria-modal/.modal/.drawer + активные табы + compact hash (djb2) заголовков и интерактивных элементов.
- Защита от циклов: visited states по подписи, visited actions state::action; закрытие модалок Escape / кнопка close / goBack; восстановление состояния через reset+replay пути + resetContext при расхождении.
- Фильтр destructive по text/aria-label/title/name/href/data-testid (delete, remove, logout, sign out, pay, buy, reset, clear, удалить, выйти, оплатить, сбросить), обход только с --allow-destructive.
- Лимиты --max-depth (2), --max-actions (25), --max-time-ms (30000); пропуски с причинами destructive/external-link/visited/limit/disabled.
- Результат: screens (с elements), elements, transitions, skipped, stats/limits; сохраняется в artifacts .runs/<runId>/explorer__.../explorer.json и summary.explorer.

## Интеграция
- playwrightDriver: colorScheme/reducedMotion/locale/timezone через context; offline через context.setOffline(true) (network=offline, offline=true или dataState=offline); slow-3g и cpuThrottle через CDP только на Chromium, на WebKit/при сбое статус SKIPPED + notes; environmentStatus в hookMeta; storageInit через addInitScript.
- runner.ts: combinations из module-matrix, прогон combo x flow, уникальные метки label__mN; статусы SKIPPED/NOT_CONFIGURED в RunCaseResult/RunSummary; Enforce via createLocalEntitlementGate + enforceEntitlementLimits (maxDevices, maxCombinations); explorer-этап после flows; matrix/explorer в reportMeta и RunSummary.
- cli.ts: --matrix, --states, --max-combinations, --explore, --max-depth, --max-actions, --max-time-ms, --allow-destructive; вывод PASS/FAIL/SKIPPED/NOT_CONFIGURED, Matrix и Explorer строк; ошибки конфига exit 2.
- schema.ts не менялся (schemaVersion 1); новых npm-зависимостей нет.

## Проверка
- `npm run build` — exit 0.
- `npx tsx tests/modules.test.ts` (файл tests/modules.test.ts) — exit 0: pairwise 224/224 пар, full cap exit 2, NOT_CONFIGURED/SKIPPED(WebKit)/READY, destructive-фильтр, compact hash.
- CLI: `qa run fixtures/valid-sample-plan.json --matrix full` — exit 2 (2304 > 60); validate — OK; нечисловой --max-combinations — exit 2.
- Браузерные бинарники не установлены; реальный прогон браузера не выполнялся (будет в Части 6).
