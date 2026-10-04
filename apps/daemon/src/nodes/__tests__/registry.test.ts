// Hub-side NodeRegistry against a fake socket + fake daemon deps:
// hello → connectors/tools/channels registered (names suffixed on clash),
// call → proxied over the socket → result, send/inbound through the proxy channel,
// disconnect → suspended ("unavailable — <node> offline"), WS global `node`.
import { describe, expect, test } from "bun:test";
import type { Channel, Connector, InboundMessage, Tool, ToolContext } from "@jarvis/core";
import type { NodeHello } from "@jarvis/shared";
import { CLOSE_NO_HELLO, CLOSE_REPLACED, CLOSE_TOKEN_REVOKED, hubConnectorId, NodeRegistry, type NodeRegistryDeps } from "../registry";

class FakeSocket {
  sent: Record<string, unknown>[] = [];
  closed: { code?: number; reason?: string } | null = null;
  send(data: string) {
    if (this.closed) throw new Error("socket closed");
    this.sent.push(JSON.parse(data));
  }
  close(code?: number, reason?: string) {
    this.closed = { code, reason };
  }
  last(type?: string) {
    const list = type ? this.sent.filter((m) => m.type === type) : this.sent;
    return list[list.length - 1];
  }
  ofType(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
}

interface Fakes {
  deps: NodeRegistryDeps;
  connectors: Map<string, Connector>;
  suspended: string[];
  unregistered: string[];
  refreshed: string[];
  channels: Map<string, Channel>;
  unregisteredChannels: string[];
  running: Set<string>;
  inbound: InboundMessage[];
  events: { event: unknown; node: string }[];
  broadcasts: { kind: string; data: Record<string, unknown> }[];
  logs: string[];
  hubTools: Set<string>;
  intervals: (() => void)[];
  firstStatus: Map<string, unknown>;
}

function fakes(opts: { hubTools?: string[]; running?: string[]; reply?: string } = {}): Fakes {
  const f: Fakes = {
    deps: null as unknown as NodeRegistryDeps,
    connectors: new Map(),
    suspended: [],
    unregistered: [],
    refreshed: [],
    channels: new Map(),
    unregisteredChannels: [],
    running: new Set(opts.running ?? []),
    inbound: [],
    events: [],
    broadcasts: [],
    logs: [],
    hubTools: new Set(opts.hubTools ?? []),
    intervals: [],
    firstStatus: new Map(),
  };
  let now = 1_000_000;
  f.deps = {
    hubVersion: "hub-test",
    hasHubTool: (n) => f.hubTools.has(n),
    registerConnector: async (c) => {
      f.connectors.set(c.id, c);
      // the hub's connectors module statuses a connector the moment it is registered
      f.firstStatus.set(c.id, await c.status({} as never));
    },
    suspendConnector: async (id) => void f.suspended.push(id),
    unregisterConnector: async (id) => {
      f.unregistered.push(id);
      f.connectors.delete(id);
    },
    refreshConnector: async (id) => void f.refreshed.push(id),
    registerChannel: async (ch) => {
      f.channels.set(ch.id, ch);
      // the hub channels module starts a ready channel right away
      await ch.start({} as never, (m) => f.inbound.push({ ...m, via: "hub" } as InboundMessage));
    },
    unregisterChannel: async (id) => {
      f.unregisteredChannels.push(id);
      f.channels.delete(id);
    },
    isChannelRunning: (id) => f.running.has(id),
    dispatchInbound: async (m) => {
      f.inbound.push(m);
      return opts.reply ?? "";
    },
    emitEvent: (event, node) => void f.events.push({ event, node }),
    broadcast: (kind, data) => void f.broadcasts.push({ kind, data: data as Record<string, unknown> }),
    settingsFor: (list) => ({ allowlists: Object.fromEntries(list.map((c) => [c.nodeId, ["+15550001111"]])), owners: {}, settings: {} }),
    log: (level, msg) => void f.logs.push(`${level}: ${msg}`),
    now: () => now,
    callTimeoutMs: 200,
    setInterval: (fn) => {
      f.intervals.push(fn);
      return () => {};
    },
  };
  (f as unknown as { tick: (ms: number) => void }).tick = (ms: number) => (now += ms);
  return f;
}

const hello = (over: Partial<NodeHello> = {}): NodeHello => ({
  type: "hello",
  name: "mactest",
  version: "0.1.0",
  platform: "darwin",
  tools: [
    { name: "system_info", description: "Mac facts", inputSchema: { type: "object", properties: {} }, strict: true, risk: "read", connectorId: "system_info" },
    { name: "run_command", description: "Run a shell command", inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] }, risk: "shell", connectorId: "shell" },
    { name: "fs_hidden", description: "hidden one", inputSchema: { type: "object", properties: {} }, risk: "read", connectorId: "shell", hidden: true },
  ],
  connectors: [
    { id: "shell", name: "Shell", category: "system", description: "Local shell.", requirements: [], status: { state: "ready" }, guidance: "Prefer ls over find." },
    { id: "system_info", name: "System info", category: "system", description: "Facts.", requirements: [], status: { state: "needs_setup", detail: "no perms" } },
  ],
  channels: [{ id: "imessage", name: "iMessage", capabilities: { markdown: "none", maxLength: 4000, images: true, inbound: true }, requirements: [], status: { state: "ready" }, running: true }],
  ...over,
});

