// Сборка в Cloudflare (Workers Builds): создаёт wrangler.toml без настроек клуба.
// Настройки клуба и секреты живут в панели Cloudflare (Settings → Variables and Secrets),
// а деплой с --keep-vars их не трогает.
//
// Переменные сборки (Settings → Builds → Variables):
//   WORKER_NAME — имя Worker'а (как в панели), DB_ID — id базы D1, DB_NAME — её имя (необязательно)
import { writeFileSync } from "node:fs";

const name = process.env.WORKER_NAME;
const dbId = process.env.DB_ID;
if (!name || !dbId) {
  console.error("Нужны переменные сборки WORKER_NAME и DB_ID (Settings → Builds → Variables).");
  process.exit(1);
}
writeFileSync(
  "wrangler.toml",
  `name = "${name}"
main = "src/index.ts"
compatibility_date = "2025-09-01"

[[rules]]
type = "Data"
globs = ["**/*.woff2"]
fallthrough = true

[[rules]]
type = "Text"
globs = ["**/*.sql"]
fallthrough = true

[triggers]
crons = ["*/5 * * * *"]

# Логи Worker'а (Workers → бот → Observability). Включаются при каждой выкладке,
# чтобы переключатель в панели не сбрасывался деплоем.
[observability]
enabled = true
head_sampling_rate = 1

[[d1_databases]]
binding = "DB"
database_name = "${process.env.DB_NAME || name}"
database_id = "${dbId}"
`,
);
console.log(`wrangler.toml для ${name} готов`);
