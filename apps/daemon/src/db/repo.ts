import { and, desc, eq, gt, inArray, isNotNull, sql } from "drizzle-orm";
import type {
  Job,
  JobEvent,
  JobDiffFile,
  Project,
  Task,
  ChatSession,
  ChatMessage,
  ChatMessageContent,
  ChatRole,
  Contact,
  Deal,
} from "@jarvis/shared";
import { db } from "./client";
import {
  jobs,
  jobEvents,
  jobDiffs,
  projects,
  pushSubscriptions,
  settings,
  tasks,
  chatSessions,
  chatMessages,
  contacts,
  deals,
  healthMetrics,
} from "./schema";
import { now, uuid } from "../util/ids";

type JobRow = typeof jobs.$inferSelect;
type ProjectRow = typeof projects.$inferSelect;

function toJob(row: JobRow, projectName?: string | null): Job {
  return { ...(row as unknown as Job), projectName: projectName ?? null };
}

// ---- projects ----------------------------------------------------------

export function upsertProject(p: {
  name: string;
  path: string;
  defaultBranch?: string | null;
  remote?: string | null;
}): Project {
  const existing = db
    .select()
    .from(projects)
    .where(eq(projects.path, p.path))
    .get();
  if (existing) {
    db.update(projects)
      .set({
        name: p.name,
        defaultBranch: p.defaultBranch ?? existing.defaultBranch,
        remote: p.remote ?? existing.remote,
        lastScannedAt: now(),
      })
      .where(eq(projects.id, existing.id))
      .run();
    return getProject(existing.id)!;
  }
  const id = uuid();
  db.insert(projects)
    .values({
      id,
      name: p.name,
      path: p.path,
      defaultBranch: p.defaultBranch ?? null,
      remote: p.remote ?? null,
      registered: true,
      lastScannedAt: now(),
      createdAt: now(),
    })
    .run();
  return getProject(id)!;
}

export function listProjects(): Project[] {
  return db
    .select()
    .from(projects)
    .orderBy(desc(projects.lastScannedAt))
    .all() as unknown as Project[];
}

export function getProject(id: string): Project | null {
  return (db.select().from(projects).where(eq(projects.id, id)).get() ??
    null) as unknown as Project | null;
}

export function setProjectRegistered(id: string, registered: boolean) {
  db.update(projects).set({ registered }).where(eq(projects.id, id)).run();
}

// ---- jobs --------------------------------------------------------------

export function createJob(data: {
  projectId: string;
  title: string;
  prompt: string;
  model?: string | null;
  permissionMode: string;
}): Job {
  const id = uuid();
  db.insert(jobs)
    .values({
      id,
      projectId: data.projectId,
      title: data.title,
      prompt: data.prompt,
      status: "queued",
      model: data.model ?? null,
      permissionMode: data.permissionMode,
      createdAt: now(),
    })
    .run();
  return getJob(id)!;
}

export function getJob(id: string): Job | null {
  const row = db
    .select()
    .from(jobs)
    .leftJoin(projects, eq(jobs.projectId, projects.id))
    .where(eq(jobs.id, id))
    .get();
  if (!row) return null;
  return toJob(row.jobs, row.projects?.name);
}

export function listJobs(limit = 100): Job[] {
  const rows = db
    .select()
    .from(jobs)
    .leftJoin(projects, eq(jobs.projectId, projects.id))
    .orderBy(desc(jobs.createdAt))
    .limit(limit)
    .all();
  return rows.map((r) => toJob(r.jobs, r.projects?.name));
}

export function listQueuedJobs(limit: number): Job[] {
  const rows = db
    .select()
    .from(jobs)
    .where(eq(jobs.status, "queued"))
    .orderBy(jobs.createdAt)
    .limit(limit)
    .all();
  return rows as unknown as Job[];
}

/** Queued + running jobs, oldest first (the order the queue picks them). */
export function listActiveJobs(): Job[] {
  const rows = db
    .select()
    .from(jobs)
    .where(inArray(jobs.status, ["queued", "running"]))
    .orderBy(jobs.createdAt)
    .all();
  return rows.map((r) => toJob(r));
}

