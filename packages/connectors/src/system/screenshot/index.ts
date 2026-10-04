// screenshot connector — screencapture -x → image block (JPEG, downscaled) + saved PNG path.
import { z } from "zod/v4";
import { existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Connector, ToolResult } from "@jarvis/core";
import { runCmd, which } from "../../_util/sys-exec";
import { formatBytes, tildify } from "../../_util/sys-paths";
import { defineTool, errorResult } from "../../_util/sys-result";
import { macStatus } from "../../_util/sys-apple";
import { cgFrontWindow } from "../screen";

const Input = z.object({
  target: z.enum(["screen", "window", "region"]).default("screen").describe("screen = all displays' main screen; window = the frontmost window (by id of the frontmost app); region = a rectangle given by x,y,width,height."),
  x: z.number().int().min(0).optional().describe("Region left (points)."),
  y: z.number().int().min(0).optional().describe("Region top (points)."),
  width: z.number().int().min(1).optional().describe("Region width (points)."),
  height: z.number().int().min(1).optional().describe("Region height (points)."),
  display: z.number().int().min(1).max(8).optional().describe("Display number when several are attached (1 = main)."),
  maxDimension: z.number().int().min(320).max(4000).default(1600).describe("Longest side of the image returned to you, in pixels (default 1600). The full-resolution PNG is kept on disk."),
  quality: z.number().int().min(30).max(100).default(80).describe("JPEG quality for the returned image (default 80)."),
});

export function shotsDir(dataDir: string): string {
  const d = join(dataDir && dataDir.length ? dataDir : tmpdir(), "uploads", "screenshots");
  mkdirSync(d, { recursive: true });
  return d;
}

