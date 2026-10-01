// Host connector: lets JARVIS inspect its own connector catalogue, so it can tell
// the user exactly what to paste where. Built with a factory so the accessors
// come from connectors/index.ts without a circular import.
import { z } from "zod/v4";
import type { Connector, SelfTestResult, Tool } from "@jarvis/core";
import type { ConnectorInfoFull } from "@jarvis/shared";
import { defineTool, ready, textResult } from "./_util";

export interface ConnectorsMetaDeps {
  listConnectorInfo(): Promise<ConnectorInfoFull[]>;
  getConnectorInfo(id: string): Promise<ConnectorInfoFull | null>;
  testConnector(id: string): Promise<SelfTestResult>;
}

export function renderConnectorLine(c: ConnectorInfoFull): string {
  return `• ${c.id} — ${c.name} [${c.category}] ${c.state}${c.detail ? `: ${c.detail}` : ""} (${c.toolCount} tool${c.toolCount === 1 ? "" : "s"}${c.trusted ? "" : ", untrusted"})`;
}

export function renderSetupInstructions(c: ConnectorInfoFull): string {
  const lines = [`${c.name} (${c.id}) — ${c.state}${c.detail ? `: ${c.detail}` : ""}`, c.description];
  if (!c.requirements.length) lines.push("No setup needed.");
  else {
    lines.push("Requirements:");
    for (const r of c.requirements) {
      const kind = r.kind === "secret" ? "secret (stored encrypted)" : r.kind;
      lines.push(`  - ${r.label} [${r.key}] — ${kind}${r.optional ? ", optional" : ""} — ${r.configured ? "configured" : "MISSING"}${r.help ? `\n      ${r.help}` : ""}${r.placeholder ? `\n      e.g. ${r.placeholder}` : ""}`);
    }
    lines.push(`Paste values in Connectors → ${c.name} → Setup (or send them to JARVIS and ask it to save them via the connector setup).`);
  }
  if (c.tools?.length) lines.push(`Tools: ${c.tools.map((t) => `${t.name} (${t.risk}/${t.policy})`).join(", ")}`);
  return lines.join("\n");
}

export function createConnectorsMetaConnector(deps: ConnectorsMetaDeps): Connector {
  const tools: Tool[] = [
    defineTool({
      name: "list_connectors",
      description: "List every connector JARVIS has, with state (ready | needs_setup | unavailable | error), a one-line detail and tool count. Filter by state or category.",
      inputSchema: z.object({
        state: z.enum(["ready", "needs_setup", "unavailable", "error", "all"]).default("all"),
        category: z.string().max(40).optional(),
        q: z.string().max(100).optional().describe("Substring on id/name/description."),
      }),
      risk: "read",
      async run(_ctx, input) {
        const q = input.q?.trim().toLowerCase();
        const list = (await deps.listConnectorInfo()).filter((c) => (input.state === "all" || c.state === input.state) && (!input.category || c.category === input.category) && (!q || c.id.includes(q) || c.name.toLowerCase().includes(q) || c.description.toLowerCase().includes(q)));
        if (!list.length) return textResult("No connectors match.", "no connectors");
        const byState = list.reduce<Record<string, number>>((acc, c) => ((acc[c.state] = (acc[c.state] ?? 0) + 1), acc), {});
        const summary = Object.entries(byState)
          .map(([s, n]) => `${n} ${s}`)
          .join(", ");
        return {
          content: [
            { type: "text", text: `${list.length} connectors (${summary}):\n${list.map(renderConnectorLine).join("\n")}` },
            { type: "json", value: list.map((c) => ({ id: c.id, name: c.name, category: c.category, state: c.state, detail: c.detail, missing: c.missing, toolCount: c.toolCount, trusted: c.trusted })) },
          ],
          summary: `${list.length} connectors: ${summary}`,
        };
      },
    }),
    defineTool({
      name: "connector_setup_instructions",
      description: "Exact setup steps for one connector: which keys are required, where to get them, which are already configured — so you can tell the user precisely what to paste.",
      inputSchema: z.object({ id: z.string().min(1).describe("Connector id from list_connectors.") }),
      risk: "read",
      async run(_ctx, input) {
        const c = await deps.getConnectorInfo(input.id.trim());
        if (!c) throw new Error(`connector "${input.id}" not found (use list_connectors)`);
        return {
          content: [
            { type: "text", text: renderSetupInstructions(c) },
            { type: "json", value: { id: c.id, state: c.state, detail: c.detail, missing: c.missing, requirements: c.requirements } },
          ],
          summary: `${c.name}: ${c.state}`,
        };
      },
    }),
    defineTool({
      name: "test_connector",
      description: "Run a connector's cheap self-test (no side effects) and report whether it works.",
      inputSchema: z.object({ id: z.string().min(1) }),
      risk: "read",
      async run(_ctx, input) {
        const r = await deps.testConnector(input.id.trim());
        return { content: [{ type: "text", text: `${r.ok ? "OK" : "FAILED"}: ${r.detail}${r.durationMs != null ? ` (${r.durationMs} ms)` : ""}` }, { type: "json", value: r }], summary: `${input.id}: ${r.ok ? "ok" : "failed"}`, isError: !r.ok };
      },
    }),
  ];

  return {
    id: "connectors_meta",
    name: "Connectors",
    category: "meta",
    icon: "plug-zap",
    description: "JARVIS's view of its own connectors: what is ready, what needs setup and exactly how to set it up.",
    requirements: [],
    guidance: "When the user asks for something a connector could do but it is not ready, call connector_setup_instructions and relay the exact keys and where to get them — do not guess. After the user saves credentials, test_connector confirms it.",
    status: () => ready(),
    tools: () => tools,
    async selfTest() {
      const t0 = Date.now();
      const list = await deps.listConnectorInfo();
      const readyCount = list.filter((c) => c.state === "ready").length;
      return { ok: true, detail: `${readyCount}/${list.length} connectors ready`, durationMs: Date.now() - t0 };
    },
  };
}
