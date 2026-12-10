// /api/settings round trip against the in-memory DB: telegram.voiceReplies, voice.kokoroDtype, calls.* Bland keys
// (read default, PUT each value, reject bad ones) via the Hono app.
import { afterAll, describe, expect, test } from "bun:test";
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = `${process.env.TMPDIR || "/tmp"}/jarvis-test-settings-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

const client = await import("../../db/client");
client.ensureSchema();
const repo = await import("../../db/repo");
const settings = await import("../routes/settings");
const app = settings.default;

afterAll(() => {
  fs.rmSync(process.env.JARVIS_DATA_DIR!, { recursive: true, force: true });
});

const put = (body: unknown) => app.request("/", { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("telegram.voiceReplies via /api/settings", () => {
  test("GET reports the default (mirror) next to transcribeVoice", async () => {
    const res = await app.request("/");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as { telegram: { transcribeVoice: boolean; voiceReplies: string; voiceOnly: boolean; voiceTurn: unknown } };
    expect(doc.telegram).toEqual({ transcribeVoice: true, voiceReplies: "mirror", voiceOnly: false, voiceTurn: { model: "fast", effort: "low", chunking: "auto" } });
  });

  test("PUT round-trips every value and reports the changed key", async () => {
    for (const v of ["always", "off", "mirror"] as const) {
      const res = await put({ telegram: { voiceReplies: v } });
      expect(res.status).toBe(200);
      const doc = (await res.json()) as { telegram: { voiceReplies: string }; changed: string[] };
      expect(doc.telegram.voiceReplies).toBe(v);
      expect(doc.changed).toEqual(["telegram.voiceReplies"]);
      expect(repo.getSetting<string | null>("telegram.voiceReplies", null)).toBe(v);
      expect(settings.readSettings().telegram.voiceReplies).toBe(v);
    }
    const on = await put({ telegram: { voiceOnly: true } });
    expect(on.status).toBe(200);
    expect(((await on.json()) as { telegram: { voiceOnly: boolean } }).telegram.voiceOnly).toBe(true);
    expect(repo.getSetting<boolean | null>("telegram.voiceOnly", null)).toBe(true);
    await put({ telegram: { voiceOnly: false } });
  });

  test("bad values are rejected with the path; a corrupt stored value reads as the default", async () => {
    const res = await put({ telegram: { voiceReplies: "sometimes" } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string; issues: { path: string }[] };
    expect(body.error).toBe("invalid settings");
    expect(body.issues.map((i) => i.path)).toEqual(["telegram.voiceReplies"]);
    expect(settings.readSettings().telegram.voiceReplies).toBe("mirror"); // unchanged by the rejected PUT
    repo.setSetting("telegram.voiceReplies", 42);
    expect(settings.readSettings().telegram.voiceReplies).toBe("mirror");
    repo.setSetting("telegram.voiceReplies", "mirror");
  });
});

describe("token-diet settings via /api/settings", () => {
  test("defaults: pulse.model is Sonnet-class, agent.coreTools is the ~25 core list, agent.compactAtTokens is 120k", async () => {
    const { DEFAULT_PULSE_MODEL, findModel } = await import("@jarvis/shared");
    const doc = (await (await app.request("/")).json()) as { pulse: { model: string }; agent: { coreTools: string[]; compactAtTokens: number } };
    expect(doc.pulse.model).toBe(DEFAULT_PULSE_MODEL);
    expect(findModel(doc.pulse.model)?.tier).toBe("balanced");
    expect(doc.agent.compactAtTokens).toBe(120_000);
    expect(doc.agent.coreTools.length).toBeGreaterThanOrEqual(20);
    expect(doc.agent.coreTools.length).toBeLessThanOrEqual(30);
    for (const t of ["remember", "recall", "knowledge_search", "notify", "text_contact", "read_recent_messages", "gmail_search", "run_protocol", "search_web"]) expect(doc.agent.coreTools).toContain(t);
  });

  test("PUT round-trips pulse.model (owner may pick Opus; null restores the default), coreTools and compactAtTokens", async () => {
    const { DEFAULT_MODEL, DEFAULT_PULSE_MODEL } = await import("@jarvis/shared");
    let res = await put({ pulse: { model: DEFAULT_MODEL }, agent: { coreTools: [" remember ", "recall", "recall", "*"], compactAtTokens: 150_000 } });
    expect(res.status).toBe(200);
    let doc = (await res.json()) as { pulse: { model: string }; agent: { coreTools: string[]; compactAtTokens: number }; changed: string[] };
    expect(doc.pulse.model).toBe(DEFAULT_MODEL);
    expect(doc.agent.coreTools).toEqual(["remember", "recall", "*"]);
    expect(doc.agent.compactAtTokens).toBe(150_000);
    expect(doc.changed).toEqual(expect.arrayContaining(["pulse.model", "agent.coreTools", "agent.compactAtTokens"]));
    res = await put({ pulse: { model: null }, agent: { coreTools: [...settings.MK2_SETTING_DEFAULTS["agent.coreTools"]], compactAtTokens: 120_000 } });
    doc = (await res.json()) as typeof doc;
    expect(doc.pulse.model).toBe(DEFAULT_PULSE_MODEL);
  });

  test("bad values are rejected with their paths", async () => {
    const res = await put({ agent: { coreTools: ["rm -rf"], compactAtTokens: 5_000 } });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { issues: { path: string }[] };
    expect(body.issues.map((i) => i.path).sort()).toEqual(["agent.compactAtTokens", "agent.coreTools.0"]);
  });
});

describe("telegram.voiceTurn via /api/settings", () => {
  type VoiceTurn = { model: string; effort: string; chunking: string };
  const cases = [
    ["model", "telegram.voiceTurn.model", ["main", "off", "fast"]],
    ["effort", "telegram.voiceTurn.effort", ["medium", "high", "xhigh", "max", "low"]],
    ["chunking", "telegram.voiceTurn.chunking", ["single", "auto"]],
  ] as const;

  test("GET reports the defaults (fast / low / auto)", async () => {
    const doc = (await (await app.request("/")).json()) as { telegram: { voiceTurn: VoiceTurn } };
    expect(doc.telegram.voiceTurn).toEqual({ model: "fast", effort: "low", chunking: "auto" });
  });

  test("PUT round-trips every value under telegram.voiceTurn and reports the flat key", async () => {
    for (const [field, key, values] of cases) {
      for (const v of values) {
        const res = await put({ telegram: { voiceTurn: { [field]: v } } });
        expect(res.status).toBe(200);
        const doc = (await res.json()) as { telegram: { voiceTurn: VoiceTurn }; changed: string[] };
        expect(doc.telegram.voiceTurn[field]).toBe(v);
        expect(doc.changed).toEqual([key]);
        expect(repo.getSetting<string | null>(key, null)).toBe(v);
        expect(settings.readSettings().telegram.voiceTurn[field]).toBe(v);
      }
    }
    // The loops end on the defaults; a multi-field PUT reports each key.
    const res = await put({ telegram: { voiceTurn: { model: "main", effort: "high", chunking: "single" } } });
    const doc = (await res.json()) as { telegram: { voiceTurn: VoiceTurn }; changed: string[] };
    expect(doc.telegram.voiceTurn).toEqual({ model: "main", effort: "high", chunking: "single" });
    expect(doc.changed).toEqual(["telegram.voiceTurn.model", "telegram.voiceTurn.effort", "telegram.voiceTurn.chunking"]);
    await put({ telegram: { voiceTurn: { model: "fast", effort: "low", chunking: "auto" } } });
  });

  test("bad values are rejected with their paths and change nothing", async () => {
    for (const [field, key] of cases) {
      const res = await put({ telegram: { voiceTurn: { [field]: "bogus" } } });
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; issues: { path: string }[] };
      expect(body.error).toBe("invalid settings");
      expect(body.issues.map((i) => i.path)).toEqual([key]);
    }
    expect(settings.readSettings().telegram.voiceTurn).toEqual({ model: "fast", effort: "low", chunking: "auto" });
  });

  test("a corrupt stored value reads back as the default", async () => {
    for (const [, key] of cases) repo.setSetting(key, 42);
    expect(settings.readSettings().telegram.voiceTurn).toEqual({ model: "fast", effort: "low", chunking: "auto" });
    for (const [, key] of cases) repo.setSetting(key, settings.MK2_SETTING_DEFAULTS[key]);
  });
});

describe("voice.kokoroDtype via /api/settings", () => {
  test("GET default q8; PUT fp16 round-trips; a bad value is rejected with its path and changes nothing", async () => {
    const doc = (await (await app.request("/")).json()) as { voice: { kokoroDtype: string } };
    expect(doc.voice.kokoroDtype).toBe("q8");
    expect(settings.MK2_SETTING_DEFAULTS["voice.kokoroDtype"]).toBe("q8");

    const res = await put({ voice: { kokoroDtype: "fp16" } });
    expect(res.status).toBe(200);
    const after = (await res.json()) as { voice: { kokoroDtype: string }; changed: string[] };
    expect(after.voice.kokoroDtype).toBe("fp16");
    expect(after.changed).toEqual(["voice.kokoroDtype"]);
    expect(repo.getSetting<string | null>("voice.kokoroDtype", null)).toBe("fp16");
    expect(settings.readSettings().voice.kokoroDtype).toBe("fp16");

    for (const bad of ["q4f16", "FP16", 16]) {
      const r = await put({ voice: { kokoroDtype: bad } });
      expect(r.status).toBe(400);
      const body = (await r.json()) as { error: string; issues: { path: string }[] };
      expect(body.error).toBe("invalid settings");
      expect(body.issues.map((i) => i.path)).toEqual(["voice.kokoroDtype"]);
    }
    expect(settings.readSettings().voice.kokoroDtype).toBe("fp16");

    const back = await put({ voice: { kokoroDtype: "q8" } });
    expect(((await back.json()) as { voice: { kokoroDtype: string } }).voice.kokoroDtype).toBe("q8");
    expect(settings.readSettings().voice.kokoroDtype).toBe("q8");
  });
});

describe("calls Bland keys via /api/settings", () => {
  type Calls = { backend: string; ownerPhone: string; bland: { voice: string; maxMinutes: number; maxPerHour: number; maxPerDay: number; from: string } };
  test("defaults, a nested round trip, and strict E.164 for ownerPhone", async () => {
    const { BLAND_DEFAULT_VOICE } = await import("../../calls/bland");
    const doc = (await (await app.request("/")).json()) as { calls: Calls };
    expect(doc.calls).toMatchObject({ backend: "auto", ownerPhone: "+18605108692", bland: { voice: BLAND_DEFAULT_VOICE, maxMinutes: 2, maxPerHour: 3, maxPerDay: 8, from: "" } });

    const res = await put({ calls: { backend: "bland", ownerPhone: "+15551234567", bland: { voice: " Oscar ", maxMinutes: 3, maxPerHour: 0, maxPerDay: 5, from: "+15550001111" } } });
    expect(res.status).toBe(200);
    const after = (await res.json()) as { calls: Calls; changed: string[] };
    expect(after.calls).toMatchObject({ backend: "bland", ownerPhone: "+15551234567", bland: { voice: "Oscar", maxMinutes: 3, maxPerHour: 0, maxPerDay: 5, from: "+15550001111" } });
    expect(after.changed).toEqual(["calls.backend", "calls.ownerPhone", "calls.bland.voice", "calls.bland.maxMinutes", "calls.bland.maxPerHour", "calls.bland.maxPerDay", "calls.bland.from"]);

    for (const [body, path] of [
      [{ ownerPhone: "8605108692" }, "calls.ownerPhone"],
      [{ ownerPhone: "" }, "calls.ownerPhone"],
      [{ bland: { maxMinutes: 11 } }, "calls.bland.maxMinutes"],
      [{ bland: { from: "555" } }, "calls.bland.from"],
    ] as const) {
      const bad = await put({ calls: body });
      expect(bad.status).toBe(400);
      expect(((await bad.json()) as { issues: { path: string }[] }).issues.map((i) => i.path)).toEqual([path]);
    }
    expect(settings.readCallsSettings().ownerPhone).toBe("+15551234567");

    for (const k of ["calls.backend", "calls.ownerPhone", "calls.bland.voice", "calls.bland.maxMinutes", "calls.bland.maxPerHour", "calls.bland.maxPerDay", "calls.bland.from"]) repo.deleteSetting(k);
  });
});
