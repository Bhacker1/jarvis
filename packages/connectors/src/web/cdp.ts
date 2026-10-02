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
  log?: (level: "debug" | "info" | "warn" | "error", msg: string, extra?: Record<string, unknown>) => void;
}

export interface PageInfo {
  url: string;
  title: string;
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
const JS = {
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
      this.reused = true;
      this.log("info", "browser: reusing Chrome already listening", { port: this.port, browser: version.Browser });
    } else {
      const chromePath = this.opts.chromePath ?? findChrome();
      if (!chromePath) throw new CdpError("Google Chrome is not installed (looked in /Applications).");
      const argv = [
        chromePath,
        "--headless=new",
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
    const { targetId } = await conn.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", width: 1280, height: 900 });
    this.targetId = targetId;
    const { sessionId } = await conn.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    this.sessionId = sessionId;
    await conn.send("Page.enable", {}, sessionId);
    await conn.send("Runtime.enable", {}, sessionId);
    await conn.send("Emulation.setDeviceMetricsOverride", { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, sessionId).catch(() => {});
    this.touch();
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
    const { conn, sid } = this.session();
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
    const { conn, sid } = this.session();
    const loadP = conn.waitFor("Page.loadEventFired", { sessionId: sid, timeoutMs }).then(() => true, () => false);
    const nav = await conn.send<{ errorText?: string; frameId?: string }>("Page.navigate", { url }, sid, timeoutMs);
    if (nav.errorText) {
      loadP.catch(() => {});
      throw new CdpError(`Navigation failed: ${nav.errorText}${nav.errorText.includes("NAME_NOT_RESOLVED") ? " (DNS lookup failed)" : ""}`);
    }
    const loaded = await loadP;
    await sleep(loaded ? 350 : 0); // let late JS settle
    const info = await this.evaluate<PageInfo>(JS.info).catch(() => ({ url, title: "" }));
    this.touch();
    return { ...info, loaded };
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
