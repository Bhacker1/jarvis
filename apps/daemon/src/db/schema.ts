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

// ===========================================================================
// Mark II (docs/MK2-SPEC.md). Mirrors `ensureMk2Schema()` in client.ts.
// JSON columns are stored as TEXT and (de)serialised in repo-mk2.ts so that the
// raw shapes stay exactly what @jarvis/core expects.
// ===========================================================================

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    title: text("title"),
    channelOrigin: text("channel_origin"),
    summary: text("summary"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => ({ updatedIdx: index("conversations_updated_idx").on(t.updatedAt) }),
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id").notNull(),
    role: text("role").notNull(),
    contentJson: text("content_json").notNull(),
    text: text("text").notNull().default(""),
    model: text("model"),
    provider: text("provider"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({ convCreatedIdx: index("messages_conv_created_idx").on(t.conversationId, t.createdAt) }),
);

export const memories = sqliteTable(
  "memories",
  {
    id: text("id").primaryKey(),
    kind: text("kind").notNull(),
    subject: text("subject").notNull(),
    content: text("content").notNull(),
    confidence: real("confidence").notNull().default(0.8),
    source: text("source").notNull(),
    sourceRef: text("source_ref"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastUsedAt: integer("last_used_at"),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    archived: integer("archived", { mode: "boolean" }).notNull().default(false),
  },
  (t) => ({
    kindIdx: index("memories_kind_idx").on(t.kind),
    subjectIdx: index("memories_subject_idx").on(t.subject),
    archivedPinnedIdx: index("memories_archived_pinned_idx").on(t.archived, t.pinned),
  }),
);
// `memories_fts` is an FTS5 virtual table (memory_id UNINDEXED, subject, content)
// maintained by triggers; it has no Drizzle mirror and is queried raw.

export const events = sqliteTable(
  "events",
  {
    id: text("id").primaryKey(),
    type: text("type").notNull(),
    title: text("title").notNull(),
    dataJson: text("data_json"),
    source: text("source").notNull(),
    urgency: text("urgency").notNull().default("normal"),
    fingerprint: text("fingerprint").notNull(),
    at: integer("at").notNull(),
    handledAt: integer("handled_at"),
  },
  (t) => ({
    fingerprintAtIdx: index("events_fingerprint_at_idx").on(t.fingerprint, t.at),
    atIdx: index("events_at_idx").on(t.at),
    handledIdx: index("events_handled_idx").on(t.handledAt),
  }),
);

export const pulses = sqliteTable(
  "pulses",
  {
    id: text("id").primaryKey(),
    eventsJson: text("events_json").notNull().default("[]"),
    decision: text("decision").notNull(),
    text: text("text"),
    channel: text("channel"),
    model: text("model"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({ createdIdx: index("pulses_created_idx").on(t.createdAt) }),
);

export const approvals = sqliteTable(
  "approvals",
  {
    id: text("id").primaryKey(),
    code: text("code").notNull(),
    toolName: text("tool_name").notNull(),
    inputJson: text("input_json"),
    effect: text("effect").notNull(),
    risk: text("risk").notNull(),
    actorJson: text("actor_json").notNull(),
    status: text("status").notNull().default("pending"),
    createdAt: integer("created_at").notNull(),
    resolvedAt: integer("resolved_at"),
    resolvedVia: text("resolved_via"),
    expiresAt: integer("expires_at").notNull(),
  },
  (t) => ({
    statusIdx: index("approvals_status_idx").on(t.status),
    codeIdx: index("approvals_code_idx").on(t.code),
  }),
);

export const toolCalls = sqliteTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    toolName: text("tool_name").notNull(),
    connectorId: text("connector_id"),
    actorJson: text("actor_json").notNull(),
    inputJson: text("input_json"),
    outputSummary: text("output_summary").notNull().default(""),
    isError: integer("is_error", { mode: "boolean" }).notNull().default(false),
    decision: text("decision").notNull(),
    approvalId: text("approval_id"),
    startedAt: integer("started_at").notNull(),
    durationMs: integer("duration_ms").notNull().default(0),
  },
  (t) => ({
    startedIdx: index("tool_calls_started_idx").on(t.startedAt),
    toolIdx: index("tool_calls_tool_idx").on(t.toolName),
  }),
);

export const protocols = sqliteTable(
  "protocols",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    goal: text("goal").notNull().default(""),
    kind: text("kind").notNull(),
    definitionJson: text("definition_json").notNull(),
    triggerJson: text("trigger_json").notNull(),
    policy: text("policy").notNull().default("ask"),
    status: text("status").notNull().default("draft"),
    createdBy: text("created_by").notNull().default("agent"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastRunAt: integer("last_run_at"),
    runCount: integer("run_count").notNull().default(0),
  },
  (t) => ({ statusIdx: index("protocols_status_idx").on(t.status) }),
);

export const protocolRuns = sqliteTable(
  "protocol_runs",
  {
    id: text("id").primaryKey(),
    protocolId: text("protocol_id").notNull(),
    status: text("status").notNull().default("queued"),
    trigger: text("trigger").notNull().default("manual"),
    startedAt: integer("started_at"),
    finishedAt: integer("finished_at"),
    logJson: text("log_json").notNull().default("[]"),
    outputText: text("output_text"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => ({
    protocolIdx: index("protocol_runs_protocol_idx").on(t.protocolId, t.createdAt),
    statusIdx: index("protocol_runs_status_idx").on(t.status),
  }),
);

export const channelPairings = sqliteTable(
  "channel_pairings",
  {
    id: text("id").primaryKey(),
    channel: text("channel").notNull(),
    target: text("target").notNull(),
    code: text("code").notNull(),
    status: text("status").notNull().default("pending"),
    label: text("label"),
    createdAt: integer("created_at").notNull(),
    confirmedAt: integer("confirmed_at"),
  },
  (t) => ({
    channelTargetIdx: index("channel_pairings_channel_target_idx").on(t.channel, t.target),
    codeIdx: index("channel_pairings_code_idx").on(t.code),
  }),
);

export const mcpServers = sqliteTable("mcp_servers", {
  id: text("id").primaryKey(),
  name: text("name").notNull().unique(),
  transport: text("transport").notNull(),
  command: text("command"),
  argsJson: text("args_json").notNull().default("[]"),
  url: text("url"),
  envJson: text("env_json").notNull().default("{}"),
  trusted: integer("trusted", { mode: "boolean" }).notNull().default(false),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  createdAt: integer("created_at").notNull(),
});
