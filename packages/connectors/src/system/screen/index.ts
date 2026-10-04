// screen connector — "eyes": what is on the owner's screen right now.
// look_at_screen → downscaled JPEG of a display + frontmost app + visible window titles.
// look_at_window → only one app's front window (screencapture -l <windowId>), full screen as fallback.
import { z } from "zod/v4";
import type { Connector, ToolResult, ToolResultContent } from "@jarvis/core";
import { runCmd, which } from "../../_util/sys-exec";
import { formatBytes, tildify } from "../../_util/sys-paths";
import { defineTool, errorResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";
import { captureScreen } from "../screenshot";

export const SCREEN_MAX_PX = 1280;
export const SCREEN_JPEG_QUALITY = 70;

const lookSchema = z.object({
  question: z.string().max(500).optional().describe("What you are trying to find out (echoed back so you keep it in mind while reading the image)."),
  display: z.number().int().min(1).max(8).optional().describe("Display number when several are attached (1 = main)."),
});
const windowSchema = z.object({
  app: z.string().min(1).max(100).describe("Application name as shown in the menu bar / Dock, e.g. 'Safari', 'Xcode', 'Finder'."),
});

export interface WindowList {
  frontApp: string | null;
  windows: { app: string; title: string }[];
}

/** AppleScript listing the frontmost app and every visible window title (tab-separated, one per line). */
const WINDOW_LIST_SCRIPT = `tell application "System Events"
  set out to ""
  try
    set out to "FRONT" & tab & (name of first application process whose frontmost is true) & linefeed
  end try
  repeat with p in (application processes whose visible is true)
    try
      repeat with w in windows of p
        set out to out & (name of p) & tab & (name of w) & linefeed
      end repeat
    end try
  end repeat
  return out
end tell`;

/** Pure: parse the WINDOW_LIST_SCRIPT output. */
export function parseWindowList(stdout: string): WindowList {
  const res: WindowList = { frontApp: null, windows: [] };
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (!line) continue;
    const i = line.indexOf("\t");
    if (i < 0) continue;
    const a = line.slice(0, i).trim();
    const b = line.slice(i + 1).trim();
    if (a === "FRONT") {
      res.frontApp = b || null;
      continue;
    }
    if (!a || !b || b === "missing value") continue;
    if (!res.windows.some((w) => w.app === a && w.title === b)) res.windows.push({ app: a, title: b });
  }
  return res;
}

/** Pure: human/model-readable summary of the window list. */
export function describeWindows(list: WindowList, max = 25): string {
  const lines = [`Frontmost app: ${list.frontApp ?? "(unknown — Automation/Accessibility permission may be missing)"}`];
  if (!list.windows.length) lines.push("Visible windows: (none reported)");
  else {
    lines.push("Visible windows:");
    for (const w of list.windows.slice(0, max)) lines.push(`  • ${w.app} — ${w.title}`);
    if (list.windows.length > max) lines.push(`  … ${list.windows.length - max} more`);
  }
  return lines.join("\n");
}

async function windowList(signal?: AbortSignal): Promise<WindowList> {
  const r = await runCmd(["osascript", "-"], { timeoutMs: 8000, stdin: WINDOW_LIST_SCRIPT, signal });
  return r.exitCode === 0 ? parseWindowList(r.stdout) : { frontApp: null, windows: [] };
}

const esc = (s: string) => s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');

/** Is the app running, and what is its front window called? (System Events; never a window id — SE has none.) */
export async function appWindowTitle(app: string, signal?: AbortSignal): Promise<{ title: string | null; running: boolean }> {
  const script = `tell application "System Events"
  if not (exists application process "${esc(app)}") then return "NOTRUNNING"
  tell application process "${esc(app)}"
    if (count of windows) = 0 then return ""
    return name of front window
  end tell
end tell`;
  const r = await runCmd(["osascript", "-"], { timeoutMs: 8000, stdin: script, signal });
  const out = r.stdout.trim();
  if (r.exitCode !== 0 || out === "NOTRUNNING") return { title: null, running: r.exitCode === 0 ? false : true };
  return { title: out || null, running: true };
}

/** JXA over CoreGraphics: on-screen, layer-0 windows of `argv[0]` (owner name, case-insensitive), front to back, "<id>\t<title>" per line. */
export const CG_WINDOWS_JXA = `ObjC.import('CoreGraphics');
function run(argv) {
  try {
    const want = String(argv[0] || '').toLowerCase();
    const arr = $.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly | $.kCGWindowListExcludeDesktopElements, 0);
    const n = $.CFArrayGetCount(arr); const out = [];
    for (let i = 0; i < n; i++) {
      const d = ObjC.castRefToObject($.CFArrayGetValueAtIndex(arr, i));
      const owner = String(ObjC.unwrap(d.objectForKey('kCGWindowOwnerName')) || '');
      if (owner.toLowerCase() !== want || Number(ObjC.unwrap(d.objectForKey('kCGWindowLayer'))) !== 0) continue;
      out.push(Number(ObjC.unwrap(d.objectForKey('kCGWindowNumber'))) + '\\t' + String(ObjC.unwrap(d.objectForKey('kCGWindowName')) || ''));
    }
    return out.join('\\n');
  } catch (e) { return ''; }
}`;

