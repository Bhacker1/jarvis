import { beforeEach, describe, expect, test } from "bun:test";
import { FakeProvider, client, mk2, repo, resetDb } from "./_fixtures";

const context = await import("../context");
const profile = await import("../profile");
const settings = await import("../settings");
const providerMod = await import("../provider");
const index = await import("../index");

beforeEach(() => {
  resetDb();
  // bun runs every test file in one process against the same in-memory DB: knowledge
  // chunks left by src/knowledge tests would take context slots (9 items instead of 8).
  client.sqlite.exec("DELETE FROM knowledge_docs");
  providerMod.setProviderForTests(undefined);
});

describe("buildMemoryContext", () => {
  test("returns the profile (≤1200 chars), pinned first, then top search hits, deduped and touched", async () => {
    repo.setSetting("memory.profile", "P".repeat(2000));
    const pinned = mk2.insertMemory({ kind: "preference", subject: "Address", content: "Address the user as sir.", pinned: true, source: "user" });
    const hit = mk2.insertMemory({ kind: "project", subject: "Fox Golf rebuild", content: "Spec rebuild of golfthefox.com.", source: "user" });
    mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "The Mac has 16 GB of RAM.", source: "user" });
    const archived = mk2.insertMemory({ kind: "fact", subject: "Old fox golf note", content: "fox golf golf fox", source: "user" });
    mk2.archiveMemory(archived.id);

    const ctx = await context.buildMemoryContext("what is the status of the fox golf site?");
    expect(ctx.profileSummary.length).toBeLessThanOrEqual(1200);
    expect(ctx.memories[0]).toEqual({ subject: "Address", content: "Address the user as sir." });
    expect(ctx.memories.find((m) => m.subject === "Fox Golf rebuild")).toBeDefined();
    expect(ctx.memories.find((m) => m.subject === "Old fox golf note")).toBeUndefined();
    expect(ctx.memories.filter((m) => m.subject === "Address").length).toBe(1);
    expect(mk2.getMemory(pinned.id)!.lastUsedAt).not.toBeNull();
    expect(mk2.getMemory(hit.id)!.lastUsedAt).not.toBeNull();
    for (const m of ctx.memories) expect(Object.keys(m).sort()).toEqual(["content", "subject"]);
  });

  test("caps search hits at 8 and works with empty input / empty store", async () => {
    for (let i = 0; i < 15; i++) {
      mk2.insertMemory({ kind: "fact", subject: `Widget ${i}`, content: `Widget number ${i} is blue.`, source: "user" });
    }
    const ctx = await context.buildMemoryContext("tell me about the blue widget");
    expect(ctx.memories.length).toBe(8);
    const empty = await context.buildMemoryContext("");
    expect(empty.memories.length).toBe(0);
    expect(empty.profileSummary).toBe("");
  });
});

