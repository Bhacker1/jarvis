// telegram Channel — grammy long-polling for inbound, Bot API (fetch) for outbound.
// Pairing: unknown chats get a 6-digit code (see ./pairing).
// Voice notes / audio from paired chats are downloaded and transcribed through
// ctx.transcribe (local Whisper on the daemon) so the agent reads the words, not "[voice]".
// Replies can go back as voice notes too (ctx.synthesize → Kokoro ogg/opus), governed by
// `telegram.voiceReplies`; the text is sent first and the audio is best-effort — unless
// `telegram.voiceOnly` is on, in which case a spoken reply replaces the text (text is the fallback).
import { Bot } from "grammy";
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorStatus, InboundMessage, OutboundMessage } from "@jarvis/core";
import { maskId, plainify, secretOrSetting } from "../_util/comms-common";
import { sendTelegramChatAction, sendTelegramPhoto, sendTelegramText, sendTelegramVoice, TELEGRAM_MAX_LEN, TELEGRAM_TOKEN_KEY, telegramGetFile, telegramRequirements } from "../comms/telegram";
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
  audio?: { file_id: string; mime_type?: string; file_name?: string; duration?: number };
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

// ---------------------------------------------------------------------------
// voice notes → text
// ---------------------------------------------------------------------------

/** Setting `telegram.transcribeVoice` (default true). Accepts the string forms the settings UI may store. */
export const TELEGRAM_TRANSCRIBE_KEY = "telegram.transcribeVoice";
export function transcribeVoiceEnabled(ctx: Pick<ConnectorContext, "getSetting">): boolean {
  const v = ctx.getSetting<unknown>(TELEGRAM_TRANSCRIBE_KEY, true);
  return !(v === false || v === 0 || (typeof v === "string" && /^(false|0|no|off)$/i.test(v.trim())));
}

export interface TelegramVoiceDeps {
  /** Download a Telegram file by id (see telegramGetFile). */
  getFile: (fileId: string) => Promise<Uint8Array>;
  /** ctx.transcribe; undefined on hosts without speech-to-text → the message is left untouched. */
  transcribe: ConnectorContext["transcribe"] | undefined;
  log: ConnectorContext["log"];
  /** Fired right before the (slow) download + transcription, e.g. to show a typing indicator. Errors are ignored. */
  onStart?: () => Promise<unknown> | unknown;
  /** Date.now() when the message reached us (latency instrumentation); defaults to the call's start. */
  receivedAt?: number;
}

const shortReason = (e: unknown) => errMsg(e).replace(/\s+/g, " ").trim().slice(0, 120) || "unknown error";

/**
 * Replace the "[voice]" / "[audio]" placeholder with a transcript marker:
 *   "[voice note, 12s] <transcript>"            — spoken words, as plain text for the agent
 *   "[voice note, 12s — nothing intelligible]"  — silence / noise
 *   "[voice] (transcription failed: <reason>)"  — download or STT error (original text kept)
 * A caption (and any "(replying to: …)" prefix) is preserved ahead of the marker. The
 * attachment entry stays so the agent knows audio existed; raw.voice records the outcome.
 * Pure apart from the injected deps — unit-testable without grammy or a network.
 */
