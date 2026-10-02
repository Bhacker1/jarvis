// Regression tests for the review-backlog fixes that touch the channel package:
// owner/default target resolution, group approval rights, Slack mrkdwn, MCP risk.
import { describe, expect, test } from "bun:test";
import type { ConnectorContext, OutboundMessage } from "@jarvis/core";
import { ChannelBase } from "../_base";
import { discordCanApprove } from "../discord";
import { telegramCanApprove } from "../telegram";
import { markdownToMrkdwn } from "../slack";
import { addToAllowlist, getOwner, ownerKey, setOwner } from "../pairing";
import { riskFromAnnotations } from "../../mcp";

function fakeCtx(): ConnectorContext & { settings: Map<string, unknown> } {
  const settings = new Map<string, unknown>();
  return {
    settings,
    getSecret: () => null,
    getSetting: <T,>(k: string, fb: T) => (settings.has(k) ? (settings.get(k) as T) : fb),
    setSetting: (k: string, v: unknown) => void (v === null || v === undefined ? settings.delete(k) : settings.set(k, v)),
    dataDir: "/tmp/jarvis-test",
    emit: () => {},
    log: () => {},
    setInterval: () => () => {},
  } as unknown as ConnectorContext & { settings: Map<string, unknown> };
}

class Probe extends ChannelBase {
  constructor() {
    super("telegram");
  }
  resolve(target: string | undefined, msg: OutboundMessage = { text: "x" }) {
    return this.resolveTarget(target, msg);
  }
}

describe("default outbound target (F5)", () => {
  test("configured owner beats the first paired target; first paired is the fallback", () => {
    const ctx = fakeCtx();
    const ch = new Probe();
    ch.attach(ctx);
    addToAllowlist(ctx, "telegram", "partner");
    addToAllowlist(ctx, "telegram", "me");
    expect(ch.resolve(undefined)).toBe("partner"); // legacy behaviour when no owner is set
    setOwner(ctx, "telegram", "me");
    expect(getOwner(ctx, "telegram")).toBe("me");
    expect(ctx.settings.get(ownerKey("telegram"))).toBe("me");
    expect(ch.resolve(undefined)).toBe("me");
    // an explicit owner target is deliverable even before it is paired
    setOwner(ctx, "telegram", "owner-not-paired");
    expect(ch.resolve(undefined)).toBe("owner-not-paired");
    expect(ch.resolve("owner-not-paired")).toBe("owner-not-paired");
    expect(() => ch.resolve("stranger")).toThrow(/allowlist/);
    // replies still go back to the allowlisted sender we are answering
    expect(ch.resolve(undefined, { text: "r", replyTo: { channel: "telegram", senderId: "partner", text: "hi" } })).toBe("partner");
    setOwner(ctx, "telegram", null);
    expect(getOwner(ctx, "telegram")).toBeNull();
  });
});

describe("shared rooms cannot approve (F8)", () => {
  test("discord: DMs always may; guild authors only when paired individually", () => {
    const dm = { guildId: null, author: { id: "u1", username: "a" } };
    const guild = { guildId: "g1", author: { id: "u1", username: "a" } };
    expect(discordCanApprove(["channel:c1"], dm)).toBe(true);
    expect(discordCanApprove(["channel:c1"], guild)).toBe(false);
    expect(discordCanApprove(["channel:c1", "user:u1"], guild)).toBe(true);
  });
  test("telegram: private chats may; group authors only when their own id is paired", () => {
    const priv = { chat: { id: 7, type: "private" }, from: { id: 7, is_bot: false, first_name: "A" } } as any;
    const group = { chat: { id: -100, type: "supergroup" }, from: { id: 7, is_bot: false, first_name: "A" } } as any;
    expect(telegramCanApprove(["-100"], priv)).toBe(true);
    expect(telegramCanApprove(["-100"], group)).toBe(false);
    expect(telegramCanApprove(["-100", "7"], group)).toBe(true);
    expect(telegramCanApprove(["-100", "7"], { ...group, from: undefined })).toBe(false);
  });
});

describe("markdownToMrkdwn (F10)", () => {
  test("converts the constructs the model writes", () => {
    expect(markdownToMrkdwn("**Done.** See [the doc](https://x.y/z) and ~~old~~")).toBe("*Done.* See <https://x.y/z|the doc> and ~old~");
    expect(markdownToMrkdwn("# Heading\n- one\n* two\n  - nested")).toBe("*Heading*\n• one\n• two\n  • nested");
    expect(markdownToMrkdwn("__strong__ text")).toBe("*strong* text");
  });
  test("leaves code untouched", () => {
    const code = "```\n**not bold** [a](b)\n```";
    expect(markdownToMrkdwn(`${code} and \`**x**\` but **y**`)).toBe(`${code} and \`**x**\` but *y*`);
  });
});

describe("MCP risk from annotations (F16)", () => {
  test("destructiveHint → destructive, readOnlyHint → read, otherwise write", () => {
    expect(riskFromAnnotations(undefined)).toBe("write");
    expect(riskFromAnnotations({})).toBe("write");
    expect(riskFromAnnotations({ destructiveHint: true })).toBe("destructive");
    expect(riskFromAnnotations({ readOnlyHint: true })).toBe("read");
    expect(riskFromAnnotations({ readOnlyHint: true, destructiveHint: true })).toBe("destructive");
    expect(riskFromAnnotations({ destructiveHint: false })).toBe("write");
  });
});
