// API мини-аппа (Telegram Web App) + отдача страницы и аватарок.
// Кто открыл мини-апп, Telegram подписывает в initData — проверяем подпись токеном бота.

import APP_HTML from "./app.html";
import FONT_600 from "./fonts/barlow-condensed-latin-600-normal.woff2";
import FONT_700 from "./fonts/barlow-condensed-latin-700-normal.woff2";
import { fmtParts, parseLocal, dayStart, weekKey } from "./time";
import {
  Ctx,
  HOUR,
  priorityNote,
  notMember,
  type Session,
  type TgUser,
  computeWeek,
  signUp,
  doMove,
  getUser,
  syncMember,
  upsertUser,
  weekSignup,
  getSession,
  getTemplate,
  parseTemplateLine,
  groupId,
  opCancel,
  opCreateWeeks,
  opSetTemplate,
  opAddLines,
  opSetCap,
  opCancelSession,
  opRemove,
  opPublish,
  monthRange, monthTitle,
  SYNC_FRESH,
  opExport,
  opEditSession,
} from "./bot";

export const APP_PATH = "/app";

const enc = new TextEncoder();

async function hmac(key: ArrayBuffer | Uint8Array, data: string) {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}
const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

/** Проверка initData по документации Telegram: secret = HMAC("WebAppData", token) */
export async function verifyInitData(initData: string, token: string, maxAgeSec = 7 * 24 * 3600) {
  if (!initData) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get("hash");
  if (!hash) return null;
  params.delete("hash");
  const check = [...params.entries()]
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
  const secret = await hmac(enc.encode("WebAppData"), token);
  if (hex(await hmac(secret, check)) !== hash) return null;
  const authDate = Number(params.get("auth_date") || 0);
  if (!authDate || Date.now() / 1000 - authDate > maxAgeSec) return null;
  try {
    return JSON.parse(params.get("user") || "null") as (TgUser & { allows_write_to_pm?: boolean }) | null;
  } catch {
    return null;
  }
}

