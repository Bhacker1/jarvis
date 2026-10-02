import { describe, expect, test } from "bun:test";
import { triggerSummary, describeCron, humanMs, validateDefinitionJson, touchesOf, sortProtocols, applyProtocolStatus } from "../protocols";
import type { Protocol } from "@jarvis/shared";

describe("triggerSummary / describeCron", () => {
  test("manual, interval, event", () => {
    expect(triggerSummary({ type: "manual" })).toBe("Manual");
    expect(triggerSummary({ type: "interval", everyMs: 30 * 60_000 })).toBe("Every 30 min");
    expect(triggerSummary({ type: "interval", everyMs: 2 * 3_600_000 })).toBe("Every 2 hours");
    expect(triggerSummary({ type: "event", eventType: "gmail.new" })).toBe("On gmail.new");
    expect(triggerSummary({ type: "event", eventType: "job.finished", filter: { project: "x" } })).toBe("On job.finished (1 filter)");
    expect(triggerSummary(null)).toBe("manual");
  });
  test("cron english", () => {
    expect(describeCron("0 8 * * *")).toBe("daily at 08:00");
    expect(describeCron("30 9 * * 1-5")).toBe("weekdays at 09:30");
    expect(describeCron("*/15 * * * *")).toBe("every 15 min");
    expect(describeCron("0 18 * * 5")).toBe("Fridays at 18:00");
    expect(describeCron("bad")).toBe("");
    expect(triggerSummary({ type: "cron", expr: "0 8 * * *" })).toBe("Cron 0 8 * * * — daily at 08:00");
  });
  test("humanMs", () => {
    expect(humanMs(86_400_000)).toBe("1 day");
    expect(humanMs(90_000)).toBe("90s");
  });
});

describe("validateDefinitionJson", () => {
  test("accepts a toolchain and a script", () => {
    expect(validateDefinitionJson(JSON.stringify({ kind: "toolchain", steps: [{ id: "a", tool: "x" }] })).ok).toBe(true);
    expect(validateDefinitionJson(JSON.stringify({ kind: "toolchain", steps: [{ id: "a", agent: { goal: "do" } }] })).ok).toBe(true);
    expect(validateDefinitionJson(JSON.stringify({ kind: "script", source: "console.log(1)" })).ok).toBe(true);
  });
  test("rejects malformed input with a readable reason", () => {
    const r1 = validateDefinitionJson("{");
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error.startsWith("Invalid JSON")).toBe(true);
    const r2 = validateDefinitionJson(JSON.stringify({ kind: "toolchain", steps: [] }));
    expect(r2.ok).toBe(false);
    const r3 = validateDefinitionJson(JSON.stringify({ kind: "toolchain", steps: [{ id: "a" }] }));
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).toContain('step "a"');
    const r4 = validateDefinitionJson(JSON.stringify({ kind: "toolchain", steps: [{ id: "a", tool: "x", onError: "retry" }] }));
    expect(r4.ok).toBe(false);
    const r5 = validateDefinitionJson(JSON.stringify({ kind: "nope" }));
    expect(r5.ok).toBe(false);
    const r6 = validateDefinitionJson(JSON.stringify({ kind: "script" }));
    expect(r6.ok).toBe(false);
  });
});

describe("touchesOf / sortProtocols", () => {
  test("touches from meta, else derived from tool prefixes", () => {
    expect(touchesOf({ kind: "toolchain", steps: [{ id: "a", tool: "gmail_send", input: {}, onError: "stop" }], meta: { touches: ["Gmail"] } })).toEqual(["Gmail"]);
    expect(touchesOf({ kind: "toolchain", steps: [{ id: "a", tool: "gmail_send", input: {}, onError: "stop" }, { id: "b", tool: "gmail_search", input: {}, onError: "stop" }] })).toEqual(["gmail"]);
    expect(touchesOf(null)).toEqual([]);
  });
  test("drafts first, then active, paused, archived; newest first within a group", () => {
    const mk = (id: string, status: Protocol["status"], updatedAt: number) =>
      ({ id, status, updatedAt, name: id, goal: "", kind: "toolchain", definition: { kind: "toolchain", steps: [] }, trigger: { type: "manual" }, policy: "ask", createdBy: "user", createdAt: 0, lastRunAt: null, runCount: 0 }) as unknown as Protocol;
    const out = sortProtocols([mk("ar", "archived", 9), mk("a1", "active", 1), mk("d", "draft", 0), mk("a2", "active", 5), mk("p", "paused", 3)]);
    expect(out.map((p) => p.id)).toEqual(["d", "a2", "a1", "p", "ar"]);
  });
});

describe("applyProtocolStatus", () => {
  const a = { id: "p1", name: "A", status: "draft" } as unknown as Protocol;
  const b = { id: "p2", name: "B", status: "active" } as unknown as Protocol;
  test("replaces an existing protocol in place", () => {
    const out = applyProtocolStatus([a, b], { protocol: { ...a, status: "active" } });
    expect(out?.map((p) => p.id).sort()).toEqual(["p1", "p2"]);
    expect(out?.find((p) => p.id === "p1")?.status).toBe("active");
  });
  test("adds an unknown protocol and drops a deleted one", () => {
    const c = { id: "p3", name: "C", status: "draft" } as unknown as Protocol;
    expect(applyProtocolStatus([a], { protocol: c })?.length).toBe(2);
    expect(applyProtocolStatus([a, b], { protocol: b, deleted: true })?.map((p) => p.id)).toEqual(["p1"]);
  });
  test("returns null for payloads without a protocol id", () => {
    expect(applyProtocolStatus([a], {})).toBeNull();
    expect(applyProtocolStatus([a], undefined)).toBeNull();
    expect(applyProtocolStatus(null, { protocol: { name: "x" } })).toBeNull();
  });
});
