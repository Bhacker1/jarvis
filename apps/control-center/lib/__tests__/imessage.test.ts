import { afterEach, describe, expect, test } from "bun:test";
import type { Approval } from "@jarvis/shared";
import { ApiError, apiErrorText, imessageApi, isAuthError, type IMessageLogEntry, type IMessageThreadMessage } from "../api";
import {
  buildQueue,
  buildTimeline,
  contactLabel,
  fmtCountdown,
  fmtDefault,
  isTypingTarget,
  logStatusInfo,
  maskHandle,
  normalizeHandleInput,
  pendingDueAt,
  queueShortcut,
  rateUsage,
  remainingMs,
  settingDefault,
  UNCONFIRMED_HINT,
} from "../imessage";
import { unwrapIMessageEvent } from "../ws";

const T = 1_700_000_000_000;

// ---- fetch mock ------------------------------------------------------------------
type Call = { url: string; method: string; body: unknown };
const realFetch = globalThis.fetch;
let calls: Call[] = [];
function mockFetch(status: number, json: unknown) {
  calls = [];
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}
afterEach(() => {
  globalThis.fetch = realFetch;
});

const entry = (p: Partial<IMessageLogEntry>): IMessageLogEntry => ({
  id: "l1",
  direction: "out",
  handleNorm: "+15551234567",
  chatGuid: null,
  text: "hi",
  status: "sent",
  voice: "owner",
  approvalId: null,
  chatRowid: null,
  reason: null,
  at: T,
  dueAt: null,
  ...p,
});
const msg = (p: Partial<IMessageThreadMessage>): IMessageThreadMessage => ({
  rowid: 1,
  fromMe: false,
  text: "yo",
  at: new Date(T).toISOString(),
  sender: "+15551234567",
  service: "iMessage",
  chatGuid: "iMessage;-;+15551234567",
  isGroup: false,
  ...p,
});

describe("imessage api client", () => {
  test("contacts GET unwraps the list", async () => {
    mockFetch(200, { contacts: [{ handleNorm: "+15551234567" }] });
    const list = await imessageApi.contacts();
    expect(calls[0]).toEqual({ url: "/api/imessage/contacts", method: "GET", body: undefined });
    expect(list.length).toBe(1);
  });

  test("saveContact PUTs to the encoded handle with the patch", async () => {
    mockFetch(200, { handleNorm: "+15551234567", policy: "auto" });
    await imessageApi.saveContact("+15551234567", { policy: "auto", voice: "jarvis" });
    expect(calls[0].url).toBe("/api/imessage/contacts/%2B15551234567");
    expect(calls[0].method).toBe("PUT");
    expect(calls[0].body).toEqual({ policy: "auto", voice: "jarvis" });
  });

  test("removeContact DELETEs; thread GET encodes chat GUIDs", async () => {
    mockFetch(200, { ok: true, handle: "a@b.com" });
    await imessageApi.removeContact("a@b.com");
    expect(calls[0]).toMatchObject({ url: "/api/imessage/contacts/a%40b.com", method: "DELETE" });
    mockFetch(200, { id: "x", isGroup: true, contact: null, messages: [], log: [] });
    await imessageApi.thread("iMessage;+;chat1", 40);
    expect(calls[0].url).toBe("/api/imessage/threads/iMessage%3B%2B%3Bchat1?limit=40");
  });

  test("log builds the status/handle/limit query", async () => {
    mockFetch(200, { entries: [entry({})] });
    const rows = await imessageApi.log({ status: ["sent", "failed"], handle: "+15551234567", limit: 500 });
    expect(calls[0].url).toBe("/api/imessage/log?status=sent%2Cfailed&handle=%2B15551234567&limit=500");
    expect(rows[0].id).toBe("l1");
  });

  test("kill, cancel, settings", async () => {
    mockFetch(200, { enabled: false, cancelled: 2 });
    expect((await imessageApi.setEnabled(false)).cancelled).toBe(2);
    expect(calls[0]).toEqual({ url: "/api/imessage/kill", method: "POST", body: { enabled: false } });
    mockFetch(200, { ok: true, entry: entry({ status: "cancelled" }) });
    await imessageApi.cancelPending("log 1");
    expect(calls[0]).toMatchObject({ url: "/api/imessage/pending/log%201/cancel", method: "POST" });
    mockFetch(200, { ok: true, entry: entry({ status: "delivered" }) });
    expect((await imessageApi.sendNow("log 1")).entry.status).toBe("delivered");
    expect(calls[0]).toMatchObject({ url: "/api/imessage/pending/log%201/send-now", method: "POST" });
    mockFetch(200, { settings: { minGapSec: 10 }, defaults: {} });
    await imessageApi.saveSettings({ minGapSec: 10, rate: { globalPerHour: 5 } });
    expect(calls[0]).toEqual({ url: "/api/imessage/settings", method: "PUT", body: { minGapSec: 10, rate: { globalPerHour: 5 } } });
  });

  test("send returns a 409 refused as a result, not a throw", async () => {
    mockFetch(409, { status: "refused", reason: "iMessage is turned off" });
    const r = await imessageApi.send({ who: "Pepper", text: "hi" });
    expect(r.status).toBe("refused");
    expect(calls[0].body).toEqual({ who: "Pepper", text: "hi" });
    mockFetch(200, { status: "awaiting_approval", logId: "l", approvalId: "a", code: "C1", recipient: { name: "group …at77", maskedHandle: "group …at77" }, effect: "e" });
    expect((await imessageApi.send({ chatGuid: "iMessage;+;chat77", text: "hi all" })).status).toBe("awaiting_approval");
    expect(calls[0].body).toEqual({ chatGuid: "iMessage;+;chat77", text: "hi all" });
  });

  test("errors keep status, message and issues; 403 is an auth error", async () => {
    mockFetch(400, { error: "invalid body", issues: [{ path: "minGapSec", message: "Expected number" }] });
    const e = await imessageApi.saveSettings({ minGapSec: 1 }).catch((x) => x);
    expect(e).toBeInstanceOf(ApiError);
    expect((e as ApiError).status).toBe(400);
    expect(apiErrorText(e)).toBe("invalid body: minGapSec Expected number");
    mockFetch(403, { error: "protocol run tokens may not use /api/imessage" });
    const f = await imessageApi.status().catch((x) => x);
    expect(isAuthError(f)).toBe(true);
    expect(apiErrorText(f)).toContain("not authorised");
    mockFetch(409, { error: "entry is sent, not pending or drafted" });
    const g = await imessageApi.cancelPending("x").catch((x) => x);
    expect((g as ApiError).status).toBe(409);
    expect(isAuthError(g)).toBe(false);
  });
});

