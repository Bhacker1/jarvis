import type {
  Job,
  JobEvent,
  JobDiffFile,
  Project,
  Task,
  SystemInfo,
  CreateJobRequest,
  ChatSession,
  ChatMessage,
  Contact,
  Deal,
  GoogleStatus,
  CalendarEvent,
  Briefing,
  HealthSummary,
} from "@jarvis/shared";

// Same-origin when served by the daemon; override for `next dev`.
export const DAEMON_BASE = process.env.NEXT_PUBLIC_DAEMON_URL || "";

async function http<T>(path: string, opts?: RequestInit): Promise<T> {
  const r = await fetch(DAEMON_BASE + path, {
    headers: { "content-type": "application/json" },
    ...opts,
  });
  if (!r.ok) {
    let msg = r.statusText;
    try {
      const j = await r.json();
      if (j?.error) msg = typeof j.error === "string" ? j.error : JSON.stringify(j.error);
    } catch {
      /* ignore */
    }
    throw new Error(msg);
  }
  return (await r.json()) as T;
}

export const api = {
  system: () => http<SystemInfo>("/api/system"),

  projects: () => http<Project[]>("/api/projects"),
  scanProjects: () => http<Project[]>("/api/projects/scan", { method: "POST" }),
  registerProject: (path: string) =>
    http<Project>("/api/projects/register", { method: "POST", body: JSON.stringify({ path }) }),

  jobs: () => http<Job[]>("/api/jobs"),
  job: (id: string) =>
    http<{ job: Job; events: JobEvent[]; diffs: JobDiffFile[] }>(`/api/jobs/${id}`),
  createJob: (b: CreateJobRequest) =>
    http<Job>("/api/jobs", { method: "POST", body: JSON.stringify(b) }),
  jobInput: (id: string, text: string) =>
    http<Job>(`/api/jobs/${id}/input`, { method: "POST", body: JSON.stringify({ text }) }),
  cancelJob: (id: string) => http(`/api/jobs/${id}/cancel`, { method: "POST" }),
  approveJob: (id: string) => http<Job>(`/api/jobs/${id}/approve`, { method: "POST" }),
  rejectJob: (id: string) => http<Job>(`/api/jobs/${id}/reject`, { method: "POST" }),
  jobDiff: (id: string) => http<JobDiffFile[]>(`/api/jobs/${id}/diff`),

  tasks: () => http<Task[]>("/api/tasks"),
  createTask: (b: { title: string; notes?: string; dueAt?: number; priority?: number }) =>
    http<Task>("/api/tasks", { method: "POST", body: JSON.stringify(b) }),
  updateTask: (id: string, b: Record<string, unknown>) =>
    http<Task>(`/api/tasks/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteTask: (id: string) => http(`/api/tasks/${id}`, { method: "DELETE" }),

  settings: () =>
    http<{
      concurrency: number;
      defaultModel: string | null;
      defaultPermissionMode: string;
      briefingHour: number;
    }>("/api/settings"),
  updateSettings: (b: Record<string, unknown>) =>
    http("/api/settings", { method: "PUT", body: JSON.stringify(b) }),

  contacts: () => http<Contact[]>("/api/contacts"),
  createContact: (b: Partial<Contact>) =>
    http<Contact>("/api/contacts", { method: "POST", body: JSON.stringify(b) }),
  updateContact: (id: string, b: Record<string, unknown>) =>
    http<Contact>(`/api/contacts/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteContact: (id: string) => http(`/api/contacts/${id}`, { method: "DELETE" }),

  deals: () => http<Deal[]>("/api/deals"),
  createDeal: (b: Partial<Deal>) => http<Deal>("/api/deals", { method: "POST", body: JSON.stringify(b) }),
  updateDeal: (id: string, b: Record<string, unknown>) =>
    http<Deal>(`/api/deals/${id}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteDeal: (id: string) => http(`/api/deals/${id}`, { method: "DELETE" }),

  googleStatus: () => http<GoogleStatus>("/api/google/status"),
  setGoogleConfig: (clientId: string, clientSecret: string) =>
    http<GoogleStatus>("/api/google/config", { method: "POST", body: JSON.stringify({ clientId, clientSecret }) }),
  disconnectGoogle: () => http<GoogleStatus>("/api/google/disconnect", { method: "POST" }),
  calendarEvents: () => http<CalendarEvent[]>("/api/google/events"),
  draftEmail: (to: string, subject: string, body: string) =>
    http<{ ok: boolean; draftId: string }>("/api/google/draft", {
      method: "POST",
      body: JSON.stringify({ to, subject, body }),
    }),

  briefing: () => http<Briefing>("/api/briefing"),
  runBriefing: () => http<Briefing>("/api/briefing/run", { method: "POST" }),

  healthSummary: (days = 30) => http<HealthSummary>(`/api/health/summary?days=${days}`),
  healthStatus: () =>
    http<{ ingesting: boolean; totalDays: number; metrics: number; lastIngestAt: number | null }>(
      "/api/health/status",
    ),
  healthInsights: () => http<{ text: string }>("/api/health/insights", { method: "POST" }),
  uploadHealth: (file: File) =>
    fetch(DAEMON_BASE + "/api/health/upload", { method: "POST", body: file }).then((r) => r.json()),

  chatSessions: () => http<ChatSession[]>("/api/chat/sessions"),
  createChatSession: () => http<ChatSession>("/api/chat/sessions", { method: "POST" }),
  chatSession: (id: string) =>
    http<{ session: ChatSession; messages: ChatMessage[]; busy: boolean }>(`/api/chat/${id}`),
  sendChatMessage: (id: string, text: string) =>
    http(`/api/chat/${id}/message`, { method: "POST", body: JSON.stringify({ text }) }),
  cancelChat: (id: string) => http(`/api/chat/${id}/cancel`, { method: "POST" }),
  renameChatSession: (id: string, title: string) =>
    http<ChatSession>(`/api/chat/${id}`, { method: "PATCH", body: JSON.stringify({ title }) }),
  deleteChatSession: (id: string) => http(`/api/chat/${id}`, { method: "DELETE" }),

  vapid: () => http<{ publicKey: string }>("/api/push/vapid"),
  subscribePush: (b: { endpoint: string; keys: { p256dh: string; auth: string }; deviceLabel?: string }) =>
    http("/api/push/subscribe", { method: "POST", body: JSON.stringify(b) }),
  testPush: () => http("/api/push/test", { method: "POST" }),
};