/** The newest succeeded jobs (by finishedAt); the progress estimator's prior is built from their run times. */
export function listRecentSucceededJobs(limit = 50): Job[] {
  const rows = db
    .select()
    .from(jobs)
    .where(and(eq(jobs.status, "succeeded"), isNotNull(jobs.finishedAt)))
    .orderBy(desc(jobs.finishedAt))
    .limit(limit)
    .all();
  return rows.map((r) => toJob(r));
}

export function countJobs(status?: string): number {
  const q = db.select({ c: sql<number>`count(*)` }).from(jobs);
  const row = status ? q.where(eq(jobs.status, status)).get() : q.get();
  return row?.c ?? 0;
}

export function updateJob(id: string, patch: Partial<JobRow>) {
  db.update(jobs).set(patch).where(eq(jobs.id, id)).run();
}

// ---- job events --------------------------------------------------------

export function maxSeq(jobId: string): number {
  const row = db
    .select({ m: sql<number>`coalesce(max(seq), 0)` })
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .get();
  return row?.m ?? 0;
}

export function insertJobEvent(ev: JobEvent) {
  db.insert(jobEvents)
    .values({
      jobId: ev.jobId,
      seq: ev.seq,
      type: ev.type,
      payload: ev.payload ?? null,
      createdAt: ev.at,
    })
    .run();
}

export function listJobEvents(jobId: string, after = 0): JobEvent[] {
  const rows = db
    .select()
    .from(jobEvents)
    .where(and(eq(jobEvents.jobId, jobId), gt(jobEvents.seq, after)))
    .orderBy(jobEvents.seq)
    .all();
  return rows.map((r) => ({
    seq: r.seq,
    jobId: r.jobId,
    type: r.type as JobEvent["type"],
    payload: r.payload,
    at: r.createdAt,
  }));
}

/** The last `n` events of a job, newest first. */
export function lastJobEvents(jobId: string, n = 8): JobEvent[] {
  const rows = db
    .select()
    .from(jobEvents)
    .where(eq(jobEvents.jobId, jobId))
    .orderBy(desc(jobEvents.seq))
    .limit(n)
    .all();
  return rows.map((r) => ({
    seq: r.seq,
    jobId: r.jobId,
    type: r.type as JobEvent["type"],
    payload: r.payload,
    at: r.createdAt,
  }));
}

// ---- diffs -------------------------------------------------------------

export function replaceDiffs(jobId: string, files: JobDiffFile[]) {
  db.delete(jobDiffs).where(eq(jobDiffs.jobId, jobId)).run();
  const ts = now();
  for (const f of files) {
    db.insert(jobDiffs)
      .values({
        jobId,
        filePath: f.filePath,
        changeType: f.changeType,
        additions: f.additions,
        deletions: f.deletions,
        patch: f.patch ?? null,
        capturedAt: ts,
      })
      .run();
  }
}

export function listDiffs(jobId: string): JobDiffFile[] {
  const rows = db
    .select()
    .from(jobDiffs)
    .where(eq(jobDiffs.jobId, jobId))
    .orderBy(jobDiffs.filePath)
    .all();
  return rows.map((r) => ({
    filePath: r.filePath,
    changeType: r.changeType,
    additions: r.additions,
    deletions: r.deletions,
    patch: r.patch ?? undefined,
  }));
}

// ---- settings ----------------------------------------------------------

export function getSetting<T = unknown>(key: string, fallback: T): T {
  const row = db.select().from(settings).where(eq(settings.key, key)).get();
  return row ? (row.value as T) : fallback;
}

/** Remove a setting row outright (per-conversation state of a conversation that no longer exists). */
export function deleteSetting(key: string) {
  db.delete(settings).where(eq(settings.key, key)).run();
}

export function setSetting(key: string, value: unknown) {
  const existing = db.select().from(settings).where(eq(settings.key, key)).get();
  if (existing) {
    db.update(settings).set({ value }).where(eq(settings.key, key)).run();
  } else {
    db.insert(settings).values({ key, value }).run();
  }
}

// ---- tasks -------------------------------------------------------------

