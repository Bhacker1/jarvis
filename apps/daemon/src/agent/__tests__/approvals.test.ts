// PersistedApprovalBroker lifecycle against an in-memory SQLite.
// JARVIS_DB_PATH must be set before db/client is imported — hence the dynamic imports.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Approval } from "@jarvis/core";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-agent-${process.pid}`;

const client = await import("../../db/client");
const mk2 = await import("../../db/repo-mk2");
const { PersistedApprovalBroker } = await import("../approvals");

beforeAll(() => {
  client.ensureSchema();
});

// bun runs every test file in one process, so the :memory: DB is shared with
// db/__tests__/repo-mk2.test.ts — leave no pending approvals behind.
afterAll(() => {
  client.sqlite.query("UPDATE approvals SET status = 'expired', resolved_at = ?1, resolved_via = 'test-cleanup' WHERE status = 'pending'").run(Date.now());
});

const actor = { kind: "user", via: "test" } as const;
const req = (toolName = "gmail_send") => ({ toolName, input: { to: "a@b.c" }, effect: `Send ${toolName}`, risk: "send" as const, actor });

function makeBroker(changes: { approval: Approval; change: string }[], timeoutMs = 60_000) {
  return new PersistedApprovalBroker({
    defaultTimeoutMs: () => timeoutMs,
    sweepIntervalMs: 0,
    onChange: (approval, change) => changes.push({ approval, change }),
  });
}

describe("PersistedApprovalBroker", () => {
  test("request persists a pending row with a 4-char code and notifies 'created'", async () => {
    const changes: { approval: Approval; change: string }[] = [];
    const broker = makeBroker(changes);
    const a = await broker.request(req());
    expect(a.status).toBe("pending");
    expect(a.code).toMatch(/^[A-Z0-9]{4,6}$/);
    expect(a.expiresAt - a.createdAt).toBe(60_000);
    const row = mk2.getApproval(a.id);
    expect(row?.status).toBe("pending");
    expect(row?.code).toBe(a.code);
    expect(changes.map((c) => c.change)).toEqual(["created"]);
    expect(broker.listPending().some((p) => p.id === a.id)).toBe(true);
    broker.stop();
  });

  test("approve by code wakes waitFor, updates the DB and notifies 'resolved'", async () => {
    const changes: { approval: Approval; change: string }[] = [];
    const broker = makeBroker(changes);
    const a = await broker.request(req("shell_run"));
    const waiting = broker.waitFor(a.id);
    const resolved = await broker.resolve(a.code.toLowerCase(), "approved", "telegram:123");
    expect(resolved?.id).toBe(a.id);
    expect(resolved?.status).toBe("approved");
    expect(resolved?.resolvedVia).toBe("telegram:123");
    expect(await waiting).toBe("approved");
    expect(mk2.getApproval(a.id)?.status).toBe("approved");
    expect(changes.map((c) => c.change)).toEqual(["created", "resolved"]);
    // Resolving again finds nothing pending.
    expect(await broker.resolve(a.id, "denied", "web")).toBeNull();
    broker.stop();
  });

  test("deny by id", async () => {
    const changes: { approval: Approval; change: string }[] = [];
    const broker = makeBroker(changes);
    const a = await broker.request(req("delete_path"));
    const waiting = broker.waitFor(a.id);
    const resolved = await broker.resolve(a.id, "denied", "web");
    expect(resolved?.status).toBe("denied");
    expect(await waiting).toBe("denied");
    expect(mk2.getApproval(a.id)?.status).toBe("denied");
    broker.stop();
  });

  test("waitFor times out → expired in memory and DB, notifies 'expired'", async () => {
    const changes: { approval: Approval; change: string }[] = [];
    const broker = makeBroker(changes, 30);
    const a = await broker.request(req("http_post"));
    expect(await broker.waitFor(a.id)).toBe("expired");
    expect(mk2.getApproval(a.id)?.status).toBe("expired");
    expect(mk2.getApproval(a.id)?.resolvedVia).toBe("timeout");
    expect(changes.map((c) => c.change)).toEqual(["created", "expired"]);
    broker.stop();
  });

  test("an aborted waitFor expires the approval with resolvedVia 'cancelled'", async () => {
    const broker = makeBroker([]);
    const a = await broker.request(req("git_push"));
    const ac = new AbortController();
    const waiting = broker.waitFor(a.id, undefined, ac.signal);
    ac.abort();
    expect(await waiting).toBe("expired");
    expect(mk2.getApproval(a.id)?.status).toBe("expired");
    expect(mk2.getApproval(a.id)?.resolvedVia).toBe("cancelled");
    broker.stop();
  });

  test("restore() loads pending rows created by a previous broker so waitFor/resolve work after a restart", async () => {
    const first = makeBroker([]);
    const a = await first.request(req("send_imessage"));
    first.stop();

    const changes: { approval: Approval; change: string }[] = [];
    const second = makeBroker(changes);
    expect(second.restore()).toBeGreaterThanOrEqual(1);
    const waiting = second.waitFor(a.id);
    const resolved = await second.resolve(a.code, "approved", "web");
    expect(resolved?.status).toBe("approved");
    expect(await waiting).toBe("approved");
    expect(changes.map((c) => c.change)).toEqual(["resolved"]);
    second.stop();
  });

  test("sweep() expires overdue rows that exist only in the DB", async () => {
    const stale = mk2.createApproval({ ...req("stale_tool"), timeoutMs: 1 });
    await new Promise((r) => setTimeout(r, 5));
    const broker = makeBroker([]);
    expect(broker.sweep()).toBeGreaterThanOrEqual(1);
    expect(mk2.getApproval(stale.id)?.status).toBe("expired");
    broker.stop();
  });

  test("resolve() of an unknown id/code returns null", async () => {
    const broker = makeBroker([]);
    expect(await broker.resolve("ZZZZ", "approved", "web")).toBeNull();
    expect(await broker.resolve("", "approved", "web")).toBeNull();
    broker.stop();
  });
});
