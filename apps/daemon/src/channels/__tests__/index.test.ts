// Host channel registry end to end against an in-memory DB: fake channels,
// broadcast fan-out, splitting/truncation, pairing through the real store,
// ChannelInfo assembly and the /api/channels routes.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { Channel, ChannelCapabilities, ConnectorContext, InboundMessage, OutboundMessage } from "@jarvis/core";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-channels-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const { requestPairing } = await import("@jarvis/connectors");
const { bus } = await import("../../core/bus");
const channels = await import("../index");
const routes = (await import("../../server/routes/channels")).default;

class FakeChannel implements Channel {
  sent: { target: string | undefined; msg: OutboundMessage }[] = [];
  started = 0;
  stopped = 0;
  ctx: ConnectorContext | null = null;
  onInbound: ((m: InboundMessage) => void) | null = null;
  constructor(
    public readonly id: string,
    public readonly capabilities: ChannelCapabilities,
    private readonly opts: { fail?: boolean; ready?: boolean } = {},
  ) {}
  get name() {
    return `Fake ${this.id}`;
  }
  get requirements() {
    return [{ key: `${this.id}.token`, label: "Token", kind: "secret" as const }];
  }
  status() {
    return this.opts.ready === false ? { state: "needs_setup" as const, detail: "no token", missing: [`${this.id}.token`] } : { state: "ready" as const, detail: "ok" };
  }
  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void) {
    this.ctx = ctx;
    this.onInbound = onInbound;
    this.started++;
  }
  stop() {
    this.stopped++;
  }
  async send(target: string | undefined, msg: OutboundMessage) {
    if (this.opts.fail) throw new Error(`${this.id} is down`);
    this.sent.push({ target, msg });
  }
  allowlist() {
    return [];
  }
}

const chat = new FakeChannel("fakechat", { markdown: "none", maxLength: 40, images: true, inbound: true });
const notify = new FakeChannel("fakenotify", { markdown: "none", maxLength: 30, images: false, inbound: false });
const broken = new FakeChannel("fakebroken", { markdown: "light", maxLength: 4000, images: false, inbound: false }, { fail: true });
const unready = new FakeChannel("fakeunready", { markdown: "light", maxLength: 4000, images: false, inbound: false }, { ready: false });

beforeAll(async () => {
  for (const ch of [chat, notify, broken, unready]) channels.__registerChannelForTests(ch, false);
  await channels.startChannels();
});

