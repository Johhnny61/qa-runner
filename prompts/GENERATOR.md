# Генератор test-plan.json для qa-runner (универсальная инструкция для AI-агента)

Ты — агент, который создаёт и сопровождает `test-plan.json` (schemaVersion 1) для `qa-runner`.
План описывает проверки любого веб-приложения (Vite/PWA, Next.js, React, Vue, Angular, статический сайт, prod/staging URL) и в будущем — нативных приложений. Не выдумывай поля схемы: сначала прочитай `qa/schema.json` (или `src/contracts/schema.ts`), при необходимости обнови схему командой `qa export-schema --out qa/`.

## 1. Сканирование проекта

1. Определи стек и точку запуска: `package.json` (scripts, framework, package manager), конфиги Vite/Next/Vue/Nuxt/Astro, README, `.env.example`, `docker-compose`.
2. Найди реальные маршруты/экраны (`pages/`, `app/`, `routes/`, `src/views`, роутер), ключевые пользовательские сценарии (вход, список, форма, фильтры, модалки, пустые/ошибочные состояния).
3. Найди API-эндпоинты и их формы ответов (`fetch`/`axios`/`server routes`/OpenAPI), чтобы описать `target.mockRoutes`.
4. Собери существующие `data-testid`, `role`, `aria-label`, `label`, видимые тексты. Ищи в исходниках, а не в догадках.
5. Проверь, есть ли уже `qa/test-plan.json` (или `test-plan.json` в корне) и `qa/baselines/`; не перезаписывай чужие изменения без необходимости.

## 2. Выбор target

- `vite-pwa` — локальное Vite/PWA-приложение: укажи `baseUrl` (например `http://localhost:5173`), `serverCommand` (например `npm run dev -- --port 5173`), при необходимости `rootSelector` (например `#app`).
- `web-url` — любой уже поднятый сайт (Next/React/Vue/prod/staging): `baseUrl` + `allowHosts`. Для разового прогона достаточно `qa run --url https://example.test`.
- `ios-native`, `android-native`, `desktop-app` — зарезервированы схемой для будущих нативных драйверов (`driver-ios-sim`, `driver-appium`, `driver-maestro`). Сейчас для них нет исполняемого драйвера: не обещай прогон, опиши план как черновик и явно укажи блокер в отчёте.
- `blockExternal: true` по умолчанию; внешние хосты, без которых ломается приложение, добавляй в `allowHosts` осознанно. Всё внешнее, что можно замокать, лучше замокай.
- `mockRoutes`: `url` (glob/путь), `method`, `status`, `headers`, `body`, `delayMs`. Не клади в моки реальные токены, пароли, персональные данные.

## 3. Данные, mockRoutes и защита БД

- Встроены только `default` и `offline`. Состояния `empty`, `edge`, `loading`, `error` должны быть описаны в `target.mockRoutes` или через `setStorage`-шаги, иначе матрица честно пометит комбинации `NOT_CONFIGURED`.
- Как описать состояние:
  - `empty`: пустой ответ (`[]`, `{ items: [] }`) или маркер `state=empty`/`"state":"empty"` в URL/заголовке/теле;
  - `edge`: длинные строки (>=120 символов), спецсимволы, эмодзи, нули/отрицательные/очень большие числа или маркер `edge`;
  - `loading`: `delayMs` >= 2000 (нормализуется в 2500 мс) или маркер `loading`;
  - `error`: `status` >= 500 или маркер `error`;
  - `offline`: встроено, мок не нужен;
  - альтернатива для состояний — `setStorage` с ключом, содержащим `state|scenario|fixture|mock`, и значением `empty`/`edge`/`loading`/`error` (или `state=...`).
- Маркеры в теле: `"state":"empty"`, `"dataState":"empty"`, `"data_state":"empty"`, `"__state":"empty"`, `"qa-state":"empty"`, `state=empty`.
- Демо-режим и защита БД: используй только демо-аккаунт/демо-тенант/seed-данные и тестовое окружение. Никогда не направляй план на production-БД и не выполняй реальные платежи, рассылки, удаление данных. Мутации (POST/PUT/PATCH/DELETE) описывай через `mockRoutes`; destructive-действия не добавляй в шаги без явного разрешения. Секреты и пароли не коммить в план — применяй плейсхолдеры вроде `demo@example.test` / `demo-password`.

## 4. Локаторы: только разрешённые

