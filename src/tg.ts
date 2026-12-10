// Минимальный клиент Telegram Bot API

export type Button = { text: string; callback_data?: string; url?: string; web_app?: { url: string } };
export type Keyboard = Button[][];

export class TG {
  constructor(private token: string, private base = "https://api.telegram.org") {}

  async call<T = any>(method: string, body: Record<string, unknown> = {}): Promise<{ ok: boolean; result?: T; description?: string }> {
    const res = await fetch(`${this.base}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await res.json().catch(() => ({ ok: false, description: `HTTP ${res.status}` }))) as any;
    if (!data.ok && !String(data.description || "").includes("message is not modified")) {
      console.log(`TG ${method} failed: ${data.description}`);
    }
    return data;
  }

  send(chat_id: number, text: string, kb?: Keyboard, extra: Record<string, unknown> = {}) {
    return this.call<{ message_id: number }>("sendMessage", {
      chat_id,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}),
      ...extra,
    });
  }

  edit(chat_id: number, message_id: number, text: string, kb?: Keyboard) {
    return this.call("editMessageText", {
      chat_id,
      message_id,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: { inline_keyboard: kb ?? [] },
    });
  }

  /** Rich message (Bot API 10.1+): HTML с таблицами и раскрывающимися блоками */
  sendRich(chat_id: number, html: string, kb?: Keyboard) {
    return this.call<{ message_id: number }>("sendRichMessage", {
      chat_id,
      rich_message: { html, skip_entity_detection: true },
      ...(kb ? { reply_markup: { inline_keyboard: kb } } : {}),
    });
  }

  editRich(chat_id: number, message_id: number, html: string, kb?: Keyboard) {
    return this.call("editMessageText", {
      chat_id,
      message_id,
      rich_message: { html, skip_entity_detection: true },
      reply_markup: { inline_keyboard: kb ?? [] },
    });
  }

  answer(id: string, opts: { text?: string; alert?: boolean; url?: string } = {}) {
    return this.call("answerCallbackQuery", {
      callback_query_id: id,
      ...(opts.text ? { text: opts.text.slice(0, 200), show_alert: !!opts.alert } : {}),
      ...(opts.url ? { url: opts.url } : {}),
    });
  }

  async sendDocument(chat_id: number, filename: string, content: string, caption?: string) {
    const form = new FormData();
    form.append("chat_id", String(chat_id));
    if (caption) form.append("caption", caption);
    form.append("document", new Blob([content], { type: "text/csv" }), filename);
    const res = await fetch(`${this.base}/bot${this.token}/sendDocument`, { method: "POST", body: form });
    return res.json();
  }
}

export function esc(s: unknown): string {
  return String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}