describe("handles", () => {
  test("masking mirrors the daemon", () => {
    expect(maskHandle("+15551234567")).toBe("•••4567");
    expect(maskHandle("tony@stark.com")).toBe("t•••@stark.com");
    expect(maskHandle("iMessage;+;chat99abcd")).toBe("group …abcd");
    expect(maskHandle("262")).toBe("•••");
    expect(maskHandle(null)).toBe("•••");
    expect(contactLabel("  ", "+15551234567")).toBe("•••4567");
    expect(contactLabel("Pepper", "+15551234567")).toBe("Pepper");
  });

  test("normalisation for the add form", () => {
    expect(normalizeHandleInput("(555) 123-4567")).toEqual({ ok: true, handle: "+15551234567", kind: "phone" });
    expect(normalizeHandleInput("1 555 123 4567")).toEqual({ ok: true, handle: "+15551234567", kind: "phone" });
    expect(normalizeHandleInput("+44 20 7946 0958")).toEqual({ ok: true, handle: "+442079460958", kind: "phone" });
    expect(normalizeHandleInput(" Tony@Stark.COM ")).toEqual({ ok: true, handle: "tony@stark.com", kind: "email" });
    expect(normalizeHandleInput("262966")).toEqual({ ok: true, handle: "262966", kind: "shortcode" });
    expect(normalizeHandleInput("tel:5551234567")).toMatchObject({ ok: true, handle: "+15551234567" });
    expect(normalizeHandleInput("nope").ok).toBe(false);
    expect(normalizeHandleInput("a@b").ok).toBe(false);
    expect(normalizeHandleInput("").ok).toBe(false);
  });
});