/** Подпись ссылки на аватарку, чтобы по адресу нельзя было перебирать чужие фото */
async function photoToken(c: Ctx, uid: number) {
  return hex(await hmac(enc.encode(c.env.WEBHOOK_SECRET), `photo:${uid}`)).slice(0, 16);
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

// ───────────────────────── состояние для экрана ─────────────────────────

async function buildState(c: Ctx, uid: number, member: boolean) {
  const now = Date.now();
  const me = await getUser(c, uid);
  const isAdmin = c.isAdmin(uid);
  const sessions = (
    await c.db
      .prepare(`SELECT * FROM sessions WHERE starts_at > ? AND starts_at < ? ORDER BY starts_at, id`)
      .bind(now - 3 * HOUR, now + c.cfg.appWeeks * 7 * 24 * HOUR)
      .all<Session>()
  ).results;

  const weeks = new Map<string, Awaited<ReturnType<typeof computeWeek>>>();
  for (const s of sessions) if (!weeks.has(s.week)) weeks.set(s.week, await computeWeek(c, s.week));

  // история сессий одним запросом (таблицы может ещё не быть — тогда истории просто нет)
  const hist = new Map<number, unknown[]>();
  if (sessions.length) {
    const rows = await c.db
      .prepare(
        `SELECT e.session_id AS sid, e.user_id AS uid, e.kind, e.by_id AS by, e.info, e.at, u.name, b.name AS byName
         FROM events e LEFT JOIN users u ON u.id=e.user_id LEFT JOIN users b ON b.id=e.by_id
         WHERE e.session_id IN (${sessions.map((s) => s.id).join(",")}) ORDER BY e.at, e.id LIMIT 1000`,
      )
      .all<{ sid: number; uid: number | null; kind: string; by: number | null; info: string | null; at: number; name: string | null; byName: string | null }>()
      .catch(() => ({ results: [] as any[] }));
    for (const r of rows.results) {
      const t = fmtParts(r.at, c.tz);
      let info: Record<string, unknown> = {};
      try {
        info = r.info ? JSON.parse(r.info) : {};
      } catch {}
      if (!hist.has(r.sid)) hist.set(r.sid, []);
      hist.get(r.sid)!.push({
        when: `${t.day.split(" ").slice(1).join(" ")} ${t.time}`,
        kind: r.kind,
        uid: r.uid,
        name: r.name,
        by: r.by,
        byName: r.byName,
        ...info,
      });
    }
  }

  const tokens = new Map<number, string>(); // один человек встречается во многих сессиях — считаем подпись один раз
  const photo = async (id: number) => {
    if (c.env.PHOTOS === "0") return ""; // без аватарок (нет токена бота для скачивания фото) — в приложении будут инициалы
    if (!tokens.has(id)) tokens.set(id, await photoToken(c, id));
    return `/api/photo?u=${id}&t=${tokens.get(id)}`;
  };
  const out = [];
  for (const s of sessions) {
    const entries = weeks.get(s.week)?.sessions.get(s.id)?.entries ?? [];
    const person = async (e: (typeof entries)[number]) => {
      const t = fmtParts(e.at, c.tz);
      return {
        uid: e.uid,
        name: e.name,
        photo: await photo(e.uid),
        // когда записался («2 Dec 14:50») и метка второй группы (тег из группы, например «Spouse») —
        // по ней видно, почему человек стоит ниже тех, кто записался позже
        when: `${t.day.split(" ").slice(1).join(" ")} ${t.time}`,
        // тег и группа уже есть в записи (computeWeek берёт их из users одним запросом)
        tag: e.tag,
        ...(isAdmin ? { bid: e.bid, family: e.kind === "family" } : {}),
      };
    };
    const mine = entries.find((e) => e.uid === uid);
    // Попадёт ли этот человек в состав, если запишется сейчас: есть свободное место,
    // или (до фиксации состава) он из приоритетной группы, а в составе есть кто-то из второй.
    const inList = entries.filter((e) => e.state === "in");
    const locked = s.starts_at - now <= c.lock;
    const wouldPlay =
      !mine &&
      (inList.length < s.capacity ||
        (!locked && me?.kind !== "family" && inList.some((e) => e.kind === "family" && e.uid !== uid)));
    const bumps = !mine && inList.length >= s.capacity && wouldPlay;
    const p = fmtParts(s.starts_at, c.tz);
    out.push({
      id: s.id,
      start: s.starts_at,
      week: s.week,
      day: p.day,
      time: p.time,
      date: p.date,
      level: s.level,
      coach: s.coach,
      location: s.location,
      capacity: s.capacity,
      cancelled: s.status === "cancelled",
      past: s.starts_at <= now,
      locked,
      in: await Promise.all(entries.filter((e) => e.state === "in").map(person)),
      reserve: await Promise.all(entries.filter((e) => e.state === "reserve").map(person)),
      mine: mine ? { bid: mine.bid, state: mine.state, pos: mine.pos } : null,
      wouldPlay,
      bumps,
      history: hist.get(s.id) ?? [],
    });
  }

  const state: Record<string, unknown> = {
    me: {
      id: uid,
      name: me?.name,
      kind: me?.kind ?? null,
      isAdmin,
      member,
      dmOk: !!me?.dm_ok,
      photo: await photo(uid),
    },
    rules: { priority: priorityNote(c), lockHours: c.lock / HOUR, maxPerWeek: c.cfg.maxPerWeek },
    club: {
      name: c.cfg.club,
      prio: c.cfg.prio,
      prioPlural: c.cfg.prioPlural,
      other: c.cfg.other,
      otherTags: c.cfg.otherTags.split(",").map((x) => x.trim()).filter(Boolean),
      defaultCap: c.defaultCap,
      maxWeeks: c.cfg.maxWeeks,
      defaultWeeks: Math.min(c.cfg.defaultWeeks, c.cfg.maxWeeks),
      postTitle: c.cfg.postTitle,
      colorCourt: c.cfg.colorCourt,
      colorMark: c.cfg.colorMark,
    },
    sessions: out,
    // недели считаются в часовом поясе клуба и с его днём начала недели (WEEK_START)
    weeks: {
      current: weekKey(now, c.tz, c.cfg.weekStart),
      next: weekKey(now + 7 * 24 * HOUR, c.tz, c.cfg.weekStart),
    },
  };

  if (isAdmin) {
    const users = (
      await c.db.prepare(`SELECT id, name, username, tag, kind FROM users ORDER BY kind DESC, name`).all<{ id: number; name: string; username: string | null; tag: string | null; kind: string | null }>()
    ).results;
    const tpl = await getTemplate(c);
    const firstLine = tpl.split("\n").map((l) => parseTemplateLine(l, c.defaultCap)).find(Boolean);
    state.admin = {
      template: tpl,
      // умолчание для разовой сессии — время первой строки шаблона
      defaultTime: firstLine ? `${String(firstLine.hh).padStart(2, "0")}:${String(firstLine.mm).padStart(2, "0")}` : "19:00",
      groupKnown: !!(await groupId(c)),
      people: await Promise.all(users.map(async (u) => ({ ...u, photo: await photo(u.id) }))),
    };
  }
  return state;
}

// ───────────────────────── аватарки ─────────────────────────

async function servePhoto(c: Ctx, req: Request, url: URL) {
  const uid = Number(url.searchParams.get("u"));
  if (!uid || url.searchParams.get("t") !== (await photoToken(c, uid))) return new Response("forbidden", { status: 403 });
  const cache = (globalThis as any).caches?.default as Cache | undefined;
  const hit = cache ? await cache.match(req) : undefined;
  if (hit) return hit;

  const base = c.env.TG_API || "https://api.telegram.org";
  const photos = await c.tg.call<{ photos: { file_id: string; width: number }[][] }>("getUserProfilePhotos", { user_id: uid, limit: 1 });
  const sizes = photos.result?.photos?.[0];
  let res: Response;
  if (!sizes?.length) {
    res = new Response("no photo", { status: 404, headers: { "cache-control": "public, max-age=21600" } });
  } else {
    const size = sizes.find((x) => x.width >= 160) ?? sizes[sizes.length - 1];
    const file = await c.tg.call<{ file_path: string }>("getFile", { file_id: size.file_id });
    const img = file.result?.file_path ? await fetch(`${base}/file/bot${c.env.BOT_TOKEN}/${file.result.file_path}`) : null;
    res = img?.ok
      ? new Response(img.body, { headers: { "content-type": img.headers.get("content-type") || "image/jpeg", "cache-control": "public, max-age=86400" } })
      : new Response("no photo", { status: 404, headers: { "cache-control": "public, max-age=3600" } });
  }
  if (cache) await cache.put(req, res.clone()).catch(() => {});
  return res;
}

// ───────────────────────── маршруты ─────────────────────────

export async function handleApi(c: Ctx, req: Request, url: URL): Promise<Response> {
  if (url.pathname === APP_PATH) {
    return new Response(APP_HTML, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" } });
  }
  if (url.pathname === "/api/photo") return servePhoto(c, req, url);
  if (url.pathname === "/api/font-600.woff2" || url.pathname === "/api/font-700.woff2") {
    return new Response(url.pathname.includes("600") ? FONT_600 : FONT_700, {
      headers: { "content-type": "font/woff2", "cache-control": "public, max-age=31536000, immutable" },
    });
  }

  const tgUser = await verifyInitData(req.headers.get("x-init-data") || "", c.env.BOT_TOKEN, c.cfg.authMaxAge);
  if (!tgUser) return json({ error: "unauthorized" }, 401);
  const body: any = req.method === "POST" ? await req.json().catch(() => ({})) : {};
  const r = await apiRoute(c, tgUser, url.pathname.slice("/api/".length), body);
  return json(r.data, r.status);
}

/**
 * Запросы мини-аппа после проверки initData: Worker проверяет подпись сам (handleApi),
 * Telegram Serverless — платформа, до вызова эндпоинта.
 */
export async function apiRoute(c: Ctx, tgUser: any, route: string, body: any): Promise<{ status: number; data: any }> {
  const json = (data: unknown, status = 200) => ({ status, data });
  const uid = tgUser.id;
  c.dmReserve = 22; // после действия ещё строим экран мини-аппа
  await upsertUser(c, tgUser, !!tgUser.allows_write_to_pm);

  const isAdmin = c.isAdmin(uid);
  const { member } = await syncMember(c, uid, SYNC_FRESH);
  const reply = async (ok: boolean, msg: string, extra: Record<string, unknown> = {}) => {
    await c.flushEvents(); // чтобы только что сделанное сразу было в истории
    return json({ ok, msg, ...extra, state: await buildState(c, uid, member) });
  };

  if (!member && !isAdmin && route !== "state") return reply(false, notMember(c));

  switch (route) {
    case "state":
      return json({ state: await buildState(c, uid, member) });

    case "dm-ok":
      await c.db.prepare(`UPDATE users SET dm_ok=1 WHERE id=?`).bind(uid).run();
      return json({ ok: true });

    case "kind": {
      // только если статус не удалось взять из тега в группе
      const me = await getUser(c, uid);
      if (!me?.kind && ["employee", "family"].includes(body.kind)) {
        await c.db.prepare(`UPDATE users SET kind=? WHERE id=?`).bind(body.kind, uid).run();
      }
      return reply(true, "");
    }

    case "signup": {
      const me = await getUser(c, uid);
      if (!me?.kind) return reply(false, "", { needKind: true });
      const s = await getSession(c, Number(body.sid));
      if (s) {
        const other = await weekSignup(c, uid, s.week, 0, s.id);
        if (other && other.id !== s.id) return reply(false, "You've reached the weekly limit.", { conflict: { bid: other.bid, sid: s.id } });
      }
      const r = await signUp(c, uid, Number(body.sid));
      return reply(r.ok, r.text);
    }

    case "cancel": {
      const r = await opCancel(c, uid, Number(body.bid));
      return reply(r.ok, r.msg);
    }

    case "move": {
      const msg = await doMove(c, uid, Number(body.bid), Number(body.sid));
      return reply(msg.startsWith("Moved"), msg);
    }
  }

  if (!route.startsWith("admin/")) return json({ error: "not found" }, 404);
  if (!isAdmin) return json({ error: "forbidden" }, 403);

  switch (route.slice("admin/".length)) {
    case "week": {
      const base = parseLocal(`${body.date} 12:00`, c.tz) ?? dayStart(String(body.date || ""), c.tz) ?? Date.now();
      const n = Math.min(Math.max(Number(body.weeks) || 1, 1), c.cfg.maxWeeks);
      const out = await opCreateWeeks(c, base, n);
      return reply(true, `Sessions ready:\n${out.join("\n")}`);
    }
    case "template": {
      const r = await opSetTemplate(c, String(body.text || ""));
      return reply(r.ok, r.ok ? "Template saved." : `Couldn't parse:\n${r.bad.join("\n") || "(empty)"}\nFormat: Wed 19:00 | Level | Coach | Place | 4`);
    }
    case "add": {
      const line = [`${body.date} ${body.time}`, body.level || "", body.coach || "", body.location || "", String(body.capacity || c.defaultCap)].join(" | ");
      const r = await opAddLines(c, [line]);
      return reply(r.ok.length > 0, r.ok.length ? `Added: ${r.ok[0]}` : "Check the date and time.");
    }
    case "cap": {
      const ok = await opSetCap(c, Number(body.sid), Number(body.cap));
      return reply(ok, ok ? `Spots: ${body.cap}` : "Couldn't change spots.");
    }
    case "edit": {
      const when = body.date && body.time ? parseLocal(`${body.date} ${body.time}`, c.tz) : null;
      if (body.date && !when) return reply(false, "Check the date and time.");
      const r = await opEditSession(c, Number(body.sid), {
        when: when ?? undefined,
        level: body.level ?? undefined,
        coach: body.coach ?? undefined,
        location: body.location ?? undefined,
        capacity: Number(body.capacity) || undefined,
      });
      return reply(r.ok, r.msg);
    }
    case "cancel-session": {
      const n = await opCancelSession(c, Number(body.sid));
      return reply(n !== null, n === null ? "Session not found." : `Session cancelled. Notified ${n} people.`);
    }
    case "remove": {
      await opRemove(c, Number(body.bid));
      return reply(true, "Removed.");
    }
    case "publish": {
      const gid = await groupId(c);
      if (!gid) return reply(false, "The bot doesn't know the club group yet: send /post once in the group, or set GROUP_ID.");
      const mr = await monthRange(c, body.month ? String(body.month) : undefined);
      const ok = await opPublish(c, gid, monthTitle(String(body.title || c.cfg.postTitle), mr.name), mr.from, mr.to);
      return reply(ok, ok ? "Posted in the group. Pin the message there." : "Couldn't post — is the bot still in the group?");
    }
    case "export": {
      const n = await opExport(c, uid);
      return reply(true, `CSV with ${n} rows sent to your chat with the bot.`);
    }
  }
  return json({ error: "not found" }, 404);
}
