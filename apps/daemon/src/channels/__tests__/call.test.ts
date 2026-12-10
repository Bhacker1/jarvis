// `call` Channel + `calls` connector readiness: capabilities, status gating
// (needs_setup unless calls.enabled and a push subscription exist), send() →
// placeCall with flattened text, failure when the call is not placed, and the
// registry picking it up as a host channel.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";
import type { ConnectorStatus } from "@jarvis/core";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-call-channel-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const { CallChannel, CALL_CHANNEL_ID, CALL_TEXT_MAX } = await import("../host/call");
const { callsReadiness, callsConnector } = await import("../../calls/connector");
const channels = await import("../index");
const { fakeCtx } = await import("./_fake-ctx");

afterAll(async () => {
  await channels.__resetChannelsForTests();
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

describe("CallChannel", () => {
  test("capabilities: plain text, 600 chars, no images, notify-only", () => {
    const ch = new CallChannel({ placeCall: async () => ({ ok: true, call: { id: "x" } }), readiness: () => ({ state: "ready" }) });
    expect(ch.id).toBe("call");
    expect(ch.capabilities).toEqual({ markdown: "none", maxLength: CALL_TEXT_MAX, images: false, inbound: false });
    expect(ch.allowlist()).toEqual([]);
    expect(ch.requirements).toEqual([]);
  });

  test("send flattens markdown/newlines and forwards urgency; empty text is a no-op", async () => {
    const placed: { message: string; urgency?: string; source: string }[] = [];
    const ch = new CallChannel({
      placeCall: async (o) => {
        placed.push(o);
        return { ok: true, call: { id: "c1" } };
      },
      readiness: () => ({ state: "ready" }),
    });
    const ctx = fakeCtx();
    ch.start(ctx, () => {});
    await ch.send(undefined, { text: "**Server** is down\nrestart it", urgency: "high" });
    expect(placed).toEqual([{ message: "Server is down restart it", urgency: "high", source: "channel" }]);
    await ch.send(undefined, { text: "   " });
    expect(placed.length).toBe(1);
    expect(ctx.logs.some((l) => l.msg === "call placed")).toBe(true);
    ch.stop();
  });

  test("send throws when the call was not placed (quiet hours / busy / disabled)", async () => {
    const ch = new CallChannel({ placeCall: async () => ({ ok: false, reason: "quiet hours" }), readiness: () => ({ state: "ready" }) });
    await expect(ch.send(undefined, { text: "hello" })).rejects.toThrow("call not placed: quiet hours");
  });

  test("status mirrors readiness and never throws", async () => {
    const ready: ConnectorStatus = { state: "ready", detail: "ok" };
    expect(await new CallChannel({ placeCall: async () => ({ ok: false, reason: "x" }), readiness: () => ready }).status()).toEqual(ready);
    const broken = new CallChannel({
      placeCall: async () => ({ ok: false, reason: "x" }),
      readiness: () => {
        throw new Error("kaput");
      },
    });
    expect((await broken.status()).state).toBe("error");
  });

  test("the registry registers it as a host channel; capabilities resolve for the agent", async () => {
    const ch = channels.getChannel(CALL_CHANNEL_ID);
    expect(ch).toBeInstanceOf(CallChannel);
    expect(channels.getChannelCapabilities("call")).toEqual({ markdown: "none", maxLength: 600, images: false, inbound: false });
    const info = await channels.getChannelInfo("call");
    expect(info.host).toBe(true);
    expect(info.status.state).toBe("needs_setup");
  });
});

describe("calls connector", () => {
  test("readiness needs calls.enabled AND a push subscription", () => {
    repo.setSetting("calls.enabled", false);
    let s = callsReadiness();
    expect(s.state).toBe("needs_setup");
    expect(s.missing).toEqual(["calls.enabled", "push"]);
    expect(s.detail).toContain("PWA");

    repo.setSetting("calls.enabled", true);
    s = callsReadiness();
    expect(s.state).toBe("needs_setup");
    expect(s.missing).toEqual(["push"]);
    expect(s.detail).toContain("notifications");

    repo.addPushSubscription({ endpoint: "https://push.example/abc", p256dh: "k", auth: "a", deviceLabel: "phone" });
    s = callsReadiness();
    expect(s.state).toBe("ready");
    expect(s.detail).toContain("1 device");

    repo.setSetting("calls.enabled", false);
    s = callsReadiness();
    expect(s.state).toBe("needs_setup");
    expect(s.missing).toEqual(["calls.enabled"]);
    repo.removePushSubscription("https://push.example/abc");
  });

  test("exposes call_user [send] + get_call [read] in category comms", () => {
    expect(callsConnector.id).toBe("calls");
    expect(callsConnector.category).toBe("comms");
    const tools = callsConnector.tools(fakeCtx());
    expect(tools.map((t) => [t.name, t.risk])).toEqual([
      ["call_user", "send"],
      ["get_call", "read"],
    ]);
    expect(callsConnector.status(fakeCtx())).toMatchObject({ state: "needs_setup" });
  });

  test("call_user validates input and reports an unplaced call as an error result", async () => {
    const tool = callsConnector.tools(fakeCtx())[0]!;
    const ctx = { ...fakeCtx(), actor: { kind: "agent" as const, conversationId: "main", turnId: "t" }, callTool: async () => ({ content: [] }) };
    const bad = await tool.run(ctx as never, { message: "" });
    expect(bad.isError).toBe(true);
    // calls disabled (default) → placeCall refuses for agent actors
    repo.setSetting("calls.enabled", false);
    const refused = await tool.run(ctx as never, { message: "Hello" });
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("disabled");
  });
});
