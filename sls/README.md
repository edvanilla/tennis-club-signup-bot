# Telegram Serverless (эксперимент)

Тот же бот, что на Cloudflare, но запущенный на [Telegram Serverless](https://core.telegram.org/bots/serverless):
база — SQLite платформы, Bot API — `sdk/api`, вебхук и проверку initData делает Telegram, мини-апп хостится там же.

`runtime.ts` — переходник: интерфейс D1 поверх `sdk/db` (параметры `?`/`?N` → `:pN`), Bot API через `sdk/api`,
отложенная работа (`waitUntil`) дожидается до конца вызова. `build.mjs` собирает из него проект `tgcloud`.

## Сборка и выкладка

```bash
# 1. собрать проект (третий аргумент — переменные поверх [vars], например ADMIN_IDS)
node sls/build.mjs ../tennis-sls path/to/wrangler.toml '{"ADMIN_IDS":"123,456"}'

# 2. в папке проекта
cd ../tennis-sls
npm install
npx tgcloud login     # CLI-токен: BotFather → бот → Serverless → CLI Access
npx tgcloud push      # печатает адрес мини-аппа https://app<id>.tgcloud.ai/
npx tgcloud run tasks/setup '{ appUrl: "https://app<id>.tgcloud.ai/" }'
```

## Отличия от Cloudflare

- Нет аватарок участников (для скачивания фото нужен токен бота) — в приложении инициалы.
- Нет таймеров: пост в группе правит фоновая задача `board` (с той же паузой `BOARD_EDIT_GAP_SECONDS`).
- `batch` выполняет запросы по очереди, без транзакции.
- Лимиты платформы (CPU, запросы, хранилище) и цена пока не опубликованы.
