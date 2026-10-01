import { describe, expect, test } from "bun:test";
import { APPROVAL_CODE_ALPHABET, InMemoryApprovalBroker, codesEqual, generateApprovalCode } from "../approvals";
import type { Actor } from "../types";

const actor: Actor = { kind: "agent", conversationId: "main", turnId: "t1" };
const req = (toolName = "gmail_send") => ({ toolName, input: { to: "x" }, effect: `Send ${toolName}`, risk: "send" as const, actor });

describe("approval codes", () => {
  test("4 chars from the unambiguous alphabet", () => {
    expect(APPROVAL_CODE_ALPHABET).toHaveLength(32);
    for (const ch of "0O1I") expect(APPROVAL_CODE_ALPHABET.includes(ch)).toBe(false);
    for (let i = 0; i < 500; i++) {
      const code = generateApprovalCode();
      expect(code).toHaveLength(4);
      for (const ch of code) expect(APPROVAL_CODE_ALPHABET.includes(ch)).toBe(true);
    }
  });

  test("codes vary", () => {
    const set = new Set(Array.from({ length: 200 }, () => generateApprovalCode()));
    expect(set.size).toBeGreaterThan(150);
  });

  test("codesEqual is case-insensitive and trims", () => {
    expect(codesEqual(" 7k2f ", "7K2F")).toBe(true);
    expect(codesEqual("", "7K2F")).toBe(false);
  });
});

describe("InMemoryApprovalBroker", () => {
  test("request creates a pending approval with unique pending codes", async () => {
    const b = new InMemoryApprovalBroker({ now: () => 1_000, defaultTimeoutMs: 5_000 });
    const a = await b.request(req());
    expect(a.status).toBe("pending");
    expect(a.code).toHaveLength(4);
    expect(a.id.startsWith("appr_")).toBe(true);
    expect(a.expiresAt).toBe(6_000);
    expect(a.effect).toBe("Send gmail_send");
    expect(b.listPending()).toHaveLength(1);
    const codes = new Set<string>();
    for (let i = 0; i < 50; i++) codes.add((await b.request(req())).code);
    expect(codes.size).toBe(50);
  });

  test("resolve by id and by code (case-insensitive); waitFor unblocks", async () => {
    const changes: string[] = [];
    const b = new InMemoryApprovalBroker({ onChange: (a) => changes.push(a.status) });
    const a = await b.request(req());
    const waiting = b.waitFor(a.id, 10_000);
    const resolved = await b.resolve(a.code.toLowerCase(), "approved", "telegram");
    expect(resolved?.id).toBe(a.id);
    expect(resolved?.resolvedVia).toBe("telegram");
    expect(await waiting).toBe("approved");
    expect(b.get(a.id)?.status).toBe("approved");
    expect(b.listPending()).toHaveLength(0);
    expect(changes).toEqual(["pending", "approved"]);

    const c = await b.request(req());
    expect((await b.resolve(c.id, "denied", "web"))?.status).toBe("denied");
    expect(await b.waitFor(c.id)).toBe("denied"); // already resolved → immediate
  });

  test("unknown or already-resolved codes return null", async () => {
    const b = new InMemoryApprovalBroker();
    expect(await b.resolve("ZZZZ", "approved", "web")).toBeNull();
    const a = await b.request(req());
    await b.resolve(a.code, "denied", "web");
    expect(await b.resolve(a.code, "approved", "web")).toBeNull();
    expect(await b.resolve("", "approved", "web")).toBeNull();
  });

  test("waitFor times out → expired", async () => {
    const b = new InMemoryApprovalBroker();
    const a = await b.request(req());
    const status = await b.waitFor(a.id, 20);
    expect(status).toBe("expired");
    expect(b.get(a.id)?.resolvedVia).toBe("timeout");
    expect(await b.waitFor("missing")).toBe("expired");
  });

  test("waitFor honours the AbortSignal → expired/cancelled", async () => {
    const b = new InMemoryApprovalBroker();
    const a = await b.request(req());
    const ac = new AbortController();
    const p = b.waitFor(a.id, 10_000, ac.signal);
    setTimeout(() => ac.abort(), 5);
    expect(await p).toBe("expired");
    expect(b.get(a.id)?.resolvedVia).toBe("cancelled");
    const c = await b.request(req());
    const pre = new AbortController();
    pre.abort();
    expect(await b.waitFor(c.id, 10_000, pre.signal)).toBe("expired");
  });

  test("expireStale marks past-due approvals using the injected clock", async () => {
    let t = 0;
    const b = new InMemoryApprovalBroker({ now: () => t, defaultTimeoutMs: 100 });
    const a = await b.request(req());
    t = 50;
    expect(b.listPending()).toHaveLength(1);
    t = 100;
    expect(b.listPending()).toHaveLength(0);
    expect(b.get(a.id)?.status).toBe("expired");
  });

  test("multiple waiters on the same approval all resolve", async () => {
    const b = new InMemoryApprovalBroker();
    const a = await b.request(req());
    const ps = [b.waitFor(a.id), b.waitFor(a.id), b.waitFor(a.id)];
    await b.resolve(a.id, "approved", "ui");
    expect(await Promise.all(ps)).toEqual(["approved", "approved", "approved"]);
  });

  test("restore + history trimming", async () => {
    let t = 0;
    const b = new InMemoryApprovalBroker({ now: () => ++t, maxHistory: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) {
      const a = await b.request(req());
      ids.push(a.id);
      await b.resolve(a.id, "approved", "ui");
    }
    expect(b.list().length).toBeLessThanOrEqual(3);
    expect(b.get(ids[0]!)).toBeUndefined();
    const restored = { ...(await b.request(req())), id: "appr_restored", status: "pending" as const };
    b.restore(restored);
    expect(b.get("appr_restored")?.status).toBe("pending");
  });

  test("request validates toolName and resolve validates status", async () => {
    const b = new InMemoryApprovalBroker();
    await expect(b.request({ ...req(), toolName: "" })).rejects.toThrow(TypeError);
    const a = await b.request(req());
    await expect(b.resolve(a.id, "pending" as never, "ui")).rejects.toThrow(TypeError);
  });
});
