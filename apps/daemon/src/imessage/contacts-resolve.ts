// Resolve "who" (a name, nickname or handle) to exactly one iMessage handle.
// Sources, in order: imessage_contacts, then the address book (Contacts connector,
// injected). Matches are ranked exact > prefix > fuzzy; only a single best match
// of at least "prefix" quality is confident. Everything else is a disambiguation.
import { handleKey, tryNormalizeHandle } from "@jarvis/connectors";
import { listContacts, maskHandle } from "./store";

export type MatchQuality = "handle" | "exact" | "prefix" | "fuzzy";
const SCORE: Record<MatchQuality, number> = { handle: 120, exact: 100, prefix: 70, fuzzy: 40 };

export interface ResolvedRecipient {
  name: string;
  handle: string;
  maskedHandle: string;
  quality: MatchQuality;
  source: "handle" | "imessage_contacts" | "address_book";
  score: number;
}

export interface DisambiguationChoice {
  n: number;
  name: string;
  maskedHandle: string;
}

export type ResolveResult = { kind: "match"; match: ResolvedRecipient } | { kind: "ambiguous"; choices: DisambiguationChoice[]; candidates: ResolvedRecipient[] };

export interface AddressBookHit {
  name: string;
  phones: { label: string; value: string }[];
  emails: { label: string; value: string }[];
}
export type AddressBookSearch = (query: string) => Promise<AddressBookHit[]>;

const norm = (s: string) => s.normalize("NFKD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9@+.\s'-]/g, " ").replace(/\s+/g, " ").trim();

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const dp = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0]!;
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j]!;
      dp[j] = Math.min(dp[j]! + 1, dp[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length]!;
}

/** How well `query` matches `name` (null = not at all). Pure. */
export function matchQuality(query: string, name: string): MatchQuality | null {
  const q = norm(query);
  const n = norm(name);
  if (!q || !n) return null;
  if (q === n) return "exact";
  const words = n.split(" ");
  if (n.startsWith(q) || words.some((w) => w.startsWith(q))) return "prefix";
  if (q.length >= 3 && n.includes(q)) return "fuzzy";
  const qWords = q.split(" ");
  const close = (a: string, b: string) => a.length >= 3 && levenshtein(a, b) <= (a.length >= 6 ? 2 : 1);
  if (qWords.every((qw) => words.some((w) => close(qw, w) || close(qw, w.slice(0, qw.length))))) return "fuzzy";
  return null;
}

/** Pick the handle to text for an address-book person: known iMessage contact > mobile/iPhone > first phone > first email. */
function bestHandle(hit: AddressBookHit, known: Set<string>): string | null {
  const all = [...hit.phones.map((p) => ({ ...p, kind: "phone" })), ...hit.emails.map((e) => ({ ...e, kind: "email" }))]
    .map((x) => ({ ...x, key: tryNormalizeHandle(x.value) }))
    .filter((x): x is typeof x & { key: string } => Boolean(x.key));
  return (
    all.find((x) => known.has(x.key))?.key ??
    all.find((x) => x.kind === "phone" && /mobile|iphone|cell/i.test(x.label))?.key ??
    all.find((x) => x.kind === "phone")?.key ??
    all[0]?.key ??
    null
  );
}

export async function resolveRecipient(who: string, opts: { searchAddressBook?: AddressBookSearch } = {}): Promise<ResolveResult> {
  const query = String(who ?? "").trim();
  const contacts = listContacts();
  const known = new Set(contacts.map((c) => c.handleNorm));
  const asHandle = tryNormalizeHandle(query);
  if (asHandle) {
    const c = contacts.find((x) => x.handleNorm === asHandle);
    return { kind: "match", match: { name: c?.displayName || asHandle, handle: asHandle, maskedHandle: maskHandle(asHandle), quality: "handle", source: "handle", score: SCORE.handle } };
  }
  const found = new Map<string, ResolvedRecipient>();
  const add = (r: ResolvedRecipient) => {
    const prev = found.get(r.handle);
    if (!prev || prev.score < r.score) found.set(r.handle, r);
  };
  for (const c of contacts) {
    const q = c.displayName ? matchQuality(query, c.displayName) : null;
    if (q) add({ name: c.displayName!, handle: c.handleNorm, maskedHandle: maskHandle(c.handleNorm), quality: q, source: "imessage_contacts", score: SCORE[q] + 1 });
  }
  if (opts.searchAddressBook && query.length >= 2) {
    let hits: AddressBookHit[] = [];
    try {
      hits = await opts.searchAddressBook(query);
    } catch {
      hits = []; // Contacts unavailable (not a Mac / no permission): imessage_contacts only
    }
    for (const h of hits) {
      const q = matchQuality(query, h.name);
      const handle = bestHandle(h, known);
      if (q && handle) add({ name: h.name, handle: handleKey(handle), maskedHandle: maskHandle(handle), quality: q, source: "address_book", score: SCORE[q] });
    }
  }
  const ranked = [...found.values()].sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  const top = ranked[0];
  const second = ranked[1];
  if (top && top.score >= SCORE.prefix && (!second || Math.floor(second.score / 10) < Math.floor(top.score / 10))) return { kind: "match", match: top };
  const choices = ranked.slice(0, 8).map((r, i) => ({ n: i + 1, name: r.name, maskedHandle: r.maskedHandle }));
  return { kind: "ambiguous", choices, candidates: ranked.slice(0, 8) };
}
