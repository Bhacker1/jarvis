// telegram Channel — grammy long-polling for inbound, Bot API (fetch) for outbound.
// Pairing: unknown chats get a 6-digit code (see ./pairing).
import { Bot } from "grammy";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage } from "@jarvis/core";
import { maskId, plainify, secretOrSetting } from "../_util/comms-common";
import { sendTelegramPhoto, sendTelegramText, TELEGRAM_MAX_LEN, TELEGRAM_TOKEN_KEY, telegramRequirements } from "../comms/telegram";
import { ChannelBase, errMsg } from "./_base";
import { getAllowlist, isAllowed, ownerRequirement, pairingReplyText, requestPairing } from "./pairing";

/** The subset of a Telegram `Message` we read (structural so fixtures can be plain JSON). */
export interface TelegramMessageLike {
  message_id: number;
  date?: number;
  chat: { id: number | string; type: string; title?: string; username?: string; first_name?: string; last_name?: string };
  from?: { id: number | string; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
  text?: string;
  caption?: string;
  photo?: { file_id: string; width?: number; height?: number }[];
  document?: { file_id: string; file_name?: string; mime_type?: string };
  voice?: { file_id: string; mime_type?: string; duration?: number };
  audio?: { file_id: string; mime_type?: string; file_name?: string };
  video?: { file_id: string; mime_type?: string; file_name?: string };
  location?: { latitude: number; longitude: number };
  contact?: { phone_number: string; first_name?: string; last_name?: string };
  reply_to_message?: { message_id: number; text?: string };
}

export function telegramSenderName(m: TelegramMessageLike): string | undefined {
  const f = m.from;
  const name = f ? [f.first_name, f.last_name].filter(Boolean).join(" ") || f.username : undefined;
  if (m.chat.type !== "private") return m.chat.title ? `${name ?? "someone"} in ${m.chat.title}` : name;
  return name;
}

/** Message → InboundMessage. Null for bot/service messages with nothing usable. */
/**
 * In a group the allowlist entry is the chat id, so every member can talk to JARVIS
 * there — but only an author who is ALSO paired individually (their private chat id,
 * which equals their user id) may approve/deny pending approvals.
 */
export function telegramCanApprove(allowlist: readonly string[], m: Pick<TelegramMessageLike, "chat" | "from">): boolean {
  if (m.chat.type === "private") return true;
  return !!m.from && allowlist.includes(String(m.from.id));
}

export function normalizeTelegramMessage(m: TelegramMessageLike, channelId = "telegram"): InboundMessage | null {
  if (!m || !m.chat || m.from?.is_bot) return null;
  const attachments: NonNullable<InboundMessage["attachments"]> = [];
  if (m.photo?.length) {
    const best = m.photo[m.photo.length - 1]!;
    attachments.push({ name: `photo:${best.file_id}`, mediaType: "image/jpeg" });
  }
  if (m.document) attachments.push({ name: m.document.file_name ?? `document:${m.document.file_id}`, mediaType: m.document.mime_type ?? "application/octet-stream" });
  if (m.voice) attachments.push({ name: `voice:${m.voice.file_id}`, mediaType: m.voice.mime_type ?? "audio/ogg" });
  if (m.audio) attachments.push({ name: m.audio.file_name ?? `audio:${m.audio.file_id}`, mediaType: m.audio.mime_type ?? "audio/mpeg" });
  if (m.video) attachments.push({ name: m.video.file_name ?? `video:${m.video.file_id}`, mediaType: m.video.mime_type ?? "video/mp4" });
  let text = (m.text ?? m.caption ?? "").trim();
  if (m.location) text = `${text ? text + "\n" : ""}[location ${m.location.latitude}, ${m.location.longitude}]`;
  if (m.contact) text = `${text ? text + "\n" : ""}[contact ${[m.contact.first_name, m.contact.last_name].filter(Boolean).join(" ")} ${m.contact.phone_number}]`;
  if (!text && !attachments.length) return null;
  if (!text) text = attachments.map((a) => `[${a.name.split(":")[0]}]`).join(" ");
  if (m.reply_to_message?.text) text = `(replying to: "${m.reply_to_message.text.slice(0, 200)}")\n${text}`;
  return {
    channel: channelId,
    senderId: String(m.chat.id),
    senderName: telegramSenderName(m),
    text,
    attachments: attachments.length ? attachments : undefined,
    threadKey: String(m.chat.id),
    raw: { messageId: m.message_id, fromId: m.from ? String(m.from.id) : undefined, chatType: m.chat.type, date: m.date },
  };
}

export class TelegramChannel extends ChannelBase implements Channel {
  readonly name = "Telegram";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: TELEGRAM_MAX_LEN, images: true, inbound: true };
  readonly requirements = [...telegramRequirements, ownerRequirement("telegram", "Your own chat id (default recipient)", "123456789")];
  private bot: Bot | null = null;
  private running: Promise<void> | null = null;
  /** Set when the poller died after start(); surfaced via status() so the host can restart. */
  private dead: string | null = null;

