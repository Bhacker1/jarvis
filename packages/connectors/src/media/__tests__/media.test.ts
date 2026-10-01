import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mediaConnectors } from "../index";
import { base64Url, buildAuthorizeUrl, codeChallengeS256, generateCodeVerifier, generateState, isValidVerifier } from "../pkce";
import { normalizeDuration, parsePodcastFeed, shapeShows } from "../podcasts";
import { fmtMs, normalizeSpotifyUri, shapePlayback, shapeTrack, SPOTIFY_REDIRECT_URI } from "../spotify";
import { collectVideoRenderers, extractInlineJson, extractPlayerResponse, extractYtInitialData, isoDurationToClock, json3ToTranscript, matchBrace, parseYouTubeId, shapeVideoDetails } from "../yt-parse";

describe("PKCE", () => {
  test("verifier is 43..128 chars from the unreserved set", () => {
    const v = generateCodeVerifier(64);
    expect(v).toHaveLength(64);
    expect(isValidVerifier(v)).toBe(true);
    expect(generateCodeVerifier(10)).toHaveLength(43);
    expect(generateCodeVerifier(999)).toHaveLength(128);
    expect(isValidVerifier("short")).toBe(false);
    expect(isValidVerifier("a".repeat(50) + "!")).toBe(false);
  });
  test("S256 challenge matches RFC 7636 appendix B", () => {
    // RFC 7636 §B example
    const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    expect(codeChallengeS256(verifier)).toBe("E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM");
  });
  test("base64url has no padding or +/", () => {
    const b = base64Url(Buffer.from([251, 255, 254, 0, 1]));
    expect(b).not.toMatch(/[+/=]/);
    expect(codeChallengeS256("x".repeat(43))).toBe(base64Url(createHash("sha256").update("x".repeat(43)).digest()));
  });
  test("state is random and url-safe", () => {
    const a = generateState();
    const b = generateState();
    expect(a).not.toBe(b);
    expect(a).toMatch(/^[A-Za-z0-9_-]+$/);
  });
  test("authorize URL", () => {
    const url = new URL(buildAuthorizeUrl({ authorizeEndpoint: "https://accounts.spotify.com/authorize", clientId: "cid", redirectUri: SPOTIFY_REDIRECT_URI, scopes: ["a", "b"], state: "st", codeChallenge: "ch" }));
    expect(url.searchParams.get("client_id")).toBe("cid");
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBe("ch");
    expect(url.searchParams.get("scope")).toBe("a b");
    expect(url.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:4321/oauth/spotify/callback");
  });
});

describe("spotify shaping", () => {
  test("uri normalisation", () => {
    expect(normalizeSpotifyUri("spotify:track:4uLU6hMCjMI75M1A2tKUQC")).toBe("spotify:track:4uLU6hMCjMI75M1A2tKUQC");
    expect(normalizeSpotifyUri("https://open.spotify.com/album/4uLU6hMCjMI75M1A2tKUQC?si=abc")).toBe("spotify:album:4uLU6hMCjMI75M1A2tKUQC");
    expect(normalizeSpotifyUri("https://open.spotify.com/intl-de/playlist/4uLU6hMCjMI75M1A2tKUQC")).toBe("spotify:playlist:4uLU6hMCjMI75M1A2tKUQC");
    expect(normalizeSpotifyUri("daft punk")).toBeNull();
  });
  test("track + playback", () => {
    const t = shapeTrack({ uri: "spotify:track:x", name: "One More Time", artists: [{ name: "Daft Punk" }], album: { name: "Discovery" }, duration_ms: 320000, external_urls: { spotify: "u" } });
    expect(t).toMatchObject({ name: "One More Time", artists: "Daft Punk", album: "Discovery", durationMs: 320000 });
    expect(shapeTrack(null)).toBeNull();
    const p = shapePlayback({ is_playing: true, progress_ms: 61000, item: { uri: "spotify:track:x", name: "n", artists: [] }, device: { id: "d", name: "Mac", type: "Computer", volume_percent: 50 }, shuffle_state: false, repeat_state: "off" });
    expect(p).toMatchObject({ isPlaying: true, progress: "1:01", device: { name: "Mac", volumePercent: 50 } });
    expect(fmtMs(null)).toBe("?:??");
  });
});

const YT_FIXTURE = `<!DOCTYPE html><html><head><script>var foo = {"a":1};</script></head><body>
<script nonce="x">var ytInitialData = {"contents":{"twoColumnSearchResultsRenderer":{"primaryContents":{"sectionListRenderer":{"contents":[{"itemSectionRenderer":{"contents":[
{"videoRenderer":{"videoId":"dQw4w9WgXcQ","title":{"runs":[{"text":"Rick Astley - Never Gonna Give You Up"}]},"ownerText":{"runs":[{"text":"Rick Astley"}]},"lengthText":{"simpleText":"3:33"},"shortViewCountText":{"simpleText":"1.5B views"},"publishedTimeText":{"simpleText":"14 years ago"},"detailedMetadataSnippets":[{"snippetText":{"runs":[{"text":"The official video for \\"Never Gonna Give You Up\\" {with braces}"}]}}]}},
{"adSlotRenderer":{"x":"y"}},
{"videoRenderer":{"videoId":"abcdefghijk","title":{"runs":[{"text":"Second"}]},"shortBylineText":{"runs":[{"text":"Chan"}]}}},
{"videoRenderer":{"videoId":"dQw4w9WgXcQ","title":{"runs":[{"text":"dup"}]}}}
]}}]}}}},"trackingParams":"it's } tricky"};</script>
<script>var ytInitialPlayerResponse = {"videoDetails":{"videoId":"dQw4w9WgXcQ","title":"Never Gonna Give You Up","lengthSeconds":"213","author":"Rick Astley","viewCount":"1500000000","shortDescription":"desc","keywords":["a","b"],"isLiveContent":false}};</script>
</body></html>`;

describe("youtube ytInitialData extraction", () => {
  test("extracts and parses despite braces in strings", () => {
    const data = extractYtInitialData(YT_FIXTURE);
    expect(data).toBeTruthy();
    expect((data as { trackingParams: string }).trackingParams).toBe("it's } tricky");
    const vids = collectVideoRenderers(data);
    expect(vids).toHaveLength(2); // deduped
    expect(vids[0]).toMatchObject({ videoId: "dQw4w9WgXcQ", title: "Rick Astley - Never Gonna Give You Up", channel: "Rick Astley", duration: "3:33", views: "1.5B views", published: "14 years ago", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
    expect(vids[0]!.description).toContain("{with braces}");
    expect(vids[1]).toMatchObject({ videoId: "abcdefghijk", channel: "Chan", duration: null });
  });
  test("player response", () => {
    const d = shapeVideoDetails(extractPlayerResponse(YT_FIXTURE));
    expect(d).toMatchObject({ videoId: "dQw4w9WgXcQ", channel: "Rick Astley", duration: "3:33", lengthSeconds: 213, keywords: ["a", "b"], isLive: false });
  });
  test("missing / malformed", () => {
    expect(extractYtInitialData("<html>nothing</html>")).toBeNull();
    expect(extractInlineJson("var ytInitialData = {unterminated", "ytInitialData")).toBeNull();
    expect(matchBrace('{"a":"}"}', 0)).toBe(8);
    expect(matchBrace("{{", 0)).toBe(-1);
  });
  test("window[\"ytInitialData\"] form", () => {
    expect(extractInlineJson('window["ytInitialData"] = {"ok":true};', "ytInitialData")).toEqual({ ok: true });
  });
  test("video id parsing", () => {
    expect(parseYouTubeId("dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(parseYouTubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10")).toBe("dQw4w9WgXcQ");
    expect(parseYouTubeId("https://youtu.be/dQw4w9WgXcQ?si=1")).toBe("dQw4w9WgXcQ");
    expect(parseYouTubeId("https://www.youtube.com/shorts/dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(parseYouTubeId("https://music.youtube.com/watch?v=dQw4w9WgXcQ")).toBe("dQw4w9WgXcQ");
    expect(parseYouTubeId("https://example.com/watch?v=dQw4w9WgXcQ")).toBeNull();
    expect(parseYouTubeId("not a video")).toBeNull();
  });
  test("durations + json3 transcript", () => {
    expect(isoDurationToClock("PT1H2M3S")).toBe("1:02:03");
    expect(isoDurationToClock("PT45S")).toBe("0:45");
    expect(isoDurationToClock("bogus")).toBeNull();
    const t = json3ToTranscript({ events: [{ tStartMs: 0, segs: [{ utf8: "Hello " }, { utf8: "world" }] }, { tStartMs: 1000, segs: [{ utf8: "\n" }] }, { tStartMs: 65000, segs: [{ utf8: "Bye" }] }] });
    expect(t).toBe("[0:00] Hello world\n[1:05] Bye");
  });
});

const RSS_FIXTURE = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd">
<channel>
  <title>Test Show</title>
  <itunes:author>Host &amp; Co</itunes:author>
  <description><![CDATA[<p>A <b>show</b> about things.</p>]]></description>
  <link>https://example.com</link>
  <item>
    <title>Episode 2</title>
    <pubDate>Tue, 30 Sep 2026 10:00:00 GMT</pubDate>
    <itunes:duration>3723</itunes:duration>
    <itunes:episode>2</itunes:episode>
    <enclosure url="https://cdn.example.com/ep2.mp3" type="audio/mpeg" length="123"/>
    <description><![CDATA[Second <i>episode</i>]]></description>
    <link>https://example.com/ep2</link>
  </item>
  <item>
    <title>Episode 1</title>
    <pubDate>Mon, 01 Sep 2026 10:00:00 GMT</pubDate>
    <itunes:duration>59:30</itunes:duration>
    <enclosure url="https://cdn.example.com/ep1.mp3" type="audio/mpeg"/>
  </item>
</channel></rss>`;

describe("podcasts", () => {
  test("rss feed parsing", () => {
    const f = parsePodcastFeed(RSS_FIXTURE, 10);
    expect(f.title).toBe("Test Show");
    expect(f.author).toBe("Host & Co");
    expect(f.description).toBe("A show about things.");
    expect(f.totalEpisodes).toBe(2);
    expect(f.episodes[0]).toMatchObject({ title: "Episode 2", published: "2026-09-30", duration: "1:02:03", audioUrl: "https://cdn.example.com/ep2.mp3", link: "https://example.com/ep2", episodeNumber: 2 });
    expect(f.episodes[0]!.description).toBe("Second episode");
    expect(f.episodes[1]).toMatchObject({ title: "Episode 1", duration: "59:30", episodeNumber: null });
    expect(parsePodcastFeed(RSS_FIXTURE, 1).episodes).toHaveLength(1);
  });
  test("bad feed", () => {
    expect(() => parsePodcastFeed("<html><body>nope</body></html>")).toThrow(/channel/);
  });
  test("durations + itunes shaping", () => {
    expect(normalizeDuration("90")).toBe("1:30");
    expect(normalizeDuration("1:02:03")).toBe("1:02:03");
    expect(normalizeDuration("5:7")).toBe("5:7");
    expect(normalizeDuration(undefined)).toBeNull();
    const shows = shapeShows({ results: [{ collectionId: 1, collectionName: "The Daily", artistName: "NYT", feedUrl: "https://feeds.simplecast.com/x", genres: ["Podcasts", "News"], trackCount: 2000, releaseDate: "2026-09-30T09:00:00Z" }] });
    expect(shows[0]).toMatchObject({ id: 1, name: "The Daily", author: "NYT", genres: ["News"], episodeCount: 2000, lastRelease: "2026-09-30" });
  });
});

describe("media connector catalogue", () => {
  test("ids, risks, status wording", async () => {
    expect(mediaConnectors.map((c) => c.id)).toEqual(["spotify", "youtube", "podcasts"]);
    const fakeCtx = { getSecret: () => null, getSetting: <T,>(_k: string, f: T) => f, setSetting() {}, dataDir: "/tmp", emit() {}, log() {}, setInterval: () => () => {} };
    const tools = mediaConnectors.flatMap((c) => c.tools(fakeCtx));
    expect(new Set(tools.map((t) => t.name)).size).toBe(tools.length);
    const risk = new Map(tools.map((t) => [t.name, t.risk]));
    expect(risk.get("spotify_now_playing")).toBe("read");
    expect(risk.get("spotify_play_uri")).toBe("write");
    expect(risk.get("spotify_queue_track")).toBe("write");
    expect(risk.get("youtube_search")).toBe("read");
    const sp = await mediaConnectors[0]!.status(fakeCtx);
    expect(sp.state).toBe("needs_setup");
    expect(sp.missing).toEqual(["spotify.clientId"]);
    const withId = { ...fakeCtx, getSetting: <T,>(k: string, f: T) => (k === "spotify.clientId" ? ("abc" as unknown as T) : f) };
    const sp2 = await mediaConnectors[0]!.status(withId);
    expect(sp2.missing).toEqual(["spotify.refreshToken"]);
    expect((await mediaConnectors[1]!.status(fakeCtx)).state).toBe("ready");
  });
});
