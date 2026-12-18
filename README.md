# qa-runner

Кросс-платформенный QA в терминале: Playwright-матрица устройств, проверки layout/motion/visual/console-net, BFS-обход UI и самодостаточный отчёт с готовыми промтами для ИИ.

## Установка

Нужен Node.js >= 20.

```bash
npm install
npm run build
npx playwright install chromium webkit
npm link
```

После `npm link` команда `qa` доступна в PATH (альтернатива: `node dist/cli.js ...`).

## Быстрый старт: цикл из 4 команд

```bash
qa init                      # определить стек, создать qa/config.json и qa/schema.json, настроить .gitignore
qa prompt generate --copy    # скопировать ИИ промт для генерации qa/test-plan.json
qa run --preset fast         # быстрый прогон: ios-phone + android-phone, portrait, matrix smoke
qa report                    # открыть qa/.runs/latest/report.html в браузере
```

Если ИИ уже создал `qa/test-plan.json`, начните с `qa validate qa/test-plan.json`, затем `qa run --preset fast`.

Для обычного сайта без Vite: `qa init` выберет режим `web-url`; укажите `baseUrl` в `qa/config.json` или запускайте `qa run --url https://example.test` (без плана сработает минимальный smoke).

## Что дальше

- Подробное руководство: [docs/USER_GUIDE.md](docs/USER_GUIDE.md) — первый запуск, Vite/PWA и `--url`, пресеты и все флаги, `config.json`, матрица и ограничения движков, разбор `report.html` и `trace.zip`, работа с ИИ, частые проблемы и карта расширений.
- Инструкция для ИИ-генератора плана: [prompts/GENERATOR.md](prompts/GENERATOR.md).
- Инструкция по исправлению падений: [prompts/FIX_BUGS.md](prompts/FIX_BUGS.md).
- Справка по командам и примерам: `qa --help`.
