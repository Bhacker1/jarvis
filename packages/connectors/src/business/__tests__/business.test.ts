import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTestCtx, resultText } from "../../_util/sys-test-ctx";
import { businessConnectors } from "..";
import { formatMoney, summarizeBalance } from "../stripe";
import { shapeEvent } from "../calendly";
import { discoverLeadforgeDb, findDbFiles, isReadOnlySql, leadforgeSearchRoots, listTables, pickDisplayColumns, pickTimeColumn, rankDbCandidates, renderRows } from "../leadforge";

describe("business connector contract", () => {
  test("stripe/calendly need their token; leadforge status depends on the Mac", async () => {
    const { connectorCtx } = makeTestCtx();
    const byId = Object.fromEntries(businessConnectors.map((c) => [c.id, c]));
    expect(Object.keys(byId)).toEqual(["stripe", "calendly", "leadforge"]);
    expect(await byId.stripe!.status(connectorCtx)).toMatchObject({ state: "needs_setup", missing: ["stripe.secretKey"] });
    expect(await byId.calendly!.status(connectorCtx)).toMatchObject({ state: "needs_setup", missing: ["calendly.token"] });
    const lf = await byId.leadforge!.status(connectorCtx);
    expect(["ready", "unavailable", "error"]).toContain(lf.state);
    expect(lf.detail).toBeTruthy();
    for (const c of businessConnectors) for (const t of c.tools(connectorCtx)) expect(t.risk).toBe("read");
    const test = makeTestCtx({ secrets: { "stripe.secretKey": "sk_test_123" } }).connectorCtx;
    expect((await byId.stripe!.status(test)).detail).toContain("TEST mode");
  });
});

describe("stripe + calendly pure helpers", () => {
  test("money formatting incl. zero-decimal currencies", () => {
    expect(formatMoney(123456, "usd")).toBe("$1,234.56");
    expect(formatMoney(1200, "jpy")).toBe("¥1,200");
    expect(formatMoney(-500, "eur")).toBe("-€5.00");
    expect(summarizeBalance({ available: [{ amount: 1000, currency: "usd" }], pending: [{ amount: 250, currency: "usd" }, { amount: 100, currency: "gbp" }], livemode: false })).toBe("Available: $10.00\nPending: $2.50, £1.00\n(TEST mode)");
  });
  test("calendly event shaping", () => {
    expect(shapeEvent({ name: "Intro", start_time: "2026-10-02T15:00:00Z", end_time: "2026-10-02T15:30:00Z", status: "active", location: { type: "zoom", join_url: "https://zoom.us/j/1" }, invitees_counter: { active: 1 }, uri: "https://api.calendly.com/scheduled_events/abc" })).toEqual({
      name: "Intro",
      start: "2026-10-02T15:00:00Z",
      end: "2026-10-02T15:30:00Z",
      status: "active",
      location: "https://zoom.us/j/1",
      invitees: 1,
      uri: "https://api.calendly.com/scheduled_events/abc",
    });
  });
});

