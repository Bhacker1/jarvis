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

  settings: () =>
    http<{ concurrency: number; defaultModel: string | null; defaultPermissionMode: string }>(
      "/api/settings",
    ),
  updateSettings: (b: Record<string, unknown>) =>
    http("/api/settings", { method: "PUT", body: JSON.stringify(b) }),

  chatSessions: () => http<ChatSession[]>("/api/chat/sessions"),
  createChatSession: () => http<ChatSession>("/api/chat/sessions", { method: "POST" }),
  chatSession: (id: string) =>
    http<{ session: ChatSession; messages: ChatMessage[]; busy: boolean }>(`/api/chat/${id}`),
  sendChatMessage: (id: string, text: string) =>
    http(`/api/chat/${id}/message`, { method: "POST", body: JSON.stringify({ text }) }),
  cancelChat: (id: string) => http(`/api/chat/${id}/cancel`, { method: "POST" }),

  vapid: () => http<{ publicKey: string }>("/api/push/vapid"),
  subscribePush: (b: { endpoint: string; keys: { p256dh: string; auth: string }; deviceLabel?: string }) =>
    http("/api/push/subscribe", { method: "POST", body: JSON.stringify(b) }),
  testPush: () => http("/api/push/test", { method: "POST" }),
};
