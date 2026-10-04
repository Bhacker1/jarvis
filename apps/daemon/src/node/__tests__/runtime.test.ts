// Node runtime against a fake hub socket: hello on open, call → result (schema
// validation, cancel, timeout), ping → pong, settings mirror into the NodeStore,
// channel inbound → `inbound` frame (buffered while offline), events forwarded,
// and exponential reconnect backoff 1 s → 60 s.
import { afterEach, describe, expect, test } from "bun:test";
import type { Channel, Connector, ConnectorContext, InboundMessage, OutboundMessage, Tool } from "@jarvis/core";
import { z } from "zod/v4";
import { BACKOFF_BASE_MS, BACKOFF_MAX_MS, backoffDelay } from "../backoff";
import { errorResult, hubWsUrl, NodeRuntime, sanitizeResult, type NodeSocket } from "../runtime";
import { NodeStore } from "../store";

class FakeSocket implements NodeSocket {
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | null = null;
  readyState = 0;
  onopen: ((ev: unknown) => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: ((ev: unknown) => void) | null = null;
  constructor(
    readonly url: string,
    readonly headers: Record<string, string>,
  ) {}
  send(data: string) {
    if (this.readyState !== 1) throw new Error("not open");
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
    this.readyState = 3;
  }
  // --- test controls
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  push(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "dropped" });
  }
  ofType(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
  last(type?: string) {
    const l = type ? this.ofType(type) : this.sent;
    return l[l.length - 1];
  }
}

const fakeConnector = (calls: { name: string; input: unknown; aborted: boolean }[]): Connector => ({
  id: "fake",
  name: "Fake",
  category: "system",
  description: "Fake Mac connector.",
  requirements: [{ key: "fake.flag", label: "Flag", kind: "setting" }],
  guidance: "Fake guidance.",
  status: () => ({ state: "ready", detail: "ok" }),
  tools: (): Tool[] => [
    {
      name: "fake_echo",
      description: "Echo the text.",
      inputSchema: z.object({ text: z.string().describe("what to echo") }),
      risk: "read",
      async run(ctx, input: { text: string }) {
        calls.push({ name: "fake_echo", input, aborted: false });
        return { content: [{ type: "text", text: `echo:${input.text}` }, { type: "json", value: { ok: true } }], summary: "echoed" };
      },
    },
    {
      name: "fake_slow",
      description: "Waits until aborted.",
      inputSchema: z.object({}),
      risk: "write",
      run(ctx) {
        const rec = { name: "fake_slow", input: {}, aborted: false };
        calls.push(rec);
        return new Promise((_resolve, reject) => {
          ctx.signal?.addEventListener("abort", () => {
            rec.aborted = true;
            reject(ctx.signal?.reason ?? new Error("aborted"));
          });
        });
      },
    },
    {
      name: "fake_nested",
      description: "Calls fake_echo + fake_slow tool-to-tool.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const a = await ctx.callTool("fake_echo", { text: "inner" });
        const b = await ctx.callTool("fake_slow", {});
        return { content: [...a.content, ...b.content], isError: b.isError };
      },
    },
    { name: "fake_hidden", description: "hidden", inputSchema: z.object({}), risk: "read", hidden: true, run: async () => ({ content: [] }) },
  ],
  eventSources: () => [
    {
      id: "beat",
      description: "emits once",
      start: (emit) => {
        emit({ type: "fake.beat", title: "beat", source: "fake" });
        return () => {};
      },
    },
  ],
});

class FakeChannel implements Channel {
  readonly id = "fakechat";
  readonly name = "Fake chat";
  readonly capabilities = { markdown: "none" as const, maxLength: 4000, images: false, inbound: true };
  readonly requirements = [];
  sent: { target: string | undefined; msg: OutboundMessage }[] = [];
  onInbound: ((m: InboundMessage) => void) | null = null;
  ctx: ConnectorContext | null = null;
  status() {
    return { state: "ready" as const };
  }
  start(ctx: ConnectorContext, onInbound: (m: InboundMessage) => void) {
    this.ctx = ctx;
    this.onInbound = onInbound;
  }
  stop() {
    this.onInbound = null;
  }
  async send(target: string | undefined, msg: OutboundMessage) {
    if (target === "+bad") throw new Error("no such target");
    this.sent.push({ target, msg });
  }
}

