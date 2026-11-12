// Typed iMessage settings with defaults. Everything is OFF / conservative by
// default: the kill switch is off, unknown people/groups/short codes are ignored
// and the default per-contact policy is "ignore".
import { handleKey } from "@jarvis/connectors";
import * as repo from "../db/repo";
import type { IMessagePolicy, IMessageVoice } from "./store";

export type IMessageReadBack = "always" | "ambiguous" | "never";

export interface IMessageQuietHours {
  /** "HH:MM" local; start === end disables the window. */
  start: string;
  end: string;
  timezone: string | null;
  /** Pulse snooze (epoch ms) honoured when falling back to the pulse quiet hours. */
  until: number | null;
  /** "imessage" when imessage.quietHours is set, else "pulse". */
  source: "imessage" | "pulse";
}

export interface IMessageSettings {
  enabled: boolean;
  defaultPolicy: IMessagePolicy;
  allowGroups: boolean;
  allowUnknown: boolean;
  allowShortCodes: boolean;
  quietHours: IMessageQuietHours;
  rate: { perContactPerHour: number; globalPerHour: number };
  /** Caps on responder model calls (drafts), sliding hour; over the cap the inbound is logged ignored. */
  modelCalls: { perContactPerHour: number; globalPerHour: number };
  minGapSec: number;
  contextMessages: number;
  styleProfile: string;
  readBack: IMessageReadBack;
  autoSendDelaySec: number;
  defaultVoice: IMessageVoice;
  /** The owner's own handles (channels.imessage.owner + imessage.ownerHandles), handleKey()-normalised.
   *  GET /api/imessage/settings shows the two sources separately (resolveOwnerHandleSources). */
  ownerHandles: string[];
}

/** Value type of every iMessage setting key. */
export interface IMessageSettingValues {
  "imessage.enabled": boolean;
  "imessage.defaultPolicy": IMessagePolicy;
  "imessage.allowGroups": boolean;
  "imessage.allowUnknown": boolean;
  "imessage.allowShortCodes": boolean;
  "imessage.quietHours": { start: string; end: string } | null;
  "imessage.rate.perContactPerHour": number;
  "imessage.rate.globalPerHour": number;
  "imessage.modelCalls.perContactPerHour": number;
  "imessage.modelCalls.globalPerHour": number;
  "imessage.minGapSec": number;
  "imessage.contextMessages": number;
  "imessage.styleProfile": string;
  "imessage.readBack": IMessageReadBack;
  "imessage.autoSendDelaySec": number;
  "imessage.defaultVoice": IMessageVoice;
  "imessage.ownerHandles": string[];
}

/** Setting keys and their defaults (the UI reads this). */
export const IMESSAGE_SETTING_DEFAULTS: Readonly<IMessageSettingValues> = {
  "imessage.enabled": false,
  "imessage.defaultPolicy": "ignore" as IMessagePolicy,
  "imessage.allowGroups": false,
  "imessage.allowUnknown": false,
  "imessage.allowShortCodes": false,
  /** null = use the Pulse quiet hours. Shape: { start: "HH:MM", end: "HH:MM" }. */
  "imessage.quietHours": null as { start: string; end: string } | null,
  "imessage.rate.perContactPerHour": 3,
  "imessage.rate.globalPerHour": 20,
  "imessage.modelCalls.perContactPerHour": 10,
  "imessage.modelCalls.globalPerHour": 60,
  "imessage.minGapSec": 60,
  "imessage.contextMessages": 20,
  "imessage.styleProfile": "",
  "imessage.readBack": "ambiguous" as IMessageReadBack,
  "imessage.autoSendDelaySec": 30,
  "imessage.defaultVoice": "owner" as IMessageVoice,
  /** Extra handles that are the owner (besides channels.imessage.owner). */
  "imessage.ownerHandles": [] as string[],
};

export type IMessageSettingKey = keyof IMessageSettingValues;

/** Pulse defaults (mirrors MK2_SETTING_DEFAULTS; not imported to keep this module light). */
const PULSE_QUIET_START = "23:00";
const PULSE_QUIET_END = "07:30";

type Getter = <T>(key: string, fallback: T) => T;

const HHMM = /^([01]?\d|2[0-3]):[0-5]\d$/;

function bool(v: unknown, d: boolean): boolean {
  return typeof v === "boolean" ? v : d;
}
function int(v: unknown, d: number, min: number, max: number): number {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.floor(n))) : d;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], d: T): T {
  return typeof v === "string" && (allowed as readonly string[]).includes(v) ? (v as T) : d;
}

