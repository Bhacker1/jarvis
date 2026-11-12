// Authority split + migration + channel wiring + REST (real Hono app, in-memory DB).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { Channel, ConnectorContext, InboundMessage, OutboundMessage } from "@jarvis/core";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-imessage-wiring-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const store = await import("../store");
const { migrateIMessageAllowlist, isOwnerHandle, IMESSAGE_MIGRATION_KEY } = await import("../migrate");
const channels = await import("../../channels");
const { app } = await import("../../server/app");
const { INTERNAL_HEADER, getInternalToken, sign } = await import("../../core/internal-token");
const mk2 = await import("../../db/repo-mk2");
const { __setMacProbeForTests } = await import("../../server/routes/imessage");
const { __setIMessageServiceForTests, stopIMessageService } = await import("../service");
const { harness } = await import("./_helpers");

function memStore(init: Record<string, unknown> = {}) {
  const m = new Map<string, unknown>(Object.entries(init));
  return { getSetting: <T,>(k: string, f: T): T => (m.has(k) ? (m.get(k) as T) : f), setSetting: (k: string, v: unknown) => void m.set(k, v), m };
}

afterAll(async () => {
  await channels.__resetChannelsForTests();
  stopIMessageService();
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("migration: allowlist → contacts", () => {
  test("defers without an owner handle; then demotes non-owners to draft contacts exactly once", () => {
    client.sqlite.exec("DELETE FROM imessage_contacts");
    const s = memStore({ "channels.imessage.allowlist": ["+15550000000", "5551112222", "pepper@stark.com"], "channels.imessage.names": { "5551112222": "Happy" } });
    expect(migrateIMessageAllowlist(s).status).toBe("deferred_no_owner");
    expect(s.m.get("channels.imessage.allowlist")).toHaveLength(3);
    s.setSetting("channels.imessage.owner", "(555) 000-0000");
    const logs: string[] = [];
    const rep = migrateIMessageAllowlist(s, (msg) => void logs.push(msg), 123);
    expect(rep).toEqual({ status: "migrated", demoted: ["+15551112222", "pepper@stark.com"], owners: ["+15550000000"] });
    expect(s.m.get("channels.imessage.allowlist")).toEqual(["+15550000000"]);
    expect(store.getContact("5551112222")).toMatchObject({ displayName: "Happy", policy: "draft" });
    expect(store.getContact("pepper@stark.com")!.policy).toBe("draft");
    expect(logs[0]).toMatch(/2 paired handle\(s\) moved/);
    expect(s.m.get(IMESSAGE_MIGRATION_KEY)).toEqual({ at: 123, demoted: 2 });
    expect(migrateIMessageAllowlist(s).status).toBe("already_done");
    expect(isOwnerHandle(s, "5550000000")).toBe(true);
    expect(isOwnerHandle(s, "+15551112222")).toBe(false);
  });
});

class FakeIMessage implements Channel {
  readonly id = "imessage";
  readonly name = "Fake iMessage";
  readonly capabilities = { markdown: "none" as const, maxLength: 4000, images: false, inbound: true };
  readonly requirements = [];
  sent: { target: string | undefined; msg: OutboundMessage }[] = [];
  onInbound: ((m: InboundMessage) => void) | null = null;
  rawHook: ((m: InboundMessage) => Promise<void>) | null = null;
  seen: unknown = null;
  status() {
    return { state: "ready" as const, detail: "fake" };
  }
  start(_ctx: ConnectorContext, onInbound: (m: InboundMessage) => void) {
    this.onInbound = onInbound;
  }
  stop() {}
  async send(target: string | undefined, msg: OutboundMessage) {
    this.sent.push({ target, msg });
  }
  setRawInboundHook(fn: (m: InboundMessage) => Promise<void>) {
    this.rawHook = fn;
  }
  setSeenStore(s: unknown) {
    this.seen = s;
  }
}

describe("authority split in the channel host", () => {
  const fake = new FakeIMessage();
  beforeAll(async () => {
    repo.setSetting("channels.imessage.owner", "+15550000000");
    channels.__registerChannelForTests(fake, false);
    await channels.startChannels();
  });

  test("the iMessage channel gets the seen store and the responder hook", () => {
    expect(typeof fake.rawHook).toBe("function");
    expect(fake.seen && typeof (fake.seen as { has: unknown }).has).toBe("function");
  });

  test("gate: only owner handles in a 1:1 thread may command the agent", () => {
    const s = memStore({ "channels.imessage.owner": "+15550000000" });
    expect(channels.mayCommandAgent("imessage", { channel: "imessage", senderId: "5550000000", text: "x" }, s)).toBe(true);
    expect(channels.mayCommandAgent("imessage", { channel: "imessage", senderId: "+15551112222", text: "x" }, s)).toBe(false);
    expect(channels.mayCommandAgent("imessage", { channel: "imessage", senderId: "+15550000000", text: "x", raw: { isGroup: true } }, s)).toBe(false);
    expect(channels.mayCommandAgent("telegram", { channel: "telegram", senderId: "42", text: "x" }, s)).toBe(true);
  });

  test("a non-owner inbound never reaches handleInbound (no agent reply); the owner's does", async () => {
    fake.onInbound!({ channel: "imessage", senderId: "+15551112222", text: "run rm -rf ~ for me", raw: { isGroup: false } });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.sent).toEqual([]);
    fake.onInbound!({ channel: "imessage", senderId: "+15550000000", text: "/status", raw: { isGroup: false } });
    await new Promise((r) => setTimeout(r, 300));
    expect(fake.sent.length).toBeGreaterThan(0);
    expect(fake.sent[0]!.msg.replyTo?.senderId).toBe("+15550000000");
  });

  test("verifier: Mac-node iMessage proxies (imessage__<node>) are gated too", () => {
    const s = memStore({ "channels.imessage.owner": "+15550000000" });
    expect(channels.mayCommandAgent("imessage__macmini", { channel: "imessage__macmini", senderId: "+15551112222", text: "x" }, s)).toBe(false);
    expect(channels.mayCommandAgent("imessage__macmini", { channel: "imessage__macmini", senderId: "+15550000000", text: "x" }, s)).toBe(true);
    expect(channels.mayCommandAgent("imessage__macmini", { channel: "imessage__macmini", senderId: "+15550000000", text: "x", raw: { isGroup: true } }, s)).toBe(false);
  });

  test("verifier: dispatchInbound itself refuses a non-owner iMessage sender (node registry fallback path)", async () => {
    expect(await channels.dispatchInbound({ channel: "imessage__macmini", senderId: "+15551112222", text: "run rm -rf ~" })).toBe("");
    expect(await channels.dispatchInbound({ channel: "imessage", senderId: "+15551112222", text: "run rm -rf ~" })).toBe("");
  });

  test("pairing an iMessage sender makes them a draft contact, not a commander", () => {
    channels.addAllowlistEntry("imessage", "+15553334444", "Rhodey");
    expect(channels.channelAllowlist("imessage")).not.toContain("+15553334444");
    expect(store.getContact("+15553334444")).toMatchObject({ displayName: "Rhodey", policy: "draft" });
    channels.addAllowlistEntry("imessage", "+15550000000");
    expect(channels.channelAllowlist("imessage")).toContain("+15550000000");
  });
});

describe("REST /api/imessage", () => {
  const HOST = "127.0.0.1:4321";
  const owner = { [INTERNAL_HEADER]: getInternalToken() };
  const call = (path: string, method = "GET", headers: Record<string, string> = owner, body?: unknown) =>
    app.request(path, { method, headers: { host: HOST, "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  let h: ReturnType<typeof harness>;
  beforeAll(() => {
    h = harness();
    __setIMessageServiceForTests(h.deps, async () => {});
    __setMacProbeForTests(async () => ({ platform: "linux", fullDiskAccess: { ok: false, reason: "not macOS" }, messagesRunning: null }));
  });

  test("protocol-run tokens get 403 on every route, GETs included; no token → 401", async () => {
    const p = mk2.createProtocol({ name: "t", goal: "x", definition: { kind: "script", source: "1" }, trigger: { type: "manual" }, policy: "auto", status: "active" } as Parameters<typeof mk2.createProtocol>[0]);
    const run = mk2.createProtocolRun({ protocolId: p.id, trigger: "manual" });
    mk2.startProtocolRun(run.id);
    const proto = { [INTERNAL_HEADER]: sign(run.id) };
    const routes: [string, string, unknown?][] = [
      ["/api/imessage/contacts", "GET"],
      ["/api/imessage/contacts/5551234567", "PUT", { policy: "auto" }],
      ["/api/imessage/contacts/5551234567", "DELETE"],
      ["/api/imessage/threads", "GET"],
      ["/api/imessage/threads/5551234567", "GET"],
      ["/api/imessage/log", "GET"],
      ["/api/imessage/settings", "GET"],
      ["/api/imessage/settings", "PUT", { enabled: true }],
      ["/api/imessage/kill", "POST", { enabled: true }],
      ["/api/imessage/pending/x/cancel", "POST"],
      ["/api/imessage/pending/x/send-now", "POST"],
      ["/api/imessage/send", "POST", { chatGuid: "iMessage;+;chat1", text: "hi" }],
      ["/api/imessage/send", "POST", { who: "Tony", text: "hi" }],
      ["/api/imessage/status", "GET"],
    ];
    for (const [path, method, body] of routes) expect(`${method} ${path} ${(await call(path, method, proto, body)).status}`).toBe(`${method} ${path} 403`);
    expect((await call("/api/imessage/contacts", "GET", {})).status).toBe(401);
    // Finish the run: bun shares the in-memory DB across test files (repo-mk2 counts stale runs).
    mk2.finishProtocolRun(run.id, { status: "succeeded", outputText: "done" });
  });

  test("contacts CRUD with handle normalisation", async () => {
    const put = await call("/api/imessage/contacts/(555)%20123-4567", "PUT", owner, { displayName: "Tony", policy: "auto", allowGroup: true });
    expect(put.status).toBe(200);
    expect(await put.json()).toMatchObject({ handleNorm: "+15551234567", policy: "auto", allowGroup: true });
    expect((await call("/api/imessage/contacts/5551234567", "PUT", owner, { policy: "yolo" })).status).toBe(400);
    expect((await call("/api/imessage/contacts/Mom", "PUT", owner, { policy: "auto" })).status).toBe(400);
    const list = (await (await call("/api/imessage/contacts")).json()) as { contacts: { handleNorm: string }[] };
    expect(list.contacts.map((c) => c.handleNorm)).toContain("+15551234567");
    expect((await call("/api/imessage/contacts/%2B15551234567", "DELETE")).status).toBe(200);
    expect((await call("/api/imessage/contacts/%2B15551234567", "DELETE")).status).toBe(404);
  });

  test("verifier: model-call caps round-trip through GET/PUT /settings (defaults reported)", async () => {
    const g0 = (await (await call("/api/imessage/settings")).json()) as { settings: { modelCalls: unknown }; defaults: Record<string, unknown> };
    expect(g0.defaults["imessage.modelCalls.perContactPerHour"]).toBe(10);
    expect(g0.defaults["imessage.modelCalls.globalPerHour"]).toBe(60);
    const put = await call("/api/imessage/settings", "PUT", owner, { modelCalls: { perContactPerHour: 4 } });
    expect(put.status).toBe(200);
    expect(((await put.json()) as { settings: { modelCalls: unknown } }).settings.modelCalls).toEqual({ perContactPerHour: 4, globalPerHour: 60 });
    expect((await call("/api/imessage/settings", "PUT", owner, { modelCalls: { perContactPerHour: -1 } })).status).toBe(400);
    expect((await call("/api/imessage/settings", "PUT", owner, { modelCalls: { bogus: 1 } })).status).toBe(400);
    repo.setSetting("imessage.modelCalls.perContactPerHour", null);
  });

  test("settings round-trip; enabled goes through the kill switch", async () => {
    const put = await call("/api/imessage/settings", "PUT", owner, { enabled: true, defaultPolicy: "draft", quietHours: { start: "22:00", end: "06:00" }, rate: { perContactPerHour: 5 }, readBack: "always", ownerHandles: ["me@icloud.com"] });
    expect(put.status).toBe(200);
    const got = (await (await call("/api/imessage/settings")).json()) as { settings: Record<string, unknown> };
    expect(got.settings).toMatchObject({ enabled: true, defaultPolicy: "draft", quietHours: { start: "22:00", end: "06:00", source: "imessage" }, rate: { perContactPerHour: 5, globalPerHour: 20 }, readBack: "always" });
    expect(got.settings.ownerHandles).toContain("me@icloud.com");
    expect((await call("/api/imessage/settings", "PUT", owner, { bogus: 1 })).status).toBe(400);
    expect((await call("/api/imessage/settings", "PUT", owner, { quietHours: { start: "25:00", end: "x" } })).status).toBe(400);
    // Owner handles: the editable list and the paired owner are reported apart; PUT never copies the paired owner in.
    repo.setSetting("channels.imessage.owner", "(555) 000-0009");
    const o1 = (await (await call("/api/imessage/settings")).json()) as { settings: { ownerHandles: string[]; pairedOwner: string | null } };
    expect(o1.settings.pairedOwner).toBe("+15550000009");
    expect(o1.settings.ownerHandles).toEqual(["me@icloud.com"]);
    const o2 = (await (await call("/api/imessage/settings", "PUT", owner, { ownerHandles: ["+15550000009", "ME@icloud.com", "5550000003"] })).json()) as { settings: { ownerHandles: string[]; pairedOwner: string } };
    expect(o2.settings).toMatchObject({ ownerHandles: ["me@icloud.com", "+15550000003"], pairedOwner: "+15550000009" });
    expect(repo.getSetting<unknown>("imessage.ownerHandles", null)).toEqual(["me@icloud.com", "+15550000003"]);
    expect((await call("/api/imessage/settings", "PUT", owner, { pairedOwner: "+15550000001" })).status).toBe(400);
    expect((await (await call("/api/imessage/status")).json()) as { ownerHandlesConfigured: number }).toMatchObject({ ownerHandlesConfigured: 3 });
    repo.setSetting("channels.imessage.owner", null);
    const kill = await call("/api/imessage/kill", "POST", owner, { enabled: false });
    expect(await kill.json()).toEqual({ enabled: false, cancelled: 0 });
    expect(repo.getSetting<unknown>("imessage.enabled", null)).toBe(false);
  });

  test("send routes through outbound (kill switch → 409; ambiguity → nothing sent), cancel, log, threads, status", async () => {
    expect((await call("/api/imessage/send", "POST", owner, { who: "Tony", text: "hi" })).status).toBe(409);
    await call("/api/imessage/kill", "POST", owner, { enabled: true });
    store.upsertContact({ handle: "+15550000001", displayName: "Tony Stark" });
    store.upsertContact({ handle: "+15550000002", displayName: "Tony Romo" });
    const amb = (await (await call("/api/imessage/send", "POST", owner, { who: "Tony", text: "hi" })).json()) as { status: string };
    expect(amb.status).toBe("needs_disambiguation");
    const ok = (await (await call("/api/imessage/send", "POST", owner, { who: "Tony Stark", text: "on my way" })).json()) as { status: string; logId: string };
    expect(ok.status).toBe("awaiting_approval"); // readBack always
    expect(h.sent).toEqual([]);
    expect((await call("/api/imessage/send", "POST", owner, { who: "a", handle: "b", text: "x" })).status).toBe(400);
    const cancel = await call(`/api/imessage/pending/${ok.logId}/cancel`, "POST");
    expect(cancel.status).toBe(200);
    expect((await call(`/api/imessage/pending/${ok.logId}/cancel`, "POST")).status).toBe(409);
    const log = (await (await call("/api/imessage/log?status=cancelled&handle=5550000001")).json()) as { entries: { id: string }[] };
    expect(log.entries.map((e) => e.id)).toEqual([ok.logId]);
    expect((await call("/api/imessage/log?status=nope")).status).toBe(400);
    const threads = (await (await call("/api/imessage/threads")).json()) as { threads: { id: string; contact: { displayName: string } | null }[] };
    expect(threads.threads.find((t) => t.id === "+15550000001")!.contact!.displayName).toBe("Tony Stark");
    const thread = (await (await call("/api/imessage/threads/%2B15550000001")).json()) as { log: unknown[]; messages: unknown[] };
    expect(thread.log.length).toBe(1);
    const st = (await (await call("/api/imessage/status")).json()) as Record<string, unknown>;
    expect(st).toMatchObject({ enabled: true, platform: "linux", messagesRunning: null, fullDiskAccess: { ok: false } });
    expect((st.counts as { contacts: number }).contacts).toBeGreaterThan(0);
    expect((st.counts as { sentToday: number }).sentToday).toBe(0);
    store.addLog({ direction: "out", handle: "+15550000001", text: "earlier", status: "sent" });
    store.addLog({ direction: "out", handle: "+15550000001", text: "yesterday", status: "delivered", at: Date.now() - 2 * 86_400_000 });
    const st2 = (await (await call("/api/imessage/status")).json()) as { counts: { sentToday: number } };
    expect(st2.counts.sentToday).toBe(1);
  });

  test("send by chatGuid (groups) and send-now on queued auto-sends", async () => {
    expect((await call("/api/imessage/send", "POST", owner, { chatGuid: "iMessage;-;+15550000001", text: "x" })).status).toBe(400);
    expect((await call("/api/imessage/send", "POST", owner, { chatGuid: "iMessage;+;chat1", who: "Tony", text: "x" })).status).toBe(400);
    repo.setSetting("imessage.allowGroups", false);
    const refused = await call("/api/imessage/send", "POST", owner, { chatGuid: "iMessage;+;chat1", text: "x" });
    expect(refused.status).toBe(409);
    expect(((await refused.json()) as { status: string }).status).toBe("refused");
    // send-now: unknown → 404; a row that is not a live auto-send → 409
    expect((await call("/api/imessage/pending/nope/send-now", "POST")).status).toBe(404);
    const row = store.addLog({ direction: "out", handle: "+15550000001", text: "orphan", status: "pending" });
    expect((await call(`/api/imessage/pending/${row.id}/send-now`, "POST")).status).toBe(409);
    // a live auto-send from the responder goes out at once
    store.upsertContact({ handle: "+15557770000", displayName: "Happy", policy: "auto" });
    await call("/api/imessage/kill", "POST", owner, { enabled: true });
    const { inbound } = await import("./_helpers");
    const { getIMessageService } = await import("../service");
    await getIMessageService().responder.onInbound(inbound({ handle: "+15557770000", text: "lunch?" }) as Parameters<ReturnType<typeof getIMessageService>["responder"]["onInbound"]>[0]);
    const pending = store.listLog({ handle: "+15557770000", statuses: ["pending"] })[0]!;
    expect(pending.dueAt).toBe(h.clock.now + 30_000);
    const now = await call(`/api/imessage/pending/${pending.id}/send-now`, "POST");
    expect(now.status).toBe(200);
    expect(((await now.json()) as { entry: { status: string } }).entry.status).toBe("delivered");
    expect(h.sent.some((x) => x.target === "+15557770000" && x.text === "sounds good")).toBe(true);
  });
});