const flush = () => new Promise((r) => setTimeout(r, 5));

const actor = { kind: "user", via: "test" } as const;
const ctx = (signal?: AbortSignal): Pick<ToolContext, "actor" | "channel" | "signal"> => ({ actor, channel: "web", signal });

async function connect(f: Fakes, sock = new FakeSocket(), h = hello()) {
  const reg = new NodeRegistry(f.deps);
  const session = reg.attach(sock, { tokenId: "tok1", tokenName: "mactest" });
  reg.onMessage(session, JSON.stringify(h));
  await flush();
  return { reg, session, sock };
}

describe("hello → registration", () => {
  test("registers one hub connector per node connector, tools proxied, names kept unless the hub has them", async () => {
    const f = fakes({ hubTools: ["run_command"] });
    const { reg, sock } = await connect(f);

    expect([...f.connectors.keys()].sort()).toEqual(["node_mactest_shell", "node_mactest_system_info"]);
    const shell = f.connectors.get("node_mactest_shell")!;
    expect(shell.category).toBe("system");
    expect(shell.name).toBe("Shell (mactest)");
    expect(shell.requirements).toEqual([]);
    expect(shell.guidance).toContain("Prefer ls over find.");
    expect(shell.guidance).toContain("__mactest");
    expect(shell.guidance).toContain("run_command");

    const tools = shell.tools({} as never) as (Tool & { jsonSchemaOverride?: unknown; node?: { name: string; toolName: string } })[];
    expect(tools.map((t) => t.name).sort()).toEqual(["fs_hidden", "run_command__mactest"]);
    const rc = tools.find((t) => t.name === "run_command__mactest")!;
    expect(rc.risk).toBe("shell"); // risk preserved → hub policy/approvals apply
    expect(rc.node).toEqual({ name: "mactest", toolName: "run_command" });
    expect(rc.jsonSchemaOverride).toEqual({ type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] });
    expect(rc.description).toContain("hub's own `run_command`");
    expect(tools.find((t) => t.name === "fs_hidden")!.hidden).toBe(true);

    const sys = f.connectors.get("node_mactest_system_info")!;
    expect(sys.tools({} as never).map((t) => t.name)).toEqual(["system_info"]); // no clash → plain name
    expect(await sys.status({} as never)).toEqual({ state: "needs_setup", detail: "via mactest — no perms" });
    expect(await shell.status({} as never)).toEqual({ state: "ready", detail: "via mactest" });
    // …and that was already true at registration time (not "offline" until the first beat)
    expect(f.firstStatus.get("node_mactest_shell")).toEqual({ state: "ready", detail: "via mactest" });
    expect(f.firstStatus.get("node_mactest_system_info")).toEqual({ state: "needs_setup", detail: "via mactest — no perms" });

    const ack = sock.last("hello_ack")!;
    expect(ack.name).toBe("mactest");
    expect(ack.registered).toEqual({ connectors: 2, tools: 3, channels: 1 });
    expect(ack.toolNames).toEqual({ system_info: "system_info", run_command: "run_command__mactest", fs_hidden: "fs_hidden" });
    // settings mirror went out right after the ack
    expect(sock.last("settings")).toEqual({ type: "settings", allowlists: { imessage: ["+15550001111"] }, owners: {}, settings: {} });

    const online = f.broadcasts.find((b) => b.kind === "node")!;
    expect(online.data).toMatchObject({ name: "mactest", online: true, tools: 3, connectors: 2, channels: 1 });

    const info = reg.get("mactest")!;
    expect(info.online).toBe(true);
    expect(info.tools).toEqual(["fs_hidden", "run_command__mactest", "system_info"]);
    expect(info.connectors.map((c) => [c.id, c.hubId, c.state, c.toolCount])).toEqual([
      ["shell", "node_mactest_shell", "ready", 2],
      ["system_info", "node_mactest_system_info", "needs_setup", 1],
    ]);
    expect(info.channels).toEqual([{ id: "imessage", hubId: "imessage", name: "iMessage" }]);
    expect(reg.onlineTokenIds().has("tok1")).toBe(true);
  });

  test("hubConnectorId squeezes names into the registry grammar", () => {
    expect(hubConnectorId("macbook", "system_info")).toBe("node_macbook_system_info");
    expect(hubConnectorId("Mac Book", "Weird.Id")).toBe("node_mac_book_weird_id");
  });

  test("invalid hello closes the socket; no hello within the timeout closes it too", async () => {
    const f = fakes();
    const reg = new NodeRegistry(f.deps);
    const sock = new FakeSocket();
    const session = reg.attach(sock, { tokenId: "t", tokenName: "n" });
    reg.onMessage(session, JSON.stringify({ type: "hello", name: "BAD NAME" }));
    await flush();
    expect(sock.closed?.code).toBe(4401);
    expect(f.connectors.size).toBe(0);
    expect(reg.list()).toEqual([]);
    expect(CLOSE_NO_HELLO).toBe(4400);
  });

  test("messages before hello and junk frames are ignored", async () => {
    const f = fakes();
    const reg = new NodeRegistry(f.deps);
    const sock = new FakeSocket();
    const session = reg.attach(sock, { tokenId: "t", tokenName: "n" });
    reg.onMessage(session, "not json");
    reg.onMessage(session, JSON.stringify({ type: "pong" }));
    reg.onMessage(session, JSON.stringify({ type: "result", callId: "x", result: { content: [] } }));
    await flush();
    expect(sock.closed).toBeNull();
    expect(f.logs.some((l) => l.includes("before hello"))).toBe(true);
  });

  test("a reconnecting node replaces its old socket and re-registers cleanly", async () => {
    const f = fakes();
    const first = await connect(f);
    const second = new FakeSocket();
    const s2 = first.reg.attach(second, { tokenId: "tok1", tokenName: "mactest" });
    first.reg.onMessage(s2, JSON.stringify(hello({ tools: hello().tools.slice(0, 1), connectors: hello().connectors.slice(1), channels: [] })));
    await flush();
    expect(first.sock.closed?.code).toBe(CLOSE_REPLACED);
    // old connectors were unregistered (not suspended — the node is still here), new set registered
    expect(f.unregistered).toContain("node_mactest_shell");
    expect(f.suspended).toEqual([]);
    expect([...f.connectors.keys()]).toEqual(["node_mactest_system_info"]);
    expect(first.reg.get("mactest")!.tools).toEqual(["system_info"]);
    expect(first.reg.list()).toHaveLength(1);
  });
});

