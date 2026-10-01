// Dev connectors (spec §10 "Dev"). `claude_code` is a host connector and lives
// in apps/daemon/src/connectors/ — it is intentionally NOT here.
import type { Connector } from "@jarvis/core";
import { codeSearchConnector } from "./code-search";
import { dockerConnector } from "./docker";
import { gitConnector } from "./git";
import { githubConnector } from "./github";
import { npmConnector } from "./npm";
import { vercelConnector } from "./vercel";

export { gitConnector, githubConnector, vercelConnector, npmConnector, dockerConnector, codeSearchConnector };
export { parsePorcelainStatus, resolveRepo, expandHome } from "./git";
export * from "./gh-shape";
export { shapeDeployment } from "./vercel";
export { shapeSearchHit, isValidPackageName } from "./npm";
export { parseJsonLines } from "./docker";
export { buildRgArgs, buildGrepArgs, fileTypeGlobs, parseGrepOutput, groupHits, resolveRoots } from "./code-search";

export const devConnectors: Connector[] = [gitConnector, githubConnector, vercelConnector, npmConnector, dockerConnector, codeSearchConnector];
