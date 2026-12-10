import { Database } from "bun:sqlite";
import { drizzle } from "drizzle-orm/bun-sqlite";
import { DB_PATH, ensureDirs } from "../config";
import * as schema from "./schema";
import { warn } from "../util/log";

ensureDirs();

export const sqlite = new Database(DB_PATH, { create: true });
if (DB_PATH !== ":memory:") sqlite.exec("PRAGMA journal_mode = WAL;");
sqlite.exec("PRAGMA foreign_keys = ON;");
sqlite.exec("PRAGMA busy_timeout = 5000;");

/**
 * Whether the FTS5 extension is compiled into this SQLite build. Bun bundles
 * SQLite with FTS5, but a system `libsqlite3` without it would make the
 * `memories_fts` virtual table impossible; `ensureSchema()` detects that and
 * repo-mk2 falls back to LIKE search. Read via `isFtsAvailable()`.
 */
let ftsAvailable = false;
export const isFtsAvailable = () => ftsAvailable;

function detectFts5(): boolean {
  try {
    const row = sqlite
      .query<{ ok: number }, []>("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS ok")
      .get();
    if (row?.ok === 1) return true;
  } catch {
    /* compile option query unsupported → probe below */
  }
  try {
    sqlite.exec("CREATE VIRTUAL TABLE IF NOT EXISTS __fts5_probe USING fts5(x); DROP TABLE __fts5_probe;");
    return true;
  } catch {
    return false;
  }
}

/**
 * Authoritative schema bootstrap. Runs on every boot; CREATE TABLE IF NOT
 * EXISTS makes it idempotent so there is no separate migration step.
 */
