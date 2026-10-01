import { beforeEach, describe, expect, test } from "bun:test";
import { FakeProvider, mk2, repo, resetDb } from "./_fixtures";

const extract = await import("../extract");
const settings = await import("../settings");
const providerMod = await import("../provider");

beforeEach(() => {
  resetDb();
  providerMod.setProviderForTests(undefined);
});

describe("parseExtractorOutput", () => {
  test("accepts {facts} JSON, drops invalid items, clamps confidence, dedupes within batch", () => {
    const facts = extract.parseExtractorOutput({
      text: "",
      json: {
        facts: [
          { kind: "fact", subject: "Mac RAM", content: "The user's Mac has 16 GB of RAM.", confidence: 0.95 },
          { kind: "FACT", subject: "  Mac   RAM ", content: "Mac has 16GB.", confidence: 0.4 },
          { kind: "wish", subject: "x", content: "y", confidence: 1 },
          { kind: "preference", subject: "Tone", content: "Prefers brevity." },
          { kind: "person", subject: "", content: "nobody", confidence: 0.9 },
          { kind: "project", subject: "Fox Golf", content: "Spec rebuild of golfthefox.com.", confidence: "1.7" },
        ],
      },
    });
    expect(facts.map((f) => f.subject)).toEqual(["Mac RAM", "Tone", "Fox Golf"]);
    expect(facts[0]!.confidence).toBe(0.95); // higher-confidence duplicate kept
    expect(facts[1]!.confidence).toBe(0.6); // missing → default
    expect(facts[2]!.confidence).toBe(1); // clamped
  });

  test("parses fenced JSON, bare arrays and JSON embedded in prose from text", () => {
    const fenced = extract.parseExtractorOutput({ text: '```json\n{"facts":[{"kind":"routine","subject":"Gym","content":"Trains at 6am.","confidence":0.8}]}\n```' });
    expect(fenced.length).toBe(1);
    const bare = extract.parseExtractorOutput('[{"kind":"event","subject":"Launch","content":"Launch on Friday.","confidence":0.7}]');
    expect(bare[0]!.kind).toBe("event");
    const prose = extract.parseExtractorOutput({ text: 'Here you go: {"facts":[{"kind":"fact","subject":"TZ","content":"Lives in CT.","confidence":0.9}]} Done.' });
    expect(prose[0]!.subject).toBe("TZ");
  });

  test("returns [] for garbage", () => {
    expect(extract.parseExtractorOutput({ text: "no json here" })).toEqual([]);
    expect(extract.parseExtractorOutput({ text: '{"nope":1}' })).toEqual([]);
    expect(extract.parseExtractorOutput(undefined)).toEqual([]);
  });
});

describe("buildExchangeText", () => {
  test("renders oldest→newest and trims from the front to the cap", () => {
    const turns = [
      { conversationId: "c", userText: "A".repeat(100), assistantText: "B".repeat(100) },
      { conversationId: "c", userText: "C".repeat(100), assistantText: "D".repeat(100) },
    ];
    const full = extract.buildExchangeText(turns, 10_000);
    expect(full.indexOf("AAAA")).toBeLessThan(full.indexOf("CCCC"));
    const capped = extract.buildExchangeText(turns, 250);
    expect(capped.length).toBeLessThanOrEqual(250);
    expect(capped).toContain("DDDD");
    expect(capped).not.toContain("AAAA");
  });
});

describe("applyCandidates", () => {
  test("drops low confidence, skips near-duplicates of the same kind, merges exact subject with new content, inserts the rest", () => {
    const existing = mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "The user's Mac has 16 GB of RAM.", source: "user" });
    mk2.insertMemory({ kind: "project", subject: "Fox Golf rebuild", content: "Spec rebuild of golfthefox.com for Cheri McIntosh.", source: "user" });

    const res = extract.applyCandidates(
      [
        { kind: "fact", subject: "Machine memory", content: "The user's Mac has 16 GB of RAM.", confidence: 0.9 }, // content dup → skip
        { kind: "fact", subject: "Mac RAM", content: "The user upgraded; the Mac now has 32 GB of RAM.", confidence: 0.9 }, // same subject, new content → merge/update
        { kind: "preference", subject: "Tone", content: "The user prefers terse replies.", confidence: 0.3 }, // low → drop
        { kind: "person", subject: "Cheri McIntosh", content: "Cheri McIntosh runs Fox Golf and receives the pitch.", confidence: 0.85 }, // new → insert
      ],
      { source: "conversation", sourceRef: "conv-1" },
    );

    expect(res.skipped.map((s) => s.reason).sort()).toEqual(["duplicate", "low_confidence"]);
    expect(res.skipped.find((s) => s.reason === "duplicate")!.existingId).toBe(existing.id);
    expect(res.merged.length).toBe(1);
    expect(res.merged[0]!.id).toBe(existing.id);
    expect(mk2.getMemory(existing.id)!.content).toContain("32 GB");
    expect(res.inserted.length).toBe(1);
    expect(res.inserted[0]!.source).toBe("conversation");
    expect(res.inserted[0]!.sourceRef).toBe("conv-1");
    expect(mk2.countMemories()).toBe(3);
    expect(settings.getNewSinceProfile()).toBe(1); // only inserts count
  });

  test("a duplicate of a different kind is still remembered", () => {
    mk2.insertMemory({ kind: "fact", subject: "Shoreline Dental", content: "Shoreline Dental is a client in Old Saybrook.", source: "user" });
    const res = extract.applyCandidates([{ kind: "project", subject: "Shoreline Dental", content: "Shoreline Dental is a client in Old Saybrook.", confidence: 0.9 }]);
    expect(res.skipped.length).toBe(0);
    expect(res.inserted.length + res.merged.length).toBe(1);
  });
});

