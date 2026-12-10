// handleInboundReply: the channel-side wiring of a Telegram voice turn — fast-turn
// hooks to the agent, the spoken acknowledgement ahead of the answer, and the
// latency trace. Everything is an injected fake (no agent, no Telegram).
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import type { InboundMessage, OutboundMessage } from "@jarvis/core";
import type { InboundHooks } from "../../agent";
import { _resetVoiceLatencyForTests, _setVoiceLatencyClockForTests, recentVoiceTurns } from "../../voice/latency";
import { beginInboundVoiceTrace, handleInboundReply, type InboundReplyDeps } from "../voice-reply";

const T0 = 1_700_000_000_000;
let clock = T0;
const lines: string[] = [];

beforeEach(() => {
  _resetVoiceLatencyForTests();
  _setVoiceLatencyClockForTests(() => clock, (l) => lines.push(l));
  clock = T0 + 2000;
  lines.length = 0;
});

afterAll(() => {
  _setVoiceLatencyClockForTests(null, null);
  _resetVoiceLatencyForTests();
});

const settingOf = (v: unknown) => <T,>(_k: string, fallback: T): T => (v === undefined ? fallback : (v as T));

const spokenMsg = (): InboundMessage =>
  ({
    channel: "telegram",
    senderId: "4242",
    text: "[voice note, 5s] hello",
    attachments: [{ name: "voice:abc", mediaType: "audio/ogg" }],
    raw: { voice: { durationSec: 5.1, transcribed: true, ms: 600, receivedAt: T0, downloadMs: 180, sttMs: 400, cold: false } },
  }) as unknown as InboundMessage;

const typedMsg = (channel = "telegram"): InboundMessage => ({ channel, senderId: "4242", text: "what's on today" }) as unknown as InboundMessage;

type Progress = Parameters<NonNullable<OutboundMessage["onVoiceProgress"]>>[0];

interface Harness {
  deps: InboundReplyDeps;
  dispatchArgs: unknown[][];
  sent: OutboundMessage[];
  logs: { level: string; msg: string; extra?: Record<string, unknown> }[];
}

function harness(opts: {
  setting?: unknown;
  dispatch?: (msg: InboundMessage, hooks?: InboundHooks) => Promise<string>;
  send?: (out: OutboundMessage) => Promise<void>;
}): Harness {
  const h: Harness = {
    dispatchArgs: [],
    sent: [],
    logs: [],
    deps: {
      dispatch: async (...args: [InboundMessage, InboundHooks?]) => {
        h.dispatchArgs.push(args);
        return opts.dispatch ? opts.dispatch(...args) : "Clear skies, sir.";
      },
      send: async (out) => {
        h.sent.push(out);
        if (opts.send) await opts.send(out);
      },
      getSetting: settingOf(opts.setting),
      log: (level, msg, extra) => {
        h.logs.push({ level, msg, extra });
      },
    },
  };
  return h;
}

/** A send that behaves like Telegram's voice path: one progress pair per note at the current clock. */
const telegramSend =
  (notes = 1) =>
  async (out: OutboundMessage) => {
    for (let i = 0; i < notes; i++) {
      clock += 100;
      out.onVoiceProgress?.({ stage: "synthesized", index: i, last: i === notes - 1, at: clock });
      clock += 50;
      out.onVoiceProgress?.({ stage: "uploaded", index: i, last: i === notes - 1, at: clock });
    }
  };

