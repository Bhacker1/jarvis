import { describe, expect, test } from "bun:test";
import type { JobEvent, Approval } from "@jarvis/shared";
import {
  EMPTY_TRANSCRIPT,
  reduceTurnEvent,
  reduceJobEvent,
  buildTranscript,
  addPendingUser,
  pendingApprovals,
  settleTranscript,
  repairSpacing,
} from "../transcript";

let seq = 0;
function ev(type: string, payload: Record<string, unknown> = {}, at = 1_000 + seq): JobEvent {
  seq++;
  return { seq, jobId: "agent:main", type: type as JobEvent["type"], payload, at };
}

const approval: Approval = {
  id: "ap1",
  code: "7K2F",
  toolName: "gmail_send",
  input: { to: "x@y.z" },
  effect: "Send an email to x@y.z",
  risk: "send",
  actor: { kind: "agent", conversationId: "main", turnId: "t1" },
  status: "pending",
  createdAt: 1,
  expiresAt: 2,
};

describe("transcript reducer", () => {
  test("replay: user_message + assistant_message become settled bubbles", () => {
    seq = 0;
    const st = buildTranscript([
      ev("user_message", { text: "hello", createdAt: 10 }),
      ev("assistant_message", { text: "Good evening, sir.", createdAt: 11 }),
      ev("user_message", { text: "status?", createdAt: 12 }),
      ev("assistant_message", { text: "All systems nominal.", createdAt: 13 }),
    ]);
    expect(st.busy).toBe(false);
    expect(st.items.map((i) => i.kind)).toEqual(["user", "assistant", "user", "assistant"]);
    const a = st.items[1];
    if (a.kind !== "assistant") throw new Error();
    expect(a.streaming).toBe(false);
    expect(a.text).toBe("Good evening, sir.");
    expect(a.at).toBe(11);
    expect(st.lastSeq).toBe(4);
  });

  test("live: deltas accumulate into one bubble; assistant_message finalises; turn_end clears busy", () => {
    seq = 0;
    let st = addPendingUser(EMPTY_TRANSCRIPT, "hi");
    expect(st.busy).toBe(true);
    st = reduceJobEvent(st, ev("user_message", { text: "hi" }));
    // the optimistic bubble was replaced, not duplicated
    expect(st.items.filter((i) => i.kind === "user").length).toBe(1);
    st = reduceJobEvent(st, ev("turn_start", { turnId: "t1" }));
    st = reduceJobEvent(st, ev("text_delta", { text: "As " }));
    st = reduceJobEvent(st, ev("text_delta", { text: "you wish." }));
    expect(st.items.length).toBe(2);
    const a1 = st.items[1];
    if (a1.kind !== "assistant") throw new Error();
    expect(a1.streaming).toBe(true);
    expect(a1.text).toBe("As you wish.");
    st = reduceJobEvent(st, ev("assistant_message", { text: "As you wish." }));
    st = reduceJobEvent(st, ev("turn_end", { status: "succeeded" }));
    expect(st.busy).toBe(false);
    expect(st.inFlightId).toBeNull();
    expect(st.lastFinalText).toBe("As you wish.");
    const a2 = st.items[1];
    if (a2.kind !== "assistant") throw new Error();
    expect(a2.streaming).toBe(false);
    expect(a2.status).toBe("succeeded");
    expect(st.items.length).toBe(2);
  });

  test("tool chips: start → running, result → ok/error with summary", () => {
    seq = 0;
    let st = reduceJobEvent(EMPTY_TRANSCRIPT, ev("turn_start", { turnId: "t" }));
    st = reduceJobEvent(st, ev("tool_use_start", { toolUseId: "tu1", name: "list_tasks", input: {} }));
    st = reduceJobEvent(st, ev("tool_use_start", { toolUseId: "tu2", name: "run_command", input: { cmd: "ls" } }));
    let a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.tools.map((t) => t.status)).toEqual(["running", "running"]);
    st = reduceJobEvent(st, ev("tool_result", { toolUseId: "tu1", name: "list_tasks", summary: "3 tasks", isError: false, durationMs: 12 }));
    st = reduceJobEvent(st, ev("tool_result", { toolUseId: "tu2", name: "run_command", summary: "denied", isError: true, durationMs: 1 }));
    a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.tools[0]).toMatchObject({ status: "ok", summary: "3 tasks", durationMs: 12, input: {} });
    expect(a.tools[1]).toMatchObject({ status: "error", summary: "denied" });
    // duplicate tool_use_start is ignored
    st = reduceJobEvent(st, ev("tool_use_start", { toolUseId: "tu1", name: "list_tasks", input: {} }));
    a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.tools.length).toBe(2);
  });

  test("approval card appears inline after the text so far and resolves in place", () => {
    seq = 0;
    let st = reduceJobEvent(EMPTY_TRANSCRIPT, ev("turn_start", { turnId: "t" }));
    st = reduceJobEvent(st, ev("text_delta", { text: "I'll need your go-ahead." }));
    st = reduceJobEvent(st, ev("approval_required", { approval }));
    expect(st.items.map((i) => i.kind)).toEqual(["assistant", "approval"]);
    expect(pendingApprovals(st).map((a) => a.id)).toEqual(["ap1"]);
    expect(st.busy).toBe(true);
    st = reduceJobEvent(st, ev("approval_resolved", { approvalId: "ap1", status: "approved" }));
    expect(pendingApprovals(st)).toEqual([]);
    const card = st.items[1];
    if (card.kind !== "approval") throw new Error();
    expect(card.approval.status).toBe("approved");
    // text after the approval opens a NEW bubble
    st = reduceJobEvent(st, ev("text_delta", { text: "Sent." }));
    expect(st.items.map((i) => i.kind)).toEqual(["assistant", "approval", "assistant"]);
    st = reduceJobEvent(st, ev("assistant_message", { text: "Sent." }));
    st = reduceJobEvent(st, ev("turn_end", { status: "succeeded" }));
    expect(st.busy).toBe(false);
    const last = st.items[2];
    if (last.kind !== "assistant") throw new Error();
    expect(last.text).toBe("Sent.");
  });

  test("protocol_debrief yields a debrief card once per protocol", () => {
    seq = 0;
    let st = reduceJobEvent(EMPTY_TRANSCRIPT, ev("turn_start", { turnId: "t" }));
    st = reduceJobEvent(st, ev("protocol_debrief", { protocolId: "p1" }));
    st = reduceJobEvent(st, ev("protocol_debrief", { protocolId: "p1" }));
    expect(st.items.filter((i) => i.kind === "debrief").length).toBe(1);
    expect(st.items[0]).toMatchObject({ kind: "debrief", protocolId: "p1" });
  });

  test("error attaches to the in-flight bubble or stands alone; failed turn_end sets status", () => {
    seq = 0;
    let st = reduceJobEvent(EMPTY_TRANSCRIPT, ev("turn_start", { turnId: "t" }));
    st = reduceJobEvent(st, ev("text_delta", { text: "Working" }));
    st = reduceJobEvent(st, ev("error", { message: "rate limited" }));
    st = reduceJobEvent(st, ev("turn_end", { status: "failed" }));
    const a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.error).toBe("rate limited");
    expect(a.status).toBe("failed");
    expect(st.busy).toBe(false);

    const lone = reduceJobEvent(EMPTY_TRANSCRIPT, ev("error", { message: "boom" }));
    expect(lone.items[0]).toMatchObject({ kind: "error", message: "boom" });
  });

  test("duplicate seqs are ignored (idempotent replay)", () => {
    const e = { seq: 5, jobId: "agent:main", type: "text_delta" as const, payload: { text: "x" }, at: 1 } as unknown as JobEvent;
    let st = reduceJobEvent(EMPTY_TRANSCRIPT, e);
    st = reduceJobEvent(st, e);
    const a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.text).toBe("x");
  });

  test("usage accumulates across iterations of one turn", () => {
    let st = reduceTurnEvent(EMPTY_TRANSCRIPT, { type: "turn_start", turnId: "t" });
    st = reduceTurnEvent(st, { type: "text_delta", text: "a" });
    st = reduceTurnEvent(st, { type: "usage", inputTokens: 10, outputTokens: 5, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01 });
    st = reduceTurnEvent(st, { type: "usage", inputTokens: 20, outputTokens: 5, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.02 });
    const a = st.items[0];
    if (a.kind !== "assistant") throw new Error();
    expect(a.usage).toEqual({ inputTokens: 30, outputTokens: 10, cacheReadTokens: 100, cacheWriteTokens: 0, costUsd: 0.03 });
  });
});

