import { beforeEach, describe, expect, test } from "bun:test";
import type { Actor, ToolContext } from "@jarvis/core";
import { FakeProvider, mk2, repo, resetDb } from "./_fixtures";

const connector = await import("../connector");
const settings = await import("../settings");
const providerMod = await import("../provider");
const routes = (await import("../../server/routes/memory")).default;

function toolCtx(actor: Actor = { kind: "agent", conversationId: "main", turnId: "t1" }): ToolContext {
  return {
    actor,
    dataDir: "/tmp",
    getSecret: () => null,
    getSetting: (_k, fb) => fb,
    setSetting: () => {},
    emit: () => {},
    log: () => {},
    callTool: async () => ({ content: [] }),
  };
}

const tools = () => {
  const list = connector.memoryConnector.tools({} as never);
  return Object.fromEntries(list.map((t) => [t.name, t]));
};

beforeEach(() => {
  resetDb();
  providerMod.setProviderForTests(undefined);
});

describe("memory connector", () => {
  test("shape + tool catalogue + risk levels", async () => {
    expect(connector.memoryConnector.id).toBe("memory");
    expect(connector.memoryConnector.category).toBe("meta");
    const t = tools();
    expect(Object.keys(t).sort()).toEqual(["forget", "list_memories", "recall", "remember", "update_profile_note"]);
    expect(t.remember!.risk).toBe("write");
    expect(t.recall!.risk).toBe("read");
    expect(t.forget!.risk).toBe("write");
    expect(t.list_memories!.risk).toBe("read");
    expect(t.update_profile_note!.risk).toBe("write");
    expect(connector.memoryConnector.guidance).toContain("remember");
    expect(await connector.memoryConnector.status({} as never)).toMatchObject({ state: "ready" });
    expect((await connector.memoryConnector.selfTest!({} as never)).ok).toBe(true);
  });

  test("remember inserts with conversation attribution, then merges the same subject", async () => {
    const t = tools();
    const r1 = await t.remember!.run(toolCtx(), { kind: "person", subject: "Cheri McIntosh", content: "Runs Fox Golf.", confidence: 0.9 });
    expect(r1.isError).toBeFalsy();
    const v1 = (r1.content[0] as { type: "json"; value: { created: boolean; memory: { id: string; source: string; sourceRef: string } } }).value;
    expect(v1.created).toBe(true);
    expect(v1.memory.source).toBe("conversation");
    expect(v1.memory.sourceRef).toBe("main");
    const r2 = await t.remember!.run(toolCtx(), { kind: "person", subject: "Cheri McIntosh", content: "Runs Fox Golf and receives the pitch." });
    const v2 = (r2.content[0] as { type: "json"; value: { created: boolean; memory: { id: string; content: string } } }).value;
    expect(v2.created).toBe(false);
    expect(v2.memory.id).toBe(v1.memory.id);
    expect(v2.memory.content).toContain("pitch");
    expect(mk2.countMemories()).toBe(1);
    expect(settings.getNewSinceProfile()).toBe(1);
  });

  test("recall searches and marks used; list_memories lists; forget archives (not deletes)", async () => {
    const t = tools();
    const m = mk2.insertMemory({ kind: "project", subject: "Fox Golf rebuild", content: "Spec rebuild of golfthefox.com.", source: "user" });
    mk2.insertMemory({ kind: "fact", subject: "Mac RAM", content: "16 GB.", source: "user" });

    const rec = await t.recall!.run(toolCtx(), { query: "fox golf website" });
    expect((rec.content[0] as { text: string }).text).toContain("Fox Golf rebuild");
    expect(mk2.getMemory(m.id)!.lastUsedAt).not.toBeNull();

    const lst = await t.list_memories!.run(toolCtx(), { kind: "fact" });
    expect((lst.content[0] as { text: string }).text).toContain("Mac RAM");
    expect((lst.content[0] as { text: string }).text).not.toContain("Fox Golf");

    const bySubject = await t.forget!.run(toolCtx(), { subject: "fox golf rebuild" });
    expect(bySubject.isError).toBeFalsy();
    expect(mk2.getMemory(m.id)!.archived).toBe(true);
    expect(mk2.listMemories().length).toBe(1);

    const missing = await t.forget!.run(toolCtx(), { id: "deadbeef-nope" });
    expect(missing.isError).toBe(true);

    const other = mk2.listMemories()[0]!;
    const byPrefix = await t.forget!.run(toolCtx(), { id: other.id.slice(0, 8) });
    expect(byPrefix.isError).toBeFalsy();
    expect(mk2.getMemory(other.id)!.archived).toBe(true);
    expect(mk2.countMemories({ includeArchived: true })).toBe(2);
  });

  test("update_profile_note appends dated lines to profile.notes and caps them", async () => {
    providerMod.setProviderForTests(new FakeProvider({ completions: [{ text: "**Who**\n- a." }, { text: "**Who**\n- b." }] }));
    const t = tools();
    await t.update_profile_note!.run(toolCtx(), { note: "Prefers brevity before noon." });
    await t.update_profile_note!.run(toolCtx(), { note: "Call him Beni, not sir, on Slack." });
    const notes = settings.getProfileNotes();
    expect(notes.split("\n").length).toBe(2);
    expect(notes).toMatch(/^- \[\d{4}-\d{2}-\d{2}\] Prefers brevity before noon\.\n- \[\d{4}-\d{2}-\d{2}\] Call him Beni/);
    for (let i = 0; i < 40; i++) settings.appendProfileNote("x".repeat(200));
    expect(settings.getProfileNotes().length).toBeLessThanOrEqual(settings.PROFILE_NOTES_MAX_CHARS);
    expect(settings.getProfileNotes()).not.toContain("brevity");
  });

  test("update_profile_note refreshes the profile right away, even when it was regenerated minutes ago (explicit trigger)", async () => {
    const fake = new FakeProvider({ completions: [{ text: "**Who**\n- Prefers brevity before noon." }] });
    providerMod.setProviderForTests(fake);
    settings.setProfile("**Who**\n- regenerated 5 minutes ago.", "model", Date.now() - 5 * 60_000);
    const res = await tools().update_profile_note!.run(toolCtx(), { note: "Prefers brevity before noon." });
    expect(JSON.stringify(res.content)).toContain("being refreshed");
    for (let i = 0; i < 50 && fake.calls.length === 0; i++) await new Promise((r) => setTimeout(r, 5));
    for (let i = 0; i < 50 && !settings.getProfileText().includes("brevity"); i++) await new Promise((r) => setTimeout(r, 5));
    expect(fake.calls.length).toBe(1);
    expect(fake.calls[0]!.prompt).toContain("Prefers brevity before noon.");
    expect(settings.getProfileText()).toContain("Prefers brevity before noon.");
  });
});

