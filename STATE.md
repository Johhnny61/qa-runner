# qa-runner — STATE (Часть 2 из 6)

## Статус
- Часть 2 готова: 5 классов устройств + desktop-webkit, target-адаптеры, network guard, PlaywrightDriver с видео при падении, исполнитель шагов, cleanup, `qa run`. Следующая: Часть 3.

## Структура
- Часть 1 сохранена: package.json (bin `qa`), src/contracts/schema.ts (Zod-контракты), exportJsonSchema.ts, src/core/pluginRegistry.ts, entitlement.ts, artifactStore.ts, fixtures/, qa/schema.json.
- src/drivers/devices.ts — `resolveDeviceProfiles(input, orientation)`, `getDeviceProfile`, `parseDeviceSelectors`, `supportsOrientation`, `PLAYWRIGHT_PRESET_NAMES`; 5 базовых классов + opt-in desktop-webkit; алиасы all/mobile/tablets/desktop и список через запятую; portrait/landscape/both поворачивает viewport/screen телефонов и планшетов; `engineLimitations` у каждого профиля.
- Проверенные пресеты @playwright/test 1.66.0: android-phone=Pixel 7, ios-phone=iPhone 14, desktop=Desktop Chrome, desktop-webkit=Desktop Safari, ipad=iPad Pro 11, android-tablet=Galaxy Tab S9; есть явные fallback-профили.
- src/targets/serverManager.ts — `ServerManager.ensure` (переиспользует живой baseUrl или spawn serverCommand с ожиданием готовности), `stopAll`/group stop, `normalizeBaseUrl`, `isServerReady`.
- src/targets/vitePwaTarget.ts — `VitePwaTarget`, defaultNetworkPolicy blockExternal=true; webUrlTarget.ts — `WebUrlTarget` без запуска сервера, разрешает origin сайта + allowHosts; index.ts — `createTargetAdapter`.
- src/targets/stubs.ts — `TARGET_STUB_REGISTRY` (ios-native/android-native/desktop-app), `NotImplementedTargetError` с `code=NOT_IMPLEMENTED` и подсказкой про Appium/Maestro.
- src/plugins/networkGuard.ts — `networkGuardPlugin` (kind guard), `installNetworkGuard`, `isHostAllowed`; default-deny, loopback/allowHosts, blockedExternal (не requestfailed), mockRoutes (status/headers/body/delayMs).
- src/drivers/playwrightDriver.ts — `PlaywrightDriver extends DeviceDriver`, `recordVideo` с размером viewport на каждом контексте; retain-on-failure: `page.video()` -> `context.close()` -> `video.saveAs` через ArtifactStore, успех `video.delete()` если не record-all; при падении failure.png, trace.zip, failure.json (URL/title/DOM/ошибка/последние шаги/диагностика).
- src/engine/locatorResolver.ts — только testId, role+name, label, text(+nth); >1 без nth — явный `LOCATOR_AMBIGUOUS`, 0 — `LOCATOR_NOT_FOUND`; CSS запрещён.
- src/engine/actionRunner.ts — все 16 flat-команд, хуки onBeforeStep/onAfterStep/onFailure, SKIPPED если опциональный модуль (layout/motion/reduced-motion/screenshots) зарегистрирован, но отключён; скриншоты в artifacts.
- src/engine/runner.ts — `runPlan`, `RunOverrides`, `RunSummary`, `buildArtifactLabel` (device__orient__theme__state__flow), `RunnerConfigError`; собирает target lifecycle, devices и flows, запускает первые значения matrix (полная матрица — Часть 3), проверяет globalChecks, сохраняет failure-артефакты.
- src/core/cleanup.ts — `CleanupManager`: LIFO-задачи, SIGINT(130)/SIGTERM(143), runAll в finally; закрывает драйверы/видео, target-серверы, абортит prepare.
- src/cli.ts — `qa validate`, `qa export-schema`, `qa run` с флагами --plan/--target/--url/--devices/--orientation/--flow/--modules/--disable-modules/--headed/--record-all; `qa report` пока заглушка.

## Контракты и детали
- src/drivers/types.ts: добавлены `DriverFailureContext` и `DeviceDriver.markFailure`; src/targets/types.ts: `PreparedTarget.dispose?`.
- Артефакты: `.runs/<runId>/<label>.webm`, `.runs/<runId>/<label>/{failure.png,trace.zip,failure.json}`, скриншоты `.runs/<runId>/<label>/screenshots/<name>.png`; коллизий нет.
- `--modules/--disable-modules` фильтруют PluginRegistry (сейчас зарегистрирован network-guard; id модулей появятся в Части 3).

## Команды и проверка
- `npm run build` — exit 0, dist/cli.js исполняемый.
- node-проверка резолвера и алиасов — exit 0: all+both=9 профилей, all,desktop-webkit=10; mobile 412x839<->839x412; tablets landscape 1194x834 и 1024x640; label `desktop__landscape__dark__empty__login-flow`; locator ambiguity/nth, allowed/blocked hosts и NOT_IMPLEMENTED заглушки проверены.
- node-проверка ServerManager — exit 0: spawn+readiness, повторный ensure reused=true, stop закрывает порт.
- `npm run qa -- validate fixtures/valid-sample-plan.json` — exit 0; `qa run --devices bogus` — exit 2; `qa run --target ios-native` — exit 2 с NOT_IMPLEMENTED.
- Браузерные бинарники Playwright локально не установлены, поэтому реальный запуск браузера не выполнялся (пакеты не добавлялись).

## Следующая Часть 3
- Полная матрица (colorScheme/reducedMotion/orientation/network/cpu/locale/timezone/dataStates), data-state seeding и mock-профили, модули smoke/layout/motion/screenshots и отчёты.