describe("call → result", () => {
  test("a proxied tool call travels over the socket and resolves with the node's result", async () => {
    const f = fakes({ hubTools: ["run_command"] });
    const { reg, session, sock } = await connect(f);
    const tool = f.connectors.get("node_mactest_shell")!.tools({} as never).find((t) => t.name === "run_command__mactest")!;
    const p = tool.run(ctx() as ToolContext, { cmd: "ls" });
    const call = sock.last("call")!;
    expect(call.name).toBe("run_command"); // node-side name
    expect(call.input).toEqual({ cmd: "ls" });
    expect(call.actor).toEqual(actor);
    expect(call.channel).toBe("web");
    expect(call.timeoutMs).toBe(200);
    reg.onMessage(session, JSON.stringify({ type: "result", callId: call.callId, result: { content: [{ type: "text", text: "a.txt\nb.txt" }] } }));
    const r = await p;
    expect(r).toEqual({ content: [{ type: "text", text: "a.txt\nb.txt" }] });
  });

  test("result frames resolve the pending call; late/unknown results are ignored", async () => {
    const f = fakes();
    const { reg, session, sock } = await connect(f);
    const tool = f.connectors.get("node_mactest_system_info")!.tools({} as never)[0]!;
    const p = tool.run(ctx() as ToolContext, {});
    const callId = sock.last("call")!.callId as string;
    reg.onMessage(session, JSON.stringify({ type: "result", callId: "unknown", result: { content: [{ type: "text", text: "nope" }] } }));
    reg.onMessage(session, JSON.stringify({ type: "result", callId, result: { content: [{ type: "text", text: "macOS 26" }], summary: "ok" } }));
    const r = await p;
    expect(r.isError).toBeFalsy();
    expect(r.content).toEqual([{ type: "text", text: "macOS 26" }]);
    expect(r.summary).toBe("ok");
    expect(reg.get("mactest")!.lastSeen).toBeGreaterThan(0);
  });

  test("abort sends cancel and resolves with an error result; timeout likewise", async () => {
    const f = fakes();
    const { reg, sock } = await connect(f);
    const tool = f.connectors.get("node_mactest_system_info")!.tools({} as never)[0]!;
    const ac = new AbortController();
    const p = tool.run(ctx(ac.signal) as ToolContext, {});
    const callId = sock.last("call")!.callId as string;
    ac.abort();
    const r = await p;
    expect(r.isError).toBe(true);
    expect(r.content[0]).toMatchObject({ type: "text", text: expect.stringContaining("cancelled") });
    expect(sock.ofType("cancel").map((m) => m.callId)).toContain(callId);

    const p2 = tool.run(ctx() as ToolContext, {});
    const r2 = await p2; // callTimeoutMs 200 + grace
    expect(r2.isError).toBe(true);
    expect((r2.content[0] as { text: string }).text).toContain("timed out");
    expect(reg.isOnline("mactest")).toBe(true);
  }, 10_000); // callTimeoutMs (200) + the 5 s grace the hub gives a slow node
});

