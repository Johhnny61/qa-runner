# qa-runner

Модульный CLI для кросс-платформенного QA: матрица устройств/тем/сетей/состояний данных, проверки layout/motion/visual/console-net, BFS-обход UI и самодостаточный отчёт.

## Установка

```bash
npm install
npm run build
npx playwright install chromium webkit   # бинарники браузеров для прогонов
npm link                                  # опционально: команда qa в PATH (или node dist/cli.js)
```

Требуется Node.js >= 20. Схема плана: `qa/schema.json` (`qa export-schema --out qa/`), пример — `fixtures/valid-sample-plan.json`. Инструкция для AI-агента по генерации плана — `prompts/GENERATOR.md`.

## Быстрый старт

Vite/PWA (цель `vite-pwa` с `baseUrl` и `serverCommand` в `test-plan.json`):

```bash
qa validate test-plan.json
qa run test-plan.json
qa report
```

Любой сайт по URL (Next/React/Vue/prod/staging — цель `web-url`, `serverCommand` не нужен):

```bash
qa run test-plan.json --url https://example.test
# или только план с target.type="web-url" и baseUrl
```

## Устройства

5 базовых классов: `android-phone`, `ios-phone`, `desktop`, `ipad`, `android-tablet`; опционально `desktop-webkit` (только явным указанием). Алиасы: `mobile`, `tablets`, `desktop`, `all`.

```bash
qa run test-plan.json --devices mobile,tablets --orientation both
```

WebKit в Playwright — не реальный iOS Safari и не реальное железо; ограничения движков всегда показываются в отчёте.

## Модули и флаги

Плагины: `network-guard`, `probe-console-net`, `probe-layout`, `probe-motion`, `probe-visual`, `module-matrix`, `module-explorer`, `reporter-json`, `reporter-html`, `reporter-cloud`.

```bash
# включить/выключить модули (denylist побеждает; reporter-json/html добавляются автоматически)
qa run test-plan.json --modules module-explorer,probe-motion
qa run test-plan.json --disable-modules probe-motion,reporter-html

# видео, матрица, обход
qa run test-plan.json --record-all                 # видео и для успешных кейсов (падения пишутся всегда)
qa run test-plan.json --matrix pairwise --states default,empty,error --max-combinations 40
qa run test-plan.json --explore --max-depth 2 --max-actions 25 --max-time-ms 30000 --allow-destructive
qa run test-plan.json --flow login-flow --update-baselines --headed
```

`--matrix`: `smoke` (по умолчанию), `pairwise`, `full`. `--explore` включает BFS-обход интерфейса (`module-explorer`, по умолчанию выключен). `qa run` печатает пути отчётов; при ошибке конфига код выхода 2, при падении тестов — 1.

## Отчёты

`qa/.runs/latest/report.html` и `report.json` (плюс `index.json` и копии в `qa/.runs/<runId>/`). HTML — один статический файл без CDN и внешних скриптов: сводка, ограничения движков, модули, фильтры матрицы (устройство/ориентация/тема/данные/статус), SVG-график `frameDeltas` с порогом, visual diff «Эталон/Новый/Diff», explorer-карта, видео/`failure.png`/логи/`blockedExternal`/точная команда `npx playwright show-trace` для `trace.zip`. Все пути в отчёте относительные.

```bash
qa report                 # печатает путь report.html и пытается открыть его в браузере ОС
qa report --no-open       # только путь
qa report --run <runId>   # конкретный прогон
```

## Точки расширения

- Нативные приложения: `target.type` `ios-native`, `android-native`, `desktop-app` уже в схеме; будущие драйверы (`driver-ios-sim`, `driver-appium`, `driver-maestro`) реализуют контракт `DeviceDriver` (`src/drivers/types.ts`) и регистрируются в `src/targets/index.ts`.
- Новые проверки/модули/репортёры — плагины `QaPlugin` (`kind`: `guard|probe|module|reporter`) в `src/plugins/index.ts`.
- Будущая подписка/облако: заглушка `reporter-cloud` (`defaultEnabled: false`) готовит payload локально и ничего не отправляет; проверяет `entitlement.cloudUpload` (`src/core/entitlement.ts`) и `QA_CLOUD_ENDPOINT`. Включение: `--modules reporter-cloud`.
