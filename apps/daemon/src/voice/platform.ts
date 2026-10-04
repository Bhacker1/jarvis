// Platform detection for the voice/presence modules. `JARVIS_PLATFORM_OVERRIDE=linux`
// makes a Mac behave like the cloud hub for smoke tests (deploy/check-linux.sh):
// no afplay → local playback is a logged no-op; no `say` → the fallback is skipped;
// the Swift ears helper is unsupported.

export type Platform = "darwin" | "linux" | "win32" | string;

export function platform(): Platform {
  const o = process.env.JARVIS_PLATFORM_OVERRIDE?.trim().toLowerCase();
  if (o === "linux" || o === "darwin" || o === "win32") return o;
  return process.platform;
}

export const isMac = (): boolean => platform() === "darwin";

/** Path of an executable on PATH, or null (never throws; honours the override for Mac-only tools). */
export function which(bin: string): string | null {
  if (!isMac() && (bin === "afplay" || bin === "say" || bin === "swiftc")) return null;
  try {
    return Bun.which(bin) ?? null;
  } catch {
    return null;
  }
}

/** True when `afplay` can play audio on this machine. */
export const canPlayLocally = (): boolean => which("afplay") !== null;
/** True when macOS `say` exists (the Kokoro fallback). */
export const canSay = (): boolean => which("say") !== null;