const quiet = () => {};
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));

interface Rig {
  rt: NodeRuntime;
  store: NodeStore;
  sockets: FakeSocket[];
  calls: { name: string; input: unknown; aborted: boolean }[];
  channel: FakeChannel;
  current(): FakeSocket;
}

async function rig(over: Partial<ConstructorParameters<typeof NodeRuntime>[0]> = {}): Promise<Rig> {
  const store = new NodeStore({ dbPath: ":memory:", keyPath: null });
  const sockets: FakeSocket[] = [];
  const calls: Rig["calls"] = [];
  const channel = new FakeChannel();
  const rt = new NodeRuntime({
    hubUrl: "ws://127.0.0.1:4395",
    token: "jnt_testtoken",
    name: "mactest",
    version: "0.1.0-test",
    platform: "darwin",
    connectors: [fakeConnector(calls)],
    channels: [channel],
    store,
    backoff: { baseMs: 5, maxMs: 40, jitter: 0 },
    statusIntervalMs: 0,
    callTimeoutMs: 1_000,
    socketFactory: (url, headers) => {
      const s = new FakeSocket(url, headers);
      sockets.push(s);
      return s;
    },
    log: quiet,
    ...over,
  });
  await rt.start();
  return { rt, store, sockets, calls, channel, current: () => sockets[sockets.length - 1]! };
}

async function connected(over: Partial<ConstructorParameters<typeof NodeRuntime>[0]> = {}) {
  const r = await rig(over);
  const s = r.current();
  s.open();
  s.push({ type: "hello_ack", name: "mactest", hubVersion: "hub", registered: { connectors: 1, tools: 4, channels: 1 }, toolNames: { fake_echo: "fake_echo__mactest", fake_slow: "fake_slow", fake_nested: "fake_nested", fake_hidden: "fake_hidden" } });
  return r;
}

const rigs: Rig[] = [];
afterEach(async () => {
  for (const r of rigs.splice(0)) {
    await r.rt.stop();
    r.store.close();
  }
});

describe("backoff", () => {
  test("doubles from 1 s and caps at 60 s", () => {
    expect(BACKOFF_BASE_MS).toBe(1_000);
    expect(BACKOFF_MAX_MS).toBe(60_000);
    expect([0, 1, 2, 3, 4, 5, 6, 7, 20].map((n) => backoffDelay(n))).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
  });
  test("jitter adds at most the given fraction and never exceeds the cap", () => {
    expect(backoffDelay(0, { jitter: 0.5, random: () => 1 })).toBe(1500);
    expect(backoffDelay(0, { jitter: 0.5, random: () => 0 })).toBe(1000);
    expect(backoffDelay(10, { jitter: 1, random: () => 1 })).toBe(60000);
  });
});

describe("hubWsUrl", () => {
  test("derives the /node/ws endpoint from any hub URL", () => {
    expect(hubWsUrl("wss://hub.tailnet.ts.net")).toBe("wss://hub.tailnet.ts.net/node/ws");
    expect(hubWsUrl("https://hub.tailnet.ts.net/")).toBe("wss://hub.tailnet.ts.net/node/ws");
    expect(hubWsUrl("http://127.0.0.1:4395")).toBe("ws://127.0.0.1:4395/node/ws");
    expect(hubWsUrl("127.0.0.1:4395")).toBe("wss://127.0.0.1:4395/node/ws");
    expect(hubWsUrl("ws://h/node/ws?x=1#f")).toBe("ws://h/node/ws");
    expect(() => hubWsUrl("ftp://h")).toThrow();
    expect(() => hubWsUrl("")).toThrow();
  });
});