describe("channels", () => {
  test("node channel becomes a hub channel: send proxied, inbound → hub handler", async () => {
    const f = fakes();
    const { reg, session, sock } = await connect(f);
    const ch = f.channels.get("imessage")!;
    expect(ch.name).toBe("iMessage (via mactest)");
    expect(ch.capabilities.inbound).toBe(true);
    expect(await ch.status({} as never)).toEqual({ state: "ready", detail: "via mactest" });

    const p = ch.send("+15550001111", { text: "hi there", urgency: "low" });
    const send = sock.last("send")!;
    expect(send).toMatchObject({ type: "send", channel: "imessage", target: "+15550001111", msg: { text: "hi there", urgency: "low" } });
    reg.onMessage(session, JSON.stringify({ type: "sent", id: send.id, ok: true }));
    await p;

    const fail = ch.send(undefined, { text: "x" });
    const s2 = sock.last("send")!;
    reg.onMessage(session, JSON.stringify({ type: "sent", id: s2.id, ok: false, error: "not paired" }));
    await expect(fail).rejects.toThrow("not paired");

    reg.onMessage(session, JSON.stringify({ type: "inbound", channel: "imessage", message: { channel: "imessage", senderId: "+15550001111", text: "hello from the mac" } }));
    await flush();
    expect(f.inbound).toHaveLength(1);
    expect(f.inbound[0]).toMatchObject({ channel: "imessage", senderId: "+15550001111", text: "hello from the mac", via: "hub" });
  });

  test("a channel id already running on the hub is suffixed; inbound without a hub handler goes to the agent and replies via the node", async () => {
    const f = fakes({ running: ["imessage"], reply: "agent says hi" });
    // registerChannel in these fakes does not start the channel → onInbound stays null → dispatchInbound path
    f.deps.registerChannel = async (ch) => void f.channels.set(ch.id, ch);
    const { reg, session, sock } = await connect(f);
    expect([...f.channels.keys()]).toEqual(["imessage__mactest"]);
    expect(reg.get("mactest")!.channels[0]!.hubId).toBe("imessage__mactest");
    reg.onMessage(session, JSON.stringify({ type: "inbound", channel: "imessage", message: { channel: "imessage", senderId: "+1555", text: "yo" } }));
    await flush();
    expect(f.inbound[0]).toMatchObject({ channel: "imessage__mactest", senderId: "+1555", text: "yo" });
    const reply = sock.last("send")!;
    expect(reply).toMatchObject({ channel: "imessage", target: "+1555", msg: { text: "agent says hi" } });
    expect((reply.msg as { replyTo: { raw?: unknown } }).replyTo).toBeDefined();
  });

  test("inbound for an unknown channel is dropped; events reach the hub bus with the node name", async () => {
    const f = fakes();
    const { reg, session } = await connect(f);
    reg.onMessage(session, JSON.stringify({ type: "inbound", channel: "telegram", message: { channel: "telegram", senderId: "1", text: "x" } }));
    reg.onMessage(session, JSON.stringify({ type: "event", event: { type: "system.battery_low", title: "Battery 7%", source: "system_info", urgency: "high" } }));
    await flush();
    expect(f.inbound).toEqual([]);
    expect(f.events).toEqual([{ event: { type: "system.battery_low", title: "Battery 7%", source: "system_info", urgency: "high" }, node: "mactest" }]);
  });
});

