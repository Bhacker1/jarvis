// Media connectors (spec §10 "Media"). `apple_music` is the Apple `music`
// connector (packages/connectors/src/apple) and is intentionally not duplicated here.
import type { Connector } from "@jarvis/core";
import { podcastsConnector } from "./podcasts";
import { spotifyConnector } from "./spotify";
import { youtubeConnector } from "./youtube";

export { spotifyConnector, youtubeConnector, podcastsConnector };
export { spotifyExchangeCode, SPOTIFY_REDIRECT_URI, SPOTIFY_SCOPES, normalizeSpotifyUri, shapeTrack, shapePlayback, fmtMs } from "./spotify";
export * from "./pkce";
export * from "./yt-parse";
export { parsePodcastFeed, shapeShows, normalizeDuration } from "./podcasts";
export type { PodcastShow, PodcastEpisode } from "./podcasts";

export const mediaConnectors: Connector[] = [spotifyConnector, youtubeConnector, podcastsConnector];