afterAll(async () => {
  await channels.__resetChannelsForTests();
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("registry + lifecycle", () => {
  test("registers host + package channels and starts the ready fakes", () => {
    const ids = channels.listChannels().map((c) => c.id);
    for (const id of ["web", "email", "push", "telegram", "discord", "slack", "imessage", "sms", "macos-notify", "fakechat"]) expect(ids).toContain(id);
    expect(chat.started).toBe(1);
    expect(unready.started).toBe(0);
    expect(channels.isChannelRunning("fakechat")).toBe(true);
    expect(channels.isChannelRunning("web")).toBe(true);
    expect(channels.isChannelRunning("fakeunready")).toBe(false);
    expect(channels.getChannel("nope")).toBeUndefined();
  });

  test("capabilities come from the instance, else the defaults", () => {
    expect(channels.getChannelCapabilities("fakechat")).toEqual({ markdown: "none", maxLength: 40, images: true, inbound: true });
    expect(channels.getChannelCapabilities("web")).toEqual({ markdown: "full", maxLength: 20000, images: true, inbound: true });
    expect(channels.getChannelCapabilities("pulse")).toEqual({ markdown: "full", maxLength: 20000, images: true, inbound: true });
    expect(channels.getChannelCapabilities("mystery")).toEqual({ markdown: "none", maxLength: 4000, images: false, inbound: false });
  });
});

describe("delivery", () => {
  test("sendToChannel splits for chat channels and truncates for notify-only ones", async () => {
    const long = `**${"a".repeat(30)}** ${"b".repeat(30)} ${"c".repeat(20)}`;
    await channels.sendToChannel("fakechat", "t1", { text: long, images: [{ mediaType: "image/png", dataBase64: "AA" }], voice: true });
    expect(chat.sent.length).toBe(3);
    expect(chat.sent.map((s) => s.msg.voice)).toEqual([true, undefined, undefined]); // one voice note per reply
    expect(chat.sent.every((s) => s.msg.text.length <= 40)).toBe(true);
    expect(chat.sent[0]!.msg.text.startsWith("aaaa")).toBe(true); // markdown flattened
    expect(chat.sent[0]!.msg.images).toBeUndefined();
    expect(chat.sent[2]!.msg.images?.length).toBe(1); // images ride on the last part
    expect(chat.sent.every((s) => s.target === "t1")).toBe(true);

    await channels.sendToChannel("fakenotify", undefined, { text: long, images: [{ mediaType: "image/png", dataBase64: "AA" }] });
    expect(notify.sent.length).toBe(1);
    expect(notify.sent[0]!.msg.text.length).toBeLessThanOrEqual(30);
    expect(notify.sent[0]!.msg.text.endsWith("…")).toBe(true);
    expect(notify.sent[0]!.msg.images).toBeUndefined();
  });

  test("unknown and not-running channels fail with typed errors", async () => {
    await expect(channels.sendToChannel("nope", undefined, { text: "x" })).rejects.toBeInstanceOf(channels.ChannelError);
    await expect(channels.sendToChannel("fakeunready", undefined, { text: "x" })).rejects.toThrow(/not running/);
  });

  test("broadcast isolates failures and reports both lists", async () => {
    const before = chat.sent.length;
    const res = await channels.broadcast({ text: "hello all" }, { channels: ["fakechat", "fakebroken", "nope", "fakenotify"] });
    expect(res.delivered).toEqual(["fakechat", "fakenotify"]);
    expect(res.failed.map((f) => f.channel)).toEqual(["fakebroken", "nope"]);
    expect(res.failed[0]!.error).toBe("fakebroken is down");
    expect(res.failed[1]!.error).toMatch(/unknown channel/);
    expect(chat.sent.length).toBe(before + 1);
  });

  test("default broadcast targets running channels only", async () => {
    const res = await channels.broadcast({ text: "ping" }, { channels: [] });
    expect(res.delivered).toContain("fakechat");
    expect(res.delivered).not.toContain("fakeunready");
    expect(res.failed.map((f) => f.channel)).toContain("fakebroken");
  });

  test("web channel send becomes a WS global notification only", async () => {
    const { hub } = await import("../../server/ws");
    const seen: unknown[] = [];
    const fakeConn = hub.add({ send: (d: string) => void seen.push(JSON.parse(d)) } as never);
    hub.setGlobal(fakeConn, true);
    try {
      await channels.sendToChannel("web", undefined, { text: "Hello **sir**", urgency: "high" });
    } finally {
      hub.remove(fakeConn);
    }
    expect(seen.length).toBe(1);
    const ev = seen[0] as { type: string; event: { kind: string; data: { text: string; urgency: string; source: string; at: number } } };
    expect(ev.type).toBe("global");
    expect(ev.event.kind).toBe("notification");
    expect(ev.event.data).toMatchObject({ text: "Hello **sir**", urgency: "high", source: "jarvis" });
    expect(typeof ev.event.data.at).toBe("number");
  });

  test("inbound on a package-style channel is answered on the same channel (setup reply when the agent is unavailable or fails)", async () => {
    const before = chat.sent.length;
    chat.onInbound!({ channel: "fakechat", senderId: "s1", text: "/status" });
    await new Promise((r) => setTimeout(r, 300));
    expect(chat.sent.length).toBeGreaterThan(before);
    expect(chat.sent[chat.sent.length - 1]!.target).toBe("s1");
    expect(chat.sent[chat.sent.length - 1]!.msg.replyTo?.senderId).toBe("s1");
    expect(chat.sent[chat.sent.length - 1]!.msg.text.length).toBeGreaterThan(0);
  });
});

describe("pairing through the real settings store", () => {
  test("package pairing events are mirrored to WS + bus; confirm/revoke update the allowlist", async () => {
    const busEvents: { status: string; target: string; channel: string }[] = [];
    const off = bus.on("channel_pairing", (p) => void busEvents.push({ status: p.status, target: p.target, channel: p.channel }));
    const ctx = channels.makeChannelContext("fakechat");
    const req = requestPairing(ctx, "fakechat", "4242", { name: "Beni" });
    expect(busEvents).toEqual([{ status: "pending", target: "4242", channel: "fakechat" }]);

    let info = await channels.getChannelInfo("fakechat");
    expect(info.pending.map((p) => p.target)).toEqual(["4242"]);
    expect(info.pending[0]!.code).toBe(req.code);

    expect(channels.confirmPairing("fakechat", req.code)).toEqual({ ok: true, target: "4242", name: "Beni" });
    expect(busEvents[1]).toEqual({ status: "confirmed", target: "4242", channel: "fakechat" });
    expect(channels.channelAllowlist("fakechat")).toEqual(["4242"]);
    info = await channels.getChannelInfo("fakechat");
    expect(info.allowlist).toEqual(["4242"]);
    expect(info.allowlistEntries).toEqual([{ target: "4242", name: "Beni" }]);
    expect(info.pending).toEqual([]);

    expect(() => channels.confirmPairing("fakechat", req.code)).toThrow(channels.ChannelError);
    expect(channels.revokePairing("fakechat", "4242")).toEqual({ ok: true, target: "4242" });
    expect(busEvents[2]).toEqual({ status: "revoked", target: "4242", channel: "fakechat" });
    expect(channels.channelAllowlist("fakechat")).toEqual([]);
    expect(() => channels.revokePairing("fakechat", "4242")).toThrow(/not paired/);
    off();
  });

  test("addAllowlistEntry lower-cases and validates e-mail addresses", () => {
    expect(channels.addAllowlistEntry("email", "Me@Example.com", "Me")).toEqual({ ok: true, target: "me@example.com", added: true });
    expect(channels.addAllowlistEntry("email", "me@example.com").added).toBe(false);
    expect(() => channels.addAllowlistEntry("email", "not-an-address")).toThrow(/e-mail address/);
    expect(channels.revokePairing("email", "ME@example.com").ok).toBe(true);
  });
});

describe("setup + info", () => {
  test("setup stores secrets (never echoed), restarts the channel and rejects unknown keys", async () => {
    const info = await channels.setupChannel("fakechat", { "fakechat.token": "s3cr3t-value" });
    expect(chat.stopped).toBe(1);
    expect(chat.started).toBe(2);
    expect(info.requirements[0]).toMatchObject({ key: "fakechat.token", configured: true });
    expect(JSON.stringify(info)).not.toContain("s3cr3t");
    await expect(channels.setupChannel("fakechat", { bogus: "x" })).rejects.toThrow(/not a requirement/);
    await expect(channels.setupChannel("nope", {})).rejects.toThrow(/unknown channel/);
    const cleared = await channels.setupChannel("fakechat", { "fakechat.token": "" });
    expect(cleared.requirements[0]!.configured).toBe(false);
  });

  test("email allowlist can be set as a comma-separated requirement value", async () => {
    const info = await channels.setupChannel("email", { "channels.email.allowlist": "A@x.com, b@y.org" });
    expect(info.allowlist).toEqual(["a@x.com", "b@y.org"]);
    expect(info.requirements.find((r) => r.key === "channels.email.allowlist")!.configured).toBe(true);
    await expect(channels.setupChannel("email", { "channels.email.allowlist": "junk" })).rejects.toThrow(/e-mail address/);
    await expect(channels.setupChannel("email", { google: "token" })).rejects.toThrow(/OAuth/);
    await channels.setupChannel("email", { "channels.email.allowlist": "" });
    expect((await channels.getChannelInfo("email")).allowlist).toEqual([]);
  });

  test("listChannelInfo returns every channel with host rows first and no secret values", async () => {
    repo.setSetting("telegram.botToken", "tg-SETTING-token-value");
    const rows = await channels.listChannelInfo();
    expect(rows.slice(0, 3).every((r) => r.host)).toBe(true);
    expect(rows.find((r) => r.id === "web")!.state).toBe("ready");
    expect(rows.find((r) => r.id === "email")!.state).toBe("needs_setup");
    const json = JSON.stringify(rows);
    expect(json).not.toContain("tg-SETTING-token-value");
    expect(rows.find((r) => r.id === "telegram")!.requirements[0]!.configured).toBe(true);
    repo.setSetting("telegram.botToken", null);
  });

  test("testChannel reports success/failure without throwing", async () => {
    const ok = await channels.testChannel("fakechat", "custom text");
    expect(ok.ok).toBe(true);
    expect(chat.sent[chat.sent.length - 1]!.msg.text).toBe("custom text");
    const bad = await channels.testChannel("fakebroken");
    expect(bad.ok).toBe(false);
    expect(bad.detail).toMatch(/down/);
  });
});

describe("/api/channels routes", () => {
  const json = async (res: Response) => ({ status: res.status, body: (await res.json()) as any });

  test("GET / lists, GET /:id 404s for unknown", async () => {
    const list = await json(await routes.request("/"));
    expect(list.status).toBe(200);
    expect(Array.isArray(list.body)).toBe(true);
    expect(list.body.map((r: { id: string }) => r.id)).toContain("fakechat");
    expect((await routes.request("/nope")).status).toBe(404);
  });

  test("pairing confirm/revoke with validation and status codes", async () => {
    const ctx = channels.makeChannelContext("fakechat");
    const req = requestPairing(ctx, "fakechat", "777", { name: "Seven" });
    const bad = await json(await routes.request("/fakechat/pairings/confirm", { method: "POST", body: JSON.stringify({ code: "12" }), headers: { "content-type": "application/json" } }));
    expect(bad.status).toBe(400);
    const miss = await json(await routes.request("/fakechat/pairings/confirm", { method: "POST", body: JSON.stringify({ code: req.code === "000000" ? "000001" : "000000" }), headers: { "content-type": "application/json" } }));
    expect(miss.status).toBe(404);
    const ok = await json(await routes.request("/fakechat/pairings/confirm", { method: "POST", body: JSON.stringify({ code: `${req.code.slice(0, 3)} ${req.code.slice(3)}` }), headers: { "content-type": "application/json" } }));
    expect(ok).toEqual({ status: 200, body: { ok: true, target: "777", name: "Seven" } });
    const del = await json(await routes.request("/fakechat/pairings/777", { method: "DELETE" }));
    expect(del).toEqual({ status: 200, body: { ok: true, target: "777" } });
    expect((await routes.request("/fakechat/pairings/777", { method: "DELETE" })).status).toBe(404);
    expect((await routes.request("/nope/pairings/confirm", { method: "POST", body: JSON.stringify({ code: "123456" }), headers: { "content-type": "application/json" } })).status).toBe(404);
  });

  test("setup, allowlist, test and broadcast", async () => {
    const setup = await json(await routes.request("/fakechat/setup", { method: "POST", body: JSON.stringify({ values: { "fakechat.token": "abc" } }), headers: { "content-type": "application/json" } }));
    expect(setup.status).toBe(200);
    expect(setup.body.requirements[0].configured).toBe(true);
    expect(JSON.stringify(setup.body)).not.toContain("abc");
    expect((await routes.request("/fakechat/setup", { method: "POST", body: "not json", headers: { "content-type": "application/json" } })).status).toBe(400);
    expect((await routes.request("/fakechat/setup", { method: "POST", body: JSON.stringify({ values: { nope: 1 } }), headers: { "content-type": "application/json" } })).status).toBe(400);

    const add = await json(await routes.request("/email/allowlist", { method: "POST", body: JSON.stringify({ target: "x@y.z" }), headers: { "content-type": "application/json" } }));
    expect(add.status).toBe(201);
    expect((await routes.request("/email/pairings/x@y.z", { method: "DELETE" })).status).toBe(200);

    const t = await json(await routes.request("/fakechat/test", { method: "POST", body: JSON.stringify({ text: "hi" }), headers: { "content-type": "application/json" } }));
    expect(t.status).toBe(200);
    expect(t.body.ok).toBe(true);
    const tEmpty = await json(await routes.request("/fakechat/test", { method: "POST" }));
    expect(tEmpty.body.ok).toBe(true);
    expect((await routes.request("/nope/test", { method: "POST" })).status).toBe(404);

    const b = await json(await routes.request("/broadcast", { method: "POST", body: JSON.stringify({ text: "all", channels: ["fakechat", "fakebroken"] }), headers: { "content-type": "application/json" } }));
    expect(b.status).toBe(200);
    expect(b.body.delivered).toEqual(["fakechat"]);
    expect(b.body.failed[0].channel).toBe("fakebroken");
    const allFail = await json(await routes.request("/broadcast", { method: "POST", body: JSON.stringify({ text: "all", channels: ["fakebroken"] }), headers: { "content-type": "application/json" } }));
    expect(allFail.status).toBe(502);
  });
});
