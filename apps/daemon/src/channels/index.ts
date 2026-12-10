// Channels module (spec §9, host side). Owns every `Channel` instance — the
// package channels from @jarvis/connectors (telegram, discord, slack, imessage,
// sms, macos-notify) and the daemon's own (web, email, push) — starts the ready
// ones at boot, routes inbound text to the agent, delivers outbound messages with
// per-channel formatting, and exposes the pairing/setup operations the
// `/api/channels` routes and the Pulse engine call.
//
// Boot contract (mk2/boot.ts): startChannels() / stopChannels().
import type { Channel, ChannelCapabilities, ConnectorContext, ConnectorRequirement, ConnectorStatus, InboundMessage, JarvisEventInput, OutboundMessage } from "@jarvis/core";
import { createChannels, getAllowlist, allowlistKey, type SettingsStore } from "@jarvis/connectors";
import type { BroadcastResult, ChannelInfoFull, ChannelTestResult, ConfirmPairingResult } from "@jarvis/shared";
import { CHANNEL_PAIRING_GLOBAL_KIND } from "@jarvis/shared";
import { bus } from "../core/bus";
import { getSecretSafe, hostLog, makeConnectorContext, trackedSetInterval } from "../core/host";
import { setSecret } from "../secrets";
import { hub } from "../server/ws";
import { fanOut } from "./broadcast";
import { defaultCapabilities, normalizeCapabilities, PLAIN_CAPABILITIES } from "./capabilities";
import { CallChannel, CALL_CHANNEL_ID } from "./host/call";
import { EmailChannel, EMAIL_CHANNEL_ID } from "./host/email";
import { PushChannel } from "./host/push";
import { WebChannel } from "./host/web";
import { buildChannelInfo } from "./info";
import { addAllowlistWith, confirmPairingWith, PairingError, replaceAllowlistWith, revokePairingWith, type PairingNotice } from "./pairing-ops";
import { isEmailAddress, parseList, plainText, splitText, truncateText } from "./text";
import { handleInboundReply } from "./voice-reply";
import type { InboundHooks } from "../agent";
import { demoteToContact, IMESSAGE_CHANNEL_ID, isOwnerHandle, migrateIMessageAllowlist } from "../imessage/migrate";
import { getIMessageService, seenStore, startIMessageService, stopIMessageService } from "../imessage";
import * as repo from "../db/repo";

export { PairingError } from "./pairing-ops";
export { defaultCapabilities, WEB_CAPABILITIES, PLAIN_CAPABILITIES } from "./capabilities";
export { fanOut } from "./broadcast";
export { buildChannelInfo } from "./info";
export { WebChannel } from "./host/web";
export { EmailChannel } from "./host/email";
export { PushChannel } from "./host/push";
export { CallChannel } from "./host/call";

const SCOPE = "channels";
/** Re-check channels that were not ready at boot (a token pasted, Google connected…). */
const RECHECK_MS = 5 * 60_000;
const SETUP_REPLY = "JARVIS is online, but the agent runtime is not ready yet. Open the Control Center to finish setup.";
const HOST_CHANNEL_IDS: ReadonlySet<string> = new Set(["web", EMAIL_CHANNEL_ID, "push", CALL_CHANNEL_ID]);

/** Errors the routes map to HTTP statuses. */
export class ChannelError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ChannelError";
  }
}

interface Entry {
  channel: Channel;
  ctx: ConnectorContext;
  host: boolean;
  running: boolean;
  lastStatus: ConnectorStatus | null;
  /** Serialises start/stop/setup per channel. */
  lock: Promise<unknown>;
  /** Registered after boot by a Mac node (nodes/registry.ts); removed when the node leaves. */
  runtime?: boolean;
}

const entries = new Map<string, Entry>();
let registryBuilt = false;
let started = false;
let stopRecheck: (() => void) | null = null;
let agentModule: Promise<Record<string, unknown> | null> | null = null;

