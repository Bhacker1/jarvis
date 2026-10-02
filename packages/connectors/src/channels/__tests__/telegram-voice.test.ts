// Telegram voice notes → transcript text: enrichTelegramVoice with fake download/STT
// deps (no grammy, no network), the transcribeVoice setting, and telegramGetFile's cap.
import { afterEach, describe, expect, test } from "bun:test";
import { telegramGetFile } from "../../comms/telegram";
import { enrichTelegramVoice, normalizeTelegramMessage, transcribeVoiceEnabled, type TelegramMessageLike, type TelegramVoiceDeps } from "../telegram";

const base = { message_id: 7, date: 1_700_000_000, chat: { id: 4242, type: "private", first_name: "Tony" }, from: { id: 4242, first_name: "Tony", last_name: "Stark" } };
const voiceMsg = (extra: Partial<TelegramMessageLike> = {}): TelegramMessageLike => ({ ...base, voice: { file_id: "VF1", mime_type: "audio/ogg", duration: 7 }, ...extra });

function fakeDeps(over: Partial<TelegramVoiceDeps> = {}) {
  const calls = { getFile: [] as string[], transcribe: [] as { mediaType?: string }[], logs: [] as { level: string; msg: string; extra?: Record<string, unknown> }[], started: 0 };
  const deps: TelegramVoiceDeps = {
    getFile: async (id) => {
      calls.getFile.push(id);
      return new Uint8Array([1, 2, 3]);
    },
    transcribe: async (_audio, o) => {
      calls.transcribe.push(o ?? {});
      return { text: "hello there", durationSec: 7.2 };
    },
    log: (level, msg, extra) => void calls.logs.push({ level, msg, extra }),
    onStart: () => void calls.started++,
    ...over,
  };
  return { calls, deps };
}

describe("enrichTelegramVoice", () => {
  test("voice note → '[voice note, 7s] <transcript>'; attachment kept, raw records the outcome", async () => {
    const like = voiceMsg();
    const inbound = normalizeTelegramMessage(like)!;
    expect(inbound.text).toBe("[voice]");
    const { calls, deps } = fakeDeps();
    const out = await enrichTelegramVoice(inbound, like, deps);
    expect(out.text).toBe("[voice note, 7s] hello there");
    expect(out.attachments).toEqual([{ name: "voice:VF1", mediaType: "audio/ogg" }]);
    expect(out.raw).toMatchObject({ messageId: 7, voice: { durationSec: 7.2, transcribed: true } });
    expect(calls.getFile).toEqual(["VF1"]);
    expect(calls.transcribe).toEqual([{ mediaType: "audio/ogg" }]);
    expect(calls.started).toBe(1);
    expect(calls.logs.some((l) => l.level === "info" && /transcribed voice/.test(l.msg))).toBe(true);
    // The input object is not mutated.
    expect(inbound.text).toBe("[voice]");
  });

  test("empty transcript → 'nothing intelligible' (duration falls back to Telegram's)", async () => {
    const like = voiceMsg();
    const { deps } = fakeDeps({ transcribe: async () => ({ text: "", durationSec: 0 }) });
    const out = await enrichTelegramVoice(normalizeTelegramMessage(like)!, like, deps);
    expect(out.text).toBe("[voice note, 7s — nothing intelligible]");
  });

  test("download failure keeps '[voice]' and appends the reason; error is logged", async () => {
    const like = voiceMsg();
    const { calls, deps } = fakeDeps({
      getFile: async () => {
        throw new Error("Telegram file download failed: HTTP 404");
      },
    });
    const out = await enrichTelegramVoice(normalizeTelegramMessage(like)!, like, deps);
    expect(out.text).toBe("[voice] (transcription failed: Telegram file download failed: HTTP 404)");
    expect(out.attachments).toEqual([{ name: "voice:VF1", mediaType: "audio/ogg" }]);
    expect(out.raw).toMatchObject({ voice: { transcribed: false, error: "Telegram file download failed: HTTP 404", durationSec: 7 } });
    expect(calls.logs.some((l) => l.level === "error" && /transcription failed/.test(l.msg))).toBe(true);
  });

  test("STT failure is reported the same way (reason is shortened to one line)", async () => {
    const like = voiceMsg();
    const { deps } = fakeDeps({
      transcribe: async () => {
        throw new Error("ffmpeg not found — brew install ffmpeg\nmore\n   detail");
      },
    });
    const out = await enrichTelegramVoice(normalizeTelegramMessage(like)!, like, deps);
    expect(out.text).toBe("[voice] (transcription failed: ffmpeg not found — brew install ffmpeg more detail)");
  });

  test("caption and reply context are preserved ahead of the transcript", async () => {
    const captioned = voiceMsg({ caption: "listen to this" });
    const { deps } = fakeDeps();
    expect((await enrichTelegramVoice(normalizeTelegramMessage(captioned)!, captioned, deps)).text).toBe("listen to this\n[voice note, 7s] hello there");
    const reply = voiceMsg({ reply_to_message: { message_id: 1, text: "Shall I?" } });
    expect((await enrichTelegramVoice(normalizeTelegramMessage(reply)!, reply, deps)).text).toBe('(replying to: "Shall I?")\n[voice note, 7s] hello there');
  });

  test("audio files use the 'audio' label and replace the file-name placeholder", async () => {
    const like: TelegramMessageLike = { ...base, audio: { file_id: "AF1", file_name: "memo.m4a", mime_type: "audio/mp4", duration: 61 } };
    const inbound = normalizeTelegramMessage(like)!;
    expect(inbound.text).toBe("[memo.m4a]");
    const seen: { mediaType?: string }[] = [];
    const { deps } = fakeDeps({
      transcribe: async (_a, o) => {
        seen.push(o ?? {});
        return { text: "long memo", durationSec: 61.4 };
      },
    });
    const out = await enrichTelegramVoice(inbound, like, deps);
    expect(out.text).toBe("[audio, 61s] long memo");
    expect(seen).toEqual([{ mediaType: "audio/mp4" }]);
  });

  test("messages without voice/audio are returned untouched (same object)", async () => {
    const like: TelegramMessageLike = { ...base, text: "plain text" };
    const inbound = normalizeTelegramMessage(like)!;
    const { calls, deps } = fakeDeps();
    expect(await enrichTelegramVoice(inbound, like, deps)).toBe(inbound);
    expect(calls.getFile).toEqual([]);
    expect(calls.started).toBe(0);
  });

  test("no download is attempted when the host has no transcribe capability", async () => {
    const like = voiceMsg();
    const inbound = normalizeTelegramMessage(like)!;
    const { calls, deps } = fakeDeps({ transcribe: undefined });
    expect(await enrichTelegramVoice(inbound, like, deps)).toBe(inbound);
    expect(calls.getFile).toEqual([]);
    expect(calls.started).toBe(0);
  });

  test("typing-indicator hook errors are ignored", async () => {
    const like = voiceMsg();
    const { deps } = fakeDeps({
      onStart: async () => {
        throw new Error("sendChatAction: 429");
      },
    });
    expect((await enrichTelegramVoice(normalizeTelegramMessage(like)!, like, deps)).text).toBe("[voice note, 7s] hello there");
  });
});

