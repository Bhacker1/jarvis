// Telegram multi-note voice replies: TelegramChannel.send() with a fake ctx.synthesizeVoiceNotes
// (an async generator the test controls) and a stubbed Bot API (globalThis.fetch) — notes in
// order with the "recording" action re-sent between them, voice-only fallback to the full text,
// progress callbacks, and the telegram.voiceTurn.chunking setting. No grammy, no network.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectorContext, OutboundMessage } from "@jarvis/core";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { addToAllowlist } from "../pairing";
import { TelegramChannel, telegramVoiceChunking } from "../telegram";

const token = "123456:SECRET-TOKEN";
const note1 = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1]);
const note2 = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 2, 2]);

type Note = { audio: Uint8Array; mediaType: string; durationSec: number; index: number; last: boolean };
type Progress = Parameters<NonNullable<OutboundMessage["onVoiceProgress"]>>[0];

/** Records every Bot API call (method name + body/form) and answers ok — or not ok for the Nth sendVoice in `failVoiceAt`. */
function stubBotApi(failVoiceAt?: number) {
  const calls: { method: string; body: unknown }[] = [];
  let voices = 0;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    expect(url).toContain(`/bot${token}/`);
    const method = url.slice(url.lastIndexOf("/") + 1);
    if (method === "sendVoice" && ++voices === failVoiceAt) {
      return new Response(JSON.stringify({ ok: false, description: "Bad Request: upload failed" }), { status: 400 });
    }
    const body = init?.body instanceof FormData ? Object.fromEntries(init.body.entries()) : typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, body });
    return new Response(JSON.stringify({ ok: true, result: method === "sendChatAction" ? true : { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const twoNotes: Note[] = [
  { audio: note1, mediaType: "audio/ogg", durationSec: 3.2, index: 0, last: false },
  { audio: note2, mediaType: "audio/ogg", durationSec: 9.6, index: 1, last: true },
];

function setup(opts: { settings?: Record<string, unknown>; notes?: Note[]; throwAfter?: number; noNotes?: boolean } = {}) {
  const t = makeTestCtx({ secrets: { "telegram.botToken": token }, settings: opts.settings ?? {} });
  const notesCalls: { text: string; opts: unknown }[] = [];
  const synthCalls: string[] = [];
  const notes = opts.notes ?? twoNotes;
  const synthesizeVoiceNotes: NonNullable<ConnectorContext["synthesizeVoiceNotes"]> = async function* (text, o) {
    notesCalls.push({ text, opts: o });
    for (let i = 0; i < notes.length; i++) {
      if (opts.throwAfter === i) throw new Error("kokoro crashed");
      yield notes[i]!;
    }
  };
  const synthesize: ConnectorContext["synthesize"] = async (text) => {
    synthCalls.push(text);
    return { audio: note1, mediaType: "audio/ogg", durationSec: 4.6 };
  };
  const ctx: ConnectorContext = { ...t.connectorCtx, synthesize, ...(opts.noNotes ? {} : { synthesizeVoiceNotes }) };
  addToAllowlist(ctx, "telegram", "4242");
  const tg = new TelegramChannel();
  tg.attach(ctx);
  return { tg, ctx, logs: t.logs, notesCalls, synthCalls };
}

describe("TelegramChannel.send multi-note voice replies", () => {
  const realFetch = globalThis.fetch;
  let api: { method: string; body: unknown }[];
  beforeEach(() => {
    api = stubBotApi();
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  test("two notes (text first): text, recording, note 1, recording again, note 2 — progress in order", async () => {
    const { tg, notesCalls, synthCalls, logs } = setup();
    const progress: Progress[] = [];
    await tg.send("4242", { text: "**Good evening**, sir.", voice: true, onVoiceProgress: (e) => progress.push(e) });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction", "sendVoice", "sendChatAction", "sendVoice"]);
    expect(api[1]!.body).toEqual({ chat_id: "4242", action: "record_voice" });
    expect(api[3]!.body).toEqual({ chat_id: "4242", action: "record_voice" });
    const [a, b] = [api[2]!.body as Record<string, unknown>, api[4]!.body as Record<string, unknown>];
    expect(a.duration).toBe("3");
    expect(b.duration).toBe("10");
    expect((a.voice as File).size).toBe(note1.byteLength);
    expect((b.voice as File).size).toBe(note2.byteLength);
    expect(progress.map((p) => [p.stage, p.index, p.last])).toEqual([
      ["synthesized", 0, false],
      ["uploaded", 0, false],
      ["synthesized", 1, true],
      ["uploaded", 1, true],
    ]);
    expect(progress.every((p) => typeof p.at === "number" && p.at > 0)).toBe(true);
    expect(notesCalls).toEqual([{ text: "**Good evening**, sir.", opts: { chunking: "auto" } }]);
    expect(synthCalls).toEqual([]);
    const info = logs.find((l) => l.level === "info" && /sent voice reply/.test(l.msg));
    expect(info?.extra).toMatchObject({ notes: 2, seconds: 13 });
    expect(logs.find((l) => l.msg === "telegram sent")?.extra).toMatchObject({ voice: true, notes: 2, voiceOnly: false });
  });

  test("telegram.voiceTurn.chunking = single is passed to the synthesizer", async () => {
    const { tg, notesCalls } = setup({ settings: { "telegram.voiceTurn.chunking": "single" } });
    await tg.send("4242", { text: "hello", voice: true });
    expect(notesCalls.map((c) => c.opts)).toEqual([{ chunking: "single" }]);
  });

  test("voice-only, every note delivered → no text at all", async () => {
    const { tg } = setup({ settings: { "telegram.voiceOnly": true } });
    await tg.send("4242", { text: "hello", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendVoice", "sendChatAction", "sendVoice"]);
  });

  test("voice-only, synthesis throws before the first note → the full text is sent", async () => {
    const { tg, logs } = setup({ settings: { "telegram.voiceOnly": true }, throwAfter: 0 });
    await tg.send("4242", { text: "hello there", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendMessage"]);
    expect(api[1]!.body).toMatchObject({ text: "hello there" });
    expect(logs.find((l) => l.level === "warn" && /voice reply failed/.test(l.msg))?.extra).toMatchObject({ error: "kokoro crashed", sent: 0 });
  });

  test("voice-only, the second upload fails → note 1 stands and the FULL text follows", async () => {
    api = stubBotApi(2);
    const { tg, logs } = setup({ settings: { "telegram.voiceOnly": true } });
    await tg.send("4242", { text: "hello there", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendVoice", "sendChatAction", "sendMessage"]);
    expect(api[3]!.body).toMatchObject({ text: "hello there" });
    expect(logs.find((l) => l.level === "warn" && /voice reply failed/.test(l.msg))?.extra).toMatchObject({ sent: 1 });
    expect(logs.find((l) => l.msg === "telegram sent")?.extra).toMatchObject({ voice: false, notes: 1 });
  });

  test("voice-only, synthesis throws after note 1 → the full text follows", async () => {
    const { tg } = setup({ settings: { "telegram.voiceOnly": true }, throwAfter: 1 });
    await tg.send("4242", { text: "hello there", voice: true });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendVoice", "sendChatAction", "sendMessage"]);
    expect(api[3]!.body).toMatchObject({ text: "hello there" });
  });

  test("no ctx.synthesizeVoiceNotes → one note from ctx.synthesize (same calls as before)", async () => {
    const { tg, synthCalls } = setup({ noNotes: true });
    const progress: Progress[] = [];
    await tg.send("4242", { text: "hello", voice: true, onVoiceProgress: (e) => progress.push(e) });
    expect(api.map((c) => c.method)).toEqual(["sendMessage", "sendChatAction", "sendVoice"]);
    expect((api[2]!.body as Record<string, unknown>).duration).toBe("5");
    expect(synthCalls).toEqual(["hello"]);
    expect(progress.map((p) => [p.stage, p.index, p.last])).toEqual([
      ["synthesized", 0, true],
      ["uploaded", 0, true],
    ]);
  });

  test("a throwing onVoiceProgress does not break delivery", async () => {
    const { tg } = setup({ settings: { "telegram.voiceOnly": true } });
    await tg.send("4242", {
      text: "hello",
      voice: true,
      onVoiceProgress: () => {
        throw new Error("observer bug");
      },
    });
    expect(api.map((c) => c.method)).toEqual(["sendChatAction", "sendVoice", "sendChatAction", "sendVoice"]);
  });

  test("interim message: notes are delivered and a running voice indicator stays up", async () => {
    const { tg } = setup();
    tg.beginVoiceIndicator("4242");
    try {
      await tg.send("4242", { text: "One moment, sir.", voice: true, interim: true });
      expect(api.filter((c) => c.method === "sendVoice").length).toBe(2);
      expect((tg as unknown as { voiceIndicators: Map<string, unknown> }).voiceIndicators.has("4242")).toBe(true);
    } finally {
      tg.endVoiceIndicator("4242");
    }
  });
});

describe("telegram.voiceTurn.chunking helper", () => {
  const ctx = (v: unknown) => ({ getSetting: <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T)) });
  test("defaults to auto; only 'single' (any case/whitespace) yields single", () => {
    expect(telegramVoiceChunking(ctx(undefined))).toBe("auto");
    expect(telegramVoiceChunking(ctx("single"))).toBe("single");
    expect(telegramVoiceChunking(ctx(" Single "))).toBe("single");
    expect(telegramVoiceChunking(ctx("auto"))).toBe("auto");
    expect(telegramVoiceChunking(ctx("junk"))).toBe("auto");
    expect(telegramVoiceChunking(ctx(42))).toBe("auto");
    expect(telegramVoiceChunking(ctx(null))).toBe("auto");
  });
});
