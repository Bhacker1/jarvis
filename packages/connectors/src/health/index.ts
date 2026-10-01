// Health connectors (spec §10 "Health/body"; `apple_health` is a host connector). Import `healthConnectors` into the registry.
import type { Connector } from "@jarvis/core";
import { ouraConnector } from "./oura";
import { whoopConnector } from "./whoop";

export const healthConnectors: Connector[] = [ouraConnector, whoopConnector];

export { ouraConnector, mergeOuraDays, renderOuraDays } from "./oura";
export type { OuraDay } from "./oura";
export { whoopConnector, shapeRecovery, shapeSleep, shapeCycle, renderRecoveries } from "./whoop";
export type { WhoopRecovery, WhoopSleep, WhoopCycle } from "./whoop";
