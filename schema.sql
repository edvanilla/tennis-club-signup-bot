-- Схема базы D1 для бота записи на тренировки

CREATE TABLE IF NOT EXISTS sessions (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  starts_at  INTEGER NOT NULL,          -- время начала, мс UTC
  week       TEXT    NOT NULL,          -- понедельник недели (локальная дата), для правила «кто ещё не играл на этой неделе»
  level      TEXT,
  coach      TEXT,
  location   TEXT,
  capacity   INTEGER NOT NULL,
  status     TEXT    NOT NULL DEFAULT 'open',   -- open | cancelled
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions(starts_at);
CREATE INDEX IF NOT EXISTS idx_sessions_week ON sessions(week);

CREATE TABLE IF NOT EXISTS users (
  id       INTEGER PRIMARY KEY,        -- Telegram user id
  name     TEXT,
  username TEXT,
  kind     TEXT,                       -- employee | family (по тегу в группе; если тега нет — спрашиваем)
  tag      TEXT,                       -- тег участника в группе клуба
  dm_ok    INTEGER NOT NULL DEFAULT 0, -- 1 = пользователь нажал Start в личке, ему можно писать
  synced_at INTEGER                    -- когда последний раз сверяли с группой
);

-- Заявка на сессию. Кто в основном составе, а кто в резерве — пересчитывается по правилам приоритета
CREATE TABLE IF NOT EXISTS bookings (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  user_id    INTEGER NOT NULL,
  status     TEXT    NOT NULL,          -- active | cancelled
  state      TEXT,                      -- in | reserve (последний посчитанный результат)
  created_at INTEGER NOT NULL,
  updated_at INTEGER,
  reminded   INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_bookings_active
  ON bookings(session_id, user_id) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_bookings_user ON bookings(user_id, status);
CREATE INDEX IF NOT EXISTS idx_bookings_session ON bookings(session_id, status);

-- Сообщения со списком сессий в группе, которые бот держит актуальными
CREATE TABLE IF NOT EXISTS boards (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id    INTEGER NOT NULL,
  message_id INTEGER NOT NULL,
  title      TEXT,
  from_ms    INTEGER NOT NULL,
  to_ms      INTEGER                     -- NULL = все будущие сессии
);

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Личные сообщения, которые не успели отправить сразу (большая рассылка не влезла в лимит запросов) — их отправит cron
CREATE TABLE IF NOT EXISTS outbox (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id    INTEGER NOT NULL,
  text       TEXT    NOT NULL,
  kb         TEXT,
  created_at INTEGER NOT NULL
);

-- История сессии для мини-аппа: кто записался, отказался, перенёс, ушёл в запас или вернулся и почему
CREATE TABLE IF NOT EXISTS events (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  session_id INTEGER NOT NULL,
  user_id    INTEGER,                    -- NULL — событие самой сессии (правка, отмена)
  kind       TEXT    NOT NULL,           -- join | cancel | move_out | bench | in | removed | left | edit | session_cancel
  by_id      INTEGER,                    -- из-за кого (вытеснил / освободил место)
  info       TEXT,                       -- JSON с подробностями
  at         INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_events_session ON events(session_id, at);