describe("timeline", () => {
  test("log rows decorate chat.db rows by chatRowid; others stand alone, ascending", () => {
    const messages = [msg({ rowid: 11, fromMe: true, text: "sure", at: new Date(T + 2000).toISOString() }), msg({ rowid: 10, text: "lunch?", at: new Date(T).toISOString() })];
    const log = [
      entry({ id: "in1", direction: "in", status: "delivered", chatRowid: 10, at: T + 100, text: "lunch?" }),
      entry({ id: "o1", status: "delivered", chatRowid: 11, at: T + 2000, voice: "jarvis" }),
      entry({ id: "p1", status: "pending", at: T + 5000, text: "on my way" }),
      entry({ id: "f0", status: "failed", reason: "Messages.app is not running", at: T - 9000, text: "old" }),
    ];
    const tl = buildTimeline(messages, log, { autoSendDelaySec: 30 });
    expect(tl.map((i) => i.key)).toEqual(["lf0", "c10", "c11", "lp1"]);
    expect(tl[1]).toMatchObject({ direction: "in", status: "delivered", source: "both", logId: "in1" });
    expect(tl[2]).toMatchObject({ direction: "out", voice: "jarvis", source: "both" });
    expect(tl[3]).toMatchObject({ source: "log", status: "pending", dueAt: T + 5000 + 30_000 });
    expect(tl[0]).toMatchObject({ status: "failed", reason: "Messages.app is not running" });
  });

  test("chat rows without a date inherit the previous time; each log row appears once", () => {
    const tl = buildTimeline(
      [msg({ rowid: 1, at: new Date(T).toISOString() }), msg({ rowid: 2, at: null })],
      [entry({ id: "a", chatRowid: 2 }), entry({ id: "b", chatRowid: 2, at: T + 1 })],
    );
    expect(tl[1].at).toBe(T);
    expect(tl[1].logId).toBe("b");
    expect(tl.filter((i) => i.logId === "a").length).toBe(1);
  });

  test("countdowns", () => {
    const due = pendingDueAt({ at: T }, 30);
    expect(due).toBe(T + 30_000);
    expect(remainingMs(due, T + 3_500)).toBe(26_500);
    expect(fmtCountdown(26_500)).toBe("0:27");
    expect(fmtCountdown(remainingMs(due, T + 40_000))).toBe("now");
    expect(fmtCountdown(3_725_000)).toBe("1:02:05");
    expect(pendingDueAt({ at: T }, -5)).toBe(T);
    // the daemon's stored dueAt wins over the current delay setting
    expect(pendingDueAt({ at: T, dueAt: T + 90_000 }, 30)).toBe(T + 90_000);
    expect(pendingDueAt({ at: T, dueAt: null }, 30)).toBe(T + 30_000);
    const tl = buildTimeline([], [entry({ id: "p", status: "pending", at: T, dueAt: T + 45_000 })], { autoSendDelaySec: 30 });
    expect(tl[0].dueAt).toBe(T + 45_000);
  });

  test("status labels: signal only for owner-needed states", () => {
    expect(logStatusInfo("pending").tone).toBe("signal");
    expect(logStatusInfo("drafted").tone).toBe("signal");
    expect(logStatusInfo("failed")).toEqual({ label: "FAILED", tone: "fail" });
    expect(logStatusInfo("sent").tone).toBe("default");
    expect(logStatusInfo("delivered", "in").label).toBe("RECEIVED");
  });
});

describe("counts and queue", () => {
  test("rate usage counts pending/sent/delivered outbound in the last hour", () => {
    const now = T + 3600_000;
    const log = [
      entry({ id: "1", status: "sent", at: T + 10 }),
      entry({ id: "2", status: "pending", at: now - 5 }),
      entry({ id: "3", status: "failed", at: now - 5 }),
      entry({ id: "4", status: "sent", at: T - 10 }),
      entry({ id: "5", status: "sent", at: now - 5, handleNorm: "+19999999999" }),
      entry({ id: "6", direction: "in", status: "delivered", at: now - 5 }),
    ];
    expect(rateUsage(log, "+15551234567", now)).toBe(2);
  });

  test("queue: iMessage approvals + auto-sends, newest first, with the inbound they answer", () => {
    const log = [
      entry({ id: "in1", direction: "in", status: "delivered", text: "dinner tonight?", at: T }),
      entry({ id: "d1", status: "drafted", approvalId: "ap1", text: "Yes, 7pm works.", at: T + 10 }),
      entry({ id: "p1", status: "pending", text: "Sounds good", at: T + 50, handleNorm: "+19998887777" }),
    ];
    const ap = (id: string, toolName: string, createdAt: number, input: unknown, status = "pending") =>
      ({ id, code: id.toUpperCase(), toolName, input, effect: "e", risk: "send", actor: { kind: "system" }, status, createdAt, expiresAt: createdAt + 1e6 }) as Approval;
    const q = buildQueue(
      [
        ap("ap1", "imessage_reply", T + 11, { logId: "d1", to: "•••4567", text: "Yes, 7pm works." }),
        ap("ap2", "text_contact", T + 100, { logId: "zz", to: "•••0000", name: "Happy", text: "Hey" }),
        ap("ap3", "send_email", T + 200, {}),
        ap("ap4", "imessage_reply", T + 300, {}, "approved"),
      ],
      log,
    );
    expect(q.map((i) => i.key)).toEqual(["a:ap2", "p:p1", "a:ap1"]);
    expect(q[2]).toMatchObject({ kind: "reply", text: "Yes, 7pm works.", handle: "+15551234567" });
    expect(q[2].inbound?.id).toBe("in1");
    expect(q[0]).toMatchObject({ kind: "outbound", name: "Happy", to: "•••0000", entry: null });
    expect(q[1]).toMatchObject({ kind: "autosend", approval: null });
    expect(q[1].inbound).toBeNull();
  });
});