export const screenshotConnector: Connector = {
  id: "screenshot",
  name: "Screenshot",
  category: "system",
  description: "Capture the screen, the frontmost window, or a region and look at it (returns an image plus the saved PNG path).",
  icon: "camera",
  requirements: [
    {
      key: "permission.screen_recording",
      label: "Screen Recording permission",
      kind: "permission",
      optional: true,
      help: "Without Screen Recording permission (System Settings → Privacy & Security → Screen Recording) macOS captures only the wallpaper. Grant it to the process running the JARVIS daemon.",
    },
  ],
  guidance: "Use take_screenshot when the user asks what is on screen, to verify a UI state, or to read something you cannot get as text. The image you receive is downscaled; mention the saved PNG path if the user wants the full-resolution file.",
  status: () => macStatus(["screencapture", "sips"], "Ready. If captures come back as just the wallpaper, Screen Recording permission is missing."),
  tools: () => [
    defineTool({
      name: "take_screenshot",
      description: "Take a screenshot (whole screen, frontmost window, or a region) silently (no sound, no UI). Returns the image for you to view and the path of the full-resolution PNG saved under the JARVIS data dir. If the result shows only the desktop wallpaper, Screen Recording permission has not been granted to the daemon.",
      inputSchema: Input,
      risk: "read",
      async run(ctx, input): Promise<ToolResult> {
        const dir = shotsDir(ctx.dataDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const png = join(dir, `shot-${stamp}.png`);
        const argv = ["screencapture", "-x", "-t", "png"];
        if (input.display) argv.push("-D", String(input.display));
        if (input.target === "region") {
          if ([input.x, input.y, input.width, input.height].some((v) => v === undefined)) return errorResult("Region capture needs x, y, width and height.");
          argv.push("-R", `${input.x},${input.y},${input.width},${input.height}`);
        } else if (input.target === "window") {
          const wid = await frontmostWindowId();
          if (wid) argv.push("-l", String(wid));
          else argv.push("-o"); // fall back: full screen without shadow
        }
        argv.push(png);
        const r = await runCmd(argv, { timeoutMs: 20_000, signal: ctx.signal });
        if (r.exitCode !== 0 || !existsSync(png)) return errorResult(`screencapture failed (exit ${r.exitCode}): ${r.stderr.trim() || "no file produced"}`);
        const size = statSync(png).size;
        // Downscale + JPEG for the model (keeps the token/byte cost sane on Retina displays).
        const jpg = join(dir, `shot-${stamp}-preview.jpg`);
        const s = await runCmd(["sips", "-s", "format", "jpeg", "-s", "formatOptions", String(input.quality), "-Z", String(input.maxDimension), png, "--out", jpg], { timeoutMs: 20_000 });
        const previewPath = s.exitCode === 0 && existsSync(jpg) ? jpg : png;
        const mediaType = previewPath.endsWith(".jpg") ? "image/jpeg" : "image/png";
        const buf = Buffer.from(await Bun.file(previewPath).arrayBuffer());
        const note = `Screenshot (${input.target}) saved: ${tildify(png)} (${formatBytes(size)}). Preview ${mediaType}, ${formatBytes(buf.byteLength)}.`;
        return {
          content: [
            { type: "text", text: note },
            { type: "image", mediaType, dataBase64: buf.toString("base64") },
          ],
          summary: `screenshot → ${tildify(png)}`,
        };
      },
    }),
  ],
  async selfTest() {
    const t0 = Date.now();
    const ok = !!which("screencapture") && !!which("sips");
    return { ok, detail: ok ? "screencapture + sips present (capture itself not exercised to avoid a permission prompt)." : "screencapture or sips missing.", durationMs: Date.now() - t0 };
  },
};

/** sips argv that downscales `png` to a JPEG whose longest side is ≤ maxDimension (pure; tested). */
export function sipsArgs(png: string, out: string, maxDimension: number, quality: number): string[] {
  return ["sips", "-s", "format", "jpeg", "-s", "formatOptions", String(quality), "-Z", String(maxDimension), png, "--out", out];
}

/** screencapture -x → PNG on disk + downscaled JPEG preview for the model. Shared by screenshot + screen connectors. */
export async function captureScreen(opts: { dataDir: string; display?: number; windowId?: number; maxDimension: number; quality: number; signal?: AbortSignal; prefix?: string }): Promise<
  { ok: true; png: string; size: number; previewBase64: string; mediaType: "image/jpeg" | "image/png"; previewBytes: number } | { ok: false; error: string }
> {
  const dir = shotsDir(opts.dataDir);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const png = join(dir, `${opts.prefix ?? "shot"}-${stamp}.png`);
  const argv = ["screencapture", "-x", "-t", "png"];
  if (opts.display) argv.push("-D", String(opts.display));
  if (opts.windowId) argv.push("-l", String(opts.windowId));
  argv.push(png);
  const r = await runCmd(argv, { timeoutMs: 20_000, signal: opts.signal });
  if (r.exitCode !== 0 || !existsSync(png)) return { ok: false, error: `screencapture failed (exit ${r.exitCode}): ${r.stderr.trim() || "no file produced"}` };
  const jpg = join(dir, `${opts.prefix ?? "shot"}-${stamp}-preview.jpg`);
  const s = await runCmd(sipsArgs(png, jpg, opts.maxDimension, opts.quality), { timeoutMs: 20_000 });
  const previewPath = s.exitCode === 0 && existsSync(jpg) ? jpg : png;
  const buf = Buffer.from(await Bun.file(previewPath).arrayBuffer());
  return { ok: true, png, size: statSync(png).size, previewBase64: buf.toString("base64"), mediaType: previewPath.endsWith(".jpg") ? "image/jpeg" : "image/png", previewBytes: buf.byteLength };
}

/** Window id (CGWindowNumber) of the frontmost app's front window — System Events names the app, CoreGraphics gives the id. */
async function frontmostWindowId(): Promise<number | null> {
  const r = await runCmd(["osascript", "-e", 'tell application "System Events" to return name of first application process whose frontmost is true'], { timeoutMs: 8000 });
  const app = r.stdout.trim();
  if (r.exitCode !== 0 || !app) return null;
  return (await cgFrontWindow(app))?.id ?? null;
}
