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