export function ensureSchema() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      default_branch TEXT,
      remote TEXT,
      registered INTEGER NOT NULL DEFAULT 1,
      last_scanned_at INTEGER,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      model TEXT,
      permission_mode TEXT NOT NULL DEFAULT 'bypassPermissions',
      worktree_path TEXT,
      branch TEXT,
      base_branch TEXT,
      base_sha TEXT,
      session_id TEXT,
      num_turns INTEGER,
      total_cost_usd REAL,
      error TEXT,
      review TEXT,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS jobs_status_idx ON jobs(status);
    CREATE INDEX IF NOT EXISTS jobs_project_idx ON jobs(project_id);

    CREATE TABLE IF NOT EXISTS job_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL,
      payload TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS job_events_job_seq_idx ON job_events(job_id, seq);

    CREATE TABLE IF NOT EXISTS job_diffs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      change_type TEXT NOT NULL,
      additions INTEGER NOT NULL DEFAULT 0,
      deletions INTEGER NOT NULL DEFAULT 0,
      patch TEXT,
      captured_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS job_diffs_job_idx ON job_diffs(job_id);

    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      notes TEXT,
      status TEXT NOT NULL DEFAULT 'todo',
      priority INTEGER,
      due_at INTEGER,
      source TEXT,
      created_at INTEGER NOT NULL,
      completed_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS contacts (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      company TEXT,
      notes TEXT,
      tags TEXT,
      source TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS deals (
      id TEXT PRIMARY KEY,
      contact_id TEXT,
      title TEXT NOT NULL,
      stage TEXT NOT NULL DEFAULT 'lead',
      value REAL,
      next_action TEXT,
      next_action_at INTEGER,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS health_metrics (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      metric TEXT NOT NULL,
      day TEXT NOT NULL,
      unit TEXT,
      sum REAL,
      avg REAL,
      min REAL,
      max REAL,
      count INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS health_metric_day_uniq ON health_metrics(metric, day);

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      device_label TEXT,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT
    );

    CREATE TABLE IF NOT EXISTS secrets (
      key TEXT PRIMARY KEY,
      ciphertext TEXT NOT NULL,
      nonce TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      claude_session_id TEXT,
      created_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT,
      created_at INTEGER NOT NULL
    );
  `);
  ensureMk2Schema();
  ensureMk2Columns();
  ensureIMessageSchema();
  ensureSchoolSchema();
}

/**
 * School module tables (docs/SCHOOL.md; apps/daemon/src/school/store.ts owns the
 * repo functions). Raw DDL like the iMessage tables; idempotent on every boot.
 *   school_courses       — courses per source (classroom | powerschool)
 *   school_assignments   — normalised assignments / gradebook score rows; vanished rows get removed_at, never deleted
 *   school_grades        — term-grade history (one row per observed change)
 *   school_notifications — reminder dedupe keys (what was already sent or deliberately skipped)
 *   school_sync_state    — last attempt / success / error per source, plus first-sync seeding
 */
export function ensureSchoolSchema() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS school_courses (
      source TEXT NOT NULL CHECK (source IN ('classroom','powerschool')),
      id TEXT NOT NULL,
      name TEXT NOT NULL,
      section TEXT,
      teacher TEXT,
      period TEXT,
      room TEXT,
      link TEXT,
      current_term TEXT,
      absences INTEGER,
      tardies INTEGER,
      removed_at INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (source, id)
    );

    CREATE TABLE IF NOT EXISTS school_assignments (
      source TEXT NOT NULL CHECK (source IN ('classroom','powerschool')),
      id TEXT NOT NULL,
      course_id TEXT NOT NULL,
      course_name TEXT NOT NULL,
      title TEXT NOT NULL,
      description TEXT,
      due_at INTEGER,
      due_date_only INTEGER NOT NULL DEFAULT 0,
      link TEXT,
      max_points REAL,
      work_type TEXT,
      submission_state TEXT,
      late INTEGER NOT NULL DEFAULT 0,
      missing INTEGER NOT NULL DEFAULT 0,
      collected INTEGER NOT NULL DEFAULT 0,
      exempt INTEGER NOT NULL DEFAULT 0,
      assigned_grade REAL,
      draft_grade REAL,
      category TEXT,
      score_text TEXT,
      percent REAL,
      letter TEXT,
      term TEXT,
      updated_at INTEGER,
      score_posted_at INTEGER,
      removed_at INTEGER,
      first_seen_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      PRIMARY KEY (source, id)
    );
    CREATE INDEX IF NOT EXISTS school_assignments_due_idx ON school_assignments(source, removed_at, due_at);
    CREATE INDEX IF NOT EXISTS school_assignments_course_idx ON school_assignments(source, course_id);

    CREATE TABLE IF NOT EXISTS school_grades (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source TEXT NOT NULL DEFAULT 'powerschool',
      course_id TEXT NOT NULL,
      course_name TEXT NOT NULL,
      term TEXT NOT NULL,
      letter TEXT,
      percent REAL,
      prev_letter TEXT,
      prev_percent REAL,
      is_change INTEGER NOT NULL DEFAULT 0,
      fetched_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS school_grades_course_idx ON school_grades(source, course_id, term, id);
    CREATE INDEX IF NOT EXISTS school_grades_at_idx ON school_grades(fetched_at);

    CREATE TABLE IF NOT EXISTS school_notifications (
      dedupe_key TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      sent_at INTEGER NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 1
    );
    CREATE INDEX IF NOT EXISTS school_notifications_kind_idx ON school_notifications(kind, sent_at);

    CREATE TABLE IF NOT EXISTS school_sync_state (
      source TEXT PRIMARY KEY CHECK (source IN ('classroom','powerschool')),
      last_attempt_at INTEGER,
      last_success_at INTEGER,
      last_error TEXT,
      last_error_code TEXT,
      last_error_at INTEGER,
      trouble_since INTEGER,
      seeded_at INTEGER,
      courses INTEGER NOT NULL DEFAULT 0,
      assignments INTEGER NOT NULL DEFAULT 0
    );
  `);
}

/**
 * iMessage flagship tables (apps/daemon/src/imessage/store.ts owns the repo
 * functions). Raw DDL like the Mark II tables; idempotent on every boot.
 *   imessage_contacts — per-person policy, keyed by the normalised handle
 *   imessage_log      — every drafted / sent / ignored message (rate limits read it)
 *   imessage_seen     — chat.db ROWIDs already handled (exactly-once over restarts)
 *   imessage_model_calls — one row per responder model call (hourly caps)
 */