describe("leadforge discovery + introspection", () => {
  const home = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "jarvis-lf-home-"));
  const appDir = join(home, "Library", "Application Support", "com.leadforge.app");
  const repoDir = join(home, "leadforge");
  mkdirSync(appDir, { recursive: true });
  mkdirSync(join(repoDir, ".build"), { recursive: true });
  mkdirSync(join(repoDir, "dist", "selftest"), { recursive: true });
  const appDb = join(appDir, "leadforge.sqlite3");
  const db = new Database(appDb);
  db.exec(`CREATE TABLE leads (id INTEGER PRIMARY KEY, business_name TEXT, email TEXT, phone TEXT, website TEXT, status TEXT, score REAL, created_at TEXT, notes BLOB);
    CREATE TABLE outreach_events (id INTEGER PRIMARY KEY, lead_id INTEGER, kind TEXT, sent_at TEXT);
    CREATE TABLE grdb_migrations (identifier TEXT);
    INSERT INTO leads VALUES (1, 'Cedar Ridge Golf', 'info@cedar.example', '+1555', 'https://cedar.example', 'contacted', 82.5, '2026-09-28T10:00:00Z', NULL),
                             (2, 'Fox Golf', 'hello@fox.example', NULL, 'https://fox.example', 'new', 64, '2026-09-30T09:00:00Z', NULL),
                             (3, 'Ferry Landing', NULL, '+1444', NULL, 'new', 70, '2026-09-29T09:00:00Z', NULL);
    INSERT INTO outreach_events VALUES (1, 1, 'email', '2026-09-28T11:00:00Z');`);
  db.close();
  writeFileSync(join(repoDir, ".build", "build.db"), "SQLite format 3\u0000" + "x".repeat(100)); // Swift build artefact: must be ignored
  writeFileSync(join(repoDir, "dist", "selftest", "leadforge-selftest.sqlite3"), "SQLite format 3\u0000");

  test("search roots, file discovery and ranking prefer the app's data dir and skip build dirs", () => {
    expect(leadforgeSearchRoots(home)[0]).toBe(appDir);
    expect(findDbFiles(repoDir)).toEqual([]); // .build skipped, selftest skipped
    expect(findDbFiles(appDir)).toEqual([appDb]);
    expect(rankDbCandidates([join(repoDir, "x.db"), appDb])[0]).toBe(appDb);
    const d = discoverLeadforgeDb({ home });
    expect(d.path).toBe(appDb);
    expect(discoverLeadforgeDb({ home, override: "~/Library/Application Support/com.leadforge.app/leadforge.sqlite3" }).path).toBe(appDb);
    expect(discoverLeadforgeDb({ home, override: join(home, "nope.db") }).path).toBeNull();
    expect(discoverLeadforgeDb({ home: mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "empty-")) }).path).toBeNull();
  });

  test("tables, time/display column picking, rendering, SQL guard", () => {
    const ro = new Database(appDb, { readonly: true });
    const tables = listTables(ro);
    ro.close();
    expect(tables.map((t) => [t.name, t.rows])).toEqual([
      ["leads", 3],
      ["outreach_events", 1],
    ]);
    const leads = tables[0]!;
    expect(pickTimeColumn(leads.columns)).toBe("created_at");
    expect(pickTimeColumn(tables[1]!.columns)).toBe("sent_at");
    expect(pickDisplayColumns(leads.columns)).toEqual(["id", "business_name", "email", "phone", "website", "status", "score", "notes"]);
    expect(renderRows([{ id: 1, email: null, name: "x".repeat(100) }], ["id", "email", "name"])).toBe(`id=1 · name=${"x".repeat(79)}…`);
    expect(isReadOnlySql("SELECT * FROM leads")).toBe(true);
    expect(isReadOnlySql("  with x as (select 1) select * from x;")).toBe(true);
    expect(isReadOnlySql("DELETE FROM leads")).toBe(false);
    expect(isReadOnlySql("SELECT 1; DROP TABLE leads")).toBe(false);
    expect(isReadOnlySql("PRAGMA table_info(leads)")).toBe(false);
    expect(isReadOnlySql("SELECT * FROM leads WHERE note = 'attach me'")).toBe(true);
    expect(isReadOnlySql("ATTACH DATABASE 'x' AS y")).toBe(false);
  });

  test("tools against the fixture via the dbPath override: tables, recent (auto-detect + search), query (read-only)", async () => {
    const { connectorCtx, toolCtx } = makeTestCtx({ settings: { "leadforge.dbPath": appDb } });
    const lf = businessConnectors.find((c) => c.id === "leadforge")!;
    const s = await lf.status(connectorCtx);
    expect(s.state).toBe("ready");
    expect(s.detail).toContain("2 table(s), 4 rows");
    const tools = Object.fromEntries(lf.tools(connectorCtx).map((t) => [t.name, t]));
    const tbl = resultText(await tools.leadforge_tables!.run(toolCtx, {}));
    expect(tbl).toContain("leads (3 rows)");
    expect(tbl).not.toContain("grdb_migrations");
    const recent = resultText(await tools.leadforge_recent!.run(toolCtx, { limit: 2 }));
    expect(recent).toContain("leads: 3 rows total, newest by created_at");
    expect(recent).toContain("By status: new=2, contacted=1");
    expect(recent.indexOf("Fox Golf")).toBeLessThan(recent.indexOf("Ferry Landing"));
    expect(recent).not.toContain("Cedar Ridge");
    const search = resultText(await tools.leadforge_recent!.run(toolCtx, { search: "cedar" }));
    expect(search).toContain("Cedar Ridge Golf");
    expect(search).not.toContain("Fox Golf");
    const outreach = resultText(await tools.leadforge_recent!.run(toolCtx, { kind: "outreach" }));
    expect(outreach).toContain("outreach_events: 1 rows total");
    const q = await tools.leadforge_query!.run(toolCtx, { sql: "SELECT status, COUNT(*) AS n FROM leads GROUP BY status ORDER BY n DESC" });
    expect(q.isError).toBeFalsy();
    expect(q.content[0]).toEqual({ type: "json", value: [{ status: "new", n: 2 }, { status: "contacted", n: 1 }] });
    const w = await tools.leadforge_query!.run(toolCtx, { sql: "UPDATE leads SET status='x'" });
    expect(w.isError).toBe(true);
    const ro = new Database(appDb, { readonly: true });
    expect((ro.query("SELECT COUNT(*) AS n FROM leads WHERE status='x'").get() as { n: number }).n).toBe(0);
    ro.close();
    const bad = await tools.leadforge_query!.run(toolCtx, { sql: "SELECT nope FROM leads" });
    expect(bad.isError).toBe(true);
    expect(resultText(bad)).toMatch(/SQL error/);
  });
});
