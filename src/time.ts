// Работа со временем в часовом поясе клуба (TIMEZONE в wrangler.toml)

const DAY = 86_400_000;

function parts(ms: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const p: Record<string, number> = {};
  for (const x of f.formatToParts(new Date(ms))) {
    if (x.type !== "literal") p[x.type] = Number(x.value);
  }
  return p as { year: number; month: number; day: number; hour: number; minute: number; second: number };
}

function offset(ms: number, tz: string): number {
  const p = parts(ms, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(ms / 1000) * 1000;
}

/** Локальная дата/время клуба → мс UTC */
export function localToUtc(y: number, m: number, d: number, hh: number, mm: number, tz: string): number {
  const guess = Date.UTC(y, m - 1, d, hh, mm);
  let ms = guess - offset(guess, tz);
  ms = guess - offset(ms, tz); // поправка на переход на летнее/зимнее время
  return ms;
}

/** Понедельник недели (локально), формат YYYY-MM-DD */
/** Первый день недели (локальная дата YYYY-MM-DD). start — день начала недели: 0 = вс, 1 = пн, … 6 = сб */
export function weekKey(ms: number, tz: string, start = 1): string {
  const p = parts(ms, tz);
  const day = Date.UTC(p.year, p.month - 1, p.day);
  const dow = new Date(day).getUTCDay(); // 0 = вс
  const first = day - ((dow - start + 7) % 7) * DAY;
  return new Date(first).toISOString().slice(0, 10);
}

/** «2 Dec (Wed) 19:00» */
export function fmt(ms: number, tz: string): string {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz,
    day: "numeric",
    month: "short",
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return `${p.day} ${p.month} (${p.weekday}) ${p.hour}:${p.minute}`;
}

/** Короткий вариант для кнопок: «2 Dec Wed 19:00» */
export function fmtShort(ms: number, tz: string): string {
  return fmt(ms, tz).replace(/[()]/g, "");
}

/**
 * Разбирает «2026-12-17 18:00», «17.12 18:00», «17.12.2026 18:00», «17/12 18:00».
 * Если год не указан — ближайшая такая дата (не раньше чем 30 дней назад).
 */
export function parseLocal(s: string, tz: string, now = Date.now()): number | null {
  s = s.trim();
  let y: number, m: number, d: number, hh: number, mm: number;
  let r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})[ T]+(\d{1,2})[:.](\d{2})$/);
  if (r) {
    [y, m, d, hh, mm] = r.slice(1).map(Number) as [number, number, number, number, number];
  } else {
    r = s.match(/^(\d{1,2})[./](\d{1,2})(?:[./](\d{2,4}))?\s+(\d{1,2})[:.](\d{2})$/);
    if (!r) return null;
    d = Number(r[1]);
    m = Number(r[2]);
    hh = Number(r[4]);
    mm = Number(r[5]);
    if (r[3]) {
      y = Number(r[3]);
      if (y < 100) y += 2000;
    } else {
      y = parts(now, tz).year;
      if (localToUtc(y, m, d, hh, mm, tz) < now - 30 * DAY) y += 1;
    }
  }
  if (m < 1 || m > 12 || d < 1 || d > 31 || hh > 23 || mm > 59) return null;
  const ms = localToUtc(y, m, d, hh, mm, tz);
  const back = parts(ms, tz);
  if (back.day !== d || back.month !== m) return null; // 31.02 и т. п.
  return ms;
}

/** Начало недели (YYYY-MM-DD) + день недели (0 = пн … 6 = вс) + время → мс UTC. start — как в weekKey */
export function weekdayTime(weekStart: string, dayIdx: number, hh: number, mm: number, tz: string, start = 1): number {
  const [y, m, d] = weekStart.split("-").map(Number);
  const offset = (dayIdx - ((start + 6) % 7) + 7) % 7;
  const dt = new Date(Date.UTC(y, m - 1, d) + offset * DAY);
  return localToUtc(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate(), hh, mm, tz);
}

export const WEEKDAYS = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"];

/** Начало локального дня (YYYY-MM-DD) → мс UTC */
export function dayStart(iso: string, tz: string): number | null {
  const r = iso.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!r) return null;
  return localToUtc(Number(r[1]), Number(r[2]), Number(r[3]), 0, 0, tz);
}

/** Для мини-аппа: «Wed 6 Jan», «19:00», «2027-01-06» */
export function fmtParts(ms: number, tz: string) {
  const f = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz, year: "numeric", day: "numeric", month: "short", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
  });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  const iso = new Date(ms + offset(ms, tz)).toISOString().slice(0, 10);
  return { day: `${p.weekday} ${p.day} ${p.month}`, time: `${p.hour}:${p.minute}`, date: iso };
}

/** Час по местному времени клуба */
export function localHour(ms: number, tz: string): number {
  return parts(ms, tz).hour;
}

/** Местная дата (YYYY-MM-DD) */
export function localDate(ms: number, tz: string): string {
  const p = parts(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/** Тот же местный день (± dayOffset) в hh:mm → мс UTC */
export function atLocal(ms: number, tz: string, dayOffset: number, hh: number, mm: number): number {
  const p = parts(ms, tz);
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day) + dayOffset * DAY);
  return localToUtc(d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate(), hh, mm, tz);
}

/** Для кнопок: «Thu 7 Jan 18:00» */
export function fmtButton(ms: number, tz: string): string {
  const f = new Intl.DateTimeFormat("en-GB", { timeZone: tz, day: "numeric", month: "short", weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return `${p.weekday} ${p.day} ${p.month} ${p.hour}:${p.minute}`;
}