describe("handleInboundReply — untouched paths", () => {
  test("typed Telegram message: one-argument dispatch, plain reply, no trace", async () => {
    const h = harness({});
    await handleInboundReply("telegram", typedMsg(), h.deps);
    expect(h.dispatchArgs).toHaveLength(1);
    expect(h.dispatchArgs[0]).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]).toEqual({ text: "Clear skies, sir.", replyTo: typedMsg(), voice: false });
    expect(h.sent[0]!.interim).toBeUndefined();
    expect(h.sent[0]!.onVoiceProgress).toBeUndefined();
    expect(recentVoiceTurns()).toEqual([]);
  });

  test("voice note with voiceReplies=off: same as typed", async () => {
    const h = harness({ setting: "off" });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(h.dispatchArgs[0]).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.voice).toBe(false);
    expect(h.sent[0]!.onVoiceProgress).toBeUndefined();
    expect(recentVoiceTurns()).toEqual([]);
  });

  test("typed message with voiceReplies=always: spoken reply but no fast voice turn", async () => {
    const h = harness({ setting: "always" });
    await handleInboundReply("telegram", typedMsg(), h.deps);
    expect(h.dispatchArgs[0]).toHaveLength(1);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.voice).toBe(true);
    expect(h.sent[0]!.onVoiceProgress).toBeUndefined();
    expect(recentVoiceTurns()).toEqual([]);
  });

  test("non-Telegram channel: untouched", async () => {
    const h = harness({ setting: "always" });
    const msg = { ...spokenMsg(), channel: "discord" };
    await handleInboundReply("discord", msg, h.deps);
    expect(h.dispatchArgs[0]).toHaveLength(1);
    expect(h.sent).toEqual([{ text: "Clear skies, sir.", replyTo: msg, voice: undefined }]);
    expect(recentVoiceTurns()).toEqual([]);
  });

  test("typed: empty reply sends nothing; failed send is logged, never rejects", async () => {
    const empty = harness({ dispatch: async () => "" });
    await handleInboundReply("telegram", typedMsg(), empty.deps);
    expect(empty.sent).toHaveLength(0);
    const failing = harness({
      send: async () => {
        throw new Error("network down");
      },
    });
    await expect(handleInboundReply("telegram", typedMsg(), failing.deps)).resolves.toBeUndefined();
    expect(failing.logs.map((l) => [l.level, l.msg])).toEqual([["error", "reply on telegram failed"]]);
  });
});

describe("handleInboundReply — spoken voice turn", () => {
  test("fast answer: hooks passed, trace finished ok with every stage", async () => {
    const reply = "It is 14 degrees and clear, sir.";
    let hooks: InboundHooks | undefined;
    const h = harness({
      dispatch: async (_m, hk) => {
        hooks = hk;
        hk?.trace?.mark("agent_start", T0 + 700);
        hk?.trace?.mark("agent_done", T0 + 1500);
        return reply;
      },
      send: telegramSend(1),
    });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(h.dispatchArgs[0]).toHaveLength(2);
    expect(hooks?.spoken).toBe(true);
    expect(typeof hooks?.interim).toBe("function");
    expect(hooks?.trace).toBeDefined();
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.voice).toBe(true);
    expect(h.sent[0]!.interim).toBeUndefined();
    const turns = recentVoiceTurns();
    expect(turns).toHaveLength(1);
    const r = turns[0]!;
    expect(r.status).toBe("ok");
    expect(r.notes).toBe(1);
    expect(r.chars).toBe(reply.length);
    expect(r.channel).toBe("telegram");
    expect(r.audioSec).toBe(5.1);
    expect(r.sttCold).toBe(false);
    expect(r.receivedAt).toBe(T0);
    expect(r.marks.downloaded).toBe(180);
    expect(r.marks.transcribed).toBe(580);
    expect(r.marks.tts_first).toBe(2100);
    expect(r.marks.upload_first).toBe(2150);
    expect(r.marks.upload_last).toBe(2150);
    expect(r.line).toContain(`first_audio=${r.marks.upload_first}ms`);
    expect(lines).toHaveLength(1);
  });

  test("escalation: the acknowledgement is sent, and finishes, before the answer", async () => {
    const order: string[] = [];
    let releaseAck!: () => void;
    const ackGate = new Promise<void>((res) => (releaseAck = res));
    let dispatchDone = false;
    const h = harness({
      dispatch: async (_m, hk) => {
        hk?.interim?.("Checking now, sir.");
        await new Promise((r) => setTimeout(r, 5));
        dispatchDone = true;
        // let the answer path start waiting, then release the ack
        setTimeout(releaseAck, 5);
        return "Your 3pm moved to 4pm.";
      },
      send: async (out) => {
        order.push(`start:${out.interim ? "ack" : "answer"}`);
        if (out.interim) {
          await ackGate;
          expect(dispatchDone).toBe(true);
          clock += 10;
          out.onVoiceProgress?.({ stage: "uploaded", index: 0, last: true, at: clock });
        } else {
          await telegramSend(1)(out);
        }
        order.push(`end:${out.interim ? "ack" : "answer"}`);
      },
    });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(order).toEqual(["start:ack", "end:ack", "start:answer", "end:answer"]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]).toMatchObject({ text: "Checking now, sir.", voice: true, interim: true });
    expect(h.sent[1]).toMatchObject({ text: "Your 3pm moved to 4pm.", voice: true });
    expect(h.sent[1]!.interim).toBeUndefined();
    const r = recentVoiceTurns()[0]!;
    expect(r.status).toBe("ok");
    expect(r.marks.ack_uploaded).toBe(2010);
    expect(r.marks.upload_first).toBe(2160);
    expect(r.line).toContain("first_audio=2010ms");
  });

  test("empty acknowledgement text is ignored", async () => {
    const h = harness({
      dispatch: async (_m, hk) => {
        hk?.interim?.("");
        return "Done.";
      },
      send: telegramSend(1),
    });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(h.sent).toHaveLength(1);
    expect(h.sent[0]!.interim).toBeUndefined();
  });

  test("acknowledgement send rejects: warned, answer still sent", async () => {
    const h = harness({
      dispatch: async (_m, hk) => {
        hk?.interim?.("One moment, sir.");
        return "All clear.";
      },
      send: async (out) => {
        if (out.interim) throw new Error("ack upload failed");
        await telegramSend(1)(out);
      },
    });
    await expect(handleInboundReply("telegram", spokenMsg(), h.deps)).resolves.toBeUndefined();
    expect(h.logs.map((l) => [l.level, l.msg])).toEqual([["warn", "acknowledgement on telegram failed"]]);
    expect(h.sent.map((o) => o.text)).toEqual(["One moment, sir.", "All clear."]);
    const r = recentVoiceTurns()[0]!;
    expect(r.status).toBe("ok");
    expect(r.marks.ack_uploaded).toBeUndefined();
  });

  test("two-note reply: notes 2, upload_last after upload_first", async () => {
    const h = harness({ send: telegramSend(2) });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    const r = recentVoiceTurns()[0]!;
    expect(r.notes).toBe(2);
    expect(r.status).toBe("ok");
    expect(r.marks.upload_last!).toBeGreaterThan(r.marks.upload_first!);
    expect(r.marks.tts_first).toBe(2100);
  });

  test("voice fell back to text (no progress): text_fallback", async () => {
    const h = harness({});
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(h.sent).toHaveLength(1);
    const r = recentVoiceTurns()[0]!;
    expect(r.status).toBe("text_fallback");
    expect(r.notes).toBe(0);
  });

  test("empty reply: nothing sent, no_reply", async () => {
    const h = harness({ dispatch: async () => "" });
    await handleInboundReply("telegram", spokenMsg(), h.deps);
    expect(h.sent).toHaveLength(0);
    const turns = recentVoiceTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.status).toBe("no_reply");
  });

  test("answer send rejects: error logged, failed, never rejects", async () => {
    const h = harness({
      send: async () => {
        throw new Error("telegram 502");
      },
    });
    await expect(handleInboundReply("telegram", spokenMsg(), h.deps)).resolves.toBeUndefined();
    expect(h.logs.map((l) => [l.level, l.msg])).toEqual([["error", "reply on telegram failed"]]);
    const r = recentVoiceTurns()[0]!;
    expect(r.status).toBe("failed");
    expect(r.error).toContain("telegram 502");
    expect(lines).toHaveLength(1);
  });

  test("unexpected dispatch throw: logged, trace finished failed once, never rejects", async () => {
    const h = harness({
      dispatch: async () => {
        throw new Error("boom");
      },
    });
    await expect(handleInboundReply("telegram", spokenMsg(), h.deps)).resolves.toBeUndefined();
    expect(h.sent).toHaveLength(0);
    expect(h.logs[0]!.level).toBe("error");
    const turns = recentVoiceTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0]!.status).toBe("failed");
  });
});

