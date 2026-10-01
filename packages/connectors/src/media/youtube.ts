// youtube connector — search + video info. With secret `youtube.apiKey` (YouTube
// Data API v3) results are exact; without a key it parses the public results page
// (`ytInitialData`) and the watch page (`ytInitialPlayerResponse`) / oEmbed.
// When `yt-dlp` is on PATH an extra tool fetches the transcript (auto captions)
// or the audio/format metadata.
import { mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorContext, Tool, ToolContext } from "@jarvis/core";
import { capList, clampInt, defineTool, describeRun, errorResult, fetchJson, fetchText, jsonResult, parseJsonSafe, runCmd, textResult, timedTest, which } from "../_util/dev-common";
import { collectVideoRenderers, extractPlayerResponse, extractYtInitialData, isoDurationToClock, json3ToTranscript, parseYouTubeId, shapeVideoDetails, type YtVideo } from "./yt-parse";

const DATA_API = "https://www.googleapis.com/youtube/v3";
const BROWSER_UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
/** Ask for the English/US desktop page so ytInitialData is present and stable. */
const PAGE_HEADERS = { "accept-language": "en-US,en;q=0.9", cookie: "CONSENT=YES+1; PREF=hl=en&gl=US" };

type Rec = Record<string, unknown>;
type Ctx = Pick<ToolContext, "getSecret" | "signal" | "log">;

async function searchViaApi(ctx: Ctx, key: string, query: string, limit: number): Promise<YtVideo[]> {
  const url = `${DATA_API}/search?part=snippet&type=video&maxResults=${limit}&q=${encodeURIComponent(query)}&key=${encodeURIComponent(key)}`;
  const json = await fetchJson<{ items?: Rec[]; error?: Rec }>(url, { signal: ctx.signal });
  const items = json.items ?? [];
  const ids = items.map((i) => String((i.id as Rec | undefined)?.videoId ?? "")).filter(Boolean);
  // One extra call for durations/views (cheap: 1 quota unit).
  const details = new Map<string, Rec>();
  if (ids.length) {
    try {
      const d = await fetchJson<{ items?: Rec[] }>(`${DATA_API}/videos?part=contentDetails,statistics&id=${ids.join(",")}&key=${encodeURIComponent(key)}`, { signal: ctx.signal });
      for (const it of d.items ?? []) details.set(String(it.id), it);
    } catch {
      /* optional enrichment */
    }
  }
  return items
    .map((i) => {
      const id = String((i.id as Rec | undefined)?.videoId ?? "");
      const sn = (i.snippet ?? {}) as Rec;
      const det = details.get(id);
      return {
        videoId: id,
        url: `https://www.youtube.com/watch?v=${id}`,
        title: String(sn.title ?? ""),
        channel: typeof sn.channelTitle === "string" ? sn.channelTitle : null,
        duration: det ? isoDurationToClock(String((det.contentDetails as Rec | undefined)?.duration ?? "")) : null,
        views: det ? String((det.statistics as Rec | undefined)?.viewCount ?? "") || null : null,
        published: typeof sn.publishedAt === "string" ? sn.publishedAt.slice(0, 10) : null,
        description: typeof sn.description === "string" ? sn.description.slice(0, 300) : null,
      };
    })
    .filter((v) => v.videoId);
}

async function searchViaPage(ctx: Ctx, query: string, limit: number): Promise<YtVideo[]> {
  const html = await fetchText(`https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`, { signal: ctx.signal, userAgent: BROWSER_UA, headers: PAGE_HEADERS, maxBytes: 6 * 1024 * 1024, timeoutMs: 20_000 });
  const data = extractYtInitialData(html);
  if (!data) throw new Error("Could not find ytInitialData on the YouTube results page (layout change or consent wall). Set secret `youtube.apiKey` for reliable search.");
  return collectVideoRenderers(data, limit);
}