describe("extractFromTurn", () => {
  const payload = {
    conversationId: "main",
    turnId: "t1",
    channel: "web",
    status: "succeeded" as const,
    userText: "By the way, I moved to Old Saybrook, Connecticut last month and I only want replies under 3 sentences.",
    assistantText: "Noted, sir. Old Saybrook it is; brevity from here on.",
    isPulse: false,
  };

  test("calls the fast model with the exchange and persists validated facts with source=conversation", async () => {
    repo.setSetting("agent.fastModel", "claude-haiku-4-5");
    const provider = new FakeProvider({
      completions: [
        {
          text: "",
          json: {
            facts: [
              { kind: "fact", subject: "Home town", content: "The user lives in Old Saybrook, Connecticut (moved last month).", confidence: 0.95 },
              { kind: "preference", subject: "Reply length", content: "The user wants replies under three sentences.", confidence: 0.9 },
              { kind: "fact", subject: "Maybe", content: "Possibly likes golf.", confidence: 0.3 },
            ],
          },
        },
      ],
    });
    const res = await extract.extractFromTurn(payload, { provider });
    expect(res.status).toBe("ok");
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]!.model).toBe("claude-haiku-4-5");
    expect(provider.calls[0]!.jsonSchema).toBeDefined();
    expect(provider.calls[0]!.prompt).toContain("Old Saybrook");
    expect(res.candidates.length).toBe(3);
    expect(res.inserted.length).toBe(2);
    expect(res.skipped.length).toBe(1);
    const all = mk2.listMemories();
    expect(all.every((m) => m.source === "conversation" && m.sourceRef === "main")).toBe(true);
    expect(settings.getLastExtractedAt()).not.toBeNull();
  });

  test("skips pulse and non-succeeded turns without calling the provider", async () => {
    const provider = new FakeProvider();
    const a = await extract.extractFromTurn({ ...payload, isPulse: true }, { provider });
    const b = await extract.extractFromTurn({ ...payload, status: "failed" }, { provider });
    const c = await extract.extractFromTurn({ ...payload, status: "cancelled" }, { provider });
    expect([a.status, b.status, c.status]).toEqual(["skipped", "skipped", "skipped"]);
    expect(provider.calls.length).toBe(0);
  });

  test("skips when the provider is not ready (NoneProvider-like) and when none is wired", async () => {
    const notReady = new FakeProvider({ ready: false, id: "none" });
    const a = await extract.extractFromTurn(payload, { provider: notReady });
    expect(a.status).toBe("skipped");
    expect(a.reason).toBe("provider not ready");
    expect(notReady.calls.length).toBe(0);

    providerMod.setProviderForTests(null);
    const b = await extract.extractFromTurn(payload);
    expect(b.status).toBe("skipped");
  });

  test("uses the injected test provider hook and reports provider errors without throwing", async () => {
    providerMod.setProviderForTests(new FakeProvider({ completeError: new Error("rate limited") }));
    const res = await extract.extractFromTurn(payload);
    expect(res.status).toBe("error");
    expect(res.reason).toContain("rate limited");
    expect(mk2.countMemories()).toBe(0);
  });

  test("a second, identical exchange produces no new rows", async () => {
    const provider = new FakeProvider({
      completions: [{ text: "", json: { facts: [{ kind: "fact", subject: "Home town", content: "The user lives in Old Saybrook, Connecticut.", confidence: 0.95 }] } }],
    });
    await extract.extractFromTurn(payload, { provider });
    const again = await extract.extractFromTurn(payload, { provider });
    expect(again.inserted.length).toBe(0);
    expect(again.skipped.length + again.merged.length).toBe(1);
    expect(mk2.countMemories()).toBe(1);
  });
});
