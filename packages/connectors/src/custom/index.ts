// Owner-built connectors (roadmap 6d). `build_tool` launches a Claude Code job
// that creates ./<name>/index.ts exporting a Connector and appends it to the
// list below; `reload_connectors` re-imports this module at runtime (with a
// cache-busting query) and swaps the registered custom connectors.
import type { Connector } from "@jarvis/core";

export const customConnectors: Connector[] = [];
