// Text preparation for speech: markdown → plain speakable prose. Ported from the
// `speakableText` semantics in @jarvis/connectors channels/macos-notify.ts
// (plainify + URL shortening + whitespace collapse) with the Kokoro cap of 2000 chars.

export const SPEAK_MAX_CHARS = 2000;

/** Markdown → plain text (same rules as connectors' plainify, kept dependency-free). */
export function plainify(md: string): string {
  let s = String(md ?? "");
  s = s.replace(/```[a-zA-Z0-9_-]*\n([\s\S]*?)```/g, (_m, code: string) => code.replace(/\s+$/, ""));
  s = s.replace(/^#{1,6}\s+/gm, "");
  s = s.replace(/\*\*([^*\n]+)\*\*/g, "$1").replace(/__([^_\n]+)__/g, "$1");
  s = s
    .replace(/(^|[^*\w])\*(\S(?:[^*\n]*\S)?)\*(?=[^*\w]|$)/g, "$1$2")
    .replace(/(^|[^_\w])_(\S(?:[^_\n]*\S)?)_(?=[^_\w]|$)/g, "$1$2");
  s = s.replace(/`([^`\n]+)`/g, "$1");
  s = s.replace(/!?\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label: string, url: string) => (label.trim() === url.trim() ? url : `${label} (${url})`));
  s = s.replace(/^\s*[-*+]\s+/gm, "• ").replace(/^>\s?/gm, "");
  return s.replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Text prepared for the synthesiser: markdown stripped, URLs read as "a link",
 * bullets/tables/emoji dropped, whitespace collapsed, capped at `max` chars on a
 * word boundary. Returns "" when nothing speakable is left.
 */
export function speakableText(text: string, max = SPEAK_MAX_CHARS): string {
  // Links are read by their label; bare URLs become "a link" (plainify would keep the URL in parens).
  const src = String(text ?? "").replace(/!?\[([^\]]+)\]\(([^)\s]+)\)/g, "$1");
  let s = plainify(src)
    .replace(/https?:\/\/\S+/g, "a link")
    .replace(/[•|]/g, " ")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  if (!/[\p{L}\p{N}]/u.test(s)) return ""; // punctuation-only (e.g. a stray "**") is silence
  if (s.length > max) s = s.slice(0, max).replace(/\s\S*$/, "") + "…";
  return s;
}

/** Split prose into sentences for per-sentence synthesis (abbreviation-light heuristic). */
export function splitSentences(text: string): string[] {
  const s = text.replace(/\s+/g, " ").trim();
  if (!s) return [];
  const parts = s.split(/(?<=[.!?…])\s+(?=[A-Z0-9"'(\[])/).map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts : [s];
}
