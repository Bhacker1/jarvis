// Internal auth for daemon-to-daemon calls (MK2-SPEC §3 MCP bridge, §8 protocol
// scripts, §13). Two token kinds, both only valid for this daemon process:
//   - the per-boot token: a random secret handed to trusted in-process children
//     (the MCP bridge spawned for the claude-cli provider);
//   - protocol-run tokens: HMAC(runId) signed with a per-boot key, so a script
//     can call `POST /api/tools/call` scoped to its run and nothing else.
// Tokens are sent in the `X-Jarvis-Internal` header (or `Authorization: Bearer`).
import crypto from "node:crypto";
import type { Context, MiddlewareHandler } from "hono";

export const INTERNAL_HEADER = "X-Jarvis-Internal";
const RUN_TOKEN_PREFIX = "jrt";

const BOOT_TOKEN = crypto.randomBytes(32).toString("base64url");
const HMAC_KEY = crypto.randomBytes(32);

/** The per-boot token. Pass to trusted subprocesses via env; never log it. */
export function getInternalToken(): string {
  return BOOT_TOKEN;
}

function b64url(s: string | Buffer): string {
  return Buffer.from(s).toString("base64url");
}

function hmac(payload: string): string {
  return crypto.createHmac("sha256", HMAC_KEY).update(payload).digest("base64url");
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

/**
 * Sign a protocol-run token: `jrt.<runId b64url>.<exp base36 | 0>.<sig>`.
 * `ttlMs` undefined → no expiry (the run's own timeout bounds it); runs that
 * outlive the daemon are invalid anyway because the key is per boot.
 */
export function sign(runId: string, ttlMs?: number): string {
  if (!runId || typeof runId !== "string") throw new Error("sign() needs a runId");
  const exp = ttlMs && ttlMs > 0 ? Date.now() + ttlMs : 0;
  const body = `${b64url(runId)}.${exp.toString(36)}`;
  return `${RUN_TOKEN_PREFIX}.${body}.${hmac(body)}`;
}

/** Verify a protocol-run token → `{runId}` or null (bad format, bad sig, expired). */
export function verify(token: string | null | undefined): { runId: string; expiresAt: number | null } | null {
  if (!token || typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 4 || parts[0] !== RUN_TOKEN_PREFIX) return null;
  const [, runB64, expB36, sig] = parts as [string, string, string, string];
  if (!runB64 || !sig) return null;
  const body = `${runB64}.${expB36}`;
  if (!safeEqual(hmac(body), sig)) return null;
  const exp = parseInt(expB36, 36);
  if (!Number.isFinite(exp)) return null;
  if (exp !== 0 && exp < Date.now()) return null;
  let runId: string;
  try {
    runId = Buffer.from(runB64, "base64url").toString("utf8");
  } catch {
    return null;
  }
  if (!runId) return null;
  return { runId, expiresAt: exp === 0 ? null : exp };
}

export type InternalAuth =
  | { kind: "boot" }
  | { kind: "protocol"; runId: string; expiresAt: number | null };

function extractToken(c: Context): string | null {
  const direct = c.req.header(INTERNAL_HEADER) ?? c.req.header(INTERNAL_HEADER.toLowerCase());
  if (direct) return direct.trim();
  const auth = c.req.header("Authorization");
  if (auth && /^Bearer\s+/i.test(auth)) return auth.replace(/^Bearer\s+/i, "").trim();
  return null;
}

/**
 * Hono helper: identifies an internal caller from the request headers.
 * Returns the auth descriptor, or null when the request carries no valid
 * internal token (callers then fall back to their own UI/local auth).
 */
export function requireInternal(c: Context): InternalAuth | null {
  const token = extractToken(c);
  if (!token) return null;
  if (safeEqual(token, BOOT_TOKEN)) return { kind: "boot" };
  const run = verify(token);
  if (run) return { kind: "protocol", runId: run.runId, expiresAt: run.expiresAt };
  return null;
}

/** Hono variable key under which the middleware stores the auth descriptor. */
export const INTERNAL_AUTH_VAR = "internalAuth" as const;

/**
 * Middleware that rejects requests without a valid internal token (401) and
 * exposes the descriptor via `c.get("internalAuth")`.
 */
export const internalOnly: MiddlewareHandler = async (c, next) => {
  const auth = requireInternal(c);
  if (!auth) return c.json({ error: "internal token required" }, 401);
  c.set(INTERNAL_AUTH_VAR as never, auth as never);
  await next();
};

/** Env for subprocesses (protocol scripts / MCP bridge). Values are secrets. */
export function internalEnvFor(opts: { apiBase: string; runId?: string; ttlMs?: number }): Record<string, string> {
  return {
    JARVIS_API: opts.apiBase,
    JARVIS_TOKEN: opts.runId ? sign(opts.runId, opts.ttlMs) : BOOT_TOKEN,
  };
}