describe("profile", () => {
  test("truncateProfile cuts at a boundary and strips fences", () => {
    const long = Array.from({ length: 60 }, (_, i) => `- bullet number ${i} with some words.`).join("\n");
    const t = profile.truncateProfile(long, 300);
    expect(t.length).toBeLessThanOrEqual(300);
    expect(t.endsWith(".")).toBe(true);
    expect(profile.truncateProfile("```markdown\n**Who**\n- x\n```")).toBe("**Who**\n- x");
  });

  test("regenerateProfile uses the fast model, truncates to 1200, stores settings and resets the counter", async () => {
    mk2.insertMemory({ kind: "fact", subject: "Home", content: "Lives in Old Saybrook, CT.", source: "user", pinned: true });
    mk2.insertMemory({ kind: "project", subject: "Fox Golf", content: "Rebuilding golfthefox.com.", source: "user" });
    settings.bumpNewSinceProfile(7);
    settings.appendProfileNote("Prefers brevity before noon.");
    repo.setSetting("agent.fastModel", "fast-x");

    const provider = new FakeProvider({ completions: [{ text: "**Who**\n- Beni lives in Old Saybrook.\n" + "- filler line.\n".repeat(200) }] });
    const p = await profile.regenerateProfile({ provider, reason: "test" });
    expect(provider.calls.length).toBe(1);
    expect(provider.calls[0]!.model).toBe("fast-x");
    expect(provider.calls[0]!.prompt).toContain("Old Saybrook");
    expect(provider.calls[0]!.prompt).toContain("Prefers brevity before noon.");
    expect(p.profile.length).toBeLessThanOrEqual(1200);
    expect(p.summary).toBe(p.profile);
    expect(p.updatedAt).not.toBeNull();
    expect(p.staleCount).toBe(0);
    expect(p.factCount).toBe(2);
    expect(p.generatedBy).toBe("model");
    expect(repo.getSetting("memory.profile", "")).toBe(p.profile);
    expect(repo.getSetting<number | null>("memory.profileUpdatedAt", null)).toBe(p.updatedAt);
  });

  test("with no provider: deterministic fallback when the profile is empty, 503-style error otherwise", async () => {
    mk2.insertMemory({ kind: "person", subject: "Jennifer Higgins", content: "Owner of Whole Health Wellness.", source: "user" });
    const p = await profile.regenerateProfile({ provider: null });
    expect(p.generatedBy).toBe("fallback");
    expect(p.profile).toContain("Jennifer Higgins");
    expect(p.profile.length).toBeLessThanOrEqual(1200);

    settings.setProfile("Hand-written profile.", "user");
    await expect(profile.regenerateProfile({ provider: null, force: true })).rejects.toBeInstanceOf(profile.MemoryProviderUnavailableError);
    expect(settings.getProfileText()).toBe("Hand-written profile.");
  });

  test("empty store clears the profile without calling the model", async () => {
    const provider = new FakeProvider();
    const p = await profile.regenerateProfile({ provider });
    expect(p.profile).toBe("");
    expect(provider.calls.length).toBe(0);
  });

  test("profileIsDue: counter ≥5, or any new facts with a stale/missing profile — but at most once per 24 h", () => {
    const now = 1_000_000_000_000;
    const H = 3600_000;
    expect(profile.profileIsDue({ newSinceProfile: 5, updatedAt: now - 25 * H, now })).toBe(true);
    expect(profile.profileIsDue({ newSinceProfile: 5, updatedAt: now - 7 * 60_000, now })).toBe(false); // 24 h floor
    expect(profile.profileIsDue({ newSinceProfile: 50, updatedAt: now - 23 * H, now })).toBe(false);
    expect(profile.profileIsDue({ newSinceProfile: 5, updatedAt: now, now, minIntervalMs: 0 })).toBe(true); // floor off
    expect(profile.profileIsDue({ newSinceProfile: 4, updatedAt: now - 25 * H, now, maxAgeMs: 30 * H })).toBe(false);
    expect(profile.profileIsDue({ newSinceProfile: 1, updatedAt: null, now })).toBe(true);
    expect(profile.profileIsDue({ newSinceProfile: 1, updatedAt: now - 25 * H, now })).toBe(true);
    expect(profile.profileIsDue({ newSinceProfile: 0, updatedAt: null, now })).toBe(false);
  });

  test("maybeRegenerateProfile only runs when due", async () => {
    mk2.insertMemory({ kind: "fact", subject: "A", content: "Something about A.", source: "user" });
    const provider = new FakeProvider({ completions: [{ text: "**Who**\n- A." }] });
    settings.setProfile("fresh", "model");
    expect(await profile.maybeRegenerateProfile("t", { provider })).toBe(false);
    settings.bumpNewSinceProfile(5);
    expect(await profile.maybeRegenerateProfile("t", { provider })).toBe(false); // regenerated < 24 h ago
    expect(provider.calls.length).toBe(0);
    settings.setProfile("fresh", "model", Date.now() - 25 * 3600_000);
    settings.bumpNewSinceProfile(5); // setProfile reset the counter
    expect(await profile.maybeRegenerateProfile("t", { provider })).toBe(true);
    expect(provider.calls.length).toBe(1);
    expect(settings.getNewSinceProfile()).toBe(0);
  });
});

