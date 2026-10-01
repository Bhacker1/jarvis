// Pure parsers for YouTube pages (no network): ytInitialData extraction from a
// results page, videoRenderer walking, ytInitialPlayerResponse extraction, and
// video-id parsing. Unit-tested against fixture strings.

export interface YtVideo {
  videoId: string;
  url: string;
  title: string;
  channel: string | null;
  duration: string | null;
  views: string | null;
  published: string | null;
  description?: string | null;
}

/**
 * Find the JSON object assigned to `varName` in a page's inline script
 * (`var ytInitialData = {...};` or `window["ytInitialData"] = {...};`) and
 * parse it. Uses brace matching that respects strings, so trailing `;` or
 * other scripts do not confuse it. Returns null when not found or unparsable.
 */
export function extractInlineJson(html: string, varName: string): unknown | null {
  if (typeof html !== "string" || !html) return null;
  const patterns = [new RegExp(`(?:var\\s+|window\\.|window\\[["']){0,1}${varName}["']?\\]?\\s*=\\s*`, "g")];
  for (const re of patterns) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(html))) {
      const start = m.index + m[0].length;
      if (html[start] !== "{") continue;
      const end = matchBrace(html, start);
      if (end < 0) continue;
      try {
        return JSON.parse(html.slice(start, end + 1));
      } catch {
        continue;
      }
    }
  }
  return null;
}

