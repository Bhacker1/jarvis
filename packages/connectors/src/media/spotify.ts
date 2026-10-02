// spotify connector — Spotify Web API with an OAuth 2.0 PKCE login (no client
// secret). Flow:
//   1. spotify_auth_url  → JARVIS stores a fresh code_verifier + state in settings
//      and returns the accounts.spotify.com URL for the user to open.
//   2. Spotify redirects to http://127.0.0.1:4321/oauth/spotify/callback?code=…&state=…
//      — the DAEMON hosts that route and calls `spotifyExchangeCode(ctx, code, state)`.
//   3. The exchange returns tokens; the daemon must persist `refreshToken` as the
//      encrypted secret `spotify.refreshToken` (ToolContext has no setSecret).
//      Until it does, the connector also keeps the token in setting
//      `spotify.refreshToken` (fallback) so the flow works end to end.
// Access tokens (1 h) are cached in memory and refreshed on demand. Spotify rotates
// refresh tokens on refresh for PKCE apps; rotated tokens are kept in memory and in
// the setting fallback — see TODO(integration) below.
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { bearer, clampInt, defineTool, errorResult, jsonResult, secretOrSetting, settingString, textResult, timedTest, webFetch } from "../_util/dev-common";
import { buildAuthorizeUrl, codeChallengeS256, generateCodeVerifier, generateState, isValidVerifier } from "./pkce";

export const SPOTIFY_REDIRECT_URI = "http://127.0.0.1:4321/oauth/spotify/callback";
export const SPOTIFY_SCOPES = ["user-read-playback-state", "user-modify-playback-state", "user-read-currently-playing", "user-read-recently-played", "user-read-private", "playlist-read-private", "user-library-read"] as const;

const ACCOUNTS = "https://accounts.spotify.com";
const API = "https://api.spotify.com/v1";

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "getSetting" | "setSetting" | "setSecret" | "log" | "signal">;

interface TokenSet {
  accessToken: string;
  refreshToken: string | null;
  expiresAt: number;
  scope: string;
}

/** In-memory token cache, keyed by client id. */
const tokenCache = new Map<string, TokenSet>();
/** Latest refresh token per client id (rotation). */
const latestRefresh = new Map<string, string>();

function clientId(ctx: Ctx): string {
  const id = settingString(ctx as never, "spotify.clientId");
  if (!id) throw new Error("Spotify client id missing — create an app at https://developer.spotify.com/dashboard, add redirect URI " + SPOTIFY_REDIRECT_URI + ", and save its Client ID as setting `spotify.clientId`.");
  return id;
}

function currentRefreshToken(ctx: Ctx, cid: string): string | null {
  return latestRefresh.get(cid) ?? secretOrSetting(ctx as never, "spotify.refreshToken");
}

function rememberTokens(ctx: Ctx, cid: string, t: TokenSet): void {
  tokenCache.set(cid, t);
  if (t.refreshToken) {
    latestRefresh.set(cid, t.refreshToken);
    // Rotated refresh tokens go to the encrypted secret store when the host offers one
    // (the daemon does); the plaintext setting is only a fallback for bare hosts.
    try {
      if (ctx.setSecret) {
        ctx.setSecret("spotify.refreshToken", t.refreshToken);
        ctx.setSetting("spotify.refreshToken", null); // drop any older plaintext copy
      } else {
        ctx.setSetting("spotify.refreshToken", t.refreshToken);
      }
    } catch {
      /* settings store may be read-only in some contexts */
    }
  }
}