describe("telegram.transcribeVoice setting", () => {
  const ctx = (v: unknown) => ({ getSetting: <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T)) });
  test("defaults on; false / 'false' / 'off' / 0 switch it off", () => {
    expect(transcribeVoiceEnabled(ctx(undefined))).toBe(true);
    expect(transcribeVoiceEnabled(ctx(true))).toBe(true);
    expect(transcribeVoiceEnabled(ctx("true"))).toBe(true);
    expect(transcribeVoiceEnabled(ctx(false))).toBe(false);
    expect(transcribeVoiceEnabled(ctx("false"))).toBe(false);
    expect(transcribeVoiceEnabled(ctx("off"))).toBe(false);
    expect(transcribeVoiceEnabled(ctx(0))).toBe(false);
  });
});

describe("telegramGetFile", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });
  const token = "123456:SECRET-TOKEN";

  function stubFetch(body: Uint8Array, opts: { status?: number; filePath?: string | null; fileSize?: number } = {}) {
    const seen: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      seen.push(url);
      if (url.includes("/getFile")) {
        const result = opts.filePath === null ? { file_id: "VF1" } : { file_id: "VF1", file_size: opts.fileSize ?? body.byteLength, file_path: opts.filePath ?? "voice/file_1.oga" };
        return new Response(JSON.stringify({ ok: true, result }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(body as unknown as BodyInit, { status: opts.status ?? 200 });
    }) as typeof fetch;
    return seen;
  }

  test("getFile → file_path → bytes", async () => {
    const seen = stubFetch(new Uint8Array([79, 103, 103, 83]));
    const buf = await telegramGetFile(token, "VF1");
    expect([...buf]).toEqual([79, 103, 103, 83]);
    expect(seen[1]).toBe(`https://api.telegram.org/file/bot${token}/voice/file_1.oga`);
  });

  test("errors never contain the token", async () => {
    stubFetch(new Uint8Array(0), { status: 404 });
    const err = await telegramGetFile(token, "VF1").catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toMatch(/HTTP 404/);
    expect((err as Error).message).not.toContain("SECRET-TOKEN");
  });

  test("missing file_path and oversized files are rejected", async () => {
    stubFetch(new Uint8Array(0), { filePath: null });
    await expect(telegramGetFile(token, "VF1")).rejects.toThrow(/no file_path/);
    stubFetch(new Uint8Array([1, 2, 3]), { fileSize: 3 });
    await expect(telegramGetFile(token, "VF1", { maxBytes: 2 })).rejects.toThrow(/too large/);
    stubFetch(new Uint8Array([1, 2, 3]), { fileSize: 1 }); // declared small, body is larger
    await expect(telegramGetFile(token, "VF1", { maxBytes: 2 })).rejects.toThrow(/too large/);
  });
});
