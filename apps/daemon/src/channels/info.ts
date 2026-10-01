// ChannelInfo assembly (MK2-API `GET /api/channels`). Pure over a settings
// store + a "is this requirement configured?" probe so it is testable without
// the daemon DB. Requirement VALUES are never read into the result — only the
// `configured` flag.
import type { Channel, ConnectorRequirement, ConnectorStatus } from "@jarvis/core";
import { getAllowlist, getNames, listPending, PAIRING_TTL_MS, type SettingsStore } from "@jarvis/connectors";
import type { ChannelAllowlistEntry, ChannelInfoFull, ChannelPendingPairing } from "@jarvis/shared";

export type ChannelLike = Pick<Channel, "id" | "name" | "capabilities" | "requirements">;

export interface ChannelInfoSources {
  channel: ChannelLike;
  status: ConnectorStatus;
  running: boolean;
  /** True for channels implemented in the daemon (web, email, push). */
  host: boolean;
  /** Settings slice used by the pairing helpers (allowlist / pending / names). */
  store: Pick<SettingsStore, "getSetting">;
  /**
   * Whether a requirement has a value stored. Return `undefined` when the notion
   * does not apply (permissions, binaries) so the UI shows nothing for it.
   */
  isConfigured: (req: ConnectorRequirement) => boolean | undefined;
  now?: number;
}

export function allowlistEntries(store: Pick<SettingsStore, "getSetting">, channelId: string): ChannelAllowlistEntry[] {
  const names = getNames(store, channelId);
  return getAllowlist(store, channelId).map((target) => (names[target] ? { target, name: names[target] } : { target }));
}

export function pendingEntries(store: Pick<SettingsStore, "getSetting">, channelId: string, now = Date.now()): ChannelPendingPairing[] {
  // listPending only reads; its SettingsStore type demands setSetting, so widen with a no-op.
  const s: SettingsStore = { getSetting: store.getSetting, setSetting: () => {} };
  return listPending(s, channelId, now).map((p) => ({ target: p.senderId, code: p.code, ts: p.ts, name: p.name, expiresAt: p.ts + PAIRING_TTL_MS }));
}

/** Copy the requirement without any value-bearing field and add `configured`. */
export function describeRequirement(req: ConnectorRequirement, configured: boolean | undefined): ChannelInfoFull["requirements"][number] {
  const out: ChannelInfoFull["requirements"][number] = { key: req.key, label: req.label, kind: req.kind };
  if (req.help) out.help = req.help;
  if (req.optional) out.optional = true;
  if (req.placeholder) out.placeholder = req.placeholder;
  if (configured !== undefined) out.configured = configured;
  return out;
}

export function buildChannelInfo(src: ChannelInfoSources): ChannelInfoFull {
  const { channel, status, store } = src;
  const now = src.now ?? Date.now();
  const requirements = (channel.requirements ?? []).map((req) => {
    let configured: boolean | undefined;
    try {
      configured = src.isConfigured(req);
    } catch {
      configured = undefined;
    }
    return describeRequirement(req, configured);
  });
  const entries = allowlistEntries(store, channel.id);
  const info: ChannelInfoFull = {
    id: channel.id,
    name: channel.name,
    capabilities: { ...channel.capabilities },
    requirements,
    status: { state: status.state, ...(status.detail ? { detail: status.detail } : {}), ...(status.missing?.length ? { missing: [...status.missing] } : {}) },
    state: status.state,
    running: src.running,
    host: src.host,
    allowlist: entries.map((e) => e.target),
    allowlistEntries: entries,
    pending: pendingEntries(store, channel.id, now),
  };
  if (status.detail) info.detail = status.detail;
  if (status.missing?.length) info.missing = [...status.missing];
  return info;
}
