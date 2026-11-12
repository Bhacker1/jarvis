// iMessage / SMS handle identity. One place decides when two handles are the same
// person, so "5551234567", "(555) 123-4567", "+1 555 123 4567" and "+15551234567"
// all compare equal everywhere (channel allowlist, pairing, send_imessage, chat.db
// filters, the daemon's contact table).
//
//   normalizeHandle(h)    — strict: phone → E.164 (+1 default for 10-digit US
//                           numbers), email → lowercased/trimmed; throws otherwise
//   tryNormalizeHandle(h) — same, null instead of throwing
//   isShortCode(h)        — 3–6 digit senders (bank codes, 2FA, carriers)
//   handleKey(h)          — never throws: the comparison key (normalised handle,
//                           bare digits for short codes, else trimmed lowercase)
//   sameHandle(a, b)      — handleKey(a) === handleKey(b)

export type HandleKind = "phone" | "email" | "shortcode" | "other";

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Strip URI prefixes chat.db / Contacts sometimes carry ("tel:", "mailto:", "e:"). */
function stripPrefix(h: string): string {
  return h.replace(/^(tel:|sms:|mailto:|imessage:|e:|p:)/i, "");
}

function phoneDigits(s: string): string {
  return s.replace(/[\s().\- ‐-―]/g, "");
}

/** Validate a handle (phone or Apple-ID email) and return its canonical form. Throws when it is neither. */
export function normalizeHandle(h: string): string {
  const s = stripPrefix(String(h ?? "").trim());
  if (s.includes("@")) {
    if (!EMAIL.test(s)) throw new Error(`"${h}" is not a valid email handle.`);
    return s.toLowerCase();
  }
  const num = phoneDigits(s);
  if (!/^\+?\d{7,15}$/.test(num)) throw new Error(`"${h}" is not a phone number or email handle.`);
  if (num.startsWith("+")) return num;
  if (/^\d{10}$/.test(num)) return `+1${num}`;
  if (/^1\d{10}$/.test(num)) return `+${num}`;
  return `+${num}`;
}

export function tryNormalizeHandle(h: string | null | undefined): string | null {
  try {
    return normalizeHandle(String(h ?? ""));
  } catch {
    return null;
  }
}

/** 3–6 digit sender ids (no leading +): bank alerts, 2FA codes, carrier notices. */
export function isShortCode(h: string | null | undefined): boolean {
  const s = phoneDigits(stripPrefix(String(h ?? "").trim()));
  return /^\d{3,6}$/.test(s);
}

export function handleKind(h: string | null | undefined): HandleKind {
  if (isShortCode(h)) return "shortcode";
  const n = tryNormalizeHandle(h);
  if (!n) return "other";
  return n.includes("@") ? "email" : "phone";
}

/** Comparison key for a handle. Never throws; "" for empty input. */
export function handleKey(h: string | null | undefined): string {
  const raw = String(h ?? "").trim();
  if (!raw) return "";
  if (isShortCode(raw)) return phoneDigits(stripPrefix(raw));
  return tryNormalizeHandle(raw) ?? raw.toLowerCase();
}

export function sameHandle(a: string | null | undefined, b: string | null | undefined): boolean {
  const ka = handleKey(a);
  return ka !== "" && ka === handleKey(b);
}

/** Messages chat GUIDs look like "iMessage;+;chat123…" (group) or "SMS;-;+1555…" (1:1). */
export function isChatGuid(s: string | null | undefined): boolean {
  return /^(iMessage|SMS|RCS|any);[+-];.+/.test(String(s ?? "").trim());
}
