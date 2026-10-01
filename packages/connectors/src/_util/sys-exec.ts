// Shared subprocess helpers for the system + Apple connectors.
//
// runCmd(argv, opts)  — Bun.spawn with a hard timeout, byte-capped stdout/stderr,
//                       optional cwd/env/stdin. Never throws for a non-zero exit;
//                       throws only when the binary cannot be spawned at all.
// which(bin)          — resolve a binary on PATH (Bun.which) with a few common
//                       extra dirs (Homebrew) that a GUI-launched daemon may lack.
// capText(text, max)  — clamp model-facing text with a visible truncation marker.
//
// Nothing here logs; callers decide what is safe to log (never secrets).
import { existsSync } from "node:fs";

export interface RunCmdOptions {
  /** Hard wall-clock limit. The process is SIGKILLed when exceeded. Default 30s. */
  timeoutMs?: number;
  /** Working directory. Default: process cwd. */
  cwd?: string;
  /** Extra environment variables merged over a minimal base env (PATH, HOME, LANG…). */
  env?: Record<string, string>;
  /** Replace (not merge) the environment with exactly this map plus PATH/HOME. */
  envExact?: boolean;
  /** Cap per stream in bytes; anything beyond is dropped and `truncated` is set. Default 1 MiB. */
  maxBytes?: number;
  /** Data written to stdin, then stdin is closed. */
  stdin?: string | Uint8Array;
  /** Cooperative cancellation. */
  signal?: AbortSignal;
}

export interface RunCmdResult {
  stdout: string;
  stderr: string;
  /** Exit code; -1 when killed by a signal / timeout. */
  exitCode: number;
  /** Signal name when the process was terminated by one (incl. our timeout kill). */
  signal: string | null;
  timedOut: boolean;
  /** True when either stream exceeded `maxBytes` and was clipped. */
  truncated: boolean;
  durationMs: number;
}

export class SpawnError extends Error {
  constructor(public readonly argv: string[], message: string) {
    super(message);
    this.name = "SpawnError";
  }
}

const DEFAULT_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_BYTES = 1024 * 1024;

/** Environment variables that are always safe/necessary to forward to a child. */
const BASE_ENV_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "SHELL", "TMPDIR", "LANG", "LC_ALL", "TERM", "TZ"] as const;

const EXTRA_PATH_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];

/** Minimal base environment: PATH (augmented) + a handful of harmless vars. */
export function baseEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of BASE_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === "string" && v.length > 0) out[k] = v;
  }
  const have = new Set((out.PATH ?? "").split(":").filter(Boolean));
  const path = [...have];
  for (const d of EXTRA_PATH_DIRS) if (!have.has(d)) path.push(d);
  out.PATH = path.join(":");
  if (!out.HOME && process.env.HOME) out.HOME = process.env.HOME;
  if (!out.LANG) out.LANG = "en_US.UTF-8";
  return out;
}

/**
 * Read a stream fully but keep at most `maxBytes`. Keeps draining after the cap
 * so the child never blocks on a full pipe.
 */
async function readCapped(stream: ReadableStream<Uint8Array> | null | undefined, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  if (!stream) return { text: "", truncated: false };
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (size >= maxBytes) {
        truncated = true;
        continue; // drain
      }
      const room = maxBytes - size;
      if (value.byteLength > room) {
        chunks.push(value.subarray(0, room));
        size += room;
        truncated = true;
      } else {
        chunks.push(value);
        size += value.byteLength;
      }
    }
  } catch {
    // stream closed abruptly (process killed) — keep what we have
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  const merged = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) {
    merged.set(c, off);
    off += c.byteLength;
  }
  return { text: new TextDecoder("utf-8", { fatal: false }).decode(merged), truncated };
}