// ---------------------------------------------------------------------------
// pairing notices → WS + internal bus
// ---------------------------------------------------------------------------

function announcePairing(n: PairingNotice) {
  try {
    hub.global(CHANNEL_PAIRING_GLOBAL_KIND, { channel: n.channel, code: n.code, target: n.target, name: n.name, status: n.status, expiresAt: n.expiresAt });
  } catch (e) {
    hostLog(SCOPE, "warn", "ws pairing broadcast failed", { error: e });
  }
  try {
    bus.emit("channel_pairing", { channel: n.channel, code: n.code, target: n.target, status: n.status });
  } catch {
    /* bus never throws, but stay defensive */
  }
}

/** The package pairing helpers emit `channel.pairing_requested` / `channel.paired` via ctx.emit; mirror them. */
function mirrorPairingEvent(channelId: string, e: JarvisEventInput) {
  if (!e || typeof e.type !== "string") return;
  const d = (e.data ?? {}) as Record<string, unknown>;
  const target = typeof d.senderId === "string" ? d.senderId : typeof d.target === "string" ? d.target : "";
  if (!target) return;
  const channel = typeof d.channel === "string" ? d.channel : channelId;
  if (e.type === "channel.pairing_requested") {
    announcePairing({ channel, target, code: typeof d.code === "string" ? d.code : undefined, name: typeof d.name === "string" ? d.name : undefined, status: "pending", expiresAt: typeof d.expiresAt === "number" ? d.expiresAt : undefined });
  } else if (e.type === "channel.paired") {
    announcePairing({ channel, target, status: "confirmed" });
  }
}

/** ConnectorContext for one channel: `channel:<id>` scope + pairing-event mirroring. */
export function makeChannelContext(channelId: string): ConnectorContext {
  const base = makeConnectorContext(`channel:${channelId}`);
  return {
    ...base,
    emit: (e) => {
      try {
        mirrorPairingEvent(channelId, e);
      } catch (err) {
        hostLog(SCOPE, "debug", "pairing mirror failed", { error: err });
      }
      base.emit(e);
    },
  };
}

// ---------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------

function register(channel: Channel, host: boolean) {
  if (entries.has(channel.id)) {
    hostLog(SCOPE, "warn", `duplicate channel id "${channel.id}" ignored`);
    return;
  }
  entries.set(channel.id, { channel, ctx: makeChannelContext(channel.id), host, running: false, lastStatus: null, lock: Promise.resolve() });
}

function ensureRegistry() {
  if (registryBuilt) return;
  registryBuilt = true;
  register(new WebChannel(), true);
  register(new EmailChannel(), true);
  register(new PushChannel(), true);
  register(new CallChannel(), true);
  let pkg: Channel[] = [];
  try {
    pkg = createChannels();
  } catch (e) {
    hostLog(SCOPE, "error", "createChannels() from @jarvis/connectors failed", { error: e });
  }
  for (const ch of pkg) register(ch, false);
}

function entryOf(channelId: string): Entry {
  ensureRegistry();
  const e = entries.get(String(channelId ?? "").trim());
  if (!e) throw new ChannelError(404, `unknown channel "${channelId}"`);
  return e;
}

/** Run `fn` with the channel's lock held (start/stop/setup never interleave). */
function withLock<T>(entry: Entry, fn: () => Promise<T>): Promise<T> {
  const next = entry.lock.then(fn, fn);
  entry.lock = next.catch(() => {});
  return next;
}

async function statusOf(entry: Entry): Promise<ConnectorStatus> {
  try {
    const s = await entry.channel.status(entry.ctx);
    entry.lastStatus = s;
    return s;
  } catch (e) {
    const s: ConnectorStatus = { state: "error", detail: `status() failed: ${e instanceof Error ? e.message : String(e)}` };
    entry.lastStatus = s;
    return s;
  }
}

// ---------------------------------------------------------------------------
// inbound → agent
// ---------------------------------------------------------------------------

