// Bounded "already handled" id memory for polling inbound channels (e-mail).
// Stored as a JSON string[] in a setting; newest ids last; capped so the row
// never grows without bound.

export const SEEN_CAP = 200;

/** Parse whatever is stored into a clean string[] (bad data → []). */
export function readSeen(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v === "string" && v && !out.includes(v)) out.push(v);
  }
  return out;
}

/**
 * Append `ids` (deduplicated, order preserved) and drop the oldest entries beyond
 * `cap`. Re-seeing an id moves it to the newest position so it is not evicted
 * while still active.
 */
export function rememberSeen(existing: unknown, ids: readonly string[], cap = SEEN_CAP): string[] {
  const list = readSeen(existing);
  for (const id of ids) {
    if (typeof id !== "string" || !id) continue;
    const i = list.indexOf(id);
    if (i >= 0) list.splice(i, 1);
    list.push(id);
  }
  const max = Number.isFinite(cap) && cap > 0 ? Math.floor(cap) : SEEN_CAP;
  return list.length > max ? list.slice(list.length - max) : list;
}

/** The ids not yet seen, in input order. */
export function unseen(existing: unknown, ids: readonly string[]): string[] {
  const seen = new Set(readSeen(existing));
  const out: string[] = [];
  for (const id of ids) if (typeof id === "string" && id && !seen.has(id) && !out.includes(id)) out.push(id);
  return out;
}