describe("connect + hello", () => {
  test("opens the socket with the bearer token and announces tools/connectors/channels", async () => {
    const r = await rig();
    rigs.push(r);
    const s = r.current();
    expect(s.url).toBe("ws://127.0.0.1:4395/node/ws");
    expect(s.headers).toEqual({ Authorization: "Bearer jnt_testtoken", "X-Jarvis-Node": "mactest" });
    expect(r.rt.socketOpen).toBe(false);
    s.open();
    const hello = s.last("hello")!;
    expect(hello).toMatchObject({ type: "hello", name: "mactest", version: "0.1.0-test", platform: "darwin" });
    const tools = hello.tools as { name: string; risk: string; connectorId: string; hidden?: boolean; strict?: boolean; inputSchema: Record<string, unknown> }[];
    expect(tools.map((t) => t.name)).toEqual(["fake_echo", "fake_hidden", "fake_nested", "fake_slow"]);
    const echo = tools.find((t) => t.name === "fake_echo")!;
    expect(echo.risk).toBe("read");
    expect(echo.connectorId).toBe("fake");
    expect(echo.strict).toBe(true);
    expect(echo.inputSchema).toMatchObject({ type: "object", properties: { text: { type: "string", description: "what to echo" } }, required: ["text"], additionalProperties: false });
    expect(tools.find((t) => t.name === "fake_slow")!.risk).toBe("write");
    expect(tools.find((t) => t.name === "fake_hidden")!.hidden).toBe(true);
    expect(hello.connectors).toEqual([{ id: "fake", name: "Fake", category: "system", description: "Fake Mac connector.", requirements: [{ key: "fake.flag", label: "Flag", kind: "setting" }], status: { state: "ready", detail: "ok" }, guidance: "Fake guidance." }]);
    expect(hello.channels).toEqual([{ id: "fakechat", name: "Fake chat", capabilities: { markdown: "none", maxLength: 4000, images: false, inbound: true }, requirements: [], status: { state: "ready" }, running: true }]);
    expect(r.rt.connected).toBe(false); // not until the ack
    s.push({ type: "hello_ack", name: "mactest", hubVersion: "hub", registered: { connectors: 1, tools: 4, channels: 1 }, toolNames: { fake_echo: "fake_echo__mactest" } });
    expect(r.rt.connected).toBe(true);
    expect(r.rt.hubToolName("fake_echo")).toBe("fake_echo__mactest");
    expect(r.rt.hubToolName("fake_slow")).toBe("fake_slow");
    expect(r.rt.stats.hellosAcked).toBe(1);
    expect(r.rt.stats.connections).toBe(1);
  });

  test("the connector's event source fires through to the hub as an `event`", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    await tick();
    // the beat was emitted at start() (before the socket existed) and buffered until the ack
    expect(s.ofType("event")).toEqual([{ type: "event", event: { type: "fake.beat", title: "beat", source: "fake" } }]);
  });
});