async function loadAgent(): Promise<Record<string, unknown> | null> {
  if (!agentModule) {
    agentModule = import("../agent")
      .then((m) => m as unknown as Record<string, unknown>)
      .catch((e) => {
        hostLog(SCOPE, "warn", "agent module not loadable; replying with setup text", { error: e });
        agentModule = null;
        return null;
      });
  }
  return agentModule;
}

/** Hand one inbound message to the agent and return its reply (never throws). */
export async function dispatchInbound(m: InboundMessage, hooks?: InboundHooks): Promise<string> {
  // Defence in depth: every path to the agent (channel handlers, the node registry's
  // fallback when a hub entry is not running) passes the iMessage authority gate.
  if (!mayCommandAgent(m.channel, m, { getSetting: <T,>(k: string, f: T) => repo.getSetting<T>(k, f) })) {
    hostLog(SCOPE, "debug", `${m.channel}: non-owner message kept away from the agent`);
    return "";
  }
  const mod = await loadAgent();
  const fn = mod?.handleInbound;
  if (typeof fn !== "function") return SETUP_REPLY;
  try {
    const call = fn as (msg: InboundMessage, hooks?: InboundHooks) => Promise<unknown>;
    // hooks only when given, so single-argument callers see exactly today's call
    const reply = await (hooks ? call(m, hooks) : call(m));
    return typeof reply === "string" ? reply : "";
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    hostLog(SCOPE, "error", `handleInbound failed for ${m.channel}`, { error: message });
    return `Something went wrong while handling that: ${message}`;
  }
}

/**
 * Command authority gate. On iMessage only the owner's own handles may reach the
 * tool-running agent; every other sender (even one still on an old allowlist) is a
 * contact, handled exclusively by the ProxyResponder through the raw hook.
 */
/** iMessage channel ids: the hub's own ("imessage") and Mac-node proxies ("imessage__<node>"). */
export function isIMessageChannelId(channelId: string | undefined): boolean {
  const id = String(channelId ?? "");
  return id === IMESSAGE_CHANNEL_ID || id.startsWith(`${IMESSAGE_CHANNEL_ID}__`);
}

export function mayCommandAgent(channelId: string, m: InboundMessage, store: Pick<SettingsStore, "getSetting">): boolean {
  if (!isIMessageChannelId(channelId) && !isIMessageChannelId(m.channel)) return true;
  if ((m.raw as { isGroup?: boolean } | undefined)?.isGroup) return false; // commands come from the owner's 1:1 thread only
  return isOwnerHandle(store, m.senderId);
}

/** Give an iMessage channel the persistent seen store and the ProxyResponder hook (duck-typed: node proxies may lack them). */
function wireIMessage(entry: Entry): void {
  if (entry.channel.id !== IMESSAGE_CHANNEL_ID) return;
  const ch = entry.channel as unknown as { setRawInboundHook?: (fn: (m: InboundMessage) => Promise<void>) => void; setSeenStore?: (s: unknown) => void };
  try {
    ch.setSeenStore?.(seenStore());
    // background: the draft runs off the poll loop so a burst from one thread coalesces into one draft.
    ch.setRawInboundHook?.((m) => getIMessageService().responder.onInbound(m as Parameters<ReturnType<typeof getIMessageService>["responder"]["onInbound"]>[0], { background: true }));
  } catch (e) {
    hostLog(SCOPE, "warn", "could not wire the iMessage responder", { error: e });
  }
}

function inboundHandlerFor(entry: Entry): (m: InboundMessage) => Promise<void> | void {
  // The returned promise settles (never rejects) once the reply is out, so channels can hold an in-progress indicator until then.
  return (m) => {
    const msg: InboundMessage = { ...m, channel: m.channel || entry.channel.id };
    if (!mayCommandAgent(entry.channel.id, msg, entry.ctx)) {
      hostLog(SCOPE, "debug", `${entry.channel.id}: non-owner message kept away from the agent (proxy responder handles it)`);
      return;
    }
    // Spoken Telegram notes take the fast voice turn (acknowledgement + latency trace); everything else is unchanged.
    return handleInboundReply(entry.channel.id, msg, {
      dispatch: dispatchInbound,
      send: (out) => sendToChannel(entry.channel.id, msg.senderId, out),
      getSetting: entry.ctx.getSetting,
      log: (level, m, extra) => hostLog(SCOPE, level, m, extra),
    });
  };
}

