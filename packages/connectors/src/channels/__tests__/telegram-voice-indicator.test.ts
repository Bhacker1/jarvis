// Telegram "recording voice…" indicator: startChatActionKeepAlive, and TelegramChannel's
// handlePairedMessage / send() / stop() keeping it up for exactly as long as a voice-note
// turn is in flight. Stubbed Bot API (globalThis.fetch), tiny real timers. No grammy, no network.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { ConnectorContext, InboundMessage } from "@jarvis/core";
import { makeTestCtx } from "../../_util/sys-test-ctx";
import { addToAllowlist } from "../pairing";
import { enrichTelegramVoice, normalizeTelegramMessage, startChatActionKeepAlive, TelegramChannel, type TelegramMessageLike } from "../telegram";

const token = "123456:SECRET-TOKEN";
const ogg = new Uint8Array([0x4f, 0x67, 0x67, 0x53, 1, 2, 3]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const INTERVAL = 15;
const MAX = 80;

type Call = { method: string; body: unknown; at: number };

/** Records every Bot API call and answers ok (or `{ok:false}` for methods in `fail`). */
function stubBotApi(fail: Set<string> = new Set()) {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    expect(url).toContain(`/bot${token}/`);
    const method = url.slice(url.lastIndexOf("/") + 1);
    const body = init?.body instanceof FormData ? Object.fromEntries(init.body.entries()) : typeof init?.body === "string" ? JSON.parse(init.body) : init?.body;
    calls.push({ method, body, at: Date.now() });
    if (fail.has(method)) return new Response(JSON.stringify({ ok: false, description: "Bad Request: chat not found" }), { status: 400, headers: { "content-type": "application/json" } });
    return new Response(JSON.stringify({ ok: true, result: method === "sendChatAction" ? true : { message_id: calls.length } }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return calls;
}

const actions = (calls: Call[]) => calls.filter((c) => c.method === "sendChatAction").map((c) => (c.body as { action: string }).action);

function setup(opts: { setting?: string; synthesize?: boolean; sttDelayMs?: number } = {}) {
  const t = makeTestCtx({ secrets: { "telegram.botToken": token }, settings: opts.setting ? { "telegram.voiceReplies": opts.setting } : {} });
  const stt = { started: 0, done: 0, doneAt: 0 };
  const transcribe: ConnectorContext["transcribe"] = async () => {
    stt.started++;
    await sleep(opts.sttDelayMs ?? 40);
    stt.done++;
    stt.doneAt = Date.now();
    return { text: "what's the weather", durationSec: 3 };
  };
  const synthesize: ConnectorContext["synthesize"] = async () => ({ audio: ogg, mediaType: "audio/ogg", durationSec: 2 });
  const ctx: ConnectorContext = { ...t.connectorCtx, transcribe, ...(opts.synthesize === false ? {} : { synthesize }) };
  addToAllowlist(ctx, "telegram", "4242");
  const tg = new TelegramChannel();
  tg.attach(ctx);
  const inbound: InboundMessage[] = [];
  const setHandler = (h: (m: InboundMessage) => void | Promise<void>) => {
    (tg as unknown as { onInbound: typeof h }).onInbound = (m) => {
      inbound.push(m);
      return h(m);
    };
  };
  setHandler(() => {});
  return { tg, ctx, logs: t.logs, stt, inbound, setHandler };
}

const base: TelegramMessageLike = { message_id: 7, date: 1, chat: { id: 4242, type: "private" }, from: { id: 4242, first_name: "Tony" } };
const voiceMsg: TelegramMessageLike = { ...base, voice: { file_id: "VF1", mime_type: "audio/ogg", duration: 3 } };
const getFile = async () => ogg;

async function handle(tg: TelegramChannel, like: TelegramMessageLike) {
  await tg.handlePairedMessage(like, normalizeTelegramMessage(like, "telegram")!, { getFile });
}

describe("startChatActionKeepAlive", () => {
  test("sends at once, repeats at the interval, stops on stop() (idempotent)", async () => {
    let n = 0;
    const ka = startChatActionKeepAlive(() => void n++, { intervalMs: INTERVAL, maxMs: 10_000 });
    expect(n).toBe(1);
    expect(ka.active).toBe(true);
    await sleep(INTERVAL * 3 + 5);
    expect(n).toBeGreaterThanOrEqual(3);
    ka.stop();
    ka.stop();
    expect(ka.active).toBe(false);
    const after = n;
    await sleep(INTERVAL * 3);
    expect(n).toBe(after);
  });

  test("auto-stops after maxMs", async () => {
    let n = 0;
    const ka = startChatActionKeepAlive(() => void n++, { intervalMs: INTERVAL, maxMs: MAX });
    await sleep(MAX + INTERVAL * 2);
    expect(ka.active).toBe(false);
    const after = n;
    await sleep(INTERVAL * 3);
    expect(n).toBe(after);
  });

  test("swallows a rejecting or throwing sender", async () => {
    let n = 0;
    const a = startChatActionKeepAlive(async () => {
      n++;
      throw new Error("network down");
    }, { intervalMs: INTERVAL, maxMs: 10_000 });
    const b = startChatActionKeepAlive(() => {
      n++;
      throw new Error("sync boom");
    }, { intervalMs: INTERVAL, maxMs: 10_000 });
    await sleep(INTERVAL * 2 + 5);
    a.stop();
    b.stop();
    expect(n).toBeGreaterThanOrEqual(4);
  });
});

describe("TelegramChannel voice indicator", () => {
  const realFetch = globalThis.fetch;
  const knobs = { interval: TelegramChannel.VOICE_INDICATOR_INTERVAL_MS, max: TelegramChannel.VOICE_INDICATOR_MAX_MS };
  let api: Call[];
  beforeEach(() => {
    api = stubBotApi();
    TelegramChannel.VOICE_INDICATOR_INTERVAL_MS = INTERVAL;
    TelegramChannel.VOICE_INDICATOR_MAX_MS = 10_000;
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
    TelegramChannel.VOICE_INDICATOR_INTERVAL_MS = knobs.interval;
    TelegramChannel.VOICE_INDICATOR_MAX_MS = knobs.max;
  });

  test("voice note: record_voice first (before transcription), repeated while the turn runs, stops once handled", async () => {
    const { tg, stt, inbound, setHandler } = setup();
    let finish!: () => void;
    setHandler(() => new Promise<void>((r) => (finish = r)));
    await handle(tg, voiceMsg);
    expect(stt.done).toBe(1);
    expect(api[0]).toMatchObject({ method: "sendChatAction", body: { chat_id: 4242, action: "record_voice" } });
    expect(api[0]!.at).toBeLessThan(stt.doneAt);
    expect(actions(api)).not.toContain("typing");
    expect(inbound).toHaveLength(1);
    expect(inbound[0]!.text).toContain("[voice note, 3s] what's the weather");
    // handlePairedMessage returned while the host is still working; the indicator keeps going.
    const before = actions(api).length;
    await sleep(INTERVAL * 4);
    expect(actions(api).length).toBeGreaterThan(before);
    expect(new Set(actions(api))).toEqual(new Set(["record_voice"]));
    finish();
    await sleep(5);
    const settled = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(settled);
  });

  test("legacy host (handler returns void) → indicator ends right after dispatch", async () => {
    const { tg } = setup();
    await handle(tg, voiceMsg);
    await sleep(1);
    const n = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(n);
    expect(actions(api)[0]).toBe("record_voice");
  });

  test("a final send() ends the indicator; interim:true leaves it running", async () => {
    const { tg, setHandler } = setup();
    setHandler(() => new Promise<void>(() => {})); // host never reports done
    await handle(tg, voiceMsg);
    await tg.send("4242", { text: "One moment, sir.", interim: true });
    let n = actions(api).length;
    await sleep(INTERVAL * 4);
    expect(actions(api).length).toBeGreaterThan(n);
    await tg.send("4242", { text: "Sunny, 21 degrees." });
    n = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(n);
  });

  test("a failing send() still ends the indicator and still throws", async () => {
    const { tg, setHandler } = setup();
    setHandler(() => new Promise<void>(() => {}));
    await handle(tg, voiceMsg);
    api = stubBotApi(new Set(["sendMessage"]));
    await expect(tg.send("4242", { text: "Sunny." })).rejects.toThrow(/chat not found/);
    const n = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(n);
  });

  test("stop() ends all indicators", async () => {
    const { tg, ctx, setHandler } = setup();
    addToAllowlist(ctx, "telegram", "5151");
    setHandler(() => new Promise<void>(() => {}));
    await handle(tg, voiceMsg);
    tg.beginVoiceIndicator(5151);
    await tg.stop();
    const n = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(n);
  });

  test("hard cap: the indicator gives up after VOICE_INDICATOR_MAX_MS", async () => {
    TelegramChannel.VOICE_INDICATOR_MAX_MS = MAX;
    const { tg, setHandler } = setup({ sttDelayMs: 1 });
    setHandler(() => new Promise<void>(() => {}));
    await handle(tg, voiceMsg);
    await sleep(MAX + INTERVAL * 2);
    const n = api.length;
    await sleep(INTERVAL * 4);
    expect(api.length).toBe(n);
  });

  test("no indicator for a typed message", async () => {
    const { tg, inbound } = setup();
    await handle(tg, { ...base, text: "hello" });
    await sleep(INTERVAL * 3);
    expect(api).toEqual([]);
    expect(inbound).toHaveLength(1);
  });

  test("voiceReplies off → no indicator; the old single typing action is still sent", async () => {
    const { tg, inbound } = setup({ setting: "off" });
    await handle(tg, voiceMsg);
    await sleep(INTERVAL * 3);
    expect(actions(api)).toEqual(["typing"]);
    expect(inbound[0]!.text).toContain("[voice note, 3s]");
  });

  test("no ctx.synthesize → no indicator (typing once)", async () => {
    const { tg } = setup({ synthesize: false });
    await handle(tg, voiceMsg);
    await sleep(INTERVAL * 3);
    expect(actions(api)).toEqual(["typing"]);
  });

  test("audio file (not a voice note) → no indicator (typing once)", async () => {
    const { tg } = setup();
    await handle(tg, { ...base, audio: { file_id: "AF1", mime_type: "audio/mpeg", file_name: "memo.mp3", duration: 60 } });
    await sleep(INTERVAL * 3);
    expect(actions(api)).toEqual(["typing"]);
  });
});

describe("enrichTelegramVoice timing", () => {
  const inboundOf = (m: TelegramMessageLike) => normalizeTelegramMessage(m, "telegram")!;
  const log = () => {};

  test("raw.voice carries receivedAt, downloadMs, sttMs and cold", async () => {
    const out = await enrichTelegramVoice(inboundOf(voiceMsg), voiceMsg, {
      getFile: async () => {
        await sleep(10);
        return ogg;
      },
      transcribe: async () => {
        await sleep(20);
        return { text: "hi", durationSec: 3, cold: true };
      },
      log,
      receivedAt: 1234,
    });
    const v = (out.raw as { voice: Record<string, unknown> }).voice;
    expect(v).toMatchObject({ transcribed: true, receivedAt: 1234, cold: true });
    expect(v.downloadMs as number).toBeGreaterThanOrEqual(8);
    expect(v.sttMs as number).toBeGreaterThanOrEqual(18);
  });

  test("cold omitted when the transcriber does not report it; receivedAt defaults to now; failure keeps downloadMs", async () => {
    const t0 = Date.now();
    const ok = await enrichTelegramVoice(inboundOf(voiceMsg), voiceMsg, { getFile, transcribe: async () => ({ text: "hi", durationSec: 3 }), log });
    const v = (ok.raw as { voice: Record<string, unknown> }).voice;
    expect("cold" in v).toBe(false);
    expect(v.receivedAt as number).toBeGreaterThanOrEqual(t0);
    const bad = await enrichTelegramVoice(inboundOf(voiceMsg), voiceMsg, {
      getFile,
      transcribe: async () => {
        throw new Error("whisper crashed");
      },
      log,
      receivedAt: 99,
    });
    expect((bad.raw as { voice: unknown }).voice).toMatchObject({ transcribed: false, error: "whisper crashed", receivedAt: 99, downloadMs: expect.any(Number) });
  });
});

describe("ChannelBase.dispatchTracked", () => {
  class Probe extends TelegramChannel {
    run(m: InboundMessage) {
      return this.dispatchTracked(m);
    }
  }
  const msg: InboundMessage = { channel: "telegram", senderId: "4242", text: "hi" };

  test("never rejects: sync throw, async rejection; settles after the handler's promise", async () => {
    const t = makeTestCtx();
    const p = new Probe();
    p.attach(t.connectorCtx);
    const set = (h: (m: InboundMessage) => void | Promise<void>) => ((p as unknown as { onInbound: typeof h }).onInbound = h);
    set(() => {
      throw new Error("sync boom");
    });
    await expect(p.run(msg)).resolves.toBeUndefined();
    set(async () => {
      throw new Error("async boom");
    });
    await expect(p.run(msg)).resolves.toBeUndefined();
    expect(t.logs.filter((l) => l.level === "error" && /inbound handler threw/.test(l.msg))).toHaveLength(2);
    let done = false;
    set(async () => {
      await sleep(20);
      done = true;
    });
    await p.run(msg);
    expect(done).toBe(true);
  });
});
