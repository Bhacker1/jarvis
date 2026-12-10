// Voice-turn latency tracker: stage marks, the one-line log format, status
// defaults, the 50-record ring buffer, medians, and never-throw on junk input.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import {
  VOICE_TURN_HISTORY,
  _resetVoiceLatencyForTests,
  _setVoiceLatencyClockForTests,
  beginVoiceTurn,
  recentVoiceTurns,
  voiceLatencyReport,
  type VoiceTurnInfo,
  type VoiceTurnStage,
} from "../latency";

const T0 = 1_700_000_000_000;
let clock = T0;
let lines: string[] = [];

beforeEach(() => {
  clock = T0;
  lines = [];
  _resetVoiceLatencyForTests();
  _setVoiceLatencyClockForTests(() => clock, (l) => lines.push(l));
});

afterAll(() => {
  _resetVoiceLatencyForTests();
  _setVoiceLatencyClockForTests(null, null);
});

/** Mark each stage at T0 + offset (in the given order). */
function marks(t: ReturnType<typeof beginVoiceTurn>, at: Partial<Record<VoiceTurnStage, number>>) {
  for (const [stage, ms] of Object.entries(at)) t.mark(stage as VoiceTurnStage, T0 + ms!);
}

const FAST: Partial<Record<VoiceTurnStage, number>> = {
  downloaded: 180,
  transcribed: 600,
  agent_start: 700,
  agent_first_token: 1600,
  agent_done: 2200,
  tts_first: 3300,
  upload_first: 3600,
  upload_last: 5234,
};

function fastTurn(info: Partial<VoiceTurnInfo> = {}) {
  const t = beginVoiceTurn({ receivedAt: T0, channel: "telegram", audioSec: 5.1, ...info });
  marks(t, FAST);
  t.set({ path: "fast", model: "claude-haiku-5-5", effort: "low", chars: 142, notes: 1 });
  return t;
}

describe("voice-turn line", () => {
  test("full fast-path turn → exact line, marks and totals", () => {
    clock = T0 + 9_000; // finish time is ignored when upload_last is marked
    const r = fastTurn().finish();
    expect(r.line).toBe(
      "voice-turn: total=5234ms first_audio=3600ms dl=180ms stt=420ms agent_first=900ms agent=1500ms tts_first=1100ms upload_first=300ms (path=fast, model=claude-haiku-5-5, effort=low, tools=0, chars=142, notes=1, audio=5.1s, status=ok)",
    );
    expect(r.marks).toEqual(FAST);
    expect(r.totalMs).toBe(5234);
    expect(r.status).toBe("ok");
    expect(r.receivedAt).toBe(T0);
    expect(r.channel).toBe("telegram");
    expect(r.id).toMatch(/^vt_[0-9a-z]+_[0-9a-z]+$/);
    expect(lines).toEqual([r.line]);
  });

  test("missing stages print '-'; total falls back to finish time; iters only when set", () => {
    const t = beginVoiceTurn({ receivedAt: T0 });
    t.mark("downloaded", T0 + 200);
    t.mark("agent_start", T0 + 900);
    t.set({ iterations: 2 });
    clock = T0 + 1_500;
    const r = t.finish();
    expect(r.totalMs).toBe(1500);
    expect(r.line).toBe(
      "voice-turn: total=1500ms first_audio=- dl=200ms stt=- agent_first=- agent=- tts_first=- upload_first=- (tools=0, iters=2, status=no_reply)",
    );
  });

  test("cold STT is flagged right after the stt value", () => {
    const r = fastTurn({ sttCold: true }).finish();
    expect(r.line).toContain(" stt=420ms cold agent_first=900ms ");
    expect(fastTurn({ sttCold: false }).finish().line).not.toContain("cold");
  });

  test("escalated turn: first_audio is the ack and ack= follows it", () => {
    const t = beginVoiceTurn({ receivedAt: T0, path: "escalated" });
    marks(t, { downloaded: 100, transcribed: 400, ack_uploaded: 1200, agent_start: 1300, agent_done: 6000, tts_first: 7000, upload_first: 7400 });
    t.addToolCalls();
    t.addToolCalls(2);
    clock = T0 + 8_000;
    const r = t.finish();
    expect(r.line.startsWith("voice-turn: total=8000ms first_audio=1200ms ack=1200ms dl=100ms stt=300ms ")).toBe(true);
    expect(r.line).toContain("(path=escalated, tools=3, status=ok)");
    expect(r.toolCalls).toBe(3);
  });

  test("error is trimmed to 200 chars, quoted and last", () => {
    const t = beginVoiceTurn({ receivedAt: T0, path: "full" });
    const r = t.finish("failed", `boom "x"\n${"e".repeat(500)}`);
    expect(r.status).toBe("failed");
    expect(r.error!.length).toBe(200);
    expect(r.line).toMatch(/, status=failed, error="boom \\"x\\" e+"\)$/);
    expect(r.line).not.toContain("\n");
  });
});

