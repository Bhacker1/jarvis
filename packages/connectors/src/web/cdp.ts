// Minimal Chrome DevTools Protocol client + RAM-aware headless Chrome manager.
//
// CdpConnection — one WebSocket to the browser endpoint; send(method, params,
//                 sessionId) with per-command timeouts; event subscription.
// HeadlessChrome — launches Chrome (`--headless=new`, dedicated profile, port
//                 9333), keeps ONE page target, exposes navigate / text /
//                 screenshot / click / type / eval, and shuts Chrome down
//                 after `idleMs` (default 5 min) without activity. If a Chrome
//                 is already listening on the port (e.g. a previous daemon
//                 run) it is reused instead of launching a second one.
//
// Only Bun globals (WebSocket, fetch, Bun.spawn) — no puppeteer.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const DEFAULT_CDP_PORT = 9333;
export const DEFAULT_IDLE_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 20_000;
const NAVIGATE_TIMEOUT_MS = 30_000;
const LAUNCH_TIMEOUT_MS = 20_000;

export const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
];

/** First installed Chromium-based browser binary, or null. */
export function findChrome(): string | null {
  for (const p of CHROME_CANDIDATES) if (existsSync(p)) return p;
  return null;
}

/** True when the browser listening on `port` was launched from `userDataDir` (per its DevToolsActivePort file). */
export function isOurChrome(userDataDir: string, port: number, webSocketDebuggerUrl: string): boolean {
  try {
    const [p, wsPath] = readFileSync(join(userDataDir, "DevToolsActivePort"), "utf8").split("\n").map((l) => l.trim());
    if (Number(p) !== port || !wsPath) return false;
    return new URL(webSocketDebuggerUrl).pathname === wsPath;
  } catch {
    return false;
  }
}

export class CdpError extends Error {
  constructor(message: string, public readonly method?: string, public readonly code?: number) {
    super(message);
    this.name = "CdpError";
  }
}

type Json = Record<string, unknown>;
type EventHandler = (params: Json, sessionId?: string) => void;

interface Pending {
  resolve: (v: Json) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

export class CdpConnection {
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private handlers = new Map<string, Set<EventHandler>>();
  private closed = false;
  private onCloseCbs: (() => void)[] = [];

  private constructor(private readonly ws: WebSocket) {
    ws.addEventListener("message", (ev) => this.onMessage(typeof ev.data === "string" ? ev.data : String(ev.data)));
    ws.addEventListener("close", () => this.teardown("DevTools socket closed"));
    ws.addEventListener("error", () => this.teardown("DevTools socket error"));
  }

