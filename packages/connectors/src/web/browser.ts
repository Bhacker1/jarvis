// browser connector — a real (headless) Chrome driven over the DevTools protocol.
// One instance per daemon, dedicated profile under <dataDir>/chrome-profile,
// auto-closed after 5 minutes idle (16 GB Mac: never leave Chrome running).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { clipText, errorResult, textResult } from "../_util/web-fetch";
import { type ActAction, CdpError, DEFAULT_CDP_PORT, DEFAULT_IDLE_MS, findByLabel, findChrome, formatSnapshot, HeadlessChrome, isSubmitAction, SNAPSHOT_MAX } from "./cdp";

let instance: HeadlessChrome | null = null;
let instanceKey: string | null = null;
let ephemeralDir: string | null = null;
/** Set while a visible window is held open for the owner (withVisibleBrowser): every caller gets that instance. */
let pinned: HeadlessChrome | null = null;

type BrowserCtx = Pick<ToolContext, "dataDir" | "log" | "getSetting">;

/**
 * Settings: browser.headless (default true) · browser.persistProfile (default true → <dataDir>/chrome-profile keeps logins)
 * · browser.keepSessionCookies (default true with a persistent profile: session-cookie logins survive Chrome restarts).
 */
export function browserSettings(ctx: Pick<ToolContext, "getSetting">): { headless: boolean; persistProfile: boolean; keepSessionCookies: boolean } {
  const persistProfile = ctx.getSetting<boolean>("browser.persistProfile", true) !== false;
  return {
    headless: ctx.getSetting<boolean>("browser.headless", true) !== false,
    persistProfile,
    keepSessionCookies: persistProfile && ctx.getSetting<boolean>("browser.keepSessionCookies", true) !== false,
  };
}

function profileDir(ctx: BrowserCtx, persistProfile: boolean): string {
  return persistProfile ? join(ctx.dataDir, "chrome-profile") : (ephemeralDir ??= mkdtempSync(join(tmpdir(), "jarvis-chrome-")));
}

function create(ctx: BrowserCtx, dir: string, headless: boolean, keepSessionCookies: boolean): HeadlessChrome {
  const idleMin = Number(ctx.getSetting<number>("browser.idleMinutes", DEFAULT_IDLE_MS / 60_000));
  return new HeadlessChrome({
    userDataDir: dir,
    headless,
    keepSessionCookies,
    port: Number(ctx.getSetting<number>("browser.port", DEFAULT_CDP_PORT)) || DEFAULT_CDP_PORT,
    idleMs: Number.isFinite(idleMin) && idleMin > 0 ? idleMin * 60_000 : DEFAULT_IDLE_MS,
    log: (level, msg, extra) => ctx.log(level, msg, extra),
  });
}

/** The shared browser for this process (created lazily; RAM-aware). */
export function getBrowser(ctx: BrowserCtx): HeadlessChrome {
  if (pinned) return pinned;
  const { headless, persistProfile, keepSessionCookies } = browserSettings(ctx);
  const dir = profileDir(ctx, persistProfile);
  const key = `${dir}|${headless}|${keepSessionCookies}`;
  if (instance && instanceKey === key) return instance;
  if (instance) void instance.close();
  instance = create(ctx, dir, headless, keepSessionCookies);
  instanceKey = key;
  return instance;
}

/**
 * Run `fn` with a VISIBLE Chrome window on the dedicated profile, so the owner can do something
 * only a person can (complete a single sign-on). One Chrome may hold the profile at a time, so a
 * running headless instance is shut down first (awaited), every other getBrowser() caller shares
 * the visible window while it is open, and afterwards the window is closed again unless the
 * owner's own setting is browser.headless=false.
 */
export async function withVisibleBrowser<T>(ctx: BrowserCtx, fn: (b: HeadlessChrome) => Promise<T>): Promise<T> {
  if (pinned) throw new Error("A visible browser window is already open for another sign-in.");
  const { headless, persistProfile, keepSessionCookies } = browserSettings(ctx);
  const dir = profileDir(ctx, persistProfile);
  const key = `${dir}|false|${keepSessionCookies}`;
  if (!instance || instanceKey !== key) {
    const old = instance;
    instance = null;
    instanceKey = null;
    if (old) await old.close();
    instance = create(ctx, dir, false, keepSessionCookies);
    instanceKey = key;
  }
  const b = instance;
  pinned = b;
  try {
    return await fn(b);
  } finally {
    pinned = null;
    if (headless && instance === b) {
      instance = null;
      instanceKey = null;
      await b.close().catch(() => {});
    }
  }
}

