// OAuth 2.0 PKCE helpers (RFC 7636) — pure, unit-tested. Used by Spotify.
import { createHash, randomBytes } from "node:crypto";

const UNRESERVED = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";

/** base64url without padding (RFC 4648 §5). */
export function base64Url(bytes: Uint8Array | Buffer): string {
  return Buffer.from(bytes).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Random code_verifier of `length` chars (43..128) from the RFC unreserved set. */
export function generateCodeVerifier(length = 64): string {
  const len = Math.max(43, Math.min(128, Math.trunc(length)));
  const bytes = randomBytes(len);
  let out = "";
  for (let i = 0; i < len; i++) out += UNRESERVED[bytes[i]! % UNRESERVED.length];
  return out;
}

/** S256 code_challenge = base64url(sha256(ascii(verifier))). */
export function codeChallengeS256(verifier: string): string {
  return base64Url(createHash("sha256").update(verifier, "ascii").digest());
}

/** True when `verifier` is a syntactically valid PKCE verifier. */
export function isValidVerifier(verifier: string): boolean {
  return typeof verifier === "string" && verifier.length >= 43 && verifier.length <= 128 && /^[A-Za-z0-9\-._~]+$/.test(verifier);
}

/** Random opaque `state` value. */
export function generateState(bytes = 16): string {
  return base64Url(randomBytes(Math.max(8, bytes)));
}

/** Build an authorization URL with PKCE params (pure given inputs). */
export function buildAuthorizeUrl(opts: { authorizeEndpoint: string; clientId: string; redirectUri: string; scopes: readonly string[]; state: string; codeChallenge: string; extra?: Record<string, string> }): string {
  const u = new URL(opts.authorizeEndpoint);
  u.searchParams.set("client_id", opts.clientId);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("redirect_uri", opts.redirectUri);
  u.searchParams.set("code_challenge_method", "S256");
  u.searchParams.set("code_challenge", opts.codeChallenge);
  u.searchParams.set("state", opts.state);
  if (opts.scopes.length) u.searchParams.set("scope", opts.scopes.join(" "));
  for (const [k, v] of Object.entries(opts.extra ?? {})) u.searchParams.set(k, v);
  return u.toString();
}
