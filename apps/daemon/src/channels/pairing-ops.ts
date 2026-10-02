// Host-side pairing operations over the package helpers (settings keys
// `channels.<id>.allowlist` / `.pending` / `.names`). Pure over a SettingsStore
// plus a `notify` sink, so the WS/bus mirroring is injected and testable.
import {
  addToAllowlist,
  confirmPairing as pkgConfirmPairing,
  revokePairing as pkgRevokePairing,
  rejectPending,
  getAllowlist,
  getNames,
  namesKey,
  type SettingsStore,
} from "@jarvis/connectors";
import type { PairingStatus } from "@jarvis/shared";

export interface PairingNotice {
  channel: string;
  target: string;
  code?: string;
  name?: string;
  status: PairingStatus;
  expiresAt?: number;
}

export type PairingNotify = (n: PairingNotice) => void;

export class PairingError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
  ) {
    super(message);
    this.name = "PairingError";
  }
}

/** Normalise codes the way the UI/chat sends them ("123 456", "123-456"). */
export function normalizeCode(code: unknown): string {
  return String(code ?? "").replace(/\D/g, "");
}

/**
 * Confirm a pending code → allowlist the sender. Throws PairingError (404/410) when
 * nothing matches. `label` (from the UI) overrides the name the sender announced.
 */
export function confirmPairingWith(store: SettingsStore, channelId: string, code: unknown, notify?: PairingNotify, now = Date.now(), label?: string): { ok: true; target: string; name?: string } {
  const want = normalizeCode(code);
  if (want.length !== 6) throw new PairingError(400, "pairing codes are 6 digits", "invalid_code");
  const res = pkgConfirmPairing(store, channelId, want, now);
  const chosen = String(label ?? "").trim().slice(0, 80);
  if (res.ok && chosen && chosen !== res.name) {
    store.setSetting(namesKey(channelId), { ...getNames(store, channelId), [res.senderId]: chosen });
    res.name = chosen;
  }
  if (!res.ok) {
    switch (res.reason) {
      case "expired":
        throw new PairingError(410, "that pairing code has expired — ask the sender to message again", res.reason);
      case "no_pending":
        throw new PairingError(404, `no pairing requests are pending for ${channelId}`, res.reason);
      default:
        throw new PairingError(404, "no pending pairing matches that code", res.reason);
    }
  }
  // The package already emits `channel.paired` through store.emit (mirrored by the
  // channel context); notify here as well so callers with a bare store see it.
  notify?.({ channel: channelId, target: res.senderId, name: res.name, status: "confirmed" });
  return { ok: true, target: res.senderId, name: res.name };
}

/** Remove a target from the allowlist (or drop its pending request). Throws 404 when unknown. */
export function revokePairingWith(store: SettingsStore, channelId: string, target: unknown, notify?: PairingNotify): { ok: true; target: string } {
  const id = String(target ?? "").trim();
  if (!id) throw new PairingError(400, "target required");
  const removed = pkgRevokePairing(store, channelId, id);
  if (!removed) {
    // Not allowlisted — maybe it is a pending request being rejected.
    const pendingRaw = store.getSetting<Record<string, unknown>>(`channels.${channelId}.pending`, {});
    if (pendingRaw && typeof pendingRaw === "object" && id in pendingRaw) {
      rejectPending(store, channelId, id);
      notify?.({ channel: channelId, target: id, status: "revoked" });
      return { ok: true, target: id };
    }
    throw new PairingError(404, `"${id}" is not paired on ${channelId}`);
  }
  notify?.({ channel: channelId, target: id, status: "revoked" });
  return { ok: true, target: id };
}

/** Allowlist a target directly (the owner typing their own number/address). Idempotent. */
export function addAllowlistWith(store: SettingsStore, channelId: string, target: unknown, name?: string, notify?: PairingNotify): { ok: true; target: string; added: boolean } {
  const id = String(target ?? "").trim();
  if (!id) throw new PairingError(400, "target required");
  const before = getAllowlist(store, channelId);
  addToAllowlist(store, channelId, id, name);
  const added = !before.includes(id);
  if (added) notify?.({ channel: channelId, target: id, name, status: "confirmed" });
  return { ok: true, target: id, added };
}

/** Replace the whole allowlist (used by the e-mail "allowed senders" setting). */
export function replaceAllowlistWith(store: SettingsStore, channelId: string, targets: readonly string[], notify?: PairingNotify): string[] {
  const next = [...new Set(targets.map((t) => String(t ?? "").trim()).filter(Boolean))];
  const before = getAllowlist(store, channelId);
  for (const t of before) if (!next.includes(t)) pkgRevokePairing(store, channelId, t), notify?.({ channel: channelId, target: t, status: "revoked" });
  for (const t of next) if (!before.includes(t)) addToAllowlist(store, channelId, t), notify?.({ channel: channelId, target: t, status: "confirmed" });
  return getAllowlist(store, channelId);
}