describe("scheduler helpers", () => {
  test("nightlyIsDue fires once per local day at 03:00", () => {
    const tz = "America/New_York";
    // 2026-01-15 03:20 New York == 08:20 UTC
    const at3 = Date.UTC(2026, 0, 15, 8, 20);
    const at4 = Date.UTC(2026, 0, 15, 9, 5);
    expect(index.localParts(at3, tz)).toEqual({ date: "2026-01-15", hour: 3 });
    expect(index.nightlyIsDue(at3, null, tz)).toBe(true);
    expect(index.nightlyIsDue(at3, at3 - 60_000, tz)).toBe(false); // already ran today
    expect(index.nightlyIsDue(at3, at3 - 24 * 3600_000, tz)).toBe(true); // ran yesterday
    expect(index.nightlyIsDue(at4, null, tz)).toBe(false); // not the hour
  });

  test("runScheduledCheck regenerates nightly and records the run", async () => {
    mk2.insertMemory({ kind: "fact", subject: "A", content: "Something about A.", source: "user" });
    repo.setSetting("timezone", "UTC");
    providerMod.setProviderForTests(new FakeProvider({ completions: [{ text: "**Who**\n- A." }] }));
    const at3utc = Date.UTC(2026, 0, 15, 3, 10);
    expect(await index.runScheduledCheck(at3utc)).toBe("nightly");
    expect(repo.getSetting<number | null>("memory.lastNightlyAt", null)).toBe(at3utc);
    expect(await index.runScheduledCheck(at3utc + 60_000)).toBe("idle");
  });
});

describe("bus wiring", () => {
  test("startMemory extracts after the debounce for succeeded non-pulse turns only", async () => {
    const { bus } = await import("../../core/bus");
    const provider = new FakeProvider({
      completions: [{ text: "", json: { facts: [{ kind: "fact", subject: "Dog", content: "The user has a dog named Rex.", confidence: 0.9 }] } }],
    });
    providerMod.setProviderForTests(provider);
    settings.setProfile("fresh", "model"); // keep the profile from regenerating so only the extractor calls the model
    await index.startMemory({ debounceMs: 30, schedulerTickMs: 60 * 60_000 });
    try {
      const base = { conversationId: "main", turnId: "t", channel: "web", status: "succeeded" as const, userText: "My dog is called Rex.", assistantText: "A fine name, sir.", isPulse: false };
      bus.emit("turn_completed", { ...base, isPulse: true, conversationId: "pulse" });
      bus.emit("turn_completed", { ...base, status: "failed" });
      bus.emit("turn_completed", base);
      bus.emit("turn_completed", { ...base, turnId: "t2" });
      expect(index.pendingExtractionKeys()).toEqual(["main"]);
      await new Promise((r) => setTimeout(r, 80));
      expect(provider.calls.length).toBe(1); // both turns batched into one call
      expect(provider.calls[0]!.prompt).toContain("Rex");
      expect(mk2.searchMemories("dog rex")[0]!.memory.subject).toBe("Dog");
    } finally {
      await index.stopMemory();
    }
    expect(index.isMemoryStarted()).toBe(false);
  });
});

