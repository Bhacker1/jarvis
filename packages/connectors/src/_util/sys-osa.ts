// AppleScript / JXA helpers shared by the Apple-app connectors.
//
//   asString(s)          — quote + escape a JS string as an AppleScript string literal
//   escapeAppleScript(s) — the escaping only (no quotes)
//   asList(items)        — AppleScript list literal of strings
//   runOsa(script, opts) — osascript with timeout + stderr capture; classifies the
//                          common permission / app errors into actionable messages
//   appInstalled(name)   — find the .app bundle in the standard locations
//   osascriptWorks()     — cheap self-test (System Events responds)
//
// macOS Automation: the first time the daemon targets an app, macOS prompts the
// user ("JARVIS wants to control Messages"). If they deny, osascript fails with
// error -1743 "Not authorized to send Apple events". We surface exactly that.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { runCmd, type RunCmdResult } from "./sys-exec";

/** Escape the inside of an AppleScript string literal (backslash and double quote). */
export function escapeAppleScript(s: string): string {
  // AppleScript string literals only recognise \\ and \" (plus \n, \r, \t which
  // we leave as the real characters — literal newlines inside "" are legal).
  return String(s ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/** A complete AppleScript string literal, e.g. asString('say "hi"') → "say \"hi\"". */
export function asString(s: string): string {
  const str = String(s ?? "");
  // Defence in depth: never emit typographic double quotes inside a literal (some
  // AppleScript versions treat “ ” as string delimiters). Splice them in by code
  // point instead; the parenthesised concatenation is valid wherever a literal is.
  if (!/[\u201C\u201D]/.test(str)) return `"${escapeAppleScript(str)}"`;
  const parts = str.split(/([\u201C\u201D])/).map((p) => (p === "\u201C" ? "(character id 8220)" : p === "\u201D" ? "(character id 8221)" : `"${escapeAppleScript(p)}"`));
  return `(${parts.join(" & ")})`;
}

/** AppleScript list literal of string items: {"a", "b"}. */
export function asList(items: readonly string[]): string {
  return `{${items.map(asString).join(", ")}}`;
}

/** Quote a JS string as a JavaScript (JXA) string literal. */
export function jsString(s: string): string {
  return JSON.stringify(String(s ?? ""));
}

/** AppleScript `date` expression for a JS Date (locale-independent construction). */
export function asDate(d: Date): string {
  // Build via `current date` + setters so we never depend on the user's date format.
  const y = d.getFullYear();
  const mo = d.getMonth() + 1;
  const da = d.getDate();
  const secs = d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
  return `(my __mkdate(${y}, ${mo}, ${da}, ${secs}))`;
}

/** Handler to paste at the end of a script that uses asDate(). */
export const AS_MKDATE_HANDLER = `
on __mkdate(y, m, d, secs)
  set theDate to current date
  set day of theDate to 1
  set year of theDate to y
  set month of theDate to m
  set day of theDate to d
  set time of theDate to secs
  return theDate
end __mkdate`;

export type OsaLanguage = "AppleScript" | "JavaScript";

export interface RunOsaOptions {
  language?: OsaLanguage;
  /** Default 20s; Apple apps can be slow to launch. */
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Human app name for better error messages. */
  app?: string;
}

export type OsaErrorKind =
  | "not_authorized" // -1743 Automation permission denied
  | "app_not_found" // -600 / -10814 / "Can't get application"
  | "user_cancelled" // -128
  | "timeout"
  | "js_from_apple_events_disabled" // Safari: Allow JavaScript from Apple Events off
  | "syntax"
  | "unknown";

export interface OsaResult {
  ok: boolean;
  /** stdout with the trailing newline removed. */
  output: string;
  stderr: string;
  errorKind?: OsaErrorKind;
  /** Actionable one-line explanation when !ok. */
  error?: string;
  raw: RunCmdResult;
}

/** Map osascript stderr to an actionable explanation. Pure; exported for tests. */
export function classifyOsaError(stderr: string, opts: { app?: string; timedOut?: boolean } = {}): { kind: OsaErrorKind; message: string } {
  const app = opts.app ? `${opts.app}` : "the target app";
  const s = stderr ?? "";
  if (opts.timedOut) return { kind: "timeout", message: `osascript timed out talking to ${app}. The app may be showing a dialog or waiting for permission; check the Mac's screen.` };
  if (/-1743|Not authorized to send Apple events|not allowed assistive access|not permitted to send Apple events/i.test(s)) {
    return {
      kind: "not_authorized",
      message: `macOS denied Automation access to ${app} (error -1743). Open System Settings → Privacy & Security → Automation and allow the JARVIS daemon (or Terminal/bun) to control ${app}, then retry.`,
    };
  }
  if (/-1728.*JavaScript|Allow JavaScript from Apple Events|not allowed to run JavaScript|doesn't allow JavaScript|-10000.*JavaScript/i.test(s) || (/JavaScript/i.test(s) && /allow|permission|not enabled/i.test(s))) {
    return {
      kind: "js_from_apple_events_disabled",
      message: `Safari refused to run JavaScript from Apple Events. Enable it once: Safari → Settings → Advanced → tick "Show features for web developers", then Develop menu → "Allow JavaScript from Apple Events".`,
    };
  }
  if (/-600\b|Application isn't running|-10814|Can't get application|Unable to find application|-2700.*application|-1708/i.test(s)) {
    return { kind: "app_not_found", message: `${app} could not be reached (${firstStderrLine(s)}). Make sure it is installed and can be launched.` };
  }
  if (/-128\b|User canceled|User cancelled/i.test(s)) return { kind: "user_cancelled", message: `The user cancelled the action in ${app}.` };
  if (/syntax error|-2741|-2740|Expected .* but found/i.test(s)) return { kind: "syntax", message: `Script syntax error: ${firstStderrLine(s)}` };
  return { kind: "unknown", message: firstStderrLine(s) || "osascript failed without an error message" };
}

function firstStderrLine(s: string): string {
  const lines = (s ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  // osascript prefixes with "123:456: execution error:" — strip for readability.
  const l = lines[lines.length - 1] ?? "";
  return l.replace(/^\d+:\d+:\s*(execution|syntax) error:\s*/i, "").slice(0, 400);
}

/** Run a script via osascript (-l JavaScript for JXA). Never throws for script errors. */
export async function runOsa(script: string, opts: RunOsaOptions = {}): Promise<OsaResult> {
  const lang = opts.language ?? "AppleScript";
  const argv = ["osascript"];
  if (lang === "JavaScript") argv.push("-l", "JavaScript");
  // Pass the script on stdin: avoids ARG_MAX limits and quoting issues; "-" reads stdin.
  argv.push("-");
  let raw: RunCmdResult;
  try {
    raw = await runCmd(argv, { timeoutMs: opts.timeoutMs ?? 20_000, stdin: script, signal: opts.signal, maxBytes: 4 * 1024 * 1024 });
  } catch (e) {
    const msg = (e as Error).message;
    return { ok: false, output: "", stderr: msg, errorKind: "unknown", error: `osascript unavailable: ${msg}`, raw: { stdout: "", stderr: msg, exitCode: -1, signal: null, timedOut: false, truncated: false, durationMs: 0 } };
  }
  const output = raw.stdout.replace(/\r?\n$/, "");
  if (raw.timedOut || raw.exitCode !== 0) {
    const { kind, message } = classifyOsaError(raw.stderr, { app: opts.app, timedOut: raw.timedOut });
    return { ok: false, output, stderr: raw.stderr, errorKind: kind, error: message, raw };
  }
  return { ok: true, output, stderr: raw.stderr, raw };
}

/** Where macOS keeps first-party and user apps. */
const APP_DIRS = ["/System/Applications", "/System/Applications/Utilities", "/Applications", "/Applications/Utilities", "/System/Library/CoreServices", join(homedir(), "Applications")];

/** Return the .app bundle path for an app name (e.g. "Messages"), or null. */
export function appInstalled(name: string): string | null {
  const n = name.endsWith(".app") ? name : `${name}.app`;
  for (const d of APP_DIRS) {
    const p = join(d, n);
    if (existsSync(p)) return p;
  }
  return null;
}

/** Cheap self-test: System Events answers. */
export async function osascriptWorks(timeoutMs = 8000): Promise<{ ok: boolean; detail: string; durationMs: number }> {
  const t0 = Date.now();
  const r = await runOsa('tell application "System Events" to get name', { timeoutMs, app: "System Events" });
  return { ok: r.ok, detail: r.ok ? `osascript ok (${r.output})` : r.error ?? "osascript failed", durationMs: Date.now() - t0 };
}

/**
 * Split AppleScript's default list-to-text output. When a script returns a list,
 * osascript joins items with ", " — ambiguous if items contain commas. Prefer
 * having the script join with a control char and split here.
 */
export const OSA_SEP = "\u001f"; // ASCII unit separator
export const OSA_ROW = "\u001e"; // ASCII record separator

export function splitRows(output: string): string[][] {
  if (!output) return [];
  return output
    .split(OSA_ROW)
    .map((r) => r.replace(/^\n+|\n+$/g, ""))
    .filter((r) => r.length > 0)
    .map((r) => r.split(OSA_SEP));
}

/** AppleScript handlers: __join(list, sep), __sep(), __row(), __str(v) (safe text), __iso(date) (ISO 8601 local). */
export const AS_JOIN_HELPERS = `
on __join(theList, theSep)
  set oldTID to AppleScript's text item delimiters
  set AppleScript's text item delimiters to theSep
  set theText to theList as text
  set AppleScript's text item delimiters to oldTID
  return theText
end __join
on __sep()
  return (character id 31)
end __sep
on __row()
  return (character id 30)
end __row
on __str(v)
  try
    if v is missing value then return ""
    return v as text
  on error
    return ""
  end try
end __str
on __iso(d)
  try
    if d is missing value then return ""
    return (d as «class isot») as string
  on error
    return ""
  end try
end __iso`;