/** Spawn `argv[0]` with the remaining args. Resolves even on non-zero exit or timeout. */
export async function runCmd(argv: readonly string[], opts: RunCmdOptions = {}): Promise<RunCmdResult> {
  if (!argv.length || !argv[0]) throw new SpawnError([...argv], "runCmd: empty argv");
  const timeoutMs = Math.max(100, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  const maxBytes = Math.max(1024, opts.maxBytes ?? DEFAULT_MAX_BYTES);
  const env = opts.envExact ? { PATH: baseEnv().PATH, HOME: baseEnv().HOME ?? "", ...(opts.env ?? {}) } : { ...baseEnv(), ...(opts.env ?? {}) };

  const started = Date.now();
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn([...argv], {
      cwd: opts.cwd,
      env,
      stdin: opts.stdin !== undefined ? "pipe" : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (e) {
    throw new SpawnError([...argv], `could not start "${argv[0]}": ${(e as Error).message}`);
  }

  if (opts.stdin !== undefined && proc.stdin && typeof proc.stdin !== "number") {
    try {
      const w = proc.stdin as { write(d: string | Uint8Array): unknown; end(): unknown };
      w.write(opts.stdin);
      w.end();
    } catch {
      /* child may have exited already */
    }
  }

  let timedOut = false;
  let aborted = false;
  const kill = () => {
    try {
      proc.kill("SIGKILL");
    } catch {
      /* already gone */
    }
  };
  const timer = setTimeout(() => {
    timedOut = true;
    kill();
  }, timeoutMs);
  const onAbort = () => {
    aborted = true;
    kill();
  };
  if (opts.signal) {
    if (opts.signal.aborted) onAbort();
    else opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  try {
    // Race the pipe drain against the deadline: a killed shell wrapper's grandchild can keep
    // the stdout pipe open forever, which would otherwise hang this await past the timeout.
    const drain = Promise.all([
      readCapped(proc.stdout as ReadableStream<Uint8Array> | null, maxBytes),
      readCapped(proc.stderr as ReadableStream<Uint8Array> | null, maxBytes),
      proc.exited,
    ]);
    const deadline = new Promise<[{ text: string; truncated: boolean }, { text: string; truncated: boolean }, number]>((resolve) => {
      const t = setTimeout(() => {
        timedOut = true;
        kill();
        resolve([{ text: "", truncated: false }, { text: "", truncated: false }, -1]);
      }, timeoutMs + 2000);
      drain.finally(() => clearTimeout(t));
    });
    const [out, err, exitCode] = (await Promise.race([drain, deadline])) as Awaited<typeof drain>;
    const sig = (proc as { signalCode?: string | null }).signalCode ?? null;
    return {
      stdout: out.text,
      stderr: aborted ? `${err.text}\n[cancelled]`.trim() : err.text,
      exitCode: typeof exitCode === "number" ? exitCode : -1,
      signal: sig ?? (timedOut || aborted ? "SIGKILL" : null),
      timedOut,
      truncated: out.truncated || err.truncated,
      durationMs: Date.now() - started,
    };
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onAbort);
  }
}

/** Resolve a binary on PATH (plus Homebrew dirs). Returns the absolute path or null. */
export function which(bin: string): string | null {
  if (!bin) return null;
  if (bin.includes("/")) {
    // A path was given: accept it only if it exists.
    return existsSync(bin) ? bin : null;
  }
  const found = Bun.which(bin, { PATH: baseEnv().PATH });
  return found ?? null;
}

/** Default cap for model-facing text (spec: keep tool results under ~20k chars). */
export const MODEL_TEXT_CAP = 20_000;

/**
 * Clamp text for the model. Keeps the head and the tail (errors usually live at
 * the end of command output) and inserts a marker with the dropped char count.
 */
export function capText(text: string, max: number = MODEL_TEXT_CAP): string {
  if (typeof text !== "string") return "";
  if (text.length <= max) return text;
  if (max < 64) return text.slice(0, max);
  const dropped = text.length - max;
  const marker = `\n…[${dropped.toLocaleString("en-US")} chars omitted]…\n`;
  const budget = Math.max(0, max - marker.length);
  const head = Math.ceil(budget * 0.7);
  const tail = budget - head;
  return text.slice(0, head) + marker + (tail > 0 ? text.slice(text.length - tail) : "");
}

/** Format a RunCmdResult into a compact model-facing block. */
export function describeRun(r: RunCmdResult, opts: { max?: number; label?: string } = {}): string {
  const parts: string[] = [];
  if (opts.label) parts.push(opts.label);
  const status = r.timedOut ? "timed out (killed)" : r.signal ? `killed by ${r.signal}` : `exit ${r.exitCode}`;
  parts.push(`[${status}, ${r.durationMs} ms${r.truncated ? ", output clipped" : ""}]`);
  const max = opts.max ?? MODEL_TEXT_CAP;
  if (r.stdout.trim()) parts.push(capText(r.stdout.replace(/\s+$/, ""), Math.floor(max * 0.75)));
  if (r.stderr.trim()) parts.push(`stderr:\n${capText(r.stderr.replace(/\s+$/, ""), Math.floor(max * 0.25))}`);
  return parts.join("\n");
}