describe("review fixes: profile protection + backoff", () => {
  test("automatic regeneration keeps a hand-written profile; force replaces it; '' never overwrites a non-empty profile", async () => {
    profile.setProfileManually("**Who**\n- hand-written by the user.");
    expect(settings.getProfileGeneratedBy()).toBe("user");
    let p = await profile.regenerateProfile({ reason: "nightly", provider: null });
    expect(p.profile).toContain("hand-written");
    expect(p.generatedBy).toBe("user");

    mk2.insertMemory({ kind: "fact", subject: "Home", content: "Lives in Old Saybrook, CT.", source: "user" });
    const provider = new FakeProvider({ completions: [{ text: "**Who**\n- model-written profile." }] });
    p = await profile.regenerateProfile({ reason: "nightly", provider });
    expect(p.generatedBy).toBe("user");
    expect(provider.calls.length).toBe(0);

    p = await profile.regenerateProfile({ reason: "manual", provider, force: true });
    expect(p.generatedBy).toBe("model");
    expect(p.profile).toContain("model-written");

    resetDb();
    settings.setProfile("**Who**\n- something.", "model");
    p = await profile.regenerateProfile({ reason: "nightly", provider: null });
    expect(p.profile).toContain("something");
  });

  test("failed or empty model output backs off instead of retrying every tick", async () => {
    mk2.insertMemory({ kind: "fact", subject: "Home", content: "Lives in Old Saybrook, CT.", source: "user" });
    settings.setProfile("**Who**\n- old.", "model", Date.now() - 25 * 3600_000);
    settings.bumpNewSinceProfile(6);
    const empty = new FakeProvider({ completions: [{ text: "" }] });
    expect(await profile.maybeRegenerateProfile("t1", { provider: empty })).toBe(true);
    expect(settings.getProfileFailures()).toBe(1);
    for (let i = 0; i < 4; i++) expect(await profile.maybeRegenerateProfile("t2", { provider: empty })).toBe(false);
    expect(empty.calls.length).toBe(1);

    const throwing = new FakeProvider({ completeError: new Error("529 overloaded") });
    settings.recordProfileAttempt(false, Date.now() - 5 * 60 * 60_000); // failures=2 → 4h backoff, elapsed
    expect(await profile.maybeRegenerateProfile("t3", { provider: throwing })).toBe(false);
    expect(throwing.calls.length).toBe(1);
    expect(settings.getProfileFailures()).toBe(3);
    expect(await profile.maybeRegenerateProfile("t4", { provider: throwing })).toBe(false);
    expect(throwing.calls.length).toBe(1); // held back by the 24h backoff

    const now = Date.now();
    const stale = now - 25 * 3600_000;
    expect(profile.profileIsDue({ newSinceProfile: 9, updatedAt: stale, now, failures: 3, lastAttemptAt: now - profile.PROFILE_BACKOFF_MS[2] + 1 })).toBe(false);
    expect(profile.profileIsDue({ newSinceProfile: 9, updatedAt: stale, now, failures: 3, lastAttemptAt: now - profile.PROFILE_BACKOFF_MS[2] - 1 })).toBe(true);

    const good = new FakeProvider({ completions: [{ text: "**Who**\n- fresh." }] });
    settings.recordProfileAttempt(false, 0);
    expect(await profile.maybeRegenerateProfile("t5", { provider: good })).toBe(true);
    expect(settings.getProfileFailures()).toBe(0);
  });
});

describe("24 h regeneration throttle (token diet)", () => {
  test("today's pattern — two automatic regenerations 7 minutes apart — now makes one model call; explicit requests still run", async () => {
    resetDb();
    mk2.insertMemory({ kind: "fact", subject: "Home", content: "Lives in Old Saybrook, CT.", source: "user" });
    const provider = new FakeProvider({ completions: [{ text: "**Who**\n- first." }, { text: "**Who**\n- explicit." }, { text: "**Who**\n- forced." }] });
    const t0 = Date.now();
    settings.setProfile("**Who**\n- yesterday.", "model", t0 - 25 * 3600_000);
    settings.bumpNewSinceProfile(5);
    expect(await profile.maybeRegenerateProfile("extraction (+5)", { provider })).toBe(true); // 12:51
    expect(provider.calls.length).toBe(1);
    settings.bumpNewSinceProfile(6);
    expect(await profile.maybeRegenerateProfile("extraction (+6)", { provider })).toBe(false); // 12:58
    await profile.regenerateProfile({ reason: "dream", provider, now: t0 + 7 * 60_000 }); // dreaming / nightly
    expect(provider.calls.length).toBe(1);
    expect(settings.getNewSinceProfile()).toBe(6); // nothing lost: folded in on the next allowed run

    expect(await profile.regenerateProfileExplicit("profile note", { provider })).toBe(true); // update_profile_note
    expect(provider.calls.length).toBe(2);
    const forced = await profile.regenerateProfile({ reason: "manual", provider, force: true }); // POST /profile/regenerate
    expect(provider.calls.length).toBe(3);
    expect(forced.profile).toContain("forced");
  });

  test("the throttle only guards model-written profiles (a fallback digest may be upgraded at once)", () => {
    const now = 1_000_000_000_000;
    expect(profile.profileThrottled({ generatedBy: "model", text: "x", updatedAt: now - 60_000, now })).toBe(true);
    expect(profile.profileThrottled({ generatedBy: "model", text: "x", updatedAt: now - 25 * 3600_000, now })).toBe(false);
    expect(profile.profileThrottled({ generatedBy: "fallback", text: "x", updatedAt: now - 60_000, now })).toBe(false);
    expect(profile.profileThrottled({ generatedBy: "model", text: "", updatedAt: now - 60_000, now })).toBe(false);
  });
});