/** Pure: pick the front window from CG_WINDOWS_JXA output — the first titled one, else the first. */
export function pickFrontWindow(stdout: string): { id: number; title: string } | null {
  const rows = stdout.split(/\r?\n/).map((l) => l.split("\t")).map(([id, ...t]) => ({ id: Number(id), title: (t.join("\t") ?? "").trim() })).filter((w) => Number.isFinite(w.id) && w.id > 0);
  return rows.find((w) => w.title) ?? rows[0] ?? null;
}

/** Front window (CGWindowNumber, usable with `screencapture -l`) of an app, or null. */
export async function cgFrontWindow(app: string, signal?: AbortSignal): Promise<{ id: number; title: string } | null> {
  const r = await runCmd(["osascript", "-l", "JavaScript", "-", app], { timeoutMs: 8000, stdin: CG_WINDOWS_JXA, signal });
  return r.exitCode === 0 ? pickFrontWindow(r.stdout) : null;
}

function imageContent(shot: Extract<Awaited<ReturnType<typeof captureScreen>>, { ok: true }>): ToolResultContent {
  return { type: "image", mediaType: shot.mediaType, dataBase64: shot.previewBase64 };
}

export const screenConnector: Connector = {
  id: "screen",
  name: "Screen awareness",
  category: "system",
  description: "Look at what is on the owner's screen right now: a downscaled capture plus the frontmost app and visible window titles, or just one app's window.",
  icon: "eye",
  requirements: [
    { key: "permission.screen_recording", label: "Screen Recording permission", kind: "permission", optional: true, help: "Without it macOS captures only the wallpaper (System Settings → Privacy & Security → Screen Recording → the process running the JARVIS daemon)." },
    { key: "permission.automation.system_events", label: "Automation: System Events", kind: "permission", optional: true, help: "Needed to read the frontmost app and window titles." },
  ],
  guidance: "Use look_at_screen when the user says 'what am I looking at', 'help me with this', or refers to something on screen; prefer look_at_window {app} when you know the app. Read the image, then answer the question directly. The capture is downscaled — small text may be unreadable; say so rather than guess.",
  status: () => macStatus(["screencapture", "sips", "osascript"], "Ready. If captures show only the wallpaper, grant Screen Recording to the daemon."),
  tools: () => [
    defineTool({
      name: "look_at_screen",
      description: "Capture the screen (one display) as a ≤1280px JPEG and return it together with the frontmost app and the titles of all visible windows, so you can answer 'what am I looking at?'. Silent, no UI. Use look_at_window to focus on one app.",
      inputSchema: lookSchema,
      risk: "read",
      async run(ctx, input): Promise<ToolResult> {
        const [shot, list] = await Promise.all([
          captureScreen({ dataDir: ctx.dataDir, display: input.display, maxDimension: SCREEN_MAX_PX, quality: SCREEN_JPEG_QUALITY, signal: ctx.signal, prefix: "screen" }),
          windowList(ctx.signal),
        ]);
        if (!shot.ok) return errorResult(shot.error);
        const text = [input.question ? `Question: ${input.question}` : null, describeWindows(list), `Capture: ${tildify(shot.png)} (${formatBytes(shot.size)}); preview ${formatBytes(shot.previewBytes)}.`].filter(Boolean).join("\n");
        return { content: [{ type: "text", text }, imageContent(shot)], summary: `look_at_screen → ${list.frontApp ?? "screen"}` };
      },
    }),
    defineTool({
      name: "look_at_window",
      description: "Capture only the front window of a named app (e.g. 'Safari', 'Mail') as a ≤1280px JPEG. Falls back to the full screen with a note when the window cannot be identified. Silent, no UI.",
      inputSchema: windowSchema,
      risk: "read",
      async run(ctx, input): Promise<ToolResult> {
        const [se, cg] = await Promise.all([appWindowTitle(input.app, ctx.signal), cgFrontWindow(input.app, ctx.signal)]);
        if (!se.running && !cg) return errorResult(`${input.app} is not running (no application process / on-screen window found).`);
        const wid = cg?.id ?? null;
        const title = cg?.title || se.title;
        const shot = await captureScreen({ dataDir: ctx.dataDir, windowId: wid ?? undefined, maxDimension: SCREEN_MAX_PX, quality: SCREEN_JPEG_QUALITY, signal: ctx.signal, prefix: `window-${input.app.replace(/[^\w.-]+/g, "_")}` });
        if (!shot.ok) return errorResult(shot.error);
        const head = wid
          ? `${input.app} — front window${title ? ` "${title}"` : ""} (window id ${wid}).`
          : `Could not resolve a window id for ${input.app}${title ? ` ("${title}")` : ""}; captured the full screen instead — the window may be hidden or minimised.`;
        return { content: [{ type: "text", text: `${head}\nCapture: ${tildify(shot.png)} (${formatBytes(shot.size)}).` }, imageContent(shot)], summary: `look_at_window → ${input.app}` };
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    const ok = !!which("screencapture") && !!which("sips") && !!which("osascript");
    return { ok, detail: ok ? "screencapture + sips + osascript present (capture not exercised to avoid a permission prompt)." : "screencapture, sips or osascript missing.", durationMs: Date.now() - t0 };
  },
};