describe("/api/memory routes", () => {
  const json = (method: string, path: string, body?: unknown) =>
    routes.request(path, { method, headers: { "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });

  test("POST / validates and creates (201); GET / lists + searches; 404s on unknown id", async () => {
    const bad = await json("POST", "/", { kind: "wish", subject: "x", content: "y" });
    expect(bad.status).toBe(400);
    expect(((await bad.json()) as { error: string }).error).toBeDefined();

    const created = await json("POST", "/", { kind: "project", subject: "Ferry Landing", content: "Marina rebuild, 14 routes.", pinned: true });
    expect(created.status).toBe(201);
    const m = (await created.json()) as { id: string; source: string; pinned: boolean };
    expect(m.source).toBe("user");
    expect(m.pinned).toBe(true);
    await json("POST", "/", { kind: "fact", subject: "Mac RAM", content: "16 GB." });

    const all = (await (await json("GET", "/")).json()) as { subject: string }[];
    expect(all.length).toBe(2);
    expect(all[0]!.subject).toBe("Ferry Landing"); // pinned first

    const searched = (await (await json("GET", "/?q=marina%20rebuild&limit=5")).json()) as { subject: string }[];
    expect(searched[0]!.subject).toBe("Ferry Landing");
    const byKind = (await (await json("GET", "/?kind=fact")).json()) as { subject: string }[];
    expect(byKind.map((x) => x.subject)).toEqual(["Mac RAM"]);
    expect((await json("GET", "/?kind=nope")).status).toBe(400);
    expect((await json("GET", "/?limit=0")).status).toBe(400);

    expect((await json("GET", `/${m.id}`)).status).toBe(200);
    expect((await json("GET", "/does-not-exist")).status).toBe(404);
    expect((await json("PATCH", "/does-not-exist", { content: "x" })).status).toBe(404);
    expect((await json("DELETE", "/does-not-exist")).status).toBe(404);
    expect((await json("POST", "/does-not-exist/pin", { pinned: true })).status).toBe(404);
  });

  test("PATCH, pin, archive visibility and DELETE", async () => {
    const m = mk2.insertMemory({ kind: "fact", subject: "A", content: "Alpha.", source: "user" });
    expect((await json("PATCH", `/${m.id}`, {})).status).toBe(400);
    expect((await json("PATCH", `/${m.id}`, { confidence: 7 })).status).toBe(400);
    const patched = (await (await json("PATCH", `/${m.id}`, { content: "Alpha prime.", kind: "preference" })).json()) as { content: string; kind: string };
    expect(patched.content).toBe("Alpha prime.");
    expect(patched.kind).toBe("preference");

    expect((await json("POST", `/${m.id}/pin`, { pinned: "yes" })).status).toBe(400);
    const pinned = (await (await json("POST", `/${m.id}/pin`, { pinned: true })).json()) as { pinned: boolean };
    expect(pinned.pinned).toBe(true);

    await json("PATCH", `/${m.id}`, { archived: true });
    expect(((await (await json("GET", "/")).json()) as unknown[]).length).toBe(0);
    expect(((await (await json("GET", "/?includeArchived=1")).json()) as unknown[]).length).toBe(1);

    const del = await json("DELETE", `/${m.id}`);
    expect(await del.json()).toEqual({ ok: true });
    expect(mk2.getMemory(m.id)).toBeNull();
  });

  test("profile: GET, PUT {summary}, POST regenerate (503 without provider, 200 with)", async () => {
    mk2.insertMemory({ kind: "fact", subject: "A", content: "Alpha.", source: "user" });
    const empty = (await (await json("GET", "/profile")).json()) as { summary: string; profile: string; updatedAt: null; factCount: number };
    expect(empty.summary).toBe("");
    expect(empty.updatedAt).toBeNull();
    expect(empty.factCount).toBe(1);

    expect((await json("PUT", "/profile", {})).status).toBe(400);
    const put = (await (await json("PUT", "/profile", { summary: "**Who**\n- Hand written." })).json()) as { summary: string; generatedBy: string; updatedAt: number };
    expect(put.summary).toBe("**Who**\n- Hand written.");
    expect(put.generatedBy).toBe("user");
    expect(put.updatedAt).toBeGreaterThan(0);

    providerMod.setProviderForTests(null);
    const unavailable = await json("POST", "/profile/regenerate");
    expect(unavailable.status).toBe(503);
    expect(((await unavailable.json()) as { error: string }).error).toContain("provider");

    providerMod.setProviderForTests(new FakeProvider({ completions: [{ text: "**Who**\n- Alpha person." }] }));
    const regen = await json("POST", "/profile/regenerate");
    expect(regen.status).toBe(200);
    expect(((await regen.json()) as { summary: string; generatedBy: string }).summary).toBe("**Who**\n- Alpha person.");
  });

  test("GET /stats", async () => {
    mk2.insertMemory({ kind: "fact", subject: "A", content: "Alpha.", source: "user", pinned: true });
    mk2.insertMemory({ kind: "fact", subject: "B", content: "Beta.", source: "user" });
    const arch = mk2.insertMemory({ kind: "person", subject: "C", content: "Gamma.", source: "user" });
    mk2.archiveMemory(arch.id);
    repo.setSetting("memory.lastExtractedAt", 123);
    const stats = (await (await json("GET", "/stats")).json()) as Record<string, unknown>;
    expect(stats.total).toBe(2);
    expect(stats.pinned).toBe(1);
    expect(stats.archived).toBe(1);
    expect(stats.lastExtractedAt).toBe(123);
    expect((stats.byKind as Record<string, number>).fact).toBe(2);
    expect((stats.byKind as Record<string, number>).person).toBe(0);
  });
});
