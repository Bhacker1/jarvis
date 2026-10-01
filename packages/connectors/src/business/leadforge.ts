// leadforge connector — read-only view of the LeadForge Mac app's SQLite database.
// Discovers the DB (~/Library/Application Support/com.leadforge.app, …/LeadForge,
// ~/leadforge) and introspects tables generically, so schema changes in the app
// never break JARVIS. Opened with bun:sqlite in readonly mode; SELECT-only queries.
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod/v4";
import type { Connector, ConnectorRequirement, ConnectorStatus, SelfTestResult } from "@jarvis/core";
import { clampInt, defineTool, errorResult, settingString, textResult } from "../_util/comms-common";

type Rec = Record<string, unknown>;

const requirements: ConnectorRequirement[] = [
  { key: "leadforge.dbPath", label: "LeadForge database path (override)", kind: "setting", optional: true, help: "Normally auto-detected. Set only if LeadForge stores its SQLite file somewhere unusual.", placeholder: "~/Library/Application Support/com.leadforge.app/leadforge.sqlite3" },
];

/** Where LeadForge may keep its database, most likely first. */
export function leadforgeSearchRoots(home: string = homedir()): string[] {
  return [join(home, "Library", "Application Support", "com.leadforge.app"), join(home, "Library", "Application Support", "LeadForge"), join(home, "Library", "Containers", "com.leadforge.app", "Data", "Library", "Application Support"), join(home, "leadforge")];
}

const SKIP_DIRS = new Set(["node_modules", ".build", ".git", "dist", "DerivedData", "Tests", "Packaging", ".swiftpm", "build"]);
const DB_RE = /\.(sqlite3?|db)$/i;

/** Recursively list SQLite-looking files under a root (shallow, skipping build dirs). */
export function findDbFiles(root: string, maxDepth = 3): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const p = join(dir, name);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        if (depth < maxDepth && !SKIP_DIRS.has(name) && !name.startsWith(".")) walk(p, depth + 1);
      } else if (DB_RE.test(name) && !/selftest|-wal$|-shm$|-journal$/i.test(name) && st.size > 0) out.push(p);
    }
  };
  walk(root, 0);
  return out;
}

/** Rank candidates: real app data dirs first, names containing "leadforge" first, larger first. */
export function rankDbCandidates(paths: string[]): string[] {
  const score = (p: string): number => {
    let s = 0;
    if (/Application Support/i.test(p)) s += 100;
    if (/com\.leadforge\.app/i.test(p)) s += 50;
    if (/leadforge[^/]*\.(sqlite3?|db)$/i.test(p)) s += 40;
    if (/\.build|\/dist\//i.test(p)) s -= 200;
    try {
      s += Math.min(20, Math.log10(Math.max(1, statSync(p).size)));
    } catch {
      /* ignore */
    }
    return s;
  };
  return [...new Set(paths)].sort((a, b) => score(b) - score(a));
}

/** Locate the LeadForge database: explicit override, else the best-ranked discovery. */
export function discoverLeadforgeDb(opts: { override?: string | null; home?: string } = {}): { path: string | null; searched: string[]; candidates: string[] } {
  const home = opts.home ?? homedir();
  const searched = leadforgeSearchRoots(home);
  if (opts.override) {
    const p = opts.override.replace(/^~(?=\/|$)/, home);
    return { path: existsSync(p) ? p : null, searched: [p], candidates: existsSync(p) ? [p] : [] };
  }
  const candidates = rankDbCandidates(searched.filter((r) => existsSync(r)).flatMap((r) => findDbFiles(r)));
  return { path: candidates[0] ?? null, searched, candidates };
}

export interface TableInfo {
  name: string;
  rows: number;
  columns: { name: string; type: string; pk: boolean }[];
}

/** Only SELECT / WITH statements, single statement, no PRAGMA/ATTACH. */
export function isReadOnlySql(sql: string): boolean {
  const s = sql.trim().replace(/;\s*$/, "");
  if (!s || s.includes(";")) return false;
  if (!/^(select|with)\b/i.test(s)) return false;
  const noStrings = s.replace(/'(?:[^']|'')*'/g, "''").replace(/"(?:[^"]|"")*"/g, '""');
  return !/\b(attach|detach|pragma|insert|update|delete|drop|alter|create|replace|vacuum|reindex)\b/i.test(noStrings);
}

export function openReadonly(path: string): Database {
  return new Database(path, { readonly: true });
}

export function listTables(db: Database): TableInfo[] {
  const names = (db.query("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%' AND name NOT LIKE 'grdb_%' ORDER BY name").all() as { name: string }[]).map((r) => r.name);
  return names.map((name) => {
    const q = `"${name.replace(/"/g, '""')}"`;
    let rows = -1;
    try {
      rows = Number((db.query(`SELECT COUNT(*) AS n FROM ${q}`).get() as { n: number }).n);
    } catch {
      /* virtual tables may refuse */
    }
    const cols = (db.query(`PRAGMA table_info(${q})`).all() as { name: string; type: string; pk: number }[]).map((c) => ({ name: c.name, type: c.type || "", pk: c.pk > 0 }));
    return { name, rows, columns: cols };
  });
}