describe("transcript reducer: multi-step turns and dropped connections", () => {
  const fold = (events: Array<[string, Record<string, unknown>?]>) => buildTranscript(events.map(([t, p]) => ev(t, p ?? {})));
  const lastAssistant = (st: ReturnType<typeof buildTranscript>) => [...st.items].reverse().find((it) => it.kind === "assistant") as Extract<(typeof st.items)[number], { kind: "assistant" }>;

  test("text after a tool call starts a new paragraph, and the final message does not erase what came before it", () => {
    const st = fold([
      ["turn_start"],
      ["text_delta", { text: "I'll check your calendar." }],
      ["tool_use_start", { toolUseId: "t1", name: "gcal_list", input: {} }],
      ["tool_result", { toolUseId: "t1", name: "gcal_list", isError: false, summary: "3 events", durationMs: 40 }],
      ["text_delta", { text: "You have three meetings." }],
      ["assistant_message", { text: "You have three meetings." }], // API provider: the last round only
      ["turn_end", { status: "succeeded" }],
    ]);
    expect(lastAssistant(st).text).toBe("I'll check your calendar.\n\nYou have three meetings.");
    expect(st.busy).toBe(false);
    expect(st.turns).toBe(1);
  });

  test("an old turn whose recorded final text ran its sentences together keeps the streamed paragraphs", () => {
    const st = fold([
      ["turn_start"],
      ["text_delta", { text: "Just confirming before I give you the answer." }],
      ["tool_use_start", { toolUseId: "t1", name: "get_settings", input: {} }],
      ["tool_result", { toolUseId: "t1", name: "get_settings", isError: false, summary: "ok", durationMs: 12 }],
      ["text_delta", { text: "Correct, sir." }],
      ["assistant_message", { text: "Just confirming before I give you the answer.Correct, sir." }],
      ["turn_end", { status: "succeeded" }],
    ]);
    expect(lastAssistant(st).text).toBe("Just confirming before I give you the answer.\n\nCorrect, sir.");
  });

  test("a replayed reply with run-together sentences takes the stored text; anything else is left alone", () => {
    const st = fold([
      ["user_message", { text: "is the listener on?" }],
      ["assistant_message", { text: "Checking the setting first.Correct, sir." }],
      ["user_message", { text: "thanks" }],
      ["assistant_message", { text: "Any time." }],
    ]);
    const fixed = repairSpacing(st, ["Checking the setting first.\n\nCorrect, sir.", "Any time.", "A reply that is not on screen."]);
    const texts = fixed.items.flatMap((it) => (it.kind === "assistant" ? [it.text] : []));
    expect(texts).toEqual(["Checking the setting first.\n\nCorrect, sir.", "Any time."]);
    expect(repairSpacing(st, [])).toBe(st);
    expect(repairSpacing(fixed, ["Any time."])).toBe(fixed);
  });

  test("a provider that already separated the blocks is not double-spaced; a different final text still wins", () => {
    const st = fold([
      ["turn_start"],
      ["text_delta", { text: "Checking." }],
      ["tool_use_start", { toolUseId: "t1", name: "recall", input: {} }],
      ["text_delta", { text: "\n\nDone." }],
      ["assistant_message", { text: "Something else entirely." }],
      ["turn_end", { status: "succeeded" }],
    ]);
    expect(lastAssistant(st).text).toBe("Something else entirely.");
    const kept = fold([["turn_start"], ["text_delta", { text: "Checking." }], ["tool_use_start", { toolUseId: "t1", name: "recall", input: {} }], ["text_delta", { text: "\n\nDone." }]]);
    expect(lastAssistant(kept).text).toBe("Checking.\n\nDone.");
  });

  test("a turn cancelled before any output does not stamp the previous reply", () => {
    const st = fold([
      ["user_message", { text: "first" }],
      ["assistant_message", { text: "An older answer." }],
      ["user_message", { text: "second" }],
      ["turn_start"],
      ["turn_end", { status: "cancelled" }],
    ]);
    expect(lastAssistant(st).status).toBeUndefined();
    expect(st.items.at(-1)).toMatchObject({ kind: "error", message: "Cancelled before a reply." });
    expect(st.busy).toBe(false);
  });

  test("settleTranscript clears a busy flag the stream never cleared, and keeps lastSeq so later events still fold", () => {
    const stuck = fold([
      ["user_message", { text: "go" }],
      ["turn_start"],
      ["tool_use_start", { toolUseId: "t1", name: "shell_run", input: {} }],
      ["text_delta", { text: "Working" }],
      // socket drops here: no assistant_message, no turn_end
    ]);
    expect(stuck.busy).toBe(true);
    const settled = settleTranscript(stuck);
    expect(settled.busy).toBe(false);
    expect(settled.inFlightId).toBeNull();
    expect(settled.lastSeq).toBe(stuck.lastSeq);
    expect(lastAssistant(settled)).toMatchObject({ streaming: false, text: "Working", tools: [] }); // the unresolved chip is not shown as done
    expect(settleTranscript(settled)).toBe(settled);
    // The reply then arrives by replay: it completes the cut-off bubble rather than adding a second one.
    const next = reduceJobEvent(settled, ev("assistant_message", { text: "Working through it. Finished." }));
    expect(next.items.filter((it) => it.kind === "assistant")).toHaveLength(1);
    expect(next.items.at(-1)).toMatchObject({ kind: "assistant", text: "Working through it. Finished.", cutOff: false });
  });

  test("a tool result settles its chip after an approval card closed the chip's bubble", () => {
    const st = fold([
      ["user_message", { text: "email Sam" }],
      ["turn_start"],
      ["text_delta", { text: "Loading the mail tools." }],
      ["tool_use_start", { toolUseId: "ts1", name: "ToolSearch", input: { query: "gmail" } }],
      ["tool_use_start", { toolUseId: "gm1", name: "gmail_send", input: {} }],
      ["approval_required", { approval }],
      ["tool_result", { toolUseId: "ts1", name: "ToolSearch", isError: false, summary: "2 tools", durationMs: 3 }],
      ["tool_use_start", { toolUseId: "ts1", name: "ToolSearch", input: { query: "gmail" } }], // a late duplicate start
    ]);
    const chips = st.items.flatMap((it) => (it.kind === "assistant" ? it.tools : []));
    expect(chips.map((c) => [c.toolUseId, c.status])).toEqual([
      ["ts1", "ok"],
      ["gm1", "running"],
    ]);
    expect(chips[0]).toMatchObject({ summary: "2 tools", durationMs: 3, input: { query: "gmail" } });
    expect(st.items.filter((it) => it.kind === "assistant")).toHaveLength(1); // no empty bubble for the result
  });
});
