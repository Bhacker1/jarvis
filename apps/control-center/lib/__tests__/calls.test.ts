import { describe, expect, test } from "bun:test";
import {
  INITIAL_CALL_STATE,
  reduceCall,
  isCallActive,
  isSheetVisible,
  elapsedMs,
  formatElapsed,
  firstLine,
  shouldHangup,
  parseSayResponse,
  soundsLikeGoodbye,
  parseCallEvent,
  isTerminalStatus,
  isRingingStatus,
  isLiveStatus,
  phaseLabel,
  endReasonLabel,
  type CallUiState,
  type CallAction,
} from "../calls";

const T0 = 1_700_000_000_000;

function run(actions: CallAction[], from: CallUiState = INITIAL_CALL_STATE): CallUiState {
  return actions.reduce(reduceCall, from);
}

const incoming: CallAction = { type: "incoming", id: "c1", message: "Sir, the Fox Golf site is down.\nSecond line.", at: T0 };

describe("status predicates", () => {
  test("terminal / ringing / live", () => {
    for (const s of ["completed", "failed", "no-answer", "busy", "declined"]) expect(isTerminalStatus(s)).toBe(true);
    for (const s of ["queued", "ringing", "in-progress", "answered", undefined, null, ""]) expect(isTerminalStatus(s)).toBe(false);
    expect(isRingingStatus("ringing")).toBe(true);
    expect(isRingingStatus("queued")).toBe(true);
    expect(isRingingStatus("answered")).toBe(false);
    expect(isLiveStatus("answered")).toBe(true);
    expect(isLiveStatus("in-progress")).toBe(true);
    expect(isLiveStatus("ringing")).toBe(false);
  });
});

describe("reduceCall — happy path", () => {
  test("idle → ringing on incoming", () => {
    const s = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(s.phase).toBe("ringing");
    expect(s.id).toBe("c1");
    expect(s.ringingAt).toBe(T0);
    expect(isSheetVisible(s)).toBe(true);
    expect(isCallActive(s)).toBe(false);
  });

  test("answer → speak → listen → heard → thinking → speak → ended", () => {
    let s = run([incoming, { type: "answering", at: T0 + 3000 }]);
    expect(s.phase).toBe("connecting");
    expect(s.answeredAt).toBe(T0 + 3000);
    expect(isCallActive(s)).toBe(true);

    s = reduceCall(s, { type: "answered", at: T0 + 3500, message: "Good evening, sir." });
    expect(s.phase).toBe("speaking");
    expect(s.message).toBe("Good evening, sir.");
    expect(s.answeredAt).toBe(T0 + 3000); // keeps the first timestamp

    s = reduceCall(s, { type: "speaking", text: "Good evening, sir.", at: T0 + 3500 });
    expect(s.transcript).toEqual([{ role: "assistant", text: "Good evening, sir.", at: T0 + 3500 }]);

    s = reduceCall(s, { type: "listening" });
    expect(s.phase).toBe("listening");

    s = reduceCall(s, { type: "heard", text: "  Fix it please ", at: T0 + 9000 });
    expect(s.phase).toBe("thinking");
    expect(s.transcript[1]).toEqual({ role: "user", text: "Fix it please", at: T0 + 9000 });

    s = reduceCall(s, { type: "speaking", text: "On it.", at: T0 + 11_000 });
    expect(s.transcript).toHaveLength(3);

    s = reduceCall(s, { type: "ended", reason: "completed", at: T0 + 12_000 });
    expect(s.phase).toBe("ended");
    expect(s.endReason).toBe("completed");
    expect(isCallActive(s)).toBe(false);
    expect(elapsedMs(s, T0 + 99_999)).toBe(9000); // frozen at endedAt - answeredAt

    s = reduceCall(s, { type: "dismiss" });
    expect(s).toEqual(INITIAL_CALL_STATE);
  });

  test("empty 'heard' and empty 'speaking' do not add transcript lines", () => {
    const s0 = run([incoming, { type: "answering", at: T0 }, { type: "answered", at: T0 }]);
    expect(reduceCall(s0, { type: "heard", text: "   ", at: T0 }).transcript).toHaveLength(0);
    expect(reduceCall(s0, { type: "speaking", text: "", at: T0 }).transcript).toHaveLength(0);
  });

  test("answered without a message keeps the ring-screen message", () => {
    const s = run([incoming, { type: "answering", at: T0 }, { type: "answered", at: T0, message: "  " }]);
    expect(s.message).toBe(incoming.message);
  });
});

