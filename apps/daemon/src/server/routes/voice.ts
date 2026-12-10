// `/api/voice` — Kokoro-82M local TTS (MK2-API.md "/api/voice"): status, voice list,
// WAV synthesis for the UI, speaker playback (queued), model preload, and the
// instant acknowledgement (`/ack`: fast-model line ≤ 8 words or a deterministic
// fallback, as a cached WAV — the UI plays it while the real turn runs).
// `/latency` reports the recent Telegram voice-turn timings (voice/latency.ts).
import { Hono } from "hono";
import { z } from "zod";
import { VoiceAckRequest } from "@jarvis/shared";
import {
  SPEAK_MAX_CHARS,
  SPEED_MAX,
  SPEED_MIN,
  VoiceLoadingError,
  ackText,
  ackWav,
  getVoiceStatus,
  isKokoroVoice,
  listVoices,
  preload,
  speak,
  speakableText,
  stopSpeaking,
  synthesize,
  voiceSettings,
} from "../../voice";
import { VOICE_TURN_HISTORY, voiceLatencyReport } from "../../voice/latency";
import { hostLog } from "../../core/host";

const r = new Hono();

const kokoroVoice = z.string().refine(isKokoroVoice, { message: "unknown Kokoro voice id (see GET /api/voice/voices)" });

const TtsBody = z.object({
  text: z.string().max(SPEAK_MAX_CHARS * 4),
  voice: kokoroVoice.optional(),
  speed: z.number().min(SPEED_MIN).max(SPEED_MAX).optional(),
});

async function parseBody(c: { req: { json(): Promise<unknown> } }) {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { error: "body must be a JSON object" } as const;
  const parsed = TtsBody.safeParse(raw);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") } as const;
  if (!speakableText(parsed.data.text)) return { error: "text is empty" } as const;
  return { data: parsed.data } as const;
}

r.get("/status", (c) => c.json(getVoiceStatus()));

r.get("/voices", (c) => c.json(listVoices()));

r.get("/latency", (c) => {
  const q = c.req.query("limit") ?? "";
  const n = /^\d+$/.test(q) ? Number(q) : NaN;
  return c.json(voiceLatencyReport(n >= 1 && n <= VOICE_TURN_HISTORY ? n : undefined));
});

r.post("/preload", (c) => {
  void preload();
  const s = getVoiceStatus();
  return c.json({ ok: true, loading: s.loading, ready: s.ready });
});

r.post("/tts", async (c) => {
  const b = await parseBody(c);
  if ("error" in b) return c.json({ error: b.error }, 400);
  try {
    const out = await synthesize(b.data.text, { voice: b.data.voice, speed: b.data.speed });
    const body = new Uint8Array(out.wav.buffer as ArrayBuffer, out.wav.byteOffset, out.wav.byteLength);
    return new Response(body, {
      status: 200,
      headers: {
        "Content-Type": "audio/wav",
        "Content-Length": String(out.wav.byteLength),
        "Cache-Control": "no-store",
        "X-Jarvis-Audio-Seconds": out.seconds.toFixed(3),
      },
    });
  } catch (e) {
    if (e instanceof VoiceLoadingError) return c.json({ error: e.message, loading: true }, 503);
    const message = (e as Error)?.message ?? String(e);
    hostLog("voice", "error", "tts failed", { error: message });
    return c.json({ error: message }, 500);
  }
});

r.post("/speak", async (c) => {
  const b = await parseBody(c);
  if ("error" in b) return c.json({ error: b.error }, 400);
  try {
    const res = await speak(b.data.text, { voice: b.data.voice, speed: b.data.speed });
    return c.json({ ok: true, seconds: Number(res.seconds.toFixed(3)), engine: res.engine, sentences: res.sentences });
  } catch (e) {
    const message = (e as Error)?.message ?? String(e);
    if (/aborted/i.test(message)) return c.json({ ok: false, error: "stopped" }, 409);
    hostLog("voice", "error", "speak failed", { error: message });
    return c.json({ ok: false, error: message }, 500);
  }
});

r.post("/stop", (c) => c.json({ ok: true, stopped: stopSpeaking() }));

const AckBody = VoiceAckRequest.extend({
  voice: kokoroVoice.optional(),
  speed: z.number().min(SPEED_MIN).max(SPEED_MAX).optional(),
});

/**
 * Instant acknowledgement for a request the user just sent. Answers `audio/wav`
 * (Kokoro; header `X-Jarvis-Ack-Text` carries the line, `X-Jarvis-Ack-Source`
 * model|fallback) — or, when Kokoro is not loaded or the engine is `say`, a JSON
 * `{ text, audio: false }` so the UI speaks the line with the browser voice.
 * Never slower than ~700 ms + synthesis; never 5xx for a slow model.
 */
r.post("/ack", async (c) => {
  const raw = await c.req.json().catch(() => null);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return c.json({ error: "body must be a JSON object" }, 400);
  const parsed = AckBody.safeParse(raw);
  if (!parsed.success) return c.json({ error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") }, 400);
  const t = await ackText(parsed.data.text);
  const headers: Record<string, string> = {
    "Cache-Control": "no-store",
    "X-Jarvis-Ack-Text": encodeURIComponent(t.text),
    "X-Jarvis-Ack-Source": t.source,
    "X-Jarvis-Ack-Ms": String(t.ms),
  };
  if (voiceSettings().engine !== "kokoro") return c.json({ ok: true, text: t.text, source: t.source, audio: false, reason: "engine is say" }, 200, headers);
  try {
    const a = await ackWav(t.text, { voice: parsed.data.voice, speed: parsed.data.speed });
    const body = new Uint8Array(a.wav.buffer as ArrayBuffer, a.wav.byteOffset, a.wav.byteLength);
    return new Response(body, {
      status: 200,
      headers: {
        ...headers,
        "Content-Type": "audio/wav",
        "Content-Length": String(a.wav.byteLength),
        "X-Jarvis-Audio-Seconds": a.seconds.toFixed(3),
        "X-Jarvis-Ack-Cached": a.cached ? "1" : "0",
      },
    });
  } catch (e) {
    if (e instanceof VoiceLoadingError) return c.json({ ok: true, text: t.text, source: t.source, audio: false, loading: true, reason: e.message }, 200, headers);
    const message = (e as Error)?.message ?? String(e);
    hostLog("voice", "error", "ack synthesis failed", { error: message });
    return c.json({ ok: true, text: t.text, source: t.source, audio: false, reason: message }, 200, headers);
  }
});

export default r;
