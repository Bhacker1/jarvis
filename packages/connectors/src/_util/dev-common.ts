// Shared helpers for the dev / home / media / mcp connector groups.
//
// Thin layer over the system (`sys-exec`, `sys-result`) and web (`web-fetch`)
// helpers so these connectors depend on ONE module, plus a few small utilities
// they all need: binary-presence status, JSON parsing of CLI output, list caps,
// settings/secrets lookups that explain exactly what is missing.
//
// Nothing here logs; callers decide what is safe to log (never secrets).
import type { ConnectorContext, ConnectorRequirement, ConnectorStatus, SelfTestResult, ToolContext } from "@jarvis/core";

export { runCmd, which, capText, describeRun, baseEnv, MODEL_TEXT_CAP, SpawnError } from "./sys-exec";
export type { RunCmdOptions, RunCmdResult } from "./sys-exec";
export { defineTool, textResult, jsonResult, errorResult, errMessage, firstLine } from "./sys-result";
export { webFetch, fetchJson, fetchText, WebFetchError, hostOf, isHttpUrl } from "./web-fetch";
export type { WebFetchOptions, WebFetchResponse } from "./web-fetch";

import { readFileSync, statSync } from "node:fs";
import { runCmd as runCmdRaw, which, type RunCmdOptions as RunCmdOptionsRaw, type RunCmdResult as RunCmdResultRaw } from "./sys-exec";
import { WebFetchError } from "./web-fetch";

/**
 * runCmd with a HARD deadline. `sys-exec.runCmd` SIGKILLs the child on timeout
 * but then waits for stdout/stderr to close — if the child was a shell wrapper
 * whose grandchild inherited the pipes (e.g. /usr/local/bin/tailscale is
 * `#!/bin/sh` → Tailscale.app CLI), the pipe stays open and runCmd never
 * resolves. This races it against `timeoutMs + grace` and returns a synthetic
 * timed-out result instead of hanging the connector forever.
 */