// ---------------------------------------------------------------------------
// lifecycle
// ---------------------------------------------------------------------------

async function startEntry(entry: Entry): Promise<ConnectorStatus> {
  const status = await statusOf(entry);
  if (entry.running) return status;
  if (status.state !== "ready") {
    // Package channels can still send (notify-only) once configured; remember the ctx.
    const attach = (entry.channel as unknown as { attach?: (ctx: ConnectorContext) => void }).attach;
    if (typeof attach === "function") {
      try {
        attach.call(entry.channel, entry.ctx);
      } catch {
        /* optional */
      }
    }
    return status;
  }
  wireIMessage(entry);
  try {
    await entry.channel.start(entry.ctx, inboundHandlerFor(entry));
    entry.running = true;
    hostLog(SCOPE, "info", `channel ${entry.channel.id} started`);
  } catch (e) {
    const detail = `start failed: ${e instanceof Error ? e.message : String(e)}`;
    entry.lastStatus = { state: "error", detail };
    hostLog(SCOPE, "error", `channel ${entry.channel.id} ${detail}`);
  }
  return entry.lastStatus ?? status;
}

async function stopEntry(entry: Entry): Promise<void> {
  if (!entry.running) return;
  entry.running = false;
  try {
    await entry.channel.stop();
    hostLog(SCOPE, "info", `channel ${entry.channel.id} stopped`);
  } catch (e) {
    hostLog(SCOPE, "warn", `channel ${entry.channel.id} stop failed`, { error: e });
  }
}

async function restartEntry(entry: Entry): Promise<ConnectorStatus> {
  await stopEntry(entry);
  return startEntry(entry);
}

async function recheckIdle() {
  for (const entry of entries.values()) {
    if (entry.running) continue;
    await withLock(entry, () => startEntry(entry));
  }
}

export async function startChannels(): Promise<void> {
  if (started) return;
  started = true;
  ensureRegistry();
  const im = entries.get(IMESSAGE_CHANNEL_ID);
  if (im) {
    try {
      migrateIMessageAllowlist(im.ctx, (msg, extra) => hostLog(SCOPE, "info", msg, extra));
    } catch (e) {
      hostLog(SCOPE, "error", "imessage allowlist migration failed", { error: e });
    }
  }
  try {
    startIMessageService();
  } catch (e) {
    hostLog(SCOPE, "error", "imessage service failed to start", { error: e });
  }
  await Promise.all([...entries.values()].map((entry) => withLock(entry, () => startEntry(entry))));
  const running = [...entries.values()].filter((e) => e.running).map((e) => e.channel.id);
  hostLog(SCOPE, "info", `channels ready: ${running.join(", ") || "none"}`);
  stopRecheck?.();
  stopRecheck = trackedSetInterval(SCOPE, () => void recheckIdle(), RECHECK_MS);
}

export async function stopChannels(): Promise<void> {
  stopRecheck?.();
  stopRecheck = null;
  await Promise.all([...entries.values()].map((entry) => withLock(entry, () => stopEntry(entry))));
  stopIMessageService();
  started = false;
}

// ---------------------------------------------------------------------------
// public API
// ---------------------------------------------------------------------------

export function getChannel(id: string): Channel | undefined {
  ensureRegistry();
  return entries.get(String(id ?? "").trim())?.channel;
}

export function listChannels(): Channel[] {
  ensureRegistry();
  return [...entries.values()].map((e) => e.channel);
}

