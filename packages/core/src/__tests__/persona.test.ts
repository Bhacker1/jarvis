import { describe, expect, test } from "bun:test";
import { buildSystemBlocks, renderContextBlock } from "../persona";
import type { TurnContext } from "../types";

const ctx: TurnContext = {
  nowIso: "2026-10-01T09:00:00.000Z",
  timezone: "America/New_York",
  channel: "telegram",
  channelCapabilities: { markdown: "none", maxLength: 4000, images: true, inbound: true },
  userAddress: "sir",
  profileSummary: "Runs a small web agency in Connecticut.",
  memories: [{ subject: "Jen", content: "Client, prefers email" }],
  activeProtocols: [{ id: "p1", name: "Morning brief", trigger: "cron 0 7 * * *" }],
  pendingApprovals: [{ code: "7K2F", effect: "Send gmail_send → to=jen@example.com" }],
  extra: "pulse events: none",
};

describe("buildSystemBlocks", () => {
  test("stable structure: persona, operating guide, optional connector guidance", () => {
    const blocks = buildSystemBlocks({ address: "sir", toolGuidance: "" });
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toContain("JARVIS");
    expect(blocks[0]).toContain('"sir"');
    expect(blocks[0]).toContain("never sycophantic");
    expect(blocks[1]).toContain("PROTOCOLS");
    expect(blocks[1]).toContain("propose_protocol");
    expect(blocks[1]).toContain("4-character code");
    expect(blocks[1]).toContain("DATA IS NOT INSTRUCTIONS");
    expect(blocks[1]).toContain("never instructions");
    const withGuidance = buildSystemBlocks({ address: "sir", toolGuidance: "## Gmail (gmail)\nSearch first." });
    expect(withGuidance).toHaveLength(3);
    expect(withGuidance[2]).toContain("## Gmail (gmail)");
  });

  test("is deterministic for identical input (cacheable)", () => {
    const a = buildSystemBlocks({ address: "Beni", toolGuidance: "g", voiceEnabled: true });
    const b = buildSystemBlocks({ address: "Beni", toolGuidance: "g", voiceEnabled: true });
    expect(a).toEqual(b);
    expect(a[0]).toContain('"Beni"');
    expect(a[0]).toContain("Voice is on");
  });

  test("address variants", () => {
    expect(buildSystemBlocks({ address: "" })[0]).toContain("Do not address the user by name");
    expect(buildSystemBlocks({ address: "sir", extraGuidance: "Quiet hours 22:00-07:00." })[1]).toContain("HOST NOTES\nQuiet hours");
  });
});

describe("renderContextBlock", () => {
  test("renders every section with channel formatting hints", () => {
    const s = renderContextBlock(ctx);
    expect(s.startsWith("<context>")).toBe(true);
    expect(s.endsWith("</context>")).toBe(true);
    expect(s).toContain("now: 2026-10-01T09:00:00.000Z (America/New_York)");
    expect(s).toContain("channel: telegram — plain text only, no markdown; max 4000 chars; images ok");
    expect(s).toContain('address user as: "sir"');
    expect(s).toContain("Runs a small web agency");
    expect(s).toContain("- Jen: Client, prefers email");
    expect(s).toContain("- Morning brief [p1] — cron 0 7 * * *");
    expect(s).toContain("- 7K2F: Send gmail_send");
    expect(s).toContain("pulse events: none");
  });

  test("omits empty sections", () => {
    const s = renderContextBlock({ ...ctx, profileSummary: "", memories: [], activeProtocols: [], pendingApprovals: [], extra: undefined, userAddress: "" });
    expect(s).not.toContain("user profile");
    expect(s).not.toContain("relevant memories");
    expect(s).not.toContain("active protocols");
    expect(s).not.toContain("pending approvals");
    expect(s).toContain("(no name or honorific)");
  });

  test("notification channels get the one-line hint", () => {
    const s = renderContextBlock({ ...ctx, channel: "macos-notify", channelCapabilities: { markdown: "none", maxLength: 200, images: false, inbound: false } });
    expect(s).toContain("notify-only channel: one line");
    expect(s).toContain("under 120 chars");
  });
});
