// telegram (comms client) — Telegram Bot API over fetch. Shared by the telegram
// Channel (which adds grammy long-polling) so sending logic lives in one place.
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ToolContext } from "@jarvis/core";
import { apiRequest, credentialStatus, defineTool, errorResult, maskId, requireSecret, splitText, textResult, timedTest } from "../_util/comms-common";
import { getAllowlist } from "../channels/pairing";

export const TELEGRAM_TOKEN_KEY = "telegram.botToken";
export const TELEGRAM_MAX_LEN = 4000;
/** Bot API download limit. */
export const TELEGRAM_FILE_MAX_BYTES = 20 * 1024 * 1024;
const TOKEN_HINT = "Open Telegram, talk to @BotFather → /newbot, copy the HTTP API token into `telegram.botToken`. Then message your bot once to pair it (JARVIS replies with a pairing code).";

export const telegramRequirements: ConnectorRequirement[] = [{ key: TELEGRAM_TOKEN_KEY, label: "Telegram bot token", kind: "secret", help: TOKEN_HINT, placeholder: "123456:ABC-DEF…" }];

type Rec = Record<string, unknown>;

export interface TelegramApiOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Call a Bot API method; the token never appears in error messages. */
export async function telegramApi<T = Rec>(token: string, method: string, body?: Rec, opts: TelegramApiOptions = {}): Promise<T> {
  const url = `https://api.telegram.org/bot${token}/${method}`;
  try {
    const r = await apiRequest<{ ok: boolean; result?: T; description?: string }>(url, { method: "POST", body: body ?? {}, service: "Telegram", signal: opts.signal, timeoutMs: opts.timeoutMs ?? 20_000 });
    const j = r.json;
    if (!j?.ok) throw new Error(`Telegram: ${j?.description ?? "unknown error"}`);
    return j.result as T;
  } catch (e) {
    // Scrub the token should it ever land in a message (URL-based auth).
    const msg = (e instanceof Error ? e.message : String(e)).split(token).join("<token>");
    throw new Error(msg);
  }
}

const scrubToken = (e: unknown, token: string) => new Error((e instanceof Error ? e.message : String(e)).split(token).join("<token>"));

/**
 * Download a file the bot received (voice note, audio, document): getFile → file_path,
 * then GET https://api.telegram.org/file/bot<token>/<file_path>. Streams with a hard
 * 20 MB cap (Telegram's own bot limit). The token never reaches logs or errors.
 */
export async function telegramGetFile(token: string, fileId: string, opts: TelegramApiOptions & { maxBytes?: number; fetchFn?: typeof fetch } = {}): Promise<Buffer> {
  const maxBytes = opts.maxBytes ?? TELEGRAM_FILE_MAX_BYTES;
  const info = await telegramApi<{ file_id: string; file_size?: number; file_path?: string }>(token, "getFile", { file_id: fileId }, opts);
  if (!info.file_path) throw new Error("Telegram getFile returned no file_path (file too large for bots, or expired)");
  if (info.file_size && info.file_size > maxBytes) throw new Error(`Telegram file too large (${(info.file_size / 1024 / 1024).toFixed(1)} MB > ${Math.round(maxBytes / 1024 / 1024)} MB)`);
  const url = `https://api.telegram.org/file/bot${token}/${info.file_path}`;
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 60_000);
  const onOuterAbort = () => ac.abort();
  opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    const res = await (opts.fetchFn ?? fetch)(url, { signal: ac.signal });
    if (!res.ok) throw new Error(`Telegram file download failed: HTTP ${res.status}`);
    const declared = Number(res.headers.get("content-length") ?? 0);
    if (declared > maxBytes) throw new Error(`Telegram file too large (${(declared / 1024 / 1024).toFixed(1)} MB > ${Math.round(maxBytes / 1024 / 1024)} MB)`);
    if (!res.body) return Buffer.from(await res.arrayBuffer());
    const reader = res.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Telegram file too large (> ${Math.round(maxBytes / 1024 / 1024)} MB)`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks, total);
  } catch (e) {
    throw scrubToken(e, token);
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onOuterAbort);
  }
}

/** Send plain text to a chat, splitting at TELEGRAM_MAX_LEN. Returns message ids. */
export async function sendTelegramText(token: string, chatId: string | number, text: string, opts: TelegramApiOptions & { replyToMessageId?: number } = {}): Promise<number[]> {
  const ids: number[] = [];
  const chunks = splitText(text, TELEGRAM_MAX_LEN);
  for (let i = 0; i < chunks.length; i++) {
    const body: Rec = { chat_id: chatId, text: chunks[i], disable_web_page_preview: true };
    if (i === 0 && opts.replyToMessageId) body.reply_parameters = { message_id: opts.replyToMessageId, allow_sending_without_reply: true };
    const r = await telegramApi<{ message_id: number }>(token, "sendMessage", body, opts);
    ids.push(r.message_id);
  }
  return ids;
}

/** Send a photo (base64 data) via multipart upload. */
export async function sendTelegramPhoto(token: string, chatId: string | number, dataBase64: string, mediaType: string, caption?: string, opts: TelegramApiOptions = {}): Promise<number> {
  const ext = mediaType.includes("png") ? "png" : mediaType.includes("gif") ? "gif" : mediaType.includes("webp") ? "webp" : "jpg";
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (caption) form.set("caption", caption.slice(0, 1024));
  form.set("photo", new Blob([Buffer.from(dataBase64, "base64")], { type: mediaType }), `image.${ext}`);
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 30_000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendPhoto`, { method: "POST", body: form, signal: opts.signal ?? ac.signal });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: { message_id: number }; description?: string } | null;
    if (!res.ok || !j?.ok) throw new Error(`Telegram sendPhoto failed: ${j?.description ?? `HTTP ${res.status}`}`);
    return j.result!.message_id;
  } finally {
    clearTimeout(timer);
  }
}