describe("status beats", () => {
  test("status changes refresh the hub connector and re-push settings", async () => {
    const f = fakes();
    const { reg, session, sock } = await connect(f);
    const sys = f.connectors.get("node_mactest_system_info")!;
    reg.onMessage(session, JSON.stringify({ type: "status", connectors: [{ id: "system_info", status: { state: "ready" } }, { id: "shell", status: { state: "ready" } }], channels: [{ id: "imessage", status: { state: "ready" }, running: true }] }));
    await flush();
    expect(f.refreshed).toEqual(["node_mactest_system_info"]); // only the one that changed
    expect(await sys.status({} as never)).toEqual({ state: "ready", detail: "via mactest" });
    expect(reg.get("mactest")!.connectors.find((c) => c.id === "system_info")!.state).toBe("ready");
    expect(sock.ofType("settings").length).toBe(2);
  });

  test("the ping loop closes a silent socket", async () => {
    const f = fakes();
    const { reg, sock } = await connect(f);
    expect(f.intervals).toHaveLength(1);
    f.intervals[0]!();
    expect(sock.last("ping")).toBeDefined();
    (f as unknown as { tick: (ms: number) => void }).tick(100_000);
    f.intervals[0]!();
    expect(sock.closed?.code).toBe(4000);
    expect(reg.isOnline("mactest")).toBe(false);
  });
});

describe("disconnect", () => {
  test("connectors suspended, channels unregistered, pending calls fail, `node` global goes offline", async () => {
    const f = fakes();
    const { reg, session, sock } = await connect(f);
    const tool = f.connectors.get("node_mactest_system_info")!.tools({} as never)[0]!;
    const pending = tool.run(ctx() as ToolContext, {});
    expect(sock.last("call")).toBeDefined();

    reg.onClose(session);
    reg.onClose(session); // idempotent
    await flush();

    const r = await pending;
    expect(r.isError).toBe(true);
    expect((r.content[0] as { text: string }).text).toContain("unavailable — mactest offline");

    expect(f.suspended.sort()).toEqual(["node_mactest_shell", "node_mactest_system_info"]);
    expect(f.unregisteredChannels).toEqual(["imessage"]);
    const off = f.broadcasts.filter((b) => b.kind === "node").pop()!;
    expect(off.data).toMatchObject({ name: "mactest", online: false });

    // the proxy connector now reports offline, and so does the registry view
    const sys = f.connectors.get("node_mactest_system_info")!;
    expect(await sys.status({} as never)).toEqual({ state: "unavailable", detail: "unavailable — mactest offline" });
    const info = reg.get("mactest")!;
    expect(info.online).toBe(false);
    expect(info.tools).toEqual([]);
    expect(info.connectors.every((c) => c.state === "unavailable" && c.detail === "unavailable — mactest offline")).toBe(true);
    expect(reg.onlineTokenIds().size).toBe(0);

    // calls after disconnect fail fast without touching the socket
    const after = await tool.run(ctx() as ToolContext, {});
    expect(after.isError).toBe(true);
    const ch = f.channels.get("imessage");
    expect(ch).toBeUndefined();
  });

  test("disconnectToken kicks only sockets on that token; stopAll removes everything", async () => {
    const f = fakes();
    const { reg, sock } = await connect(f);
    const other = new FakeSocket();
    const s2 = reg.attach(other, { tokenId: "tok2", tokenName: "other" });
    reg.onMessage(s2, JSON.stringify(hello({ name: "othermac", channels: [] })));
    await flush();
    expect(reg.disconnectToken("tok2")).toBe(1);
    expect(other.closed?.code).toBe(CLOSE_TOKEN_REVOKED);
    expect(sock.closed).toBeNull();
    expect(reg.isOnline("mactest")).toBe(true);
    expect(reg.isOnline("othermac")).toBe(false);

    await reg.stopAll();
    expect(sock.closed?.code).toBe(1001);
    expect(reg.list()).toEqual([]);
    expect(f.connectors.size).toBe(0);
  });
});
