// Shared scaffolding: in-memory SQLite (JARVIS_DB_PATH must be set before
// db/client.ts loads → dynamic imports), a writable DATA_DIR for the secrets
// master key, and a tiny fake connector with every requirement kind.
import fs from "node:fs";
import type { Connector, ConnectorContext, EventSource, Tool, ToolContext } from "@jarvis/core";
import { z } from "zod/v4";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-connectors-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

// HARD GUARD. db/client.ts reads JARVIS_DB_PATH when it is first evaluated. If a
// test file statically imports anything that reaches it before this fixture runs,
// the module cache already points at the REAL ~/.jarvis2/jarvis.db and resetDb()
// would wipe the user's data. Refuse to proceed unless the DB is in memory.
const config = await import("../../config");
if (config.DB_PATH !== ":memory:") {
  throw new Error(`REFUSING TO RUN: db/client was loaded with DB_PATH=${config.DB_PATH}. Test files must import ./_fixtures BEFORE any module that touches the database (use dynamic imports after it).`);
}
export const client = await import("../../db/client");
if ((client.sqlite as unknown as { filename?: string }).filename && (client.sqlite as unknown as { filename: string }).filename !== ":memory:") {
  throw new Error(`REFUSING TO RUN: sqlite is open on ${(client.sqlite as unknown as { filename: string }).filename}, not :memory:`);
}
export const repo = await import("../../db/repo");
export const mk2 = await import("../../db/repo-mk2");
export const secrets = await import("../../secrets");
export const host = await import("../../core/host");

client.ensureSchema();

function assertInMemory() {
  const name = (client.sqlite as unknown as { filename?: string }).filename;
  if (config.DB_PATH !== ":memory:" || (name && name !== ":memory:")) throw new Error("resetDb() refused: database is not in memory");
}

export function resetDb() {
  assertInMemory();
  for (const t of ["tasks", "contacts", "deals", "mcp_servers", "events", "secrets"]) {
    try {
      client.sqlite.exec(`DELETE FROM ${t}`);
    } catch {
      /* table may not exist */
    }
  }
  client.sqlite.exec("DELETE FROM settings WHERE key LIKE 'connectors.%' OR key LIKE 'policy.%' OR key LIKE 'fake.%' OR key LIKE 'spotify.%'");
}

export function toolCtx(actor: ToolContext["actor"] = { kind: "user", via: "test" }): ToolContext {
  return host.makeToolContext(actor, "web", { scope: "test" });
}

export function connectorCtx(scope = "test"): ConnectorContext {
  return host.makeConnectorContext(scope);
}

export function toolMap(tools: Tool[]): Record<string, Tool> {
  return Object.fromEntries(tools.map((t) => [t.name, t]));
}

export function resultText(r: { content: { type: string; text?: string; value?: unknown }[] }): string {
  return r.content.map((c) => (c.type === "text" ? c.text ?? "" : c.type === "json" ? JSON.stringify(c.value) : "[image]")).join("\n");
}

export function resultJson<T = unknown>(r: { content: { type: string; value?: unknown }[] }): T {
  const j = r.content.find((c) => c.type === "json");
  if (!j) throw new Error(`no json block in result: ${resultText(r as { content: { type: string; text?: string; value?: unknown }[] })}`);
  return j.value as T;
}

/** A connector with a secret, a setting and an oauth requirement; ready only when both the secret and setting exist. */
export function makeFakeConnector(opts: { id?: string; category?: Connector["category"]; withSource?: boolean } = {}): Connector & { started: number; stopped: number } {
  const id = opts.id ?? "fake";
  const self = {
    started: 0,
    stopped: 0,
    id,
    name: "Fake service",
    category: opts.category ?? "productivity",
    description: "A fake connector for tests.",
    icon: "flask-conical",
    requirements: [
      { key: `${id}.token`, label: "API token", kind: "secret" as const, help: "Paste the token from the fake dashboard." },
      { key: `${id}.workspace`, label: "Workspace", kind: "setting" as const, placeholder: "acme" },
      { key: `${id}.login`, label: "Login", kind: "oauth" as const, optional: true },
    ],
    status(ctx: ConnectorContext) {
      const missing: string[] = [];
      if (!ctx.getSecret(`${id}.token`)) missing.push(`${id}.token`);
      if (!ctx.getSetting(`${id}.workspace`, null)) missing.push(`${id}.workspace`);
      return missing.length ? { state: "needs_setup" as const, detail: `Missing ${missing.join(", ")}`, missing } : { state: "ready" as const, detail: "Token present." };
    },
    tools(): Tool[] {
      return [
        {
          name: `${id}_read`,
          description: "Read something from the fake service.",
          inputSchema: z.object({ q: z.string().optional() }),
          risk: "read",
          async run() {
            return { content: [{ type: "text", text: "ok" }] };
          },
        },
        {
          name: `${id}_send`,
          description: "Send something via the fake service.",
          inputSchema: z.object({ text: z.string() }),
          risk: "send",
          async run() {
            return { content: [{ type: "text", text: "sent" }] };
          },
        },
        {
          name: `${id}_hidden`,
          description: "Hidden pulse-only tool.",
          inputSchema: z.object({}),
          risk: "read",
          hidden: true,
          async run() {
            return { content: [{ type: "text", text: "hidden" }] };
          },
        },
      ];
    },
    eventSources: opts.withSource === false
      ? undefined
      : (): EventSource[] => [
          {
            id: "poll",
            description: "Fake poller.",
            start: () => {
              self.started++;
              return () => {
                self.stopped++;
              };
            },
          },
        ],
    async selfTest(ctx: ConnectorContext) {
      return { ok: !!ctx.getSecret(`${id}.token`), detail: ctx.getSecret(`${id}.token`) ? "token accepted" : "no token", durationMs: 1 };
    },
  };
  return self as Connector & { started: number; stopped: number };
}
