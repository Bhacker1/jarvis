// @jarvis/connectors — aggregate export of every connector pack + channels.
import type { Connector } from "@jarvis/core";
import { systemConnectors } from "./system";
import { appleConnectors } from "./apple";
import { webConnectors } from "./web";
import { dataConnectors } from "./data";
import { devConnectors } from "./dev";
import { homeConnectors } from "./home";
import { mediaConnectors } from "./media";
import { productivityConnectors } from "./productivity";
import { commsConnectors } from "./comms";
import { businessConnectors } from "./business";
import { healthConnectors } from "./health";
import { customConnectors } from "./custom";

export {
  systemConnectors,
  appleConnectors,
  webConnectors,
  dataConnectors,
  devConnectors,
  homeConnectors,
  mediaConnectors,
  productivityConnectors,
  commsConnectors,
  businessConnectors,
  healthConnectors,
  customConnectors,
};

/** Every package connector (host connectors live in the daemon). */
export const allConnectors: Connector[] = [
  ...systemConnectors,
  ...appleConnectors,
  ...webConnectors,
  ...dataConnectors,
  ...devConnectors,
  ...homeConnectors,
  ...mediaConnectors,
  ...productivityConnectors,
  ...commsConnectors,
  ...businessConnectors,
  ...healthConnectors,
  ...customConnectors,
];

export * from "./channels";
export { createMcpConnector, listMcpTools, McpConnection, McpConnectError, validateServerConfig } from "./mcp";
export type { McpConnector, McpServerConfig, McpTool, McpToolInfo, McpConnectorOptions } from "./mcp";
export { browserSettings, closeBrowser, findChrome, getBrowser, HeadlessChrome, withVisibleBrowser } from "./web";
export type { CdpTab } from "./web";
export { spotifyExchangeCode, SPOTIFY_REDIRECT_URI } from "./media";
