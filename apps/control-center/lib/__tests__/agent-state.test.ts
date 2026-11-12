import { describe, expect, test } from "bun:test";
import type { Approval } from "@jarvis/shared";
import { INITIAL_AGENT_STATE, reduceAgentState, deriveAgentState, type AgentState } from "../agent-state";

const T = 1_700_000_000_000;
const ev = (type: string, payload: Record<string, unknown> = {}, at = T, ch = "agent:c1") => ({
  type: "job_event",
  event: { seq: 1, jobId: ch, type, payload: { type, ...payload }, at },
});
const msg = (s: AgentState, m: unknown, now = T) => reduceAgentState(s, { kind: "message", msg: m, now });
const approval = (id: string, status = "pending") =>
  ({ id, code: "AB12", toolName: "send_email", status, createdAt: T, expiresAt: T + 60_000 }) as unknown as Approval;

describe("agent state", () => {
  test("idle by default", () => {
    expect(deriveAgentState(INITIAL_AGENT_STATE, T).label).toBe("IDLE");
  });

  test("turn → thinking → acting → thinking → idle", () => {
    let s = msg(INITIAL_AGENT_STATE, ev("turn_start", { turnId: "t1" }));
    expect(s.label).toBe("THINKING");
    s = msg(s, ev("tool_use_start", { toolUseId: "u1", name: "list_tasks", input: {} }), T + 10);
    expect(s.label).toBe("ACTING:list_tasks");
    expect(s.since).toBe(T + 10);
    s = msg(s, ev("tool_result", { toolUseId: "u1", name: "list_tasks", summary: "", isError: false, durationMs: 4 }), T + 20);
    expect(s.label).toBe("THINKING");
    s = msg(s, ev("turn_end", { status: "succeeded" }), T + 30);
    expect(s.label).toBe("IDLE");
  });

  test("approvals: required/resolved and global envelope", () => {
    let s = msg(INITIAL_AGENT_STATE, ev("approval_required", { approval: approval("a1") }));
    expect(s.label).toBe("WAITING FOR APPROVAL (1)");
    s = msg(s, { type: "global", event: { kind: "approval", data: { approval: approval("a2") }, at: T } });
    expect(deriveAgentState(s, T).pendingCount).toBe(2);
    s = msg(s, ev("approval_resolved", { approvalId: "a1", status: "approved" }));
    s = msg(s, { type: "global", event: { kind: "approval", data: { approval: approval("a2", "denied") }, at: T } });
    expect(s.label).toBe("IDLE");
  });

  test("seed replaces pending set; expired approvals do not count", () => {
    let s = reduceAgentState(INITIAL_AGENT_STATE, { kind: "seed", pending: [approval("a1")], now: T });
    expect(s.label).toBe("WAITING FOR APPROVAL (1)");
    s = reduceAgentState(s, { kind: "tick", now: T + 120_000 });
    expect(s.label).toBe("IDLE");
  });

  test("presence drives LISTENING; replayed old events are ignored", () => {
    let s = msg(INITIAL_AGENT_STATE, { type: "global", event: { kind: "presence", data: { state: "listening" }, at: T } });
    expect(s.label).toBe("LISTENING");
    s = msg(s, ev("turn_start", { turnId: "old" }, T - 3_600_000));
    expect(s.label).toBe("LISTENING");
  });

  test("non-agent channels are ignored", () => {
    const s = msg(INITIAL_AGENT_STATE, ev("turn_start", {}, T, "job123"));
    expect(s).toBe(INITIAL_AGENT_STATE);
  });
});
