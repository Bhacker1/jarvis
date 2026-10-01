import { describe, expect, test } from "bun:test";
import { PERSISTED_EVENT_TYPES, SeqCounter, replayFromMessages, toJobEvent, toReplayEvent } from "../stream";

describe("SeqCounter", () => {
  test("is monotonic per key and independent across keys", () => {
    const c = new SeqCounter();
    expect(c.next("agent:main")).toBe(1);
    expect(c.next("agent:main")).toBe(2);
    expect(c.next("agent:other")).toBe(1);
    expect(c.current("agent:main")).toBe(2);
  });

  test("seeds from persisted state so a restart never repeats a seq", () => {
    const c = new SeqCounter((key) => (key === "agent:main" ? 41 : 0));
    expect(c.current("agent:main")).toBe(41);
    expect(c.next("agent:main")).toBe(42);
    expect(c.next("agent:fresh")).toBe(1);
  });

  test("a throwing seed falls back to 0; reset forgets a key", () => {
    const c = new SeqCounter(() => {
      throw new Error("db down");
    });
    expect(c.next("x")).toBe(1);
    c.reset("x");
    expect(c.next("x")).toBe(1);
  });
});

describe("replay", () => {
  const msgs = [
    { role: "user" as const, text: "hello", createdAt: 1000 },
    { role: "assistant" as const, text: "", createdAt: 1001 }, // tool_use-only assistant turn
    { role: "user" as const, text: "", createdAt: 1002 }, // tool_result message
    { role: "assistant" as const, text: "Good evening, sir.", createdAt: 1003 },
  ];

  test("toReplayEvent maps roles and skips text-less messages", () => {
    expect(toReplayEvent(msgs[0]!)).toEqual({ type: "user_message", text: "hello", createdAt: 1000 });
    expect(toReplayEvent(msgs[1]!)).toBeNull();
    expect(toReplayEvent(msgs[3]!)).toEqual({ type: "assistant_message", text: "Good evening, sir.", createdAt: 1003 });
  });

  test("replayFromMessages numbers events after startSeq on the agent channel", () => {
    const events = replayFromMessages("main", msgs, 10);
    expect(events.map((e) => e.seq)).toEqual([11, 12]);
    expect(events.every((e) => e.jobId === "agent:main")).toBe(true);
    expect(events.map((e) => String(e.type))).toEqual(["user_message", "assistant_message"]);
    expect(events[1]!.payload).toEqual({ type: "assistant_message", text: "Good evening, sir.", createdAt: 1003 });
    expect(events[1]!.at).toBe(1003);
  });

  test("toJobEvent wraps a live turn event in the job_event envelope", () => {
    const ev = toJobEvent("c1", 7, { type: "text_delta", text: "Hel" }, 5000);
    expect(ev as unknown).toEqual({ seq: 7, jobId: "agent:c1", type: "text_delta", payload: { type: "text_delta", text: "Hel" }, at: 5000 });
    expect(PERSISTED_EVENT_TYPES.has("text_delta")).toBe(false);
    expect(PERSISTED_EVENT_TYPES.has("assistant_message")).toBe(true);
  });
});
