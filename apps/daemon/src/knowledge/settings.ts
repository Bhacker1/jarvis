// Settings keys the knowledge module owns. Every read is guarded so a corrupt
// value falls back instead of throwing (same pattern as memory/settings.ts).
import os from "node:os";
import path from "node:path";
import * as repo from "../db/repo";
import { hostLog } from "../core/host";
import type { SourceIngestStats } from "./types";

export const KNOWLEDGE_SETTING_KEYS = {
  enabled: "knowledge.enabled",
  folders: "knowledge.folders",
  gmailDays: "knowledge.gmailDays",
  docMaxFiles: "knowledge.docMaxFiles",
  lastHourlyAt: "knowledge.lastHourlyAt",
  lastNightlyAt: "knowledge.lastNightlyAt",
  lastDreamAt: "knowledge.lastDreamAt",
  lastEntityExtractAt: "knowledge.lastEntityExtractAt",
  lastIngestPrefix: "knowledge.lastIngest.",
} as const;

export const DEFAULT_FOLDERS = ["~/Documents", "~/Desktop"];
export const DEFAULT_GMAIL_DAYS = 90;
export const DEFAULT_DOC_MAX_FILES = 500;

function readSetting<T>(key: string, fallback: T, guard: (v: unknown) => v is T): T {
  try {
    const v = repo.getSetting<unknown>(key, undefined);
    if (v === undefined || v === null) return fallback;
    return guard(v) ? v : fallback;
  } catch (e) {
    hostLog("knowledge", "warn", `getSetting(${key}) failed`, { error: e });
    return fallback;
  }
}

export function writeSetting(key: string, value: unknown): void {
  try {
    repo.setSetting(key, value);
  } catch (e) {
    hostLog("knowledge", "error", `setSetting(${key}) failed`, { error: e });
  }
}

const isFiniteNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStringArray = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
const isNullableNumber = (v: unknown): v is number | null => v === null || isFiniteNumber(v);

export const isKnowledgeEnabled = () => readSetting<boolean>(KNOWLEDGE_SETTING_KEYS.enabled, true, (v): v is boolean => typeof v === "boolean");

/** Expands a leading `~` to the home directory. */
export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

export function getKnowledgeFolders(): string[] {
  const raw = readSetting<string[]>(KNOWLEDGE_SETTING_KEYS.folders, DEFAULT_FOLDERS, isStringArray);
  return raw.map((p) => p.trim()).filter(Boolean).slice(0, 20);
}

export function getGmailDays(): number {
  const n = readSetting<number>(KNOWLEDGE_SETTING_KEYS.gmailDays, DEFAULT_GMAIL_DAYS, isFiniteNumber);
  return Math.min(Math.max(Math.floor(n), 1), 365);
}

export function getDocMaxFiles(): number {
  const n = readSetting<number>(KNOWLEDGE_SETTING_KEYS.docMaxFiles, DEFAULT_DOC_MAX_FILES, isFiniteNumber);
  return Math.min(Math.max(Math.floor(n), 1), 5000);
}

export function getLastIngest(source: string): SourceIngestStats | null {
  return readSetting<SourceIngestStats | null>(
    `${KNOWLEDGE_SETTING_KEYS.lastIngestPrefix}${source}`,
    null,
    (v): v is SourceIngestStats | null => v === null || (typeof v === "object" && v !== null && typeof (v as SourceIngestStats).finishedAt === "number"),
  );
}

export function setLastIngest(stats: SourceIngestStats): void {
  writeSetting(`${KNOWLEDGE_SETTING_KEYS.lastIngestPrefix}${stats.source}`, stats);
}

export const getLastHourlyAt = () => readSetting<number | null>(KNOWLEDGE_SETTING_KEYS.lastHourlyAt, null, isNullableNumber);
export const setLastHourlyAt = (at = Date.now()) => writeSetting(KNOWLEDGE_SETTING_KEYS.lastHourlyAt, at);
export const getLastNightlyAt = () => readSetting<number | null>(KNOWLEDGE_SETTING_KEYS.lastNightlyAt, null, isNullableNumber);
export const setLastNightlyAt = (at = Date.now()) => writeSetting(KNOWLEDGE_SETTING_KEYS.lastNightlyAt, at);
export const getLastDreamAt = () => readSetting<number | null>(KNOWLEDGE_SETTING_KEYS.lastDreamAt, null, isNullableNumber);
export const setLastDreamAt = (at = Date.now()) => writeSetting(KNOWLEDGE_SETTING_KEYS.lastDreamAt, at);
export const getLastEntityExtractAt = () => readSetting<number | null>(KNOWLEDGE_SETTING_KEYS.lastEntityExtractAt, null, isNullableNumber);
export const setLastEntityExtractAt = (at = Date.now()) => writeSetting(KNOWLEDGE_SETTING_KEYS.lastEntityExtractAt, at);