export async function enrichTelegramVoice(inbound: InboundMessage, m: TelegramMessageLike, deps: TelegramVoiceDeps): Promise<InboundMessage> {
  const media = m.voice ?? m.audio;
  if (!media || !deps.transcribe) return inbound;
  const isVoice = !!m.voice;
  const label = isVoice ? "voice note" : "audio";
  const mediaType = media.mime_type ?? (isVoice ? "audio/ogg" : "audio/mpeg");
  const placeholder = isVoice ? "[voice]" : `[${(m.audio?.file_name ?? "audio").split(":")[0]}]`;
  const hadCaption = !!(m.text ?? m.caption ?? "").trim();
  const raw = (inbound.raw && typeof inbound.raw === "object" ? (inbound.raw as Record<string, unknown>) : {}) as Record<string, unknown>;
  const t0 = Date.now();
  const receivedAt = deps.receivedAt ?? t0;
  let downloadMs: number | undefined;
  try {
    try {
      await deps.onStart?.();
    } catch {
      /* typing indicator is best-effort */
    }
    const td = Date.now();
    const audio = await deps.getFile(media.file_id);
    downloadMs = Date.now() - td;
    const ts = Date.now();
    const r = await deps.transcribe(audio, { mediaType });
    const sttMs = Date.now() - ts;
    // `cold` (model had to load) is optional on the transcriber's result; read it defensively.
    const cold = (r as { cold?: unknown }).cold;
    const secs = Math.round(r.durationSec > 0 ? r.durationSec : (media.duration ?? 0));
    const spoken = r.text ? `[${label}, ${secs}s] ${r.text}` : `[${label}, ${secs}s — nothing intelligible]`;
    const text = hadCaption || !inbound.text.includes(placeholder) ? `${inbound.text}\n${spoken}` : inbound.text.replace(placeholder, spoken);
    deps.log("info", "telegram: transcribed voice message", { seconds: secs, chars: r.text.length, ms: Date.now() - t0 });
    const voice = { durationSec: r.durationSec, transcribed: true, ms: Date.now() - t0, receivedAt, downloadMs, sttMs, ...(typeof cold === "boolean" ? { cold } : {}) };
    return { ...inbound, text, raw: { ...raw, voice } };
  } catch (e) {
    const reason = shortReason(e);
    deps.log("error", "telegram: voice transcription failed", { error: reason, ms: Date.now() - t0 });
    const voice = { durationSec: media.duration ?? null, transcribed: false, error: reason, receivedAt, ...(downloadMs !== undefined ? { downloadMs } : {}) };
    return { ...inbound, text: `${inbound.text} (transcription failed: ${reason})`, raw: { ...raw, voice } };
  }
}

// ---------------------------------------------------------------------------
// voice replies
// ---------------------------------------------------------------------------

/** Setting `telegram.voiceReplies`: "off" | "mirror" (voice note back for a voice note; default) | "always". */
export const TELEGRAM_VOICE_REPLIES_KEY = "telegram.voiceReplies";
export type TelegramVoiceReplies = "off" | "mirror" | "always";
export function telegramVoiceReplyMode(ctx: Pick<ConnectorContext, "getSetting">): TelegramVoiceReplies {
  const v = String(ctx.getSetting<unknown>(TELEGRAM_VOICE_REPLIES_KEY, "mirror") ?? "mirror")
    .trim()
    .toLowerCase();
  return v === "off" || v === "always" ? v : "mirror";
}

/** Should this outbound message also be rendered as a voice note under `mode`? */
export function wantsTelegramVoice(mode: TelegramVoiceReplies, msg: Pick<OutboundMessage, "voice">): boolean {
  return mode === "always" || (mode === "mirror" && msg.voice === true);
}

/** Setting `telegram.voiceOnly` (default false): when a reply goes out as a voice note, skip the text copy. The text is still sent if synthesis or the upload fails. */
export const TELEGRAM_VOICE_ONLY_KEY = "telegram.voiceOnly";
export function telegramVoiceOnly(ctx: Pick<ConnectorContext, "getSetting">): boolean {
  const v = ctx.getSetting<unknown>(TELEGRAM_VOICE_ONLY_KEY, false);
  return v === true || v === 1 || (typeof v === "string" && /^(true|1|yes|on)$/i.test(v.trim()));
}

/** Setting `telegram.voiceTurn.chunking`: "auto" (a short lead note first, the rest follows; default) | "single" (always one note). */
export const TELEGRAM_VOICE_CHUNKING_KEY = "telegram.voiceTurn.chunking";
export function telegramVoiceChunking(ctx: Pick<ConnectorContext, "getSetting">): "auto" | "single" {
  const v = ctx.getSetting<unknown>(TELEGRAM_VOICE_CHUNKING_KEY, "auto");
  return typeof v === "string" && v.trim().toLowerCase() === "single" ? "single" : "auto";
}

/** Did the inbound arrive as a voice note (enrichTelegramVoice's "[voice note, Ns]" marker or a voice:<file_id> attachment)? */
export function isSpokenInbound(msg: Pick<InboundMessage, "text" | "attachments">): boolean {
  if (msg.attachments?.some((a) => a.name.startsWith("voice:"))) return true;
  return /(^|\n)\[voice note,/.test(msg.text ?? "");
}

/** Resolve/reject with `p`, or reject after `ms` (timer unref'd so it never keeps the process alive). */
function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`timed out after ${ms} ms`)), ms);
    (t as { unref?: () => void }).unref?.();
    p.then(resolve, reject).finally(() => clearTimeout(t));
  });
}

