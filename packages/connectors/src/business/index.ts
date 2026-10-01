// Business connectors (spec §10 "Business"; `crm` is a host connector). Import `businessConnectors` into the registry.
import type { Connector } from "@jarvis/core";
import { calendlyConnector } from "./calendly";
import { leadforgeConnector } from "./leadforge";
import { stripeConnector } from "./stripe";

export const businessConnectors: Connector[] = [stripeConnector, calendlyConnector, leadforgeConnector];

export { stripeConnector, formatMoney, summarizeBalance } from "./stripe";
export { calendlyConnector, shapeEvent as shapeCalendlyEvent } from "./calendly";
export { leadforgeConnector, discoverLeadforgeDb, findDbFiles, rankDbCandidates, leadforgeSearchRoots, isReadOnlySql, listTables, pickTimeColumn, pickDisplayColumns, renderRows, openReadonly } from "./leadforge";