/** Shut the shared browser down (daemon shutdown hook). */
export async function closeBrowser(): Promise<void> {
  const b = instance;
  instance = null;
  instanceKey = null;
  pinned = null;
  if (b) await b.close();
  if (ephemeralDir) {
    rmSync(ephemeralDir, { recursive: true, force: true });
    ephemeralDir = null;
  }
}

function fail(e: unknown, what: string): ToolResult {
  const msg = e instanceof CdpError || e instanceof Error ? e.message : String(e);
  const hint = /not installed/i.test(msg) ? " Install Google Chrome in /Applications to enable the browser connector." : "";
  return errorResult(`${what}: ${msg}${hint}`);
}

const selectorField = z.string().min(1).describe("CSS selector of the target element (e.g. 'button[type=submit]', '#search', 'a.next'). Use browser_eval to inspect the DOM when unsure.");

const openSchema = z.object({
  url: z.string().min(1).describe("Absolute URL to load. 'https://' is assumed when missing."),
  maxChars: z.number().int().min(200).max(40_000).default(6000).describe("How many characters of page text to return (default 6000)."),
});
const textSchema = z.object({
  maxChars: z.number().int().min(200).max(40_000).default(20_000).describe("Cap on returned text (default 20000)."),
});
const screenshotSchema = z.object({
  fullPage: z.boolean().default(false).describe("Capture the whole page (up to 6000px tall) instead of the 1280×900 viewport."),
  format: z.enum(["jpeg", "png"]).default("jpeg").describe("jpeg (smaller, default) or png (lossless)."),
});
const clickSchema = z.object({ selector: selectorField });
const typeSchema = z.object({
  selector: selectorField,
  text: z.string().describe("Text to type into the focused input/textarea/contenteditable."),
  submit: z.boolean().default(false).describe("Press Enter after typing (submits forms / search boxes)."),
  clear: z.boolean().default(true).describe("Clear the field before typing (default true)."),
});
const evalSchema = z.object({
  js: z.string().min(1).describe("JavaScript expression evaluated in the page (await is allowed). The result is serialised by value and returned as JSON; return strings/arrays/objects, not DOM nodes."),
});

async function openPage(ctx: ToolContext, input: z.infer<typeof openSchema>): Promise<ToolResult> {
  const url = /^[a-z][a-z0-9+.-]*:\/\//i.test(input.url.trim()) ? input.url.trim() : `https://${input.url.trim()}`;
  const b = getBrowser(ctx);
  try {
    const info = await b.navigate(url);
    const text = await b.text(input.maxChars);
    const head = `${info.title || "(no title)"}\n${info.url}${info.loaded ? "" : "\n(note: load event did not fire within 30 s — content may be partial)"}`;
    return textResult(`${head}\n\n${text || "(page has no visible text yet — try browser_screenshot or browser_eval)"}`, `Opened ${info.title || info.url}`);
  } catch (e) {
    return fail(e, `Could not open ${url}`);
  }
}

const browserOpen: Tool<z.infer<typeof openSchema>> = {
  name: "browser_open",
  description:
    "Open a URL in the headless Chrome browser (runs JavaScript, so it works for dynamic sites that http_get cannot read) and return the page title, final URL and a text excerpt. The page stays open for follow-up browser_* calls. Chrome is started on demand and closed after 5 idle minutes.",
  inputSchema: openSchema,
  risk: "read",
  run: openPage,
};

const browserGetText: Tool<z.infer<typeof textSchema>> = {
  name: "browser_get_text",
  description: "Return the visible text (innerText) of the page currently open in the headless browser, plus its title and URL. Call after browser_open / browser_click when you need more than the initial excerpt.",
  inputSchema: textSchema,
  risk: "read",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const info = await b.info();
      const text = await b.text(input.maxChars);
      return textResult(`${info.title || "(no title)"}\n${info.url}\n\n${clipText(text, input.maxChars) || "(no visible text)"}`, `Text of ${info.title || info.url}`);
    } catch (e) {
      return fail(e, "Could not read page text");
    }
  },
};