const TIME_COL_RE = /(created|updated|added|modified|last_?seen|date|time|at)$/i;
const LEAD_TABLE_RE = /lead|prospect|business|place|company/i;
const OUTREACH_TABLE_RE = /outreach|email|message|campaign|sequence|contact_?event|activity/i;

/** Pick the column to order "recent" by (pure). */
export function pickTimeColumn(cols: { name: string; type: string }[]): string | null {
  const preferred = ["created_at", "createdAt", "created", "added_at", "updated_at", "updatedAt", "updated", "timestamp", "date"];
  for (const p of preferred) {
    const hit = cols.find((c) => c.name === p);
    if (hit) return hit.name;
  }
  return cols.find((c) => TIME_COL_RE.test(c.name))?.name ?? null;
}

/** Columns worth showing for a row summary (names, emails, phones, urls, statuses, scores). */
export function pickDisplayColumns(cols: { name: string; type: string }[], max = 8): string[] {
  const interesting = /^(id|name|business_?name|company|title|email|phone|website|url|domain|city|state|status|stage|score|rating|category|source|owner|notes?)$|name$|email|phone|status|score|website|stage/i;
  const picked = cols.filter((c) => interesting.test(c.name)).map((c) => c.name);
  const rest = cols.filter((c) => !picked.includes(c.name) && !/blob/i.test(c.type) && !TIME_COL_RE.test(c.name)).map((c) => c.name);
  return [...picked, ...rest].slice(0, max);
}

export function renderRows(rows: Rec[], columns: string[]): string {
  if (!rows.length) return "(no rows)";
  return rows
    .map((r) => columns.map((c) => `${c}=${fmtCell(r[c])}`).filter((s) => !s.endsWith("=")).join(" · "))
    .join("\n");
}

function fmtCell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Uint8Array) return `<blob ${v.byteLength}B>`;
  const s = typeof v === "string" ? v : String(v);
  return s.length > 80 ? `${s.slice(0, 79)}…` : s;
}

