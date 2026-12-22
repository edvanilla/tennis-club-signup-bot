// Бот записи на тренировки клуба: Cloudflare Worker + D1
//
// Запись — это заявка. Кто попадает в основной состав (до capacity человек), а кто в резерв,
// бот пересчитывает после каждого изменения по правилам клуба:
//   1) приоритетная группа (PRIORITY_GROUP, например сотрудники) раньше остальных (OTHER_GROUP);
//   2) кто раньше записался.
// На неделе у человека может быть только одна заявка (остальные сессии недели — только через перенос).
// До фиксации состава (LOCK_HOURS до начала) человека из основного состава может вытеснить человек
// с более высоким приоритетом — бот сразу сообщает об этом в личку.

import { TG, esc, type Keyboard } from "./tg";
import { handleApi, APP_PATH } from "./api";
import SCHEMA from "../schema.sql";
import { fmt, fmtShort, fmtButton, fmtParts, weekKey, parseLocal, dayStart, weekdayTime, WEEKDAYS, localHour, localDate, atLocal } from "./time";

export interface Env {
  DB: D1Database;
  BOT_TOKEN: string;
  PHOTOS?: string;
  WEBHOOK_SECRET: string;
  TIMEZONE?: string;
  DEFAULT_CAPACITY?: string;
  REMIND_HOURS?: string;
  CANCEL_CUTOFF_HOURS?: string;
  LOCK_HOURS?: string;
  GROUP_ID?: string;
  CLUB_NAME?: string;
  PRIORITY_GROUP?: string;
  PRIORITY_GROUP_PLURAL?: string;
  OTHER_GROUP?: string;
  OTHER_GROUP_TAGS?: string;
  MAX_PER_WEEK?: string;
  DEFAULT_TEMPLATE?: string;
  QUIET_HOURS?: string;
  EVENING_REMINDER?: string;
  BOARD_EDIT_GAP_SECONDS?: string;
  CRON_SYNC_BATCH?: string;
  CRON_REMIND_BATCH?: string;
  MAX_WEEKS_AT_ONCE?: string;
  APP_WEEKS_AHEAD?: string;
  APP_AUTH_MAX_AGE_HOURS?: string;
  APP_COLOR_COURT?: string;
  APP_COLOR_MARK?: string;
  WEEK_START?: string;
  REQUIRE_BOT_START?: string;
  MEMBERS_ONLY?: string;
  REMIND_BENCH?: string;
  POST_NAMES?: string;
  POST_TITLE?: string;
  POST_DELETE_COMMAND?: string;
  PIN_POST?: string;
  RICH_POST?: string;
  TAP_CARD?: string;
  TAP_APP?: string;
  POST_STYLE?: string;
  SUBREQUEST_LIMIT?: string;
  DEFAULT_WEEKS?: string;
  BUTTON_OPEN_ICON?: string;
  BUTTON_FULL_ICON?: string;
  EPHEMERAL_REPLIES?: string; // "0" — отключить ответы «видно только вам» в группе
  GROUP_ANNOUNCE?: string; // "0" — не объявлять в группе об отмене/изменении сессий
  ADMIN_IDS?: string;
  TG_API?: string; // только для локальных тестов
}

export type Session = {
  id: number;
  starts_at: number;
  week: string;
  level: string | null;
  coach: string | null;
  location: string | null;
  capacity: number;
  status: string;
};
export type TgUser = { id: number; first_name: string; last_name?: string; username?: string };
export type Entry = { bid: number; uid: number; name: string; kind: string | null; state: "in" | "reserve"; pos: number; at: number; tag: string | null };

export const HOUR = 3_600_000;
/** Сколько считать сверку с группой свежей при нажатиях (ушедших из группы убирает крон) */
export const SYNC_FRESH = 10 * 60_000;

// Шаблон недели, если DEFAULT_TEMPLATE не задан в конфиге (дальше меняется командой /template)
const FALLBACK_TEMPLATE = `Wed 19:00 | Beginners | | | 4
Thu 18:00 | Intermediate | | | 4
Fri 07:00 | Advanced | | | 4`;

export const perWeekText = (c: Ctx) =>
  c.cfg.maxPerWeek === 0 ? "" : c.cfg.maxPerWeek === 1 ? "One session per person per week. " : `Up to ${c.cfg.maxPerWeek} sessions per person per week. `;
export const priorityNote = (c: Ctx) =>
  `${perWeekText(c)}When a session is full, ${c.cfg.prioPlural} go first, then whoever signed up earlier.`;
