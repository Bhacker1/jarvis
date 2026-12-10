// Shared scaffolding for school tests that touch the store: an in-memory SQLite
// (JARVIS_DB_PATH must be set before db/client.ts loads, hence dynamic imports)
// and a scratch data dir. Import this FIRST in a test file.
import fs from "node:fs";

process.env.JARVIS_DB_PATH = ":memory:";
process.env.JARVIS_DATA_DIR = process.env.JARVIS_DATA_DIR || `${process.env.TMPDIR || "/tmp"}/jarvis-test-school-${process.pid}`;
fs.mkdirSync(process.env.JARVIS_DATA_DIR, { recursive: true });

// HARD GUARD (same as connectors/__tests__/_fixtures.ts): never run against the real database.
const config = await import("../../config");
if (config.DB_PATH !== ":memory:") {
  throw new Error(`REFUSING TO RUN: db/client was loaded with DB_PATH=${config.DB_PATH}. Import ./_db before anything that touches the database.`);
}
export const client = await import("../../db/client");
const filename = (client.sqlite as unknown as { filename?: string }).filename;
if (filename && filename !== ":memory:") throw new Error(`REFUSING TO RUN: sqlite is open on ${filename}, not :memory:`);
client.ensureSchema();

export const DATA_DIR = config.DATA_DIR;
export const store = await import("../store");
export const repo = await import("../../db/repo");

/** Empty the school tables and every school setting. */
export function resetSchool() {
  store.resetSchoolStoreForTests();
  client.sqlite.exec("DELETE FROM settings WHERE key LIKE 'school.%' OR key LIKE 'school\\_google\\_%' ESCAPE '\\'");
}