const browserScreenshot: Tool<z.infer<typeof screenshotSchema>> = {
  name: "browser_screenshot",
  description: "Take a screenshot of the page currently open in the headless browser and return it as an image, so you can see layout, charts or anything text extraction misses.",
  inputSchema: screenshotSchema,
  risk: "read",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const info = await b.info();
      const shot = await b.screenshot({ format: input.format, fullPage: input.fullPage });
      return {
        content: [
          { type: "text", text: `Screenshot of ${info.url}${input.fullPage ? " (full page)" : " (viewport 1280×900)"}` },
          { type: "image", mediaType: shot.mediaType, dataBase64: shot.dataBase64 },
        ],
        summary: `Screenshot of ${info.title || info.url}`,
      };
    } catch (e) {
      return fail(e, "Screenshot failed");
    }
  },
};

const browserClick: Tool<z.infer<typeof clickSchema>> = {
  name: "browser_click",
  description: "Click the first element matching a CSS selector in the open page (scrolls it into view, real mouse events). Returns the element clicked and the page title/URL afterwards. Use for links, buttons, tabs, cookie banners.",
  inputSchema: clickSchema,
  risk: "write",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const el = await b.click(input.selector);
      const info = await b.info();
      return textResult(`Clicked <${el.tag}>${el.text ? ` "${el.text}"` : ""}.\nNow at: ${info.title || "(no title)"} — ${info.url}`, `Clicked ${input.selector}`);
    } catch (e) {
      return fail(e, `Click on ${input.selector} failed`);
    }
  },
};

const browserType: Tool<z.infer<typeof typeSchema>> = {
  name: "browser_type",
  description: "Focus an input/textarea/contenteditable by CSS selector and type text into it (optionally pressing Enter to submit). Use for search boxes, login forms, comment fields. Returns the page title/URL afterwards.",
  inputSchema: typeSchema,
  risk: "write",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      await b.type(input.selector, input.text, { submit: input.submit, clear: input.clear });
      const info = await b.info();
      return textResult(`Typed ${input.text.length} chars into ${input.selector}${input.submit ? " and pressed Enter" : ""}.\nNow at: ${info.title || "(no title)"} — ${info.url}`, `Typed into ${input.selector}`);
    } catch (e) {
      return fail(e, `Typing into ${input.selector} failed`);
    }
  },
};

const browserEval: Tool<z.infer<typeof evalSchema>> = {
  name: "browser_eval",
  description:
    "Run arbitrary JavaScript inside the open page and return the result as JSON (e.g. extract structured data: [...document.querySelectorAll('h2')].map(h => h.textContent)). Powerful: it can change the page, submit forms or trigger requests as the logged-in profile, so it is treated like running code.",
  inputSchema: evalSchema,
  risk: "shell",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const value = await b.evaluate<unknown>(input.js);
      const text = value === undefined ? "undefined" : typeof value === "string" ? value : JSON.stringify(value, null, 1);
      return textResult(clipText(text ?? "null", 20_000), "browser_eval ok");
    } catch (e) {
      return fail(e, "browser_eval failed");
    }
  },
};


// ---------------------------------------------------------------------------
// Agent tools: snapshot → act → snapshot
// ---------------------------------------------------------------------------
const refField = z.string().regex(/^e\d+$/).describe("Element ref from the latest browser_snapshot (e.g. 'e12'). Refs are rebuilt on every snapshot.");
const actionField = z.enum(["click", "type", "select", "check", "hover", "press"]).describe("click a link/button; type into an input (text required); select an option (text = option label or value); check a checkbox/radio/switch (text 'false' to uncheck); hover; press a key on the element (text = Enter|Tab|Escape|ArrowDown…, default Enter).");

const snapshotSchema = z.object({
  max: z.number().int().min(10).max(SNAPSHOT_MAX).default(SNAPSHOT_MAX).describe(`Maximum elements to list (default ${SNAPSHOT_MAX}).`),
});
const actSchema = z.object({
  ref: refField,
  action: actionField,
  text: z.string().max(10_000).optional().describe("Text to type, option to select, key to press, or 'false' to uncheck."),
  submit: z.boolean().default(false).describe("After typing, press Enter to submit the form (requires approval)."),
});
const fillSchema = z.object({
  fields: z.array(z.object({
    ref: refField.optional(),
    label: z.string().min(1).optional().describe("Field label/placeholder/name from the snapshot, used when ref is omitted."),
    value: z.string().max(10_000).describe("Value to type / option to select / 'true'|'false' for checkboxes."),
  })).min(1).max(40),
  submit: z.boolean().default(false).describe("Submit the form afterwards (Enter in the last field) — requires approval."),
});
const waitSchema = z.object({
  text: z.string().min(1).optional().describe("Wait until this text is visible on the page."),
  selector: z.string().min(1).optional().describe("Wait until this CSS selector matches."),
  ms: z.number().int().min(50).max(30_000).default(10_000).describe("Timeout (or plain delay when no text/selector), max 30000."),
});
const scrollSchema = z.object({
  direction: z.enum(["up", "down", "top", "bottom"]).default("down").describe("Scroll one screen up/down, or to top/bottom."),
  ref: refField.optional().describe("Scroll this element into view instead."),
});