describe("marks and lifecycle", () => {
  test("first mark wins; upload_last keeps the latest", () => {
    const t = beginVoiceTurn({ receivedAt: T0 });
    t.mark("transcribed", T0 + 500);
    t.mark("transcribed", T0 + 900);
    t.mark("upload_last", T0 + 3000);
    t.mark("upload_last", T0 + 4000);
    t.mark("upload_last", T0 + 3500);
    const r = t.finish();
    expect(r.marks.transcribed).toBe(500);
    expect(r.marks.upload_last).toBe(4000);
    expect(r.totalMs).toBe(4000);
  });

  test("mark defaults to the clock", () => {
    const t = beginVoiceTurn();
    clock = T0 + 250;
    t.mark("downloaded");
    expect(t.finish().marks.downloaded).toBe(250);
  });

  test("finish() is idempotent and logs once; mark/set/addToolCalls after finish are no-ops", () => {
    const t = beginVoiceTurn({ receivedAt: T0 });
    t.mark("downloaded", T0 + 100);
    clock = T0 + 1_000;
    const a = t.finish();
    t.mark("transcribed", T0 + 200);
    t.set({ model: "late", status: "ok" });
    t.addToolCalls(5);
    clock = T0 + 9_000;
    const b = t.finish("failed", "late");
    expect(b).toBe(a);
    expect(b.marks).toEqual({ downloaded: 100 });
    expect(b.model).toBeUndefined();
    expect(b.status).toBe("no_reply");
    expect(b.toolCalls).toBe(0);
    expect(lines.length).toBe(1);
    expect(recentVoiceTurns().length).toBe(1);
  });

  test("default status: upload_first → ok, else set status, else no_reply; explicit wins", () => {
    const a = beginVoiceTurn({ receivedAt: T0 });
    a.mark("upload_first", T0 + 10);
    expect(a.finish().status).toBe("ok");
    const b = beginVoiceTurn({ receivedAt: T0 });
    b.set({ status: "text_fallback" });
    expect(b.finish().status).toBe("text_fallback");
    expect(beginVoiceTurn().finish().status).toBe("no_reply");
    const d = beginVoiceTurn({ receivedAt: T0 });
    d.mark("upload_first", T0 + 10);
    expect(d.finish("failed").status).toBe("failed");
  });

  test("ids are unique", () => {
    const ids = new Set(Array.from({ length: 20 }, () => beginVoiceTurn().id));
    expect(ids.size).toBe(20);
  });
});

