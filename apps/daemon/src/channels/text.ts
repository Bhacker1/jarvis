// Pure text helpers for channel delivery: markdown → plain text for channels
// that cannot render it, length-aware splitting for chat channels and
// truncation for notify-only channels, and the e-mail subject heuristic.

/** Strip light markdown so plain-text channels (push, SMS, e-mail) read naturally. */
export function plainText(text: string): string {
  let s = String(text ?? "");
  s = s.replace(/```[a-z0-9_-]*\n?([\s\S]*?)```/gi, "$1"); // fenced code → contents
  s = s.replace(/`([^`\n]+)`/g, "$1"); // inline code
  s = s.replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1"); // images → alt
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)"); // links → label (url)
  s = s.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, ""); // headings
  s = s.replace(/^[ \t]{0,3}>[ \t]?/gm, ""); // block quotes
  s = s.replace(/(\*\*|__)(.+?)\1/g, "$2"); // bold
  s = s.replace(/(^|[^*\w])\*(?!\s)([^*\n]+?)\*(?!\w)/g, "$1$2"); // italic *x*
  s = s.replace(/(^|[^_\w])_(?!\s)([^_\n]+?)_(?!\w)/g, "$1$2"); // italic _x_
  s = s.replace(/~~(.+?)~~/g, "$1"); // strike
  s = s.replace(/^[ \t]{0,3}[-*+][ \t]+/gm, "• "); // bullets
  s = s.replace(/^[ \t]{0,3}(-{3,}|\*{3,}|_{3,})[ \t]*$/gm, ""); // rules
  s = s.replace(/\n{3,}/g, "\n\n");
  return s.trim();
}

/** Split long text at paragraph / line / word boundaries so no part exceeds `max`. */
export function splitText(text: string, max: number): string[] {
  const t = String(text ?? "");
  if (!Number.isFinite(max) || max <= 0 || t.length <= max) return [t];
  const parts: string[] = [];
  let rest = t;
  while (rest.length > max) {
    let cut = -1;
    for (const sep of ["\n\n", "\n", " "]) {
      const idx = rest.lastIndexOf(sep, max);
      if (idx >= Math.floor(max * 0.4)) {
        cut = idx;
        break;
      }
    }
    if (cut <= 0) cut = max;
    parts.push(rest.slice(0, cut).trimEnd());
    rest = rest.slice(cut).trimStart();
  }
  if (rest) parts.push(rest);
  return parts.filter((p) => p.length > 0);
}

/** Hard cap with an ellipsis, preferring a word boundary. */
export function truncateText(text: string, max: number): string {
  const t = String(text ?? "");
  if (!Number.isFinite(max) || max <= 0 || t.length <= max) return t;
  const cut = t.slice(0, Math.max(1, max - 1));
  const sp = cut.lastIndexOf(" ");
  return (sp >= Math.floor(max * 0.6) ? cut.slice(0, sp) : cut).trimEnd() + "…";
}

export const DEFAULT_SUBJECT = "JARVIS";
export const SUBJECT_MAX = 120;

/**
 * E-mail subject for an outbound message: the first line when the text has more
 * than one non-empty line (so a single-sentence reply does not duplicate itself
 * as its own subject), otherwise "JARVIS".
 */
export function subjectFor(text: string): string {
  const lines = plainText(text)
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 2) return DEFAULT_SUBJECT;
  const first = lines[0]!.replace(/[.:;,]+$/, "");
  return first.length > SUBJECT_MAX ? first.slice(0, SUBJECT_MAX - 1).trimEnd() + "…" : first;
}

/** "Name <addr@x.com>" | "addr@x.com" → { address (lower-case), name? }. */
export function parseAddress(raw: string): { address: string; name?: string } {
  const s = String(raw ?? "").trim();
  const m = s.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>\s*$/);
  if (m) {
    const name = m[1]!.trim();
    return { address: m[2]!.trim().toLowerCase(), name: name || undefined };
  }
  const bare = s.match(/[^\s<>,;"']+@[^\s<>,;"']+/);
  return { address: (bare ? bare[0] : s).toLowerCase() };
}

export function isEmailAddress(s: string): boolean {
  return /^[^\s@<>,;"']+@[^\s@<>,;"']+\.[^\s@<>,;"']+$/.test(String(s ?? "").trim());
}

/** Comma/semicolon/whitespace-separated list → unique, trimmed entries. */
export function parseList(value: unknown): string[] {
  const raw = Array.isArray(value) ? value.map(String) : String(value ?? "").split(/[,;\n\s]+/);
  const out: string[] = [];
  for (const v of raw) {
    const t = v.trim();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}