export function createTask(data: {
  title: string;
  notes?: string | null;
  dueAt?: number | null;
  priority?: number | null;
  source?: string | null;
}): Task {
  const id = uuid();
  db.insert(tasks)
    .values({
      id,
      title: data.title,
      notes: data.notes ?? null,
      status: "todo",
      priority: data.priority ?? null,
      dueAt: data.dueAt ?? null,
      source: data.source ?? null,
      createdAt: now(),
    })
    .run();
  return getTask(id)!;
}

export function getTask(id: string): Task | null {
  return (db.select().from(tasks).where(eq(tasks.id, id)).get() ??
    null) as unknown as Task | null;
}

export function listTasks(): Task[] {
  return db
    .select()
    .from(tasks)
    .orderBy(desc(tasks.createdAt))
    .all() as unknown as Task[];
}

export function updateTask(id: string, patch: Partial<typeof tasks.$inferSelect>) {
  db.update(tasks).set(patch).where(eq(tasks.id, id)).run();
}

export function deleteTask(id: string) {
  db.delete(tasks).where(eq(tasks.id, id)).run();
}

// ---- push subscriptions ------------------------------------------------

export function addPushSubscription(s: {
  endpoint: string;
  p256dh: string;
  auth: string;
  deviceLabel?: string | null;
}) {
  const existing = db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, s.endpoint))
    .get();
  if (existing) {
    db.update(pushSubscriptions)
      .set({ p256dh: s.p256dh, auth: s.auth, lastSeenAt: now() })
      .where(eq(pushSubscriptions.endpoint, s.endpoint))
      .run();
    return;
  }
  db.insert(pushSubscriptions)
    .values({
      endpoint: s.endpoint,
      p256dh: s.p256dh,
      auth: s.auth,
      deviceLabel: s.deviceLabel ?? null,
      createdAt: now(),
      lastSeenAt: now(),
    })
    .run();
}

export function listPushSubscriptions() {
  return db.select().from(pushSubscriptions).all();
}

export function removePushSubscription(endpoint: string) {
  db.delete(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, endpoint))
    .run();
}

// ---- chat (brain) ------------------------------------------------------

export function createChatSession(title?: string | null): ChatSession {
  const id = uuid();
  db.insert(chatSessions).values({ id, title: title ?? null, createdAt: now() }).run();
  return getChatSession(id)!;
}

export function getChatSession(id: string): (ChatSession & { claudeSessionId: string | null }) | null {
  const row = db.select().from(chatSessions).where(eq(chatSessions.id, id)).get();
  return row ? (row as unknown as ChatSession & { claudeSessionId: string | null }) : null;
}

export function listChatSessions(): ChatSession[] {
  return db
    .select()
    .from(chatSessions)
    .orderBy(desc(chatSessions.createdAt))
    .all() as unknown as ChatSession[];
}

export function setChatClaudeSession(id: string, claudeSessionId: string) {
  db.update(chatSessions).set({ claudeSessionId }).where(eq(chatSessions.id, id)).run();
}

export function setChatTitle(id: string, title: string) {
  db.update(chatSessions).set({ title }).where(eq(chatSessions.id, id)).run();
}

export function addChatMessage(sessionId: string, role: ChatRole, content: ChatMessageContent) {
  db.insert(chatMessages).values({ sessionId, role, content, createdAt: now() }).run();
}

export function deleteChatSession(id: string) {
  db.transaction((tx) => {
    tx.delete(chatMessages).where(eq(chatMessages.sessionId, id)).run();
    tx.delete(chatSessions).where(eq(chatSessions.id, id)).run();
  });
}

export function listChatMessages(sessionId: string): ChatMessage[] {
  const rows = db
    .select()
    .from(chatMessages)
    .where(eq(chatMessages.sessionId, sessionId))
    .orderBy(chatMessages.createdAt)
    .all();
  return rows.map((r) => ({
    id: r.id,
    sessionId: r.sessionId,
    role: r.role as ChatRole,
    content: (r.content ?? {}) as ChatMessageContent,
    createdAt: r.createdAt,
  }));
}

// ---- contacts ----------------------------------------------------------

