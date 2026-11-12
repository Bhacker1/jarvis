export function timeAgo(ms?: number | null): string {
  if (!ms) return "";
  const s = Math.floor((Date.now() - ms) / 1000);
  if (s < 5) return "just now";
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function gb(bytes?: number | null): string {
  return bytes != null ? (bytes / 1e9).toFixed(2) : "0";
}

export function money(n?: number | null): string {
  return n != null ? `$${n.toFixed(3)}` : "—";
}

export function duration(start?: number | null, end?: number | null): string {
  if (!start) return "";
  const ms = (end ?? Date.now()) - start;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  return `${m}m ${s % 60}s`;
}

// ---- clock / duration formatting (single home; components/mk2 re-exports) ----

/** Local HH:MM. */
export function fmtTime(ms?: number | null): string {
  if (!ms) return "";
  return new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

/** Local "Mon D, HH:MM". */
export function fmtDateTime(ms?: number | null): string {
  if (!ms) return "";
  return new Date(ms).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

/** Compact duration from milliseconds: 340ms, 1.2s, 3m 4s. */
export function fmtMs(ms?: number | null): string {
  if (ms == null) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  return `${Math.floor(ms / 60_000)}m ${Math.round((ms % 60_000) / 1000)}s`;
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

/** Trace timestamp, local 24h: HH:MM:SS.mmm. */
export function fmtClock(ms?: number | null): string {
  if (!ms) return "--:--:--.---";
  const d = new Date(ms);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${pad(d.getMilliseconds(), 3)}`;
}

/** Elapsed seconds as M:SS (or H:MM:SS). */
export function fmtElapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}
