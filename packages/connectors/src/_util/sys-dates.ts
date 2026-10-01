// Date-input parsing shared by the Apple connectors (pure).

/**
 * Parse a user/model-supplied date-time. Accepts ISO 8601 (with or without zone),
 * "YYYY-MM-DD HH:mm[:ss]", "YYYY-MM-DD" (midnight local), and "today"/"tomorrow"
 * optionally followed by a time ("tomorrow 09:00"). Returns null when unparseable.
 */
export function parseDateInput(input: string, now: Date = new Date()): Date | null {
  const s = (input ?? "").trim();
  if (!s) return null;
  const rel = /^(today|tomorrow|yesterday)(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?$/i.exec(s);
  if (rel) {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    if (/^tomorrow$/i.test(rel[1]!)) d.setDate(d.getDate() + 1);
    if (/^yesterday$/i.test(rel[1]!)) d.setDate(d.getDate() - 1);
    if (rel[2]) {
      let h = Number(rel[2]);
      const m = rel[3] ? Number(rel[3]) : 0;
      const ap = rel[4]?.toLowerCase();
      if (ap === "pm" && h < 12) h += 12;
      if (ap === "am" && h === 12) h = 0;
      d.setHours(h, m, 0, 0);
    }
    return d;
  }
  // "YYYY-MM-DD HH:mm" → treat as local time (JS would parse the space form as local too, but be explicit).
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{1,2}):(\d{2})(?::(\d{2}))?)?$/.exec(s);
  if (local) {
    const d = new Date(Number(local[1]), Number(local[2]) - 1, Number(local[3]), Number(local[4] ?? 0), Number(local[5] ?? 0), Number(local[6] ?? 0), 0);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

/** Local ISO-like "YYYY-MM-DD HH:mm" for compact display. */
export function fmtLocal(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