export function ensureIMessageSchema() {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS imessage_contacts (
      handle_norm TEXT PRIMARY KEY,
      display_name TEXT,
      contact_ref TEXT,
      policy TEXT NOT NULL DEFAULT 'ignore' CHECK (policy IN ('auto','draft','ignore')),
      voice TEXT NOT NULL DEFAULT 'owner' CHECK (voice IN ('owner','jarvis')),
      allow_group INTEGER NOT NULL DEFAULT 0,
      notes TEXT,
      style_overrides TEXT,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS imessage_log (
      id TEXT PRIMARY KEY,
      direction TEXT NOT NULL CHECK (direction IN ('in','out')),
      handle_norm TEXT NOT NULL,
      chat_guid TEXT,
      text TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('drafted','pending','sent','failed','delivered','denied','cancelled','ignored','sending','unconfirmed')),
      voice TEXT,
      approval_id TEXT,
      chat_rowid INTEGER,
      reason TEXT,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS imessage_log_handle_at_idx ON imessage_log(handle_norm, at);
    CREATE INDEX IF NOT EXISTS imessage_log_at_idx ON imessage_log(at);
    CREATE INDEX IF NOT EXISTS imessage_log_approval_idx ON imessage_log(approval_id);

    CREATE TABLE IF NOT EXISTS imessage_model_calls (
      at INTEGER NOT NULL,
      handle_norm TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS imessage_model_calls_at_idx ON imessage_model_calls(at);

    CREATE TABLE IF NOT EXISTS imessage_seen (
      rowid INTEGER PRIMARY KEY,
      seen_at INTEGER NOT NULL
    );
  `);
  // Added after the first release: when a pending auto-send fires (epoch ms).
  const logCols = sqlite.query("PRAGMA table_info(imessage_log)").all() as { name: string }[];
  if (!logCols.some((c) => c.name === "due_at")) sqlite.exec("ALTER TABLE imessage_log ADD COLUMN due_at INTEGER");
  // Added later: statuses 'sending' / 'unconfirmed' (crash-safe sends). SQLite cannot
  // alter a CHECK constraint, so an older table is rebuilt once.
  const ddl = (sqlite.query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'imessage_log'").get() as { sql?: string } | null)?.sql ?? "";
  if (ddl && !ddl.includes("'unconfirmed'")) {
    sqlite.exec(`
      BEGIN;
      ALTER TABLE imessage_log RENAME TO imessage_log_old;
      CREATE TABLE imessage_log (
        id TEXT PRIMARY KEY,
        direction TEXT NOT NULL CHECK (direction IN ('in','out')),
        handle_norm TEXT NOT NULL,
        chat_guid TEXT,
        text TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK (status IN ('drafted','pending','sent','failed','delivered','denied','cancelled','ignored','sending','unconfirmed')),
        voice TEXT,
        approval_id TEXT,
        chat_rowid INTEGER,
        reason TEXT,
        at INTEGER NOT NULL,
        due_at INTEGER
      );
      INSERT INTO imessage_log (id, direction, handle_norm, chat_guid, text, status, voice, approval_id, chat_rowid, reason, at, due_at)
        SELECT id, direction, handle_norm, chat_guid, text, status, voice, approval_id, chat_rowid, reason, at, due_at FROM imessage_log_old;
      DROP TABLE imessage_log_old;
      CREATE INDEX IF NOT EXISTS imessage_log_handle_at_idx ON imessage_log(handle_norm, at);
      CREATE INDEX IF NOT EXISTS imessage_log_at_idx ON imessage_log(at);
      CREATE INDEX IF NOT EXISTS imessage_log_approval_idx ON imessage_log(approval_id);
      COMMIT;
    `);
  }
}

/**
 * Mark II tables (docs/MK2-SPEC.md §4 agent, §6 memory, §7 pulse, §8 protocols,
 * §9 channels, §10 mcp, §13 audit). Appended after the Mark I DDL; everything is
 * IF NOT EXISTS so it is safe on every boot. Mirrored in schema.ts.
 */
function ensureMk2Schema() {
  sqlite.exec(`
    -- §4 agent conversations (one shared "main" thread + side conversations)
    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT,
      channel_origin TEXT,
      summary TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS conversations_updated_idx ON conversations(updated_at);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content_json TEXT NOT NULL,
      text TEXT NOT NULL DEFAULT '',
      model TEXT,
      provider TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS messages_conv_created_idx ON messages(conversation_id, created_at);

    -- §6 structured memory
    CREATE TABLE IF NOT EXISTS memories (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      confidence REAL NOT NULL DEFAULT 0.8,
      source TEXT NOT NULL,
      source_ref TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_used_at INTEGER,
      pinned INTEGER NOT NULL DEFAULT 0,
      archived INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS memories_kind_idx ON memories(kind);
    CREATE INDEX IF NOT EXISTS memories_subject_idx ON memories(subject);
    CREATE INDEX IF NOT EXISTS memories_archived_pinned_idx ON memories(archived, pinned);

    -- §7 pulse: persisted event bus + every pulse decision
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      data_json TEXT,
      source TEXT NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'normal',
      fingerprint TEXT NOT NULL,
      at INTEGER NOT NULL,
      handled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS events_fingerprint_at_idx ON events(fingerprint, at);
    CREATE INDEX IF NOT EXISTS events_at_idx ON events(at);
    CREATE INDEX IF NOT EXISTS events_handled_idx ON events(handled_at);

    CREATE TABLE IF NOT EXISTS pulses (
      id TEXT PRIMARY KEY,
      events_json TEXT NOT NULL DEFAULT '[]',
      decision TEXT NOT NULL,
      text TEXT,
      channel TEXT,
      model TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS pulses_created_idx ON pulses(created_at);

    -- §2/§13 approvals + audit
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_json TEXT,
      effect TEXT NOT NULL,
      risk TEXT NOT NULL,
      actor_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER,
      resolved_via TEXT,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS approvals_status_idx ON approvals(status);
    CREATE INDEX IF NOT EXISTS approvals_code_idx ON approvals(code);

    CREATE TABLE IF NOT EXISTS tool_calls (
      id TEXT PRIMARY KEY,
      tool_name TEXT NOT NULL,
      connector_id TEXT,
      actor_json TEXT NOT NULL,
      input_json TEXT,
      output_summary TEXT NOT NULL DEFAULT '',
      is_error INTEGER NOT NULL DEFAULT 0,
      decision TEXT NOT NULL,
      approval_id TEXT,
      started_at INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS tool_calls_started_idx ON tool_calls(started_at);
    CREATE INDEX IF NOT EXISTS tool_calls_tool_idx ON tool_calls(tool_name);

    -- §8 protocols (crafted solutions) + runs
    CREATE TABLE IF NOT EXISTS protocols (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      goal TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL,
      definition_json TEXT NOT NULL,
      trigger_json TEXT NOT NULL,
      policy TEXT NOT NULL DEFAULT 'ask',
      status TEXT NOT NULL DEFAULT 'draft',
      created_by TEXT NOT NULL DEFAULT 'agent',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_run_at INTEGER,
      run_count INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS protocols_status_idx ON protocols(status);

    -- Every protocol status change and who made it (tool + actor, or API + client), so a
    -- protocol that "comes back on" by itself can always be traced.
    CREATE TABLE IF NOT EXISTS protocol_status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      protocol_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      via TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS protocol_status_log_idx ON protocol_status_log(protocol_id, at);

    CREATE TABLE IF NOT EXISTS protocol_runs (
      id TEXT PRIMARY KEY,
      protocol_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      trigger TEXT NOT NULL DEFAULT 'manual',
      started_at INTEGER,
      finished_at INTEGER,
      log_json TEXT NOT NULL DEFAULT '[]',
      output_text TEXT,
      error TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS protocol_runs_protocol_idx ON protocol_runs(protocol_id, created_at);
    CREATE INDEX IF NOT EXISTS protocol_runs_status_idx ON protocol_runs(status);

    -- §9 channel pairing (allowlist by 6-digit code)
    CREATE TABLE IF NOT EXISTS channel_pairings (
      id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      target TEXT NOT NULL,
      code TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      label TEXT,
      created_at INTEGER NOT NULL,
      confirmed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS channel_pairings_channel_target_idx ON channel_pairings(channel, target);
    CREATE INDEX IF NOT EXISTS channel_pairings_code_idx ON channel_pairings(code);

    -- §10 MCP servers
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      transport TEXT NOT NULL,
      command TEXT,
      args_json TEXT NOT NULL DEFAULT '[]',
      url TEXT,
      env_json TEXT NOT NULL DEFAULT '{}',
      trusted INTEGER NOT NULL DEFAULT 0,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    );

    -- Calls (MK2-API "Calls"): outbound PWA/Twilio calls + their transcripts
    CREATE TABLE IF NOT EXISTS calls (
      id TEXT PRIMARY KEY,
      backend TEXT NOT NULL,
      "to" TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      message TEXT NOT NULL,
      urgency TEXT NOT NULL DEFAULT 'normal',
      interactive INTEGER NOT NULL DEFAULT 1,
      started_at INTEGER NOT NULL,
      answered_at INTEGER,
      ended_at INTEGER,
      duration_sec INTEGER,
      transcript_json TEXT NOT NULL DEFAULT '[]',
      error TEXT
    );
    CREATE INDEX IF NOT EXISTS calls_started_idx ON calls(started_at);
    CREATE INDEX IF NOT EXISTS calls_status_idx ON calls(status);

    -- Knowledge (roadmap 3): chunked, embedded documents from every ingest source
    CREATE TABLE IF NOT EXISTS knowledge_docs (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL,
      source_ref TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      text TEXT NOT NULL,
      chunk_index INTEGER NOT NULL DEFAULT 0,
      hash TEXT NOT NULL DEFAULT '',
      embedding BLOB,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS knowledge_docs_source_ref_idx ON knowledge_docs(source, source_ref);
    CREATE INDEX IF NOT EXISTS knowledge_docs_updated_idx ON knowledge_docs(updated_at);

    CREATE TABLE IF NOT EXISTS entities (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      name TEXT NOT NULL,
      summary TEXT NOT NULL DEFAULT '',
      aliases_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS entities_kind_idx ON entities(kind);
    CREATE INDEX IF NOT EXISTS entities_name_idx ON entities(name);

    CREATE TABLE IF NOT EXISTS relations (
      id TEXT PRIMARY KEY,
      from_id TEXT NOT NULL,
      to_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      note TEXT,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS relations_from_idx ON relations(from_id);
    CREATE INDEX IF NOT EXISTS relations_to_idx ON relations(to_id);

    CREATE TABLE IF NOT EXISTS dream_runs (
      id TEXT PRIMARY KEY,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      stats_json TEXT NOT NULL DEFAULT '{}',
      notes TEXT
    );
    CREATE INDEX IF NOT EXISTS dream_runs_started_idx ON dream_runs(started_at);
  `);

  // FTS5 index over memories, kept in sync by triggers. We store a copy of the
  // indexed text (rather than external-content over `memories`) because the
  // memories table has a TEXT primary key: its implicit rowid can change on
  // VACUUM, which would silently corrupt an external-content index.
  ftsAvailable = detectFts5();
  if (!ftsAvailable) {
    warn("SQLite was built without FTS5 — memory search will fall back to LIKE (slower, no ranking)");
    return;
  }
  try {
    sqlite.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
        memory_id UNINDEXED,
        subject,
        content,
        tokenize = 'porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
        INSERT INTO memories_fts(memory_id, subject, content)
        VALUES (new.id, new.subject, new.content);
      END;
      CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
        DELETE FROM memories_fts WHERE memory_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE OF subject, content ON memories BEGIN
        DELETE FROM memories_fts WHERE memory_id = old.id;
        INSERT INTO memories_fts(memory_id, subject, content)
        VALUES (new.id, new.subject, new.content);
      END;
    `);
    // Self-heal: if the index is empty but memories exist (e.g. FTS became
    // available after rows were written), rebuild it.
    const mem = sqlite.query<{ c: number }, []>("SELECT count(*) AS c FROM memories").get()?.c ?? 0;
    const idx = sqlite.query<{ c: number }, []>("SELECT count(*) AS c FROM memories_fts").get()?.c ?? 0;
    if (mem > 0 && idx === 0) {
      sqlite.exec(
        "INSERT INTO memories_fts(memory_id, subject, content) SELECT id, subject, content FROM memories",
      );
    }
  } catch (e) {
    ftsAvailable = false;
    warn("failed to create memories_fts; falling back to LIKE search:", (e as Error).message);
  }
  ensureKnowledgeFts();
}

/**
 * FTS5 index over knowledge chunks (same copy-the-text design as memories_fts,
 * for the same TEXT-primary-key reason). Only attempted when FTS5 is available;
 * knowledge search falls back to LIKE + vectors otherwise.
 */
let knowledgeFtsAvailable = false;
export const isKnowledgeFtsAvailable = () => knowledgeFtsAvailable;

function ensureKnowledgeFts() {
  knowledgeFtsAvailable = false;
  if (!ftsAvailable) return;
  try {
    sqlite.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_fts USING fts5(
        doc_id UNINDEXED,
        title,
        text,
        tokenize = 'porter unicode61'
      );
      CREATE TRIGGER IF NOT EXISTS knowledge_docs_ai AFTER INSERT ON knowledge_docs BEGIN
        INSERT INTO knowledge_fts(doc_id, title, text) VALUES (new.id, new.title, new.text);
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_docs_ad AFTER DELETE ON knowledge_docs BEGIN
        DELETE FROM knowledge_fts WHERE doc_id = old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS knowledge_docs_au AFTER UPDATE OF title, text ON knowledge_docs BEGIN
        DELETE FROM knowledge_fts WHERE doc_id = old.id;
        INSERT INTO knowledge_fts(doc_id, title, text) VALUES (new.id, new.title, new.text);
      END;
    `);
    const docs = sqlite.query<{ c: number }, []>("SELECT count(*) AS c FROM knowledge_docs").get()?.c ?? 0;
    const idx = sqlite.query<{ c: number }, []>("SELECT count(*) AS c FROM knowledge_fts").get()?.c ?? 0;
    if (docs > 0 && idx === 0) {
      sqlite.exec("INSERT INTO knowledge_fts(doc_id, title, text) SELECT id, title, text FROM knowledge_docs");
    }
    knowledgeFtsAvailable = true;
  } catch (e) {
    warn("failed to create knowledge_fts; knowledge search falls back to LIKE + vectors:", (e as Error).message);
  }
}

export const db = drizzle(sqlite, { schema });

/**
 * Columns added after the Mark II tables shipped (append-only; raw SQL because
 * schema.ts is frozen for these): protocol_runs.undo_json / report_text and
 * protocols.report (roadmap 6 — rollback + run reports); calls.provider_call_id /
 * summary (Bland backend). Runs after ensureMk2Schema, so every table here exists
 * on a fresh DB too. Idempotent on every boot.
 */
function ensureMk2Columns() {
  const addColumn = (table: string, column: string, ddl: string) => {
    const cols = sqlite.query(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!cols.some((c) => c.name === column)) sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  };
  addColumn("protocol_runs", "undo_json", "TEXT");
  addColumn("protocol_runs", "report_text", "TEXT");
  addColumn("protocols", "report", "INTEGER NOT NULL DEFAULT 0");
  addColumn("calls", "provider_call_id", "TEXT");
  addColumn("calls", "summary", "TEXT");
}