describe("keyboard guard", () => {
  const el = (tagName: string, extra: Record<string, unknown> = {}) => ({ tagName, getAttribute: (n: string) => (extra[n] as string) ?? null, ...extra });
  test("typing targets", () => {
    expect(isTypingTarget(el("INPUT"))).toBe(true);
    expect(isTypingTarget(el("textarea"))).toBe(true);
    expect(isTypingTarget(el("SELECT"))).toBe(true);
    expect(isTypingTarget(el("DIV", { isContentEditable: true }))).toBe(true);
    expect(isTypingTarget(el("DIV", { role: "combobox" }))).toBe(true);
    expect(isTypingTarget(el("BUTTON"))).toBe(false);
    expect(isTypingTarget(null)).toBe(false);
  });
  test("shortcuts", () => {
    const body = el("BODY");
    expect(queueShortcut({ key: "j", target: body })).toBe("next");
    expect(queueShortcut({ key: "K", target: body })).toBe("prev");
    expect(queueShortcut({ key: "a", target: body })).toBe("approve");
    expect(queueShortcut({ key: "d", target: body })).toBe("deny");
    expect(queueShortcut({ key: "a", target: el("INPUT") })).toBeNull();
    expect(queueShortcut({ key: "a", target: body, metaKey: true })).toBeNull();
    expect(queueShortcut({ key: "d", target: body, repeat: true })).toBeNull();
    expect(queueShortcut({ key: "a", target: body, defaultPrevented: true })).toBeNull();
    expect(queueShortcut({ key: "x", target: body })).toBeNull();
  });
});

describe("misc", () => {
  test("ws event unwrap", () => {
    expect(unwrapIMessageEvent({ kind: "pending", logId: "l", handle: "+1" })).toEqual({ kind: "pending", logId: "l", handle: "+1" });
    expect(unwrapIMessageEvent({ kind: "bogus", logId: "l" })).toBeUndefined();
    expect(unwrapIMessageEvent(null)).toBeUndefined();
  });
  test("settings defaults", () => {
    const d = { "imessage.minGapSec": 60, "imessage.quietHours": null, "imessage.ownerHandles": [], "imessage.allowGroups": false };
    expect(settingDefault(d, "minGapSec")).toBe(60);
    expect(fmtDefault(settingDefault(d, "quietHours"))).toBe("none (Pulse quiet hours)");
    expect(fmtDefault(settingDefault(d, "ownerHandles"))).toBe("none");
    expect(fmtDefault(settingDefault(d, "allowGroups"))).toBe("off");
  });
});

describe("verifier: sending / unconfirmed statuses", () => {
  test("labels", () => {
    expect(logStatusInfo("unconfirmed")).toEqual({ label: "UNCONFIRMED", tone: "fail" });
    expect(logStatusInfo("sending")).toEqual({ label: "SENDING", tone: "default" });
    expect(UNCONFIRMED_HINT).toContain("Messages");
  });
  test("sending / unconfirmed rows count against the rate (same rule as the daemon)", () => {
    const now = 10_000_000;
    const row = (status: IMessageLogEntry["status"]) => ({ id: status, direction: "out", handleNorm: "+15551234567", chatGuid: null, text: "x", status, voice: null, approvalId: null, chatRowid: null, reason: null, at: now - 1000, dueAt: null }) as IMessageLogEntry;
    expect(rateUsage([row("sending"), row("unconfirmed"), row("drafted")], "+15551234567", now)).toBe(2);
  });
});