/** Pure resolver over any getter (tests pass a Map-backed one). Invalid values fall back to defaults. */
export function resolveIMessageSettings(get: Getter): IMessageSettings {
  const d = IMESSAGE_SETTING_DEFAULTS;
  const g = <T,>(k: string, f: T): T => {
    const v = get<T | null>(k, null);
    return v === null || v === undefined ? f : (v as T);
  };
  const qh = g<unknown>("imessage.quietHours", null) as { start?: unknown; end?: unknown } | null;
  const tz = g<unknown>("timezone", null);
  const timezone = typeof tz === "string" && tz ? tz : null;
  let quietHours: IMessageQuietHours;
  if (qh && typeof qh === "object" && typeof qh.start === "string" && typeof qh.end === "string" && HHMM.test(qh.start) && HHMM.test(qh.end)) {
    quietHours = { start: qh.start, end: qh.end, timezone, until: null, source: "imessage" };
  } else {
    const ps = g<unknown>("pulse.quietStart", PULSE_QUIET_START);
    const pe = g<unknown>("pulse.quietEnd", PULSE_QUIET_END);
    const until = g<unknown>("pulse.quietUntil", null);
    quietHours = {
      start: typeof ps === "string" && HHMM.test(ps) ? ps : PULSE_QUIET_START,
      end: typeof pe === "string" && HHMM.test(pe) ? pe : PULSE_QUIET_END,
      timezone,
      until: typeof until === "number" && Number.isFinite(until) ? until : null,
      source: "pulse",
    };
  }
  const owners = new Set<string>();
  const owner = g<unknown>("channels.imessage.owner", null);
  if (typeof owner === "string" && handleKey(owner)) owners.add(handleKey(owner));
  const extra = g<unknown>("imessage.ownerHandles", []);
  if (Array.isArray(extra)) for (const h of extra) if (typeof h === "string" && handleKey(h)) owners.add(handleKey(h));
  return {
    enabled: bool(g("imessage.enabled", d["imessage.enabled"]), false),
    defaultPolicy: oneOf(g("imessage.defaultPolicy", d["imessage.defaultPolicy"]), ["auto", "draft", "ignore"] as const, "ignore"),
    allowGroups: bool(g("imessage.allowGroups", false), false),
    allowUnknown: bool(g("imessage.allowUnknown", false), false),
    allowShortCodes: bool(g("imessage.allowShortCodes", false), false),
    quietHours,
    rate: {
      perContactPerHour: int(g("imessage.rate.perContactPerHour", d["imessage.rate.perContactPerHour"]), 3, 0, 1000),
      globalPerHour: int(g("imessage.rate.globalPerHour", d["imessage.rate.globalPerHour"]), 20, 0, 10_000),
    },
    modelCalls: {
      perContactPerHour: int(g("imessage.modelCalls.perContactPerHour", d["imessage.modelCalls.perContactPerHour"]), 10, 0, 1000),
      globalPerHour: int(g("imessage.modelCalls.globalPerHour", d["imessage.modelCalls.globalPerHour"]), 60, 0, 10_000),
    },
    minGapSec: int(g("imessage.minGapSec", d["imessage.minGapSec"]), 60, 0, 86_400),
    contextMessages: int(g("imessage.contextMessages", d["imessage.contextMessages"]), 20, 0, 200),
    styleProfile: (() => {
      const v = g<unknown>("imessage.styleProfile", "");
      return typeof v === "string" ? v : "";
    })(),
    readBack: oneOf(g("imessage.readBack", d["imessage.readBack"]), ["always", "ambiguous", "never"] as const, "ambiguous"),
    autoSendDelaySec: int(g("imessage.autoSendDelaySec", d["imessage.autoSendDelaySec"]), 30, 0, 3600),
    defaultVoice: oneOf(g("imessage.defaultVoice", d["imessage.defaultVoice"]), ["owner", "jarvis"] as const, "owner"),
    ownerHandles: [...owners],
  };
}

/**
 * The two sources of owner handles, kept apart for the settings UI:
 * `ownerHandles` is the editable `imessage.ownerHandles` list (normalised), and
 * `pairedOwner` is the read-only `channels.imessage.owner` (set in Connectors).
 */
export function resolveOwnerHandleSources(get: Getter): { ownerHandles: string[]; pairedOwner: string | null } {
  let owner: unknown = null;
  let extra: unknown = [];
  try {
    owner = get<unknown>("channels.imessage.owner", null);
    extra = get<unknown>("imessage.ownerHandles", []);
  } catch {
    /* defaults */
  }
  const pairedOwner = typeof owner === "string" && handleKey(owner) ? handleKey(owner) : null;
  const list: string[] = [];
  if (Array.isArray(extra)) for (const h of extra) if (typeof h === "string" && handleKey(h) && !list.includes(handleKey(h))) list.push(handleKey(h));
  return { ownerHandles: list, pairedOwner };
}

/** Current settings from the settings table. */
export function getIMessageSettings(): IMessageSettings {
  return resolveIMessageSettings(<T,>(k: string, f: T) => {
    try {
      return repo.getSetting<T>(k, f);
    } catch {
      return f;
    }
  });
}

export function setIMessageSetting<K extends IMessageSettingKey>(key: K, value: IMessageSettingValues[K] | null): void {
  repo.setSetting(key, value);
}
