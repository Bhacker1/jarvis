// Wire protocol of the Swift helper (helper/jarvis-ears.swift): one JSON object
// per stdout line. Pure parsing so the ears module and tests share one reader.
import type { PermissionState } from "@jarvis/shared";

export type HelperEvent =
  | { type: "hello"; version: number; pid: number }
  | { type: "status"; mic: PermissionState; speech: PermissionState; onDevice: boolean | null; locale?: string; recognizerAvailable?: boolean }
  | { type: "ready" }
  | { type: "partial"; text: string }
  | { type: "final"; text: string }
  | { type: "session"; event: "start" | "restart"; reason?: string; onDevice?: boolean }
  | { type: "level"; rms: number }
  | { type: "paused" }
  | { type: "resumed" }
  | { type: "error"; code: "permission" | "engine" | "recognizer" | string; message: string }
  | { type: "bye"; reason: string };

const PERMISSIONS: readonly PermissionState[] = ["granted", "denied", "restricted", "undetermined", "unknown"];

function perm(v: unknown): PermissionState {
  return typeof v === "string" && (PERMISSIONS as readonly string[]).includes(v) ? (v as PermissionState) : "unknown";
}

/** Parse one helper line. Returns null for blank lines, non-JSON noise (linker warnings, crash text) and unknown shapes. */
export function parseHelperLine(line: string): HelperEvent | null {
  const s = line.trim();
  if (!s || s[0] !== "{") return null;
  let o: unknown;
  try {
    o = JSON.parse(s);
  } catch {
    return null;
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  const r = o as Record<string, unknown>;
  const type = r.type;
  if (typeof type !== "string") return null;
  switch (type) {
    case "hello":
      return { type, version: Number(r.version) || 0, pid: Number(r.pid) || 0 };
    case "status":
      return {
        type,
        mic: perm(r.mic),
        speech: perm(r.speech),
        onDevice: typeof r.onDevice === "boolean" ? r.onDevice : null,
        ...(typeof r.locale === "string" ? { locale: r.locale } : {}),
        ...(typeof r.recognizerAvailable === "boolean" ? { recognizerAvailable: r.recognizerAvailable } : {}),
      };
    case "ready":
    case "paused":
    case "resumed":
      return { type };
    case "partial":
    case "final":
      return typeof r.text === "string" ? { type, text: r.text } : { type, text: "" };
    case "session":
      return {
        type,
        event: r.event === "start" ? "start" : "restart",
        ...(typeof r.reason === "string" ? { reason: r.reason } : {}),
        ...(typeof r.onDevice === "boolean" ? { onDevice: r.onDevice } : {}),
      };
    case "level": {
      const rms = Number(r.rms);
      return { type, rms: Number.isFinite(rms) ? Math.max(0, Math.min(1, rms)) : 0 };
    }
    case "error":
      return { type, code: typeof r.code === "string" ? r.code : "unknown", message: typeof r.message === "string" ? r.message : "" };
    case "bye":
      return { type, reason: typeof r.reason === "string" ? r.reason : "" };
    default:
      return null;
  }
}

/**
 * Buffers stdout chunks and yields complete lines. A chunk may end mid-line; a
 * line may span chunks. `flush()` returns the trailing partial line at EOF.
 */
export class LineSplitter {
  private buf = "";
  private readonly dec = new TextDecoder();

  push(chunk: Uint8Array | string): string[] {
    this.buf += typeof chunk === "string" ? chunk : this.dec.decode(chunk, { stream: true });
    const lines = this.buf.split(/\r?\n/);
    this.buf = lines.pop() ?? "";
    return lines;
  }

  flush(): string[] {
    const rest = this.buf;
    this.buf = "";
    return rest.trim() ? [rest] : [];
  }
}

/** Command → the JSON line the helper expects on stdin. */
export function helperCommand(cmd: "pause" | "resume" | "restart" | "quit"): string {
  return JSON.stringify({ cmd }) + "\n";
}