export function isChannelRunning(id: string): boolean {
  ensureRegistry();
  return entries.get(id)?.running === true;
}

export function getChannelCapabilities(id: string): ChannelCapabilities {
  const ch = getChannel(id);
  if (ch) return normalizeCapabilities(ch.capabilities, defaultCapabilities(id));
  return defaultCapabilities(id);
}

/**
 * Deliver one message on a channel. Long text is split for chat channels and
 * truncated for notify-only ones; markdown is flattened where unsupported.
 * Throws when the channel is unknown or cannot deliver.
 */
export async function sendToChannel(channelId: string, target: string | undefined, msg: OutboundMessage): Promise<void> {
  const entry = entryOf(channelId);
  if (!entry.running) {
    const status = await withLock(entry, () => startEntry(entry));
    if (!entry.running) throw new ChannelError(409, `channel "${entry.channel.id}" is not running: ${status.detail ?? status.state}`);
  }
  const caps = normalizeCapabilities(entry.channel.capabilities, PLAIN_CAPABILITIES);
  const text = caps.markdown === "none" ? plainText(msg.text ?? "") : String(msg.text ?? "");
  const images = caps.images ? msg.images : undefined;
  if (text.length <= caps.maxLength) {
    await entry.channel.send(target, { ...msg, text, images });
    return;
  }
  if (!caps.inbound) {
    await entry.channel.send(target, { ...msg, text: truncateText(text, caps.maxLength), images });
    return;
  }
  const parts = splitText(text, caps.maxLength);
  for (let i = 0; i < parts.length; i++) {
    const last = i === parts.length - 1;
    // One voice note per reply: it rides on the first part (images on the last).
    await entry.channel.send(target, { ...msg, text: parts[i]!, images: last ? images : undefined, voice: i === 0 ? msg.voice : undefined });
  }
}

/** Fan a message out to several channels (default: every running channel). Never throws. */
export async function broadcast(msg: OutboundMessage, opts: { channels?: string[]; timeoutMs?: number } = {}): Promise<BroadcastResult> {
  ensureRegistry();
  const ids = opts.channels?.length ? opts.channels : [...entries.values()].filter((e) => e.running).map((e) => e.channel.id);
  return fanOut(ids, (id) => sendToChannel(id, undefined, msg), { timeoutMs: opts.timeoutMs });
}

// ---------------------------------------------------------------------------
// info / setup / pairing / test
// ---------------------------------------------------------------------------

function isRequirementConfigured(entry: Entry, req: ConnectorRequirement): boolean | undefined {
  switch (req.kind) {
    case "secret": {
      if (getSecretSafe(req.key)) return true;
      const v = entry.ctx.getSetting<unknown>(req.key, null);
      return typeof v === "string" && v.trim().length > 0;
    }
    case "setting": {
      const v = entry.ctx.getSetting<unknown>(req.key, null);
      if (Array.isArray(v)) return v.length > 0;
      return v !== null && v !== undefined && String(v).trim().length > 0;
    }
    case "oauth":
      if (entry.channel.id === EMAIL_CHANNEL_ID) return entry.lastStatus ? entry.lastStatus.state === "ready" || !(entry.lastStatus.missing ?? []).includes(req.key) : undefined;
      return undefined;
    default:
      return undefined;
  }
}

async function infoFor(entry: Entry): Promise<ChannelInfoFull> {
  const status = await statusOf(entry);
  return buildChannelInfo({
    channel: entry.channel,
    status,
    running: entry.running,
    host: entry.host,
    store: entry.ctx,
    isConfigured: (req) => isRequirementConfigured(entry, req),
  });
}

export async function getChannelInfo(channelId: string): Promise<ChannelInfoFull> {
  return infoFor(entryOf(channelId));
}

/** Every channel row for `GET /api/channels` (host channels first, then package channels). */
export async function listChannelInfo(): Promise<ChannelInfoFull[]> {
  ensureRegistry();
  const rows = await Promise.all([...entries.values()].map((e) => infoFor(e)));
  return rows.sort((a, b) => Number(b.host) - Number(a.host) || a.name.localeCompare(b.name));
}

