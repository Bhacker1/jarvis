// Wire-shape round trips for the hub ⇄ node protocol (packages/shared/src/nodes.ts).
import { describe, expect, test } from "bun:test";
import { HubToNodeMessage, MintNodeTokenRequest, NodeHello, NodeInfo, NodeToHubMessage, NodeTokenInfo, NodesListResponse } from "@jarvis/shared";

const hello = {
  type: "hello",
  name: "mactest",
  version: "0.1.0",
  platform: "darwin",
  tools: [
    { name: "system_info", description: "Mac info", inputSchema: { type: "object", properties: {} }, strict: true, risk: "read", connectorId: "system_info" },
    { name: "run_command", description: "shell", inputSchema: { type: "object", properties: { cmd: { type: "string" } }, required: ["cmd"] }, risk: "shell", connectorId: "shell", hidden: false },
  ],
  connectors: [
    { id: "shell", name: "Shell", category: "system", description: "Local shell", requirements: [], status: { state: "ready" } },
    { id: "system_info", name: "System", category: "system", description: "Mac facts", requirements: [{ key: "x", label: "X", kind: "setting" }], status: { state: "needs_setup", missing: ["x"] }, guidance: "be nice" },
  ],
  channels: [{ id: "imessage", name: "iMessage", capabilities: { markdown: "none", maxLength: 4000, images: true, inbound: true }, requirements: [], status: { state: "ready" }, running: true }],
};

const roundTrip = <T>(schema: { parse: (v: unknown) => T }, v: unknown): T => schema.parse(JSON.parse(JSON.stringify(v)));

describe("node → hub", () => {
  test("hello survives JSON and keeps every field", () => {
    const parsed = roundTrip(NodeHello, hello);
    expect(parsed).toEqual(hello as never);
    expect(roundTrip(NodeToHubMessage, hello).type).toBe("hello");
  });

  test("node name grammar is enforced", () => {
    expect(NodeHello.safeParse({ ...hello, name: "Mac Book" }).success).toBe(false);
    expect(NodeHello.safeParse({ ...hello, name: "1mac" }).success).toBe(false);
    expect(NodeHello.safeParse({ ...hello, name: "mac-book_2" }).success).toBe(true);
  });

  test("tool names must fit the provider grammar and carry a risk", () => {
    expect(NodeHello.safeParse({ ...hello, tools: [{ ...hello.tools[0], name: "bad name" }] }).success).toBe(false);
    expect(NodeHello.safeParse({ ...hello, tools: [{ ...hello.tools[0], risk: "yolo" }] }).success).toBe(false);
  });

  test("result / inbound / sent / status / event / pong", () => {
    const msgs: unknown[] = [
      { type: "result", callId: "c1", result: { content: [{ type: "text", text: "hi" }, { type: "json", value: { a: 1 } }, { type: "image", mediaType: "image/png", dataBase64: "AA==" }], isError: false, summary: "ok" } },
      { type: "inbound", channel: "imessage", message: { channel: "imessage", senderId: "+15551234567", text: "hello", senderName: "Beni", canApprove: true } },
      { type: "sent", id: "s1", ok: false, error: "no such target" },
      { type: "status", connectors: [{ id: "shell", status: { state: "ready" } }], channels: [{ id: "imessage", status: { state: "error", detail: "db locked" }, running: false }] },
      { type: "event", event: { type: "system.battery_low", title: "Battery 9%", source: "system_info", urgency: "high", data: { pct: 9 } } },
      { type: "pong", at: 123 },
    ];
    for (const m of msgs) expect(roundTrip(NodeToHubMessage, m)).toEqual(m as never);
    expect(NodeToHubMessage.safeParse({ type: "result", callId: "c1", result: { content: [{ type: "video" }] } }).success).toBe(false);
    expect(NodeToHubMessage.safeParse({ type: "nope" }).success).toBe(false);
  });
});

describe("hub → node", () => {
  test("hello_ack / call / cancel / send / settings / ping / error", () => {
    const msgs: unknown[] = [
      { type: "hello_ack", name: "mactest", hubVersion: "0.1.0", registered: { connectors: 2, tools: 2, channels: 1 }, toolNames: { run_command: "run_command__mactest", system_info: "system_info" } },
      { type: "call", callId: "c1", name: "run_command", input: { cmd: "ls" }, actor: { kind: "agent", conversationId: "conv1", turnId: "t1" }, channel: "web", timeoutMs: 5000 },
      { type: "cancel", callId: "c1" },
      { type: "send", id: "s1", channel: "imessage", target: "+15551234567", msg: { text: "yo", urgency: "normal" } },
      { type: "settings", allowlists: { imessage: ["+15551234567"] }, owners: { imessage: "+15551234567" }, settings: { "channels.imessage.inbound": true } },
      { type: "ping", at: 42 },
      { type: "error", message: "registration failed" },
    ];
    for (const m of msgs) expect(roundTrip(HubToNodeMessage, m)).toEqual(m as never);
  });

  test("settings fields default to empty objects", () => {
    const m = HubToNodeMessage.parse({ type: "settings" });
    expect(m).toEqual({ type: "settings", allowlists: {}, owners: {}, settings: {} });
  });

  test("call requires a well-formed actor", () => {
    expect(HubToNodeMessage.safeParse({ type: "call", callId: "c", name: "x", input: {}, actor: { kind: "ghost" } }).success).toBe(false);
  });
});

describe("REST shapes", () => {
  test("NodeInfo / NodeTokenInfo / NodesListResponse", () => {
    const info = {
      name: "mactest",
      online: true,
      version: "0.1.0",
      platform: "darwin",
      tokenId: "t1",
      tokenName: "mactest",
      connectedAt: 1,
      lastSeen: 2,
      connectors: [{ id: "shell", hubId: "node_mactest_shell", name: "Shell", category: "system", state: "ready", detail: "via mactest", toolCount: 1 }],
      tools: ["run_command__mactest"],
      channels: [{ id: "imessage", hubId: "imessage", name: "iMessage" }],
    };
    expect(roundTrip(NodeInfo, info)).toEqual(info as never);
    const tok = { id: "t1", name: "mactest", createdAt: 1, lastUsedAt: null, online: false };
    expect(roundTrip(NodeTokenInfo, tok)).toEqual(tok);
    expect(roundTrip(NodesListResponse, { nodes: [info], tokens: [tok] }).nodes).toHaveLength(1);
  });

  test("MintNodeTokenRequest trims and validates the name", () => {
    expect(MintNodeTokenRequest.parse({ name: "  macbook " })).toEqual({ name: "macbook" });
    expect(MintNodeTokenRequest.safeParse({ name: "Mac Book" }).success).toBe(false);
    expect(MintNodeTokenRequest.safeParse({ name: "" }).success).toBe(false);
    expect(MintNodeTokenRequest.safeParse({ name: "a".repeat(33) }).success).toBe(false);
  });
});