  static connect(wsUrl: string, timeoutMs = 10_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      let ws: WebSocket;
      try {
        ws = new WebSocket(wsUrl);
      } catch (e) {
        reject(new CdpError(`Cannot open DevTools socket: ${(e as Error).message}`));
        return;
      }
      const timer = setTimeout(() => {
        try {
          ws.close();
        } catch {
          /* ignore */
        }
        reject(new CdpError("Timed out connecting to the DevTools socket"));
      }, timeoutMs);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new CdpConnection(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new CdpError("DevTools socket refused the connection"));
      });
    });
  }

  get isOpen(): boolean {
    return !this.closed && this.ws.readyState === WebSocket.OPEN;
  }

  onClose(cb: () => void): void {
    this.onCloseCbs.push(cb);
  }

  private onMessage(raw: string): void {
    let msg: Json;
    try {
      msg = JSON.parse(raw) as Json;
    } catch {
      return;
    }
    if (typeof msg.id === "number") {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error && typeof msg.error === "object") {
        const err = msg.error as { message?: string; code?: number };
        p.reject(new CdpError(`${p.method}: ${err.message ?? "unknown CDP error"}`, p.method, err.code));
      } else {
        p.resolve((msg.result as Json) ?? {});
      }
      return;
    }
    if (typeof msg.method === "string") {
      const set = this.handlers.get(msg.method);
      if (!set) return;
      for (const h of set) {
        try {
          h((msg.params as Json) ?? {}, typeof msg.sessionId === "string" ? msg.sessionId : undefined);
        } catch {
          /* handler errors must not kill the socket */
        }
      }
    }
  }

  send<T extends Json = Json>(method: string, params: Json = {}, sessionId?: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    if (!this.isOpen) return Promise.reject(new CdpError(`${method}: DevTools connection is closed`, method));
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new CdpError(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`, method));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: Json) => void, reject, timer, method });
      const payload: Json = { id, method, params };
      if (sessionId) payload.sessionId = sessionId;
      try {
        this.ws.send(JSON.stringify(payload));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new CdpError(`${method}: send failed: ${(e as Error).message}`, method));
      }
    });
  }

  on(method: string, handler: EventHandler): () => void {
    let set = this.handlers.get(method);
    if (!set) {
      set = new Set();
      this.handlers.set(method, set);
    }
    set.add(handler);
    return () => set!.delete(handler);
  }

  /** Resolve with the first matching event's params (optionally filtered by session), or reject on timeout. */
  waitFor(method: string, opts: { sessionId?: string; timeoutMs?: number; filter?: (p: Json) => boolean } = {}): Promise<Json> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        off();
        reject(new CdpError(`Timed out waiting for ${method}`, method));
      }, opts.timeoutMs ?? COMMAND_TIMEOUT_MS);
      const off = this.on(method, (params, sid) => {
        if (opts.sessionId && sid !== opts.sessionId) return;
        if (opts.filter && !opts.filter(params)) return;
        clearTimeout(timer);
        off();
        resolve(params);
      });
    });
  }

  close(): void {
    this.teardown("closed");
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }

  private teardown(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new CdpError(`${p.method}: ${reason}`, p.method));
    }
    this.pending.clear();
    for (const cb of this.onCloseCbs) {
      try {
        cb();
      } catch {
        /* ignore */
      }
    }
    this.onCloseCbs = [];
  }
}

// ---------------------------------------------------------------------------
// Headless Chrome manager
// ---------------------------------------------------------------------------
export interface HeadlessChromeOptions {
  chromePath?: string | null;
  port?: number;
  /** Profile dir, e.g. <dataDir>/chrome-profile. */
  userDataDir: string;
  idleMs?: number;
  /** false → a visible window (so the owner can log in once); default true. */
  headless?: boolean;
  /**
   * Keep session cookies (what most logins use) across browser restarts. Chrome writes them to
   * the profile but deletes them at the next startup unless it is told to restore the last
   * session, so this launches with `--restore-last-session` and closes every tab on shutdown
   * (nothing is left to re-open; only the cookies come back).
   */
  keepSessionCookies?: boolean;
  log?: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

export interface PageInfo {
  url: string;
  title: string;
}

/** A short-lived extra tab (own target + session): work in it leaves the shared page untouched. */
export interface CdpTab {
  navigate(url: string, timeoutMs?: number): Promise<PageInfo & { loaded: boolean }>;
  evaluate<T = unknown>(expression: string, timeoutMs?: number): Promise<T>;
  info(): Promise<PageInfo>;
  /** Serialised DOM as rendered right now (scripts have run), capped at `maxChars`. */
  html(maxChars?: number): Promise<string>;
}

interface VersionInfo {
  webSocketDebuggerUrl?: string;
  Browser?: string;
}

async function fetchVersion(port: number, timeoutMs = 1500): Promise<VersionInfo | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) return null;
    return (await res.json()) as VersionInfo;
  } catch {
    return null;
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** JS snippet helpers evaluated in the page. `sel` is JSON-encoded by the caller. */
const BASE_JS = {
  text: (maxChars: number) => `(() => { const t = (document.body && document.body.innerText) || ''; return t.length > ${maxChars} ? t.slice(0, ${maxChars}) + '\\n…[text clipped]' : t; })()`,
  info: `(() => ({ url: location.href, title: document.title }))()`,
  rect: (sel: string) => `(() => {
    const el = document.querySelector(${sel});
    if (!el) return { error: 'no element matches selector' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    if (!r.width && !r.height) return { error: 'element has no size (hidden?)' };
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, tag: el.tagName.toLowerCase(), text: (el.innerText || el.value || '').slice(0, 80) };
  })()`,
  focus: (sel: string, clear: boolean) => `(() => {
    const el = document.querySelector(${sel});
    if (!el) return { error: 'no element matches selector' };
    el.scrollIntoView({ block: 'center' });
    el.focus();
    const editable = el.isContentEditable || /^(input|textarea)$/i.test(el.tagName);
    if (!editable) return { error: 'element is not an input, textarea or contenteditable (' + el.tagName.toLowerCase() + ')' };
    if (${clear ? "true" : "false"}) {
      if (el.isContentEditable) el.textContent = '';
      else { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
    }
    return { ok: true, tag: el.tagName.toLowerCase() };
  })()`,
};


// ---------------------------------------------------------------------------
// Agent snapshot / act (refs are held in window.__jarvisRefs, rebuilt per snapshot)
// ---------------------------------------------------------------------------
export const SNAPSHOT_MAX = 150;
export type ActAction = "click" | "type" | "select" | "check" | "hover" | "press";

export interface SnapshotItem {
  ref: string;
  tag: string;
  role?: string;
  type?: string;
  text?: string;
  label?: string;
  placeholder?: string;
  value?: string;
  href?: string;
  checked?: boolean;
  disabled?: boolean;
  options?: string[];
  /** Clicking/pressing Enter submits a form (submit button, or input inside a form). */
  submit?: boolean;
  /** Heading level for h1–h3 (salient, not interactive). */
  heading?: number;
}
export interface RawSnapshot {
  url: string;
  title: string;
  items: SnapshotItem[];
  truncated: boolean;
}
export interface RefInfo extends SnapshotItem {
  x: number;
  y: number;
}

const SNAPSHOT_JS_LIB = `
  const Q = 'a[href],button,input:not([type=hidden]),select,textarea,[role=button],[role=link],[role=tab],[role=menuitem],[role=checkbox],[role=switch],[role=option],[contenteditable=true],summary,h1,h2,h3';
  const vis = (el) => { const r = el.getBoundingClientRect(); if (!r.width || !r.height) return false; const s = getComputedStyle(el); return s.visibility !== 'hidden' && s.display !== 'none' && s.opacity !== '0'; };
  const clip = (s, n) => { s = (s || '').replace(/\\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n - 1) + '…' : s; };
  const labelOf = (el) => {
    const aria = el.getAttribute('aria-label'); if (aria) return clip(aria, 80);
    const lb = el.getAttribute('aria-labelledby'); if (lb) { const t = lb.split(/\\s+/).map(id => document.getElementById(id)?.innerText || '').join(' '); if (t.trim()) return clip(t, 80); }
    if (el.id) { const l = document.querySelector('label[for="' + CSS.escape(el.id) + '"]'); if (l) return clip(l.innerText, 80); }
    const wrap = el.closest('label'); if (wrap) return clip(wrap.innerText, 80);
    return clip(el.getAttribute('title') || el.getAttribute('name') || '', 80) || undefined;
  };
  const describe = (el) => {
    const tag = el.tagName.toLowerCase(); const type = (el.getAttribute('type') || '').toLowerCase() || undefined;
    const o = { tag };
    const role = el.getAttribute('role'); if (role) o.role = role;
    if (type) o.type = type;
    if (/^h[1-3]$/.test(tag)) o.heading = Number(tag[1]);
    const txt = clip(tag === 'select' ? '' : (el.innerText || el.textContent || el.getAttribute('alt') || ''), 100); if (txt) o.text = txt;
    const lab = labelOf(el); if (lab && lab !== txt) o.label = lab;
    const ph = el.getAttribute('placeholder'); if (ph) o.placeholder = clip(ph, 60);
    if (tag === 'input' || tag === 'textarea') { if (type === 'password') { if (el.value) o.value = '••••'; } else if (type === 'checkbox' || type === 'radio') o.checked = !!el.checked; else if (el.value) o.value = clip(el.value, 60); }
    if (role === 'checkbox' || role === 'switch') o.checked = el.getAttribute('aria-checked') === 'true';
    if (tag === 'select') { o.options = [...el.options].slice(0, 12).map(x => clip(x.textContent, 40)); o.value = clip(el.options[el.selectedIndex]?.textContent || '', 40) || undefined; }
    if (tag === 'a') { const h = el.getAttribute('href'); if (h && !h.startsWith('javascript:')) o.href = clip(el.href, 120); }
    if (el.disabled || el.getAttribute('aria-disabled') === 'true') o.disabled = true;
    const inForm = !!el.form || !!el.closest('form');
    if ((tag === 'button' && (type || 'submit') === 'submit' && inForm) || (tag === 'input' && (type === 'submit' || type === 'image')) || (tag === 'input' && inForm && !/^(checkbox|radio|button|reset|file)$/.test(type || ''))) o.submit = true;
    return o;
  };
`;

/** JS snippets for the agent tools (all args pre-JSON-encoded). */
const AGENT_JS = {
  snapshot: (max: number) => `(() => { ${SNAPSHOT_JS_LIB}
    const M = new Map(); window.__jarvisRefs = M; const items = []; let n = 0; let truncated = false;
    for (const el of document.querySelectorAll(Q)) {
      if (!vis(el)) continue;
      if (items.length >= ${max}) { truncated = true; break; }
      const ref = 'e' + (++n); M.set(ref, el); items.push({ ref, ...describe(el) });
    }
    return { url: location.href, title: document.title, items, truncated };
  })()`,
  describe: (ref: string) => `(() => { ${SNAPSHOT_JS_LIB}
    const el = window.__jarvisRefs && window.__jarvisRefs.get(${ref});
    if (!el || !el.isConnected) return { error: 'stale ref' };
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const r = el.getBoundingClientRect();
    return { ref: ${ref}, ...describe(el), x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`,
  focusRef: (ref: string, clear: boolean) => `(() => {
    const el = window.__jarvisRefs && window.__jarvisRefs.get(${ref});
    if (!el || !el.isConnected) return { error: 'stale ref — call browser_snapshot again' };
    el.scrollIntoView({ block: 'center' }); el.focus();
    if (${clear ? "true" : "false"}) {
      if (el.isContentEditable) el.textContent = '';
      else if ('value' in el && !/^(checkbox|radio|submit|button)$/.test(el.type || '')) { el.value = ''; el.dispatchEvent(new Event('input', { bubbles: true })); }
      else return { error: 'element is not typeable (' + el.tagName.toLowerCase() + ')' };
    }
    return { ok: true };
  })()`,
  selectRef: (ref: string, want: string) => `(() => {
    const el = window.__jarvisRefs && window.__jarvisRefs.get(${ref});
    if (!el || !el.isConnected) return { error: 'stale ref — call browser_snapshot again' };
    if (el.tagName !== 'SELECT') return { error: 'element is not a <select>' };
    const w = ${want}.trim().toLowerCase();
    const opt = [...el.options].find(o => o.value.toLowerCase() === w) || [...el.options].find(o => o.textContent.trim().toLowerCase() === w) || [...el.options].find(o => o.textContent.toLowerCase().includes(w));
    if (!opt) return { error: 'no option matches "' + ${want} + '"; options: ' + [...el.options].map(o => o.textContent.trim()).slice(0, 20).join(' | ') };
    el.value = opt.value; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
    return { chosen: opt.textContent.trim() };
  })()`,
  checkRef: (ref: string, want: boolean) => `(() => {
    const el = window.__jarvisRefs && window.__jarvisRefs.get(${ref});
    if (!el || !el.isConnected) return { error: 'stale ref — call browser_snapshot again' };
    const cur = 'checked' in el ? !!el.checked : el.getAttribute('aria-checked') === 'true';
    if (cur !== ${want ? "true" : "false"}) el.click();
    return { checked: 'checked' in el ? !!el.checked : el.getAttribute('aria-checked') === 'true' };
  })()`,
  exists: (text: string, sel: string) => `(() => {
    const t = ${text}; const s = ${sel};
    if (s && !document.querySelector(s)) return false;
    if (t && !((document.body && document.body.innerText) || '').includes(t)) return false;
    return true;
  })()`,
  scroll: (ref: string, dir: string) => `(() => {
    const r = ${ref};
    if (r) { const el = window.__jarvisRefs && window.__jarvisRefs.get(r); if (!el || !el.isConnected) return { error: 'stale ref — call browser_snapshot again' }; el.scrollIntoView({ block: 'center' }); }
    else { const d = ${dir}; const h = innerHeight * 0.85; if (d === 'top') scrollTo(0, 0); else if (d === 'bottom') scrollTo(0, document.documentElement.scrollHeight); else scrollBy(0, d === 'up' ? -h : h); }
    return { y: scrollY, max: Math.max(0, document.documentElement.scrollHeight - innerHeight) };
  })()`,
};
const JS = { ...BASE_JS, ...AGENT_JS };

/** Pure: compact one-line-per-element text for the model. */
export function formatSnapshot(s: RawSnapshot, max = SNAPSHOT_MAX): string {
  const lines: string[] = [`${s.title || "(no title)"}\n${s.url}`];
  const items = s.items.slice(0, max);
  for (const it of items) {
    const kind = it.heading ? `h${it.heading}` : it.role ?? (it.tag === "input" ? `input:${it.type ?? "text"}` : it.tag);
    const parts: string[] = [`${it.ref} [${kind}]`];
    const title = it.text || it.label;
    if (title) parts.push(`"${title}"`);
    if (it.label && it.text && it.label !== it.text) parts.push(`label="${it.label}"`);
    if (it.placeholder) parts.push(`placeholder="${it.placeholder}"`);
    if (it.value !== undefined) parts.push(`value="${it.value}"`);
    if (it.checked !== undefined) parts.push(it.checked ? "checked" : "unchecked");
    if (it.options) parts.push(`options: ${it.options.join(" | ")}`);
    if (it.href) parts.push(`→ ${it.href}`);
    if (it.submit) parts.push("(submits form)");
    if (it.disabled) parts.push("(disabled)");
    lines.push(parts.join(" "));
  }
  if (!items.length) lines.push("(no interactive or salient elements visible)");
  if (s.truncated || s.items.length > max) lines.push(`… more elements not shown (limit ${max}); scroll or use browser_get_text.`);
  return lines.join("\n");
}

/** Pure: does this action amount to submitting a form (→ risk "send")? */
export function isSubmitAction(action: ActAction, el: Pick<SnapshotItem, "submit" | "tag" | "type"> | null, submitFlag?: boolean): boolean {
  if (submitFlag) return true;
  if (!el) return false;
  if (action === "press") return !!el.submit;
  if (action === "click") return !!el.submit && !(el.tag === "input" && el.type !== "submit" && el.type !== "image");
  return false;
}

/** Pure: find a snapshot item by label/text/placeholder (case-insensitive, prefers exact). */
export function findByLabel(items: SnapshotItem[], label: string): SnapshotItem | undefined {
  const w = label.trim().toLowerCase();
  const fields = (it: SnapshotItem) => [it.label, it.placeholder, it.text, it.value].filter((x): x is string => !!x).map((x) => x.toLowerCase());
  const editable = items.filter((it) => it.tag === "input" || it.tag === "textarea" || it.tag === "select" || it.role === "checkbox" || it.role === "switch");
  return editable.find((it) => fields(it).includes(w)) ?? editable.find((it) => fields(it).some((f) => f.includes(w)));
}

export class HeadlessChrome {
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private conn: CdpConnection | null = null;
  private sessionId: string | null = null;
  private targetId: string | null = null;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private starting: Promise<void> | null = null;
  private readonly port: number;
  private readonly idleMs: number;
  private readonly log: NonNullable<HeadlessChromeOptions["log"]>;
  /** True when we attached to a Chrome we did not launch (never killed by us, only disconnected). */
  private reused = false;

  constructor(private readonly opts: HeadlessChromeOptions) {
    this.port = opts.port ?? DEFAULT_CDP_PORT;
    this.idleMs = opts.idleMs ?? DEFAULT_IDLE_MS;
    this.log = opts.log ?? (() => {});
  }

  get isRunning(): boolean {
    return !!this.conn?.isOpen;
  }

  /** Ensure Chrome is up and a page session exists. Safe to call concurrently. */
  async ensure(): Promise<void> {
    this.touch();
    if (this.conn?.isOpen && this.sessionId) return;
    if (!this.starting) {
      this.starting = this.start().finally(() => {
        this.starting = null;
      });
    }
    await this.starting;
  }

  private async start(): Promise<void> {
    // Reuse a listener on our port when there is one (previous daemon run, or a crash left it up).
    let version = await fetchVersion(this.port);
    if (version?.webSocketDebuggerUrl) {
      // Chrome writes `<user-data-dir>/DevToolsActivePort` ("<port>\n<ws path>"). Only reuse a browser
      // that provably runs from OUR dedicated profile; never silently drive the user's own Chrome/Electron
      // that happens to be listening on the same port (it would have their real cookies and sessions).
      if (!isOurChrome(this.opts.userDataDir, this.port, version.webSocketDebuggerUrl)) {
        throw new CdpError(`Port ${this.port} is already in use by another browser that is not JARVIS's headless profile; refusing to attach. Quit it or change the browser port setting.`);
      }
      // A visible window was asked for but the leftover Chrome (ours, from an earlier run) is
      // headless: nobody could see it, so shut it down and launch a visible one below.
      if (this.opts.headless === false && /headless/i.test(version.Browser ?? "")) {
        this.log("info", "browser: leftover headless Chrome closed to open a visible window", { port: this.port });
        await this.shutDownLeftover(version.webSocketDebuggerUrl);
        version = null;
      }
    }
    if (version?.webSocketDebuggerUrl) {
      this.reused = true;
      this.log("info", "browser: reusing Chrome already listening", { port: this.port, browser: version.Browser });
    } else {
      const chromePath = this.opts.chromePath ?? findChrome();
      if (!chromePath) throw new CdpError("Google Chrome is not installed (looked in /Applications).");
      const argv = [
        chromePath,
        ...(this.opts.headless === false ? [] : ["--headless=new"]),
        `--remote-debugging-port=${this.port}`,
        `--user-data-dir=${this.opts.userDataDir}`,
        "--no-first-run",
        "--no-default-browser-check",
        "--window-size=1280,900",
        "--disable-gpu",
        "--disable-extensions",
        "--disable-background-networking",
        "--disable-sync",
        "--mute-audio",
        "--renderer-process-limit=2",
        ...(this.opts.keepSessionCookies ? ["--restore-last-session"] : []),
        "about:blank",
      ];
      try {
        this.proc = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.HOME ?? "" } });
      } catch (e) {
        throw new CdpError(`Could not launch Chrome: ${(e as Error).message}`);
      }
      this.reused = false;
      const proc = this.proc;
      proc.exited.then(() => {
        if (this.proc === proc) {
          this.log("info", "browser: Chrome exited");
          this.disposeConnection();
          this.proc = null;
        }
      });
      const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (proc.exitCode !== null) throw new CdpError(`Chrome exited immediately (code ${proc.exitCode}). Another instance may hold the profile dir, or the binary is damaged.`);
        version = await fetchVersion(this.port);
        if (version?.webSocketDebuggerUrl) break;
        await sleep(250);
      }
      if (!version?.webSocketDebuggerUrl) {
        this.killProcess();
        throw new CdpError(`Chrome did not open its DevTools port ${this.port} within ${LAUNCH_TIMEOUT_MS / 1000} s.`);
      }
      this.log("info", "browser: launched headless Chrome", { port: this.port, browser: version.Browser });
    }

    const conn = await CdpConnection.connect(version.webSocketDebuggerUrl);
    conn.onClose(() => {
      if (this.conn === conn) {
        this.conn = null;
        this.sessionId = null;
        this.targetId = null;
      }
    });
    this.conn = conn;
    try {
      // Newer Chrome rejects width/height on createTarget unless newWindow is set; size comes from the emulation override below.
      const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      this.targetId = targetId;
      const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      this.sessionId = sessionId;
      await conn.send("Page.enable", {}, sessionId);
      await conn.send("Runtime.enable", {}, sessionId);
      await conn.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId).catch(() => {});
      // Tabs brought back by --restore-last-session (after a crash) are never wanted: only the cookies are.
      if (!this.reused && this.opts.keepSessionCookies) await this.closePages(conn, targetId);
    } catch (e) {
      // Never leave a half-started browser behind: the next ensure() must start clean.
      this.disposeConnection();
      if (!this.reused) this.killProcess();
      throw e;
    }
    this.touch();
  }

  /** Ask a leftover Chrome from OUR profile to quit and wait for its DevTools port to go away. */
  private async shutDownLeftover(wsUrl: string): Promise<void> {
    try {
      const c = await CdpConnection.connect(wsUrl, 5000);
      await c.send("Browser.close", {}, undefined, 3000).catch(() => {});
      c.close();
    } catch {
      /* already going away */
    }
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && (await fetchVersion(this.port, 500))) await sleep(250);
    await sleep(500); // let it release the profile lock
  }

  /** Reset the idle timer. */
  private touch(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.conn || this.proc) {
        this.log("info", "browser: idle, shutting Chrome down", { idleMs: this.idleMs });
        void this.close();
      }
    }, this.idleMs);
    const t = this.idleTimer as unknown as { unref?: () => void };
    t.unref?.();
  }

  private session(): { conn: CdpConnection; sid: string } {
    if (!this.conn?.isOpen || !this.sessionId) throw new CdpError("Browser is not running — call browser_open first.");
    return { conn: this.conn, sid: this.sessionId };
  }

  /** Evaluate JS in the page and return the value (by value). Throws CdpError on page exceptions. */
  async evaluate<T = unknown>(expression: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    await this.ensure();
    return this.evaluateIn<T>(this.session().sid, expression, timeoutMs);
  }

  private async evaluateIn<T>(sid: string, expression: string, timeoutMs = COMMAND_TIMEOUT_MS): Promise<T> {
    const { conn } = this.session();
    const res = await conn.send<{ result?: { type: string; value?: unknown; description?: string; subtype?: string }; exceptionDetails?: { text?: string; exception?: { description?: string } } }>(
      "Runtime.evaluate",
      { expression, returnByValue: true, awaitPromise: true, timeout: timeoutMs - 1000 },
      sid,
      timeoutMs,
    );
    if (res.exceptionDetails) {
      const d = res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "script threw";
      throw new CdpError(`Page script error: ${d.split("\n")[0]}`);
    }
    const r = res.result;
    if (!r) return undefined as T;
    if (r.type === "undefined") return undefined as T;
    if ("value" in r) return r.value as T;
    return (r.description ?? `[${r.type}${r.subtype ? ` ${r.subtype}` : ""}]`) as T;
  }

  async navigate(url: string, timeoutMs = NAVIGATE_TIMEOUT_MS): Promise<PageInfo & { loaded: boolean }> {
    await this.ensure();
    return this.navigateIn(this.session().sid, url, timeoutMs);
  }

  private async navigateIn(sid: string, url: string, timeoutMs = NAVIGATE_TIMEOUT_MS): Promise<PageInfo & { loaded: boolean }> {
    const { conn } = this.session();
    const loadP = conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs }).then(() => true, () => false);
    const nav = await conn.send<{ errorText?: string; frameId?: string }>("Page.navigate", { url }, sid, timeoutMs);
    if (nav.errorText) {
      loadP.catch(() => {});
      throw new CdpError(`Navigation failed: ${nav.errorText}${nav.errorText.includes("NAME_NOT_RESOLVED") ? " (DNS lookup failed)" : ""}`);
    }
    const loaded = await loadP;
    await sleep(loaded ? 350 : 0); // let late JS settle
    const info = await this.evaluateIn<PageInfo>(sid, JS.info).catch(() => ({ url, title: "" }));
    this.touch();
    return { ...info, loaded };
  }

  /**
   * Run `fn` in a temporary extra tab and close it afterwards. The shared page (the one the
   * browser_* tools drive) is not navigated, so background work never disturbs an agent session.
   */
  async withTab<T>(fn: (tab: CdpTab) => Promise<T>): Promise<T> {
    await this.ensure();
    const { conn } = this.session();
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    try {
      const { sessionId: sid } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
      await conn.send("Page.enable", {}, sid);
      await conn.send("Runtime.enable", {}, sid);
      const tab: CdpTab = {
        navigate: (url, timeoutMs) => this.navigateIn(sid, url, timeoutMs),
        evaluate: <V = unknown>(expression: string, timeoutMs?: number) => this.evaluateIn<V>(sid, expression, timeoutMs),
        info: async () => (await this.evaluateIn<PageInfo>(sid, JS.info)) ?? { url: "", title: "" },
        html: async (maxChars = 3_000_000) => {
          const h = await this.evaluateIn<string>(sid, `(() => { const h = document.documentElement ? document.documentElement.outerHTML : ''; return h.length > ${Math.floor(maxChars)} ? h.slice(0, ${Math.floor(maxChars)}) : h; })()`);
          return typeof h === "string" ? h : "";
        },
      };
      return await fn(tab);
    } finally {
      this.touch();
      if (this.conn?.isOpen) await this.conn.send("Target.closeTarget", { targetId }, undefined, 3000).catch(() => {});
    }
  }

  /** Close every page target except `keep` (best effort). */
  private async closePages(conn: CdpConnection, keep?: string | null): Promise<void> {
    type Targets = { targetInfos?: { targetId: string; type: string }[] };
    const { targetInfos = [] } = await conn.send<Targets>("Target.getTargets", {}, undefined, 3000).catch((): Targets => ({}));
    for (const t of targetInfos) {
      if (t.type !== "page" || t.targetId === keep) continue;
      await conn.send("Target.closeTarget", { targetId: t.targetId }, undefined, 3000).catch(() => {});
    }
  }

  async info(): Promise<PageInfo> {
    const i = await this.evaluate<PageInfo>(JS.info);
    return i ?? { url: "", title: "" };
  }

  async text(maxChars = 40_000): Promise<string> {
    const t = await this.evaluate<string>(JS.text(maxChars));
    return typeof t === "string" ? t : "";
  }

  async screenshot(opts: { format?: "png" | "jpeg"; quality?: number; fullPage?: boolean } = {}): Promise<{ dataBase64: string; mediaType: "image/png" | "image/jpeg" }> {
    await this.ensure();
    const { conn, sid } = this.session();
    const format = opts.format ?? "jpeg";
    const params: Json = { format, captureBeyondViewport: !!opts.fullPage };
    if (format === "jpeg") params.quality = opts.quality ?? 70;
    if (opts.fullPage) {
      type Metrics = { contentSize?: { width: number; height: number } };
      const m = await conn.send<Metrics>("Page.getLayoutMetrics", {}, sid).catch((): Metrics => ({}));
      const cs = m.contentSize;
      if (cs) params.clip = { x: 0, y: 0, width: Math.min(cs.width, 1280), height: Math.min(cs.height, 6000), scale: 1 };
    }
    const res = await conn.send<{ data: string }>("Page.captureScreenshot", params, sid, 30_000);
    this.touch();
    return { dataBase64: res.data, mediaType: format === "png" ? "image/png" : "image/jpeg" };
  }

  async click(selector: string): Promise<{ tag: string; text: string }> {
    await this.ensure();
    const rect = await this.evaluate<{ error?: string; x?: number; y?: number; tag?: string; text?: string }>(JS.rect(JSON.stringify(selector)));
    if (!rect || rect.error || typeof rect.x !== "number" || typeof rect.y !== "number") throw new CdpError(rect?.error ?? "could not locate element");
    const { conn, sid } = this.session();
    const base = { x: rect.x, y: rect.y, button: "left", clickCount: 1 };
    await conn.send("Input.dispatchMouseEvent", { type: "mouseMoved", x: rect.x, y: rect.y }, sid);
    await conn.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base }, sid);
    await conn.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base }, sid);
    await sleep(300);
    this.touch();
    return { tag: rect.tag ?? "", text: rect.text ?? "" };
  }

  async type(selector: string, text: string, opts: { submit?: boolean; clear?: boolean } = {}): Promise<void> {
    await this.ensure();
    const f = await this.evaluate<{ error?: string; ok?: boolean }>(JS.focus(JSON.stringify(selector), opts.clear !== false));
    if (!f || f.error) throw new CdpError(f?.error ?? "could not focus element");
    const { conn, sid } = this.session();
    await conn.send("Input.insertText", { text }, sid);
    if (opts.submit) {
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
      const loadP = conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs: 8000 }).catch(() => null);
      await conn.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", unmodifiedText: "\r", ...key }, sid);
      await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...key }, sid);
      await loadP;
      await sleep(300);
    }
    this.touch();
  }


  /** Snapshot the live DOM: numbered refs (e1…) kept in a page-side map. */
  async snapshot(max = SNAPSHOT_MAX): Promise<RawSnapshot> {
    await this.ensure();
    const r = await this.evaluate<RawSnapshot>(JS.snapshot(max));
    this.touch();
    return r ?? { url: "", title: "", items: [], truncated: false };
  }

  /** Describe the element behind a ref (null when the ref is stale). */
  async describeRef(ref: string): Promise<RefInfo | null> {
    const r = await this.evaluate<RefInfo | { error: string }>(JS.describe(JSON.stringify(ref)));
    return r && !("error" in r) ? r : null;
  }

  /** Dispatch a real action on a ref. Returns a short description of what was done. */
  async act(ref: string, action: ActAction, opts: { text?: string; submit?: boolean } = {}): Promise<string> {
    await this.ensure();
    const info = await this.describeRef(ref);
    if (!info) throw new CdpError(`Ref ${ref} is stale or unknown — call browser_snapshot again.`);
    const { conn, sid } = this.session();
    const label = info.label || info.text || `<${info.tag}>`;
    const mouse = async (type: string, extra: Json = {}) => conn.send("Input.dispatchMouseEvent", { type, x: info.x, y: info.y, ...extra }, sid);
    const pressKey = async (key: string) => {
      const map: Record<string, { code: string; vk: number; text?: string }> = {
        Enter: { code: "Enter", vk: 13, text: "\r" }, Tab: { code: "Tab", vk: 9 }, Escape: { code: "Escape", vk: 27 }, Backspace: { code: "Backspace", vk: 8 },
        ArrowDown: { code: "ArrowDown", vk: 40 }, ArrowUp: { code: "ArrowUp", vk: 38 }, ArrowLeft: { code: "ArrowLeft", vk: 37 }, ArrowRight: { code: "ArrowRight", vk: 39 }, " ": { code: "Space", vk: 32, text: " " },
      };
      const k = map[key];
      if (!k) throw new CdpError(`Unsupported key "${key}" (use Enter, Tab, Escape, Backspace, Arrow*, Space)`);
      const base = { key: key === " " ? " " : key, code: k.code, windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk };
      const loadP = key === "Enter" ? conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs: 8000 }).catch(() => null) : Promise.resolve(null);
      await conn.send("Input.dispatchKeyEvent", { type: k.text ? "keyDown" : "rawKeyDown", ...base, ...(k.text ? { text: k.text, unmodifiedText: k.text } : {}) }, sid);
      await conn.send("Input.dispatchKeyEvent", { type: "keyUp", ...base }, sid);
      await loadP;
    };
    let done: string;
    switch (action) {
      case "click": {
        const loadP = conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs: 5000 }).catch(() => null);
        await mouse("mouseMoved");
        await mouse("mousePressed", { button: "left", clickCount: 1 });
        await mouse("mouseReleased", { button: "left", clickCount: 1 });
        await Promise.race([loadP, sleep(1200)]);
        done = `Clicked ${ref} "${label}"`;
        break;
      }
      case "hover":
        await mouse("mouseMoved");
        done = `Hovering ${ref} "${label}"`;
        break;
      case "type": {
        const f = await this.evaluate<{ error?: string }>(JS.focusRef(JSON.stringify(ref), true));
        if (f?.error) throw new CdpError(f.error);
        await conn.send("Input.insertText", { text: opts.text ?? "" }, sid);
        if (opts.submit) await pressKey("Enter");
        done = `Typed ${(opts.text ?? "").length} chars into ${ref} "${label}"${opts.submit ? " and pressed Enter" : ""}`;
        break;
      }
      case "select": {
        const r = await this.evaluate<{ error?: string; chosen?: string }>(JS.selectRef(JSON.stringify(ref), JSON.stringify(opts.text ?? "")));
        if (r?.error) throw new CdpError(r.error);
        done = `Selected "${r?.chosen}" in ${ref} "${label}"`;
        break;
      }
      case "check": {
        const r = await this.evaluate<{ error?: string; checked?: boolean }>(JS.checkRef(JSON.stringify(ref), opts.text === "false" ? false : true));
        if (r?.error) throw new CdpError(r.error);
        done = `${r?.checked ? "Checked" : "Unchecked"} ${ref} "${label}"`;
        break;
      }
      case "press": {
        await this.evaluate(JS.focusRef(JSON.stringify(ref), false));
        await pressKey(opts.text || "Enter");
        done = `Pressed ${opts.text || "Enter"} on ${ref} "${label}"`;
        break;
      }
      default:
        throw new CdpError(`Unknown action ${String(action)}`);
    }
    await sleep(250);
    this.touch();
    return done;
  }

  /** Poll until text/selector appears (or just wait ms). Returns true when the condition was met. */
  async waitFor(cond: { text?: string; selector?: string; ms?: number }): Promise<boolean> {
    await this.ensure();
    const deadline = Date.now() + Math.min(Math.max(cond.ms ?? 10_000, 50), 30_000);
    if (!cond.text && !cond.selector) {
      await sleep(deadline - Date.now());
      return true;
    }
    const expr = JS.exists(JSON.stringify(cond.text ?? ""), JSON.stringify(cond.selector ?? ""));
    while (Date.now() < deadline) {
      if (await this.evaluate<boolean>(expr).catch(() => false)) return true;
      await sleep(300);
    }
    return false;
  }

  async back(): Promise<PageInfo> {
    await this.ensure();
    const { conn, sid } = this.session();
    const loadP = conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs: 8000 }).catch(() => null);
    await this.evaluate("setTimeout(() => history.back(), 0); true").catch(() => {}); // evaluate must not race the navigation
    await Promise.race([loadP, sleep(3000)]);
    await sleep(300);
    return this.info();
  }

  async scroll(opts: { direction?: "up" | "down" | "top" | "bottom"; ref?: string }): Promise<string> {
    await this.ensure();
    const r = await this.evaluate<{ error?: string; y: number; max: number }>(JS.scroll(JSON.stringify(opts.ref ?? ""), JSON.stringify(opts.direction ?? "down")));
    if (r?.error) throw new CdpError(r.error);
    this.touch();
    return `Scrolled to y=${Math.round(r.y)} of ${Math.round(r.max)}`;
  }

  private disposeConnection(): void {
    if (this.conn) {
      const c = this.conn;
      this.conn = null;
      try {
        c.close();
      } catch {
        /* ignore */
      }
    }
    this.sessionId = null;
    this.targetId = null;
  }

  private killProcess(): void {
    const p = this.proc;
    this.proc = null;
    if (!p) return;
    try {
      p.kill("SIGTERM");
    } catch {
      /* ignore */
    }
    setTimeout(() => {
      try {
        if (p.exitCode === null) p.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 2000);
  }

  /** Close the page and shut Chrome down (only kills a Chrome we launched). */
  async close(): Promise<void> {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    const conn = this.conn;
    if (conn?.isOpen) {
      try {
        // With keepSessionCookies the next launch restores "the last session": leave no tab in it.
        if (!this.reused && this.opts.keepSessionCookies) await this.closePages(conn, this.targetId);
        if (this.targetId) await conn.send("Target.closeTarget", { targetId: this.targetId }, undefined, 3000).catch(() => {});
        if (!this.reused) await conn.send("Browser.close", {}, undefined, 3000).catch(() => {});
      } catch {
        /* ignore */
      }
    }
    this.disposeConnection();
    if (!this.reused) this.killProcess();
  }
}
