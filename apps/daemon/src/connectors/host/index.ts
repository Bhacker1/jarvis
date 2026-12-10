// Daemon-state ("host") connectors — spec §1 / §10. memory, pulse, protocols
// live in their own modules and are picked up by connectors/index.ts.
export { tasksConnector, taskTools, renderTask } from "./tasks";
export { crmConnector, crmTools, renderContact, renderDeal } from "./crm";
export { claudeCodeConnector, claudeCodeTools, jobTranscriptTail, renderJob } from "./claude-code";
export { googleConnector, googleTools, googleEventSources, googleConnectorStatus, GOOGLE_HELP } from "./google";
export { appleHealthConnector, healthTools, resolveMetric, METRIC_ALIASES } from "./apple-health";
export { schoolConnector, schoolTools, schoolConnectorStatus, schoolConnectorStatusOf, SCHOOL_REQ } from "./school";
export { createConnectorsMetaConnector, renderSetupInstructions, renderConnectorLine, type ConnectorsMetaDeps } from "./connectors-meta";
export { assertScopedSecretRefs, createMcpMetaConnector, renderMcpServer, type McpMetaDeps } from "./mcp-meta";

import type { Connector } from "@jarvis/core";
import { tasksConnector } from "./tasks";
import { crmConnector } from "./crm";
import { claudeCodeConnector } from "./claude-code";
import { googleConnector } from "./google";
import { appleHealthConnector } from "./apple-health";
import { schoolConnector } from "./school";

/** Static host connectors (the two meta connectors are factory-built in connectors/index.ts). */
export const staticHostConnectors: Connector[] = [tasksConnector, crmConnector, claudeCodeConnector, googleConnector, appleHealthConnector, schoolConnector];