/** Index of the `}` closing the `{` at `start`, honoring JS string literals; -1 if unbalanced. */
export function matchBrace(s: string, start: number): number {
  let depth = 0;
  let inStr: string | null = null;
  for (let i = start; i < s.length; i++) {
    const c = s[i]!;
    if (inStr) {
      if (c === "\\") {
        i++;
        continue;
      }
      if (c === inStr) inStr = null;
      continue;
    }
    if (c === '"' || c === "'") inStr = c;
    else if (c === "{") depth++;
    else if (c === "}") {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

export function extractYtInitialData(html: string): unknown | null {
  return extractInlineJson(html, "ytInitialData");
}

export function extractPlayerResponse(html: string): unknown | null {
  return extractInlineJson(html, "ytInitialPlayerResponse");
}

type Rec = Record<string, unknown>;

/** `{runs:[{text}]}` or `{simpleText}` → string. */
export function runsText(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Rec;
  if (typeof r.simpleText === "string") return r.simpleText;
  if (Array.isArray(r.runs)) {
    const t = (r.runs as Rec[]).map((x) => (typeof x.text === "string" ? x.text : "")).join("");
    return t || null;
  }
  return null;
}

/** Walk any JSON and collect `videoRenderer` objects in document order (cap to keep it cheap). */
export function collectVideoRenderers(data: unknown, max = 60): YtVideo[] {
  const out: YtVideo[] = [];
  const seen = new Set<string>();
  const stack: unknown[] = [data];
  let visited = 0;
  while (stack.length && out.length < max && visited < 200_000) {
    const node = stack.pop();
    visited++;
    if (!node || typeof node !== "object") continue;
    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) stack.push(node[i]);
      continue;
    }
    const r = node as Rec;
    const vr = (r.videoRenderer ?? r.compactVideoRenderer) as Rec | undefined;
    if (vr && typeof vr.videoId === "string") {
      if (!seen.has(vr.videoId)) {
        seen.add(vr.videoId);
        const owner = runsText(vr.ownerText) ?? runsText(vr.shortBylineText) ?? runsText(vr.longBylineText);
        const snippet = Array.isArray((vr.detailedMetadataSnippets as Rec[] | undefined)) ? runsText(((vr.detailedMetadataSnippets as Rec[])[0] ?? {}).snippetText) : runsText(vr.descriptionSnippet);
        out.push({
          videoId: vr.videoId,
          url: `https://www.youtube.com/watch?v=${vr.videoId}`,
          title: runsText(vr.title) ?? "",
          channel: owner,
          duration: runsText(vr.lengthText) ?? null,
          views: runsText(vr.shortViewCountText) ?? runsText(vr.viewCountText) ?? null,
          published: runsText(vr.publishedTimeText) ?? null,
          description: snippet ?? null,
        });
      }
      continue;
    }
    // Push children in reverse so document order is preserved when popping.
    const keys = Object.keys(r);
    for (let i = keys.length - 1; i >= 0; i--) stack.push(r[keys[i]!]);
  }
  return out;
}

/** Accept an 11-char id, watch?v=, youtu.be/, shorts/, embed/, live/ URLs (pure). */
export function parseYouTubeId(input: string): string | null {
  const s = input.trim();
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  try {
    const u = new URL(s.startsWith("http") ? s : `https://${s}`);
    const host = u.hostname.replace(/^www\.|^m\.|^music\./, "");
    if (host === "youtu.be") {
      const id = u.pathname.split("/").filter(Boolean)[0];
      return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
    }
    if (host === "youtube.com" || host === "youtube-nocookie.com") {
      const v = u.searchParams.get("v");
      if (v && /^[A-Za-z0-9_-]{11}$/.test(v)) return v;
      const m = /^\/(?:shorts|embed|live|v)\/([A-Za-z0-9_-]{11})/.exec(u.pathname);
      if (m) return m[1]!;
    }
  } catch {
    /* not a URL */
  }
  return null;
}

/** Shape `ytInitialPlayerResponse.videoDetails` (pure). */
export function shapeVideoDetails(pr: unknown): (YtVideo & { lengthSeconds: number | null; keywords: string[]; isLive: boolean }) | null {
  const vd = ((pr as Rec | null)?.videoDetails ?? null) as Rec | null;
  if (!vd || typeof vd.videoId !== "string") return null;
  const len = Number(vd.lengthSeconds);
  return {
    videoId: vd.videoId,
    url: `https://www.youtube.com/watch?v=${vd.videoId}`,
    title: String(vd.title ?? ""),
    channel: typeof vd.author === "string" ? vd.author : null,
    duration: Number.isFinite(len) && len > 0 ? fmtSeconds(len) : null,
    lengthSeconds: Number.isFinite(len) && len > 0 ? len : null,
    views: typeof vd.viewCount === "string" || typeof vd.viewCount === "number" ? String(vd.viewCount) : null,
    published: null,
    description: typeof vd.shortDescription === "string" ? vd.shortDescription.slice(0, 4000) : null,
    keywords: Array.isArray(vd.keywords) ? (vd.keywords as unknown[]).map(String).slice(0, 20) : [],
    isLive: Boolean(vd.isLiveContent),
  };
}

export function fmtSeconds(total: number): string {
  const s = Math.max(0, Math.round(total));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}` : `${m}:${String(sec).padStart(2, "0")}`;
}

/** ISO 8601 duration (PT1H2M3S) → "1:02:03" (pure). */
export function isoDurationToClock(iso: string): string | null {
  const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(iso ?? "");
  if (!m) return null;
  const total = Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3] ?? 0) * 60 + Number(m[4] ?? 0);
  return fmtSeconds(total);
}

/** Parse yt-dlp json3 subtitle payload into plain transcript text (pure). */
export function json3ToTranscript(json: unknown, maxChars = 20_000): string {
  const events = ((json as Rec | null)?.events ?? []) as Rec[];
  const lines: string[] = [];
  let last = "";
  for (const ev of events) {
    const segs = ev.segs as Rec[] | undefined;
    if (!Array.isArray(segs)) continue;
    const text = segs.map((s) => (typeof s.utf8 === "string" ? s.utf8 : "")).join("").replace(/\s+/g, " ").trim();
    if (!text || text === last) continue;
    last = text;
    const t = Number(ev.tStartMs ?? 0) / 1000;
    lines.push(`[${fmtSeconds(t)}] ${text}`);
  }
  const out = lines.join("\n");
  return out.length > maxChars ? `${out.slice(0, maxChars - 20)}\n…[transcript clipped]` : out;
}
