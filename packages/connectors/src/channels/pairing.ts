// Shared pairing helper for every chat channel (spec §9, §13).
//
// Flow: an unknown sender writes to the bot → requestPairing() issues a 6-digit
// code, stores it under setting `channels.<channel>.pending` ({senderId → {code, ts,
// name}}) and emits a `channel.pairing_requested` event so the UI/Pulse can show
// it. The user confirms the code in the Connectors page → the host calls
// confirmPairing(ctx, channelId, code) which moves the sender onto
// `channels.<channel>.allowlist` (string[]). Codes expire after PAIRING_TTL_MS.
//
// All functions are pure over the SettingsStore slice of ConnectorContext, so they
// are trivially testable with a Map-backed fake.
import type { ConnectorContext, ConnectorRequirement, JarvisEventInput } from "@jarvis/core";
import { handleKey } from "../_util/imessage-handle";

export type SettingsStore = Pick<ConnectorContext, "getSetting" | "setSetting"> & Partial<Pick<ConnectorContext, "emit" | "log">>;

export const PAIRING_TTL_MS = 15 * 60 * 1000;
/** A sender gets at most one fresh code per this window (anti-spam). */
export const PAIRING_REISSUE_MS = 60 * 1000;

export interface PendingPairing {
  code: string;
  ts: number;
  name?: string;
}

export type PendingMap = Record<string, PendingPairing>;

export const pendingKey = (channelId: string) => `channels.${channelId}.pending`;
export const allowlistKey = (channelId: string) => `channels.${channelId}.allowlist`;
export const namesKey = (channelId: string) => `channels.${channelId}.names`;
/** The owner's own id on the channel: the default recipient for notifications / tests. */
export const ownerKey = (channelId: string) => `channels.${channelId}.owner`;

/** The owner's configured default target (trimmed), or null when unset. */
export function getOwner(store: Pick<SettingsStore, "getSetting">, channelId: string): string | null {
  const raw = store.getSetting<unknown>(ownerKey(channelId), null);
  const s = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
  return s || null;
}

/** Set the default target; `null`/"" clears it. */
export function setOwner(store: SettingsStore, channelId: string, target: string | null): void {
  const t = String(target ?? "").trim();
  store.setSetting(ownerKey(channelId), t || null);
}

/** Requirement row every chat channel exposes so the drawer can edit the default recipient. */
export function ownerRequirement(channelId: string, label: string, placeholder?: string): ConnectorRequirement {
  return {
    key: ownerKey(channelId),
    label,
    kind: "setting",
    optional: true,
    ...(placeholder ? { placeholder } : {}),
    help: "Where proactive notifications, test messages and replies without a recipient go. Defaults to the first paired target when empty.",
  };
}

/** Six random decimal digits (leading zeros allowed), from crypto. */
export function generatePairingCode(): string {
  const buf = new Uint32Array(1);
  crypto.getRandomValues(buf);
  return String(buf[0]! % 1_000_000).padStart(6, "0");
}

function readPending(store: SettingsStore, channelId: string, now = Date.now()): PendingMap {
  const raw = store.getSetting<unknown>(pendingKey(channelId), {});
  const out: PendingMap = {};
  if (raw && typeof raw === "object") {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const p = v as Partial<PendingPairing> | undefined;
      if (p && typeof p.code === "string" && typeof p.ts === "number" && now - p.ts <= PAIRING_TTL_MS) out[k] = { code: p.code, ts: p.ts, name: typeof p.name === "string" ? p.name : undefined };
    }
  }
  return out;
}

function readList(store: SettingsStore, key: string): string[] {
  const raw = store.getSetting<unknown>(key, []);
  return Array.isArray(raw) ? raw.filter((x): x is string => typeof x === "string" && x.length > 0) : [];
}

/** Channels whose sender ids are phone/email handles ("5551234567" ≡ "+15551234567"). */
const HANDLE_CHANNELS = new Set(["imessage", "sms"]);

/** Canonical form of a sender id on a channel (handleKey for iMessage/SMS, else the id as-is). */
export function senderKey(channelId: string, senderId: string): string {
  const id = String(senderId ?? "");
  return HANDLE_CHANNELS.has(channelId) ? handleKey(id) || id : id;
}

