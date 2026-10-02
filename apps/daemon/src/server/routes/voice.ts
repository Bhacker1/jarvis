// `/api/voice` — Kokoro-82M local TTS (MK2-API.md "/api/voice"): status, voice list,
// WAV synthesis for the UI, speaker playback (queued), and model preload.
import { Hono } from "hono";
import { z } from "zod";
import {
  SPEAK_MAX_CHARS,
  SPEED_MAX,
  SPEED_MIN,
  VoiceLoadingError,
  getVoiceStatus,
  isKokoroVoice,
  listVoices,
  preload,
  speak,
  speakableText,
  stopSpeaking,
  synthesize,
} from "../../voice";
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

export default r;
