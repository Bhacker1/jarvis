// Web connectors (spec §10 "Web"). Import `webConnectors` into the registry.
import type { Connector } from "@jarvis/core";
import { browserConnector } from "./browser";
import { hackernewsConnector } from "./hackernews";
import { httpConnector } from "./http";
import { newsConnector } from "./news";
import { rssConnector } from "./rss";
import { webSearchConnector } from "./search";
import { watchConnector } from "./watch";
import { weatherConnector } from "./weather";
import { wikipediaConnector } from "./wikipedia";

export const webConnectors: Connector[] = [
  httpConnector,
  webSearchConnector,
  browserConnector,
  rssConnector,
  weatherConnector,
  wikipediaConnector,
  hackernewsConnector,
  newsConnector,
  watchConnector,
];

export { browserConnector, browserSettings, closeBrowser, getBrowser, withVisibleBrowser } from "./browser";
export { hackernewsConnector } from "./hackernews";
export { httpConnector } from "./http";
export { newsConnector, NEWS_PRESETS } from "./news";
export { rssConnector, loadFeed, pollFeeds, appendSeen, RSS_FEEDS_KEY, RSS_SEEN_KEY } from "./rss";
export { webSearchConnector, duckDuckGoSearch, parseDdgHtml, parseDdgLite } from "./search";
export { watchConnector, pollWatches, WATCH_ITEMS_KEY } from "./watch";
export { weatherConnector } from "./weather";
export { wikipediaConnector } from "./wikipedia";
export { HeadlessChrome, CdpConnection, findChrome } from "./cdp";
export type { CdpTab } from "./cdp";
