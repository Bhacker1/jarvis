// Pure helpers for the MESSAGES screen (no React, no fetch): handle masking and
// validation, thread timeline merge, auto-send countdowns, queue building, rate
// usage and the queue keyboard-shortcut guard. Tested in lib/__tests__/imessage.test.ts.
import type { Approval } from "@jarvis/shared";
import type {
  IMessageLogEntry,
  IMessageLogStatus,
  IMessagePolicy,
  IMessageThreadMessage,
  IMessageVoice,
} from "./api";

// ---- handles -------------------------------------------------------------------

/** Mirrors the daemon's maskHandle: "+15551234567" → "•••4567"; "tony@stark.com" →
 *  "t•••@stark.com"; chat GUIDs → "group …abcd". */
export function maskHandle(h: string | null | undefined): string {
  const s = String(h ?? "").trim();
  if (!s) return "•••";
  if (/;[+-];/.test(s)) return `group …${s.slice(-4)}`;
  const at = s.indexOf("@");
  if (at > 0) return `${s[0]}•••${s.slice(at)}`;
  return s.length <= 4 ? "•••" : `•••${s.slice(-4)}`;
}

/** Name when known, otherwise the masked handle. */
export function contactLabel(name: string | null | undefined, handle: string | null | undefined): string {
  const n = String(name ?? "").trim();
  return n || maskHandle(handle);
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const stripPrefix = (h: string) => h.replace(/^(tel:|sms:|mailto:|imessage:|e:|p:)/i, "");
const phoneDigits = (s: string) => s.replace(/[\s().\- ‐-―]/g, "");

export type HandleCheck =
  | { ok: true; handle: string; kind: "phone" | "email" | "shortcode" }
  | { ok: false; error: string };

/** Client-side copy of the connectors' handle normalisation (phone → E.164 with
 *  +1 for 10-digit US numbers, email → lowercased, 3–6 digits → short code), so the
 *  add-contact form can show the handle the daemon will store. The daemon re-checks. */
export function normalizeHandleInput(raw: string, opts: { allowShortCode?: boolean } = {}): HandleCheck {
  const s = stripPrefix(String(raw ?? "").trim());
  if (!s) return { ok: false, error: "Enter a phone number or email." };
  if (s.includes("@")) {
    if (!EMAIL.test(s)) return { ok: false, error: `"${raw.trim()}" is not a valid email.` };
    return { ok: true, handle: s.toLowerCase(), kind: "email" };
  }
  const num = phoneDigits(s);
  if (/^\d{3,6}$/.test(num)) {
    if (opts.allowShortCode === false) return { ok: false, error: "Short codes are not allowed here." };
    return { ok: true, handle: num, kind: "shortcode" };
  }
  if (!/^\+?\d{7,15}$/.test(num)) return { ok: false, error: `"${raw.trim()}" is not a phone number or email.` };
  if (num.startsWith("+")) return { ok: true, handle: num, kind: "phone" };
  if (/^\d{10}$/.test(num)) return { ok: true, handle: `+1${num}`, kind: "phone" };
  return { ok: true, handle: `+${num}`, kind: "phone" };
}

export const POLICY_LABEL: Record<IMessagePolicy, string> = { auto: "AUTO", draft: "DRAFT", ignore: "IGNORE" };
export const VOICE_LABEL: Record<IMessageVoice, string> = { owner: "AS ME", jarvis: "AS JARVIS" };

// ---- statuses ------------------------------------------------------------------

export type StatusTone = "default" | "muted" | "strong" | "signal" | "fail";

/** Label + tone for a log row. Signal only where the owner is needed (an open
 *  draft, a pending auto-send); failures are signal-outlined. */
export function logStatusInfo(status: IMessageLogStatus, direction: "in" | "out" = "out"): { label: string; tone: StatusTone } {
  if (direction === "in") {
    if (status === "ignored") return { label: "IGNORED", tone: "muted" };
    if (status === "delivered") return { label: "RECEIVED", tone: "default" };
  }
  switch (status) {
    case "drafted":
      return { label: "DRAFT", tone: "signal" };
    case "pending":
      return { label: "AUTO-SEND", tone: "signal" };
    case "sent":
      return { label: "SENT", tone: "default" };
    case "delivered":
      return { label: "DELIVERED", tone: "strong" };
    case "failed":
      return { label: "FAILED", tone: "fail" };
    case "denied":
      return { label: "DENIED", tone: "muted" };
    case "cancelled":
      return { label: "CANCELLED", tone: "muted" };
    case "ignored":
      return { label: "IGNORED", tone: "muted" };
    case "sending":
      return { label: "SENDING", tone: "default" };
    case "unconfirmed":
      return { label: "UNCONFIRMED", tone: "fail" };
  }
  return { label: String(status).toUpperCase(), tone: "default" };
}

/** Hint shown under a row whose send outcome is unknown. */
export const UNCONFIRMED_HINT = "The daemon stopped while this was being sent. Open the thread in Messages on the Mac to see whether it went out before sending again.";

// ---- countdowns ----------------------------------------------------------------

/** When a pending auto-send fires: the daemon's `dueAt` (stored when it was queued).
 *  Rows queued before `dueAt` existed fall back to row time + the current `autoSendDelaySec`. */
export function pendingDueAt(entry: Pick<IMessageLogEntry, "at"> & { dueAt?: number | null }, autoSendDelaySec: number): number {
  if (typeof entry.dueAt === "number" && Number.isFinite(entry.dueAt)) return entry.dueAt;
  return entry.at + Math.max(0, autoSendDelaySec) * 1000;
}

export function remainingMs(dueAt: number, now: number): number {
  return Math.max(0, dueAt - now);
}

/** "0:27"; "1:05:00" past an hour; "now" at zero. */
export function fmtCountdown(ms: number): string {
  const s = Math.ceil(Math.max(0, ms) / 1000);
  if (s <= 0) return "now";
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

// ---- timeline ------------------------------------------------------------------

export interface TimelineItem {
  key: string;
  direction: "in" | "out";
  text: string;
  /** epoch ms (null when chat.db had no date and nothing came before it). */
  at: number | null;
  /** chat = chat.db only; log = log only; both = chat.db row with its log row. */
  source: "chat" | "log" | "both";
  status: IMessageLogStatus | null;
  reason: string | null;
  voice: IMessageVoice | null;
  logId: string | null;
  approvalId: string | null;
  sender: string | null;
  /** Pending auto-sends only. */
  dueAt: number | null;
}

/** Merge chat.db history with log rows into one ascending timeline. A log row with
 *  a `chatRowid` decorates the chat.db message it belongs to; every other log row
 *  (drafts, pending, failed, denied, cancelled, unconfirmed sends, rows older than
 *  the chat.db window) becomes its own item. */
export function buildTimeline(
  messages: IMessageThreadMessage[],
  log: IMessageLogEntry[],
  opts: { autoSendDelaySec?: number } = {},
): TimelineItem[] {
  const delay = opts.autoSendDelaySec ?? 30;
  const byRowid = new Map<number, IMessageLogEntry>();
  for (const e of log) {
    if (e.chatRowid == null) continue;
    const prev = byRowid.get(e.chatRowid);
    if (!prev || e.at >= prev.at) byRowid.set(e.chatRowid, e);
  }
  const used = new Set<string>();
  const items: (TimelineItem & { order: number })[] = [];
  const sorted = [...messages].sort((a, b) => a.rowid - b.rowid);
  let lastAt: number | null = null;
  sorted.forEach((m, i) => {
    const parsed = m.at ? Date.parse(m.at) : NaN;
    const at = Number.isFinite(parsed) ? parsed : lastAt;
    if (at != null) lastAt = at;
    const e = byRowid.get(m.rowid);
    if (e) used.add(e.id);
    items.push({
      key: `c${m.rowid}`,
      direction: m.fromMe ? "out" : "in",
      text: m.text,
      at,
      source: e ? "both" : "chat",
      status: e ? e.status : null,
      reason: e ? e.reason : null,
      voice: e ? e.voice : null,
      logId: e ? e.id : null,
      approvalId: e ? e.approvalId : null,
      sender: m.fromMe ? "me" : m.sender,
      dueAt: null,
      order: i,
    });
  });
  const base = items.length;
  log.forEach((e, i) => {
    if (used.has(e.id)) return;
    used.add(e.id);
    items.push({
      key: `l${e.id}`,
      direction: e.direction,
      text: e.text,
      at: e.at,
      source: "log",
      status: e.status,
      reason: e.reason,
      voice: e.voice,
      logId: e.id,
      approvalId: e.approvalId,
      sender: e.direction === "out" ? "me" : e.handleNorm,
      dueAt: e.status === "pending" && e.direction === "out" ? pendingDueAt(e, delay) : null,
      order: base + i,
    });
  });
  items.sort((a, b) => (a.at ?? -Infinity) - (b.at ?? -Infinity) || a.order - b.order);
  return items.map(({ order: _o, ...rest }) => rest);
}

// ---- rates / counts ------------------------------------------------------------

const RATE_STATUSES: IMessageLogStatus[] = ["pending", "sending", "sent", "delivered", "unconfirmed"];

/** Outbound rows that count against the rate limit for `handle` in the last hour
 *  (same rule as the daemon: pending, sending, sent, delivered, unconfirmed; sliding window). */
export function rateUsage(log: IMessageLogEntry[], handle: string, now: number): number {
  const since = now - 3600_000;
  return log.filter((e) => e.direction === "out" && e.handleNorm === handle && RATE_STATUSES.includes(e.status) && e.at >= since).length;
}


// ---- queue ---------------------------------------------------------------------

export const IMESSAGE_APPROVAL_TOOLS = ["imessage_reply", "text_contact"];

export interface QueueItem {
  key: string;
  kind: "reply" | "outbound" | "autosend";
  at: number;
  handle: string | null;
  /** Masked recipient from the approval input when there is no log row. */
  to: string | null;
  name: string | null;
  text: string;
  inbound: IMessageLogEntry | null;
  entry: IMessageLogEntry | null;
  approval: Approval | null;
}

function approvalInput(a: Approval): { logId?: string; to?: string; text?: string; name?: string } {
  const i = a.input;
  return i && typeof i === "object" ? (i as { logId?: string; to?: string; text?: string; name?: string }) : {};
}

/** The latest inbound row in the same thread at or before `e`. */
export function inboundFor(e: IMessageLogEntry, log: IMessageLogEntry[]): IMessageLogEntry | null {
  let best: IMessageLogEntry | null = null;
  for (const x of log) {
    if (x.direction !== "in" || x.at > e.at) continue;
    const same = e.chatGuid && /;\+;/.test(e.chatGuid) ? x.chatGuid === e.chatGuid : x.handleNorm === e.handleNorm;
    if (!same) continue;
    if (!best || x.at > best.at) best = x;
  }
  return best;
}

/** Pending iMessage approvals + pending auto-sends, newest first. */
export function buildQueue(approvals: Approval[], log: IMessageLogEntry[]): QueueItem[] {
  const byId = new Map(log.map((e) => [e.id, e]));
  const byApproval = new Map(log.filter((e) => e.approvalId).map((e) => [e.approvalId as string, e]));
  const out: QueueItem[] = [];
  for (const a of approvals) {
    if (a.status !== "pending" || !IMESSAGE_APPROVAL_TOOLS.includes(a.toolName)) continue;
    const inp = approvalInput(a);
    const entry = (inp.logId && byId.get(inp.logId)) || byApproval.get(a.id) || null;
    const reply = a.toolName === "imessage_reply";
    out.push({
      key: `a:${a.id}`,
      kind: reply ? "reply" : "outbound",
      at: a.createdAt,
      handle: entry?.handleNorm ?? null,
      to: typeof inp.to === "string" ? inp.to : null,
      name: typeof inp.name === "string" ? inp.name : null,
      text: typeof inp.text === "string" ? inp.text : entry?.text ?? a.effect,
      inbound: reply && entry ? inboundFor(entry, log) : null,
      entry,
      approval: a,
    });
  }
  for (const e of log) {
    if (e.direction !== "out" || e.status !== "pending") continue;
    out.push({ key: `p:${e.id}`, kind: "autosend", at: e.at, handle: e.handleNorm, to: null, name: null, text: e.text, inbound: inboundFor(e, log), entry: e, approval: null });
  }
  return out.sort((x, y) => y.at - x.at);
}

// ---- keyboard ------------------------------------------------------------------

type TargetLike = { tagName?: string; isContentEditable?: boolean; getAttribute?: (n: string) => string | null } | null | undefined;

/** True when keyboard focus is in something that takes text (shortcuts must not fire). */
export function isTypingTarget(t: unknown): boolean {
  const el = t as TargetLike;
  if (!el || typeof el !== "object") return false;
  const tag = String(el.tagName ?? "").toUpperCase();
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (el.isContentEditable) return true;
  const role = el.getAttribute?.("role");
  return role === "textbox" || role === "combobox" || role === "searchbox" || role === "spinbutton";
}

export type QueueAction = "next" | "prev" | "approve" | "deny";

/** J/K move, A approve, D deny. Null when modified, repeated, already handled, or typing. */
export function queueShortcut(e: { key: string; target?: unknown; metaKey?: boolean; ctrlKey?: boolean; altKey?: boolean; repeat?: boolean; defaultPrevented?: boolean }): QueueAction | null {
  if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.repeat) return null;
  if (isTypingTarget(e.target)) return null;
  switch (e.key.toLowerCase()) {
    case "j":
      return "next";
    case "k":
      return "prev";
    case "a":
      return "approve";
    case "d":
      return "deny";
  }
  return null;
}

// ---- settings ------------------------------------------------------------------

/** Default value for a settings field from the route's `defaults` (keyed `imessage.<name>`). */
export function settingDefault(defaults: Record<string, unknown> | null | undefined, key: string): unknown {
  if (!defaults) return undefined;
  const k = `imessage.${key}`;
  if (k in defaults) return defaults[k];
  return key in defaults ? defaults[key] : undefined;
}

export function fmtDefault(v: unknown): string {
  if (v === undefined) return "—";
  if (v === null) return "none (Pulse quiet hours)";
  if (typeof v === "boolean") return v ? "on" : "off";
  if (Array.isArray(v)) return v.length ? v.join(", ") : "none";
  if (typeof v === "string") return v === "" ? "empty" : v;
  return String(v);
}