/** Are two sender ids the same sender on this channel? */
export function sameSender(channelId: string, a: string, b: string): boolean {
  return senderKey(channelId, a) === senderKey(channelId, b);
}

/** Allowlisted sender ids for a channel. */
export function getAllowlist(store: Pick<SettingsStore, "getSetting">, channelId: string): string[] {
  return readList(store as SettingsStore, allowlistKey(channelId));
}

export function isAllowed(store: Pick<SettingsStore, "getSetting">, channelId: string, senderId: string): boolean {
  const key = senderKey(channelId, String(senderId));
  return getAllowlist(store, channelId).some((x) => senderKey(channelId, x) === key);
}

/** Display names recorded at pairing time (cosmetic). */
export function getNames(store: Pick<SettingsStore, "getSetting">, channelId: string): Record<string, string> {
  const raw = store.getSetting<unknown>(namesKey(channelId), {});
  return raw && typeof raw === "object" ? Object.fromEntries(Object.entries(raw as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string> : {};
}

/** Unexpired pending requests (pruned view). */
export function listPending(store: SettingsStore, channelId: string, now = Date.now()): { senderId: string; code: string; ts: number; name?: string }[] {
  return Object.entries(readPending(store, channelId, now)).map(([senderId, p]) => ({ senderId, ...p }));
}

export interface PairingRequest {
  code: string;
  /** True when a code was (re)issued this call; false when an existing fresh code was reused. */
  issued: boolean;
  /** True when the sender is already allowlisted (no code needed). */
  alreadyAllowed: boolean;
}

/**
 * Register a pairing request from an unknown sender. Reuses the existing code when
 * one was issued less than PAIRING_REISSUE_MS ago (so repeated messages do not
 * spam codes); otherwise issues a new one and emits `channel.pairing_requested`.
 */
export function requestPairing(store: SettingsStore, channelId: string, senderId: string, opts: { name?: string; now?: number } = {}): PairingRequest {
  const now = opts.now ?? Date.now();
  const id = senderKey(channelId, String(senderId));
  if (isAllowed(store, channelId, id)) return { code: "", issued: false, alreadyAllowed: true };
  const pending = readPending(store, channelId, now);
  const existing = pending[id];
  if (existing && now - existing.ts < PAIRING_REISSUE_MS) return { code: existing.code, issued: false, alreadyAllowed: false };
  // Ensure the code is unique among pending entries for this channel.
  let code = generatePairingCode();
  const taken = new Set(Object.values(pending).map((p) => p.code));
  for (let i = 0; i < 10 && taken.has(code); i++) code = generatePairingCode();
  pending[id] = { code, ts: now, name: opts.name };
  store.setSetting(pendingKey(channelId), pending);
  const ev: JarvisEventInput = {
    type: "channel.pairing_requested",
    title: `${channelLabel(channelId)} pairing request${opts.name ? ` from ${opts.name}` : ""}`,
    data: { channel: channelId, senderId: id, name: opts.name, code, expiresAt: now + PAIRING_TTL_MS },
    source: `channel:${channelId}`,
    urgency: "normal",
    fingerprint: `pairing:${channelId}:${id}:${code}`,
  };
  try {
    store.emit?.(ev);
  } catch {
    /* emit is best-effort */
  }
  store.log?.("info", "pairing code issued", { channel: channelId, sender: maskSender(id) });
  return { code, issued: true, alreadyAllowed: false };
}

export type ConfirmResult = { ok: true; senderId: string; name?: string } | { ok: false; reason: "invalid_code" | "expired" | "no_pending" };

/** Confirm a code typed by the user (any pending sender on that channel). */
export function confirmPairing(store: SettingsStore, channelId: string, code: string, now = Date.now()): ConfirmResult {
  const want = String(code ?? "").replace(/\D/g, "");
  const rawAll = store.getSetting<unknown>(pendingKey(channelId), {}) as Record<string, Partial<PendingPairing>> | null;
  const live = readPending(store, channelId, now);
  if (!rawAll || !Object.keys(rawAll).length) return { ok: false, reason: "no_pending" };
  const hit = Object.entries(live).find(([, p]) => p.code === want);
  if (!hit) {
    const expired = Object.values(rawAll).some((p) => p && p.code === want);
    return { ok: false, reason: expired ? "expired" : "invalid_code" };
  }
  const [senderId, p] = hit;
  const allow = getAllowlist(store, channelId);
  if (!isAllowed(store, channelId, senderId)) store.setSetting(allowlistKey(channelId), [...allow, senderId]);
  if (p.name) store.setSetting(namesKey(channelId), { ...getNames(store, channelId), [senderId]: p.name });
  delete live[senderId];
  store.setSetting(pendingKey(channelId), live);
  try {
    store.emit?.({ type: "channel.paired", title: `${channelLabel(channelId)} paired${p.name ? ` with ${p.name}` : ""}`, data: { channel: channelId, senderId }, source: `channel:${channelId}`, urgency: "low", fingerprint: `paired:${channelId}:${senderId}` });
  } catch {
    /* best-effort */
  }
  store.log?.("info", "pairing confirmed", { channel: channelId, sender: maskSender(senderId) });
  return { ok: true, senderId, name: p.name };
}

/** Allowlist a sender directly (e.g. the owner's own number typed in the UI). */
export function addToAllowlist(store: SettingsStore, channelId: string, senderId: string, name?: string): void {
  const id = senderKey(channelId, String(senderId));
  const allow = getAllowlist(store, channelId);
  if (!isAllowed(store, channelId, id)) store.setSetting(allowlistKey(channelId), [...allow, id]);
  if (name) store.setSetting(namesKey(channelId), { ...getNames(store, channelId), [id]: name });
}

/** Remove a sender from the allowlist. Returns true when it was present. */
export function revokePairing(store: SettingsStore, channelId: string, senderId: string): boolean {
  const id = senderKey(channelId, String(senderId));
  const allow = getAllowlist(store, channelId);
  if (!isAllowed(store, channelId, id)) return false;
  store.setSetting(allowlistKey(channelId), allow.filter((x) => senderKey(channelId, x) !== id));
  const names = getNames(store, channelId);
  const nameKey = Object.keys(names).find((k) => senderKey(channelId, k) === id);
  if (nameKey !== undefined) {
    delete names[nameKey];
    store.setSetting(namesKey(channelId), names);
  }
  store.log?.("info", "pairing revoked", { channel: channelId, sender: maskSender(id) });
  return true;
}

/** Drop a pending request without allowlisting. */
export function rejectPending(store: SettingsStore, channelId: string, senderId: string): void {
  const pending = readPending(store, channelId);
  delete pending[senderKey(channelId, String(senderId))];
  store.setSetting(pendingKey(channelId), pending);
}

/** The reply a channel sends to an unknown sender. */
export function pairingReplyText(code: string): string {
  return `Pairing code: ${code} — confirm it in JARVIS → Connectors (Channels). It expires in 15 minutes.`;
}

export function channelLabel(channelId: string): string {
  const map: Record<string, string> = { telegram: "Telegram", discord: "Discord", slack: "Slack", imessage: "iMessage", sms: "SMS", email: "Email", web: "Web" };
  return map[channelId] ?? channelId;
}

export function maskSender(id: string): string {
  const s = String(id);
  return s.length <= 4 ? "••••" : `•••${s.slice(-4)}`;
}

/** Everything the host needs for the Channels UI, bound to one store. */
export function createPairingManager(store: SettingsStore) {
  return {
    request: (channelId: string, senderId: string, name?: string) => requestPairing(store, channelId, senderId, { name }),
    confirm: (channelId: string, code: string) => confirmPairing(store, channelId, code),
    pending: (channelId: string) => listPending(store, channelId),
    allowlist: (channelId: string) => getAllowlist(store, channelId),
    names: (channelId: string) => getNames(store, channelId),
    isAllowed: (channelId: string, senderId: string) => isAllowed(store, channelId, senderId),
    add: (channelId: string, senderId: string, name?: string) => addToAllowlist(store, channelId, senderId, name),
    revoke: (channelId: string, senderId: string) => revokePairing(store, channelId, senderId),
    reject: (channelId: string, senderId: string) => rejectPending(store, channelId, senderId),
  };
}
export type PairingManager = ReturnType<typeof createPairingManager>;