describe("reduceCall — guards", () => {
  test("a second ring while live is ignored; a ring while ended replaces", () => {
    const live = run([incoming, { type: "answering", at: T0 }, { type: "answered", at: T0 }]);
    const other: CallAction = { type: "incoming", id: "c2", message: "x", at: T0 };
    expect(reduceCall(live, other)).toBe(live);
    const ended = reduceCall(live, { type: "ended", reason: "hangup", at: T0 });
    const next = reduceCall(ended, other);
    expect(next.phase).toBe("ringing");
    expect(next.id).toBe("c2");
    expect(next.transcript).toEqual([]);
  });

  test("a different ring while already ringing is ignored; same id is a no-op", () => {
    const ringing = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(reduceCall(ringing, { type: "incoming", id: "c2", message: "y", at: T0 })).toBe(ringing);
    expect(reduceCall(ringing, incoming)).toBe(ringing);
  });

  test("late 'message' only fills an empty message for the same call", () => {
    const bare = reduceCall(INITIAL_CALL_STATE, { type: "incoming", id: "c1", message: "", at: T0 });
    expect(reduceCall(bare, { type: "message", id: "c1", message: "Hello" }).message).toBe("Hello");
    expect(reduceCall(bare, { type: "message", id: "zzz", message: "Hello" })).toBe(bare);
    const full = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(reduceCall(full, { type: "message", id: "c1", message: "Other" }).message).toBe(incoming.message);
  });

  test("conversation actions are ignored when not active", () => {
    const ringing = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(reduceCall(ringing, { type: "speaking", text: "x", at: T0 })).toBe(ringing);
    expect(reduceCall(ringing, { type: "listening" })).toBe(ringing);
    expect(reduceCall(ringing, { type: "heard", text: "x", at: T0 })).toBe(ringing);
    expect(reduceCall(ringing, { type: "thinking" })).toBe(ringing);
    expect(reduceCall(INITIAL_CALL_STATE, { type: "error", message: "x" })).toBe(INITIAL_CALL_STATE);
    expect(reduceCall(INITIAL_CALL_STATE, { type: "ended", reason: "failed", at: T0 })).toBe(INITIAL_CALL_STATE);
    expect(reduceCall(INITIAL_CALL_STATE, { type: "answering", at: T0 })).toBe(INITIAL_CALL_STATE);
  });

  test("ended is sticky until dismiss", () => {
    const ended = run([incoming, { type: "ended", reason: "declined", at: T0 }]);
    expect(reduceCall(ended, { type: "ended", reason: "failed", at: T0 + 1 })).toBe(ended);
    expect(reduceCall(ended, { type: "server_status", id: "c1", status: "failed", at: T0 + 1 })).toBe(ended);
  });

  test("silence counter and text mode", () => {
    let s = run([incoming, { type: "answering", at: T0 }, { type: "answered", at: T0 }, { type: "listening" }]);
    s = reduceCall(s, { type: "silence" });
    s = reduceCall(s, { type: "silence" });
    expect(s.silentRounds).toBe(2);
    s = reduceCall(s, { type: "heard", text: "hi", at: T0 });
    expect(s.silentRounds).toBe(0);
    s = reduceCall(s, { type: "text_mode", on: true });
    expect(s.textMode).toBe(true);
    expect(phaseLabel({ ...s, phase: "listening" })).toContain("type");
  });
});

describe("reduceCall — server status", () => {
  const live = run([incoming, { type: "answering", at: T0 }, { type: "answered", at: T0 }]);

  test("terminal status for the current call ends it with a mapped reason", () => {
    expect(reduceCall(live, { type: "server_status", id: "c1", status: "completed", at: T0 + 5 }).endReason).toBe("remote");
    expect(reduceCall(live, { type: "server_status", id: "c1", status: "failed", at: T0 + 5, error: "boom" })).toMatchObject({ phase: "ended", endReason: "failed", error: "boom" });
    const ringing = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(reduceCall(ringing, { type: "server_status", id: "c1", status: "no-answer", at: T0 }).endReason).toBe("no-answer");
    expect(reduceCall(ringing, { type: "server_status", id: "c1", status: "busy", at: T0 }).endReason).toBe("no-answer");
    expect(reduceCall(ringing, { type: "server_status", id: "c1", status: "declined", at: T0 }).endReason).toBe("declined");
  });

  test("non-terminal or foreign statuses are ignored", () => {
    expect(reduceCall(live, { type: "server_status", id: "c1", status: "in-progress", at: T0 })).toBe(live);
    expect(reduceCall(live, { type: "server_status", id: "other", status: "completed", at: T0 })).toBe(live);
  });
});

describe("elapsed", () => {
  test("elapsedMs is 0 before answer and runs from answeredAt", () => {
    const ringing = reduceCall(INITIAL_CALL_STATE, incoming);
    expect(elapsedMs(ringing, T0 + 50_000)).toBe(0);
    const live = run([{ type: "answering", at: T0 + 2000 }, { type: "answered", at: T0 + 2500 }], ringing);
    expect(elapsedMs(live, T0 + 62_000)).toBe(60_000);
    expect(elapsedMs(live, T0)).toBe(0); // never negative
  });

  test("formatElapsed", () => {
    expect(formatElapsed(0)).toBe("0:00");
    expect(formatElapsed(7_000)).toBe("0:07");
    expect(formatElapsed(59_999)).toBe("0:59");
    expect(formatElapsed(60_000)).toBe("1:00");
    expect(formatElapsed(12 * 60_000 + 3_000)).toBe("12:03");
    expect(formatElapsed(3_600_000 + 2 * 60_000 + 3_000)).toBe("1:02:03");
    expect(formatElapsed(-5)).toBe("0:00");
    expect(formatElapsed(NaN)).toBe("0:00");
  });
});