function q(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export const leadforgeConnector: Connector = {
  id: "leadforge",
  name: "LeadForge",
  category: "business",
  description: "Read-only access to the LeadForge lead-finder database on this Mac: tables, counts, recent leads and outreach, ad-hoc SELECT queries.",
  icon: "database",
  requirements,
  guidance: "LeadForge is the user's own lead-generation app; its schema may change, so start with leadforge_tables to see what exists, then leadforge_recent or a SELECT via leadforge_query. Everything is read-only; the app itself is the place to edit leads.",
  status(ctx): ConnectorStatus {
    const d = discoverLeadforgeDb({ override: settingString(ctx, "leadforge.dbPath") });
    if (!d.path) return { state: "unavailable", detail: `No LeadForge database found. Looked in: ${d.searched.join(", ")}. Install/run LeadForge or set \`leadforge.dbPath\`.` };
    try {
      const db = openReadonly(d.path);
      try {
        const tables = listTables(db);
        const total = tables.reduce((s, t) => s + Math.max(0, t.rows), 0);
        return { state: "ready", detail: `${d.path} — ${tables.length} table(s), ${total.toLocaleString("en-US")} rows (read-only)${d.candidates.length > 1 ? `; ${d.candidates.length - 1} other candidate file(s) ignored` : ""}.` };
      } finally {
        db.close();
      }
    } catch (e) {
      return { state: "error", detail: `Found ${d.path} but could not open it read-only: ${e instanceof Error ? e.message : String(e)}` };
    }
  },
  tools: () => [
    defineTool({
      name: "leadforge_tables",
      description: "List the tables in the LeadForge database with row counts and columns — the map for further queries.",
      inputSchema: z.object({}),
      risk: "read",
      async run(ctx) {
        const d = discoverLeadforgeDb({ override: settingString(ctx, "leadforge.dbPath") });
        if (!d.path) return errorResult(`No LeadForge database found (looked in ${d.searched.join(", ")}).`);
        const db = openReadonly(d.path);
        try {
          const tables = listTables(db);
          const lines = tables.map((t) => `${t.name} (${t.rows < 0 ? "?" : t.rows.toLocaleString("en-US")} rows): ${t.columns.map((c) => `${c.name}${c.pk ? "*" : ""}${c.type ? `:${c.type.toLowerCase()}` : ""}`).join(", ")}`);
          return textResult(`Database: ${d.path}\n${lines.join("\n") || "(no tables)"}`, `${tables.length} LeadForge tables`);
        } finally {
          db.close();
        }
      },
    }),
    defineTool({
      name: "leadforge_recent",
      description: "Recent rows from the leads table (auto-detected, or name one), newest first, with the most informative columns. Also summarises counts per status/stage when such a column exists.",
      inputSchema: z.object({
        table: z.string().optional().describe("Table name; default: the table that looks like leads (or outreach when kind=outreach)."),
        kind: z.enum(["leads", "outreach"]).default("leads").describe("Which auto-detected table to use when `table` is omitted."),
        limit: z.number().int().min(1).max(200).default(20),
        search: z.string().max(100).optional().describe("Case-insensitive substring matched against text columns."),
      }),
      risk: "read",
      async run(ctx, input) {
        const d = discoverLeadforgeDb({ override: settingString(ctx, "leadforge.dbPath") });
        if (!d.path) return errorResult(`No LeadForge database found (looked in ${d.searched.join(", ")}).`);
        const db = openReadonly(d.path);
        try {
          const tables = listTables(db).filter((t) => t.rows !== 0);
          const re = input.kind === "outreach" ? OUTREACH_TABLE_RE : LEAD_TABLE_RE;
          const table = input.table ? tables.find((t) => t.name.toLowerCase() === input.table!.toLowerCase()) : tables.filter((t) => re.test(t.name)).sort((a, b) => b.rows - a.rows)[0];
          if (!table) return errorResult(input.table ? `No table named "${input.table}". Tables: ${tables.map((t) => t.name).join(", ")}` : `Could not auto-detect a ${input.kind} table. Tables: ${tables.map((t) => t.name).join(", ")}`);
          const timeCol = pickTimeColumn(table.columns);
          const cols = pickDisplayColumns(table.columns);
          const textCols = table.columns.filter((c) => !/int|real|blob|num/i.test(c.type)).map((c) => c.name);
          const where = input.search && textCols.length ? `WHERE ${textCols.map((c) => `CAST(${q(c)} AS TEXT) LIKE ?`).join(" OR ")}` : "";
          const params = input.search && textCols.length ? textCols.map(() => `%${input.search}%`) : [];
          const order = timeCol ? `ORDER BY ${q(timeCol)} DESC` : "ORDER BY rowid DESC";
          const rows = db.query(`SELECT ${[...cols, ...(timeCol ? [timeCol] : [])].map(q).join(", ")} FROM ${q(table.name)} ${where} ${order} LIMIT ${clampInt(input.limit, 20, 1, 200)}`).all(...params) as Rec[];
          const out = [`${table.name}: ${table.rows.toLocaleString("en-US")} rows total${timeCol ? `, newest by ${timeCol}` : ""}${input.search ? `, filtered by "${input.search}"` : ""}.`];
          const statusCol = table.columns.find((c) => /^(status|stage|state|outcome)$/i.test(c.name))?.name;
          if (statusCol) {
            const groups = db.query(`SELECT ${q(statusCol)} AS k, COUNT(*) AS n FROM ${q(table.name)} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`).all() as { k: unknown; n: number }[];
            out.push(`By ${statusCol}: ${groups.map((g) => `${String(g.k ?? "null")}=${g.n}`).join(", ")}`);
          }
          out.push("", renderRows(rows, [...(timeCol ? [timeCol] : []), ...cols]));
          return textResult(out.join("\n"), `${rows.length} recent ${table.name}`);
        } finally {
          db.close();
        }
      },
    }),
    defineTool({
      name: "leadforge_query",
      description: "Run a read-only SQL SELECT against the LeadForge database (single statement; no writes, PRAGMA or ATTACH). Returns up to 200 rows as JSON.",
      inputSchema: z.object({
        sql: z.string().min(6).max(4000).describe("A single SELECT/WITH statement. LIMIT is added when missing."),
      }),
      risk: "read",
      async run(ctx, input) {
        if (!isReadOnlySql(input.sql)) return errorResult("Only a single SELECT/WITH statement is allowed (no writes, PRAGMA, ATTACH or multiple statements).");
        const d = discoverLeadforgeDb({ override: settingString(ctx, "leadforge.dbPath") });
        if (!d.path) return errorResult(`No LeadForge database found (looked in ${d.searched.join(", ")}).`);
        const db = openReadonly(d.path);
        try {
          const sql = /\blimit\b/i.test(input.sql) ? input.sql : `${input.sql.trim().replace(/;$/, "")} LIMIT 200`;
          const rows = db.query(sql).all() as Rec[];
          const clean = rows.map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v instanceof Uint8Array ? `<blob ${v.byteLength}B>` : v])));
          return { content: [{ type: "json", value: clean }], summary: `${rows.length} row(s)` };
        } catch (e) {
          return errorResult(`SQL error: ${e instanceof Error ? e.message : String(e)}`);
        } finally {
          db.close();
        }
      },
    }),
  ],
  async selfTest(ctx): Promise<SelfTestResult> {
    const t0 = Date.now();
    const s = await this.status(ctx);
    return { ok: s.state === "ready", detail: s.detail ?? s.state, durationMs: Date.now() - t0 };
  },
};