function storeOf(entry: Entry): SettingsStore {
  return entry.ctx;
}

/** Confirm a 6-digit code shown for a pending sender; allowlists them. */
export function confirmPairing(channelId: string, code: string, label?: string): ConfirmPairingResult {
  const entry = entryOf(channelId);
  try {
    // The package emits `channel.paired` through the channel ctx (mirrored to WS/bus) — no extra notify.
    const res = confirmPairingWith(storeOf(entry), entry.channel.id, code, undefined, Date.now(), label);
    // iMessage: pairing makes a non-owner a known contact (policy draft), never a commander.
    if (entry.channel.id === IMESSAGE_CHANNEL_ID) demoteToContact(storeOf(entry), res.target, res.name);
    return res;
  } catch (e) {
    if (e instanceof PairingError) throw new ChannelError(e.status, e.message);
    throw e;
  }
}

/** Remove a paired target (or drop its pending request). */
export function revokePairing(channelId: string, target: string): { ok: true; target: string } {
  const entry = entryOf(channelId);
  try {
    return revokePairingWith(storeOf(entry), entry.channel.id, normalizeTarget(entry, target), announcePairing);
  } catch (e) {
    if (e instanceof PairingError) throw new ChannelError(e.status, e.message);
    throw e;
  }
}

/** Allowlist a target without a code (the owner's own number/address). */
export function addAllowlistEntry(channelId: string, target: string, name?: string): { ok: true; target: string; added: boolean } {
  const entry = entryOf(channelId);
  const t = normalizeTarget(entry, target);
  if (entry.channel.id === EMAIL_CHANNEL_ID && !isEmailAddress(t)) throw new ChannelError(400, `"${target}" is not an e-mail address`);
  try {
    const res = addAllowlistWith(storeOf(entry), entry.channel.id, t, name, announcePairing);
    if (entry.channel.id === IMESSAGE_CHANNEL_ID) demoteToContact(storeOf(entry), res.target, name);
    return res;
  } catch (e) {
    if (e instanceof PairingError) throw new ChannelError(e.status, e.message);
    throw e;
  }
}

function normalizeTarget(entry: Entry, target: string): string {
  const t = String(target ?? "").trim();
  return entry.channel.id === EMAIL_CHANNEL_ID ? t.toLowerCase() : t;
}

/**
 * Store requirement values (secrets → encrypted secret store, settings → settings;
 * '' / null clears) and restart the channel. Unknown keys are rejected (400).
 */
export async function setupChannel(channelId: string, values: Record<string, string | number | boolean | null>): Promise<ChannelInfoFull> {
  const entry = entryOf(channelId);
  const reqs = new Map(entry.channel.requirements.map((r) => [r.key, r] as const));
  const allowKey = allowlistKey(entry.channel.id);
  if (!values || typeof values !== "object" || Array.isArray(values)) throw new ChannelError(400, "values must be an object");
  for (const key of Object.keys(values)) {
    if (!reqs.has(key) && key !== allowKey) throw new ChannelError(400, `"${key}" is not a requirement of channel ${entry.channel.id}`);
  }
  return withLock(entry, async () => {
    for (const [key, raw] of Object.entries(values)) {
      const str = raw === null || raw === undefined ? "" : String(raw).trim();
      if (key === allowKey) {
        const targets = parseList(raw).map((t) => normalizeTarget(entry, t));
        if (entry.channel.id === EMAIL_CHANNEL_ID) {
          const bad = targets.find((t) => !isEmailAddress(t));
          if (bad) throw new ChannelError(400, `"${bad}" is not an e-mail address`);
        }
        replaceAllowlistWith(storeOf(entry), entry.channel.id, targets, announcePairing);
        continue;
      }
      const req = reqs.get(key)!;
      switch (req.kind) {
        case "secret":
          setSecret(key, str); // '' clears (getSecretSafe treats empty as unset)
          hostLog(SCOPE, "info", `${entry.channel.id}: secret ${str ? "stored" : "cleared"}`, { key });
          break;
        case "setting":
          entry.ctx.setSetting(key, str === "" ? null : typeof raw === "boolean" || typeof raw === "number" ? raw : str);
          break;
        case "oauth":
          throw new ChannelError(400, `"${key}" is granted through its OAuth flow, not by pasting a value`);
        default:
          throw new ChannelError(400, `"${key}" (${req.kind}) cannot be set here`);
      }
    }
    await restartEntry(entry);
    return infoFor(entry);
  });
}

