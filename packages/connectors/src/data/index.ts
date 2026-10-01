// Data / finance connectors (spec §10 "Data/finance"). Import `dataConnectors` into the registry.
import type { Connector } from "@jarvis/core";
import { cryptoConnector } from "./crypto";
import { fxConnector } from "./fx";
import { polymarketConnector } from "./polymarket";
import { stocksConnector } from "./stocks";
import { unitsMathConnector } from "./units-math";

export const dataConnectors: Connector[] = [stocksConnector, cryptoConnector, polymarketConnector, fxConnector, unitsMathConnector];

export { cryptoConnector } from "./crypto";
export { fxConnector } from "./fx";
export { polymarketConnector } from "./polymarket";
export { stocksConnector, parseStooqQuote, parseStooqHistory, parseYahooChart } from "./stocks";
export { unitsMathConnector } from "./units-math";
export { evaluate as evaluateMath, formatNumber, MathError } from "./math-eval";
export { convertUnits, findUnit, listUnits, parseQuantity, UnitError } from "./units";
