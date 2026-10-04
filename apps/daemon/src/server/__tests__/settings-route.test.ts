// /api/settings round trip against the in-memory DB: telegram.voiceReplies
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
    const doc = (await res.json()) as { telegram: { transcribeVoice: boolean; voiceReplies: string; voiceOnly: boolean } };
    expect(doc.telegram).toEqual({ transcribeVoice: true, voiceReplies: "mirror", voiceOnly: false });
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
