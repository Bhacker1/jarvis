// Status / self-test helpers shared by every macOS-dependent connector.
import type { ConnectorRequirement, ConnectorStatus, SelfTestResult } from "@jarvis/core";
import { which } from "./sys-exec";
import { appInstalled, osascriptWorks, runOsa } from "./sys-osa";

export const IS_MAC = process.platform === "darwin";

/** Status for connectors that only need macOS + a binary (system connectors). */
export function macStatus(bins: readonly string[] = [], extraDetail?: string): ConnectorStatus {
  if (!IS_MAC) return { state: "unavailable", detail: `macOS only (running on ${process.platform}).` };
  const missing = bins.filter((b) => !which(b));
  if (missing.length) return { state: "unavailable", detail: `Missing binaries: ${missing.join(", ")}.`, missing: missing.map((b) => `binary:${b}`) };
  return { state: "ready", detail: extraDetail ?? "Ready." };
}

/** The permission requirement every osascript-driven Apple connector declares. */
export function automationRequirement(app: string): ConnectorRequirement {
  return {
    key: `permission.automation.${app.toLowerCase().replace(/\s+/g, "_")}`,
    label: `Automation access to ${app}`,
    kind: "permission",
    help: `macOS will prompt the first time JARVIS controls ${app}. If you declined, re-enable it in System Settings → Privacy & Security → Automation (allow the process running the JARVIS daemon to control ${app}).`,
    optional: true,
  };
}

/**
 * Status for an Apple-app connector: macOS, app bundle present, osascript present.
 * Does NOT trigger the Automation prompt (that happens on first real use).
 */
export function appleAppStatus(app: string, opts: { firstUseNote?: string } = {}): ConnectorStatus {
  if (!IS_MAC) return { state: "unavailable", detail: `${app} automation is macOS only (running on ${process.platform}).` };
  if (!which("osascript")) return { state: "unavailable", detail: "osascript binary not found; cannot drive Apple apps.", missing: ["binary:osascript"] };
  const path = appInstalled(app);
  if (!path) return { state: "unavailable", detail: `${app}.app not found in /System/Applications or /Applications.`, missing: [`app:${app}`] };
  const note = opts.firstUseNote ?? `Ready (${path}). macOS may show an Automation permission prompt on first use.`;
  return { state: "ready", detail: note };
}

/** Self-test: osascript answers and (optionally) the app returns its name without launching UI. */
export async function appleAppSelfTest(app: string, opts: { script?: string; timeoutMs?: number } = {}): Promise<SelfTestResult> {
  const t0 = Date.now();
  if (!IS_MAC) return { ok: false, detail: "Not macOS.", durationMs: 0 };
  if (!appInstalled(app)) return { ok: false, detail: `${app}.app is not installed.`, durationMs: Date.now() - t0 };
  const base = await osascriptWorks(opts.timeoutMs ?? 8000);
  if (!base.ok) return { ok: false, detail: base.detail, durationMs: Date.now() - t0 };
  if (opts.script) {
    // Only asks the app for something trivial; this is the call that may trigger the prompt,
    // so it is opt-in per connector.
    const r = await runOsa(opts.script, { app, timeoutMs: opts.timeoutMs ?? 15_000 });
    if (!r.ok) return { ok: false, detail: r.error ?? "script failed", durationMs: Date.now() - t0 };
    return { ok: true, detail: `${app} responded: ${r.output.slice(0, 120) || "ok"}`, durationMs: Date.now() - t0 };
  }
  return { ok: true, detail: `${app}.app present; osascript ok. (Automation permission is confirmed on first real use.)`, durationMs: Date.now() - t0 };
}