async function tokenRequest(ctx: Ctx, form: Record<string, string>): Promise<TokenSet> {
  const res = await webFetch(`${ACCOUNTS}/api/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
    timeoutMs: 15_000,
    signal: ctx.signal,
  });
  let json: Rec = {};
  try {
    json = JSON.parse(res.text) as Rec;
  } catch {
    /* handled below */
  }
  if (!res.ok || typeof json.access_token !== "string") {
    const err = typeof json.error_description === "string" ? json.error_description : typeof json.error === "string" ? json.error : res.text.slice(0, 200);
    if (/invalid_grant/i.test(String(json.error)) || /revoked|expired/i.test(err)) throw new Error(`Spotify login expired or was revoked (${err}). Run spotify_auth_url and log in again.`);
    throw new Error(`Spotify token request failed (HTTP ${res.status}): ${err}`);
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : null,
    expiresAt: Date.now() + (typeof json.expires_in === "number" ? json.expires_in : 3600) * 1000 - 30_000,
    scope: typeof json.scope === "string" ? json.scope : "",
  };
}

/**
 * Exchange the authorization code the daemon received on the loopback callback.
 * Requires `state` to match the pending login's state (CSRF protection). Returns the token set; the caller MUST store
 * `refreshToken` as secret `spotify.refreshToken`.
 */
export async function spotifyExchangeCode(ctx: Ctx, code: string, state?: string): Promise<{ accessToken: string; refreshToken: string | null; expiresAt: number; scope: string }> {
  const cid = clientId(ctx);
  const verifier = settingString(ctx as never, "spotify.pkceVerifier");
  const expectedState = settingString(ctx as never, "spotify.oauthState");
  if (!verifier || !isValidVerifier(verifier)) throw new Error("No pending Spotify login (missing PKCE verifier). Call spotify_auth_url first, then open the URL.");
  if (!expectedState) throw new Error("No pending Spotify login (missing state). Call spotify_auth_url first, then open the URL.");
  if (!state || state !== expectedState) throw new Error("Spotify callback state mismatch — possible stale or forged callback. Start the login again with spotify_auth_url.");
  const t = await tokenRequest(ctx, { grant_type: "authorization_code", code, redirect_uri: SPOTIFY_REDIRECT_URI, client_id: cid, code_verifier: verifier });
  ctx.setSetting("spotify.pkceVerifier", "");
  ctx.setSetting("spotify.oauthState", "");
  rememberTokens(ctx, cid, t);
  ctx.log("info", "spotify: login completed", { scopes: t.scope.split(" ").length });
  return t;
}

async function accessToken(ctx: Ctx): Promise<string> {
  const cid = clientId(ctx);
  const cached = tokenCache.get(cid);
  if (cached && cached.expiresAt > Date.now()) return cached.accessToken;
  const refresh = currentRefreshToken(ctx, cid);
  if (!refresh) throw new Error("Spotify is not logged in — call spotify_auth_url and have the user open the link.");
  const t = await tokenRequest(ctx, { grant_type: "refresh_token", refresh_token: refresh, client_id: cid });
  rememberTokens(ctx, cid, { ...t, refreshToken: t.refreshToken ?? refresh });
  return t.accessToken;
}

async function api<T = unknown>(ctx: Ctx, method: string, path: string, opts: { body?: unknown; query?: Record<string, string | undefined> } = {}): Promise<{ status: number; json: T | null }> {
  const token = await accessToken(ctx);
  const url = new URL(API + path);
  for (const [k, v] of Object.entries(opts.query ?? {})) if (v !== undefined && v !== "") url.searchParams.set(k, v);
  const res = await webFetch(url.toString(), {
    method,
    headers: bearer(token, { accept: "application/json", ...(opts.body !== undefined ? { "content-type": "application/json" } : {}) }),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    timeoutMs: 15_000,
    signal: ctx.signal,
  });
  let json: T | null = null;
  if (res.text.trim()) {
    try {
      json = JSON.parse(res.text) as T;
    } catch {
      json = null;
    }
  }
  if (!res.ok) {
    const err = ((json as Rec | null)?.error ?? {}) as Rec;
    const msg = typeof err.message === "string" ? err.message : res.text.slice(0, 200);
    const reason = typeof err.reason === "string" ? err.reason : "";
    if (res.status === 401) {
      tokenCache.delete(clientId(ctx));
      throw new Error(`Spotify rejected the access token: ${msg}. If this persists, log in again with spotify_auth_url.`);
    }
    if (res.status === 403 && /premium/i.test(msg + reason)) throw new Error("Spotify Premium is required to control playback from the API.");
    if (res.status === 404 && /no active device/i.test(msg + reason)) throw new Error("No active Spotify device. Open Spotify on a device (or pass deviceId from spotify_devices) and try again.");
    if (res.status === 429) throw new Error("Spotify rate limit hit; wait a few seconds.");
    throw new Error(`Spotify API HTTP ${res.status}${reason ? ` (${reason})` : ""}: ${msg}`);
  }
  return { status: res.status, json };
}

// ---------------------------------------------------------------------------
// Shaping (pure)
// ---------------------------------------------------------------------------
export function shapeTrack(t0: unknown): { uri: string; name: string; artists: string; album: string | null; durationMs: number | null; explicit: boolean; url: string | null } | null {
  const t = t0 as Rec | null;
  if (!t || typeof t.uri !== "string") return null;
  const artists = Array.isArray(t.artists) ? (t.artists as Rec[]).map((a) => String(a.name ?? "")).filter(Boolean).join(", ") : typeof (t.show as Rec | undefined)?.name === "string" ? String((t.show as Rec).name) : "";
  return {
    uri: t.uri,
    name: String(t.name ?? ""),
    artists,
    album: typeof (t.album as Rec | undefined)?.name === "string" ? String((t.album as Rec).name) : null,
    durationMs: typeof t.duration_ms === "number" ? t.duration_ms : null,
    explicit: Boolean(t.explicit),
    url: typeof (t.external_urls as Rec | undefined)?.spotify === "string" ? String((t.external_urls as Rec).spotify) : null,
  };
}

export function fmtMs(ms: number | null | undefined): string {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "?:??";
  const s = Math.round(ms / 1000);
  const m = Math.floor(s / 60);
  return `${m}:${String(s % 60).padStart(2, "0")}`;
}

export function shapePlayback(p0: unknown): { isPlaying: boolean; track: ReturnType<typeof shapeTrack>; progress: string; progressMs: number | null; device: { id: string | null; name: string; type: string; volumePercent: number | null } | null; shuffle: boolean; repeat: string; context: string | null } | null {
  const p = p0 as Rec | null;
  if (!p || typeof p !== "object") return null;
  const d = p.device as Rec | undefined;
  return {
    isPlaying: Boolean(p.is_playing),
    track: shapeTrack(p.item),
    progress: fmtMs(typeof p.progress_ms === "number" ? p.progress_ms : null),
    progressMs: typeof p.progress_ms === "number" ? p.progress_ms : null,
    device: d ? { id: typeof d.id === "string" ? d.id : null, name: String(d.name ?? ""), type: String(d.type ?? ""), volumePercent: typeof d.volume_percent === "number" ? d.volume_percent : null } : null,
    shuffle: Boolean(p.shuffle_state),
    repeat: String(p.repeat_state ?? "off"),
    context: typeof (p.context as Rec | undefined)?.uri === "string" ? String((p.context as Rec).uri) : null,
  };
}

const SPOTIFY_URI_RE = /^spotify:(track|album|playlist|artist|show|episode):[A-Za-z0-9]{22}$/;

/** Accept spotify:… URIs and open.spotify.com URLs; return a canonical URI (pure). */
export function normalizeSpotifyUri(input: string): string | null {
  const s = input.trim();
  if (SPOTIFY_URI_RE.test(s)) return s;
  const m = /open\.spotify\.com\/(?:intl-[a-z]{2}\/)?(track|album|playlist|artist|show|episode)\/([A-Za-z0-9]{22})/.exec(s);
  if (m) return `spotify:${m[1]}:${m[2]}`;
  return null;
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------
const deviceField = z.string().optional().describe("Target device id from spotify_devices; default = the currently active device.");

function authUrlTool(): Tool {
  return defineTool({
    name: "spotify_auth_url",
    description:
      "Start (or redo) the Spotify login. Returns a URL the user must open in a browser; after they approve, Spotify redirects to the local JARVIS callback and the connector becomes ready. Call this when any Spotify tool says it is not logged in.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const cid = clientId(ctx);
      const verifier = generateCodeVerifier(64);
      const state = generateState();
      ctx.setSetting("spotify.pkceVerifier", verifier);
      ctx.setSetting("spotify.oauthState", state);
      const url = buildAuthorizeUrl({ authorizeEndpoint: `${ACCOUNTS}/authorize`, clientId: cid, redirectUri: SPOTIFY_REDIRECT_URI, scopes: SPOTIFY_SCOPES, state, codeChallenge: codeChallengeS256(verifier) });
      return textResult(`Open this link to connect Spotify (valid for a few minutes):\n${url}`, "spotify login link ready");
    },
  });
}

function nowPlayingTool(): Tool {
  return defineTool({
    name: "spotify_now_playing",
    description: "What is playing on Spotify right now: track, artists, album, progress, playing/paused, active device and shuffle/repeat. Returns 'nothing playing' when idle. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const r = await api(ctx, "GET", "/me/player", { query: { additional_types: "track,episode" } });
      if (r.status === 204 || !r.json) return textResult("Nothing is playing on Spotify (no active device).", "idle");
      const p = shapePlayback(r.json);
      if (!p) return textResult("Nothing is playing on Spotify.", "idle");
      const t = p.track;
      const summary = t ? `${p.isPlaying ? "▶" : "⏸"} ${t.name} — ${t.artists}` : p.isPlaying ? "playing" : "paused";
      return jsonResult(p, summary);
    },
  });
}

function playTool(): Tool {
  return defineTool({
    name: "spotify_play",
    description: "Resume playback on the active (or given) Spotify device. To start something specific use spotify_play_uri.",
    inputSchema: z.object({ deviceId: deviceField }),
    risk: "write",
    async run(ctx, input) {
      await api(ctx, "PUT", "/me/player/play", { query: { device_id: input.deviceId } });
      return textResult("Spotify playback resumed.", "play");
    },
  });
}

function pauseTool(): Tool {
  return defineTool({
    name: "spotify_pause",
    description: "Pause Spotify playback on the active (or given) device.",
    inputSchema: z.object({ deviceId: deviceField }),
    risk: "write",
    async run(ctx, input) {
      await api(ctx, "PUT", "/me/player/pause", { query: { device_id: input.deviceId } });
      return textResult("Spotify paused.", "pause");
    },
  });
}

function nextTool(): Tool {
  return defineTool({
    name: "spotify_next",
    description: "Skip to the next track on Spotify.",
    inputSchema: z.object({ deviceId: deviceField }),
    risk: "write",
    async run(ctx, input) {
      await api(ctx, "POST", "/me/player/next", { query: { device_id: input.deviceId } });
      return textResult("Skipped to the next track.", "next");
    },
  });
}

function previousTool(): Tool {
  return defineTool({
    name: "spotify_previous",
    description: "Go back to the previous track on Spotify.",
    inputSchema: z.object({ deviceId: deviceField }),
    risk: "write",
    async run(ctx, input) {
      await api(ctx, "POST", "/me/player/previous", { query: { device_id: input.deviceId } });
      return textResult("Went back to the previous track.", "previous");
    },
  });
}

function searchTool(): Tool {
  return defineTool({
    name: "spotify_search",
    description: "Search Spotify for tracks, albums, artists, playlists, shows or episodes. Returns names and `uri`s to pass to spotify_play_uri / spotify_queue_track. Read-only.",
    inputSchema: z.object({
      query: z.string().min(1).max(250).describe("Search text; supports field filters like 'artist:Daft Punk year:2001'."),
      types: z.array(z.enum(["track", "album", "artist", "playlist", "show", "episode"])).min(1).max(6).optional().describe("Result types (default ['track'])."),
      limit: z.number().int().min(1).max(50).optional().describe("Max results per type (default 10)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const types = input.types?.length ? input.types : ["track"];
      const r = await api<Rec>(ctx, "GET", "/search", { query: { q: input.query, type: types.join(","), limit: String(clampInt(input.limit, 10, 1, 50)) } });
      const out: Rec = {};
      let total = 0;
      for (const t of types) {
        const bucket = (r.json?.[`${t}s`] as Rec | undefined)?.items;
        if (!Array.isArray(bucket)) continue;
        const items = bucket
          .filter(Boolean)
          .map((x) => {
            const i = x as Rec;
            if (t === "track" || t === "episode") return shapeTrack(i);
            const owner = i.owner as Rec | undefined;
            const artists = Array.isArray(i.artists) ? (i.artists as Rec[]).map((a) => String(a.name ?? "")).join(", ") : undefined;
            return { uri: i.uri, name: i.name, ...(artists ? { artists } : {}), ...(owner ? { owner: owner.display_name } : {}), ...(typeof i.publisher === "string" ? { publisher: i.publisher } : {}), ...(typeof i.release_date === "string" ? { releaseDate: i.release_date } : {}), ...(typeof i.total_tracks === "number" ? { totalTracks: i.total_tracks } : {}), url: (i.external_urls as Rec | undefined)?.spotify ?? null };
          })
          .filter(Boolean);
        total += items.length;
        out[`${t}s`] = items;
      }
      return jsonResult(out, `${total} result(s) for "${input.query}"`);
    },
  });
}

function queueTool(): Tool {
  return defineTool({
    name: "spotify_queue_track",
    description: "Add a track or episode to the end of the Spotify play queue (URI like spotify:track:… or an open.spotify.com link). Requires an active device.",
    inputSchema: z.object({ uri: z.string().min(1).describe("spotify:track:… / spotify:episode:… URI or open.spotify.com URL."), deviceId: deviceField }),
    risk: "write",
    async run(ctx, input) {
      const uri = normalizeSpotifyUri(input.uri);
      if (!uri || !/^spotify:(track|episode):/.test(uri)) return errorResult(`Only tracks and episodes can be queued; got "${input.uri}". Use spotify_search to find a track URI.`);
      await api(ctx, "POST", "/me/player/queue", { query: { uri, device_id: input.deviceId } });
      return textResult(`Queued ${uri}.`, "queued");
    },
  });
}

function playUriTool(): Tool {
  return defineTool({
    name: "spotify_play_uri",
    description: "Start playing a specific track, album, playlist, artist, show or episode on Spotify (URI or open.spotify.com link), optionally on a given device. Albums/playlists start from the beginning unless `offset` is set.",
    inputSchema: z.object({
      uri: z.string().min(1).describe("Spotify URI (spotify:album:…, spotify:playlist:…, spotify:track:…) or an open.spotify.com URL."),
      deviceId: deviceField,
      offset: z.number().int().min(0).optional().describe("Zero-based track position to start at within an album/playlist."),
      positionMs: z.number().int().min(0).optional().describe("Seek position in ms within the first track."),
    }),
    risk: "write",
    async run(ctx, input) {
      const uri = normalizeSpotifyUri(input.uri);
      if (!uri) return errorResult(`"${input.uri}" is not a Spotify URI or link. Use spotify_search first.`);
      const body: Rec = {};
      if (/^spotify:(track|episode):/.test(uri)) body.uris = [uri];
      else {
        body.context_uri = uri;
        if (typeof input.offset === "number") body.offset = { position: input.offset };
      }
      if (typeof input.positionMs === "number") body.position_ms = input.positionMs;
      await api(ctx, "PUT", "/me/player/play", { query: { device_id: input.deviceId }, body });
      ctx.log("info", "spotify_play_uri", { uri });
      return textResult(`Playing ${uri}.`, `play ${uri}`);
    },
  });
}

function devicesTool(): Tool {
  return defineTool({
    name: "spotify_devices",
    description: "List the user's available Spotify Connect devices (id, name, type, active, volume). Use an id as deviceId in playback tools. Read-only.",
    inputSchema: z.object({}),
    risk: "read",
    async run(ctx) {
      const r = await api<{ devices?: Rec[] }>(ctx, "GET", "/me/player/devices");
      const devices = (r.json?.devices ?? []).map((d) => ({ id: d.id, name: d.name, type: d.type, isActive: Boolean(d.is_active), volumePercent: d.volume_percent ?? null, isRestricted: Boolean(d.is_restricted) }));
      return jsonResult({ devices }, `${devices.length} device(s)${devices.some((d) => d.isActive) ? "" : ", none active"}`);
    },
  });
}

export const spotifyConnector: Connector = {
  id: "spotify",
  name: "Spotify",
  category: "media",
  description: "Spotify playback and search via the Web API with a PKCE login: now playing, play/pause/skip, search, queue, play a URI, devices.",
  icon: "music",
  requirements: [
    { key: "spotify.clientId", label: "Spotify app Client ID", kind: "setting", placeholder: "32-char hex id", help: `Create an app at https://developer.spotify.com/dashboard with redirect URI ${SPOTIFY_REDIRECT_URI}; no client secret is needed.` },
    { key: "spotify.refreshToken", label: "Spotify login", kind: "oauth", help: "Run the spotify_auth_url tool (or press Connect) and approve in the browser." },
  ],
  guidance: "If a Spotify tool fails with 'not logged in', call spotify_auth_url and give the user the link. Playback control needs Spotify Premium and an active device — use spotify_devices when there is none. Prefer spotify_search → spotify_play_uri over guessing URIs.",
  status(ctx: ConnectorContext) {
    const cid = settingString(ctx, "spotify.clientId");
    if (!cid) return { state: "needs_setup", detail: `Missing setting \`spotify.clientId\`. Create a Spotify app (redirect URI ${SPOTIFY_REDIRECT_URI}) and paste its Client ID.`, missing: ["spotify.clientId"] };
    const refresh = currentRefreshToken(ctx, cid);
    if (!refresh) return { state: "needs_setup", detail: "Client ID set but not logged in — run spotify_auth_url and open the link.", missing: ["spotify.refreshToken"] };
    return { state: "ready", detail: "logged in (refresh token present)" };
  },
  tools() {
    return [authUrlTool(), nowPlayingTool(), playTool(), pauseTool(), nextTool(), previousTool(), searchTool(), queueTool(), playUriTool(), devicesTool()];
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const r = await api<Rec>(ctx, "GET", "/me");
      return `logged in as ${String(r.json?.display_name ?? r.json?.id ?? "unknown")} (${String(r.json?.product ?? "unknown plan")})`;
    });
  },
};
