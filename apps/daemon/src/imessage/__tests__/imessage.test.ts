// Runs against an in-memory SQLite (JARVIS_DB_PATH must be set before client.ts loads).
import { beforeAll, beforeEach, describe, expect, test } from "bun:test";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-${process.pid}`;

const client = await import("../../db/client");
const repo = await import("../../db/repo");
const store = await import("../store");
const { resolveIMessageSettings, getIMessageSettings, IMESSAGE_SETTING_DEFAULTS, setIMessageSetting } = await import("../settings");
const { decide } = await import("../policy");
const { countInWindow, nextSlotAt, rateCounters, RATE_WINDOW_MS } = await import("../ratelimit");
type Settings = ReturnType<typeof resolveIMessageSettings>;
type Contact = import("../store").IMessageContact;

beforeAll(() => client.ensureSchema());
beforeEach(() => {
  client.sqlite.exec("DELETE FROM imessage_contacts; DELETE FROM imessage_log; DELETE FROM imessage_seen; DELETE FROM settings WHERE key LIKE 'imessage.%' OR key LIKE 'pulse.%' OR key = 'channels.imessage.owner' OR key = 'timezone';");
});

const getter = (m: Record<string, unknown>) => <T,>(k: string, f: T): T => (k in m ? (m[k] as T) : f);
const H = 60 * 60 * 1000;
/** 2026-06-01 12:00 UTC: outside the default 23:00–07:30 window in UTC. */
const NOON = Date.UTC(2026, 5, 1, 12, 0);
const MIDNIGHT = Date.UTC(2026, 5, 1, 0, 30);

function on(extra: Record<string, unknown> = {}): Settings {
  return resolveIMessageSettings(getter({ "imessage.enabled": true, timezone: "UTC", ...extra }));
}
function contact(over: Partial<Contact> = {}): Contact {
  return { handleNorm: "+15551234567", displayName: "Tony", contactRef: null, policy: "auto", voice: "owner", allowGroup: false, notes: null, styleOverrides: null, updatedAt: 0, ...over };
}
const msg = (over: Partial<{ handleNorm: string; isGroup: boolean; isFromMe: boolean }> = {}) => ({ handleNorm: "+15551234567", isGroup: false, isFromMe: false, ...over });
const zero = { contactLastHour: 0, globalLastHour: 0, lastToContactAt: null };

describe("schema + store", () => {
  test("tables exist and contacts are keyed by the normalised handle", () => {
    const names = client.sqlite.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);
    for (const t of ["imessage_contacts", "imessage_log", "imessage_seen"]) expect(names).toContain(t);
    client.ensureIMessageSchema(); // idempotent
    const c = store.upsertContact({ handle: "(555) 123-4567", displayName: "Tony", policy: "draft" }, 1000);
    expect(c).toMatchObject({ handleNorm: "+15551234567", policy: "draft", voice: "owner", allowGroup: false, updatedAt: 1000 });
    expect(store.getContact("5551234567")!.displayName).toBe("Tony");
    const patched = store.upsertContact({ handle: "+15551234567", allowGroup: true, voice: "jarvis" }, 2000);
    expect(patched).toMatchObject({ displayName: "Tony", policy: "draft", allowGroup: true, voice: "jarvis", updatedAt: 2000 });
    expect(store.listContacts()).toHaveLength(1);
    expect(() => store.upsertContact({ handle: "x@y.co", policy: "yolo" as never })).toThrow(/invalid policy/);
    expect(store.deleteContact("555-123-4567")).toBe(true);
    expect(store.getContact("+15551234567")).toBeNull();
  });
  test("log entries: add, update, query, by approval", () => {
    const a = store.addLog({ direction: "in", handle: "5551234567", text: "hey", status: "ignored", reason: "unknown_sender", chatRowid: 42, at: 10 });
    expect(a.handleNorm).toBe("+15551234567");
    const b = store.addLog({ direction: "out", handle: "+15551234567", text: "hi", status: "drafted", voice: "owner", at: 20 });
    store.updateLog(b.id, { status: "pending", approvalId: "AP12" });
    expect(store.getLogByApproval("AP12")!.id).toBe(b.id);
    expect(store.updateLog(b.id, { status: "sent", chatRowid: 99 })).toMatchObject({ status: "sent", chatRowid: 99, approvalId: "AP12", text: "hi" });
    expect(store.listLog({ handle: "5551234567" }).map((e) => e.id)).toEqual([b.id, a.id]);
    expect(store.countLog({ direction: "out", statuses: ["sent"] })).toBe(1);
    expect(store.updateLog("missing", { status: "sent" })).toBeNull();
    expect(() => store.addLog({ direction: "out", handle: "+15551234567", text: "", status: "bogus" as never })).toThrow();
  });
  test("seen rowids + seen store + prune", () => {
    const s = store.seenStore();
    expect(s.has(7)).toBe(false);
    s.add(7);
    s.add(7);
    expect(store.hasSeen(7)).toBe(true);
    for (let i = 8; i < 20; i++) store.markSeen(i);
    expect(store.pruneSeen(5)).toBe(8);
    expect(store.hasSeen(19)).toBe(true);
    expect(store.hasSeen(7)).toBe(false);
  });
});

describe("settings", () => {
  test("defaults", () => {
    const s = resolveIMessageSettings(getter({}));
    expect(s).toMatchObject({
      enabled: false,
      defaultPolicy: "ignore",
      allowGroups: false,
      allowUnknown: false,
      allowShortCodes: false,
      rate: { perContactPerHour: 3, globalPerHour: 20 },
      minGapSec: 60,
      contextMessages: 20,
      styleProfile: "",
      readBack: "ambiguous",
      autoSendDelaySec: 30,
      defaultVoice: "owner",
      ownerHandles: [],
    });
    expect(s.quietHours).toMatchObject({ start: "23:00", end: "07:30", source: "pulse" });
    expect(IMESSAGE_SETTING_DEFAULTS["imessage.enabled"]).toBe(false);
  });
  test("quiet hours fall back to pulse; own window wins; invalid values fall back", () => {
    expect(resolveIMessageSettings(getter({ "pulse.quietStart": "22:00", "pulse.quietEnd": "06:00", "pulse.quietUntil": 5 })).quietHours).toMatchObject({ start: "22:00", end: "06:00", until: 5, source: "pulse" });
    expect(resolveIMessageSettings(getter({ "imessage.quietHours": { start: "21:00", end: "08:00" } })).quietHours).toMatchObject({ start: "21:00", end: "08:00", source: "imessage" });
    const bad = resolveIMessageSettings(getter({ "imessage.quietHours": { start: "25:00", end: "x" }, "imessage.defaultPolicy": "yolo", "imessage.rate.globalPerHour": -4, "imessage.readBack": 3, "imessage.enabled": "yes" }));
    expect(bad.quietHours.source).toBe("pulse");
    expect(bad.defaultPolicy).toBe("ignore");
    expect(bad.rate.globalPerHour).toBe(0);
    expect(bad.readBack).toBe("ambiguous");
    expect(bad.enabled).toBe(false);
  });
  test("owner handles come from channels.imessage.owner + imessage.ownerHandles, normalised; DB-backed accessor", () => {
    repo.setSetting("channels.imessage.owner", "5550000001");
    setIMessageSetting("imessage.ownerHandles", ["Me@iCloud.com", "+15550000001"]);
    setIMessageSetting("imessage.enabled", true);
    const s = getIMessageSettings();
    expect(s.ownerHandles.sort()).toEqual(["+15550000001", "me@icloud.com"]);
    expect(s.enabled).toBe(true);
  });
});

describe("policy.decide: every gate in order", () => {
  test("1. kill switch beats everything (default off)", () => {
    expect(decide(msg(), contact(), resolveIMessageSettings(getter({})), zero, NOON)).toEqual({ action: "ignore", reason: "disabled" });
  });
  test("2. the owner's own handle and from-me echoes are ignored", () => {
    const s = on({ "channels.imessage.owner": "5551234567" });
    expect(decide(msg(), contact(), s, zero, NOON)).toEqual({ action: "ignore", reason: "owner" });
    expect(decide(msg({ isFromMe: true, handleNorm: "+15559999999" }), contact(), on(), zero, NOON)).toEqual({ action: "ignore", reason: "owner" });
  });
  test("3. short codes ignored unless allowed (even when listed)", () => {
    const sc = msg({ handleNorm: "262966" });
    expect(decide(sc, contact({ handleNorm: "262966" }), on(), zero, NOON).reason).toBe("short_code");
    expect(decide(sc, contact({ handleNorm: "262966" }), on({ "imessage.allowShortCodes": true }), zero, NOON).action).toBe("auto");
  });
  test("4. unknown senders: ignored by default; allowUnknown applies defaultPolicy (itself ignore by default)", () => {
    expect(decide(msg(), null, on(), zero, NOON)).toEqual({ action: "ignore", reason: "unknown_sender" });
    expect(decide(msg(), null, on({ "imessage.allowUnknown": true }), zero, NOON)).toEqual({ action: "ignore", reason: "unknown_sender" });
    expect(decide(msg(), null, on({ "imessage.allowUnknown": true, "imessage.defaultPolicy": "draft" }), zero, NOON)).toEqual({ action: "draft", reason: "contact_draft" });
  });
  test("5. groups need allowGroups AND the contact's allowGroup", () => {
    const g = msg({ isGroup: true });
    expect(decide(g, contact({ allowGroup: true }), on(), zero, NOON).reason).toBe("group_not_allowed");
    expect(decide(g, contact(), on({ "imessage.allowGroups": true }), zero, NOON).reason).toBe("group_not_allowed");
    expect(decide(g, null, on({ "imessage.allowGroups": true, "imessage.allowUnknown": true, "imessage.defaultPolicy": "auto" }), zero, NOON).reason).toBe("group_not_allowed");
    expect(decide(g, contact({ allowGroup: true }), on({ "imessage.allowGroups": true }), zero, NOON)).toEqual({ action: "auto", reason: "auto" });
  });
  test("6. contact policy", () => {
    expect(decide(msg(), contact({ policy: "ignore" }), on(), zero, NOON)).toEqual({ action: "ignore", reason: "contact_ignore" });
    expect(decide(msg(), contact({ policy: "draft" }), on(), zero, NOON)).toEqual({ action: "draft", reason: "contact_draft" });
    expect(decide(msg(), contact(), on(), zero, NOON)).toEqual({ action: "auto", reason: "auto" });
  });
  test("7. quiet hours downgrade auto to draft (pulse fallback, own window, snooze); draft stays draft", () => {
    expect(decide(msg(), contact(), on(), zero, MIDNIGHT)).toEqual({ action: "draft", reason: "quiet_hours" });
    expect(decide(msg(), contact(), on({ "imessage.quietHours": { start: "11:00", end: "13:00" } }), zero, NOON).reason).toBe("quiet_hours");
    expect(decide(msg(), contact(), on({ "imessage.quietHours": { start: "11:00", end: "11:00" } }), zero, MIDNIGHT).action).toBe("auto");
    expect(decide(msg(), contact(), on({ "pulse.quietUntil": NOON + H }), zero, NOON).reason).toBe("quiet_hours");
    expect(decide(msg(), contact({ policy: "draft" }), on(), zero, MIDNIGHT).reason).toBe("contact_draft");
  });
  test("8. rate limits downgrade auto to draft", () => {
    expect(decide(msg(), contact(), on(), { ...zero, contactLastHour: 3 }, NOON)).toEqual({ action: "draft", reason: "rate_contact" });
    expect(decide(msg(), contact(), on(), { ...zero, globalLastHour: 20 }, NOON)).toEqual({ action: "draft", reason: "rate_global" });
    expect(decide(msg(), contact(), on(), { ...zero, lastToContactAt: NOON - 59_000 }, NOON)).toEqual({ action: "draft", reason: "min_gap" });
    expect(decide(msg(), contact(), on(), { contactLastHour: 2, globalLastHour: 19, lastToContactAt: NOON - 61_000 }, NOON)).toEqual({ action: "auto", reason: "auto" });
    expect(decide(msg(), contact(), on({ "imessage.rate.perContactPerHour": 0 }), zero, NOON).reason).toBe("rate_contact");
  });
});

describe("rate limits (sliding window from imessage_log)", () => {
  test("pure window math", () => {
    expect(countInWindow([0, 1, 2], 2, 2)).toBe(2); // (0, 2]
    expect(countInWindow([NOON - H, NOON - H + 1, NOON, NOON + 5], NOON)).toBe(2);
    expect(nextSlotAt([NOON - 50 * 60_000, NOON - 10 * 60_000], 2, NOON)).toBe(NOON + 10 * 60_000);
    expect(nextSlotAt([NOON - 50 * 60_000], 2, NOON)).toBeNull();
  });
  test("counts only pending/sent/delivered outbound, per contact and globally, inside the hour", () => {
    const out = (handle: string, at: number, status: "sent" | "pending" | "delivered" | "drafted" | "failed" | "cancelled" | "denied" = "sent") => store.addLog({ direction: "out", handle, text: "x", status, at });
    out("5551234567", NOON - H - 1); // just outside
    out("+15551234567", NOON - H + 1000);
    out("+15551234567", NOON - 30 * 60_000, "pending");
    out("+15551234567", NOON - 20 * 60_000, "delivered");
    out("+15551234567", NOON - 10 * 60_000, "drafted");
    out("+15551234567", NOON - 5 * 60_000, "failed");
    out("+15551234567", NOON - 4 * 60_000, "cancelled");
    out("+15550000002", NOON - 2 * 60_000);
    store.addLog({ direction: "in", handle: "+15551234567", text: "in", status: "ignored", at: NOON - 1000 });
    const c = rateCounters("(555) 123-4567", NOON);
    expect(c).toEqual({ contactLastHour: 3, globalLastHour: 4, lastToContactAt: NOON - 20 * 60_000 });
    expect(rateCounters("+15551234567", NOON + RATE_WINDOW_MS).contactLastHour).toBe(0);
    expect(rateCounters("+19999999999", NOON)).toEqual({ contactLastHour: 0, globalLastHour: 4, lastToContactAt: null });
    expect(decide(msg(), contact(), on(), c, NOON)).toEqual({ action: "draft", reason: "rate_contact" });
  });
});