describe("call / cancel / ping", () => {
  test("call runs the tool with a validated input and replies with a sanitised result", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "call", callId: "c1", name: "fake_echo", input: { text: "hi" }, actor: { kind: "user", via: "web" }, channel: "web" });
    await tick();
    expect(s.last("result")).toEqual({ type: "result", callId: "c1", result: { content: [{ type: "text", text: "echo:hi" }, { type: "json", value: { ok: true } }], summary: "echoed" } });
    expect(r.calls[0]).toEqual({ name: "fake_echo", input: { text: "hi" }, aborted: false });
    expect(r.rt.stats.callsHandled).toBe(1);
  });

  test("invalid input and unknown tools answer with error results instead of running", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "call", callId: "c2", name: "fake_echo", input: { text: 42 }, actor: { kind: "system" } });
    s.push({ type: "call", callId: "c3", name: "nope", input: {}, actor: { kind: "system" } });
    await tick();
    const r2 = s.ofType("result").find((m) => m.callId === "c2")!.result as { isError: boolean; content: { text: string }[] };
    expect(r2.isError).toBe(true);
    expect(r2.content[0]!.text).toContain("Invalid input for fake_echo");
    const r3 = s.ofType("result").find((m) => m.callId === "c3")!.result as { isError: boolean; content: { text: string }[] };
    expect(r3.isError).toBe(true);
    expect(r3.content[0]!.text).toContain("not available on node mactest");
    expect(r.calls).toEqual([]);
  });

  test("cancel aborts the running tool; a hub timeout aborts it too", async () => {
    const r = await connected({ callTimeoutMs: 30 });
    rigs.push(r);
    const s = r.current();
    s.push({ type: "call", callId: "c4", name: "fake_slow", input: {}, actor: { kind: "system" }, timeoutMs: 60_000 });
    await tick();
    s.push({ type: "cancel", callId: "c4" });
    await tick();
    expect(r.calls[0]!.aborted).toBe(true);
    const r4 = s.ofType("result").find((m) => m.callId === "c4")!.result as { isError: boolean; content: { text: string }[] };
    expect(r4.isError).toBe(true);
    expect(r4.content[0]!.text).toContain("cancelled by hub");

    s.push({ type: "call", callId: "c5", name: "fake_slow", input: {}, actor: { kind: "system" }, timeoutMs: 1_000 });
    await tick(1_200);
    const r5 = s.ofType("result").find((m) => m.callId === "c5")!.result as { isError: boolean; content: { text: string }[] };
    expect(r5.isError).toBe(true);
    expect(r5.content[0]!.text).toContain("timed out");
  }, 10_000);

  test("tool-to-tool calls on the node only honour read-risk tools (policy lives on the hub)", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "call", callId: "c6", name: "fake_nested", input: {}, actor: { kind: "system" } });
    await tick();
    const res = s.ofType("result").find((m) => m.callId === "c6")!.result as { isError?: boolean; content: { type: string; text?: string }[] };
    expect(res.content[0]).toEqual({ type: "text", text: "echo:inner" });
    expect(res.isError).toBe(true);
    expect(res.content.at(-1)!.text).toContain("cannot be called tool-to-tool on a node");
    expect(r.calls.map((c) => c.name)).toEqual(["fake_echo"]); // fake_slow never ran
  });

  test("ping → pong echoing the hub's timestamp; unknown/junk frames are ignored", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "ping", at: 777 });
    s.onmessage?.({ data: "garbage" });
    s.push({ type: "whatever" });
    expect(s.last("pong")).toEqual({ type: "pong", at: 777 });
    expect(r.rt.connected).toBe(true);
  });
});

