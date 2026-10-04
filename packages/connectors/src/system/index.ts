// System connectors (spec §10 "System"). `cron` is a host connector and lives in the daemon.
import type { Connector } from "@jarvis/core";
import { applescriptConnector } from "./applescript";
import { clipboardConnector } from "./clipboard";
import { filesystemConnector } from "./filesystem";
import { notifyConnector } from "./notify";
import { openConnector } from "./open";
import { processConnector } from "./process";
import { screenConnector } from "./screen";
import { screenshotConnector } from "./screenshot";
import { shellConnector } from "./shell";
import { shortcutsConnector } from "./shortcuts";
import { spotlightConnector } from "./spotlight";
import { systemInfoConnector } from "./system_info";

export const systemConnectors: Connector[] = [
  shellConnector,
  filesystemConnector,
  processConnector,
  clipboardConnector,
  screenshotConnector,
  screenConnector,
  systemInfoConnector,
  openConnector,
  notifyConnector,
  applescriptConnector,
  shortcutsConnector,
  spotlightConnector,
];

export {
  applescriptConnector,
  clipboardConnector,
  filesystemConnector,
  notifyConnector,
  openConnector,
  processConnector,
  screenConnector,
  screenshotConnector,
  shellConnector,
  shortcutsConnector,
  spotlightConnector,
  systemInfoConnector,
};
