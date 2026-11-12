// Authority split for iMessage (security fix).
//
// Only the owner's own handles (channels.imessage.owner + imessage.ownerHandles)
// may command the agent over iMessage. Everyone else is a *contact*: known to
// Jarvis, answered (or not) by the ProxyResponder, never able to reach a tool.
//
// migrateIMessageAllowlist() runs once: every allowlisted iMessage handle that is
// not an owner handle becomes an imessage_contacts row (policy "draft") and is
// removed from the allowlist; owner handles are (re-)allowlisted so their commands
// keep flowing. It waits until at least one owner handle is configured, because
// without one it cannot tell the owner's own number from a friend's.
import { addToAllowlist, allowlistKey, getAllowlist, getNames, handleKey, type SettingsStore } from "@jarvis/connectors";
import { resolveIMessageSettings } from "./settings";
import { getContact, upsertContact } from "./store";

export const IMESSAGE_CHANNEL_ID = "imessage";
export const IMESSAGE_MIGRATION_KEY = "imessage.migration.allowlistToContacts";

export interface IMessageMigrationReport {
  status: "migrated" | "already_done" | "deferred_no_owner";
  /** Handles moved from the allowlist into imessage_contacts. */
  demoted: string[];
  /** Owner handles that stay (or were put) on the allowlist. */
  owners: string[];
}

export function ownerHandlesOf(store: Pick<SettingsStore, "getSetting">): string[] {
  return resolveIMessageSettings(<T,>(k: string, f: T) => store.getSetting<T>(k, f)).ownerHandles;
}

/** Is this sender one of the owner's handles (command authority)? */
export function isOwnerHandle(store: Pick<SettingsStore, "getSetting">, sender: string): boolean {
  const k = handleKey(sender);
  return Boolean(k) && ownerHandlesOf(store).includes(k);
}

/** Move one handle from command authority to a contact (policy "draft" unless a row exists). */
export function demoteToContact(store: SettingsStore, handle: string, name?: string | null): boolean {
  const k = handleKey(handle);
  if (!k || isOwnerHandle(store, k)) return false;
  if (!getContact(k)) upsertContact({ handle: k, displayName: name ?? null, policy: "draft" });
  else if (name && !getContact(k)!.displayName) upsertContact({ handle: k, displayName: name });
  const allow = getAllowlist(store, IMESSAGE_CHANNEL_ID);
  const next = allow.filter((x) => handleKey(x) !== k);
  if (next.length !== allow.length) store.setSetting(allowlistKey(IMESSAGE_CHANNEL_ID), next);
  return true;
}

export function migrateIMessageAllowlist(store: SettingsStore, log?: (msg: string, extra?: Record<string, unknown>) => void, now = Date.now()): IMessageMigrationReport {
  const owners = ownerHandlesOf(store);
  if (store.getSetting<unknown>(IMESSAGE_MIGRATION_KEY, null)) return { status: "already_done", demoted: [], owners };
  if (!owners.length) {
    log?.("imessage migration deferred: no owner handle configured (set channels.imessage.owner); non-owner senders have no command authority meanwhile");
    return { status: "deferred_no_owner", demoted: [], owners };
  }
  const names = getNames(store, IMESSAGE_CHANNEL_ID);
  const nameOf = (h: string) => Object.entries(names).find(([k]) => handleKey(k) === h)?.[1] ?? null;
  const demoted: string[] = [];
  for (const entry of getAllowlist(store, IMESSAGE_CHANNEL_ID)) {
    const k = handleKey(entry);
    if (!k || owners.includes(k)) continue;
    if (demoteToContact(store, k, nameOf(k))) demoted.push(k);
  }
  for (const o of owners) addToAllowlist(store, IMESSAGE_CHANNEL_ID, o);
  store.setSetting(IMESSAGE_MIGRATION_KEY, { at: now, demoted: demoted.length });
  log?.(`imessage migration: ${demoted.length} paired handle(s) moved to iMessage contacts (policy draft); ${owners.length} owner handle(s) keep command authority`, { demoted: demoted.length });
  return { status: "migrated", demoted, owners };
}