export async function runCmdDeadline(argv: readonly string[], opts: RunCmdOptionsRaw = {}, graceMs = 1500): Promise<RunCmdResultRaw> {
  const timeoutMs = Math.max(100, opts.timeoutMs ?? 30_000);
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<RunCmdResultRaw>((resolve) => {
    timer = setTimeout(
      () =>
        resolve({
          stdout: "",
          stderr: `[deadline] "${argv[0]}" did not finish within ${Math.round(timeoutMs / 1000)} s (a child process may still hold the output pipe)`,
          exitCode: -1,
          signal: "SIGKILL",
          timedOut: true,
          truncated: false,
          durationMs: Date.now() - started,
        }),
      timeoutMs + graceMs,
    );
  });
  try {
    return await Promise.race([runCmdRaw(argv, { ...opts, timeoutMs }), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * If `path` is a tiny `#!/bin/sh` wrapper of the form `/abs/path/to/bin "$@"`,
 * return the wrapped absolute path so signals reach the real process; else `path`.
 */
export function resolveShellWrapper(path: string | null): string | null {
  if (!path) return null;
  try {
    const st = statSync(path);
    if (!st.isFile() || st.size > 512) return path;
    const text = readFileSync(path, "utf8");
    if (!/^#!\s*\/bin\/(ba|z)?sh\b/.test(text)) return path;
    const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"));
    if (lines.length !== 1) return path;
    const m = /^(?:exec\s+)?"?(\/[^"\s]+)"?\s+"\$@"\s*$/.exec(lines[0]!);
    if (!m) return path;
    const target = m[1]!;
    return statSync(target).isFile() ? target : path;
  } catch {
    return path;
  }
}

/** Either context flavour — connectors call status()/tools() with slightly different shapes. */
export type AnyCtx = ToolContext | ConnectorContext;

/** Clamp an integer into [min,max] with a default for undefined/NaN. */
export function clampInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "string" ? Number(v) : (v as number);
  if (typeof n !== "number" || !Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** Parse JSON leniently: returns `undefined` instead of throwing. */
export function parseJsonSafe<T = unknown>(text: string): T | undefined {
  if (typeof text !== "string" || !text.trim()) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** Cap an array for the model, noting how many were dropped. */
export function capList<T>(items: readonly T[], max: number): { items: T[]; truncated: number } {
  if (items.length <= max) return { items: [...items], truncated: 0 };
  return { items: items.slice(0, max), truncated: items.length - max };
}

/** Read a non-empty string setting, or null. */
export function settingString(ctx: AnyCtx, key: string): string | null {
  const v = ctx.getSetting<unknown>(key, null);
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

/** Read a string-array setting (accepts a comma/newline separated string too). */
export function settingStringList(ctx: AnyCtx, key: string): string[] {
  const v = ctx.getSetting<unknown>(key, null);
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map((s) => s.trim());
  if (typeof v === "string") return v.split(/[\n,]/).map((s) => s.trim()).filter(Boolean);
  return [];
}

/** Secret → setting fallback (some values are configured either way), never logged. */
export function secretOrSetting(ctx: AnyCtx, key: string): string | null {
  const s = ctx.getSecret(key);
  if (typeof s === "string" && s.trim()) return s.trim();
  return settingString(ctx, key);
}

// ---------------------------------------------------------------------------
// Status builders
// ---------------------------------------------------------------------------
export function ready(detail?: string): ConnectorStatus {
  return { state: "ready", detail };
}

export function needsSetup(detail: string, missing: string[] = []): ConnectorStatus {
  return { state: "needs_setup", detail, missing };
}

export function unavailable(detail: string): ConnectorStatus {
  return { state: "unavailable", detail };
}

export function errorStatus(detail: string): ConnectorStatus {
  return { state: "error", detail };
}

/**
 * Status for a connector that only needs a CLI binary on PATH.
 * `requirementKey` is the `binary` requirement key reported in `missing`.
 */
export function binaryStatus(bin: string, requirementKey: string, installHint: string): ConnectorStatus & { path: string | null } {
  const path = which(bin);
  if (!path) return { ...needsSetup(`\`${bin}\` is not on PATH. ${installHint}`, [requirementKey]), path: null };
  return { ...ready(`${bin} at ${path}`), path };
}

/** Collect the requirement keys that are missing (secret/setting) for a connector. */
export function missingRequirements(ctx: AnyCtx, reqs: readonly ConnectorRequirement[]): ConnectorRequirement[] {
  const out: ConnectorRequirement[] = [];
  for (const r of reqs) {
    if (r.optional) continue;
    if (r.kind === "secret") {
      if (!ctx.getSecret(r.key)) out.push(r);
    } else if (r.kind === "setting") {
      if (!settingString(ctx, r.key)) out.push(r);
    }
    // binary/oauth/permission are checked by the connector itself
  }
  return out;
}

/** "Missing X (how to get it); Y (…)" — for status().detail. */
export function describeMissing(missing: readonly ConnectorRequirement[]): string {
  return missing.map((r) => `${r.label} (${r.kind} \`${r.key}\`${r.help ? ` — ${r.help}` : ""})`).join("; ");
}

/** Wrap a status() into a cheap selfTest when the connector has nothing better. */
export async function selfTestFromStatus(status: ConnectorStatus | Promise<ConnectorStatus>): Promise<SelfTestResult> {
  const started = Date.now();
  const s = await status;
  return { ok: s.state === "ready", detail: s.detail ?? s.state, durationMs: Date.now() - started };
}

/** Time a probe and shape it as a SelfTestResult; errors become ok:false with the message. */
export async function timedTest(fn: () => Promise<string>): Promise<SelfTestResult> {
  const started = Date.now();
  try {
    const detail = await fn();
    return { ok: true, detail, durationMs: Date.now() - started };
  } catch (e) {
    const msg = e instanceof WebFetchError || e instanceof Error ? e.message : String(e);
    return { ok: false, detail: msg, durationMs: Date.now() - started };
  }
}

/** Format an epoch/ISO date compactly for the model (local time, no seconds). */
export function fmtDate(v: unknown): string {
  if (v === null || v === undefined || v === "") return "";
  const d = typeof v === "number" ? new Date(v) : new Date(String(v));
  if (Number.isNaN(d.getTime())) return String(v);
  return d.toISOString().replace("T", " ").slice(0, 16) + "Z";
}

/** Mask a token for log/UI purposes (never print the full value). */
export function maskToken(tok: string | null | undefined): string {
  if (!tok) return "(none)";
  if (tok.length <= 8) return "****";
  return `${tok.slice(0, 4)}…${tok.slice(-4)}`;
}

/** Short, deterministic id from a string (for fingerprints / event dedupe). */
export function shortHash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Build a bearer Authorization header map. */
export function bearer(token: string, extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}