function apiKeyError(e: unknown): string {
  const msg = (e as Error)?.message ?? String(e);
  if (/HTTP 403|HTTP 400/.test(msg)) return `${msg} — the YouTube Data API key may be invalid, restricted, or out of quota.`;
  return msg;
}

function searchTool(): Tool {
  return defineTool({
    name: "youtube_search",
    description: "Search YouTube videos: title, channel, duration, view count, published, video id and URL. Uses the Data API when a key is configured, otherwise parses the public results page. Read-only.",
    inputSchema: z.object({
      query: z.string().min(1).max(300).describe("Search text."),
      limit: z.number().int().min(1).max(25).optional().describe("Max videos (default 10)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const limit = clampInt(input.limit, 10, 1, 25);
      const key = ctx.getSecret("youtube.apiKey");
      let videos: YtVideo[];
      let source: string;
      if (key) {
        try {
          videos = await searchViaApi(ctx, key, input.query, limit);
          source = "data_api";
        } catch (e) {
          ctx.log("warn", "youtube: Data API search failed, falling back to page parse", { error: apiKeyError(e) });
          videos = await searchViaPage(ctx, input.query, limit);
          source = "page_fallback";
        }
      } else {
        videos = await searchViaPage(ctx, input.query, limit);
        source = "page";
      }
      const { items } = capList(videos, limit);
      return jsonResult({ source, videos: items }, `${items.length} video(s) for "${input.query}"`);
    },
  });
}

function videoInfoTool(): Tool {
  return defineTool({
    name: "youtube_video_info",
    description: "Details of one YouTube video (id or any YouTube URL): title, channel, duration, views, publish date, description, tags. Read-only.",
    inputSchema: z.object({ video: z.string().min(1).describe("Video id (11 chars) or a youtube.com / youtu.be URL.") }),
    risk: "read",
    async run(ctx, input) {
      const id = parseYouTubeId(input.video);
      if (!id) return errorResult(`"${input.video}" is not a YouTube video id or URL.`);
      const key = ctx.getSecret("youtube.apiKey");
      if (key) {
        try {
          const json = await fetchJson<{ items?: Rec[] }>(`${DATA_API}/videos?part=snippet,contentDetails,statistics&id=${id}&key=${encodeURIComponent(key)}`, { signal: ctx.signal });
          const it = json.items?.[0];
          if (!it) return errorResult(`Video ${id} not found (private, removed or wrong id).`);
          const sn = (it.snippet ?? {}) as Rec;
          const st = (it.statistics ?? {}) as Rec;
          const cd = (it.contentDetails ?? {}) as Rec;
          return jsonResult(
            {
              videoId: id,
              url: `https://www.youtube.com/watch?v=${id}`,
              title: sn.title,
              channel: sn.channelTitle,
              channelId: sn.channelId,
              published: typeof sn.publishedAt === "string" ? sn.publishedAt.slice(0, 10) : null,
              duration: isoDurationToClock(String(cd.duration ?? "")),
              views: st.viewCount ?? null,
              likes: st.likeCount ?? null,
              comments: st.commentCount ?? null,
              tags: Array.isArray(sn.tags) ? (sn.tags as unknown[]).slice(0, 20) : [],
              description: typeof sn.description === "string" ? sn.description.slice(0, 4000) : null,
              source: "data_api",
            },
            `${String(sn.title ?? id)} — ${String(sn.channelTitle ?? "")}`,
          );
        } catch (e) {
          ctx.log("warn", "youtube: Data API video lookup failed, falling back to page", { error: apiKeyError(e) });
        }
      }
      // No key / API failure: watch page → ytInitialPlayerResponse; oEmbed as last resort.
      try {
        const html = await fetchText(`https://www.youtube.com/watch?v=${id}&hl=en`, { signal: ctx.signal, userAgent: BROWSER_UA, headers: PAGE_HEADERS, maxBytes: 6 * 1024 * 1024, timeoutMs: 20_000 });
        const details = shapeVideoDetails(extractPlayerResponse(html));
        if (details) {
          const dateM = /"publishDate":"([0-9-]{10})/.exec(html) ?? /"uploadDate":"([0-9-]{10})/.exec(html);
          return jsonResult({ ...details, published: dateM?.[1] ?? null, source: "page" }, `${details.title} — ${details.channel ?? ""}`);
        }
      } catch (e) {
        ctx.log("debug", "youtube: watch page parse failed", { error: (e as Error).message });
      }
      const oe = await fetchJson<Rec>(`https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${id}`)}&format=json`, { signal: ctx.signal });
      return jsonResult({ videoId: id, url: `https://www.youtube.com/watch?v=${id}`, title: oe.title, channel: oe.author_name, channelUrl: oe.author_url, thumbnail: oe.thumbnail_url, source: "oembed" }, `${String(oe.title ?? id)} — ${String(oe.author_name ?? "")}`);
    },
  });
}

function transcriptTool(ytdlp: string): Tool {
  return defineTool({
    name: "youtube_get_transcript_or_audio_info",
    description:
      "Using yt-dlp: fetch a video's transcript (manual or auto-generated captions, default English) as timestamped text — ideal for summarising a video — or, with mode 'audio_info', the available audio/format metadata (codec, bitrate, filesize) without downloading media. Read-only (nothing is kept on disk).",
    inputSchema: z.object({
      video: z.string().min(1).describe("Video id or YouTube URL."),
      mode: z.enum(["transcript", "audio_info"]).optional().describe("'transcript' (default) or 'audio_info'."),
      lang: z.string().optional().describe("Caption language code for transcripts (default 'en')."),
      maxChars: z.number().int().min(1000).max(60_000).optional().describe("Cap on transcript characters (default 20000)."),
    }),
    risk: "read",
    async run(ctx, input) {
      const id = parseYouTubeId(input.video);
      if (!id) return errorResult(`"${input.video}" is not a YouTube video id or URL.`);
      const url = `https://www.youtube.com/watch?v=${id}`;
      if (input.mode === "audio_info") {
        const r = await runCmd([ytdlp, "--dump-single-json", "--skip-download", "--no-warnings", "--no-playlist", url], { timeoutMs: 60_000, signal: ctx.signal, maxBytes: 8 * 1024 * 1024 });
        if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "yt-dlp failed", max: 2000 }));
        const j = parseJsonSafe<Rec>(r.stdout);
        if (!j) return errorResult("yt-dlp returned non-JSON output.");
        const formats = (Array.isArray(j.formats) ? (j.formats as Rec[]) : [])
          .filter((f) => f.acodec && f.acodec !== "none")
          .map((f) => ({ formatId: f.format_id, ext: f.ext, acodec: f.acodec, vcodec: f.vcodec, abrKbps: f.abr ?? null, filesize: f.filesize ?? f.filesize_approx ?? null, note: f.format_note ?? null }))
          .slice(0, 40);
        const subs = Object.keys((j.subtitles as Rec | undefined) ?? {});
        const autoSubs = Object.keys((j.automatic_captions as Rec | undefined) ?? {}).slice(0, 30);
        return jsonResult({ videoId: id, title: j.title, channel: j.uploader ?? j.channel, durationSec: j.duration ?? null, uploadDate: j.upload_date ?? null, viewCount: j.view_count ?? null, audioFormats: formats, subtitleLangs: subs, autoCaptionLangs: autoSubs, description: typeof j.description === "string" ? j.description.slice(0, 3000) : null }, `${String(j.title ?? id)}: ${formats.length} audio format(s)`);
      }
      const lang = (input.lang ?? "en").trim();
      if (!/^[A-Za-z-]{2,10}$/.test(lang)) return errorResult(`Invalid language code "${lang}".`);
      const tmp = join(ctx.dataDir, "tmp", `yt-${id}-${Date.now()}`);
      mkdirSync(tmp, { recursive: true });
      try {
        const r = await runCmd([ytdlp, "--skip-download", "--write-subs", "--write-auto-subs", "--sub-langs", `${lang}.*,${lang}`, "--sub-format", "json3", "--no-warnings", "--no-playlist", "-o", "%(id)s", url], { timeoutMs: 90_000, signal: ctx.signal, cwd: tmp });
        const files = readdirSync(tmp).filter((f) => f.endsWith(".json3"));
        if (!files.length) {
          if (r.exitCode !== 0) return errorResult(describeRun(r, { label: "yt-dlp failed", max: 2000 }));
          return errorResult(`No ${lang} captions (manual or automatic) are available for ${id}.`);
        }
        // Prefer manual over auto: yt-dlp names auto subs the same way, so take the first exact-lang file.
        const pick = files.find((f) => f.includes(`.${lang}.`)) ?? files[0]!;
        const json = parseJsonSafe(readFileSync(join(tmp, pick), "utf8"));
        const text = json3ToTranscript(json, clampInt(input.maxChars, 20_000, 1000, 60_000));
        if (!text.trim()) return errorResult("Caption file was empty.");
        return textResult(`Transcript of ${url} (${pick.replace(/^[^.]+\./, "")}):\n\n${text}`, `transcript ${id} (${text.length} chars)`);
      } finally {
        try {
          rmSync(tmp, { recursive: true, force: true });
        } catch {
          /* ignore */
        }
      }
    },
  });
}