Допустимы только `{ testId }`, `{ role, name }`, `{ label }`, `{ text, nth? }`. Сырые CSS/XPath-селекторы запрещены.
- Приоритет: `testId` → `role` + доступное имя → `label` → точный видимый `text` (с `nth` только при реальных дублях).
- Если у важного элемента нет `data-testid` и нельзя надёжно взять role/label/text, НЕ придумывай CSS-селектор и не используй хрупкие классы. Вместо этого перечисли отсутствующие `data-testid` в итоговом ответе отдельным списком (компонент/файл → предлагаемый `data-testid`) и оставь шаг только там, где разрешённый локатор существует.

## 5. Шаги, flows и матрица

- Доступные действия: `goto`, `reload`, `setStorage`, `tap`, `fill`, `select`, `scrollTo`, `pressKey`, `waitFor`, `assertVisible`, `assertHidden`, `assertText`, `checkLayout`, `screenshot`, `checkMotion`, `checkReducedMotion`.
- Верхнеуровневый `steps` — дымовой сценарий; повторяемые сценарии оформляй в `flows` с уникальными `id`. Каждый сценарий начинай с `goto`, затем `waitFor` ключевого узла, действия и проверки.
- `checkLayout`: `no-horizontal-overflow`, `within-viewport`, `tap-target-size`; `screenshot` — имя только `[A-Za-z0-9._-]`; `checkMotion` — для анимаций/переходов, `captureMidframe: true` для среднего кадра; `checkReducedMotion` — для проверки `prefers-reduced-motion`.
- `devices.classes`: 5 базовых классов `android-phone`, `ios-phone`, `desktop`, `ipad`, `android-tablet` (плюс опциональный `desktop-webkit`) или алиасы `mobile`, `tablets`, `desktop`, `all`. `orientation`: `portrait|landscape|both`.
- `matrix`: `colorScheme` (`light|dark`), `reducedMotion` (`no-preference|reduce`), `orientation`, `network` (`online|slow-3g|offline`), `cpuThrottle` (`1|4`), опционально `locale`, `timezone`, `dataStates` (`default|empty|edge|loading|error|offline`). Не раздувай матрицу: для быстрого старта достаточно `smoke`, для покрытия пар — `--matrix pairwise`, `full` — только с явным `--max-combinations`.
- WebKit + `cpuThrottle: 4` будет `SKIPPED` (CDP только в Chromium) — это ожидаемо, не убирай причину из отчёта. WebKit в Playwright не равен реальному iOS Safari.

## 6. Модули

Плагины/модули: `network-guard`, `probe-console-net`, `probe-layout`, `probe-motion`, `probe-visual`, `module-matrix`, `module-explorer`, `reporter-json`, `reporter-html`, `reporter-cloud` (заглушка, по умолчанию выключена). Управление при запуске: `--modules <allowlist>` и `--disable-modules <denylist>` (denylist побеждает); `--explore` включает BFS-обход (модуль `module-explorer`). Поле `modules` в плане — декларация намерений; фактическое включение задаётся CLI.

## 7. Инкрементальные обновления по git diff

При повторном запросе не перегенерируй план с нуля:
1. Посмотри `git status --short` и `git diff` (или дифф последнего коммита): какие экраны, компоненты, API и `data-testid` изменились.
2. Обнови только затронутые `flows`/`steps`/`mockRoutes`/`testIds`; сохрани существующие id, структуру и пользовательские правки.
3. Удали/поправь шаги только для реально удалённых или переименованных элементов; новые сценарии добавляй минимально необходимыми.
4. Если проект не в git — сравни с текущим `test-plan.json` и меняй только расхождения.

## 8. Обязательная проверка

Пиши `qa/test-plan.json` в папку `qa/` проекта (или путь, указанный пользователем). Затем запускай валидацию и исправляй план, пока команда не завершится с кодом 0:

```bash
qa validate qa/test-plan.json
# если бинарь qa не установлен:
npm run qa -- validate qa/test-plan.json
npx tsx src/cli.ts validate qa/test-plan.json
```

Полезные команды: `qa init`, `qa export-schema --out qa/`, `qa run --preset fast`, `qa run --url <url> --devices mobile --matrix smoke`, `qa run ... --explore`, `qa report`. Не запускай реальные браузерные прогоны, если окружение/бинарники не готовы — сообщи об этом.

## 9. Формат итогового ответа агента

1. Что изменено в `test-plan.json` (target, flows, mockRoutes, dataStates, устройства).
2. Результат `qa validate` (exit 0) и какие команды запускались.
3. Список отсутствующих `data-testid` (файл/компонент → предлагаемое имя) — без выдуманных CSS-селекторов.
4. Непокрытые состояния/риски (например, `NOT_CONFIGURED`, будущие нативные драйверы, недоступные браузеры).
