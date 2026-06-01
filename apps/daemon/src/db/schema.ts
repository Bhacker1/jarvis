import {
  sqliteTable,
  text,
  integer,
  real,
  index,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

// NOTE: the authoritative table creation lives in client.ts `ensureSchema()`
// (raw CREATE TABLE IF NOT EXISTS) so the daemon self-bootstraps on first boot
// with no migration step. These Drizzle definitions mirror that DDL and exist
// purely to give typed, safe queries. Keep the two in sync.

export const projects = sqliteTable("projects", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  path: text("path").notNull().unique(),
  defaultBranch: text("default_branch"),
  remote: text("remote"),
  registered: integer("registered", { mode: "boolean" }).notNull().default(true),
  lastScannedAt: integer("last_scanned_at"),
  createdAt: integer("created_at").notNull(),
});

export const jobs = sqliteTable(
  "jobs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    status: text("status").notNull().default("queued"),
    model: text("model"),
    permissionMode: text("permission_mode").notNull().default("bypassPermissions"),
    worktreePath: text("worktree_path"),
    branch: text("branch"),
    baseBranch: text("base_branch"),
    baseSha: text("base_sha"),
    sessionId: text("session_id"),
    numTurns: integer("num_turns"),
    totalCostUsd: real("total_cost_usd"),
    error: text("error"),
    review: text("review"),
    createdAt: integer("created_at").notNull(),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
  },
  (t) => ({
    statusIdx: index("jobs_status_idx").on(t.status),
    projectIdx: index("jobs_project_idx").on(t.projectId),
  }),
);

export const jobEvents = sqliteTable(
  "job_events",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id").notNull(),
    seq: integer("seq").notNull(),
    type: text("type").notNull(),
    payload: text("payload", { mode: "json" }),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({ jobSeqIdx: index("job_events_job_seq_idx").on(t.jobId, t.seq) }),
);

export const jobDiffs = sqliteTable(
  "job_diffs",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    jobId: text("job_id").notNull(),
    filePath: text("file_path").notNull(),
    changeType: text("change_type").notNull(),
    additions: integer("additions").notNull().default(0),
    deletions: integer("deletions").notNull().default(0),
    patch: text("patch"),
    capturedAt: integer("captured_at").notNull(),
  },
  (t) => ({ jobIdx: index("job_diffs_job_idx").on(t.jobId) }),
);

export const tasks = sqliteTable("tasks", {
  id: text("id").primaryKey(),
  title: text("title").notNull(),
  notes: text("notes"),
  status: text("status").notNull().default("todo"),
  priority: integer("priority"),
  dueAt: integer("due_at"),
  source: text("source"),
  createdAt: integer("created_at").notNull(),
  completedAt: integer("completed_at"),
});

export const contacts = sqliteTable("contacts", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email"),
  phone: text("phone"),
  company: text("company"),
  notes: text("notes"),
  tags: text("tags", { mode: "json" }),
  source: text("source"),
  createdAt: integer("created_at").notNull(),
});

export const deals = sqliteTable("deals", {
  id: text("id").primaryKey(),
  contactId: text("contact_id"),
  title: text("title").notNull(),
  stage: text("stage").notNull().default("lead"),
  value: real("value"),
  nextAction: text("next_action"),
  nextActionAt: integer("next_action_at"),
  updatedAt: integer("updated_at").notNull(),
});

export const healthMetrics = sqliteTable(
  "health_metrics",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    metric: text("metric").notNull(),
    day: text("day").notNull(),
    unit: text("unit"),
    sum: real("sum"),
    avg: real("avg"),
    min: real("min"),
    max: real("max"),
    count: integer("count"),
  },
  (t) => ({ metricDay: uniqueIndex("health_metric_day_uniq").on(t.metric, t.day) }),
);

export const pushSubscriptions = sqliteTable("push_subscriptions", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  endpoint: text("endpoint").notNull().unique(),
  p256dh: text("p256dh").notNull(),
  auth: text("auth").notNull(),
  deviceLabel: text("device_label"),
  createdAt: integer("created_at").notNull(),
  lastSeenAt: integer("last_seen_at"),
});

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }),
});

export const secrets = sqliteTable("secrets", {
  key: text("key").primaryKey(),
  ciphertext: text("ciphertext").notNull(),
  nonce: text("nonce").notNull(),
});

export const chatSessions = sqliteTable("chat_sessions", {
  id: text("id").primaryKey(),
  title: text("title"),
  claudeSessionId: text("claude_session_id"),
  createdAt: integer("created_at").notNull(),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  sessionId: text("session_id").notNull(),
  role: text("role").notNull(),
  content: text("content", { mode: "json" }),
  createdAt: integer("created_at").notNull(),
});
