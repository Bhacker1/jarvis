// Text chunking + hashing for knowledge ingest. Pure.
import { createHash } from "node:crypto";

export const CHUNK_SIZE = 800;
export const CHUNK_OVERLAP = 100;
/** Hard cap on the characters any single document contributes (≈ 2 MB of text → far fewer chunks). */
export const DOC_TEXT_CAP = 400_000;

export function normaliseText(text: string): string {
  return text
    .replace(/\r\n?/g, "\n")
    .replace(/\u0000/g, "")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function hashText(text: string): string {
  return createHash("sha256").update(text).digest("hex").slice(0, 32);
}

/**
 * Splits `text` into ~`size`-char windows that overlap by `overlap` chars,
 * preferring to break at a paragraph, then sentence, then word boundary in
 * the last 25% of the window so chunks rarely cut a sentence in half.
 */
export function chunkText(text: string, opts: { size?: number; overlap?: number } = {}): string[] {
  const size = Math.max(100, opts.size ?? CHUNK_SIZE);
  const overlap = Math.min(Math.max(0, opts.overlap ?? CHUNK_OVERLAP), Math.floor(size / 2));
  const clean = normaliseText(text).slice(0, DOC_TEXT_CAP);
  if (!clean) return [];
  if (clean.length <= size) return [clean];
  const out: string[] = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + size);
    if (end < clean.length) {
      const window = clean.slice(start, end);
      const floor = Math.floor(size * 0.75);
      const candidates = [window.lastIndexOf("\n\n"), window.lastIndexOf(". "), window.lastIndexOf("\n"), window.lastIndexOf(" ")];
      for (const idx of candidates) {
        if (idx >= floor) {
          end = start + idx + 1;
          break;
        }
      }
    }
    const piece = clean.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= clean.length) break;
    const next = end - overlap;
    start = next > start ? next : end; // always advance
  }
  return out;
}

/** ≤ `max` chars, cut at a word boundary, with an ellipsis when trimmed. */
export function snippet(text: string, max = 300): string {
  const clean = text.replace(/\s+/g, " ").trim();
  if (clean.length <= max) return clean;
  const window = clean.slice(0, max - 1);
  const cut = window.lastIndexOf(" ");
  return `${(cut > max * 0.6 ? window.slice(0, cut) : window).trim()}…`;
}
