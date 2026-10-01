// Identifier helpers for @jarvis/core. No external deps; uses Web Crypto which
// is available in Bun, Node 19+, and browsers.

/** Crockford base32 — the ULID alphabet (no I, L, O, U). */
const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** URL-safe alphanumerics for short random ids. */
const SHORT_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

/**
 * Pick `length` characters uniformly from `alphabet` using rejection sampling
 * (no modulo bias). Alphabet length must be 2..256.
 */
export function randomString(alphabet: string, length: number): string {
  if (alphabet.length < 2 || alphabet.length > 256) {
    throw new RangeError("randomString: alphabet must have 2..256 characters");
  }
  if (!Number.isInteger(length) || length <= 0) {
    throw new RangeError("randomString: length must be a positive integer");
  }
  // Largest multiple of alphabet.length that fits in a byte → reject above it.
  const limit = 256 - (256 % alphabet.length);
  let out = "";
  while (out.length < length) {
    const bytes = randomBytes(length - out.length + 8);
    for (let i = 0; i < bytes.length && out.length < length; i++) {
      const b = bytes[i]!;
      if (b < limit) out += alphabet[b % alphabet.length];
    }
  }
  return out;
}

/**
 * Short random id, default 10 lowercase alphanumerics (~51 bits). Good for
 * tool_use ids, turn ids and other in-process handles. Not time-sortable.
 */
export function shortId(length = 10): string {
  return randomString(SHORT_ALPHABET, length);
}

let lastUlidTime = -1;
let lastUlidRandom: number[] = [];

/**
 * ULID-style id: 26 chars, Crockford base32, lexicographically sortable by
 * creation time (first 10 chars encode epoch ms, last 16 are random). Within
 * the same millisecond the random part is incremented so ordering stays
 * strictly monotonic in-process, as the ULID spec recommends.
 */
export function ulid(now: number = Date.now()): string {
  if (!Number.isFinite(now) || now < 0) throw new RangeError("ulid: invalid timestamp");
  let time = Math.floor(now);
  if (time > 0xffffffffffff) throw new RangeError("ulid: timestamp too large");

  let randomDigits: number[];
  if (time === lastUlidTime) {
    // Monotonic increment of the previous random component.
    randomDigits = lastUlidRandom.slice();
    let i = randomDigits.length - 1;
    while (i >= 0) {
      if (randomDigits[i]! < 31) {
        randomDigits[i]!++;
        break;
      }
      randomDigits[i] = 0;
      i--;
    }
    if (i < 0) {
      // Overflow (astronomically unlikely): bump the time instead.
      time += 1;
      randomDigits = freshRandomDigits();
    }
  } else {
    randomDigits = freshRandomDigits();
  }
  lastUlidTime = time;
  lastUlidRandom = randomDigits;

  // 10 chars of time: 48 bits / 5 bits per char = 9.6 → 10 chars.
  let timeStr = "";
  let t = time;
  for (let i = 0; i < 10; i++) {
    timeStr = ULID_ALPHABET[t % 32] + timeStr;
    t = Math.floor(t / 32);
  }
  const randStr = randomDigits.map((d) => ULID_ALPHABET[d]).join("");
  return timeStr + randStr;
}

function freshRandomDigits(): number[] {
  const bytes = randomBytes(16);
  return Array.from(bytes, (b) => b % 32);
}

/** Decode the millisecond timestamp embedded in a ULID produced by `ulid()`. */
export function ulidTime(id: string): number {
  if (typeof id !== "string" || id.length !== 26) throw new RangeError("ulidTime: not a ULID");
  let t = 0;
  for (let i = 0; i < 10; i++) {
    const v = ULID_ALPHABET.indexOf(id[i]!.toUpperCase());
    if (v < 0) throw new RangeError("ulidTime: invalid character");
    t = t * 32 + v;
  }
  return t;
}

/** Prefixed, time-sortable id, e.g. `prefixedId("appr")` → "appr_01J8…". */
export function prefixedId(prefix: string, now?: number): string {
  return `${prefix}_${ulid(now)}`;
}