describe("channels + settings", () => {
  test("hub `send` is delivered by the local channel and confirmed with `sent`", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "send", id: "s1", channel: "fakechat", target: "+1555", msg: { text: "hello", urgency: "low" } });
    s.push({ type: "send", id: "s2", channel: "fakechat", target: "+bad", msg: { text: "x" } });
    s.push({ type: "send", id: "s3", channel: "telegram", msg: { text: "x" } });
    await tick();
    expect(r.channel.sent).toEqual([{ target: "+1555", msg: { text: "hello", urgency: "low" } }]);
    // the unknown-channel refusal is synchronous, so it lands first
    expect(s.ofType("sent").sort((a, b) => String(a.id).localeCompare(String(b.id)))).toEqual([
      { type: "sent", id: "s1", ok: true },
      { type: "sent", id: "s2", ok: false, error: "no such target" },
      { type: "sent", id: "s3", ok: false, error: 'channel "telegram" is not on node mactest' },
    ]);
  });

  test("channel inbound is forwarded; while the hub is away it is buffered and flushed after the next ack", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    r.channel.onInbound!({ channel: "fakechat", senderId: "+1555", senderName: "B", text: "first", raw: { big: true } });
    expect(s.last("inbound")).toEqual({ type: "inbound", channel: "fakechat", message: { channel: "fakechat", senderId: "+1555", senderName: "B", text: "first" } });

    s.drop();
    expect(r.rt.connected).toBe(false);
    r.channel.onInbound!({ channel: "fakechat", senderId: "+1555", text: "while offline" });
    await tick(20); // backoff 5 ms → a new socket
    const s2 = r.current();
    expect(s2).not.toBe(s);
    s2.open();
    expect(s2.ofType("inbound")).toEqual([]); // not before the ack
    s2.push({ type: "hello_ack", name: "mactest", hubVersion: "hub", registered: { connectors: 1, tools: 4, channels: 1 }, toolNames: {} });
    expect(s2.ofType("inbound").map((m) => (m.message as { text: string }).text)).toEqual(["while offline"]);
  });

  test("`settings` mirrors allowlists/owners/known keys into node.db for lent channels only", async () => {
    const r = await connected();
    rigs.push(r);
    const s = r.current();
    s.push({ type: "settings", allowlists: { fakechat: ["+1555", ""], telegram: ["ignored"] }, owners: { fakechat: "+1555" }, settings: { "channels.fakechat.inbound": true, "bad key!": 1 } });
    expect(r.store.getSetting<unknown>("channels.fakechat.allowlist", null)).toEqual(["+1555"]);
    expect(r.store.getSetting<unknown>("channels.fakechat.owner", null)).toBe("+1555");
    expect(r.store.getSetting<unknown>("channels.fakechat.inbound", null)).toBe(true);
    expect(r.store.getSetting<unknown>("channels.telegram.allowlist", null)).toBeNull();
    expect(r.store.listSettingKeys("bad")).toEqual([]);
    // the channel's own ctx reads the same store
    expect(r.channel.ctx!.getSetting("channels.fakechat.owner", "")).toBe("+1555");
  });
});

describe("reconnect", () => {
  test("backs off exponentially after drops and resets after an ack", async () => {
    const r = await rig();
    rigs.push(r);
    const delays: number[] = [];
    for (let i = 0; i < 5; i++) {
      const s = r.current();
      s.open();
      s.drop();
      delays.push(r.rt.stats.nextReconnectMs!);
      await tick(r.rt.stats.nextReconnectMs! + 10);
    }
    expect(delays).toEqual([5, 10, 20, 40, 40]);
    expect(r.sockets.length).toBe(6);
    expect(r.rt.reconnectAttempt).toBe(5);
    const s = r.current();
    s.open();
    s.push({ type: "hello_ack", name: "mactest", hubVersion: "hub", registered: { connectors: 1, tools: 4, channels: 1 }, toolNames: {} });
    expect(r.rt.reconnectAttempt).toBe(0);
    s.drop();
    expect(r.rt.stats.nextReconnectMs).toBe(5);
    expect(r.rt.stats.lastDisconnectAt).not.toBeNull();
  });

  test("a factory failure also schedules a retry; stop() closes the socket and stops retrying", async () => {
    let fail = true;
    const sockets: FakeSocket[] = [];
    const store = new NodeStore({ dbPath: ":memory:", keyPath: null });
    const rt = new NodeRuntime({
      hubUrl: "ws://127.0.0.1:1",
      token: "jnt_x",
      name: "mactest",
      version: "t",
      connectors: [],
      channels: [],
      store,
      backoff: { baseMs: 5, maxMs: 10, jitter: 0 },
      statusIntervalMs: 0,
      log: quiet,
      socketFactory: (u, h) => {
        if (fail) throw new Error("ECONNREFUSED");
        const s = new FakeSocket(u, h);
        sockets.push(s);
        return s;
      },
    });
    await rt.start();
    expect(rt.stats.lastError).toBe("ECONNREFUSED");
    expect(rt.stats.nextReconnectMs).toBe(5);
    fail = false;
    await tick(20);
    expect(sockets.length).toBe(1);
    sockets[0]!.open();
    await rt.stop();
    expect(sockets[0]!.closed?.code).toBe(1000);
    sockets[0]!.drop();
    await tick(30);
    expect(sockets.length).toBe(1); // no reconnect after stop
    store.close();
  });

  test("a misconfigured hub URL is reported once and not retried", async () => {
    const logs: string[] = [];
    const store = new NodeStore({ dbPath: ":memory:", keyPath: null });
    const rt = new NodeRuntime({ hubUrl: "ftp://nope", token: "jnt_x", name: "m", version: "t", connectors: [], channels: [], store, statusIntervalMs: 0, log: (_s, _l, m) => void logs.push(m), socketFactory: () => new FakeSocket("", {}) });
    await rt.start();
    expect(rt.stats.lastError).toContain("ws(s)://");
    expect(rt.stats.nextReconnectMs).toBeNull();
    await rt.stop();
    store.close();
  });
});

