// Переходник для Telegram Serverless: тот же код бота, что и на Cloudflare,
// но база — SQLite платформы (sdk/db), Bot API — sdk/api, вебхук и проверку initData делает Telegram.
// Сборка: node sls/build.mjs → проект tgcloud (см. sls/README.md).

// @ts-ignore — модуль платформы, есть только в рантайме Telegram Serverless
import { db as sdb, api, tasks, InputFile, BotApiError } from "sdk";
import { Ctx, handleUpdate, cron, setupBot, flushBoards, type Env } from "../src/bot";
import { apiRoute } from "../src/api";
import { TG } from "../src/tg";
// @ts-ignore — создаётся сборкой из приватного конфига (в репозиторий не попадает)
import VARS from "./.vars.json";

// ───────── база: интерфейс D1 поверх sdk/db ─────────

const WRITE = /^\s*(insert|update|delete|replace|create|drop|alter|pragma)\b/i;
const norm = (v: unknown) => (v === undefined ? null : typeof v === "boolean" ? (v ? 1 : 0) : v);

/** «?» и «?N» из D1 → именованные параметры «:pN» платформы */
function named(q: string, args: unknown[]) {
  const params: Record<string, unknown> = {};
  let i = 0;
  const sql = q.replace(/\?(\d+)?/g, (_m, n) => {
    const k = n ? Number(n) : ++i;
    params[`:p${k}`] = norm(args[k - 1]);
    return `:p${k}`;
  });
  return { sql, params: Object.keys(params).length ? params : undefined };
}

class Stmt {
  constructor(private q: string, private args: unknown[] = []) {}
  bind(...a: unknown[]) {
    return new Stmt(this.q, a);
  }
  private p() {
    return named(this.q, this.args);
  }
  async first(col?: string) {
    const { sql, params } = this.p();
    const row = WRITE.test(sql) ? ((await sdb.run(sql, params)).rows || [])[0] ?? null : await sdb.get(sql, params);
    if (!row) return null;
    return col ? row[col] : row;
  }
  async all() {
    const { sql, params } = this.p();
    if (WRITE.test(sql)) {
      const r = await sdb.run(sql, params);
      return { results: r.rows || [], success: true, meta: { changes: r.rowsAffected ?? 0, last_row_id: r.lastInsertRowid ?? 0 } };
    }
    return { results: (await sdb.all(sql, params)) || [], success: true, meta: { changes: 0, last_row_id: 0 } };
  }
  async run() {
    const { sql, params } = this.p();
    const r = await sdb.run(sql, params);
    return { results: r.rows || [], success: true, meta: { changes: r.rowsAffected ?? 0, last_row_id: r.lastInsertRowid ?? 0 } };
  }
  async raw() {
    const { sql, params } = this.p();
    return (await sdb.values(sql, params)) || [];
  }
}

// Пачка запросов выполняется по очереди: транзакций, как у D1 batch, тут нет
const DB = {
  prepare: (q: string) => new Stmt(q),
  async batch(list: Stmt[]) {
    const out = [];
    for (const st of list) out.push(await st.all());
    return out;
  },
  async exec(q: string) {
    for (const part of q.split(";").map((x) => x.trim()).filter(Boolean)) await sdb.run(part);
    return { count: 1, duration: 0 };
  },
};

// ───────── Bot API через sdk/api ─────────

class SlsTG extends TG {
  constructor() {
    super("", "");
  }
  async call<T = any>(method: string, body: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: T; description?: string }> {
    try {
      return { ok: true, result: await (api as any)[method](body) };
    } catch (e: any) {
      if (e instanceof BotApiError || e?.description) {
        if (!String(e.description || "").includes("message is not modified")) console.log(`TG ${method} failed: ${e.description}`);
        return { ok: false, description: e.description, error_code: e.code, parameters: e.parameters } as any;
      }
      throw e;
    }
  }
  async sendDocument(chat_id: number, filename: string, content: string, caption?: string) {
    return this.call("sendDocument", {
      chat_id,
      ...(caption ? { caption } : {}),
      document: new InputFile(new TextEncoder().encode(content), filename, { type: "text/csv" }),
    });
  }
}

// ───────── контекст одного вызова ─────────

function context() {
  const pending: Promise<unknown>[] = [];
  const exec = { waitUntil: (p: Promise<unknown>) => void pending.push(p), passThroughOnException() {} };
  const env = {
    ...VARS,
    DB,
    BOT_TOKEN: "",
    WEBHOOK_SECRET: "serverless",
    PHOTOS: "0", // фото участников нужно скачивать по токену бота — здесь его нет, в приложении будут инициалы
    SUBREQUEST_LIMIT: (VARS as any).SUBREQUEST_LIMIT || "1000",
  } as unknown as Env;
  const c = new Ctx(env, exec as any);
  c.tg = new SlsTG();
  // таймеров нет: правку поста делает фоновая задача board — ответ участнику её не ждёт, а записи, пришедшие
  // во время паузы BOARD_EDIT_GAP_SECONDS, попадают в одну правку. Не поставилась — пост поправит cron.
  c.boardTask = async (sec) => {
    try {
      await tasks.enqueue("board", {}, sec > 0 ? { delay: sec } : undefined);
    } catch (e: any) {
      console.log("board task error", e?.description || e);
    }
  };
  // таймеров нет и waitUntil тоже: дожидаемся отложенной работы до конца вызова
  const drain = async () => {
    for (let i = 0; i < 10 && pending.length; i++) await Promise.allSettled(pending.splice(0));
    await c.flushEvents();
  };
  return { c, drain };
}

export async function onUpdate(update: any) {
  const { c, drain } = context();
  await handleUpdate(c, update);
  await drain();
}

export async function onApi(input: any, initData: any) {
  const { c, drain } = context();
  const r = await apiRoute(c, initData?.user || {}, String(input?.route || ""), input?.body || {});
  await drain();
  return r;
}

export async function onCron() {
  const { c, drain } = context();
  await cron(c);
  await drain();
  console.log(`cron: ${c.used} requests`);
}

export async function onBoard() {
  const { c, drain } = context();
  await flushBoards(c);
  await drain();
}

export async function onSetup(appUrl: string) {
  const { c, drain } = context();
  const r = await setupBot(c, appUrl);
  await drain();
  return r;
}