  constructor() {
    super("telegram");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    if (!token) return { state: "needs_setup", detail: "Missing Telegram bot token (secret `telegram.botToken`) — create a bot with @BotFather.", missing: [TELEGRAM_TOKEN_KEY] };
    if (this.dead) return { state: "error", detail: `Telegram polling stopped: ${this.dead}` };
    const allow = getAllowlist(ctx, this.id);
    const live = this.bot ? "polling" : "not started";
    return { state: "ready", detail: `Token present; ${live}; ${allow.length} paired chat(s)${allow.length ? "" : " — message the bot to receive a pairing code"}.` };
  }

  async start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void): Promise<void> {
    this.ctx = ctx;
    this.onInbound = onInbound;
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    if (!token) {
      ctx.log("warn", "telegram channel: no bot token; not starting");
      return;
    }
    if (this.bot) return;
    try {
      const bot = new Bot(token);
      bot.catch((err) => ctx.log("error", "telegram middleware error", { error: errMsg(err.error) }));
      bot.on("message", async (c) => {
        try {
          const like = c.message as unknown as TelegramMessageLike;
          const inbound = normalizeTelegramMessage(like, this.id);
          if (!inbound) return;
          if (isAllowed(ctx, this.id, inbound.senderId)) {
            inbound.canApprove = telegramCanApprove(getAllowlist(ctx, this.id), like);
            this.dispatch(inbound);
            return;
          }
          const req = requestPairing(ctx, this.id, inbound.senderId, { name: inbound.senderName });
          if (req.issued) await c.reply(pairingReplyText(req.code));
          else if (/^\/start/i.test(inbound.text)) await c.reply(pairingReplyText(req.code));
        } catch (e) {
          this.logError("inbound handling failed", e);
        }
      });
      this.bot = bot;
      this.dead = null;
      this.running = bot
        .start({
          allowed_updates: ["message"],
          onStart: (me) => ctx.log("info", `telegram channel polling as @${me.username}`),
        })
        .catch((e) => {
          this.logError("long polling stopped", e);
          if (this.bot === bot) this.dead = errMsg(e);
          if (/401|unauthorized/i.test(errMsg(e))) ctx.log("error", "telegram bot token rejected by Telegram (401) — regenerate it with @BotFather");
          this.bot = null;
        });
    } catch (e) {
      this.logError("failed to start", e);
      this.bot = null;
    }
  }

  async stop(): Promise<void> {
    const bot = this.bot;
    this.bot = null;
    if (!bot) return;
    try {
      await bot.stop();
      await this.running;
    } catch (e) {
      this.logError("stop failed", e);
    }
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    if (!token) throw new Error("Telegram bot token missing (secret `telegram.botToken`).");
    const chatId = this.resolveTarget(target, msg);
    const text = plainify(msg.text);
    if (text) await sendTelegramText(token, chatId, text);
    for (const img of msg.images ?? []) {
      try {
        await sendTelegramPhoto(token, chatId, img.dataBase64, img.mediaType);
      } catch (e) {
        this.logError("sendPhoto failed", e);
      }
    }
    ctx.log("debug", "telegram sent", { chat: maskId(chatId), chars: text.length, images: msg.images?.length ?? 0 });
  }
}
