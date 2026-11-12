// Token diet (core): guidance scoping, first-call context reporting, old tool-result trimming.
import { describe, expect, test } from "bun:test";
import { z } from "zod/v4";
import { runTurn } from "../agent/turn";
import { clipMiddle, trimOldToolResults } from "../agent/history";
import { InMemoryApprovalBroker } from "../approvals";
import { MockProvider } from "../provider/mock";
import { ToolRegistry } from "../registry";
import type { StoredMessage, Tool, TurnContext } from "../types";

const context: TurnContext = {
  nowIso: "2026-11-12T09:00:00.000Z",
  timezone: "UTC",
  channel: "web",
  channelCapabilities: { markdown: "light", maxLength: 100_000, images: true, inbound: true },
  userAddress: "sir",
  profileSummary: "",
  memories: [],
  activeProtocols: [],
  pendingApprovals: [],
};
const hostCtx = { getSecret: () => null, getSetting: <T,>(_k: string, fb: T) => fb, setSetting: () => {}, dataDir: "/tmp/jarvis-test", emit: () => {}, log: () => {} };

function tool(name: string, connectorId: string): Tool {
  return { name, description: `${name} tool`, inputSchema: z.object({}), risk: "read", connectorId, run: async () => ({ content: [{ type: "text", text: "ok" }] }) };
}

function registry() {
  const r = new ToolRegistry();
  r.registerConnector({ id: "memory", name: "Memory", guidance: "MEMORY GUIDANCE" }, [tool("remember", "memory")]);
  r.registerConnector({ id: "browser", name: "Browser", guidance: "BROWSER GUIDANCE" }, [tool("browser_open", "browser")]);
  r.registerConnector({ id: "spotify", name: "Spotify", guidance: "  " }, [tool("spotify_play", "spotify")]);
  return r;
}

describe("connector guidance scoping", () => {
  test("registry.guidance can be limited to a set of connectors", () => {
    const r = registry();
    expect(r.guidance()).toContain("BROWSER GUIDANCE");
    const only = r.guidance({ connectorIds: ["memory"] });
    expect(only).toContain("MEMORY GUIDANCE");
    expect(only).not.toContain("BROWSER GUIDANCE");
    expect(r.connectorGuidance("browser")).toBe("BROWSER GUIDANCE");
    expect(r.connectorGuidance("spotify")).toBeUndefined();
    expect(r.connectorName("browser")).toBe("Browser");
  });

  test("runTurn puts only the listed connectors' guidance in the system prompt", async () => {
    const provider = new MockProvider({ script: [{ text: "Done." }] });
    await runTurn({
      conversation: { id: "c", messages: [] },
      input: { text: "hi" },
      tools: registry(),
      provider,
      model: "m",
      context,
      approvals: new InMemoryApprovalBroker(),
      toolContext: hostCtx,
      guidanceConnectorIds: ["memory"],
    });
    const system = provider.requests[0]!.system.join("\n");
    expect(system).toContain("MEMORY GUIDANCE");
    expect(system).not.toContain("BROWSER GUIDANCE");
  });
});

describe("first-call context", () => {
  test("first round usage is the first call's context; later rounds do not change it", async () => {
    const provider = new MockProvider({
      script: [
        { toolUses: [{ name: "remember", input: {} }], usage: { inputTokens: 10, cacheReadTokens: 20_000, cacheWriteTokens: 1_000 } },
        { text: "ok", usage: { inputTokens: 5, cacheReadTokens: 21_000, cacheWriteTokens: 50 } },
      ],
    });
    const r = await runTurn({ conversation: { id: "c", messages: [] }, input: { text: "x" }, tools: registry(), provider, model: "m", context, approvals: new InMemoryApprovalBroker(), toolContext: hostCtx });
    expect(r.status).toBe("succeeded");
    expect(r.firstCallContextTokens).toBe(21_010);
  });
});

describe("trimOldToolResults", () => {
  const big = "A".repeat(3_000) + "B".repeat(10_000) + "C".repeat(3_000);
  const userMsg = (t: string): StoredMessage => ({ role: "user", content: [{ type: "text", text: t }], text: t, createdAt: 1 });
  const asst = (t: string): StoredMessage => ({ role: "assistant", content: [{ type: "text", text: t }], text: t, createdAt: 1 });
  const results = (text: string): StoredMessage => ({ role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: [{ type: "text", text }] }], text, createdAt: 1 });

  test("clipMiddle keeps the first and last 2k chars of anything over 8k", () => {
    const c = clipMiddle(big);
    expect(c.startsWith("A".repeat(2_000))).toBe(true);
    expect(c.endsWith("C".repeat(2_000))).toBe(true);
    expect(c).toContain("12000 chars of an older tool result omitted");
    expect(c.length).toBeLessThan(4_100);
    expect(clipMiddle("short")).toBe("short");
  });

  test("results older than the last 3 user turns are clipped; recent ones and small ones are untouched", () => {
    const msgs = [userMsg("turn 1"), results(big), asst("a1"), userMsg("turn 2"), results("small"), asst("a2"), userMsg("turn 3"), results(big), asst("a3"), userMsg("turn 4"), results(big)];
    const out = trimOldToolResults(msgs);
    const text = (m: StoredMessage) => ((m.content as { content: { text: string }[] }[])[0]!.content[0]!.text);
    expect(text(out[1]!).length).toBeLessThan(4_100); // turn 1 (4 turns ago)
    expect(out[4]).toBe(msgs[4]); // small: same object
    expect(text(out[7]!)).toBe(big); // turn 3 is within the last 3 turns
    expect(text(out[10]!)).toBe(big);
    expect(text(msgs[1]!)).toBe(big); // pure
  });

  test("string tool_result content is clipped too; short histories are returned as-is", () => {
    const strResult: StoredMessage = { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: big }], text: big, createdAt: 1 };
    const msgs = [userMsg("1"), strResult, userMsg("2"), userMsg("3"), userMsg("4")];
    expect(((trimOldToolResults(msgs)[1]!.content as { content: string }[])[0]!.content).length).toBeLessThan(4_100);
    const short = [userMsg("1"), strResult];
    expect(trimOldToolResults(short)[1]).toBe(strResult);
  });
});