/** Send a test message to the owner's default target (or `target`). Reports instead of throwing. */
export async function testChannel(channelId: string, text?: string, target?: string): Promise<ChannelTestResult> {
  const entry = entryOf(channelId);
  const t0 = Date.now();
  const body = (text ?? "").trim() || `JARVIS test message — the ${entry.channel.name} channel is working.`;
  try {
    await sendToChannel(entry.channel.id, target && target.trim() ? normalizeTarget(entry, target) : undefined, { text: body, urgency: "low" });
    const where = target?.trim() ? "the given target" : entry.channel.allowlist?.().length ? "the first paired target" : "the default target";
    return { ok: true, detail: `Sent to ${where} via ${entry.channel.name}.`, durationMs: Date.now() - t0 };
  } catch (e) {
    return { ok: false, detail: e instanceof Error ? e.message : String(e), durationMs: Date.now() - t0 };
  }
}

/** Allowlisted targets of a channel (empty for notify-only channels). */
export function channelAllowlist(channelId: string): string[] {
  const entry = entryOf(channelId);
  return getAllowlist(entry.ctx, entry.channel.id);
}

// ---------------------------------------------------------------------------
// runtime channels (hub ⇄ Mac node proxies — nodes/registry.ts)
// ---------------------------------------------------------------------------

/** Package/host entries a runtime channel took the place of (same id); restored on unregister. */
const shadowed = new Map<string, Entry>();

/**
 * Register a channel after boot (a node's proxied iMessage, say) and start it.
 * An existing channel with the same id — e.g. the hub's own, non-running
 * `imessage` on Linux — is stopped and shadowed until the runtime channel leaves.
 */
export async function registerRuntimeChannel(channel: Channel): Promise<ConnectorStatus> {
  ensureRegistry();
  const existing = entries.get(channel.id);
  if (existing) {
    await withLock(existing, () => stopEntry(existing));
    entries.delete(channel.id);
    if (!existing.runtime) shadowed.set(channel.id, existing);
  }
  register(channel, false);
  const entry = entries.get(channel.id)!;
  entry.runtime = true;
  if (!started) return statusOf(entry);
  return withLock(entry, () => startEntry(entry));
}

/** Stop + forget a runtime channel; a shadowed hub channel of the same id comes back (stopped). */
export async function unregisterRuntimeChannel(id: string): Promise<boolean> {
  const entry = entries.get(id);
  if (!entry?.runtime) return false;
  await withLock(entry, () => stopEntry(entry));
  entries.delete(id);
  const prev = shadowed.get(id);
  if (prev) {
    shadowed.delete(id);
    prev.running = false;
    entries.set(id, prev);
  }
  return true;
}

export function isRuntimeChannel(id: string): boolean {
  return entries.get(id)?.runtime === true;
}

/** Test hook: forget every channel instance (next call rebuilds the registry). */
export async function __resetChannelsForTests(): Promise<void> {
  await stopChannels();
  entries.clear();
  shadowed.clear();
  registryBuilt = false;
  agentModule = null;
}

/** Test hook: register an extra channel (or replace one) before start. */
export function __registerChannelForTests(channel: Channel, host = true): void {
  ensureRegistry();
  entries.delete(channel.id);
  register(channel, host);
}