describe("helpers", () => {
  test("sanitizeResult clips, drops unknown blocks and never throws on junk", () => {
    expect(sanitizeResult(null)).toEqual(errorResult("tool returned an invalid result"));
    const r = sanitizeResult({ content: [{ type: "text", text: "a" }, { type: "nope" } as never, { type: "json", value: { f: () => 1, n: 1 } }, { type: "image", mediaType: "image/png", dataBase64: "AA" }], isError: true, summary: "s".repeat(600) });
    expect(r.content).toEqual([{ type: "text", text: "a" }, { type: "json", value: { n: 1 } }, { type: "image", mediaType: "image/png", dataBase64: "AA" }]);
    expect(r.isError).toBe(true);
    expect(r.summary!.length).toBe(500);
    const big = sanitizeResult({ content: [{ type: "text", text: "x".repeat(250_000) }] });
    expect((big.content[0] as { text: string }).text.length).toBeLessThan(200_100);
    expect((big.content[0] as { text: string }).text).toContain("clipped on the node");
  });
});

describe("NodeStore", () => {
  test("settings are JSON, secrets are AES-GCM and never stored in the clear", () => {
    const store = new NodeStore({ dbPath: ":memory:", keyPath: null });
    store.setSetting("a.b", { x: [1, 2] });
    expect(store.getSetting<unknown>("a.b", null)).toEqual({ x: [1, 2] });
    store.setSetting("a.c", "v");
    expect(store.listSettingKeys("a.")).toEqual(["a.b", "a.c"]);
    store.setSetting("a.b", null);
    expect(store.getSetting("a.b", "gone")).toBe("gone");

    store.setSecret("tok", "s3cret-value");
    expect(store.getSecret("tok")).toBe("s3cret-value");
    const raw = (store as unknown as { db: { query: (q: string) => { all: () => { ciphertext: string; nonce: string }[] } } }).db.query("SELECT ciphertext, nonce FROM node_secrets").all();
    expect(raw).toHaveLength(1);
    expect(raw[0]!.ciphertext).not.toContain("s3cret");
    expect(Buffer.from(raw[0]!.nonce, "base64")).toHaveLength(12);
    store.setSecret("tok", "");
    expect(store.getSecret("tok")).toBeNull();
    store.close();
  });

  test("a different key cannot read another store's secrets", () => {
    const a = new NodeStore({ dbPath: ":memory:", keyPath: null });
    a.setSecret("k", "v");
    const row = (a as unknown as { db: { query: (q: string) => { get: () => { ciphertext: string; nonce: string } } } }).db.query("SELECT ciphertext, nonce FROM node_secrets").get();
    const b = new NodeStore({ dbPath: ":memory:", keyPath: null });
    (b as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db.query("INSERT INTO node_secrets (key, ciphertext, nonce, updated_at) VALUES (?, ?, ?, ?)").run("k", row.ciphertext, row.nonce, 1);
    expect(b.getSecret("k")).toBeNull();
    a.close();
    b.close();
  });
});