describe("firstLine", () => {
  test("first non-empty trimmed line", () => {
    expect(firstLine("\n\n  Hello there.  \nmore")).toBe("Hello there.");
    expect(firstLine("")).toBe("");
    expect(firstLine(null)).toBe("");
    expect(firstLine("   \n  ")).toBe("");
  });
  test("caps long lines at a word boundary with an ellipsis", () => {
    const long = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
    const out = firstLine(long, 60);
    expect(out.length).toBeLessThanOrEqual(61);
    expect(out.endsWith("…")).toBe(true);
    expect(out).not.toMatch(/\s…$/);
    expect(firstLine("short", 60)).toBe("short");
  });
});

describe("hangup detection", () => {
  test("explicit flags", () => {
    expect(shouldHangup({ ok: true, reply: "Bye", hangup: true })).toBe(true);
    expect(shouldHangup({ ok: true, reply: "Bye", end: true })).toBe(true);
    expect(shouldHangup({ ok: true, action: "hangup" })).toBe(true);
    expect(shouldHangup({ ok: true, reply: "Carry on", hangup: false })).toBe(false);
  });
  test("terminal status on the response or embedded call", () => {
    expect(shouldHangup({ ok: true, status: "completed" })).toBe(true);
    expect(shouldHangup({ ok: true, call: { status: "completed" } })).toBe(true);
    expect(shouldHangup({ ok: true, status: "in-progress", call: { status: "in-progress" } })).toBe(false);
  });
  test("garbage", () => {
    expect(shouldHangup(null)).toBe(false);
    expect(shouldHangup("hangup")).toBe(false);
    expect(shouldHangup(undefined)).toBe(false);
  });
  test("soundsLikeGoodbye heuristic", () => {
    expect(soundsLikeGoodbye("Very good, sir. Goodbye.")).toBe(true);
    expect(soundsLikeGoodbye("That will be all, sir")).toBe(false); // phrase must END the text
    expect(soundsLikeGoodbye("I'll get right on it. That'll be all.")).toBe(true);
    expect(soundsLikeGoodbye("Goodbye is a word I rarely use.")).toBe(false);
  });
});

describe("parseSayResponse", () => {
  test("prefers reply, then text/message", () => {
    expect(parseSayResponse({ ok: true, reply: " Done. ", hangup: false })).toEqual({ text: "Done.", hangup: false });
    expect(parseSayResponse({ ok: true, text: "Alt" })).toEqual({ text: "Alt", hangup: false });
    expect(parseSayResponse({ ok: true, message: "Msg", hangup: true })).toEqual({ text: "Msg", hangup: true });
  });
  test("falls back to the last assistant transcript line", () => {
    const resp = {
      ok: true,
      call: {
        status: "in-progress",
        transcript: [
          { role: "assistant", text: "First", at: 1 },
          { role: "user", text: "Q", at: 2 },
          { role: "assistant", text: "Latest ", at: 3 },
        ],
      },
    };
    expect(parseSayResponse(resp)).toEqual({ text: "Latest", hangup: false });
  });
  test("empty / invalid", () => {
    expect(parseSayResponse(undefined)).toEqual({ text: "", hangup: false });
    expect(parseSayResponse({ ok: true })).toEqual({ text: "", hangup: false });
    expect(parseSayResponse({ ok: true, status: "completed" })).toEqual({ text: "", hangup: true });
  });
});

describe("parseCallEvent", () => {
  test("bare and enveloped payloads", () => {
    expect(parseCallEvent({ id: "c1", status: "ringing", message: "hi" })).toEqual({ id: "c1", status: "ringing", message: "hi" });
    expect(parseCallEvent({ call: { id: "c1", status: "completed", error: "x" } })).toEqual({ id: "c1", status: "completed", error: "x" });
    expect(parseCallEvent({ callId: "c9", status: "failed" })).toEqual({ id: "c9", status: "failed" });
  });
  test("rejects malformed", () => {
    expect(parseCallEvent({ id: "c1" })).toBeNull();
    expect(parseCallEvent({ status: "ringing" })).toBeNull();
    expect(parseCallEvent(null)).toBeNull();
    expect(parseCallEvent("ringing")).toBeNull();
  });
});

describe("labels", () => {
  test("phase and end-reason labels", () => {
    expect(phaseLabel(reduceCall(INITIAL_CALL_STATE, incoming))).toBe("JARVIS is calling");
    expect(phaseLabel(INITIAL_CALL_STATE)).toBe("");
    expect(endReasonLabel("hangup")).toBe("You hung up");
    expect(endReasonLabel("no-answer")).toBe("Missed call");
    expect(endReasonLabel(null)).toBe("Call ended");
    const ended = run([incoming, { type: "ended", reason: "declined", at: T0 }]);
    expect(phaseLabel(ended)).toBe("Declined");
  });
});