async function snapshotText(b: HeadlessChrome, max = SNAPSHOT_MAX): Promise<string> {
  return formatSnapshot(await b.snapshot(max), max);
}

const browserSnapshot: Tool<z.infer<typeof snapshotSchema>> = {
  name: "browser_snapshot",
  description:
    "List the interactive and salient elements of the open page as numbered refs (e1, e2 …): links, buttons, inputs/selects/textareas with labels, placeholders and current values, headings. Use the refs with browser_act / browser_fill_form. Call again after every action — refs are rebuilt and the page may have changed.",
  inputSchema: snapshotSchema,
  risk: "read",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      return textResult(await snapshotText(b, input.max), "Page snapshot");
    } catch (e) {
      return fail(e, "Snapshot failed");
    }
  },
};

async function doAct(ctx: ToolContext, input: z.infer<typeof actSchema>, allowSubmit: boolean): Promise<ToolResult> {
  const b = getBrowser(ctx);
  if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
  try {
    if (!allowSubmit) {
      const el = await b.describeRef(input.ref);
      if (!el) return errorResult(`Ref ${input.ref} is stale or unknown — call browser_snapshot again.`);
      if (isSubmitAction(input.action, el, input.submit)) return ctx.callTool("browser_submit", input); // → risk "send", host asks for approval
    }
    const done = await b.act(input.ref, input.action as ActAction, { text: input.text, submit: input.submit });
    const snap = await snapshotText(b, 60);
    return textResult(`${done}.\n\n${snap}`, done);
  } catch (e) {
    return fail(e, `${input.action} on ${input.ref} failed`);
  }
}

const browserAct: Tool<z.infer<typeof actSchema>> = {
  name: "browser_act",
  description:
    "Perform one action on an element ref from browser_snapshot: click, type, select, check, hover or press a key. Dispatches real input events. Returns what was done plus a fresh compact snapshot. If the action submits a form (submit button, Enter in a form field, submit:true) it is routed through browser_submit, which needs the user's approval.",
  inputSchema: actSchema,
  risk: "write",
  run: (ctx, input) => doAct(ctx, input, false),
};

const browserSubmit: Tool<z.infer<typeof actSchema>> = {
  name: "browser_submit",
  description:
    "Submit-flavoured browser action (clicking a submit button, pressing Enter in a form, type with submit:true). Same input as browser_act. Sends data to the site — purchases, bookings, sign-ups, messages — so it always asks the user first. Never submit payment details or passwords the user did not give in this conversation.",
  inputSchema: actSchema,
  risk: "send",
  run: (ctx, input) => doAct(ctx, input, true),
};

const browserFillForm: Tool<z.infer<typeof fillSchema>> = {
  name: "browser_fill_form",
  description:
    "Fill several form fields in one call, each by ref or by label/placeholder from the latest browser_snapshot (text inputs are typed, selects chosen, checkboxes set). With submit:true the form is submitted afterwards via browser_submit (needs approval); otherwise nothing is sent and you can browser_snapshot to verify before submitting.",
  inputSchema: fillSchema,
  risk: "write",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const snap = await b.snapshot();
      const log: string[] = [];
      let lastRef: string | null = null;
      for (const f of input.fields) {
        const item = f.ref ? snap.items.find((i) => i.ref === f.ref) : f.label ? findByLabel(snap.items, f.label) : undefined;
        if (!item) {
          log.push(`✗ ${f.ref ?? f.label ?? "?"}: no matching field in the snapshot`);
          continue;
        }
        const action: ActAction = item.tag === "select" ? "select" : item.type === "checkbox" || item.type === "radio" || item.role === "checkbox" || item.role === "switch" ? "check" : "type";
        log.push(`✓ ${await b.act(item.ref, action, { text: f.value })}`);
        lastRef = item.ref;
      }
      if (input.submit && lastRef) {
        const r = await ctx.callTool("browser_submit", { ref: lastRef, action: "press", text: "Enter" });
        return { ...r, content: [{ type: "text", text: `${log.join("\n")}\n\nSubmit: ${r.content.map((c) => (c.type === "text" ? c.text : "")).join("\n")}` }] };
      }
      return textResult(`${log.join("\n")}${input.submit ? "\n(nothing to submit — no field matched)" : "\n(not submitted)"}\n\n${await snapshotText(b, 60)}`, `Filled ${log.filter((l) => l.startsWith("✓")).length} field(s)`);
    } catch (e) {
      return fail(e, "Form fill failed");
    }
  },
};

