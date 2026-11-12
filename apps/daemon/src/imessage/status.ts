// Mac-side health for GET /api/imessage/status. Probes are injectable (tests / Linux).
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { CHAT_DB_PATH } from "@jarvis/connectors";

export interface MacProbeResult {
  platform: string;
  fullDiskAccess: { ok: boolean; reason: string };
  /** null when it cannot be determined (not macOS). */
  messagesRunning: boolean | null;
}

export function probeFullDiskAccess(path: string = CHAT_DB_PATH): { ok: boolean; reason: string } {
  if (process.platform !== "darwin") return { ok: false, reason: `not macOS (${process.platform})` };
  if (!existsSync(path)) return { ok: false, reason: "chat.db not found: Messages has never been set up on this Mac" };
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    readSync(fd, new Uint8Array(16), 0, 16, 0);
    return { ok: true, reason: "chat.db readable" };
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return { ok: false, reason: code === "EPERM" || code === "EACCES" ? "Full Disk Access not granted to the process running the JARVIS daemon" : `cannot open chat.db: ${(e as Error).message}` };
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export async function probeMessagesRunning(): Promise<boolean | null> {
  if (process.platform !== "darwin") return null;
  try {
    const p = Bun.spawn(["pgrep", "-x", "Messages"], { stdout: "ignore", stderr: "ignore" });
    return (await p.exited) === 0;
  } catch {
    return null;
  }
}

export async function probeMac(): Promise<MacProbeResult> {
  return { platform: process.platform, fullDiskAccess: probeFullDiskAccess(), messagesRunning: await probeMessagesRunning() };
}
