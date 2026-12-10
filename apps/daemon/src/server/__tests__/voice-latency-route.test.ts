// GET /api/voice/latency via the voice router: empty report, recorded turns
// newest first with their log line, `?limit=`, and bad limits → default.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-voice-latency-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const latency = await import("../../voice/latency");
const app = (await import("../routes/voice")).default;

beforeEach(() => {
  latency._resetVoiceLatencyForTests();
  latency._setVoiceLatencyClockForTests(() => 1_700_000_000_000, () => {});
});

afterAll(() => {
  latency._resetVoiceLatencyForTests();
  latency._setVoiceLatencyClockForTests(null, null);
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

type Report = ReturnType<typeof latency.voiceLatencyReport>;
const get = async (q = "") => {
  const res = await app.request(`/latency${q}`);
  expect(res.status).toBe(200);
  return (await res.json()) as Report;
};

function record(receivedAt: number, model: string) {
  const t = latency.beginVoiceTurn({ receivedAt, model, path: "fast" });
  t.mark("downloaded", receivedAt + 100);
  t.mark("transcribed", receivedAt + 400);
  t.mark("upload_first", receivedAt + 2000);
  t.mark("upload_last", receivedAt + 2500);
  return t.finish();
}

describe("GET /api/voice/latency", () => {
  test("empty report shape", async () => {
    expect(await get()).toEqual({
      count: 0,
      limit: 50,
      medians: { totalMs: null, firstAudioMs: null, sttMs: null, agentMs: null, ttsFirstMs: null },
      turns: [],
    });
  });

  test("recorded turns come back newest first with their line; ?limit=1 works", async () => {
    const a = record(1_700_000_000_000, "first");
    const b = record(1_700_000_010_000, "second");
    const all = await get();
    expect(all.count).toBe(2);
    expect(all.turns.map((t) => t.id)).toEqual([b.id, a.id]);
    expect(all.turns[0]!.line).toBe(b.line);
    expect(all.turns[0]!.line).toStartWith("voice-turn: total=2500ms first_audio=2000ms dl=100ms stt=300ms ");
    expect(all.medians.totalMs).toBe(2500);
    expect(all.medians.sttMs).toBe(300);
    const one = await get("?limit=1");
    expect(one.limit).toBe(1);
    expect(one.turns.map((t) => t.model)).toEqual(["second"]);
  });

  test("bad limits fall back to the default", async () => {
    record(1_700_000_000_000, "only");
    for (const q of ["?limit=0", "?limit=51", "?limit=-1", "?limit=abc", "?limit=2.5", "?limit="]) {
      const rep = await get(q);
      expect(rep.limit).toBe(50);
      expect(rep.count).toBe(1);
    }
  });
});