const browserWait: Tool<z.infer<typeof waitSchema>> = {
  name: "browser_wait",
  description: "Wait until text or a CSS selector appears on the open page (or simply pause for ms). Use after actions that load content asynchronously.",
  inputSchema: waitSchema,
  risk: "read",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const ok = await b.waitFor(input);
      const info = await b.info();
      return textResult(`${ok ? "Condition met" : `Timed out after ${input.ms} ms (condition not met)`}.\nNow at: ${info.title || "(no title)"} — ${info.url}`, ok ? "wait: ok" : "wait: timeout");
    } catch (e) {
      return fail(e, "Wait failed");
    }
  },
};

const browserBack: Tool<Record<string, never>> = {
  name: "browser_back",
  description: "Go back one page in the browser history and return the new title/URL.",
  inputSchema: z.object({}) as unknown as z.ZodType<Record<string, never>>,
  risk: "read",
  async run(ctx) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const info = await b.back();
      return textResult(`Now at: ${info.title || "(no title)"} — ${info.url}`, "Went back");
    } catch (e) {
      return fail(e, "Back failed");
    }
  },
};

const browserScroll: Tool<z.infer<typeof scrollSchema>> = {
  name: "browser_scroll",
  description: "Scroll the open page one screen up/down, to top/bottom, or bring a ref into view; returns a fresh snapshot of what is now visible.",
  inputSchema: scrollSchema,
  risk: "read",
  async run(ctx, input) {
    const b = getBrowser(ctx);
    if (!b.isRunning) return errorResult("No page is open — call browser_open first.");
    try {
      const done = await b.scroll(input);
      return textResult(`${done}.\n\n${await snapshotText(b, 80)}`, done);
    } catch (e) {
      return fail(e, "Scroll failed");
    }
  },
};

export const browserConnector: Connector = {
  id: "browser",
  name: "Browser (headless Chrome)",
  category: "web",
  description: "Headless Google Chrome over the DevTools protocol: open pages, read text, screenshot, click, type and run JS. One instance, auto-closed after 5 idle minutes.",
  icon: "chrome",
  requirements: [
    { key: "browser.chrome", label: "Google Chrome", kind: "binary", help: "Install Google Chrome into /Applications (Chromium, Brave or Edge also work)." },
  ],
  status() {
    const chrome = findChrome();
    if (!chrome) return { state: "unavailable" as const, detail: "No Chromium-based browser found in /Applications (expected /Applications/Google Chrome.app).", missing: ["browser.chrome"] };
    return { state: "ready" as const, detail: `${chrome.split("/")[2]?.replace(/\.app$/, "") ?? "Chrome"} found${instance?.isRunning ? " — browser running" : ""}. Settings: browser.headless (default true; set false to log in once in a visible window), browser.persistProfile (default true: logins persist in the dedicated profile), browser.keepSessionCookies (default true: session-cookie logins survive Chrome restarts).` };
  },
  tools(_ctx: ConnectorContext): Tool[] {
    return [browserOpen, browserSnapshot, browserAct, browserSubmit, browserFillForm, browserWait, browserBack, browserScroll, browserGetText, browserScreenshot, browserClick, browserType, browserEval];
  },
  async selfTest() {
    const t0 = Date.now();
    const chrome = findChrome();
    if (!chrome) return { ok: false, detail: "Chrome not installed", durationMs: Date.now() - t0 };
    return { ok: true, detail: `Chrome binary present at ${chrome}; not launched (self-test stays cheap).`, durationMs: Date.now() - t0 };
  },
  guidance:
    "Prefer http_get for static pages (cheaper). Use the browser for JavaScript-rendered sites, logins and interactions. Loop: browser_open → browser_snapshot → browser_act (by ref) → browser_snapshot; browser_fill_form for several fields, browser_wait for async content, browser_scroll when the element you need is off-screen. Never enter payment details or passwords unless the user gave them in this conversation; purchases, bookings, sign-ups and anything that submits a form go through browser_submit and the user's approval — say in one line what you are about to submit. If a site needs the owner's login, ask them to set browser.headless=false once and log in; the profile keeps the session. Keep sessions short — Chrome is heavy on this machine and closes itself after 5 idle minutes.",
};