export const notMember = (c: Ctx) => `Sorry, sign-up is only for members of the ${c.cfg.club} group.`;
/** «14 – 20 Dec» или «28 Dec – 3 Jan» по ключу недели (локальная дата её первого дня) */
export function weekLabel(week: string) {
  const [y, m, d] = week.split("-").map(Number);
  const a = new Date(Date.UTC(y, m - 1, d));
  const b = new Date(Date.UTC(y, m - 1, d + 6));
  const mon = (x: Date) => x.toLocaleString("en-GB", { month: "short", timeZone: "UTC" });
  return a.getUTCMonth() === b.getUTCMonth()
    ? `${a.getUTCDate()} – ${b.getUTCDate()} ${mon(b)}`
    : `${a.getUTCDate()} ${mon(a)} – ${b.getUTCDate()} ${mon(b)}`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * Период поста — один календарный месяц (по времени клуба).
 * month: «2027-01», «jan», «january»; без него — месяц ближайшей предстоящей сессии.
 */
/** «Sessions sign-up» + «December» → «December sessions sign-up», как в опросах клуба */
export function monthTitle(title: string, month: string) {
  return `${month} ${/^[A-Z][a-z]/.test(title) ? title[0].toLowerCase() + title.slice(1) : title}`;
}

export async function monthRange(c: Ctx, month?: string) {
  let y = 0, m = 0;
  const t = (month || "").trim().toLowerCase();
  const iso = t.match(/^(\d{4})-(\d{1,2})$/);
  const byName = MONTHS.findIndex((n) => t.length >= 3 && n.toLowerCase().startsWith(t));
  const nowLocal = localDate(Date.now(), c.tz);
  if (iso) [y, m] = [Number(iso[1]), Number(iso[2])];
  else if (byName >= 0) {
    [y, m] = [Number(nowLocal.slice(0, 4)), byName + 1];
    if (m < Number(nowLocal.slice(5, 7))) y++; // «jan» в декабре — январь следующего года
  } else {
    const next = await c.db
      .prepare(`SELECT starts_at FROM sessions WHERE starts_at > ? AND status='open' ORDER BY starts_at LIMIT 1`)
      .bind(Date.now())
      .first<{ starts_at: number }>();
    const d = localDate(next?.starts_at ?? Date.now(), c.tz);
    [y, m] = [Number(d.slice(0, 4)), Number(d.slice(5, 7))];
  }
  const ym = (yy: number, mm: number) => `${yy}-${String(mm).padStart(2, "0")}-01 00:00`;
  const from = parseLocal(ym(y, m), c.tz)!;
  const to = parseLocal(m === 12 ? ym(y + 1, 1) : ym(y, m + 1), c.tz)!;
  return { from, to, name: MONTHS[m - 1], matched: !!iso || byName >= 0 };
}

export const hoursText = (h: number) => (h === 1 ? "1 hour" : `${h} hours`);
const lockNote = (c: Ctx) =>
  c.lock ? `The line-up is fixed ${hoursText(c.lock / HOUR)} before the start; after that, free spots go to the reserve list in order.` : "";

export const cap = (t: string) => t.charAt(0).toUpperCase() + t.slice(1);

const flag = (v: string | undefined, def: boolean) =>
  v === undefined || v === "" ? def : !["0", "false", "no", "off"].includes(v.trim().toLowerCase());

const num = (v: string | undefined, def: number, min = 0) => {
  const n = Number(v);
  return v !== undefined && v !== "" && Number.isFinite(n) && n >= min ? n : def;
};

/** Все настройки клуба и политики — из wrangler.toml [vars]; в коде только нейтральные значения по умолчанию */
export function readConfig(env: Env) {
  const quiet = String(env.QUIET_HOURS ?? "22-8").match(/^\s*(\d{1,2})\s*-\s*(\d{1,2})\s*$/);
  const evening = String(env.EVENING_REMINDER ?? "20:00").match(/^(\d{1,2}):(\d{2})$/);
  return {
    club: env.CLUB_NAME || "Tennis Club",
    prio: env.PRIORITY_GROUP || "Employee",
    prioPlural: env.PRIORITY_GROUP_PLURAL || "employees",
    other: env.OTHER_GROUP || "Family member",
    otherTags: env.OTHER_GROUP_TAGS ?? "Spouse,Family,Husband,Wife,Partner,Child,Son,Daughter",
    maxPerWeek: num(env.MAX_PER_WEEK, 1),
    // в панели Cloudflare переменная однострочная — строки шаблона можно разделять «\n» или «;»
    template: (env.DEFAULT_TEMPLATE || FALLBACK_TEMPLATE).replace(/\\n|;/g, "\n").trim(),
    quietFrom: quiet ? Number(quiet[1]) : null, // null — без «тихих часов»
    quietTo: quiet ? Number(quiet[2]) : null,
    eveningH: evening ? Number(evening[1]) : 20,
    eveningM: evening ? Number(evening[2]) : 0,
    editGap: num(env.BOARD_EDIT_GAP_SECONDS, 4) * 1000,
    syncBatch: num(env.CRON_SYNC_BATCH, 15, 1),
    remindBatch: num(env.CRON_REMIND_BATCH, 15, 1),
    maxWeeks: num(env.MAX_WEEKS_AT_ONCE, 8, 1),
    appWeeks: num(env.APP_WEEKS_AHEAD, 8, 1),
    authMaxAge: num(env.APP_AUTH_MAX_AGE_HOURS, 168, 1) * 3600,
    colorCourt: env.APP_COLOR_COURT || "#3f8a52",
    colorMark: env.APP_COLOR_MARK || "#d7f23c",
    // день начала недели (для лимита записей и недель в приложении): mon, tue, … sun → JS: 0 = вс, 1 = пн
    weekStart: (() => {
      const i = WEEKDAYS.indexOf(String(env.WEEK_START || "mon").trim().toLowerCase().slice(0, 3));
      return i < 0 ? 1 : (i + 1) % 7;
    })(),
    requireBotStart: flag(env.REQUIRE_BOT_START, true),
    membersOnly: flag(env.MEMBERS_ONLY, true),
    remindBench: flag(env.REMIND_BENCH, false),
    postNames: (["full", "short", "none"].includes(String(env.POST_NAMES)) ? env.POST_NAMES : "full") as "full" | "short" | "none",
    postTitle: env.POST_TITLE || "Sessions sign-up",
    postDeleteCommand: flag(env.POST_DELETE_COMMAND, true),
    pinPost: flag(env.PIN_POST, true),
    richPost: flag(env.RICH_POST, true),
    tapCard: flag(env.TAP_CARD, true),
    tapApp: flag(env.TAP_APP, true),
    postStyle: (env.POST_STYLE || "list").toLowerCase(),
    defaultWeeks: num(env.DEFAULT_WEEKS, 4, 1),
    iconOpen: env.BUTTON_OPEN_ICON ?? "🎾",
    iconFull: env.BUTTON_FULL_ICON ?? "⏳",
  };
}

export type Ev = { sid: number; uid?: number | null; kind: string; by?: number | null; info?: Record<string, unknown>; at?: number };
/** Пауза. В средах без таймеров (Telegram Serverless) — сразу: отложенное доделает cron. */
export const sleep = (ms: number) =>
  typeof setTimeout === "function" ? new Promise<void>((r) => setTimeout(r, ms)) : Promise.resolve();

export const EVENTS_SQL = `CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, session_id INTEGER NOT NULL, user_id INTEGER, kind TEXT NOT NULL,
  by_id INTEGER, info TEXT, at INTEGER NOT NULL)`;

/** Вставить много строк как можно меньшим числом запросов (у D1 не больше 100 параметров на запрос) */
async function insertRows(db: D1Database, head: string, rows: unknown[][]) {
  if (!rows.length) return;
  const step = Math.max(1, Math.floor(90 / rows[0].length));
  for (let i = 0; i < rows.length; i += step) {
    const part = rows.slice(i, i + step);
    const vals = part.map((r) => `(${r.map(() => "?").join(",")})`).join(",");
    await db.prepare(`${head} VALUES${vals}`).bind(...part.flat()).run();
  }
}

export class Ctx {
  tg: TG;
  tz: string;
  cutoff: number;
  lock: number;
  admins: Set<number>;
  botUsername = "";
  cfg: ReturnType<typeof readConfig>;
  constructor(public env: Env, private exec?: ExecutionContext) {
    this.cfg = readConfig(env);
    this.tg = new TG(env.BOT_TOKEN, env.TG_API || "https://api.telegram.org");
    const call = this.tg.call.bind(this.tg);
    this.tg.call = ((m: string, p: unknown) => {
      this.used++;
      return call(m, p as any);
    }) as TG["call"];
    this.tz = env.TIMEZONE || "UTC";
    this.cutoff = (Number(env.CANCEL_CUTOFF_HOURS ?? 0) || 0) * HOUR;
    this.lock = (Number(env.LOCK_HOURS ?? 1) || 0) * HOUR;
    this.admins = new Set(
      String(env.ADMIN_IDS || "")
        .split(",")
        .map((s) => Number(s.trim()))
        .filter(Boolean),
    );
  }
  /**
   * Сколько запросов (к базе и к Telegram) уже сделано за это срабатывание. Бесплатный Cloudflare даёт 50
   * на срабатывание, платный — 1000 (`SUBREQUEST_LIMIT`). Долгие циклы (cron) останавливаются заранее
   * и доделывают остальное в следующий запуск.
   */
  used = 0;
  get limit() {
    return Number(this.env.SUBREQUEST_LIMIT) || 50;
  }
  /** Осталось ли место хотя бы на n запросов (с запасом на завершение) */
  room(n: number) {
    return this.used + n <= this.limit;
  }
  private _db?: D1Database;
  get db(): D1Database {
    if (this._db) return this._db;
    const raw = this.env.DB;
    const self = this;
    const wrap = (st: any): any =>
      new Proxy(st, {
        get(t, k) {
          if (k === "__raw") return t;
          const v = t[k];
          if (k === "bind") return (...a: unknown[]) => wrap(v.apply(t, a));
          if (k === "first" || k === "all" || k === "run" || k === "raw")
            return (...a: unknown[]) => {
              self.used++;
              return v.apply(t, a);
            };
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    this._db = {
      prepare: (q: string) => wrap(raw.prepare(q)),
      batch: (x: any[]) => {
        self.used++;
        return raw.batch(x.map((y) => y.__raw ?? y));
      },
      exec: (q: string) => {
        self.used++;
        return raw.exec(q);
      },
      dump: () => raw.dump(),
      withSession: (...a: any[]) => (raw as any).withSession(...a),
    } as unknown as D1Database;
    return this._db;
  }
  /** Доделать работу после ответа Telegram (до ~30 с) */
  /** Значения settings, прочитанные за это срабатывание (app_url и т. п. читаются много раз) */
  memo = new Map<string, string | null>();
  /** Все настройки читаются одним запросом при первом обращении (см. loadSettings) */
  settingsLoad?: Promise<void>;
  /** Участники, прочитанные за это срабатывание: свой профиль и все, кто попался в составах */
  users = new Map<number, User>();
  /** Telegram Serverless: выполнить правку поста отдельной фоновой задачей через sec секунд (таймеров там нет) */
  boardTask?: (sec: number) => Promise<void>;
  /** Кого сверили с группой без изменений — отметка времени пишется одним запросом (flushSynced) */
  synced: number[] = [];
  /** Личные сообщения, на которые не хватило запросов: уйдут в таблицу outbox, cron отправит их позже */
  outbox: { uid: number; text: string; kb?: Keyboard }[] = [];
  private outboxFlush?: Promise<void>;
  queueDm(m: { uid: number; text: string; kb?: Keyboard }) {
    this.outbox.push(m);
    if (this.outboxFlush) return;
    this.outboxFlush = (async () => {
      // ждём, пока рассылка закончит набирать сообщения, и пишем их одной пачкой (один запрос к базе)
      let n = -1;
      while (n !== this.outbox.length) {
        n = this.outbox.length;
        await sleep(100);
      }
      const rows = this.outbox.splice(0);
      const ins = (db: D1Database) =>
        insertRows(
          db,
          "INSERT INTO outbox(user_id,text,kb,created_at)",
          rows.map((m) => [m.uid, m.text, m.kb ? JSON.stringify(m.kb) : null, Date.now()]),
        );
      try {
        await ins(this.db);
      } catch {
        await this.db.prepare(OUTBOX_SQL).run();
        await ins(this.db);
      }
      console.log(`outbox: queued ${rows.length} messages`);
      this.outboxFlush = undefined;
    })().catch((e) => console.log("outbox error", e?.stack || e));
    this.exec?.waitUntil(this.outboxFlush);
  }
  /**
   * История сессий (таблица events). События копятся за срабатывание и пишутся одной пачкой — один запрос к базе.
   * why — причина для вытеснений без конкретного человека (админ уменьшил места, сменилась группа и т. п.).
   * moved — перенос: в новой сессии «записался» превращается в «перенёсся из …».
   */
  /**
   * Сколько запросов держать про запас, отправляя личное сообщение сразу (иначе — в outbox, cron отправит позже).
   * После действия остаётся: история, экран мини-аппа (3–4 запроса) и правка поста в группе (~7).
   * В cron — запас побольше: там длинные циклы.
   */
  dmReserve = 22;
  events: Ev[] = [];
  why?: string;
  moved?: { uid: number; sid: number; from: string };
  private evFlush?: Promise<void>;
  logEvent(e: Ev) {
    this.events.push(e);
    if (this.evFlush) return;
    this.evFlush = sleep(100).then(() => this.flushEvents());
    this.exec?.waitUntil(this.evFlush);
  }
  async flushEvents() {
    const rows = this.events.splice(0);
    this.evFlush = undefined;
    if (!rows.length) return;
    const now = Date.now();
    const ins = (db: D1Database) =>
      insertRows(
        db,
        "INSERT INTO events(session_id,user_id,kind,by_id,info,at)",
        rows.map((e) => [e.sid, e.uid ?? null, e.kind, e.by ?? null, e.info ? JSON.stringify(e.info) : null, e.at ?? now]),
      );
    try {
      await ins(this.db);
    } catch {
      try {
        await this.db.prepare(EVENTS_SQL).run();
        await ins(this.db);
      } catch (err: any) {
        console.log("events error", err?.stack || err);
      }
    }
  }
  defer(fn: () => Promise<unknown>) {
    const p = fn().catch((e) => console.log("deferred error", e?.stack || e));
    if (this.exec) this.exec.waitUntil(p);
  }
  get defaultCap() {
    return Number(this.env.DEFAULT_CAPACITY || 4) || 4;
  }
  isAdmin(id: number) {
    return this.admins.has(id);
  }
  /** Имя бота: из настроек, чтобы не спрашивать Telegram каждый раз; fresh — спросить заново (/setup) */
  async bot(fresh = false) {
    if (!fresh && !this.botUsername) this.botUsername = (await getSetting(this, "bot_username")) || "";
    if (fresh || !this.botUsername) {
      const me = await this.tg.call<{ username: string }>("getMe");
      this.botUsername = me.result?.username || "";
      if (this.botUsername) await setSetting(this, "bot_username", this.botUsername);
    }
    return this.botUsername;
  }
  async botLink(start: string) {
    return `https://t.me/${await this.bot()}?start=${start}`;
  }
}

// ───────────────────────── helpers ─────────────────────────

const displayName = (u: TgUser) => [u.first_name, u.last_name].filter(Boolean).join(" ").trim() || u.username || String(u.id);


/** «Thu 10 Dec, 18:00» — тот же формат, что в приложении */
export const whenOf = (c: Ctx, s: Session) => fmtButton(s.starts_at, c.tz).replace(/ (\d\d:\d\d)$/, ", $1");
/** «18:00» */
const timeOf = (c: Ctx, s: Session) => fmtButton(s.starts_at, c.tz).split(" ").pop()!;
/** «Thu 10 Dec» */
const dayOf = (c: Ctx, s: Session) => fmtButton(s.starts_at, c.tz).replace(/ \d\d:\d\d$/, "");
/** «Beginners with Anna» */
export const whatOf = (s: Session) => [s.level || "Session", s.coach ? `with ${s.coach}` : ""].filter(Boolean).join(" ");
/** «Thu 10 Dec, 18:00 — Beginners with Anna, Court 1» (простой текст) */
export function describe(c: Ctx, s: Session) {
  return `${whenOf(c, s)} — ${whatOf(s)}${s.location ? `, ${s.location}` : ""}`;
}
/** Карточка для сообщений (HTML): дата жирным, ниже — что и где */
export function card(c: Ctx, s: Session) {
  return `<b>${esc(whenOf(c, s))}</b>\n${esc(whatOf(s))}${s.location ? `, ${esc(s.location)}` : ""}`;
}

export type User = {
  id: number;
  name: string;
  username: string | null;
  kind: string | null;
  tag: string | null;
  dm_ok: number;
  synced_at: number | null;
};

export async function upsertUser(c: Ctx, u: TgUser, dmOk = false) {
  const row = await c.db
    .prepare(
      `INSERT INTO users(id,name,username,dm_ok) VALUES(?1,?2,?3,?4)
       ON CONFLICT(id) DO UPDATE SET name=?2, username=?3, dm_ok=MAX(dm_ok,?4)
       RETURNING *`,
    )
    .bind(u.id, displayName(u), u.username ?? null, dmOk ? 1 : 0)
    .first<User>();
  if (row) c.users.set(u.id, row);
}

export async function getUser(c: Ctx, id: number): Promise<User | null> {
  const known = c.users.get(id);
  if (known) return known;
  const row = await c.db.prepare(`SELECT * FROM users WHERE id=?`).bind(id).first<User>();
  if (row) c.users.set(id, row);
  return row;
}

/** Изменить поля участника в базе и в памяти этого срабатывания */
export async function patchUser(c: Ctx, id: number, set: Partial<Omit<User, "id">>) {
  const keys = Object.keys(set) as (keyof typeof set)[];
  await c.db
    .prepare(`UPDATE users SET ${keys.map((k) => `${k}=?`).join(", ")} WHERE id=?`)
    .bind(...keys.map((k) => set[k] ?? null), id)
    .run();
  const known = c.users.get(id);
  if (known) Object.assign(known, set);
}

export async function getSession(c: Ctx, id: number) {
  return c.db.prepare(`SELECT * FROM sessions WHERE id=?`).bind(id).first<Session>();
}

// ───────────────────────── группа клуба: членство и теги ─────────────────────────

export async function groupId(c: Ctx): Promise<number | null> {
  if (c.env.GROUP_ID) return Number(c.env.GROUP_ID);
  const v = await getSetting(c, "group_id");
  return v ? Number(v) : null;
}

/** Первая группа, где опубликовали список или нажали кнопку, становится группой клуба */
async function rememberGroup(c: Ctx, chatId: number) {
  if (c.env.GROUP_ID) return;
  if (await getSetting(c, "group_id")) return;
  await c.db.prepare(`INSERT OR IGNORE INTO settings(key,value) VALUES('group_id',?)`).bind(String(chatId)).run();
  await loadSettings(c, true);
}

const tagList = (v: string | undefined, def: string) =>
  (v || def)
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);

/** В группе клуба члены семьи отмечены тегом (Spouse и т. п.); без тега или с другим тегом — сотрудник */
function classifyTag(c: Ctx, tag: string | null): "employee" | "family" {
  const t = (tag || "").trim().toLowerCase();
  return t && tagList(c.cfg.otherTags, "").includes(t)
    ? "family"
    : "employee";
}

/**
 * Проверяет, что человек состоит в группе клуба, и обновляет его статус по тегу в группе.
 * Если проверить не получилось (группа не задана или Telegram не ответил) — не блокируем.
 */
export async function syncMember(c: Ctx, uid: number, maxAgeMs = 0, lazy = false) {
  const gid = await groupId(c);
  if (!gid) return { member: true, changed: false };
  if (maxAgeMs) {
    // недавно сверяли — берём из базы, без запроса к Telegram (крон всё равно сверяет всех регулярно)
    const u = await getUser(c, uid);
    if (u?.synced_at && Date.now() - u.synced_at < maxAgeMs) return { member: true, changed: false };
  }
  const r = await c.tg.call<any>("getChatMember", { chat_id: gid, user_id: uid });
  if (!r.ok || !r.result) return { member: true, changed: false };
  const m = r.result;
  // MEMBERS_ONLY=0 — записываться могут все; теги всё равно читаем, чтобы знать группу участника
  const member = !c.cfg.membersOnly || ["creator", "administrator", "member"].includes(m.status) || (m.status === "restricted" && !!m.is_member);
  const tag: string | null = m.tag ?? m.custom_title ?? null;
  const kind = classifyTag(c, tag);
  const before = await getUser(c, uid);
  const changed = before?.kind !== kind;
  // lazy (cron): если ничего не изменилось, отметку времени запишем одним запросом на всех — flushSynced
  if (lazy && member && !changed && before && before.tag === tag) c.synced.push(uid);
  // не участнику «свежесть» не ставим, чтобы его проверяли при каждом нажатии
  else await patchUser(c, uid, { tag, kind, synced_at: member ? Date.now() : null });
  return { member, changed };
}

async function flushSynced(c: Ctx) {
  const ids = c.synced.splice(0);
  if (ids.length) await c.db.prepare(`UPDATE users SET synced_at=? WHERE id IN (${ids.map(Number).join(",")})`).bind(Date.now()).run();
}

/**
 * Правило «N записей в неделю» (MAX_PER_WEEK, 0 — без ограничения).
 * Если человек уже записан на sid — вернёт эту запись; если лимит недели исчерпан — самую раннюю запись недели
 * (её предложим перенести); иначе null.
 */
export async function weekSignup(c: Ctx, uid: number, week: string, excludeBid = 0, sid = 0) {
  const rows = (
    await c.db
      .prepare(
        `SELECT b.id AS bid, s.* FROM bookings b JOIN sessions s ON s.id=b.session_id
         WHERE b.user_id=? AND b.status='active' AND s.status='open' AND s.week=? AND b.id<>?
         ORDER BY s.starts_at`,
      )
      .bind(uid, week, excludeBid)
      .all<Session & { bid: number }>()
  ).results;
  const same = rows.find((r) => r.id === sid);
  if (same) return same;
  if (c.cfg.maxPerWeek > 0 && rows.length >= c.cfg.maxPerWeek) return rows[0];
  return null;
}

/** Текст предложения перенести запись (одна запись в неделю) */
function moveOfferText(c: Ctx, other: Session, target: Session) {
  const rule = c.cfg.maxPerWeek === 1 ? "it's one session per week" : `it's ${c.cfg.maxPerWeek} sessions per week`;
  return `You already have <b>${esc(whenOf(c, other))}</b> this week, and ${rule}.\n\nMove to <b>${esc(whenOf(c, target))}</b>, ${esc(whatOf(target))}?`;
}

function moveOffer(c: Ctx, other: Session & { bid: number }, target: Session) {
  return {
    text: moveOfferText(c, other, target),
    kb: [
      [{ text: `↔ Move to ${dayOf(c, target)}`, callback_data: `mt:${other.bid}:${target.id}` }],
      [{ text: `Keep ${dayOf(c, other)}`, callback_data: "my" }],
    ] as Keyboard,
  };
}

/** Кнопки под личным сообщением о конкретной записи: отменить + открыть приложение */
async function sessionKb(c: Ctx, bid: number, bench = false): Promise<Keyboard> {
  const app = await getSetting(c, "app_url");
  const row: Keyboard[number] = [{ text: bench ? "✖ Leave bench" : "✖ Cancel", callback_data: `c:${bid}` }];
  if (app) row.push({ text: "📱 Open app", web_app: { url: app } });
  return [row];
}

async function appKb(c: Ctx): Promise<Keyboard | undefined> {
  const app = await getSetting(c, "app_url");
  return app ? [[{ text: "📱 Open app", web_app: { url: app } }]] : undefined;
}

async function dm(c: Ctx, uid: number, text: string, kb?: Keyboard) {
  // Рассылка большому составу (правка или отмена сессии) не влезает в лимит запросов бесплатного Cloudflare:
  // что не успели отправить сейчас, уходит в outbox, и cron отправит это в ближайшие минуты.
  if (!c.room(c.dmReserve)) {
    c.queueDm({ uid, text, kb });
    return true;
  }
  const u = await getUser(c, uid);
  if (!u?.dm_ok) return false;
  const r = await c.tg.send(uid, text, kb, isQuiet(c) ? { disable_notification: true } : {});
  if (!r.ok && /blocked|deactivated|chat not found/i.test(r.description || "")) {
    await patchUser(c, uid, { dm_ok: 0 });
  }
  return r.ok;
}

const myBtn: Keyboard = [[{ text: "📋 My sessions", callback_data: "my" }]];

// Ночью (22:00–08:00 по времени клуба) сообщения приходят без звука, а напоминания переносятся на вечер

export function isQuiet(c: Ctx, ms = Date.now()) {
  const h = localHour(ms, c.tz);
  const { quietFrom: f, quietTo: t } = c.cfg;
  if (f === null || t === null) return false;
  return f > t ? h >= f || h < t : h >= f && h < t;
}

/** Когда напомнить: за REMIND_HOURS до начала, но не ночью — тогда накануне в 20:00 */
export function remindAt(c: Ctx, start: number, hours: number) {
  const t = start - hours * HOUR;
  const h = localHour(t, c.tz);
  if (!isQuiet(c, t)) return t;
  // напоминание выпало на ночь → вечером накануне (или этим же вечером, если ночь началась до полуночи)
  const sameEvening = atLocal(t, c.tz, 0, c.cfg.eveningH, c.cfg.eveningM);
  return sameEvening <= t ? sameEvening : atLocal(t, c.tz, -1, c.cfg.eveningH, c.cfg.eveningM);
}

/** «Intermediate/Advanced» → «Int/Adv», чтобы кнопки не обрезались */
export function shortLevel(level: string | null) {
  if (!level) return "";
  if (level.length <= 13 && !level.includes("/")) return level;
  return level
    .split("/")
    .map((w) => w.trim().slice(0, 3))
    .join("/");
}

// ───────────────────────── расчёт состава ─────────────────────────

type Lineup = { session: Session; entries: Entry[] };

/**
 * Читает сессии вместе с заявками и участниками одним запросом и считает состав каждой по правилам приоритета.
 * where — условие по таблице sessions (s). Ничего не пишет в базу. Состав сессии зависит только от её собственных
 * заявок, поэтому читать можно любой набор: неделю, месяц для поста, весь экран мини-аппа.
 * У отменённых сессий состав пустой. stored — сохранённое в базе место каждой заявки (in | reserve | ещё не считали).
 */
export async function loadLineups(c: Ctx, where: string, args: unknown[]) {
  const now = Date.now();
  type Raw = Session & {
    bid: number | null;
    b_at: number;
    b_state: string | null;
    u_id: number | null;
    u_name: string;
    u_username: string | null;
    u_kind: string | null;
    u_tag: string | null;
    u_dm_ok: number;
    u_synced_at: number | null;
  };
  const raw = (
    await c.db
      .prepare(
        `SELECT s.*, b.id AS bid, b.created_at AS b_at, b.state AS b_state, u.id AS u_id, u.name AS u_name,
           u.username AS u_username, u.kind AS u_kind, u.tag AS u_tag, u.dm_ok AS u_dm_ok, u.synced_at AS u_synced_at
         FROM sessions s
         LEFT JOIN bookings b ON b.session_id=s.id AND b.status='active' AND s.status='open'
         LEFT JOIN users u ON u.id=b.user_id
         WHERE ${where} ORDER BY s.starts_at, s.id`,
      )
      .bind(...args)
      .all<Raw>()
  ).results;

  type Row = { bid: number; uid: number; name: string; kind: string | null; tag: string | null; created_at: number; state: string | null };
  const groups = new Map<number, { session: Session; list: Row[] }>();
  const stored = new Map<number, string | null>();
  for (const r of raw) {
    let g = groups.get(r.id);
    if (!g) {
      const { id, starts_at, week, level, coach, location, capacity, status } = r;
      groups.set(r.id, (g = { session: { id, starts_at, week, level, coach, location, capacity, status }, list: [] }));
    }
    if (r.bid === null || r.u_id === null) continue;
    stored.set(r.bid, r.b_state);
    g.list.push({ bid: r.bid, uid: r.u_id, name: r.u_name, kind: r.u_kind, tag: r.u_tag, created_at: r.b_at, state: r.b_state });
    // заодно запоминаем участников: личным сообщениям не придётся читать каждого отдельно
    if (!c.users.has(r.u_id))
      c.users.set(r.u_id, {
        id: r.u_id,
        name: r.u_name,
        username: r.u_username,
        kind: r.u_kind,
        tag: r.u_tag,
        dm_ok: r.u_dm_ok,
        synced_at: r.u_synced_at,
      });
  }

  const byPriority = (a: Row, b: Row) =>
    (a.kind === "family" ? 1 : 0) - (b.kind === "family" ? 1 : 0) ||
    a.created_at - b.created_at ||
    a.bid - b.bid;

  const sessions = new Map<number, Lineup>();
  for (const { session: s, list } of groups.values()) {
    const started = s.starts_at <= now;
    const frozen = started || s.starts_at - now <= c.lock;
    let ordered: Row[];
    let inCount: number;
    if (frozen) {
      // состав зафиксирован: кто был в основном составе — остаётся; свободные места получает резерв по приоритету
      const keep = list.filter((r) => r.state === "in").sort(byPriority).slice(0, s.capacity);
      const keepIds = new Set(keep.map((r) => r.bid));
      ordered = [...keep, ...list.filter((r) => !keepIds.has(r.bid)).sort(byPriority)];
      inCount = started ? keep.length : Math.min(s.capacity, ordered.length);
    } else {
      ordered = [...list].sort(byPriority);
      inCount = Math.min(s.capacity, ordered.length);
    }
    const entries: Entry[] = ordered.map((r, i) => ({
      bid: r.bid,
      uid: r.uid,
      name: r.name,
      kind: r.kind,
      state: i < inCount ? "in" : "reserve",
      pos: i < inCount ? 0 : i - inCount + 1,
      at: r.created_at,
      tag: r.kind === "family" ? r.tag || c.cfg.other : null,
    }));
    sessions.set(s.id, { session: s, entries });
  }
  return { sessions, stored };
}

const loadWeeks = (c: Ctx, weeks: string[]) => loadLineups(c, `s.week IN (${weeks.map(() => "?").join(",")})`, weeks);
/** Вся неделя, в которой лежит сессия */
const loadWeekOf = (c: Ctx, sid: number) => loadLineups(c, `s.week = (SELECT week FROM sessions WHERE id=?)`, [sid]);

/**
 * Пересчитывает недели, сохраняет изменения и пишет людям, чей статус поменялся. Один запрос, если
 * ничего не изменилось; иначе три: прочитать недели, записать новые места, прочитать ещё раз для проверки.
 * actor — тот, кто только что сам что-то сделал (sids — в каких сессиях): ему про них не пишем, он видит ответ сразу.
 */
export async function recomputeWeek(c: Ctx, week: string | string[], actor?: { uid: number; sids: number[] }) {
  const weeks = [...new Set([week].flat())];
  type Move = { s: Session; e: Entry; old: string | null };
  const net = new Map<number, Move>(); // что в итоге изменили именно мы: место до и после
  let { sessions, stored } = await loadWeeks(c, weeks);
  // Между чтением и записью мог вклиниться другой человек, и наши места уже неверны. Поэтому после записи читаем ещё раз
  // и правим, пока не сойдётся: тот, кто записал последним, видит всё. Обычно хватает одного повторного чтения.
  for (let round = 0; round < 5; round++) {
    const now = Date.now();
    const moved: Move[] = [];
    for (const { session: s, entries } of sessions.values()) {
      if (s.starts_at <= now) continue;
      for (const e of entries) {
        const old = stored.get(e.bid) ?? null;
        if (old !== e.state) moved.push({ s, e, old });
      }
    }
    if (!moved.length) break;
    // Пишем только тем, чьё место в базе всё ещё такое, каким мы его прочитали: если параллельный запрос
    // успел раньше, он и сообщит человеку об этом. RETURNING говорит, какие строки изменили именно мы.
    const ids = (f: (m: Move) => boolean) => moved.filter(f).map((m) => Number(m.e.bid)).join(",") || "NULL";
    const rows = (
      await c.db
        .prepare(
          `UPDATE bookings SET state=CASE WHEN id IN (${ids((m) => m.e.state === "in")}) THEN 'in' ELSE 'reserve' END, updated_at=?
           WHERE status='active' AND (
             (state IS NULL AND id IN (${ids((m) => m.old === null)}))
             OR (state='in' AND id IN (${ids((m) => m.old === "in")}))
             OR (state='reserve' AND id IN (${ids((m) => m.old === "reserve")})))
           RETURNING id`,
        )
        .bind(now)
        .all<{ id: number }>()
    ).results;
    const done = new Set(rows.map((r) => r.id));
    for (const m of moved) if (done.has(m.e.bid)) net.set(m.e.bid, { ...m, old: net.has(m.e.bid) ? net.get(m.e.bid)!.old : m.old });
    ({ sessions, stored } = await loadWeeks(c, weeks));
  }

  for (const { s, e, old } of net.values()) {
    if (old === e.state) continue; // туда и обратно за одно действие — сообщать не о чем
    const acted = !!actor?.sids.includes(s.id);
    const state = e.state === "in" ? "in" : "bench";
    if (old === null) {
      // новая заявка — человеку ответили сразу; в историю: записался (или перенёсся сюда)
      const mv = c.moved && c.moved.uid === e.uid && c.moved.sid === s.id ? c.moved.from : undefined;
      c.logEvent({ sid: s.id, uid: e.uid, kind: "join", info: { state, pos: e.pos, ...(mv ? { from: mv } : {}) } });
      continue;
    }
    // ушёл в запас / вернулся в состав: из-за кого (тот, кто только что записался или освободил место) или почему
    const by = actor && acted && actor.uid !== e.uid ? actor.uid : null;
    c.logEvent({ sid: s.id, uid: e.uid, kind: state, by, info: { pos: e.pos, ...(by || !c.why ? {} : { why: c.why }) } });
    if (acted && actor!.uid === e.uid) continue;
    // сообщения отправляем после ответа тому, кто нажал кнопку, — его клик не ждёт Telegram
    c.defer(async () => {
      if (e.state === "in") {
        await dm(c, e.uid, `🎾 <b>You're in!</b> A spot opened up.\n\n${card(c, s)}`, await sessionKb(c, e.bid));
      } else {
        await dm(
          c,
          e.uid,
          `⚠️ <b>You're on the bench now</b>, #${e.pos} in line\n\n${card(c, s)}\n\n` +
            `${cap(c.cfg.prioPlural)} have priority when a session is full. If a spot opens, you're back in automatically.`,
          await sessionKb(c, e.bid, true),
        );
      }
    });
  }
  return sessions;
}

export async function statusOf(c: Ctx, sid: number, uid: number) {
  const l = (await loadLineups(c, "s.id=?", [sid])).sessions.get(sid);
  const entry = l?.entries.find((x) => x.uid === uid);
  return l && entry ? { session: l.session, entry } : null;
}

function statusText(c: Ctx, s: Session, e: Entry, short = false) {
  if (e.state === "in") return `✅ You're playing\n${describe(c, s)}`;
  if (short) return `📝 You're #${e.pos} on the bench for ${whenOf(c, s)}. You'll move in automatically if a spot opens.`;
  const locked = s.starts_at - Date.now() <= c.lock;
  const why = locked
    ? `The line-up is fixed ${hoursText(c.lock / HOUR)} before the start, so nobody is moved to the bench now.`
    : `${cap(c.cfg.prioPlural)} have priority when a session is full.`;
  return `📝 You're #${e.pos} on the bench\n${describe(c, s)}\n\n${why} You'll move in automatically if a spot opens.`;
}

/** Записать человека на сессию (статус сотрудник/Family уже известен) */
export async function signUp(c: Ctx, uid: number, sid: number) {
  const now = Date.now();
  // одним чтением: сама сессия и записи человека на этой неделе
  const { sessions } = await loadWeekOf(c, sid);
  const s = sessions.get(sid)?.session;
  if (!s || s.status !== "open") return { ok: false, text: "This session was cancelled." };
  if (s.starts_at <= now) return { ok: false, text: "This session has already started." };
  const own = [...sessions.values()].flatMap((l) => l.entries.filter((e) => e.uid === uid).map((e) => ({ ...l.session, bid: e.bid })));
  if (c.cfg.maxPerWeek > 0 && own.length >= c.cfg.maxPerWeek && !own.some((o) => o.id === sid))
    return { ok: false, text: "You've reached the weekly limit.", conflict: own[0], session: s };
  // лимит и дубль проверяются ещё раз внутри самой вставки: два быстрых нажатия не дадут две записи
  await c.db
    .prepare(
      `INSERT INTO bookings(session_id,user_id,status,created_at,updated_at)
       SELECT ?1, ?2, 'active', ?3, ?3
       WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE session_id=?1 AND user_id=?2 AND status='active')
         AND (?5 = 0 OR (SELECT COUNT(*) FROM bookings b JOIN sessions s2 ON s2.id=b.session_id
              WHERE b.user_id=?2 AND b.status='active' AND s2.status='open' AND s2.week=?4) < ?5)`,
    )
    .bind(sid, uid, now, s.week, c.cfg.maxPerWeek)
    .run()
    .catch(() => null);
  const after = await recomputeWeek(c, s.week, { uid, sids: [sid] });
  const e = after.get(sid)?.entries.find((x) => x.uid === uid);
  await refreshBoards(c);
  if (!e) return { ok: false, text: "Couldn't sign you up. Please try again." };
  return { ok: true, text: statusText(c, s, e), short: statusText(c, s, e, true), state: e.state };
}

// ───────────────────────── доска в группе ─────────────────────────

export async function boardContent(
  c: Ctx,
  board: { title: string | null; from_ms: number; to_ms: number | null },
  style: string = c.cfg.postStyle,
) {
  const now = Date.now();
  const { sessions: lineups } = await loadLineups(c, "s.starts_at >= ?1 AND (?2 IS NULL OR s.starts_at < ?2)", [board.from_ms, board.to_ms]);
  const all = [...lineups.values()].map((l) => l.session);

  const head = [`${c.cfg.iconOpen ? c.cfg.iconOpen + " " : ""}<b>${esc(board.title || c.cfg.postTitle)}</b>`, ""];
  // Каждая сессия — сворачиваемая цитата: первая строка — день, время, уровень и места,
  // по нажатию раскрываются тренер, корт и кто играет. Сессии сгруппированы по неделям.
  const blocks: { week: string; text: string; button?: Keyboard[number][number] }[] = [];
  const pastLines: string[] = [];
  const appLink = `https://t.me/${await c.bot()}`;
  // то же содержимое для «rich message» (таблица сессий и раскрывающиеся списки игроков)
  const richRows: string[] = [];
  // строки поста в разных стилях (POST_STYLE): list — как есть, lights — светофор, dots — места кружками, table — таблица
  type RichItem =
    | { k: "week"; label: string }
    | { k: "cancel"; day: string; time: string }
    | { k: "sess"; day: string; time: string; desc: string; ins: number; cap: number; bench: number };
  const items: RichItem[] = [];
  const richLists: string[] = [];
  const richPast: string[] = [];
  let richWeek: string | null = null;
  const day = (s: Session) => fmtParts(s.starts_at, c.tz).day.split(" ").slice(0, 2).join(" ");
  const time = (s: Session) => fmtParts(s.starts_at, c.tz).time;

  // Как в опросах клуба: «16 Dec (Wed) 19:00 · уровень · тренер · корт», ниже — кто играет.
  const date = (s: Session) => {
    const [wd, d, m] = fmtParts(s.starts_at, c.tz).day.split(" ");
    return `${d} ${m} (${wd})`;
  };
  const descOf = (s: Session) => [s.level, s.coach, s.location].filter(Boolean).map((t) => esc(String(t))).join(" · ");

  for (const s of all) {
    const entries = lineups.get(s.id)?.entries ?? [];
    const ins = entries.filter((e) => e.state === "in");
    const res = entries.filter((e) => e.state === "reserve");
    // прошедшие (и отменённые прошедшие) — одной короткой строкой в свёрнутый блок
    if (s.starts_at <= now) {
      pastLines.push(
        s.status === "cancelled"
          ? `<s>${esc(whenOf(c, s))}</s> cancelled`
          : `${esc(whenOf(c, s))} — ${esc(s.level || "Session")}, ${ins.length}/${s.capacity}`,
      );
      richPast.push(`<li>${pastLines[pastLines.length - 1]}</li>`);
      continue;
    }
    if (s.week !== richWeek) {
      // строка-разделитель недели в таблице
      richRows.push(`<p><b>${esc(weekLabel(s.week))}</b></p>`);
      items.push({ k: "week", label: weekLabel(s.week) });
      richWeek = s.week;
    }
    if (s.status === "cancelled") {
      blocks.push({ week: s.week, text: `<blockquote><s><b>${esc(date(s))}</b> ${time(s)}</s> · cancelled</blockquote>` });
      richRows.push(`<li><s>${esc(day(s))}, ${time(s)}</s> · <i>cancelled</i></li>`);
      items.push({ k: "cancel", day: day(s), time: time(s) });
      continue;
    }
    const full = ins.length >= s.capacity;
    const count = full ? `full${res.length ? ` +${res.length}` : ""}` : `${ins.length}/${s.capacity}`;
    const desc = descOf(s);
    const lines = [`<b>${esc(date(s))}</b> ${time(s)}${desc ? ` · ${desc}` : ""} · <b>${count}</b>`];
    // POST_NAMES: full — имя и фамилия со ссылкой на профиль, short — «Anna K.», none — только счётчик
    const nm = (e: Entry) => {
      if (c.cfg.postNames === "short") {
        const [f, ...r] = e.name.split(/\s+/);
        return esc(r.length ? `${f} ${r.join(" ")[0]}.` : f);
      }
      return `<a href="tg://user?id=${e.uid}">${esc(e.name)}</a>`;
    };
    richRows.push(`<li><b>${esc(day(s))}</b>, ${time(s)} · ${desc || "Session"} — <b>${count}</b></li>`);
    items.push({ k: "sess", day: day(s), time: time(s), desc: desc || "Session", ins: ins.length, cap: s.capacity, bench: res.length });
    if (!c.cfg.tapCard && !c.cfg.tapApp && c.cfg.postNames !== "none" && entries.length) {
      // как список голосов в опросе: по порядку очереди, со временем записи и тегом второй группы
      const li = (e: Entry) => {
        const t = fmtParts(e.at, c.tz);
        return `<li>${nm(e)}${e.tag ? ` <i>${esc(e.tag)}</i>` : ""} — ${t.day.split(" ").slice(1).join(" ")} ${t.time}</li>`;
      };
      richLists.push(
        `<details><summary><b>${esc(date(s))} ${time(s)}</b> · ${count}</summary>` +
          (ins.length ? `<ol>${ins.map(li).join("")}</ol>` : "") +
          (res.length ? `<p><i>Bench</i></p><ol start="${ins.length + 1}">${res.map(li).join("")}</ol>` : "") +
          `</details>`,
      );
    }
    if (c.cfg.postNames !== "none") {
      if (ins.length) lines.push(ins.map(nm).join(", "));
      if (res.length) lines.push(`<i>Bench: ${res.map(nm).join(", ")}</i>`);
    }
    blocks.push({
      week: s.week,
      text: `<blockquote${lines.length > 3 ? " expandable" : ""}>${lines.join("\n")}</blockquote>`,
      // TAP_APP: кнопка открывает мини-апп сразу на этой сессии; иначе — нажатие обрабатывает бот (карточка или запись)
      button: c.cfg.tapApp
        ? { text: `${full ? c.cfg.iconFull : c.cfg.iconOpen} ${day(s)} · ${count}`, url: `${appLink}?startapp=s${s.id}` }
        : { text: `${full ? c.cfg.iconFull : c.cfg.iconOpen} ${day(s)} · ${count}`, callback_data: `b:${s.id}` },
    });
  }
  if (pastLines.length) {
    const last = pastLines.slice(-20);
    head.push(`<blockquote expandable>✔️ Past sessions (${pastLines.length})\n${last.join("\n")}</blockquote>`, "");
  }

  // Telegram ограничивает текст 4096 символами (после разбора разметки).
  // Режем только целыми сессиями, чтобы не разорвать HTML; остальное — в приложении.
  const LIMIT = 3900;
  const visible = (t: string) => t.replace(/<[^>]+>/g, "").replace(/&(amp|lt|gt|quot|#39);/g, "_").length;
  const lines = [...head];
  const kb: Keyboard = [];
  let used = visible(head.join("\n"));
  let hidden = 0;
  let curWeek: string | null = null;
  let row: Keyboard[number] = [];
  const flushRow = () => {
    if (row.length) kb.push(row);
    row = [];
  };
  let buttons = 0;
  for (const bl of blocks) {
    const newWeek = bl.week !== curWeek;
    const len = visible(bl.text) + 1 + (newWeek ? 1 : 0);
    if (hidden || used + len > LIMIT || buttons >= 90) {
      hidden++;
      continue;
    }
    if (newWeek) {
      if (curWeek !== null) lines.push(""); // недели разделены пустой строкой
      flushRow(); // кнопки: одна неделя — один ряд (по три в ряд)
      curWeek = bl.week;
    }
    used += len;
    lines.push(bl.text);
    if (bl.button) {
      if (row.length >= 3) flushRow();
      row.push(bl.button);
      buttons++;
    }
  }
  flushRow();
  if (hidden) lines.push(`<i>…and ${hidden} more session${hidden > 1 ? "s" : ""} — see them in the app.</i>`);
  if (!all.length) lines.push("No sessions yet.");
  kb.push([
    { text: "📱 Open app", url: `${appLink}?startapp=s` },
    { text: "📋 My sessions", url: await c.botLink("my") },
  ]);
  // rich message: таблица сессий, ниже — кто записался. Лимиты Telegram: 32 768 символов и 500 блоков;
  // если не помещается — пост остаётся обычным текстом.
  const title = `${c.cfg.iconOpen ? c.cfg.iconOpen + " " : ""}${esc(board.title || c.cfg.postTitle)}`;
  // недели — подзаголовки, сессии — строки списка; кто записан — в карточке по нажатию на сессию
  const light = (it: { ins: number; cap: number }) => (it.ins >= it.cap ? "🔴" : it.cap - it.ins === 1 ? "🟡" : "🟢");
  const spots = (it: { ins: number; cap: number; bench: number }) =>
    it.ins >= it.cap ? `full${it.bench ? ` +${it.bench}` : ""}` : it.cap - it.ins === 1 ? `${it.ins}/${it.cap} · 1 left` : `${it.ins}/${it.cap}`;
  const dots = (it: { ins: number; cap: number }) => {
    const n = Math.min(it.cap, 8);
    const f = Math.min(it.ins, n);
    return (it.ins >= it.cap ? "🔴" : "🟢").repeat(f) + "⚪".repeat(n - f);
  };
  const wrapLists = (h: string) => h.replace(/(<li>.*?<\/li>)+/g, (m) => `<ul>${m}</ul>`);
  let weeksHtml: string;
  if (style === "lights") {
    weeksHtml = wrapLists(
      items
        .map((it) =>
          it.k === "week"
            ? `<p><b>${esc(it.label)}</b></p>`
            : it.k === "cancel"
              ? `<li>✖️ <s>${esc(it.day)}, ${it.time}</s> · <i>cancelled</i></li>`
              : `<li>${light(it)} <b>${esc(it.day)}</b>, ${it.time} · ${it.desc} — <b>${spots(it)}</b></li>`,
        )
        .join(""),
    );
  } else if (style === "dots") {
    weeksHtml = wrapLists(
      items
        .map((it) =>
          it.k === "week"
            ? `<p><b>${esc(it.label)}</b></p>`
            : it.k === "cancel"
              ? `<li><s>${esc(it.day)}, ${it.time}</s> · <i>cancelled</i></li>`
              : `<li><b>${esc(it.day)}</b>, ${it.time} · ${it.desc}<br>${dots(it)}  <b>${spots(it)}</b>${it.ins >= it.cap && it.bench ? " on bench" : ""}</li>`,
        )
        .join(""),
    );
  } else if (style === "table") {
    const bar = (it: { ins: number; cap: number }) => "▰".repeat(Math.min(it.ins, it.cap)) + "▱".repeat(Math.max(it.cap - it.ins, 0));
    weeksHtml =
      `<table striped compact><tr><th>Day</th><th>Time</th><th>Session</th><th align="right">Spots</th></tr>` +
      items
        .map((it) =>
          it.k === "week"
            ? `<tr><td colspan="4"><b>${esc(it.label)}</b></td></tr>`
            : it.k === "cancel"
              ? `<tr><td><s>${esc(it.day)}</s></td><td><s>${it.time}</s></td><td><i>cancelled</i></td><td></td></tr>`
              : `<tr><td><b>${esc(it.day)}</b></td><td>${it.time}</td><td>${it.desc}</td><td align="right">${bar(it)} ${spots(it)}</td></tr>`,
        )
        .join("") +
      `</table>`;
  } else {
    weeksHtml = wrapLists(richRows.join(""));
  }
  const rich =
    `<h3>${title}</h3>` +
    (richRows.length
      ? (c.cfg.tapApp
          ? `<p><i>Tap a session below to sign up. The app opens on that session: who's playing, cancel or move.</i></p>`
          : c.cfg.tapCard
            ? `<p><i>Tap a session below to see who's playing and to sign up.</i></p>`
            : "") + weeksHtml
      : `<p>No sessions yet.</p>`) +
    (richLists.length ? `<h4>Who's signed up</h4>${richLists.join("")}` : "") +
    (richPast.length && !c.cfg.tapCard && !c.cfg.tapApp ? `<details><summary>Past sessions (${richPast.length})</summary><ul>${richPast.slice(-20).join("")}</ul></details>` : "");
  const richBlocks = (rich.match(/<(tr|li|details|p|h3|h4|table|ol|ul)\b/g) || []).length;
  const richOk = c.cfg.richPost && rich.length < 30000 && richBlocks < 450;
  return { text: lines.join("\n").trim(), kb, rich: richOk ? rich : null };
}


async function sha(t: string) {
  if (!(globalThis as any).crypto?.subtle) {
    // без WebCrypto: FNV-1a, для подписи «пост не изменился» этого достаточно
    let h = 0x811c9dc5, g = 0x01000193;
    for (let i = 0; i < t.length; i++) {
      h = Math.imul(h ^ t.charCodeAt(i), 16777619) >>> 0;
      g = Math.imul(g ^ t.charCodeAt(i), 2246822519) >>> 0;
    }
    return h.toString(16).padStart(8, "0") + g.toString(16).padStart(8, "0");
  }
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(d).slice(0, 8)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** Реально перерисовать списки в группе */
async function editBoards(c: Ctx) {
  const boards = await c.db
    .prepare(`SELECT * FROM boards WHERE to_ms IS NULL OR to_ms > ? ORDER BY id DESC LIMIT 10`)
    .bind(Date.now() - 2 * HOUR)
    .all<{ id: number; chat_id: number; message_id: number; title: string; from_ms: number; to_ms: number | null }>();
  for (const b of boards.results) {
    const { text, kb, rich } = await boardContent(c, b);
    // неизменившиеся посты не трогаем: каждая правка тратит лимит Telegram на группу
    const sig = await sha((rich ?? text) + JSON.stringify(kb));
    if ((await getSetting(c, `board_sig_${b.id}`)) === sig) continue;
    let r = rich ? await c.tg.editRich(b.chat_id, b.message_id, rich, kb) : await c.tg.edit(b.chat_id, b.message_id, text, kb);
    // rich не прошёл (не про лимит и не «не изменилось») — правим обычным текстом
    if (rich && !r.ok && !(r as any).parameters?.retry_after && !/not modified|not found/i.test(r.description || ""))
      r = await c.tg.edit(b.chat_id, b.message_id, text, kb);
    if (r.ok || /not modified/i.test(r.description || "")) await setSetting(c, `board_sig_${b.id}`, sig);
    if (!r.ok && /message to edit not found|chat not found/i.test(r.description || "")) {
      await c.db.prepare(`DELETE FROM boards WHERE id=?`).bind(b.id).run();
    }
    const wait = Number((r as any).parameters?.retry_after || 0);
    if (wait) return wait * 1000; // Telegram просит подождать
  }
  return 0;
}

/**
 * Попросить обновить списки в группе. Правки склеиваются: если недавно уже правили,
 * обновление выполнится чуть позже одним разом (после ответа Telegram, через waitUntil),
 * а cron подстрахует, если что-то не успело.
 */
export async function refreshBoards(c: Ctx) {
  const now = Date.now();
  await setSetting(c, "boards_dirty_at", String(now));
  const last = Number((await getSetting(c, "boards_edit_at")) || 0);
  const wait = Math.max(0, last + c.cfg.editGap - now);
  // без таймеров: правку делает фоновая задача; если записались сразу несколько человек, правка будет одна
  if (c.boardTask) return void (await c.boardTask(Math.ceil(wait / 1000)));
  if (!wait) return c.defer(() => flushBoards(c));
  c.defer(async () => {
    await sleep(wait + 300);
    await flushBoards(c);
  });
}

export async function flushBoards(c: Ctx) {
  const now = Date.now();
  await loadSettings(c, true); // свежие отметки: пока мы ждали, пост мог поправить другой запрос
  const dirty = Number((await getSetting(c, "boards_dirty_at")) || 0);
  const last = Number((await getSetting(c, "boards_edit_at")) || 0);
  if (dirty <= last || now - last < c.cfg.editGap) return;
  // «занимаем» слот правки до самих правок, чтобы параллельные запросы не правили одновременно
  const claim = await c.db
    .prepare(`UPDATE settings SET value=? WHERE key='boards_edit_at' AND value=?`)
    .bind(String(now), String(last))
    .run();
  if (!claim.meta.changes) {
    const ins = await c.db.prepare(`INSERT OR IGNORE INTO settings(key,value) VALUES('boards_edit_at',?)`).bind(String(now)).run();
    if (!ins.meta.changes) return;
  }
  c.memo.set("boards_edit_at", String(now));
  const retry = await editBoards(c);
  if (retry) {
    // правка не прошла: следующая попытка — сразу после паузы, и список по-прежнему «грязный»
    const at = Date.now() + retry;
    await setSetting(c, "boards_edit_at", String(at - c.cfg.editGap));
    await setSetting(c, "boards_dirty_at", String(at));
    if (c.boardTask) return void (await c.boardTask(Math.ceil(retry / 1000)));
    c.defer(async () => {
      await sleep(Math.min(retry + 500, 25000));
      await flushBoards(c);
    });
  }
}

// ───────────────────────── личка: мои записи ─────────────────────────

async function myView(c: Ctx, uid: number) {
  const rows = (
    await c.db
      .prepare(
        `SELECT b.id AS bid, s.* FROM bookings b JOIN sessions s ON s.id=b.session_id
         WHERE b.user_id=? AND b.status='active' AND s.status='open' AND s.starts_at > ?
         ORDER BY s.starts_at`,
      )
      .bind(uid, Date.now())
      .all<Session & { bid: number }>()
  ).results;

  const app = await getSetting(c, "app_url");
  const appBtn = app ? [{ text: "📱 Open app", web_app: { url: app } }] : [];
  if (!rows.length) {
    return {
      text:
        `👋 <b>${esc(c.cfg.club)} sign-ups</b>\n\n` +
        "You have no sessions booked. Tap a session in the club group, or open the app to see who's playing.",
      kb: [[...appBtn, { text: "🔄 Refresh", callback_data: "my" }]] as Keyboard,
    };
  }
  const { sessions: lineups } = await loadLineups(c, `s.id IN (${rows.map((r) => Number(r.id)).join(",")})`, []);
  const lines = ["<b>Your sessions</b>"];
  const kb: Keyboard = [];
  for (const r of rows) {
    const e = lineups.get(r.id)?.entries.find((x) => x.bid === r.bid);
    const bench = e?.state === "reserve";
    lines.push("", `${bench ? "📝" : "✅"} ${card(c, r)}${bench ? `\n#${e!.pos} on the bench` : ""}`);
    kb.push([
      { text: `✖ ${bench ? "Leave bench" : "Cancel"} ${dayOf(c, r)}`, callback_data: `c:${r.bid}` },
      { text: `↔ Move`, callback_data: `m:${r.bid}` },
    ]);
  }
  kb.push([...appBtn, { text: "🔄 Refresh", callback_data: "my" }]);
  return { text: lines.join("\n"), kb };
}

export async function ownBooking(c: Ctx, bid: number, uid: number) {
  const r = await c.db
    .prepare(
      `SELECT s.*, b.id AS bid FROM bookings b JOIN sessions s ON s.id=b.session_id
       WHERE b.id=? AND b.user_id=? AND b.status='active' AND s.status='open' AND s.starts_at > ?`,
    )
    .bind(bid, uid, Date.now())
    .first<Session & { bid: number }>();
  return r ? { b: { id: r.bid }, s: r as Session } : null;
}

export const cutoffBlocked = (c: Ctx, s: Session) => c.cutoff > 0 && s.starts_at - Date.now() < c.cutoff;
export const TOO_LATE = "It's too late to change this session. Please contact the club admin.";

async function moveTargets(c: Ctx, uid: number, sid: number) {
  return (
    await c.db
      .prepare(
        `SELECT s.*, (SELECT COUNT(*) FROM bookings b WHERE b.session_id=s.id AND b.status='active') AS n FROM sessions s
         WHERE s.status='open' AND s.starts_at > ?1 AND s.id <> ?2
           AND NOT EXISTS (SELECT 1 FROM bookings b WHERE b.session_id=s.id AND b.user_id=?3 AND b.status='active')
           AND (?4 = 0 OR (SELECT COUNT(*) FROM bookings b JOIN sessions s2 ON s2.id=b.session_id
                           WHERE b.user_id=?3 AND b.status='active' AND s2.status='open' AND s2.week=s.week AND b.session_id<>?2) < ?4)
         ORDER BY s.starts_at LIMIT 20`,
      )
      .bind(Date.now(), sid, uid, c.cfg.maxPerWeek)
      .all<Session & { n: number }>()
  ).results;
}

/** Перенос: новая заявка и отмена старой — в одной транзакции */
export async function doMove(c: Ctx, uid: number, bid: number, targetSid: number) {
  const own = await ownBooking(c, bid, uid);
  if (!own) return "That booking is no longer active.";
  if (cutoffBlocked(c, own.s)) return TOO_LATE;
  const t = await getSession(c, targetSid);
  if (!t || t.status !== "open" || t.starts_at <= Date.now()) return "That session is no longer available.";
  const now = Date.now();
  // старую запись снимаем, только если новая появилась именно сейчас (created_at): иначе «не вышло» оставило бы без места
  const res = await c.db.batch([
    c.db
      .prepare(
        `INSERT INTO bookings(session_id,user_id,status,created_at,updated_at)
         SELECT ?1, ?2, 'active', ?3, ?3
         WHERE EXISTS (SELECT 1 FROM bookings WHERE id=?5 AND status='active')
           AND NOT EXISTS (SELECT 1 FROM bookings WHERE session_id=?1 AND user_id=?2 AND status='active')
           AND (?6 = 0 OR (SELECT COUNT(*) FROM bookings b JOIN sessions s2 ON s2.id=b.session_id
                WHERE b.user_id=?2 AND b.status='active' AND s2.status='open' AND s2.week=?4 AND b.id<>?5) < ?6)`,
      )
      .bind(targetSid, uid, now, t.week, bid, c.cfg.maxPerWeek),
    c.db
      .prepare(
        `UPDATE bookings SET status='cancelled', updated_at=?1 WHERE id=?2 AND status='active'
         AND EXISTS (SELECT 1 FROM bookings WHERE session_id=?3 AND user_id=?4 AND status='active' AND id<>?2 AND created_at=?1)`,
      )
      .bind(now, bid, targetSid, uid),
  ]);
  if (!res[0].meta.changes) return "Couldn't move: that week is already full for you.";
  c.logEvent({ sid: own.s.id, uid, kind: "move_out", info: { to: whenOf(c, t) } });
  c.moved = { uid, sid: targetSid, from: whenOf(c, own.s) };
  const after = await recomputeWeek(c, [own.s.week, t.week], { uid, sids: [own.s.id, targetSid] });
  await refreshBoards(c);
  const e = after.get(targetSid)?.entries.find((x) => x.uid === uid);
  return `Moved from ${whenOf(c, own.s)}.\n\n` + (e ? statusText(c, t, e) : "");
}

// ───────────────────────── обработчики ─────────────────────────

/**
 * Ответ на нажатие в группе. По возможности — эфемерным сообщением (его видит только нажавший,
 * с кнопками «Отменить» и т. п.). Если Telegram его не принял — обычное всплывающее окно.
 */
const plainText = (html: string) => html.replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const clip = (t: string) => (t.length > 200 ? t.slice(0, 197) + "…" : t);

async function groupReply(c: Ctx, cb: any, text: string, kb?: Keyboard, toast?: string) {
  const short = clip(plainText(text));
  if (c.env.EPHEMERAL_REPLIES !== "0") {
    const r = await c.tg.send(cb.message.chat.id, text, kb, { ephemeral_message_parameters: { callback_query_id: cb.id } });
    // Ответ «видно только вам» показывают не все клиенты (например, Telegram Web его не рисует),
    // поэтому суть дублируем всплывающей подсказкой — её видно везде.
    if (r.ok) return c.tg.answer(cb.id, toast === "" ? {} : { text: toast || short });
  }
  return c.tg.answer(cb.id, { text: short, alert: true });
}

async function appButton(c: Ctx) {
  return { text: "📱 Open app", url: `https://t.me/${await c.bot()}?startapp=mine` };
}

async function onGroupTap(c: Ctx, cb: any, sid: number) {
  const u: TgUser = cb.from;
  await upsertUser(c, u);
  const s = await getSession(c, sid);
  if (!s || s.status !== "open") return c.tg.answer(cb.id, { text: "This session was cancelled.", alert: true });
  if (s.starts_at <= Date.now()) return c.tg.answer(cb.id, { text: "This session has already started.", alert: true });

  await rememberGroup(c, cb.message.chat.id);
  const mem = await syncMember(c, u.id, SYNC_FRESH);
  if (!mem.member) return c.tg.answer(cb.id, { text: notMember(c), alert: true });

  // карточка сессии вместо поста (видна только нажавшему); если эфемерные недоступны — по-старому
  if (c.env.EPHEMERAL_REPLIES !== "0" && c.cfg.tapCard) {
    const shown = await showOverlay(c, cb, await overlayView(c, u.id, sid));
    if (shown) return shown;
  }

  const user = await getUser(c, u.id);
  // Человек ещё ни разу не открывал бота: записываем через личку — он нажмёт Start,
  // и бот сможет сообщить ему о вытеснении, переходе из резерва и напомнить о тренировке.
  if ((c.cfg.requireBotStart && !user?.dm_ok) || !user?.kind) return c.tg.answer(cb.id, { url: await c.botLink(`s_${sid}`) });

  const other = await weekSignup(c, u.id, s.week, 0, sid);
  if (other?.id === sid) {
    // уже записан — показать статус и кнопки
    const st = await statusOf(c, sid, u.id);
    if (!st) return c.tg.answer(cb.id);
    const status = statusText(c, s, st.entry, true);
    return groupReply(
      c,
      cb,
      status,
      [[{ text: "✖ Cancel", callback_data: `gc:${st.entry.bid}` }, await appButton(c)]],
      clip(`${plainText(status)}\nTo cancel, use Open app under this post.`),
    );
  }
  if (other) {
    return groupReply(
      c,
      cb,
      moveOfferText(c, other, s),
      [[{ text: `↔ Move to ${dayOf(c, s)}`, callback_data: `gm:${other.bid}:${sid}` }, { text: `Keep ${dayOf(c, other)}`, callback_data: "gx" }]],
      clip(`${plainText(moveOfferText(c, other, s))}\nTo move, use Open app under this post.`),
    );
  }

  const r = await signUp(c, u.id, sid);
  if (!r.ok) return c.tg.answer(cb.id, { text: r.text, alert: true });
  const st = await statusOf(c, sid, u.id);
  return groupReply(
    c,
    cb,
    "short" in r ? (r.short as string) : r.text,
    st ? [[{ text: "✖ Cancel", callback_data: `gc:${st.entry.bid}` }, await appButton(c)]] : undefined,
    st?.entry.state === "in" ? "✅ You're playing" : "📝 On the bench",
  );
}

/** Кнопки в эфемерных ответах в группе: отмена (с подтверждением) и перенос */
async function onGroupAction(c: Ctx, cb: any, data: string) {
  const u: TgUser = cb.from;
  const [cmd, a, b] = data.split(":");
  if (cmd === "gx") return c.tg.answer(cb.id, { text: "OK, kept as is." });
  if (cmd === "gc") {
    const own = await ownBooking(c, Number(a), u.id);
    if (!own) return c.tg.answer(cb.id, { text: "That sign-up is no longer active.", alert: true });
    return groupReply(c, cb, `Cancel your sign-up for <b>${esc(describe(c, own.s))}</b>?`, [
      [{ text: "Yes, cancel", callback_data: `gcy:${a}` }, { text: "No, keep it", callback_data: "gx" }],
    ], "");
  }
  if (cmd === "gcy") {
    const r = await opCancel(c, u.id, Number(a));
    return groupReply(c, cb, r.ok ? `✖ ${esc(r.msg)}` : esc(r.msg), undefined, r.ok ? "Cancelled" : undefined);
  }
  if (cmd === "gm") {
    const msg = await doMove(c, u.id, Number(a), Number(b));
    if (!msg.startsWith("Moved")) return c.tg.answer(cb.id, { text: msg, alert: true });
    const t = await getSession(c, Number(b));
    const st = t ? await statusOf(c, t.id, u.id) : null;
    const text = t && st ? `↔ Moved. ${statusText(c, t, st.entry, true)}` : "↔ Moved.";
    return groupReply(c, cb, esc(text), st ? [[{ text: "✖ Cancel", callback_data: `gc:${st.entry.bid}` }, await appButton(c)]] : undefined, "Moved");
  }
  return c.tg.answer(cb.id);
}

// ───────────────────────── карточка сессии поверх поста ─────────────────────────
// Нажатие на сессию в посте показывает нажавшему (и только ему) карточку вместо поста:
// кто записан и во сколько, свой статус и кнопки «Записаться / Отменить / Перенести / Назад».
// Всё делается прямо в чате, без мини-апа. Карточка — эфемерное сообщение Telegram.

const ephKey = (chat: number, uid: number) => `eph:${chat}:${uid}`;

async function overlayView(c: Ctx, uid: number, sid: number, confirmCancel = false) {
  const s = await getSession(c, sid);
  if (!s) return { text: "This session no longer exists.", kb: [[{ text: "‹ Back", callback_data: "ob" }]] as Keyboard };
  const p = fmtParts(s.starts_at, c.tz);
  const [wd, d, m] = p.day.split(" ");
  const head = `<b>${wd} ${d} ${m} · ${p.time}</b>\n${esc([s.level, s.coach, s.location].filter(Boolean).join(" · "))}`;
  const back: Keyboard[number] = [{ text: "‹ Back", callback_data: "ob" }];
  if (s.status !== "open") return { text: `${head}\n\n❌ This session is cancelled.`, kb: [back] };
  if (s.starts_at <= Date.now()) return { text: `${head}\n\nThis session has already started.`, kb: [back] };

  const entries = (await loadLineups(c, "s.id=?", [sid])).sessions.get(sid)?.entries ?? [];
  const ins = entries.filter((e) => e.state === "in");
  const res = entries.filter((e) => e.state === "reserve");
  const locked = s.starts_at - Date.now() <= c.lock;
  const left = s.capacity - ins.length;
  const countLine = left > 0 ? `<b>${ins.length}/${s.capacity}</b> · ${left === 1 ? "1 spot left" : `${left} spots left`}` : `<b>Full</b>${res.length ? ` · ${res.length} on the bench` : ""}`;
  const row = (e: Entry, i: number) => {
    const t = fmtParts(e.at, c.tz);
    const me = e.uid === uid ? " ← you" : "";
    return `${i}. ${esc(e.name)}${e.tag ? ` · <i>${esc(e.tag)}</i>` : ""} — ${t.day.split(" ").slice(1).join(" ")} ${t.time}${me}`;
  };
  const list = [
    ...ins.map((e, i) => row(e, i + 1)),
    ...(res.length ? ["<i>Bench</i>", ...res.map((e, i) => row(e, ins.length + i + 1))] : []),
  ];

  const mine = entries.find((e) => e.uid === uid);
  const user = await getUser(c, uid);
  const other = mine ? null : await weekSignup(c, uid, s.week, 0, sid);
  let note = "";
  let kb: Keyboard;
  if (mine && confirmCancel) {
    note = "Cancel your spot in this session?";
    kb = [[{ text: "Yes, cancel", callback_data: `ocy:${sid}` }, { text: "No, keep it", callback_data: `ov:${sid}` }]];
  } else if (mine) {
    note = mine.state === "in" ? "✅ You're playing." : `📝 You're #${mine.pos} on the bench. You'll move in automatically if a spot opens.`;
    kb = [[{ text: mine.state === "in" ? "✖ Cancel my spot" : "✖ Leave the bench", callback_data: `oc:${sid}` }], back];
  } else {
    // попадёт ли в состав: свободное место или (до фиксации) приоритет над последним из второй группы
    const bumps = left <= 0 && !locked && user?.kind !== "family" && ins.some((e) => e.kind === "family");
    const playing = left > 0 || bumps;
    if (bumps) note = `Full, but ${c.cfg.prioPlural} come first: you'll take the spot of the latest ${c.cfg.other} sign-up.`;
    else if (!playing) note = locked ? "The line-up is fixed now, so you'd join the bench." : "Full. You can join the bench and move in if a spot opens.";
    const verb = playing ? "✅ Sign up" : "📝 Join the bench";
    kb = other
      ? [[{ text: `↔ Move here from ${dayOf(c, other)}`, callback_data: `om:${sid}` }], back]
      : [[{ text: verb, callback_data: `os:${sid}` }], back];
    if (other) note = (note ? note + "\n" : "") + `You already play on ${esc(dayOf(c, other))} this week. You can move your spot here.`;
  }
  const text = `${head}\n${countLine}${list.length ? "\n\n" + list.join("\n") : "\n\nNo one has signed up yet."}${note ? "\n\n" + note : ""}`;
  return { text, kb };
}

/** Показать карточку: из поста — вместо поста; из самой карточки — правкой карточки */
async function showOverlay(c: Ctx, cb: any, view: { text: string; kb: Keyboard }, toast?: string) {
  const chat = cb.message.chat.id;
  const uid = cb.from.id;
  const fromOverlay = /^o/.test(cb.data || "");
  if (fromOverlay) {
    const id = Number(await getSetting(c, ephKey(chat, uid)));
    if (id) {
      const r = await c.tg.call("editEphemeralMessageText", {
        chat_id: chat, receiver_user_id: uid, ephemeral_message_id: id,
        text: view.text, parse_mode: "HTML", link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard: view.kb },
      });
      if (r.ok || /not modified/i.test(r.description || "")) return c.tg.answer(cb.id, toast ? { text: toast } : {});
    }
  }
  const r = await c.tg.send(chat, view.text, view.kb, {
    ephemeral_message_parameters: { callback_query_id: cb.id, replace_callback_query_message: !fromOverlay },
  });
  const eid = (r.result as any)?.ephemeral_message_id;
  if (r.ok && eid) await setSetting(c, ephKey(chat, uid), String(eid));
  if (r.ok) return c.tg.answer(cb.id, toast ? { text: toast } : {});
  return null; // эфемерные сообщения недоступны — пусть вызывающий сделает по-старому
}

async function onOverlayAction(c: Ctx, cb: any, data: string) {
  const uid = cb.from.id;
  const chat = cb.message.chat.id;
  const [cmd, a] = data.split(":");
  const sid = Number(a);
  if (cmd === "ob") {
    const id = Number(await getSetting(c, ephKey(chat, uid)));
    if (id) await c.tg.call("deleteEphemeralMessage", { chat_id: chat, receiver_user_id: uid, ephemeral_message_id: id });
    return c.tg.answer(cb.id);
  }
  if (cmd === "ov") return showOverlay(c, cb, await overlayView(c, uid, sid));
  if (cmd === "oc") return showOverlay(c, cb, await overlayView(c, uid, sid, true));
  if (cmd === "ocy") {
    const mine = (await statusOf(c, sid, uid))?.entry;
    if (mine) {
      const r = await opCancel(c, uid, mine.bid);
      if (!r.ok) return c.tg.answer(cb.id, { text: r.msg, alert: true });
    }
    return showOverlay(c, cb, await overlayView(c, uid, sid), "Cancelled");
  }
  if (cmd === "os" || cmd === "om") {
    const mem = await syncMember(c, uid, SYNC_FRESH);
    if (!mem.member) return c.tg.answer(cb.id, { text: notMember(c), alert: true });
    const user = await getUser(c, uid);
    if ((c.cfg.requireBotStart && !user?.dm_ok) || !user?.kind) return c.tg.answer(cb.id, { url: await c.botLink(`s_${sid}`) });
    if (cmd === "om") {
      const s = await getSession(c, sid);
      const other = s ? await weekSignup(c, uid, s.week, 0, sid) : null;
      if (other && other.id !== sid) {
        const msg = await doMove(c, uid, other.bid, sid);
        if (!msg.startsWith("Moved")) return c.tg.answer(cb.id, { text: msg, alert: true });
      }
    } else {
      const r = await signUp(c, uid, sid);
      if (!r.ok) return c.tg.answer(cb.id, { text: r.text, alert: true });
    }
    const st = await statusOf(c, sid, uid);
    return showOverlay(c, cb, await overlayView(c, uid, sid), st?.entry.state === "in" ? "✅ You're playing" : "📝 You're on the bench");
  }
  return c.tg.answer(cb.id);
}

async function askKind(c: Ctx, chat: number, sid: number, mid?: number) {
  const text =
    `One quick question before your first sign-up: are you <b>${esc(c.cfg.prio)}</b> or <b>${esc(c.cfg.other)}</b>?\n\n` +
    `<i>${esc(cap(c.cfg.prioPlural))} have priority when a session is full.</i>`;
  const kb: Keyboard = [
    [
      { text: "👔 Employee", callback_data: `k:e:${sid}` },
      { text: c.cfg.other, callback_data: `k:f:${sid}` },
    ],
  ];
  return mid ? c.tg.edit(chat, mid, text, kb) : c.tg.send(chat, text, kb);
}

async function onPrivateCallback(c: Ctx, cb: any, data: string) {
  const u: TgUser = cb.from;
  const chat = cb.message.chat.id;
  const mid = cb.message.message_id;
  await upsertUser(c, u, true);
  const show = (text: string, kb?: Keyboard) => c.tg.edit(chat, mid, text, kb);
  const showMy = async (prefix = "") => {
    const v = await myView(c, u.id);
    await show(prefix ? `${prefix}\n\n${v.text}` : v.text, v.kb);
  };
  const [cmd, a, b] = data.split(":");

  if (cmd === "my") {
    await c.tg.answer(cb.id);
    return showMy();
  }
  if (cmd === "k") {
    const user = await getUser(c, u.id);
    if (!user?.kind) {
      await patchUser(c, u.id, { kind: a === "f" ? "family" : "employee" });
    }
    await c.tg.answer(cb.id);
    const sid = Number(b);
    if (!sid) return showMy("Thanks!");
    const r = await signUp(c, u.id, sid);
    if ("conflict" in r && r.conflict) {
      const o = moveOffer(c, r.conflict, r.session!);
      return show(o.text, o.kb);
    }
    return showMy(esc(r.text));
  }
  if (cmd === "c") {
    const own = await ownBooking(c, Number(a), u.id);
    await c.tg.answer(cb.id);
    if (!own) return showMy("That booking is no longer active.");
    if (cutoffBlocked(c, own.s)) return showMy(TOO_LATE);
    return show(`Cancel your sign-up for\n<b>${esc(describe(c, own.s))}</b>?`, [
      [
        { text: "Yes, cancel", callback_data: `cy:${a}` },
        { text: "No, keep it", callback_data: "my" },
      ],
    ]);
  }
  if (cmd === "cy") {
    const own = await ownBooking(c, Number(a), u.id);
    if (!own) {
      await c.tg.answer(cb.id);
      return showMy("That booking is no longer active.");
    }
    if (cutoffBlocked(c, own.s)) {
      await c.tg.answer(cb.id);
      return showMy(TOO_LATE);
    }
    const r = await opCancel(c, u.id, own.b.id);
    await c.tg.answer(cb.id, { text: r.ok ? "Cancelled" : undefined });
    return showMy(esc(r.msg));
  }
  if (cmd === "m") {
    const own = await ownBooking(c, Number(a), u.id);
    await c.tg.answer(cb.id);
    if (!own) return showMy("That booking is no longer active.");
    if (cutoffBlocked(c, own.s)) return showMy(TOO_LATE);
    const targets = await moveTargets(c, u.id, own.s.id);
    if (!targets.length) return showMy("No other upcoming sessions to move to.");
    const kb: Keyboard = targets.map((t) => [
      {
        text: `${fmtShort(t.starts_at, c.tz)}${t.level ? " · " + t.level.slice(0, 14) : ""} · ${t.n}/${t.capacity}`,
        callback_data: `mt:${own.b.id}:${t.id}`,
      },
    ]);
    kb.push([{ text: "← Back", callback_data: "my" }]);
    return show(`Move <b>${esc(describe(c, own.s))}</b> to:\n<i>(numbers = signed up / spots)</i>`, kb);
  }
  if (cmd === "mt") {
    const msg = await doMove(c, u.id, Number(a), Number(b));
    await c.tg.answer(cb.id);
    return showMy(esc(msg));
  }
  if (cmd === "ar" && c.isAdmin(u.id)) {
    const sid = await opRemove(c, Number(a));
    await c.tg.answer(cb.id, { text: "Removed" });
    const v = await adminList(c, sid);
    return show(v.text, v.kb);
  }
  return c.tg.answer(cb.id);
}

async function startParam(c: Ctx, u: TgUser, chat: number, param: string) {
  const m = param.match(/^(s|mv)_(\d+)$/);
  if (m) {
    const sid = Number(m[2]);
    const mem = await syncMember(c, u.id);
    if (!mem.member) return c.tg.send(chat, notMember(c));
    const s = await getSession(c, sid);
    const other = s ? await weekSignup(c, u.id, s.week, 0, sid) : null;
    if (s && other && other.id !== sid && s.status === "open" && s.starts_at > Date.now()) {
      const o = moveOffer(c, other, s);
      return c.tg.send(chat, o.text, o.kb);
    }
    if (m[1] === "s") {
      const user = await getUser(c, u.id);
      if (!user?.kind) return askKind(c, chat, sid);
      const r = await signUp(c, u.id, sid);
      const v = await myView(c, u.id);
      return c.tg.send(chat, `${esc(r.text)}\n\n${v.text}`, v.kb);
    }
  }
  const v = await myView(c, u.id);
  return c.tg.send(chat, v.text, v.kb);
}

export async function adminList(c: Ctx, sid: number) {
  const s = await getSession(c, sid);
  if (!s) return { text: "Session not found.", kb: [] as Keyboard };
  const entries = (await loadLineups(c, "s.id=?", [sid])).sessions.get(sid)?.entries ?? [];
  const info = new Map<number, { username: string | null; kind: string | null }>();
  for (const e of entries) {
    const r = await c.db.prepare(`SELECT username, kind FROM users WHERE id=?`).bind(e.uid).first<{ username: string | null; kind: string | null }>();
    info.set(e.uid, r ?? { username: null, kind: null });
  }
  const who = (e: Entry) => {
    const i = info.get(e.uid);
    return esc(e.name) + (i?.username ? ` (@${esc(i.username)})` : "") + (i?.kind === "family" ? " · family" : "");
  };
  const ins = entries.filter((e) => e.state === "in");
  const res = entries.filter((e) => e.state === "reserve");
  const lines = [
    `<b>#${s.id} ${esc(describe(c, s))}</b>${s.status === "cancelled" ? " — CANCELLED" : ""}`,
    `In ${ins.length}/${s.capacity}:`,
    ...ins.map((e, i) => `${i + 1}. ${who(e)}`),
  ];
  if (res.length) lines.push("", "Reserve:", ...res.map((e, i) => `${i + 1}. ${who(e)}`));
  const kb: Keyboard = entries.map((e) => [{ text: `✖ Remove ${e.name}`.slice(0, 60), callback_data: `ar:${e.bid}` }]);
  return { text: lines.join("\n"), kb };
}

type NewSession = { when: number; level: string | null; coach: string | null; location: string | null; cap: number };

/** Добавить сессии. Уже существующие (то же время и уровень) не дублируются — вернётся их номер и dup. */
export async function addSessions(c: Ctx, list: NewSession[]) {
  if (!list.length) return [];
  const key = (when: number, level: string | null) => `${when}|${level ?? ""}`;
  const times = list.map((x) => x.when);
  const read = async () =>
    new Map(
      (
        await c.db
          .prepare(`SELECT id, starts_at, level FROM sessions WHERE status='open' AND starts_at BETWEEN ? AND ? ORDER BY id DESC`)
          .bind(Math.min(...times), Math.max(...times))
          .all<{ id: number; starts_at: number; level: string | null }>()
      ).results.map((r) => [key(r.starts_at, r.level), r.id]),
    );
  const before = await read();
  const fresh = new Map<string, NewSession>();
  for (const x of list) if (!before.has(key(x.when, x.level)) && !fresh.has(key(x.when, x.level))) fresh.set(key(x.when, x.level), x);
  if (fresh.size) {
    await insertRows(
      c.db,
      "INSERT INTO sessions(starts_at,week,level,coach,location,capacity,status,created_at)",
      [...fresh.values()].map((x) => [x.when, weekKey(x.when, c.tz, c.cfg.weekStart), x.level, x.coach, x.location, x.cap, "open", Date.now()]),
    );
  }
  const after = fresh.size ? await read() : before;
  return list.map((x) => {
    const k = key(x.when, x.level);
    const isNew = fresh.get(k) === x;
    return { id: after.get(k)!, dup: !isNew };
  });
}

/** «Wed 19:00 | Beginners | Anna | Court 1 | 4» → данные строки шаблона */
export function parseTemplateLine(line: string, defCap: number) {
  const p = line.split("|").map((x) => x.trim());
  const r = p[0].match(/^([a-z]{3})[a-z]*\s+(\d{1,2})[:.](\d{2})$/i);
  if (!r) return null;
  const day = WEEKDAYS.indexOf(r[1].toLowerCase());
  if (day < 0) return null;
  let cap = defCap;
  if (p.length > 1 && /^\d+$/.test(p[p.length - 1])) cap = Number(p.pop());
  return { day, hh: Number(r[2]), mm: Number(r[3]), level: p[1] || null, coach: p[2] || null, location: p[3] || null, cap };
}

export async function getTemplate(c: Ctx) {
  return (await getSetting(c, "template")) || c.cfg.template;
}


// ───────────────────────── операции (общие для команд и мини-аппа) ─────────────────────────

/**
 * Прочитать все настройки разом. Их немного (адрес мини-аппа, группа, отметки о правке поста), а нужны они
 * в каждом срабатывании. Номера личных карточек (eph:…) копятся по числу людей — их читаем отдельно.
 */
async function loadSettings(c: Ctx, fresh = false) {
  if (fresh || !c.settingsLoad) {
    c.settingsLoad = (async () => {
      const rows = (await c.db.prepare(`SELECT key, value FROM settings WHERE key NOT LIKE 'eph:%'`).all<{ key: string; value: string }>()).results;
      c.memo = new Map(rows.map((r) => [r.key, r.value]));
    })();
  }
  await c.settingsLoad;
}

export async function getSetting(c: Ctx, key: string) {
  if (!key.startsWith("eph:")) {
    await loadSettings(c);
    return c.memo.get(key) ?? null;
  }
  const r = await c.db.prepare(`SELECT value FROM settings WHERE key=?`).bind(key).first<{ value: string }>();
  return r?.value ?? null;
}

export async function setSetting(c: Ctx, key: string, value: string) {
  await c.db.prepare(`INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value`).bind(key, value).run();
  c.memo.set(key, value);
}

/** Отменить свою заявку */
export async function opCancel(c: Ctx, uid: number, bid: number) {
  const own = await ownBooking(c, bid, uid);
  if (!own) return { ok: false, msg: "That booking is no longer active." };
  if (cutoffBlocked(c, own.s)) return { ok: false, msg: TOO_LATE };
  await c.db.prepare(`UPDATE bookings SET status='cancelled', updated_at=? WHERE id=? AND status='active'`).bind(Date.now(), own.b.id).run();
  c.logEvent({ sid: own.s.id, uid, kind: "cancel" });
  await recomputeWeek(c, own.s.week, { uid, sids: [own.s.id] });
  await refreshBoards(c);
  return { ok: true, msg: `Cancelled: ${describe(c, own.s)}`, session: own.s };
}

/** Создать сессии по шаблону на n недель, начиная с недели, где лежит base */
export async function opCreateWeeks(c: Ctx, base: number, n: number) {
  const tpl = (await getTemplate(c)).split("\n").map((l) => parseTemplateLine(l, c.defaultCap)).filter(Boolean) as NonNullable<ReturnType<typeof parseTemplateLine>>[];
  const list: NewSession[] = [];
  for (let i = 0; i < n; i++) {
    const first = weekKey(base + i * 7 * 24 * HOUR, c.tz, c.cfg.weekStart);
    for (const t of tpl) {
      const when = weekdayTime(first, t.day, t.hh, t.mm, c.tz, c.cfg.weekStart);
      list.push({ when, level: t.level, coach: t.coach, location: t.location, cap: t.cap });
    }
  }
  const added = await addSessions(c, list);
  const out = list.map((x, i) => `#${added[i].id} ${fmt(x.when, c.tz)} · ${x.level ?? ""}${added[i].dup ? " (already existed)" : ""}`);
  await refreshBoards(c);
  return out;
}

export async function opSetTemplate(c: Ctx, text: string) {
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const bad = lines.filter((l) => !parseTemplateLine(l, c.defaultCap));
  if (!lines.length || bad.length) return { ok: false, bad };
  await setSetting(c, "template", lines.join("\n"));
  return { ok: true, bad: [] as string[], text: lines.join("\n") };
}

/** Разовые сессии: строки «17.12 18:00 | Level | Coach | Place | 4» */
export async function opAddLines(c: Ctx, lines: string[]) {
  const ok: string[] = [];
  const bad: string[] = [];
  const list: NewSession[] = [];
  for (const line of lines) {
    const p = line.split("|").map((x) => x.trim());
    const when = parseLocal(p[0], c.tz);
    let cap = c.defaultCap;
    if (p.length > 1 && /^\d+$/.test(p[p.length - 1])) cap = Number(p.pop());
    if (!when || cap < 1) {
      bad.push(line);
      continue;
    }
    const [, level = null, coach = null, location = null] = p;
    list.push({ when, level: level || null, coach: coach || null, location: location || null, cap });
  }
  (await addSessions(c, list)).forEach((r, i) => {
    const x = list[i];
    ok.push(`#${r.id} ${fmt(x.when, c.tz)} · ${[x.level, x.coach, x.location].filter(Boolean).join(" · ")} · ${x.cap === 1 ? "1 spot" : `${x.cap} spots`}${r.dup ? " (already existed)" : ""}`);
  });
  await refreshBoards(c);
  return { ok, bad };
}

export async function opSetCap(c: Ctx, sid: number, n: number) {
  const s = await getSession(c, sid);
  if (!s || !(n >= 1)) return false;
  await c.db.prepare(`UPDATE sessions SET capacity=? WHERE id=?`).bind(n, sid).run();
  if (n !== s.capacity) c.logEvent({ sid, kind: "edit", info: { changes: [`Spots: ${s.capacity} → ${n}`] } });
  c.why = `spots ${s.capacity} → ${n}`;
  await recomputeWeek(c, s.week);
  await refreshBoards(c);
  return true;
}

/** Короткое объявление в группе клуба (отмена / изменение сессии) */
export async function announce(c: Ctx, text: string) {
  if (c.env.GROUP_ANNOUNCE === "0") return;
  const gid = await groupId(c);
  if (gid) await c.tg.send(gid, text);
}

type SessionEdit = { when?: number; level?: string | null; coach?: string | null; location?: string | null; capacity?: number };

/** Изменить сессию, не теряя записей: все записавшиеся получают сообщение, в группе — объявление */
export async function opEditSession(c: Ctx, sid: number, e: SessionEdit) {
  c.dmReserve = Math.max(c.dmReserve, 20); // рассылка всем записавшимся — держим запас, остальное в outbox
  const s = await getSession(c, sid);
  if (!s || s.status !== "open") return { ok: false, msg: "Session not found or cancelled." };
  const next: Session = {
    ...s,
    starts_at: e.when ?? s.starts_at,
    level: e.level !== undefined ? e.level || null : s.level,
    coach: e.coach !== undefined ? e.coach || null : s.coach,
    location: e.location !== undefined ? e.location || null : s.location,
    capacity: e.capacity && e.capacity >= 1 ? e.capacity : s.capacity,
  };
  next.week = weekKey(next.starts_at, c.tz, c.cfg.weekStart);
  const timeChanged = next.starts_at !== s.starts_at;
  const infoChanged = timeChanged || next.level !== s.level || next.coach !== s.coach || next.location !== s.location;
  if (!infoChanged && next.capacity === s.capacity) return { ok: true, msg: "Nothing changed." };

  await c.db
    .prepare(`UPDATE sessions SET starts_at=?, week=?, level=?, coach=?, location=?, capacity=? WHERE id=?`)
    .bind(next.starts_at, next.week, next.level, next.coach, next.location, next.capacity, sid)
    .run();
  if (timeChanged) await c.db.prepare(`UPDATE bookings SET reminded=0 WHERE session_id=? AND status='active'`).bind(sid).run();
  {
    const ch: string[] = [];
    if (timeChanged) ch.push(`Time: ${whenOf(c, s)} → ${whenOf(c, next)}`);
    if (next.level !== s.level) ch.push(`Level: ${s.level || "—"} → ${next.level || "—"}`);
    if (next.coach !== s.coach) ch.push(`Coach: ${s.coach || "—"} → ${next.coach || "—"}`);
    if (next.location !== s.location) ch.push(`Place: ${s.location || "—"} → ${next.location || "—"}`);
    if (next.capacity !== s.capacity) ch.push(`Spots: ${s.capacity} → ${next.capacity}`);
    c.logEvent({ sid, kind: "edit", info: { changes: ch } });
    c.why = next.capacity !== s.capacity ? `spots ${s.capacity} → ${next.capacity}` : "session changed";
  }
  const after = await recomputeWeek(c, [s.week, next.week]);

  if (infoChanged) {
    const people = after.get(sid)?.entries ?? [];
    const changes: string[] = [];
    if (timeChanged) changes.push(`Time: ${whenOf(c, s)} → ${whenOf(c, next)}`);
    if (next.level !== s.level) changes.push(`Level: ${s.level || "—"} → ${next.level || "—"}`);
    if (next.coach !== s.coach) changes.push(`Coach: ${s.coach || "—"} → ${next.coach || "—"}`);
    if (next.location !== s.location) changes.push(`Place: ${s.location || "—"} → ${next.location || "—"}`);
    const diff = esc(changes.join("\n"));
    for (const p of people) {
      await dm(c, p.uid, `✏️ <b>Your session has changed</b>\n\n${card(c, next)}\n\n${diff}\n\nCan't make it now? Cancel or move your sign-up.`, await sessionKb(c, p.bid));
    }
    await announce(c, `✏️ <b>${esc(whenOf(c, s))} has changed</b>\n${diff}`);
  }
  await refreshBoards(c);
  return { ok: true, msg: `Updated: ${describe(c, next)}` };
}

export async function opCancelSession(c: Ctx, sid: number) {
  c.dmReserve = Math.max(c.dmReserve, 20);
  const l = (await loadLineups(c, "s.id=?", [sid])).sessions.get(sid);
  if (!l) return null;
  const s = l.session;
  const people = l.entries;
  await c.db.batch([
    c.db.prepare(`UPDATE sessions SET status='cancelled' WHERE id=?`).bind(sid),
    c.db.prepare(`UPDATE bookings SET status='cancelled', updated_at=? WHERE session_id=? AND status='active'`).bind(Date.now(), sid),
  ]);
  c.logEvent({ sid, kind: "session_cancel", info: { people: people.length } });
  for (const p of people) {
    await dm(c, p.uid, `❌ <b>Session cancelled</b>\n\n${card(c, s)}\n\nYour weekly sign-up is free again. Pick another session in the club group or in the app.`, await appKb(c));
  }
  await announce(c, `❌ <b>${esc(whenOf(c, s))} is cancelled</b> (${esc(whatOf(s))}).\nEveryone signed up has been told, and their weekly sign-up is free again.`);
  await recomputeWeek(c, s.week);
  await refreshBoards(c);
  return people.length;
}

/** Админ убирает человека из сессии */
export async function opRemove(c: Ctx, bid: number) {
  const bk = await c.db.prepare(`SELECT * FROM bookings WHERE id=?`).bind(bid).first<{ id: number; session_id: number; user_id: number; status: string }>();
  if (!bk || bk.status !== "active") return bk?.session_id ?? 0;
  await c.db.prepare(`UPDATE bookings SET status='cancelled', updated_at=? WHERE id=?`).bind(Date.now(), bk.id).run();
  c.logEvent({ sid: bk.session_id, uid: bk.user_id, kind: "removed" });
  c.why = "admin";
  const s = await getSession(c, bk.session_id);
  if (s) {
    await dm(c, bk.user_id, `ℹ️ The club admin took you off this session:\n\n${card(c, s)}`, await appKb(c));
    await recomputeWeek(c, s.week);
  }
  await refreshBoards(c);
  return bk.session_id;
}

export async function opSetKind(c: Ctx, uid: number, kind: "employee" | "family") {
  await patchUser(c, uid, { kind });
  c.why = "group changed";
  const weeks = (
    await c.db
      .prepare(`SELECT DISTINCT s.week FROM bookings b JOIN sessions s ON s.id=b.session_id WHERE b.user_id=? AND b.status='active' AND s.starts_at > ?`)
      .bind(uid, Date.now())
      .all<{ week: string }>()
  ).results;
  if (weeks.length) await recomputeWeek(c, weeks.map((w) => w.week));
  await refreshBoards(c);
}

/** Опубликовать живой список сессий в группе */
export async function opPublish(c: Ctx, chat: number, title: string, from = Date.now(), to: number | null = null) {
  const { text, kb, rich } = await boardContent(c, { title, from_ms: from, to_ms: to });
  let sent = rich ? await c.tg.sendRich(chat, rich, kb) : await c.tg.send(chat, text, kb);
  if (rich && !sent.ok) sent = await c.tg.send(chat, text, kb); // rich не поддерживается — обычный текст
  if (!sent.ok || !sent.result) return false;
  if (c.cfg.pinPost) {
    // Закрепляем новый пост без уведомления и снимаем закреп со своих старых постов.
    // Нужны права админа «закреплять сообщения»; без них Telegram откажет — это не ошибка, пост просто не закрепится.
    const old = (await c.db.prepare(`SELECT message_id FROM boards WHERE chat_id=? ORDER BY id DESC LIMIT 5`).bind(chat).all<{ message_id: number }>()).results;
    for (const o of old) await c.tg.call("unpinChatMessage", { chat_id: chat, message_id: o.message_id });
    await c.tg.call("pinChatMessage", { chat_id: chat, message_id: sent.result.message_id, disable_notification: true });
  }
  // Старые посты за те же даты больше не обновляем: каждый живой пост — это лишняя правка при каждой записи,
  // а у Telegram лимит правок в группе (около 20 в минуту), и при нескольких постах он быстро кончается.
  // Старый пост один раз заменяем ссылкой на новый и убираем из него кнопки.
  const stale = (
    await c.db
      .prepare(
        `SELECT id, message_id FROM boards WHERE chat_id=?1
         AND (to_ms IS NULL OR to_ms > ?2) AND (?3 IS NULL OR from_ms < ?3)`,
      )
      .bind(chat, from, to)
      .all<{ id: number; message_id: number }>()
  ).results;
  const link = String(chat).startsWith("-100") ? `https://t.me/c/${String(chat).slice(4)}/${sent.result.message_id}` : "";
  for (const o of stale) {
    await c.tg.edit(chat, o.message_id, `<i>This list is out of date.</i> ${link ? `<a href="${link}">See the new one</a>` : "See the new post below"}.`);
  }
  if (stale.length) {
    // вместе с постами убираем их подписи из настроек, чтобы не копились
    await c.db.prepare(`DELETE FROM boards WHERE id IN (${stale.map((o) => Number(o.id)).join(",")})`).run();
    await c.db.prepare(`DELETE FROM settings WHERE key IN (${stale.map((o) => `'board_sig_${Number(o.id)}'`).join(",")})`).run();
  }
  const ins = await c.db
    .prepare(`INSERT INTO boards(chat_id,message_id,title,from_ms,to_ms) VALUES(?,?,?,?,?)`)
    .bind(chat, sent.result.message_id, title, from, to)
    .run();
  await setSetting(c, `board_sig_${ins.meta.last_row_id}`, await sha((rich ?? text) + JSON.stringify(kb)));
  return true;
}

export async function opExport(c: Ctx, chat: number) {
  const rows = (
    await c.db
      .prepare(
        `SELECT s.id AS sid, s.starts_at, s.level, s.coach, s.location, s.status AS sstatus,
           u.name, u.username, u.kind, u.id AS uid, b.status, b.state, b.created_at
         FROM bookings b JOIN sessions s ON s.id=b.session_id JOIN users u ON u.id=b.user_id
         ORDER BY s.starts_at, b.status, b.created_at`,
      )
      .all<any>()
  ).results;
  const q = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
  const csv = [
    "session_id,session_time,level,coach,location,session_status,name,username,member_type,user_id,signup_status,list,signed_up_at",
    ...rows.map((r) =>
      [r.sid, fmt(r.starts_at, c.tz), r.level, r.coach, r.location, r.sstatus, r.name, r.username, r.kind, r.uid, r.status, r.state, new Date(r.created_at).toISOString()]
        .map(q)
        .join(","),
    ),
  ].join("\n");
  await c.tg.sendDocument(chat, "signups.csv", "﻿" + csv, `${rows.length} rows`);
  return rows.length;
}

const helpUser = (c: Ctx) => `🎾 <b>${esc(c.cfg.club)} sign-ups</b>

Tap a session in the club group, or open the app.

• ${c.cfg.maxPerWeek ? `${perWeekText(c).trim().replace(/\.$/, "")}, up to ${c.defaultCap} players.` : `Up to ${c.defaultCap} players per session.`}
• When a session is full, ${esc(c.cfg.prioPlural)} go first, then whoever signed up earlier. Everyone else waits on the bench and moves in automatically if a spot opens.${c.lock ? `\n• The line-up is fixed ${hoursText(c.lock / HOUR)} before the start.` : ""}
• I'll message you if you move on or off the court, if your session changes, and before it starts.

/my — your sessions: cancel or move`;

const HELP_ADMIN = `

<b>Admin commands</b>
/week 14.12 — create the week's sessions from the template (/week 14.12 3 — three weeks)
/template — show the template; to change it send:
<code>/template
Wed 19:00 | Beginners | Anna | Court 1 | 4
Thu 18:00 | Intermediate/Advanced | Mark | Court 2 | 4</code>
/add — one-off sessions, one per line:
<code>/add
17.12 18:00 | Intermediate | Mark | Court 2 | 4</code>
/sessions — upcoming sessions with ids
/list ID — who's in / reserve + remove buttons
/cap ID N — change number of spots
/edit ID | 17.12 18:00 | Level | Coach | Place | Spots — change a session (empty or - = keep); players are notified
/cancelsession ID — cancel a session and notify everyone
/post [jan | YYYY-MM-DD YYYY-MM-DD] [title] — in the group: post a live sign-up message (default: the month of the next session)
/people — everyone who used the bot: status and member tag
/people check — ask Telegram now: each member's status and tag, and the bot's own rights
/kind ID|@username priority|other — set priority group manually (only if the bot can't read the group)
/preview lights|dots|table|list|plain — in the group: try a post style (not pinned, not updated)
/refresh — redraw sign-up messages
/export — CSV of all sign-ups
/whoami — your Telegram id`;

async function onMessage(c: Ctx, msg: any) {
  const text: string = msg.text || "";
  if (!text.startsWith("/")) return;
  const u: TgUser = msg.from;
  const chat = msg.chat.id;
  const isPrivate = msg.chat.type === "private";
  const [head, ...restLines] = text.split("\n");
  const [rawCmd, ...args] = head.trim().split(/\s+/);
  const [cmd, mention] = rawCmd.toLowerCase().split("@");
  if (mention && mention !== (await c.bot()).toLowerCase()) return;
  const admin = c.isAdmin(u.id);

  if (isPrivate) await upsertUser(c, u, true);

  switch (cmd) {
    case "/start":
      if (!isPrivate) return;
      return startParam(c, u, chat, args[0] || "");
    case "/my": {
      if (!isPrivate) return c.tg.send(chat, "Open your sessions in a private chat:", [[{ text: "📋 My bookings", url: await c.botLink("my") }]]);
      const v = await myView(c, u.id);
      return c.tg.send(chat, v.text, v.kb);
    }
    case "/help":
      return c.tg.send(chat, helpUser(c) + (admin && isPrivate ? HELP_ADMIN : ""));
    case "/whoami":
      return c.tg.send(chat, `Your Telegram id: <code>${u.id}</code>`);
  }

  if (!admin) return;

  switch (cmd) {
    case "/add": {
      const lines = [args.join(" "), ...restLines].map((l) => l.trim()).filter(Boolean);
      if (!lines.length) return c.tg.send(chat, "Usage:\n<code>/add\n17.12 18:00 | Intermediate | Mark | Court 2 | 4</code>");
      const r = await opAddLines(c, lines);
      let out = r.ok.length ? `Added:\n${esc(r.ok.join("\n"))}` : "Nothing added.";
      if (r.bad.length) out += `\n\nCouldn't parse:\n${esc(r.bad.join("\n"))}\nFormat: <code>17.12 18:00 | Level | Coach | Place | 4</code>`;
      return c.tg.send(chat, out);
    }
    case "/template": {
      const text = [args.join(" "), ...restLines].join("\n").trim();
      if (!text) return c.tg.send(chat, `Current weekly template:\n<code>${esc(await getTemplate(c))}</code>`);
      const r = await opSetTemplate(c, text);
      if (!r.ok) return c.tg.send(chat, `Couldn't parse:\n${esc(r.bad.join("\n"))}\nFormat: <code>Wed 19:00 | Level | Coach | Place | 4</code>`);
      return c.tg.send(chat, `Template saved:\n<code>${esc(r.text!)}</code>`);
    }
    case "/week": {
      const base = args[0] ? (parseLocal(`${args[0]} 12:00`, c.tz) ?? dayStart(args[0], c.tz)) : Date.now();
      const n = Math.min(Math.max(Number(args[1] || 1) || 1, 1), c.cfg.maxWeeks);
      if (!base) return c.tg.send(chat, "Usage: /week 14.12 [number of weeks]");
      const out = await opCreateWeeks(c, base, n);
      return c.tg.send(chat, `Sessions:\n${esc(out.join("\n"))}\n\nNow post them in the group: /post`);
    }
    case "/sessions": {
      const rows = (
        await c.db
          .prepare(
            `SELECT s.*, (SELECT COUNT(*) FROM bookings b WHERE b.session_id=s.id AND b.status='active') AS n
             FROM sessions s WHERE s.starts_at > ? ORDER BY s.starts_at LIMIT 60`,
          )
          .bind(Date.now() - 12 * HOUR)
          .all<Session & { n: number }>()
      ).results;
      if (!rows.length) return c.tg.send(chat, "No upcoming sessions. Create them with /week or /add");
      return c.tg.send(
        chat,
        rows.map((s) => `#${s.id} ${esc(describe(c, s))} — ${s.status === "cancelled" ? "CANCELLED" : `${s.n} signed up / ${s.capacity} spots`}`).join("\n"),
      );
    }
    case "/list": {
      const v = await adminList(c, Number(args[0]));
      return c.tg.send(chat, v.text, v.kb.length && isPrivate ? v.kb : undefined);
    }
    case "/cap": {
      const sid = Number(args[0]);
      const n = Number(args[1]);
      if (!sid || !(n >= 1)) return c.tg.send(chat, "Usage: /cap ID N");
      return c.tg.send(chat, (await opSetCap(c, sid, n)) ? `Spots for #${sid}: ${n}.` : "Session not found.");
    }
    case "/edit": {
      // /edit 12 | 17.12 18:00 | Level | Coach | Place | 4   — пустое поле или «-» = не менять
      const m = text.match(/^\/edit(?:@\w+)?\s+(\d+)\s*\|(.*)$/is);
      if (!m) return c.tg.send(chat, "Usage:\n<code>/edit ID | 17.12 18:00 | Level | Coach | Place | Spots</code>\nLeave a field empty or put - to keep it.");
      const [when, level, coach, place, cap] = m[2].split("|").map((x) => x.trim());
      const keep = (v?: string) => v === undefined || v === "" || v === "-";
      const e: SessionEdit = {};
      if (!keep(when)) {
        const ms = parseLocal(when, c.tz);
        if (!ms) return c.tg.send(chat, "Couldn't read the date/time. Example: 17.12 18:00");
        e.when = ms;
      }
      if (!keep(level)) e.level = level;
      if (!keep(coach)) e.coach = coach;
      if (!keep(place)) e.location = place;
      if (!keep(cap)) e.capacity = Number(cap);
      const r = await opEditSession(c, Number(m[1]), e);
      return c.tg.send(chat, esc(r.msg));
    }
    case "/cancelsession": {
      const n = await opCancelSession(c, Number(args[0]));
      if (n === null) return c.tg.send(chat, "Session not found.");
      return c.tg.send(chat, `Cancelled #${args[0]}. Notified ${n} people (those who have started the bot).`);
    }
    case "/people": {
      if ((args[0] || "").toLowerCase() === "check") {
        // Живая проверка: что Telegram сейчас отдаёт боту по каждому участнику (статус и тег в группе клуба).
        // Нужна, чтобы убедиться, что бот видит теги, — например, после смены его прав в группе.
        const gid = await groupId(c);
        if (!gid) return c.tg.send(chat, "The club group isn't known yet: send /post in it first.");
        const me = await c.tg.call<any>("getMe", {});
        const self = me.ok ? await c.tg.call<any>("getChatMember", { chat_id: gid, user_id: me.result.id }) : null;
        // бесплатный Cloudflare даёт 50 запросов (к Telegram и к базе) на одно срабатывание — проверяем не больше 40 человек
        const all = (await c.db.prepare(`SELECT id, name FROM users ORDER BY name`).all<{ id: number; name: string }>()).results;
        const users = all.slice(0, 40);
        const lines: string[] = [];
        for (const u of users) {
          const r = await c.tg.call<any>("getChatMember", { chat_id: gid, user_id: u.id });
          if (!r.ok) {
            lines.push(`❌ ${esc(u.name)} — ${esc(r.description || "error")}`);
            continue;
          }
          const m = r.result;
          const tag = m.tag ?? m.custom_title ?? null;
          lines.push(`${classifyTag(c, tag) === "family" ? "◻️" : "⭐️"} ${esc(u.name)} — ${esc(m.status)}${tag ? `, tag: <b>${esc(tag)}</b>` : ", no tag"}`);
        }
        return c.tg.send(
          chat,
          `Bot in the group: <b>${esc(self?.result?.status || "unknown")}</b>\n\n${lines.join("\n") || "Nobody yet."}` +
            (all.length > users.length ? `\n\n…and ${all.length - users.length} more (checked the first ${users.length}).` : ""),
        );
      }
      const rows = (await c.db.prepare(`SELECT * FROM users ORDER BY kind, name`).all<{ id: number; name: string; username: string | null; kind: string | null; tag: string | null }>()).results;
      if (!rows.length) return c.tg.send(chat, "Nobody yet.");
      return c.tg.send(
        chat,
        rows.map((r) => `${r.kind === "family" ? "◻️" : r.kind === "employee" ? "⭐️" : "❔"} ${esc(r.name)}${r.username ? ` @${esc(r.username)}` : ""}${r.tag ? ` · tag: ${esc(r.tag)}` : ""} · <code>${r.id}</code>`).join("\n") +
          `\n\n⭐️ ${esc(c.cfg.prio)} · ◻️ ${esc(c.cfg.other)}\nThe group comes from the member tag in the club group: ${esc(c.cfg.otherTags.split(",").map((x) => x.trim()).filter(Boolean).join(", ") || "—")} = ${esc(c.cfg.other)}, any other or no tag = ${esc(c.cfg.prio)}. To change it, change the tag in the group.`,
      );
    }
    case "/kind": {
      const target = args[0] || "";
      const kind = (args[1] || "").toLowerCase();
      const k = kind === "priority" || kind === "employee" ? "employee" : kind === "other" || kind === "family" ? "family" : null;
      if (!target || !k) return c.tg.send(chat, "Usage: /kind ID|@username priority|other");
      const user = target.startsWith("@")
        ? await c.db.prepare(`SELECT id, name FROM users WHERE lower(username)=lower(?)`).bind(target.slice(1)).first<{ id: number; name: string }>()
        : await c.db.prepare(`SELECT id, name FROM users WHERE id=?`).bind(Number(target)).first<{ id: number; name: string }>();
      if (!user) return c.tg.send(chat, "User not found. They need to use the bot at least once (see /people).");
      await opSetKind(c, user.id, k);
      return c.tg.send(chat, `${esc(user.name)} → ${esc(k === "employee" ? c.cfg.prio : c.cfg.other)}.`);
    }
    case "/post": {
      if (isPrivate) return c.tg.send(chat, "Send /post in the club group (the bot must be a member).");
      await rememberGroup(c, chat);
      // /post — ближайший месяц; /post jan или /post 2027-01 — этот месяц; /post 1.12 15.12 — свой период
      let from: number, to: number | null, title: string;
      const d1 = args[0] ? dayStart(args[0], c.tz) : null;
      const d2 = args[1] ? dayStart(args[1], c.tz) : null;
      const mr = await monthRange(c, args[0]);
      if (args[0] && mr.matched) {
        [from, to] = [mr.from, mr.to];
        title = args.slice(1).join(" ") || monthTitle(c.cfg.postTitle, mr.name);
      } else if (d1 !== null) {
        from = d1;
        to = d2 !== null ? d2 + 24 * HOUR : null; // включительно
        title = args.slice(d2 !== null ? 2 : 1).join(" ") || c.cfg.postTitle;
      } else {
        [from, to] = [mr.from, mr.to];
        title = args.join(" ") || monthTitle(c.cfg.postTitle, mr.name);
      }
      if ((await opPublish(c, chat, title, from, to)) && c.cfg.postDeleteCommand) {
        await c.tg.call("deleteMessage", { chat_id: chat, message_id: msg.message_id }); // если у бота есть права
      }
      return;
    }
    case "/preview": {
      // Примерка вида поста: /preview lights | dots | table | list — пост на ближайший месяц в этом стиле,
      // без закрепления и без обновлений (бот его не запоминает). Чтобы сравнить стили и выбрать POST_STYLE.
      if (isPrivate) return c.tg.send(chat, "Send /preview in the club group.");
      const style = (args[0] || c.cfg.postStyle).toLowerCase();
      if (style === "buttons") {
        // диагностика: какие виды кнопок клиент показывает под сообщением бота в группе
        const bot = await c.bot();
        await c.tg.send(chat, "Button test: which rows do you see?", [
          [{ text: "1 · t.me startapp link", url: `https://t.me/${bot}?startapp=s` }],
          [{ text: "2 · t.me bot link", url: `https://t.me/${bot}` }],
          [{ text: "3 · website link", url: "https://telegram.org" }],
          [{ text: "4 · callback", callback_data: "my" }],
        ]);
        await c.tg.call("deleteMessage", { chat_id: chat, message_id: msg.message_id });
        return;
      }
      const mr = await monthRange(c);
      const { text, kb, rich } = await boardContent(c, { title: `${monthTitle(c.cfg.postTitle, mr.name)} · preview: ${style}`, from_ms: mr.from, to_ms: mr.to }, style);
      // plain — тот же пост обычным сообщением (без rich), чтобы сравнить, где клиенты показывают кнопки
      const r = rich && style !== "plain" ? await c.tg.sendRich(chat, rich, kb) : await c.tg.send(chat, text, kb);
      if (!r.ok) await c.tg.send(chat, `Preview failed: ${esc(r.description || "unknown error")}`);
      await c.tg.call("deleteMessage", { chat_id: chat, message_id: msg.message_id });
      return;
    }
    case "/refresh":
      await setSetting(c, "boards_dirty_at", String(Date.now()));
      await setSetting(c, "boards_edit_at", "0");
      await flushBoards(c);
      return c.tg.send(chat, "Refreshed.");
    case "/export":
      await opExport(c, chat);
      return;
  }
}

// ───────────────────────── напоминания (cron) ─────────────────────────

const OUTBOX_SQL = `CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, text TEXT NOT NULL, kb TEXT, created_at INTEGER NOT NULL)`;

/** Отправить отложенные личные сообщения (порцией, в пределах лимита запросов) */
async function drainOutbox(c: Ctx) {
  let rows: { id: number; user_id: number; text: string; kb: string | null }[] = [];
  try {
    rows = (
      await c.db
        .prepare(`SELECT o.id, o.user_id, o.text, o.kb, u.dm_ok FROM outbox o LEFT JOIN users u ON u.id=o.user_id ORDER BY o.id LIMIT 30`)
        .all<any>()
    ).results;
  } catch {
    return; // таблицы ещё нет — значит, и отправлять нечего
  }
  const sent: number[] = [];
  for (const m of rows as any[]) {
    if (!c.room(20)) break; // остальное в cron — до ~18 запросов
    if (m.dm_ok) await c.tg.send(m.user_id, m.text, m.kb ? JSON.parse(m.kb) : undefined, isQuiet(c) ? { disable_notification: true } : {});
    sent.push(m.id);
  }
  if (sent.length) await c.db.prepare(`DELETE FROM outbox WHERE id IN (${sent.join(",")})`).run();
}

export async function cron(c: Ctx) {
  const now = Date.now();
  await drainOutbox(c);
  const hours = Number(c.env.REMIND_HOURS ?? 3) || 0;
  if (hours > 0) {
    // кандидаты на ближайшие сутки; кому пора — решает remindAt (ночные напоминания переносятся на вечер)
    const candidates = (
      await c.db
        .prepare(
          `SELECT b.id AS bid, b.user_id AS uid, b.state AS bstate, s.* FROM bookings b JOIN sessions s ON s.id=b.session_id
           WHERE b.status='active' AND (b.state='in' OR (?3 = 1 AND b.state='reserve')) AND b.reminded=0
             AND s.status='open' AND s.starts_at > ?1 AND s.starts_at <= ?2
           ORDER BY s.starts_at LIMIT 200`,
        )
        .bind(now, now + (hours + 14) * HOUR, c.cfg.remindBench ? 1 : 0)
        .all<Session & { bid: number; uid: number; bstate: string }>()
    ).results;
    const due = candidates.filter((r) => remindAt(c, r.starts_at, hours) <= now).slice(0, c.cfg.remindBatch);
    if (due.length) {
      const ids = [...new Set(due.map((r) => Number(r.uid)))].join(",");
      for (const u of (await c.db.prepare(`SELECT * FROM users WHERE id IN (${ids})`).all<User>()).results) c.users.set(u.id, u);
    }
    for (const r of due) {
      if (!c.room(24)) break; // остальное — в следующий запуск
      await c.db.prepare(`UPDATE bookings SET reminded=1 WHERE id=?`).bind(r.bid).run();
      const when = localDate(r.starts_at, c.tz) === localDate(now, c.tz) ? "today" : "tomorrow";
      const where = `${esc(whatOf(r))}${r.location ? `, ${esc(r.location)}` : ""}`;
      await dm(
        c,
        r.uid,
        r.bstate === "reserve"
          ? `⏰ <b>You're on the bench for ${when} at ${esc(timeOf(c, r))}</b>\n${where}\n\nIf a spot opens, you'll move in automatically and get a message. Not coming anyway? Leave the bench.`
          : `⏰ <b>You're playing ${when} at ${esc(timeOf(c, r))}</b>\n${where}\n\nCan't make it? Cancel so the next person on the bench gets your spot.`,
        await sessionKb(c, r.bid, r.bstate === "reserve"),
      );
    }
  }
  // Сверяем участников с группой порциями: каждый запрос к Telegram — «внешний подзапрос»,
  // а на бесплатном Cloudflare их не больше 50 за запуск. Сначала те, кого давно не проверяли.
  const people = (
    await c.db
      .prepare(
        `SELECT DISTINCT u.* FROM bookings b JOIN sessions s ON s.id=b.session_id JOIN users u ON u.id=b.user_id
         WHERE b.status='active' AND s.status='open' AND s.starts_at > ? AND (u.synced_at IS NULL OR u.synced_at < ?)
         ORDER BY u.synced_at IS NOT NULL, u.synced_at LIMIT ?`,
      )
      .bind(now, now - HOUR, c.cfg.syncBatch)
      .all<User>()
  ).results;
  for (const p of people) c.users.set(p.id, p);
  // недели, где у кого-то поменялась группа или кто-то вышел из группы клуба, — пересчитать составы.
  // Если в прошлый запуск на пересчёт не хватило запросов, недели ждут в settings.pending_weeks.
  const pending = new Set<string>(JSON.parse((await getSetting(c, "pending_weeks")) || "[]"));
  for (const p of people) {
    if (!c.room(24)) break; // запас на пересчёт и правку поста; остальных сверим в следующий запуск
    const m = await syncMember(c, p.id, 0, true);
    if (!m.changed && m.member) continue;
    if (!m.member) {
      const gone = (
        await c.db
          .prepare(
            `UPDATE bookings SET status='cancelled', updated_at=?1 WHERE user_id=?2 AND status='active'
             AND session_id IN (SELECT id FROM sessions WHERE starts_at > ?1) RETURNING session_id`,
          )
          .bind(now, p.id)
          .all<{ session_id: number }>()
      ).results;
      for (const g of gone) c.logEvent({ sid: g.session_id, uid: p.id, kind: "left" });
    } else c.why = "group changed";
    const weeks = (
      await c.db
        .prepare(`SELECT DISTINCT s.week FROM bookings b JOIN sessions s ON s.id=b.session_id WHERE b.user_id=? AND s.starts_at > ?`)
        .bind(p.id, now)
        .all<{ week: string }>()
    ).results;
    for (const w of weeks) pending.add(w.week);
  }
  await flushSynced(c);
  if (pending.size) {
    const done: string[] = [];
    for (const w of pending) {
      if (!c.room(20)) break; // пересчёт недели — 3 запроса плюс сообщения, и ещё правка поста
      const before = c.used;
      await recomputeWeek(c, w);
      console.log(`cron: recompute ${w} took ${c.used - before} requests`);
      done.push(w);
    }
    for (const w of done) pending.delete(w);
    await setSetting(c, "pending_weeks", JSON.stringify([...pending]));
    if (done.length) await refreshBoards(c);
  }
  await c.flushEvents(); // вытеснения и выходы из группы — в историю (запрос только если что-то было)

  // история сессий: храним 90 дней, чистим раз в сутки
  const d = new Date(now);
  if (d.getUTCHours() === 3 && d.getUTCMinutes() < 5 && c.room(12)) {
    await c.db.prepare(`DELETE FROM events WHERE at < ?`).bind(now - 90 * 24 * HOUR).run().catch(() => null);
  }

  // подстраховка: если правка списков в группе не успела выполниться — делаем сейчас
  if (c.room(9)) await flushBoards(c);

  // сессии, начавшиеся за последние 20 минут, — убираем их кнопки из списка в группе
  const started = await c.db
    .prepare(`SELECT COUNT(*) AS n FROM sessions WHERE starts_at <= ? AND starts_at > ?`)
    .bind(now, now - 20 * 60_000)
    .first<{ n: number }>();
  if (started?.n) await refreshBoards(c);
}

// ───────────────────────── entry ─────────────────────────


/** Обработать одно обновление Telegram (вебхук Worker'а или обработчик Telegram Serverless) */
export async function handleUpdate(c: Ctx, update: any) {
  c.dmReserve = 12;
  try {
    if (update.callback_query) {
      const cb = update.callback_query;
      const data: string = cb.data || "";
      if (data.startsWith("b:")) await onGroupTap(c, cb, Number(data.slice(2)));
      else if (/^o[a-z]*(:|$)/.test(data) && cb.message?.chat?.type !== "private") await onOverlayAction(c, cb, data);
      else if (/^g[a-z]*(:|$)/.test(data) && cb.message?.chat?.type !== "private") await onGroupAction(c, cb, data);
      else if (cb.message?.chat?.type === "private") await onPrivateCallback(c, cb, data);
      else await c.tg.answer(cb.id);
    } else if (update.message) {
      await onMessage(c, update.message);
    }
  } catch (e: any) {
    console.log("update error", e?.stack || e);
  }
}

/** Разовая настройка: таблицы базы, адрес мини-аппа, кнопка меню, команды и описание бота (вебхук — отдельно) */
export async function setupBot(c: Ctx, appUrl: string) {
  // таблицы базы (если их ещё нет) — отдельный db:init не нужен
  const stmts = String(SCHEMA).replace(/--[^\n]*/g, "").split(";").map((x) => x.trim()).filter(Boolean);
  await c.db.batch(stmts.map((x) => c.db.prepare(x)));
  await setSetting(c, "app_url", appUrl);
  const menu = await c.tg.call("setChatMenuButton", { menu_button: { type: "web_app", text: "Open app", web_app: { url: appUrl } } });
  const cmds = await c.tg.call("setMyCommands", {
    commands: [
      { command: "my", description: "Your sessions: cancel or move" },
      { command: "help", description: "How it works" },
    ],
  });
  const desc = await c.tg.call("setMyDescription", {
    description:
      `Sign-ups for ${c.cfg.club} training sessions.\n\n` +
      "Press Start, then pick a session in the club group or in the app. I'll tell you if your spot changes and remind you before each session.",
  });
  const short = await c.tg.call("setMyShortDescription", { short_description: `Sign-ups for ${c.cfg.club} sessions`.slice(0, 120) });
  return { commands: cmds, menu, description: desc, short_description: short, app: appUrl, bot: await c.bot(true) };
}

export default {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(req.url);
    const c = new Ctx(env, ctx);

    if (url.pathname === "/webhook" && req.method === "POST") {
      if (req.headers.get("x-telegram-bot-api-secret-token") !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      const update: any = await req.json();
      await handleUpdate(c, update);
      return new Response("ok");
    }

    // Разовая настройка вебхука: открыть https://<worker>/setup?secret=<WEBHOOK_SECRET>
    if (url.pathname === "/setup") {
      if (url.searchParams.get("secret") !== env.WEBHOOK_SECRET) return new Response("forbidden", { status: 403 });
      const hook = await c.tg.call("setWebhook", {
        url: `${url.origin}/webhook`,
        secret_token: env.WEBHOOK_SECRET,
        allowed_updates: ["message", "callback_query"],
        drop_pending_updates: true,
      });
      return Response.json({ webhook: hook, ...(await setupBot(c, `${url.origin}${APP_PATH}`)) });
    }

    if (url.pathname === APP_PATH || url.pathname.startsWith("/api/")) return handleApi(c, req, url);

    return new Response("Tennis booking bot is running");
  },

  async scheduled(_e: ScheduledController, env: Env, ctx: ExecutionContext) {
    const c = new Ctx(env, ctx);
    ctx.waitUntil(cron(c).finally(() => console.log(`cron: ${c.used} of ${c.limit} requests used`)));
  },
};
