// Pure text helpers for speech output. No DOM, no "use client" — safe to unit
// test under bun and to import from both lib/voice.ts and the daemon-facing
// settings UI.

/** Strip markdown so the synthesiser does not read asterisks aloud. */
export function speakableText(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, " code block omitted. ")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/^\s*[-*+]\s+/gm, "")
    .replace(/^\s*\d+\.\s+/gm, "")
    .replace(/^\s*>\s?/gm, "")
    .replace(/[*_~]{1,3}([^*_~]+)[*_~]{1,3}/g, "$1")
    .replace(/[*_#>]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** Abbreviations that end in a period but do not end a sentence. */
const ABBREVIATIONS = /\b(?:mr|mrs|ms|dr|prof|sr|jr|st|vs|etc|e\.g|i\.e|no|inc|ltd|co|approx|dept|est|fig|vol|a\.m|p\.m)\.$/i;

/**
 * Split prose into sentences. Terminators: . ! ? … (plus closing quotes or
 * brackets that follow them). Keeps abbreviations ("Dr. Banner"), decimals
 * ("3.14"), ellipses and lowercase continuations ('"Really?!" he said')
 * together. Never returns empty strings.
 */
export function splitSentences(text: string): string[] {
  const src = text.replace(/\s+/g, " ").trim();
  if (!src) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch !== "." && ch !== "!" && ch !== "?" && ch !== "…") continue;
    // Swallow runs of terminators ("?!", "...") and trailing quotes/brackets.
    let j = i;
    while (j + 1 < src.length && /[.!?…]/.test(src[j + 1])) j++;
    while (j + 1 < src.length && /["'”’)\]]/.test(src[j + 1])) j++;
    const next = src[j + 1];
    // Not a boundary unless followed by whitespace (or end of text).
    if (next !== undefined && next !== " ") {
      i = j;
      continue;
    }
    // A lowercase continuation ("...?!" he said) is dialogue, not a boundary.
    if (next === " " && /[a-z]/.test(src[j + 2] ?? "")) {
      i = j;
      continue;
    }
    const candidate = src.slice(start, j + 1).trim();
    const endsWithSinglePeriod = ch === "." && j === i;
    if (endsWithSinglePeriod && next !== undefined) {
      // Abbreviation → keep going.
      if (ABBREVIATIONS.test(candidate)) {
        i = j;
        continue;
      }
      // Single-letter initial ("J. Smith") → keep going.
      if (/(?:^|\s)[A-Z]\.$/.test(candidate)) {
        i = j;
        continue;
      }
    }
    if (candidate) out.push(candidate);
    start = j + 1;
    i = j;
  }
  const rest = src.slice(start).trim();
  if (rest) out.push(rest);
  return out;
}

export interface GroupOptions {
  /** Sentences per group after the first (default 2). */
  perGroup?: number;
  /** Soft cap on characters per group; a group closes early when exceeded (default 400). */
  maxChars?: number;
  /** Hard cap: a single sentence longer than this is chunked at word boundaries (default 1800, under the daemon's 2000 limit). */
  hardMax?: number;
}

/**
 * Group sentences for low-latency streaming TTS: the first group is the first
 * sentence alone (so audio starts as soon as possible), then `perGroup`
 * sentences per request. Over-long sentences are chunked at word boundaries so
 * no request exceeds `hardMax` characters.
 */
export function groupSentences(text: string, opts: GroupOptions = {}): string[] {
  const perGroup = Math.max(1, opts.perGroup ?? 2);
  const maxChars = Math.max(40, opts.maxChars ?? 400);
  const hardMax = Math.max(maxChars, opts.hardMax ?? 1800);
  const sentences = splitSentences(text).flatMap((s) => chunkWords(s, hardMax));
  if (sentences.length === 0) return [];
  const groups: string[] = [sentences[0]];
  let cur: string[] = [];
  let curLen = 0;
  const flush = () => {
    if (cur.length) groups.push(cur.join(" "));
    cur = [];
    curLen = 0;
  };
  for (let i = 1; i < sentences.length; i++) {
    const s = sentences[i];
    if (cur.length && (cur.length >= perGroup || curLen + 1 + s.length > maxChars)) flush();
    cur.push(s);
    curLen += (cur.length > 1 ? 1 : 0) + s.length;
  }
  flush();
  return groups;
}

/** Split one over-long string at word boundaries into pieces of at most `max` chars. */
export function chunkWords(s: string, max: number): string[] {
  if (s.length <= max) return [s];
  const words = s.split(" ");
  const out: string[] = [];
  let cur = "";
  for (const w of words) {
    if (!cur) {
      cur = w;
    } else if (cur.length + 1 + w.length <= max) {
      cur += " " + w;
    } else {
      out.push(cur);
      cur = w;
    }
    // A single word longer than max: hard-slice it.
    while (cur.length > max) {
      out.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur) out.push(cur);
  return out;
}