export interface ChatActionKeepAlive {
  stop(): void;
  readonly active: boolean;
}

/**
 * Send a chat action now and again every `intervalMs` until stop() or `maxMs` elapses
 * (Telegram clears an action after ~5 s, so a long turn needs it re-sent). Errors from
 * `send` are swallowed. Timers are unref'd.
 */
export function startChatActionKeepAlive(send: () => Promise<unknown> | unknown, opts: { intervalMs: number; maxMs: number }): ChatActionKeepAlive {
  let active = true;
  const tick = () => {
    if (!active) return;
    try {
      void Promise.resolve(send()).catch(() => {});
    } catch {
      /* best-effort */
    }
  };
  const interval = setInterval(tick, opts.intervalMs);
  const cap = setTimeout(() => ka.stop(), opts.maxMs);
  (interval as { unref?: () => void }).unref?.();
  (cap as { unref?: () => void }).unref?.();
  const ka: ChatActionKeepAlive = {
    stop() {
      if (!active) return;
      active = false;
      clearInterval(interval);
      clearTimeout(cap);
    },
    get active() {
      return active;
    },
  };
  tick();
  return ka;
}

export class TelegramChannel extends ChannelBase implements Channel {
  readonly name = "Telegram";
  readonly capabilities: ChannelCapabilities = { markdown: "none", maxLength: TELEGRAM_MAX_LEN, images: true, inbound: true };
  readonly requirements = [...telegramRequirements, ownerRequirement("telegram", "Your own chat id (default recipient)", "123456789")];
  private bot: Bot | null = null;
  private running: Promise<void> | null = null;
  /** Set when the poller died after start(); surfaced via status() so the host can restart. */
  private dead: string | null = null;
  /** Date.now() when bot.start() was invoked for the current Bot (null once stopped). */
  private startedAt: number | null = null;
  /** True between grammy's onStart callback (getMe + deleteWebhook done, updates flowing) and stop/death. */
  private polling = false;
  /** Startup watchdog: ticks every WATCHDOG_INTERVAL_MS until onStart fires or stop() is called. */
  private watchdog: ReturnType<typeof setInterval> | null = null;
  /** Pending restart scheduled by the watchdog or by a non-401 polling death. */
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  /** Date.now() of the last watchdog-triggered restart; restarts are capped at one per RESTART_MIN_GAP_MS. */
  private lastRestartAt = 0;
  private restarting = false;
  /** Live "recording voice…" indicators by chat id (voice note in, spoken reply expected). */
  private voiceIndicators = new Map<string, ChatActionKeepAlive>();

  /** Timing knobs (ms); overridable for tests. */
  static WATCHDOG_INTERVAL_MS = 15_000;
  static START_TIMEOUT_MS = 60_000;
  static RESTART_MIN_GAP_MS = 60_000;
  static DEATH_RESTART_DELAY_MS = 15_000;
  static STOP_TIMEOUT_MS = 10_000;
  /** Re-send "record_voice" this often (Telegram clears it after ~5 s), for at most VOICE_INDICATOR_MAX_MS. */
  static VOICE_INDICATOR_INTERVAL_MS = 4_000;
  static VOICE_INDICATOR_MAX_MS = 10 * 60_000;

  constructor() {
    super("telegram");
  }