/** Show a chat action ("typing", "record_voice", …); Telegram clears it after ~5 s. */
export function sendTelegramChatAction(token: string, chatId: string | number, action: "typing" | "record_voice" | "upload_voice" | "upload_photo", opts: TelegramApiOptions = {}): Promise<boolean> {
  return telegramApi<boolean>(token, "sendChatAction", { chat_id: chatId, action }, { timeoutMs: 5_000, ...opts });
}

/**
 * Upload an ogg/opus voice note (Bot API `sendVoice`, multipart/form-data: field `voice`,
 * filename reply.ogg). `durationSec` is rounded for the player's progress bar. Rejects with
 * the API's description; the token never appears in errors. `fetchFn` is injectable for tests.
 */
export async function sendTelegramVoice(token: string, chatId: string | number, ogg: Uint8Array, opts: TelegramApiOptions & { durationSec?: number; caption?: string; fetchFn?: typeof fetch } = {}): Promise<number> {
  if (!ogg.byteLength) throw new Error("Telegram sendVoice: empty audio");
  const form = new FormData();
  form.set("chat_id", String(chatId));
  if (opts.durationSec && opts.durationSec > 0) form.set("duration", String(Math.max(1, Math.round(opts.durationSec))));
  if (opts.caption) form.set("caption", opts.caption.slice(0, 1024));
  form.set("voice", new Blob([ogg as unknown as BlobPart], { type: "audio/ogg" }), "reply.ogg");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), opts.timeoutMs ?? 60_000);
  try {
    const res = await (opts.fetchFn ?? fetch)(`https://api.telegram.org/bot${token}/sendVoice`, { method: "POST", body: form, signal: opts.signal ?? ac.signal });
    const j = (await res.json().catch(() => null)) as { ok?: boolean; result?: { message_id: number }; description?: string } | null;
    if (!res.ok || !j?.ok) throw new Error(`Telegram sendVoice failed: ${j?.description ?? `HTTP ${res.status}`}`);
    return j.result!.message_id;
  } catch (e) {
    throw scrubToken(e, token);
  } finally {
    clearTimeout(timer);
  }
}

export const telegramConnector: Connector = {
  id: "telegram",
  name: "Telegram",
  category: "comms",
  description: "Send Telegram messages from the JARVIS bot to paired chats (the same bot powers the Telegram channel).",
  icon: "send",
  requirements: telegramRequirements,
  guidance: "Messages can only go to chats that have been paired through the Telegram channel (allowlist). If no chat is paired, tell the user to message the bot and confirm the pairing code in Connectors. Plain text only — no markdown.",
  status: (ctx) => {
    const s = credentialStatus(ctx, telegramRequirements, "Bot token present.");
    if (s.state !== "ready") return s;
    const allow = getAllowlist(ctx, "telegram");
    return { state: "ready", detail: allow.length ? `Bot token present; ${allow.length} paired chat(s).` : "Bot token present; no chat paired yet — message the bot and confirm the code in Connectors → Channels." };
  },
  tools: () => [
    defineTool({
      name: "telegram_send_message",
      description: "Send a plain-text Telegram message from the JARVIS bot to a paired chat (default: the first paired chat). Long text is split into 4000-char messages. Leaves the machine.",
      inputSchema: z.object({
        text: z.string().min(1).max(40_000).describe("Plain text (Telegram markdown is NOT parsed)."),
        chatId: z.string().optional().describe("Target chat id; must be on the Telegram allowlist. Omit for the owner's default chat."),
      }),
      risk: "send",
      async run(ctx, input) {
        const token = requireSecret(ctx, TELEGRAM_TOKEN_KEY, TOKEN_HINT);
        const allow = getAllowlist(ctx, "telegram");
        const target = input.chatId ?? allow[0];
        if (!target) return errorResult("No Telegram chat is paired. Ask the user to message the bot, then confirm the pairing code under Connectors → Channels.");
        if (!allow.includes(String(target))) return errorResult(`Chat ${maskId(target)} is not on the Telegram allowlist; only paired chats can be messaged.`);
        const ids = await sendTelegramText(token, target, input.text, { signal: ctx.signal });
        ctx.log("info", "telegram_send_message", { chat: maskId(target), parts: ids.length });
        return textResult(`Sent to Telegram chat ${maskId(target)} (${ids.length} message${ids.length === 1 ? "" : "s"}).`, "Telegram message sent");
      },
    }),
    defineTool({
      name: "telegram_get_me",
      description: "Return the bot's identity (username, id, name) and whether it can receive messages — a quick way to confirm the token works.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const token = requireSecret(ctx, TELEGRAM_TOKEN_KEY, TOKEN_HINT);
        const me = await telegramApi<Rec>(token, "getMe", {}, { signal: ctx.signal });
        return textResult(`Bot @${String(me.username)} (id ${String(me.id)}, "${String(me.first_name)}"), can join groups: ${me.can_join_groups ? "yes" : "no"}, reads all group messages: ${me.can_read_all_group_messages ? "yes" : "no"}.`, `@${String(me.username)}`);
      },
    }),
  ],
  selfTest: (ctx) =>
    timedTest(async () => {
      const token = requireSecret(ctx, TELEGRAM_TOKEN_KEY, TOKEN_HINT);
      const me = await telegramApi<Rec>(token, "getMe");
      return `Bot @${String(me.username)} reachable; ${getAllowlist(ctx, "telegram").length} paired chat(s).`;
    }),
};
