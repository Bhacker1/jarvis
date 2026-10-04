// Telegram voice replies: TelegramChannel.send() with a fake ctx.synthesize and a
// stubbed Bot API (globalThis.fetch) — text first, then a voice note; failures and
// the telegram.voiceReplies setting. No grammy, no network.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectorContext } from "@jarvis/core";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { addToAllowlist } from "../pairing";
import { isSpokenInbound, TelegramChannel, telegramVoiceOnly, telegramVoiceReplyMode, wantsTelegramVoice } from "../telegram";

const token = "123456:SECRET-TOKEN";
const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);

/** Records every Bot API call (method name + body/form) and answers ok. */
function stubBotApi() {
  const calls: { method: string; body: unknown }[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    expect(url).toContain(`/bot${token}/`);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = init?.body instanceof FormData ? Object.fromEntries(init.body.entries()) : typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: method === "sendChatAction" ? true : { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

function setup(opts: { setting?: string; voiceOnly?: boolean; synthesize?: ConnectorContext["synthesize"] | null } = {}) {
  const t = makeTestCtx({ secrets: { "telegram.botToken": token }, settings: { ...(opts.setting ? { "telegram.voiceReplies": opts.setting } : {}), ...(opts.voiceOnly !== undefined ? { "telegram.voiceOnly": opts.voiceOnly } : {}) } });
  const synthCalls: string[] = [];
  const synthesize: ConnectorContext["synthesize"] = async (text) => {
    synthCalls.push(text);
    return { audio: ogg, mediaType: "audio/ogg", durationSec: 4.6 };
  };
  const ctx: ConnectorContext = { ...t.connectorCtx, ...(opts.synthesize === null ? {} : { synthesize: opts.synthesize ?? synthesize }) };
  addToAllowlist(ctx, "telegram", "4242");
  const tg = new TelegramChannel();
  tg.attach(ctx);
  return { tg, ctx, logs: t.logs, synthCalls };
}

describe("TelegramChannel.send voice replies", () => {
  const realFetch = globalThis.fetch;
  let api: { method: string; body: unknown }[];
  beforeEach(() => {
    api = stubBotApi();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("voice:true (mirror) → text first, recording indicator, then sendVoice with duration", async () => {
    const { tg, synthCalls, logs } = setup();
    await tg.send("4242", { text: "**Good evening**, sir. All quiet.", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction", "sendVoice"]);
    expect(api[0]!.body).toMatchObject({ chat_id: "4242", text: "Good evening, sir. All quiet." });
    expect(api[1]!.body).toEqual({ chat_id: "4242", action: "record_voice" });
    const form = api[2]!.body as Record<string, unknown>;
    expect(form.chat_id).toBe("4242");
    expect(form.duration).toBe("5");
    expect((form.voice as File).name).toBe("reply.ogg");
    // The synthesiser receives the original (markdown) text; it strips markup itself.
    expect(synthCalls).toEqual(["**Good evening**, sir. All quiet."]);
    expect(logs.some((l) => l.level === "info" && /sent voice reply/.test(l.msg))).toBe(true);
  });

  test("synthesis failure keeps the text reply and logs a warning (send resolves)", async () => {
    const { tg, logs } = setup({
      synthesize: async () => {
        throw new Error("ffmpeg not found — brew install ffmpeg");
      },
    });
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction"]);
    const warn = logs.find((l) => l.level === "warn" && /voice reply failed/.test(l.msg));
    expect(warn?.extra?.error).toBe("ffmpeg not found — brew install ffmpeg");
    expect(JSON.stringify(logs)).not.toContain("SECRET-TOKEN");
  });

  test("upload failure is swallowed the same way", async () => {
    const { tg, logs } = setup();
    const ok = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/sendVoice")) return new Response(JSON.stringify({ ok: false, description: "Bad Request: VOICE_MESSAGES_FORBIDDEN" }), { status: 400 });
      return ok(input, init);
    }) as typeof fetch;
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction"]);
    expect(logs.some((l) => l.level === "warn" && /VOICE_MESSAGES_FORBIDDEN/.test(String(l.extra?.error)))).toBe(true);
  });

  test("setting off: synthesize is never called, even with voice:true", async () => {
    const { tg, synthCalls } = setup({ setting: "off" });
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendMessage"]);
    expect(synthCalls).toEqual([]);
  });

  test("setting always: a voice note even for a typed inbound (no voice flag)", async () => {
    const { tg, synthCalls } = setup({ setting: "always" });
    await tg.send("4242", { text: "hello" });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction", "sendVoice"]);
    expect(synthCalls).toEqual(["hello"]);
  });

  test("no voice flag (mirror) → text only; no ctx.synthesize → text only", async () => {
    const a = setup();
    await a.tg.send("4242", { text: "hello" });
    expect(api.map((c) => c.method)).toEqual(["sendMessage"]);
    expect(a.synthCalls).toEqual([]);
    api.length = 0;
    const b = setup({ synthesize: null });
    await b.tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendMessage"]);
  });

  test("voiceOnly: a spoken reply replaces the text (no sendMessage)", async () => {
    const { tg, synthCalls } = setup({ voiceOnly: true });
    await tg.send("4242", { text: "**Good evening**, sir.", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendVoice"]);
    expect(synthCalls).toEqual(["**Good evening**, sir."]);
  });

  test("voiceOnly: typed inbound under mirror still gets plain text", async () => {
    const { tg, synthCalls } = setup({ voiceOnly: true });
    await tg.send("4242", { text: "hello" });
    expect(api.map((c) => c.method)).toEqual(["sendMessage"]);
    expect(synthCalls).toEqual([]);
  });

  test("voiceOnly: when synthesis fails the text is sent instead", async () => {
    const { tg, logs } = setup({
      voiceOnly: true,
      synthesize: async () => {
        throw new Error("kokoro not loaded");
      },
    });
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendMessage"]);
    expect(logs.some((l) => l.level === "warn" && /voice reply failed/.test(l.msg))).toBe(true);
  });

  test("voiceOnly: when the upload fails the text is sent instead", async () => {
    const { tg } = setup({ voiceOnly: true });
    const ok = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/sendVoice")) return new Response(JSON.stringify({ ok: false, description: "Bad Request: VOICE_MESSAGES_FORBIDDEN" }), { status: 400 });
      return ok(input, init);
    }) as typeof fetch;
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendMessage"]);
  });

  test("image-only messages never get a voice note", async () => {
    const { tg, synthCalls } = setup({ setting: "always" });
    await tg.send("4242", { text: "", images: [{ mediaType: "image/png", dataBase64: "AA==" }] });
    expect(api.map((c) => c.method)).toEqual(["sendPhoto"]);
    expect(synthCalls).toEqual([]);
  });
});

describe("telegram.voiceReplies helpers", () => {
  const ctx = (v: unknown) => ({ getSetting: <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T)) });
  test("mode defaults to mirror and tolerates casing/whitespace/junk", () => {
    expect(telegramVoiceReplyMode(ctx(undefined))).toBe("mirror");
    expect(telegramVoiceReplyMode(ctx("off"))).toBe("off");
    expect(telegramVoiceReplyMode(ctx(" Always "))).toBe("always");
    expect(telegramVoiceReplyMode(ctx("yes"))).toBe("mirror");
    expect(telegramVoiceReplyMode(ctx(null))).toBe("mirror");
  });
  test("wantsTelegramVoice", () => {
    expect(wantsTelegramVoice("off", { voice: true })).toBe(false);
    expect(wantsTelegramVoice("mirror", { voice: true })).toBe(true);
    expect(wantsTelegramVoice("mirror", {})).toBe(false);
    expect(wantsTelegramVoice("always", {})).toBe(true);
  });
  test("telegramVoiceOnly: false by default; accepts boolean and string forms", () => {
    expect(telegramVoiceOnly(ctx(undefined))).toBe(false);
    expect(telegramVoiceOnly(ctx(true))).toBe(true);
    expect(telegramVoiceOnly(ctx(" On "))).toBe(true);
    expect(telegramVoiceOnly(ctx("false"))).toBe(false);
    expect(telegramVoiceOnly(ctx("junk"))).toBe(false);
  });
  test("isSpokenInbound: marker or voice attachment", () => {
    expect(isSpokenInbound({ text: "[voice note, 7s] hello" })).toBe(true);
    expect(isSpokenInbound({ text: 'listen\n[voice note, 7s] hello' })).toBe(true);
    expect(isSpokenInbound({ text: "[voice] (transcription failed: x)", attachments: [{ name: "voice:VF1", mediaType: "audio/ogg" }] })).toBe(true);
    expect(isSpokenInbound({ text: "I sent a [voice note, 7s] earlier" })).toBe(false);
    expect(isSpokenInbound({ text: "[audio, 61s] memo", attachments: [{ name: "memo.m4a", mediaType: "audio/mp4" }] })).toBe(false);
  });
});