  status(ctx: ConnectorContext): ConnectorStatus {
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    if (!token) return { state: "needs_setup", detail: "Missing Telegram bot token (secret `telegram.botToken`) — create a bot with @BotFather.", missing: [TELEGRAM_TOKEN_KEY] };
    if (this.dead) return { state: "error", detail: `Telegram polling stopped: ${this.dead}` };
    const allow = getAllowlist(ctx, this.id);
    const paired = `${allow.length} paired chat(s)${allow.length ? "" : " — message the bot to receive a pairing code"}.`;
    if (this.bot && !this.polling) {
      const secs = this.startedAt ? Math.max(0, Math.round((Date.now() - this.startedAt) / 1000)) : 0;
      return { state: "ready", detail: `Token present; starting (waiting for Telegram, ${secs} s); ${paired}` };
    }
    const live = this.bot ? "polling" : "not started";
    return { state: "ready", detail: `Token present; ${live}; ${paired}` };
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
            await this.handlePairedMessage(like, inbound);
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
      this.polling = false;
      this.startedAt = Date.now();
      this.clearRestartTimer();
      this.running = bot
        .start({
          allowed_updates: ["message"],
          onStart: (me) => {
            if (this.bot !== bot) return;
            this.polling = true;
            this.clearWatchdog();
            ctx.log("info", `telegram channel polling as @${me.username}`);
          },
        })
        .catch((e) => {
          const msg = errMsg(e);
          if (this.bot !== bot) {
            // Superseded by stop() or a watchdog restart: grammy aborts the old setup with an AbortError.
            ctx.log("debug", "telegram: discarded poller ended", { error: msg });
            return;
          }
          this.logError("long polling stopped", e);
          const unauthorized = /401|unauthorized/i.test(msg);
          if (unauthorized) ctx.log("error", "telegram bot token rejected by Telegram (401) — regenerate it with @BotFather");
          this.dead = msg;
          this.bot = null;
          this.polling = false;
          this.startedAt = null;
          this.clearWatchdog();
          // A rejected token is terminal; anything else (network, 5xx) gets a fresh Bot after a short pause.
          if (!unauthorized) this.scheduleRestart(TelegramChannel.DEATH_RESTART_DELAY_MS, `long polling died (${msg})`);
        });
      this.armWatchdog(bot);
    } catch (e) {
      this.logError("failed to start", e);
      this.bot = null;
      this.polling = false;
      this.startedAt = null;
      this.clearWatchdog();
    }
  }

  /**
   * A message from a paired chat: transcribe voice/audio, then hand it to the host. For a voice
   * note that will get a spoken reply, "recording voice…" shows at once and is kept up until the
   * host reports the turn handled (or send() delivers the reply). The host's handling is NOT
   * awaited: grammy processes updates sequentially and a whole agent turn would block the poller.
   */
  async handlePairedMessage(like: TelegramMessageLike, inbound: InboundMessage, deps: { getFile?: (id: string) => Promise<Uint8Array> } = {}): Promise<void> {
    const receivedAt = Date.now();
    const ctx = this.requireCtx();
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    const chatId = like.chat.id;
    const expectVoiceReply = !!like.voice && !!ctx.synthesize && telegramVoiceReplyMode(ctx) !== "off";
    if (expectVoiceReply) this.beginVoiceIndicator(chatId);
    const indicator = expectVoiceReply ? this.voiceIndicators.get(String(chatId)) : undefined;
    // End only our own indicator: a newer voice note on the same chat may have replaced it.
    const endOurs = () => {
      if (indicator && this.voiceIndicators.get(String(chatId)) === indicator) this.endVoiceIndicator(chatId);
    };
    let enriched: InboundMessage;
    try {
      // Only paired chats get their audio downloaded; unpaired traffic never touches the file API.
      enriched = (like.voice || like.audio) && ctx.transcribe && transcribeVoiceEnabled(ctx)
        ? await enrichTelegramVoice(inbound, like, {
            getFile: deps.getFile ?? ((id) => (token ? telegramGetFile(token, id) : Promise.reject(new Error("Telegram bot token missing")))),
            transcribe: ctx.transcribe,
            log: ctx.log,
            receivedAt,
            onStart: expectVoiceReply || !token ? undefined : () => sendTelegramChatAction(token, chatId, "typing").catch(() => {}),
          })
        : inbound;
    } catch (e) {
      endOurs();
      throw e;
    }
    if (!indicator) {
      this.dispatch(enriched);
      return;
    }
    void this.dispatchTracked(enriched).finally(endOurs);
  }

  /** Show "recording voice…" in `chatId`, re-sent until endVoiceIndicator()/send()/stop() or the hard cap. Replaces any existing one. */
  beginVoiceIndicator(chatId: string | number): void {
    const token = this.ctx ? secretOrSetting(this.ctx, TELEGRAM_TOKEN_KEY) : undefined;
    if (!token) return;
    const key = String(chatId);
    this.voiceIndicators.get(key)?.stop();
    const ka = startChatActionKeepAlive(() => sendTelegramChatAction(token, chatId, "record_voice"), {
      intervalMs: TelegramChannel.VOICE_INDICATOR_INTERVAL_MS,
      maxMs: TelegramChannel.VOICE_INDICATOR_MAX_MS,
    });
    this.voiceIndicators.set(key, ka);
  }

  endVoiceIndicator(chatId: string | number): void {
    const key = String(chatId);
    this.voiceIndicators.get(key)?.stop();
    this.voiceIndicators.delete(key);
  }

  async stop(): Promise<void> {
    for (const ka of this.voiceIndicators.values()) ka.stop();
    this.voiceIndicators.clear();
    this.clearWatchdog();
    this.clearRestartTimer();
    const bot = this.bot;
    this.bot = null;
    this.polling = false;
    this.startedAt = null;
    if (!bot) return;
    try {
      await bot.stop();
      await this.running;
    } catch (e) {
      this.logError("stop failed", e);
    }
  }

  // ---------------------------------------------------------------------------
  // startup watchdog
  // ---------------------------------------------------------------------------
  // grammy wraps its setup (getMe + deleteWebhook) in an exponential backoff that grows to
  // 20 minutes, so a Bot started while Telegram is unreachable can sit silent long after the
  // network returns. If onStart has not fired within START_TIMEOUT_MS we throw that Bot away
  // and start a fresh one (fresh backoff). Restarts are capped at one per RESTART_MIN_GAP_MS
  // and continue indefinitely; nothing here ever throws.

  private armWatchdog(bot: Bot): void {
    this.clearWatchdog();
    const t = setInterval(() => {
      if (this.bot !== bot || this.polling || this.restarting || this.startedAt === null) {
        if (this.bot !== bot || this.polling) this.clearWatchdog();
        return;
      }
      const now = Date.now();
      const waited = now - this.startedAt;
      if (waited < TelegramChannel.START_TIMEOUT_MS) return;
      if (now - this.lastRestartAt < TelegramChannel.RESTART_MIN_GAP_MS) return;
      const secs = Math.round(TelegramChannel.START_TIMEOUT_MS / 1000);
      this.ctx?.log("warn", `telegram: polling did not start within ${secs} s (Telegram unreachable); restarting poller`, { waitedMs: waited });
      void this.restartPoller(bot);
    }, TelegramChannel.WATCHDOG_INTERVAL_MS);
    (t as { unref?: () => void }).unref?.();
    this.watchdog = t;
  }

  private clearWatchdog(): void {
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
  }

  /** Schedule a fresh start() after `delayMs` (used after a non-401 polling death). Replaces any pending restart. */
  private scheduleRestart(delayMs: number, why: string): void {
    this.clearRestartTimer();
    const t = setTimeout(() => {
      this.restartTimer = null;
      if (this.bot || this.restarting) return;
      this.ctx?.log("info", `telegram: restarting poller after ${Math.round(delayMs / 1000)} s — ${why}`);
      void this.restartPoller(null);
    }, delayMs);
    (t as { unref?: () => void }).unref?.();
    this.restartTimer = t;
  }

  /** Stop `bot` (if it is still ours), discard it and call start() again with a brand-new Bot. Never throws. */
  private async restartPoller(bot: Bot | null): Promise<void> {
    if (this.restarting) return;
    const ctx = this.ctx;
    const onInbound = this.onInbound;
    if (!ctx || !onInbound) return;
    this.restarting = true;
    this.lastRestartAt = Date.now();
    this.clearWatchdog();
    try {
      if (bot && this.bot === bot) {
        this.bot = null;
        this.polling = false;
        this.startedAt = null;
        // grammy's stop() makes one more getUpdates call to persist the offset; with Telegram
        // unreachable that can hang for minutes, so wait at most STOP_TIMEOUT_MS before moving on.
        try {
          await withTimeout(bot.stop(), TelegramChannel.STOP_TIMEOUT_MS);
        } catch (e) {
          this.logError("stop during restart failed", e);
        }
      }
      if (this.bot) return; // someone else started a Bot while we were stopping
      await this.start(ctx, onInbound);
    } catch (e) {
      this.logError("restart failed", e);
    } finally {
      this.restarting = false;
    }
  }

  async send(target: string | undefined, msg: Parameters<Channel["send"]>[1]): Promise<void> {
    const ctx = this.requireCtx();
    const token = secretOrSetting(ctx, TELEGRAM_TOKEN_KEY);
    if (!token) throw new Error("Telegram bot token missing (secret `telegram.botToken`).");
    const chatId = this.resolveTarget(target, msg);
    try {
      const text = plainify(msg.text);
      const wantVoice = !!text && !!(ctx.synthesize || ctx.synthesizeVoiceNotes) && wantsTelegramVoice(telegramVoiceReplyMode(ctx), msg);
      const voiceOnly = wantVoice && telegramVoiceOnly(ctx);
      // Voice-only: the spoken reply replaces the text. Unless every note went out (nothing sent, or a later
      // note failed) the FULL text follows — the user must never lose part of a reply; repeating what an
      // earlier note already said is the lesser evil.
      let notes = voiceOnly ? await this.sendVoiceNotes(token, chatId, msg.text, msg) : { sent: 0, complete: false };
      // Text first (default): the reply stays searchable and quotable; the voice notes are a bonus.
      if (text && !notes.complete) await sendTelegramText(token, chatId, text);
      for (const img of msg.images ?? []) {
        try {
          await sendTelegramPhoto(token, chatId, img.dataBase64, img.mediaType);
        } catch (e) {
          this.logError("sendPhoto failed", e);
        }
      }
      if (wantVoice && !voiceOnly) notes = await this.sendVoiceNotes(token, chatId, msg.text, msg);
      ctx.log("debug", "telegram sent", { chat: maskId(chatId), chars: text.length, images: msg.images?.length ?? 0, voice: notes.complete, notes: notes.sent, voiceOnly });
    } finally {
      // The reply is out (or failed): drop "recording voice…" — unless more of it is still coming.
      if (!msg.interim) this.endVoiceIndicator(chatId);
    }
  }

  /**
   * Best-effort spoken rendition of a reply as 1..n voice notes, uploaded strictly in order (never throws):
   * "recording" indicator → each note as it becomes ready → sendVoice. `complete` = the last note went out.
   * Uses ctx.synthesizeVoiceNotes when present, else one note from ctx.synthesize.
   */
  private async sendVoiceNotes(token: string, chatId: string, text: string, msg: Pick<OutboundMessage, "onVoiceProgress">): Promise<{ sent: number; complete: boolean }> {
    const ctx = this.requireCtx();
    const t0 = Date.now();
    let sent = 0;
    let seconds = 0;
    let complete = false;
    // Instrumentation only: an observer that throws must not cost the user their reply.
    const progress = (stage: "synthesized" | "uploaded", n: { index: number; last: boolean }) => {
      try {
        msg.onVoiceProgress?.({ stage, index: n.index, last: n.last, at: Date.now() });
      } catch {
        /* ignore */
      }
    };
    const synthesize = ctx.synthesize;
    const single = async function* () {
      const out = await synthesize!(text);
      yield { ...out, index: 0, last: true };
    };
    try {
      await sendTelegramChatAction(token, chatId, "record_voice").catch(() => {});
      const notes = ctx.synthesizeVoiceNotes ? ctx.synthesizeVoiceNotes(text, { chunking: telegramVoiceChunking(ctx) }) : single();
      for await (const n of notes) {
        if (!n.audio.byteLength) break;
        progress("synthesized", n);
        await sendTelegramVoice(token, chatId, n.audio, { durationSec: n.durationSec });
        sent++;
        seconds += n.durationSec;
        progress("uploaded", n);
        if (n.last) {
          complete = true;
          break;
        }
        // Posting a message clears the chat action, and the next note is still being prepared.
        await sendTelegramChatAction(token, chatId, "record_voice").catch(() => {});
      }
      if (complete) ctx.log("info", "telegram: sent voice reply", { chat: maskId(chatId), notes: sent, seconds: Math.round(seconds), ms: Date.now() - t0 });
      else ctx.log("warn", "telegram: voice reply incomplete; the text reply stands", { chat: maskId(chatId), sent, ms: Date.now() - t0 });
      return { sent, complete };
    } catch (e) {
      ctx.log("warn", "telegram: voice reply failed; the text reply stands", { error: shortReason(e), sent, ms: Date.now() - t0 });
      return { sent, complete: false };
    }
  }
}