export function createContact(data: {
  name: string;
  email?: string | null;
  phone?: string | null;
  company?: string | null;
  notes?: string | null;
  tags?: string[] | null;
  source?: string | null;
}): Contact {
  const id = uuid();
  db.insert(contacts)
    .values({
      id,
      name: data.name,
      email: data.email ?? null,
      phone: data.phone ?? null,
      company: data.company ?? null,
      notes: data.notes ?? null,
      tags: data.tags ?? null,
      source: data.source ?? null,
      createdAt: now(),
    })
    .run();
  return getContact(id)!;
}

export function getContact(id: string): Contact | null {
  return (db.select().from(contacts).where(eq(contacts.id, id)).get() ??
    null) as unknown as Contact | null;
}

export function listContacts(): Contact[] {
  return db
    .select()
    .from(contacts)
    .orderBy(desc(contacts.createdAt))
    .all() as unknown as Contact[];
}

export function updateContact(id: string, patch: Partial<typeof contacts.$inferSelect>) {
  db.update(contacts).set(patch).where(eq(contacts.id, id)).run();
}

export function deleteContact(id: string) {
  db.delete(contacts).where(eq(contacts.id, id)).run();
}

// ---- deals -------------------------------------------------------------

export function createDeal(data: {
  title: string;
  contactId?: string | null;
  stage?: string;
  value?: number | null;
  nextAction?: string | null;
  nextActionAt?: number | null;
}): Deal {
  const id = uuid();
  db.insert(deals)
    .values({
      id,
      contactId: data.contactId ?? null,
      title: data.title,
      stage: data.stage ?? "lead",
      value: data.value ?? null,
      nextAction: data.nextAction ?? null,
      nextActionAt: data.nextActionAt ?? null,
      updatedAt: now(),
    })
    .run();
  return getDeal(id)!;
}

export function getDeal(id: string): Deal | null {
  const row = db
    .select()
    .from(deals)
    .leftJoin(contacts, eq(deals.contactId, contacts.id))
    .where(eq(deals.id, id))
    .get();
  if (!row) return null;
  return { ...(row.deals as unknown as Deal), contactName: row.contacts?.name ?? null };
}

export function listDeals(): Deal[] {
  const rows = db
    .select()
    .from(deals)
    .leftJoin(contacts, eq(deals.contactId, contacts.id))
    .orderBy(desc(deals.updatedAt))
    .all();
  return rows.map((r) => ({ ...(r.deals as unknown as Deal), contactName: r.contacts?.name ?? null }));
}

export function updateDeal(id: string, patch: Partial<typeof deals.$inferSelect>) {
  db.update(deals).set({ ...patch, updatedAt: now() }).where(eq(deals.id, id)).run();
}

export function deleteDeal(id: string) {
  db.delete(deals).where(eq(deals.id, id)).run();
}

// ---- health metrics ----------------------------------------------------

export interface HealthRollup {
  metric: string;
  day: string;
  unit: string | null;
  sum: number;
  avg: number;
  min: number;
  max: number;
  count: number;
}

/** Bulk upsert daily rollups in a single transaction (called after ingestion). */
export function upsertHealthRollups(rows: HealthRollup[]) {
  db.transaction((tx) => {
    for (const r of rows) {
      tx.insert(healthMetrics)
        .values(r)
        .onConflictDoUpdate({
          target: [healthMetrics.metric, healthMetrics.day],
          set: { unit: r.unit, sum: r.sum, avg: r.avg, min: r.min, max: r.max, count: r.count },
        })
        .run();
    }
  });
}

export function listHealthByMetric(metric: string, sinceDay: string) {
  return db
    .select()
    .from(healthMetrics)
    .where(and(eq(healthMetrics.metric, metric), gt(healthMetrics.day, sinceDay)))
    .orderBy(healthMetrics.day)
    .all();
}

export function distinctHealthMetrics(): string[] {
  const rows = db.select({ metric: healthMetrics.metric }).from(healthMetrics).groupBy(healthMetrics.metric).all();
  return rows.map((r) => r.metric);
}

export function healthDayCount(): number {
  const row = db
    .select({ c: sql<number>`count(distinct day)` })
    .from(healthMetrics)
    .get();
  return row?.c ?? 0;
}
