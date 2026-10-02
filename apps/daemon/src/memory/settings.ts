// Typed accessors for the settings keys the memory module owns (MK2-SPEC §6)
// plus the two agent keys it reads. Every read is guarded so a corrupt or
// legacy value of the wrong type falls back instead of throwing.
import {
  MEMORY_LAST_EXTRACTED_SETTING,
  MEMORY_NEW_SINCE_PROFILE_SETTING,
  MEMORY_PROFILE_GENERATED_BY_SETTING,
  MEMORY_PROFILE_NOTES_SETTING,
  MEMORY_PROFILE_SETTING,
  MEMORY_PROFILE_UPDATED_SETTING,
} from "@jarvis/shared";
import * as repo from "../db/repo";
import { hostLog } from "../core/host";

/** Mirrors MK2_SETTING_DEFAULTS["agent.fastModel"] without importing the settings route
 *  (that module pulls in the secrets store, which writes a key file at import time). */
export const DEFAULT_FAST_MODEL = "claude-haiku-4-5";
/** Hard cap on the appended profile notes (oldest lines are dropped first). */
export const PROFILE_NOTES_MAX_CHARS = 4000;

export const MEMORY_SETTING_KEYS = {
  profile: MEMORY_PROFILE_SETTING,
  profileUpdatedAt: MEMORY_PROFILE_UPDATED_SETTING,
  profileGeneratedBy: MEMORY_PROFILE_GENERATED_BY_SETTING,
  newSinceProfile: MEMORY_NEW_SINCE_PROFILE_SETTING,
  profileNotes: MEMORY_PROFILE_NOTES_SETTING,
  lastExtractedAt: MEMORY_LAST_EXTRACTED_SETTING,
  lastNightlyAt: "memory.lastNightlyAt",
  profileLastAttemptAt: "memory.profileLastAttemptAt",
  profileFailures: "memory.profileFailures",
} as const;

function readSetting<T>(key: string, fallback: T, guard: (v: unknown) => v is T): T {
  try {
    const v = repo.getSetting<unknown>(key, undefined);
    if (v === undefined || v === null) return fallback;
    return guard(v) ? v : fallback;
  } catch (e) {
    hostLog("memory", "warn", `getSetting(${key}) failed`, { error: e });
    return fallback;
  }
}

const isString = (v: unknown): v is string => typeof v === "string";
const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

export function writeSetting(key: string, value: unknown): void {
  try {
    repo.setSetting(key, value);
  } catch (e) {
    hostLog("memory", "error", `setSetting(${key}) failed`, { error: e });
  }
}

export function getFastModel(): string {
  const m = readSetting<string>("agent.fastModel", DEFAULT_FAST_MODEL, isString).trim();
  return m.length > 0 ? m : DEFAULT_FAST_MODEL;
}

export function getTimezone(): string {
  const tz = readSetting<string>("timezone", "", isString).trim();
  if (tz) {
    try {
      Intl.DateTimeFormat(undefined, { timeZone: tz });
      return tz;
    } catch {
      /* fall through to the system zone */
    }
  }
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

export function getProfileText(): string {
  return readSetting<string>(MEMORY_SETTING_KEYS.profile, "", isString);
}

export function getProfileUpdatedAt(): number | null {
  const v = readSetting<number | null>(MEMORY_SETTING_KEYS.profileUpdatedAt, null, (x): x is number | null => x === null || isFiniteNumber(x));
  return v;
}

export function getProfileGeneratedBy(): "model" | "fallback" | "user" | null {
  const v = readSetting<string>(MEMORY_SETTING_KEYS.profileGeneratedBy, "", isString);
  return v === "model" || v === "fallback" || v === "user" ? v : null;
}

export function setProfile(text: string, generatedBy: "model" | "fallback" | "user", at = Date.now()): void {
  writeSetting(MEMORY_SETTING_KEYS.profile, text);
  writeSetting(MEMORY_SETTING_KEYS.profileUpdatedAt, at);
  writeSetting(MEMORY_SETTING_KEYS.profileGeneratedBy, generatedBy);
  writeSetting(MEMORY_SETTING_KEYS.newSinceProfile, 0);
}

export function getNewSinceProfile(): number {
  return Math.max(0, Math.floor(readSetting<number>(MEMORY_SETTING_KEYS.newSinceProfile, 0, isFiniteNumber)));
}

export function bumpNewSinceProfile(by = 1): number {
  const next = getNewSinceProfile() + Math.max(0, Math.floor(by));
  writeSetting(MEMORY_SETTING_KEYS.newSinceProfile, next);
  return next;
}

export function getProfileNotes(): string {
  return readSetting<string>(MEMORY_SETTING_KEYS.profileNotes, "", isString);
}

/** Appends one dated line to the profile notes, trimming the oldest lines past the cap. */
export function appendProfileNote(note: string, at = Date.now()): string {
  const line = `- [${new Date(at).toISOString().slice(0, 10)}] ${note.replace(/\s+/g, " ").trim()}`;
  const lines = getProfileNotes().split("\n").filter((l) => l.trim().length > 0);
  lines.push(line);
  let joined = lines.join("\n");
  while (joined.length > PROFILE_NOTES_MAX_CHARS && lines.length > 1) {
    lines.shift();
    joined = lines.join("\n");
  }
  if (joined.length > PROFILE_NOTES_MAX_CHARS) joined = joined.slice(joined.length - PROFILE_NOTES_MAX_CHARS);
  writeSetting(MEMORY_SETTING_KEYS.profileNotes, joined);
  return joined;
}

export function getLastExtractedAt(): number | null {
  return readSetting<number | null>(MEMORY_SETTING_KEYS.lastExtractedAt, null, (x): x is number | null => x === null || isFiniteNumber(x));
}

export function setLastExtractedAt(at = Date.now()): void {
  writeSetting(MEMORY_SETTING_KEYS.lastExtractedAt, at);
}

export function getLastNightlyAt(): number | null {
  return readSetting<number | null>(MEMORY_SETTING_KEYS.lastNightlyAt, null, (x): x is number | null => x === null || isFiniteNumber(x));
}

export function setLastNightlyAt(at = Date.now()): void {
  writeSetting(MEMORY_SETTING_KEYS.lastNightlyAt, at);
}

/** Consecutive failed/empty automatic profile regenerations (reset on success). */
export function getProfileFailures(): number {
  return Math.max(0, Math.floor(readSetting<number>(MEMORY_SETTING_KEYS.profileFailures, 0, isFiniteNumber)));
}

export function getProfileLastAttemptAt(): number | null {
  return readSetting<number | null>(MEMORY_SETTING_KEYS.profileLastAttemptAt, null, (x): x is number | null => x === null || isFiniteNumber(x));
}

/** Records the outcome of a regeneration attempt for the backoff in `profileIsDue`. */
export function recordProfileAttempt(ok: boolean, at = Date.now()): void {
  writeSetting(MEMORY_SETTING_KEYS.profileLastAttemptAt, at);
  writeSetting(MEMORY_SETTING_KEYS.profileFailures, ok ? 0 : getProfileFailures() + 1);
}
