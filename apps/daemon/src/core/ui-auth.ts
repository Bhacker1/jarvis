// Browser-facing auth for `/api/*` and `/ws` (MK2-API: "UI (same-origin)").
// The daemon binds to loopback, but the user's own browser is on loopback too, so
// without a gate any web page could drive the daemon (CSRF, DNS rebinding, an
// Origin-less WebSocket). Three cheap checks, all local and key-free:
//
//   1. Host allowlist — the request must be addressed to a loopback/private/
//      tailnet host (or JARVIS_ALLOWED_HOSTS). Defeats DNS rebinding.
//   2. Origin/Sec-Fetch-Site — a browser request that names a foreign Origin is
//      refused unless it is the daemon's own origin, the forwarding proxy's
//      host, a *.ts.net origin (tailscale serve), or JARVIS_ALLOWED_ORIGINS
//      (opt-in, for `next dev` on another port).
//   3. UI token — a random secret persisted at `$JARVIS_DATA_DIR/ui-token`
//      (0600). The static UI obtains it automatically: serving the UI's HTML sets
//      it as an HttpOnly, SameSite=Strict cookie, so every same-origin fetch/WS
//      from the Control Center (web, PWA, Electron) carries it. Scripts send it
//      as `X-Jarvis-UI: <token>`. Internal callers (`X-Jarvis-Internal`, MCP
//      bridge, protocol scripts) are already authenticated and skip it; an
//      allowlisted dev origin skips it too, because cross-site cookies can't be
//      sent to it (the allowlist is the operator's explicit opt-in).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Context, MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import { DATA_DIR, HOST } from "../config";
import { requireInternal } from "./internal-token";

export const UI_COOKIE = "jarvis_ui";
export const UI_HEADER = "X-Jarvis-UI";

let token: string | null = null;

/** The UI token (created on first use, persisted so a daemon restart does not log the UI out). */
export function getUiToken(): string {
  if (token) return token;
  const file = path.join(DATA_DIR, "ui-token");
  try {
    const t = fs.readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{32,}$/.test(t)) return (token = t);
  } catch {
    /* create below */
  }
  const fresh = crypto.randomBytes(32).toString("base64url");
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(file, fresh + "\n", { mode: 0o600 });
  } catch {
    /* per-boot only if the data dir is unwritable */
  }
  return (token = fresh);
}

/** `Set-Cookie` value handed out with the UI's HTML. */
export function uiCookieHeader(): string {
  return `${UI_COOKIE}=${getUiToken()}; Path=/; HttpOnly; SameSite=Strict`;
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  return ba.length === bb.length && crypto.timingSafeEqual(ba, bb);
}

function list(env: string | undefined): string[] {
  return (env ?? "")
    .split(",")
    .map((s) => s.trim().toLowerCase().replace(/\/$/, ""))
    .filter(Boolean);
}

function hostname(hostHeader: string): string | null {
  try {
    return new URL(`http://${hostHeader}`).hostname.toLowerCase().replace(/^\[|\]$/g, "");
  } catch {
    return null;
  }
}

function isLoopback(h: string): boolean {
  return h === "localhost" || h.endsWith(".localhost") || h === "::1" || /^127\.\d+\.\d+\.\d+$/.test(h);
}

function isPrivateIp(h: string): boolean {
  if (/^10\.\d+\.\d+\.\d+$/.test(h) || /^192\.168\.\d+\.\d+$/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\.\d+\.\d+$/.test(h)) return true;
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+$/.test(h)) return true; // Tailscale CGNAT
  return /^(fe80|fd[0-9a-f]{2}|fc[0-9a-f]{2}):/i.test(h);
}

/** Is this hostname one the daemon may legitimately be addressed as? */
export function isAllowedHost(hostHeader: string | undefined | null): boolean {
  if (!hostHeader) return false;
  const h = hostname(hostHeader);
  if (!h) return false;
  if (isLoopback(h) || isPrivateIp(h)) return true;
  if (h.endsWith(".ts.net") || h.endsWith(".local")) return true;
  if (h === HOST.toLowerCase()) return true;
  return list(process.env.JARVIS_ALLOWED_HOSTS).includes(h);
}

/** Operator-allowlisted foreign origins (e.g. `http://localhost:3000` for `next dev`). */
export function isAllowlistedOrigin(origin: string | undefined | null): boolean {
  if (!origin) return false;
  return list(process.env.JARVIS_ALLOWED_ORIGINS).includes(origin.toLowerCase().replace(/\/$/, ""));
}

/** Is `origin` acceptable for a request addressed to `host` (+ optional X-Forwarded-Host)? */
export function isAllowedOrigin(
  origin: string | undefined | null,
  host: string | undefined | null,
  forwardedHost?: string | null,
): boolean {
  if (!origin || origin === "null") return false;
  if (isAllowlistedOrigin(origin)) return true;
  let o: URL;
  try {
    o = new URL(origin);
  } catch {
    return false;
  }
  if (o.protocol !== "http:" && o.protocol !== "https:") return false;
  const oHost = o.host.toLowerCase();
  if (host && oHost === host.toLowerCase()) return true;
  if (forwardedHost && oHost === forwardedHost.split(",")[0]!.trim().toLowerCase()) return true;
  // `tailscale serve` terminates TLS and may rewrite Host to the loopback backend.
  if (o.hostname.toLowerCase().endsWith(".ts.net") && host && isLoopback(hostname(host) ?? "")) return true;
  return false;
}

export type UiAuthResult = { ok: true; via: "internal" | "ui-token" | "allowlisted-origin" } | { ok: false; status: 401 | 403; error: string };

/** Pure decision for one request (exported for tests). */
export function checkUiAuth(c: Context): UiAuthResult {
  const host = c.req.header("host");
  if (!isAllowedHost(host)) return { ok: false, status: 403, error: "host not allowed" };

  const origin = c.req.header("origin");
  const originOk = origin ? isAllowedOrigin(origin, host, c.req.header("x-forwarded-host")) : true;
  if (!originOk) return { ok: false, status: 403, error: "cross-origin request refused" };
  if (!origin && c.req.header("sec-fetch-site") === "cross-site") {
    return { ok: false, status: 403, error: "cross-site request refused" };
  }

  if (requireInternal(c)) return { ok: true, via: "internal" };
  if (origin && isAllowlistedOrigin(origin)) return { ok: true, via: "allowlisted-origin" };

  const presented = c.req.header(UI_HEADER) ?? c.req.header(UI_HEADER.toLowerCase()) ?? getCookie(c, UI_COOKIE);
  if (presented && safeEqual(presented.trim(), getUiToken())) return { ok: true, via: "ui-token" };
  return { ok: false, status: 401, error: "UI token required (reload the Control Center, or send X-Jarvis-UI from $JARVIS_DATA_DIR/ui-token)" };
}

/** Hono middleware for `/api/*` and `/ws`. CORS preflights are answered earlier by the cors middleware. */
export const uiAuth: MiddlewareHandler = async (c, next) => {
  if (c.req.method === "OPTIONS") return next();
  const r = checkUiAuth(c);
  if (!r.ok) return c.json({ error: r.error }, r.status);
  await next();
};