describe("history and report", () => {
  test("ring buffer keeps the newest 50, newest first; limit clamps; returns copies", () => {
    for (let i = 0; i < 60; i++) beginVoiceTurn({ receivedAt: T0 + i, chars: i }).finish();
    const all = recentVoiceTurns();
    expect(all.length).toBe(VOICE_TURN_HISTORY);
    expect(all[0]!.chars).toBe(59);
    expect(all[49]!.chars).toBe(10);
    expect(recentVoiceTurns(3).map((r) => r.chars)).toEqual([59, 58, 57]);
    expect(recentVoiceTurns(500).length).toBe(50);
    expect(recentVoiceTurns(0).length).toBe(50);
    all[0]!.marks.downloaded = 1;
    all[0]!.chars = -1;
    expect(recentVoiceTurns(1)[0]!.chars).toBe(59);
    expect(recentVoiceTurns(1)[0]!.marks.downloaded).toBeUndefined();
  });

  test("empty report", () => {
    expect(voiceLatencyReport()).toEqual({
      count: 0,
      limit: 50,
      medians: { totalMs: null, firstAudioMs: null, sttMs: null, agentMs: null, ttsFirstMs: null },
      turns: [],
    });
  });

  test("medians ignore missing segments", () => {
    const mk = (m: Partial<Record<VoiceTurnStage, number>>) => {
      const t = beginVoiceTurn({ receivedAt: T0 });
      marks(t, m);
      return t.finish();
    };
    mk({ downloaded: 100, transcribed: 500, agent_start: 600, agent_done: 1600, tts_first: 2000, upload_first: 2200, upload_last: 3000 }); // stt 400, agent 1000, tts 400, first 2200, total 3000
    mk({ downloaded: 100, transcribed: 300, agent_start: 400, agent_done: 1400, tts_first: 1600, upload_first: 1800, upload_last: 2000 }); // stt 200, agent 1000, tts 200, first 1800, total 2000
    mk({ downloaded: 100, transcribed: 1100, upload_last: 9000 }); // stt 1000, total 9000, the rest missing
    const rep = voiceLatencyReport();
    expect(rep.count).toBe(3);
    expect(rep.medians).toEqual({ totalMs: 3000, firstAudioMs: 2000, sttMs: 400, agentMs: 1000, ttsFirstMs: 300 });
    const one = voiceLatencyReport(1);
    expect(one.limit).toBe(1);
    expect(one.count).toBe(1);
    expect(one.medians.sttMs).toBe(1000);
    expect(one.medians.agentMs).toBeNull();
  });
});

describe("never throws", () => {
  test("weird input is tolerated", () => {
    const huge = "x".repeat(1_000_000);
    expect(() => {
      const t = beginVoiceTurn({ receivedAt: Number.NaN, model: huge, audioSec: Number.POSITIVE_INFINITY, path: "bogus" as never });
      t.mark("downloaded", Number.NaN);
      t.mark("transcribed", -5);
      t.mark("nope" as VoiceTurnStage, T0);
      t.mark(undefined as never);
      t.set(null as never);
      t.set({ chars: Number.NaN, notes: -3, error: huge, status: "weird" as never });
      t.addToolCalls(Number.NaN);
      t.addToolCalls(-4);
      const r = t.finish("bad" as never, huge);
      expect(r.status).toBe("no_reply");
      expect(r.error!.length).toBe(200);
      expect(r.model!.length).toBe(200);
      expect(r.marks.transcribed).toBe(0);
      expect(r.marks).not.toHaveProperty("nope");
      expect(r.chars).toBeUndefined();
      expect(r.notes).toBeUndefined();
      expect(r.line).not.toContain(", audio=");
      recentVoiceTurns(Number.NaN);
      voiceLatencyReport(-1);
    }).not.toThrow();
  });

  test("a throwing clock or logger does not break the turn", () => {
    _setVoiceLatencyClockForTests(() => {
      throw new Error("clock");
    }, () => {
      throw new Error("log");
    });
    let r: ReturnType<ReturnType<typeof beginVoiceTurn>["finish"]> | undefined;
    expect(() => {
      const t = beginVoiceTurn();
      t.mark("downloaded");
      r = t.finish();
    }).not.toThrow();
    expect(r!.line.startsWith("voice-turn: total=")).toBe(true);
    expect(recentVoiceTurns().length).toBe(1);
  });
});
