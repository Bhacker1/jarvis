// Smart home / IoT connectors (spec §10 "Smart home / IoT").
import type { Connector } from "@jarvis/core";
import { homeAssistantConnector } from "./home-assistant";
import { homekitShortcutsConnector } from "./homekit-shortcuts";
import { hueConnector } from "./hue";
import { tailscaleConnector } from "./tailscale";

export { homeAssistantConnector, hueConnector, homekitShortcutsConnector, tailscaleConnector };
export { filterEntities, summariseEntity, entityDomain, isEntityId } from "./home-assistant";
export type { HaEntity, HaEntitySummary } from "./home-assistant";
export { buildLightState, parseHexColor, rgbToHueSat, shapeLights, hueError } from "./hue";
export { filterSceneNames } from "./homekit-shortcuts";
export { parseTailscaleStatus, tailscaleBin } from "./tailscale";
export type { TsPeer, TsStatus } from "./tailscale";

export const homeConnectors: Connector[] = [homeAssistantConnector, hueConnector, homekitShortcutsConnector, tailscaleConnector];