export const youtubeConnector: Connector = {
  id: "youtube",
  name: "YouTube",
  category: "media",
  description: "Search YouTube and inspect videos; with yt-dlp installed it can also pull transcripts for summarising. Works without a key (page parsing) or with a YouTube Data API key.",
  icon: "youtube",
  requirements: [
    { key: "youtube.apiKey", label: "YouTube Data API v3 key (optional)", kind: "secret", optional: true, help: "Google Cloud Console → enable 'YouTube Data API v3' → Credentials → API key. Without it, search parses the public page." },
    { key: "yt-dlp", label: "yt-dlp (optional, for transcripts)", kind: "binary", optional: true, help: "`brew install yt-dlp` enables youtube_get_transcript_or_audio_info." },
  ],
  guidance: "For 'summarise this video' use youtube_get_transcript_or_audio_info (when available) and summarise the transcript; otherwise youtube_video_info gives the description. Search results from page parsing may lack view counts.",
  status(ctx: ConnectorContext) {
    const key = Boolean(ctx.getSecret("youtube.apiKey"));
    const dlp = which("yt-dlp");
    return { state: "ready", detail: `${key ? "Data API key set" : "no API key (public page parsing)"}; ${dlp ? "yt-dlp available (transcripts on)" : "yt-dlp not installed (no transcripts)"}` };
  },
  tools() {
    const tools = [searchTool(), videoInfoTool()];
    const dlp = which("yt-dlp");
    if (dlp) tools.push(transcriptTool(dlp));
    return tools;
  },
  selfTest(ctx) {
    return timedTest(async () => {
      const oe = await fetchJson<Rec>("https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3DdQw4w9WgXcQ&format=json", { timeoutMs: 8000 });
      const key = ctx.getSecret("youtube.apiKey");
      let apiNote = "no API key";
      if (key) {
        try {
          await fetchJson(`${DATA_API}/videos?part=id&id=dQw4w9WgXcQ&key=${encodeURIComponent(key)}`, { timeoutMs: 8000 });
          apiNote = "API key valid";
        } catch (e) {
          apiNote = `API key problem: ${apiKeyError(e)}`;
        }
      }
      return `youtube reachable (oEmbed ok: ${String(oe.title ?? "?")}); ${apiNote}; yt-dlp ${which("yt-dlp") ? "present" : "absent"}`;
    });
  },
};
