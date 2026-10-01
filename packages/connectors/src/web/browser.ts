// browser connector — a real (headless) Chrome driven over the DevTools protocol.
// One instance per daemon, dedicated profile under <dataDir>/chrome-profile,
// auto-closed after 5 minutes idle (16 GB Mac: never leave Chrome running).
import { join } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext, ToolResult } from "@jarvis/core";
import { clipText, errorResult, textResult } from "../_util/web-fetch";
import { CdpError, DEFAULT_CDP_PORT, DEFAULT_IDLE_MS, findChrome, HeadlessChrome } from "./cdp";

let instance: HeadlessChrome | null = null;
let instanceDir: string | null = null;

/** The shared browser for this process (created lazily; RAM-aware). */
export function getBrowser(ctx: Pick<ToolContext, "dataDir" | "log" | "getSetting">): HeadlessChrome {
  const dir = join(ctx.dataDir, "chrome-profile");
  if (instance && instanceDir === dir) return instance;
  if (instance) void instance.close();
  const idleMin = Number(ctx.getSetting<number>("browser.idleMinutes", DEFAULT_IDLE_MS / 60_000));
  instance = new HeadlessChrome({
    userDataDir: dir,
    port: Number(ctx.getSetting<number>("browser.port", DEFAULT_CDP_PORT)) || DEFAULT_CDP_PORT,
    idleMs: Number.isFinite(idleMin) && idleMin > 0 ? idleMin * 60_000 : DEFAULT_IDLE_MS,
    log: (level, msg, extra) => ctx.log(level, msg, extra),
  });
  instanceDir = dir;
  return instance;
}

/** Shut the shared browser down (daemon shutdown hook). */
export async function closeBrowser(): Promise<void> {
  const b = instance;
  instance = null;
  instanceDir = null;
  if (b) await b.close();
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
    return { state: "ready" as const, detail: `${chrome.split("/")[2]?.replace(/\.app$/, "") ?? "Chrome"} found${instance?.isRunning ? " — browser running" : ""}.` };
  },
  tools(_ctx: ConnectorContext): Tool[] {
    return [browserOpen, browserGetText, browserScreenshot, browserClick, browserType, browserEval];
  },
  async selfTest() {
    const t0 = Date.now();
    const chrome = findChrome();
    if (!chrome) return { ok: false, detail: "Chrome not installed", durationMs: Date.now() - t0 };
    return { ok: true, detail: `Chrome binary present at ${chrome}; not launched (self-test stays cheap).`, durationMs: Date.now() - t0 };
  },
  guidance:
    "Prefer http_get for static pages (cheaper). Use the browser for JavaScript-rendered sites, logins and interactions. Always browser_open first; then browser_get_text / browser_screenshot / browser_click / browser_type. Keep sessions short — Chrome is heavy on this machine and closes itself after 5 idle minutes.",
};