describe("beginInboundVoiceTrace", () => {
  test("missing, partial or junk raw: no throw, starts now", () => {
    clock = T0 + 5000;
    for (const raw of [undefined, null, 42, "x", {}, { voice: null }, { voice: "junk" }, { voice: { receivedAt: "soon", downloadMs: 10 } }]) {
      const r = beginInboundVoiceTrace("telegram", { raw } as unknown as InboundMessage).finish();
      expect(r.receivedAt).toBe(T0 + 5000);
      expect(r.marks.downloaded).toBeUndefined();
    }
    expect(() => beginInboundVoiceTrace("telegram", undefined as unknown as InboundMessage)).not.toThrow();
  });

  test("download only, and the ms fallback when sttMs is absent", () => {
    const a = beginInboundVoiceTrace("telegram", { raw: { voice: { receivedAt: T0, downloadMs: 200, transcribed: false, error: "x" } } }).finish();
    expect(a.marks.downloaded).toBe(200);
    expect(a.marks.transcribed).toBeUndefined();
    const b = beginInboundVoiceTrace("telegram", { raw: { voice: { receivedAt: T0, transcribed: true, ms: 750, durationSec: 3 } } }).finish();
    expect(b.marks.transcribed).toBe(750);
    expect(b.audioSec).toBe(3);
    expect(b.sttCold).toBeUndefined();
  });
});
