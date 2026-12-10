import type {
  Job,
  JobEvent,
  JobDiffFile,
  Project,
  Task,
  SystemInfo,
  CreateJobRequest,
  Contact,
  Deal,
  GoogleStatus,
  CalendarEvent,
  Briefing,
  HealthSummary,
  // Mark II
  AgentConversation,
  AgentMessage,
  AgentImageAttachment,
  ProviderInfo,
  Approval,
  ToolCallRecord,
  PolicyDecision,
  ToolRisk,
  Memory,
  MemoryKind,
  MemoryProfile,
  MemoryStats,
  CreateMemoryRequest,
  UpdateMemoryRequest,
  PulseFeed,
  Pulse,
  JarvisEvent,
  Protocol,
  ProtocolRun,
  ProtocolDryRun,
  ProtocolRollbackResult,
  CapabilityTemplate,
  ProtocolStatus,
  CreateProtocolRequest,
  UpdateProtocolRequest,
  ConnectorInfoFull,
  ConnectorCategorySummary,
  SelfTestResult,
  ChannelInfoFull,
  ChannelTestResult,
  ConfirmPairingResult,
  McpServerInfo,
  McpTestResult,
  CreateMcpServerRequest,
  UpdateMcpServerRequest,
  NodeInfo,
  NodeTokenInfo,
  NodesListResponse,
  MintNodeTokenResponse,
  // School (docs/SCHOOL.md)
  SchoolStatus,
  SchoolOverview,
  SchoolGrades,
  SchoolAssignmentList,
  SchoolAssignmentStatus,
  SchoolSource,
  SchoolSyncResult,
  SchoolSigninResult,
  SchoolConnectResult,
  SchoolSettingsUpdate,
} from "@jarvis/shared";

import type { CallRecord, CallStatus, CallBackend } from "@/lib/calls";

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
  uploadHealth: async (file: File): Promise<{ ok: boolean }> => {
    // Raw body (no JSON content-type); still surface 4xx/5xx (e.g. 409 "already running") as errors.
    const r = await fetch(DAEMON_BASE + "/api/health/upload", { method: "POST", body: file });
    if (!r.ok) throw new Error(await errorMessage(r, r.statusText));
    return (await r.json()) as { ok: boolean };
  },

  // ---- School: Google Classroom + PowerSchool (docs/SCHOOL.md, /api/school/*) ----
  schoolStatus: () => http<SchoolStatus>("/api/school/status"),
  schoolOverview: () => http<SchoolOverview>("/api/school/overview"),
  schoolAssignments: (
    opts: {
      /** `open` = todo + overdue. */
      status?: SchoolAssignmentStatus | "open" | "all";
      /** Course id, or part of its name. */
      course?: string;
      source?: SchoolSource;
      dueWithinHours?: number;
      /** Epoch ms or ISO. */
      dueAfter?: number | string;
      dueBefore?: number | string;
      limit?: number;
    } = {},
  ) => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(opts)) if (v !== undefined && v !== "") q.set(k, String(v));
    const qs = q.toString();
    return http<SchoolAssignmentList>(`/api/school/assignments${qs ? `?${qs}` : ""}`);
  },
  schoolGrades: () => http<SchoolGrades>("/api/school/grades"),
  schoolSync: (source: SchoolSource | "all" = "all") =>
    http<SchoolSyncResult>("/api/school/sync", { method: "POST", body: JSON.stringify({ source }) }),
  /** Returns the URL that starts Google sign-in for the school account (open it on the Mac itself). */
  schoolClassroomConnect: () => http<SchoolConnectResult>("/api/school/classroom/connect", { method: "POST" }),
  schoolClassroomDisconnect: () => http<SchoolStatus>("/api/school/classroom/disconnect", { method: "POST" }),
  /** Classroom browser mode. 202: a visible Chrome window opens on the Mac at classroom.google.com; a `school` WS event fires when it is done. */
  schoolClassroomBrowserSignin: () => http<SchoolSigninResult>("/api/school/classroom/browser-signin", { method: "POST" }),
  schoolClassroomBrowserDisconnect: () => http<SchoolStatus>("/api/school/classroom/browser-disconnect", { method: "POST" }),
  /** 202: a visible Chrome window opens on the Mac; a `school` WS event fires when it is done. */
  schoolPowerschoolSignin: () => http<SchoolSigninResult>("/api/school/powerschool/signin", { method: "POST" }),
  schoolPowerschoolDisconnect: () => http<SchoolStatus>("/api/school/powerschool/disconnect", { method: "POST" }),
  schoolUpdateSettings: (b: SchoolSettingsUpdate) =>
    http<SchoolStatus>("/api/school/settings", { method: "PUT", body: JSON.stringify(b) }),
  /** Sends one tagged test message to the reminder channel. */
  schoolTestReminder: () => http<{ ok: boolean; error?: string }>("/api/school/reminders/test", { method: "POST" }),

  vapid: () => http<{ publicKey: string }>("/api/push/vapid"),
  subscribePush: (b: { endpoint: string; keys: { p256dh: string; auth: string }; deviceLabel?: string }) =>
    http("/api/push/subscribe", { method: "POST", body: JSON.stringify(b) }),
  testPush: () => http("/api/push/test", { method: "POST" }),

  // =========================================================================
  // Mark II — coded strictly against docs/MK2-API.md + @jarvis/shared.
  // =========================================================================

  // ---- /api/agent ---------------------------------------------------------
  agentConversations: () => http<AgentConversation[]>("/api/agent/conversations"),
  createAgentConversation: (title?: string) =>
    http<AgentConversation>("/api/agent/conversations", {
      method: "POST",
      body: JSON.stringify(title ? { title } : {}),
    }),
  agentConversation: (id: string, limit = 80) =>
    http<{ conversation: AgentConversation; messages: AgentMessage[]; busy: boolean }>(
      `/api/agent/conversations/${encodeURIComponent(id)}?limit=${limit}`,
    ),
  sendAgentMessage: (id: string, text: string, images?: AgentImageAttachment[]) =>
    http<{ turnId: string }>(`/api/agent/conversations/${encodeURIComponent(id)}/message`, {
      method: "POST",
      body: JSON.stringify(images && images.length ? { text, images } : { text }),
    }),
  cancelAgentTurn: (id: string) =>
    http<{ ok: boolean }>(`/api/agent/conversations/${encodeURIComponent(id)}/cancel`, { method: "POST" }),
  renameAgentConversation: (id: string, title: string) =>
    http<AgentConversation>(`/api/agent/conversations/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ title }),
    }),
  deleteAgentConversation: (id: string) =>
    http<{ ok: boolean }>(`/api/agent/conversations/${encodeURIComponent(id)}`, { method: "DELETE" }),
  agentProvider: () => http<ProviderInfo>("/api/agent/provider"),
  testAgentProvider: () =>
    http<{ ok: boolean; detail: string; latencyMs?: number }>("/api/agent/provider/test", { method: "POST" }),

  // ---- /api/tools ---------------------------------------------------------
  tools: () => http<{ tools: ToolRow[] }>("/api/tools"),
  setToolPolicy: (name: string, policy: PolicyDecision | null) =>
    http<ToolRow>(`/api/tools/${encodeURIComponent(name)}/policy`, {
      method: "PUT",
      body: JSON.stringify({ policy }),
    }),
  callTool: (name: string, input: unknown, channel?: string) =>
    http<ToolCallResponse>("/api/tools/call", {
      method: "POST",
      body: JSON.stringify({ name, input, channel }),
    }),
  toolCalls: (opts: { limit?: number; toolName?: string; errorsOnly?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.toolName) q.set("toolName", opts.toolName);
    if (opts.errorsOnly) q.set("errorsOnly", "1");
    const qs = q.toString();
    return http<ToolCallRecord[]>(`/api/tools/calls${qs ? `?${qs}` : ""}`);
  },

  // ---- /api/approvals -----------------------------------------------------
  approvals: () => http<{ pending: Approval[]; recent: Approval[] }>("/api/approvals"),
  resolveApproval: (idOrCode: string, decision: "approve" | "deny") =>
    http<Approval>(`/api/approvals/${encodeURIComponent(idOrCode)}/resolve`, {
      method: "POST",
      body: JSON.stringify({ decision, via: "web" }),
    }),

  // ---- /api/memory --------------------------------------------------------
  memories: (opts: { q?: string; kind?: MemoryKind | ""; limit?: number; includeArchived?: boolean } = {}) => {
    const q = new URLSearchParams();
    if (opts.q) q.set("q", opts.q);
    if (opts.kind) q.set("kind", opts.kind);
    if (opts.limit) q.set("limit", String(opts.limit));
    if (opts.includeArchived) q.set("includeArchived", "1");
    const qs = q.toString();
    return http<Memory[]>(`/api/memory${qs ? `?${qs}` : ""}`);
  },
  createMemory: (b: CreateMemoryRequest) => http<Memory>("/api/memory", { method: "POST", body: JSON.stringify(b) }),
  updateMemory: (id: string, b: UpdateMemoryRequest) =>
    http<Memory>(`/api/memory/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteMemory: (id: string) => http<{ ok: boolean }>(`/api/memory/${encodeURIComponent(id)}`, { method: "DELETE" }),
  pinMemory: (id: string, pinned: boolean) =>
    http<Memory>(`/api/memory/${encodeURIComponent(id)}/pin`, { method: "POST", body: JSON.stringify({ pinned }) }),
  memoryProfile: () => http<MemoryProfile>("/api/memory/profile"),
  updateMemoryProfile: (summary: string) =>
    http<MemoryProfile>("/api/memory/profile", { method: "PUT", body: JSON.stringify({ summary }) }),
  regenerateMemoryProfile: () => http<MemoryProfile>("/api/memory/profile/regenerate", { method: "POST" }),
  memoryStats: () => http<MemoryStats>("/api/memory/stats"),
  /** What the agent would see for `q`: profile + pinned + hybrid hits + knowledge snippets (never marks memories used). */
  memoryContext: (q: string) => http<MemoryContextPreview>(`/api/memory/context?q=${encodeURIComponent(q)}`),

  // ---- /api/knowledge (roadmap 3) ---------------------------------------
  knowledgeStats: () => http<KnowledgeStats>("/api/knowledge"),
  knowledgeStatus: () => http<KnowledgeStatus>("/api/knowledge/status"),
  knowledgeSources: () => http<KnowledgeSourceInfo[]>("/api/knowledge/sources"),
  knowledgeIngest: (b: { source?: string; full?: boolean; cheapOnly?: boolean } = {}) =>
    http<IngestRunResult>("/api/knowledge/ingest", { method: "POST", body: JSON.stringify(b) }),
  knowledgeSearch: (q: string, opts: { sources?: string[]; limit?: number; vector?: boolean } = {}) => {
    const p = new URLSearchParams({ q });
    if (opts.sources?.length) p.set("sources", opts.sources.join(","));
    if (opts.limit) p.set("limit", String(opts.limit));
    if (opts.vector === false) p.set("vector", "0");
    return http<KnowledgeHit[]>(`/api/knowledge/search?${p.toString()}`);
  },
  knowledgeEntities: (opts: { q?: string; kind?: EntityKind | ""; limit?: number } = {}) => {
    const p = new URLSearchParams();
    if (opts.q) p.set("q", opts.q);
    if (opts.kind) p.set("kind", opts.kind);
    if (opts.limit) p.set("limit", String(opts.limit));
    const qs = p.toString();
    return http<KnowledgeEntity[]>(`/api/knowledge/entities${qs ? `?${qs}` : ""}`);
  },
  knowledgeEntity: (id: string) => http<EntityLookupResult>(`/api/knowledge/entities/${encodeURIComponent(id)}`),
  knowledgeEntityLookup: (name: string) => http<EntityLookupResult>(`/api/knowledge/entities/lookup?name=${encodeURIComponent(name)}`),
  deleteKnowledgeEntity: (id: string) => http<{ ok: boolean }>(`/api/knowledge/entities/${encodeURIComponent(id)}`, { method: "DELETE" }),
  knowledgeDreams: (limit = 30) => http<DreamRun[]>(`/api/knowledge/dreams?limit=${limit}`),
  knowledgeDream: () => http<DreamRun>("/api/knowledge/dream", { method: "POST" }),

  // ---- /api/pulse ---------------------------------------------------------
  pulseFeed: (limit = 50) => http<PulseFeed>(`/api/pulse/feed?limit=${limit}`),
  triggerPulse: () => http<{ ok: boolean; pulseId?: string }>("/api/pulse/trigger", { method: "POST" }),
  pulseSettings: () => http<PulseSettings>("/api/pulse/settings"),
  updatePulseSettings: (b: Partial<PulseSettings>) =>
    http<PulseSettings>("/api/pulse/settings", { method: "PUT", body: JSON.stringify(b) }),
  injectPulseEvent: (b: { type: string; title: string; data?: Record<string, unknown>; urgency?: "low" | "normal" | "high" }) =>
    http<JarvisEvent>("/api/pulse/events", { method: "POST", body: JSON.stringify(b) }),
  snoozePulse: (minutes: number) =>
    http<{ quietUntil: number }>("/api/pulse/quiet", { method: "POST", body: JSON.stringify({ minutes }) }),

  // ---- /api/protocols -----------------------------------------------------
  protocols: () => http<Protocol[]>("/api/protocols"),
  createProtocol: (b: CreateProtocolRequest) =>
    http<Protocol>("/api/protocols", { method: "POST", body: JSON.stringify(b) }),
  protocol: (id: string) => http<{ protocol: Protocol; runs: ProtocolRun[] }>(`/api/protocols/${encodeURIComponent(id)}`),
  updateProtocol: (id: string, b: UpdateProtocolRequest) =>
    http<Protocol>(`/api/protocols/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteProtocol: (id: string) =>
    http<{ ok: boolean }>(`/api/protocols/${encodeURIComponent(id)}`, { method: "DELETE" }),
  setProtocolStatus: (id: string, status: ProtocolStatus) =>
    http<Protocol>(`/api/protocols/${encodeURIComponent(id)}/status`, {
      method: "POST",
      body: JSON.stringify({ status }),
    }),
  runProtocol: (id: string, event?: Record<string, unknown>) =>
    http<ProtocolRun>(`/api/protocols/${encodeURIComponent(id)}/run`, {
      method: "POST",
      body: JSON.stringify(event ? { event } : {}),
    }),
  dryRunProtocol: (id: string, event?: Record<string, unknown>) =>
    http<ProtocolDryRun>(`/api/protocols/${encodeURIComponent(id)}/dry-run`, {
      method: "POST",
      body: JSON.stringify(event ? { event } : {}),
    }),
  protocolRuns: (limit = 50) => http<ProtocolRun[]>(`/api/protocols/runs?limit=${limit}`),
  protocolRun: (runId: string) => http<ProtocolRun>(`/api/protocols/runs/${encodeURIComponent(runId)}`),
  cancelProtocolRun: (runId: string) =>
    http<{ ok: boolean }>(`/api/protocols/runs/${encodeURIComponent(runId)}/cancel`, { method: "POST" }),
  rollbackProtocolRun: (runId: string) =>
    http<ProtocolRollbackResult>(`/api/protocols/runs/${encodeURIComponent(runId)}/rollback`, { method: "POST" }),
  capabilityLibrary: () => http<CapabilityTemplate[]>("/api/protocols/library"),
  installCapability: (id: string, params?: Record<string, string | number | boolean>) =>
    http<{ protocol: Protocol; touches: string[]; riskSummary: string }>(`/api/protocols/library/${encodeURIComponent(id)}/install`, {
      method: "POST",
      body: JSON.stringify({ params }),
    }),

  // ---- /api/connectors ----------------------------------------------------
  connectors: () => http<{ connectors: ConnectorInfoFull[] }>("/api/connectors"),
  connector: (id: string) => http<ConnectorInfoFull>(`/api/connectors/${encodeURIComponent(id)}`),
  setupConnector: (id: string, values: Record<string, string | number | boolean | null>) =>
    http<ConnectorInfoFull>(`/api/connectors/${encodeURIComponent(id)}/setup`, {
      method: "POST",
      body: JSON.stringify({ values }),
    }),
  testConnector: (id: string) =>
    http<SelfTestResult>(`/api/connectors/${encodeURIComponent(id)}/test`, { method: "POST" }),
  trustConnector: (id: string, trusted: boolean) =>
    http<ConnectorInfoFull>(`/api/connectors/${encodeURIComponent(id)}/trust`, {
      method: "POST",
      body: JSON.stringify({ trusted }),
    }),
  refreshConnector: (id: string) =>
    http<ConnectorInfoFull>(`/api/connectors/${encodeURIComponent(id)}/refresh`, { method: "POST" }),
  connectorCategories: () => http<ConnectorCategorySummary[]>("/api/connectors/categories"),

  // ---- /api/channels ------------------------------------------------------
  channels: () => http<ChannelInfoFull[]>("/api/channels"),
  setupChannel: (id: string, values: Record<string, string | number | boolean | null>) =>
    http<ChannelInfoFull>(`/api/channels/${encodeURIComponent(id)}/setup`, {
      method: "POST",
      body: JSON.stringify({ values }),
    }),
  confirmPairing: (id: string, code: string, label?: string) =>
    http<ConfirmPairingResult>(`/api/channels/${encodeURIComponent(id)}/pairings/confirm`, {
      method: "POST",
      body: JSON.stringify(label ? { code, label } : { code }),
    }),
  revokePairing: (id: string, target: string) =>
    http<{ ok: boolean }>(`/api/channels/${encodeURIComponent(id)}/pairings/${encodeURIComponent(target)}`, {
      method: "DELETE",
    }),
  testChannel: (id: string, text?: string) =>
    http<ChannelTestResult>(`/api/channels/${encodeURIComponent(id)}/test`, {
      method: "POST",
      body: JSON.stringify(text ? { text } : {}),
    }),

  // ---- /api/mcp -----------------------------------------------------------
  mcpServers: () => http<McpServerInfo[]>("/api/mcp"),
  createMcpServer: (b: CreateMcpServerRequest) =>
    // Daemon returns `{ ...server, tools: discovery.tools, discovery }` (routes/mcp.ts).
    http<McpServerInfo & { discovery?: McpTestResult; test?: McpTestResult; tools?: McpTestResult["tools"] }>("/api/mcp", {
      method: "POST",
      body: JSON.stringify(b),
    }),
  updateMcpServer: (id: string, b: UpdateMcpServerRequest) =>
    http<McpServerInfo>(`/api/mcp/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(b) }),
  deleteMcpServer: (id: string) => http<{ ok: boolean }>(`/api/mcp/${encodeURIComponent(id)}`, { method: "DELETE" }),
  testMcpServer: (id: string) => http<McpTestResult>(`/api/mcp/${encodeURIComponent(id)}/test`, { method: "POST" }),
  trustMcpServer: (id: string, trusted: boolean) =>
    http<McpServerInfo>(`/api/mcp/${encodeURIComponent(id)}/trust`, {
      method: "POST",
      body: JSON.stringify({ trusted }),
    }),

  // ---- /api/settings (nested Mark II shape; Mark I flat keys preserved) --
  mk2Settings: () => http<Mk2Settings>("/api/settings"),
  updateMk2Settings: (b: Mk2SettingsUpdate) =>
    http<Mk2Settings>("/api/settings", { method: "PUT", body: JSON.stringify(b) }),

  // ---- /api/voice (Kokoro local TTS; MK2-API) ---------------------------
  /** Engine + model readiness. */
  voiceStatus: () => http<VoiceStatus>("/api/voice/status"),
  /** All Kokoro voices, British first (server-ordered). */
  voiceVoices: () => http<VoiceInfo[]>("/api/voice/voices"),
  /**
   * Synthesise `text` to a WAV Blob. Throws `VoiceUnavailableError` on 503
   * (model still loading) so callers can fall back to speechSynthesis.
   */
  voiceTts: async (text: string, opts: { voice?: string | null; speed?: number | null; signal?: AbortSignal } = {}): Promise<Blob> => {
    const body: Record<string, unknown> = { text };
    if (opts.voice) body.voice = opts.voice;
    if (typeof opts.speed === "number" && Number.isFinite(opts.speed)) body.speed = opts.speed;
    const r = await fetch(DAEMON_BASE + "/api/voice/tts", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: opts.signal,
    });
    if (r.status === 503) throw new VoiceUnavailableError(await errorMessage(r, "voice model is loading"));
    if (!r.ok) throw new Error(await errorMessage(r, r.statusText));
    return await r.blob();
  },
  /** Synthesise and play on the Mac's speakers (daemon-side afplay queue). */
  voiceSpeak: (text: string, opts: { voice?: string | null; speed?: number | null } = {}) =>
    http<{ ok: boolean; seconds: number }>("/api/voice/speak", {
      method: "POST",
      body: JSON.stringify({ text, ...(opts.voice ? { voice: opts.voice } : {}), ...(typeof opts.speed === "number" ? { speed: opts.speed } : {}) }),
    }),
  /** Ask the daemon to download/warm the Kokoro model now. */
  voicePreload: () => http<VoiceStatus>("/api/voice/preload", { method: "POST" }),

  // ---- /api/calls (MK2-API "Calls"; PWA backend) --------------------------
  /** Recent calls, newest first. */
  calls: (limit = 20) => http<CallRecord[]>(`/api/calls?limit=${limit}`),
  call: (id: string) => http<CallRecord>(`/api/calls/${encodeURIComponent(id)}`),
  /** Place a call now (UI/REST path; no approval needed). */
  placeCall: (body: PlaceCallRequest) =>
    http<PlaceCallResponse>("/api/calls", { method: "POST", body: JSON.stringify(body) }),
  /** PWA: the user picked up. The daemon marks the call answered and returns the opening line. */
  answerCall: (id: string) =>
    http<CallAnswerResponse>(`/api/calls/${encodeURIComponent(id)}/answer`, { method: "POST" }),
  /** PWA: one user utterance → agent turn on `call:<id>` → spoken reply. */
  sayToCall: (id: string, text: string) =>
    http<CallSayResponse>(`/api/calls/${encodeURIComponent(id)}/say`, {
      method: "POST",
      body: JSON.stringify({ text }),
    }),
  declineCall: (id: string) =>
    http<{ ok: boolean }>(`/api/calls/${encodeURIComponent(id)}/decline`, { method: "POST" }),
  hangupCall: (id: string) =>
    http<{ ok: boolean }>(`/api/calls/${encodeURIComponent(id)}/hangup`, { method: "POST" }),
  /** Short test call ("This is JARVIS. Your calling channel works, sir."). */
  testCall: () => http<PlaceCallResponse>("/api/calls/test", { method: "POST" }),

  // ---- /api/nodes (CLOUD-SPEC "Hub routes": Macs lending tools to this hub) ----
  /** Known nodes (online/offline, lent tools/channels) + minted tokens (never the hashes). */
  nodes: () => http<NodesListResponse>("/api/nodes"),
  /** Mint a node token. The plaintext token is returned ONCE, with the exact install command. */
  mintNodeToken: (name: string) => http<MintNodeTokenResponse>("/api/nodes/tokens", { method: "POST", body: JSON.stringify({ name }) }),
  /** Revoke a token; any Mac connected with it is disconnected. */
  revokeNodeToken: (id: string) => http<{ ok: boolean; id: string; name: string; disconnected: number }>(`/api/nodes/tokens/${encodeURIComponent(id)}`, { method: "DELETE" }),
};

async function errorMessage(r: Response, fallback: string): Promise<string> {
  try {
    const j = await r.json();
    if (j?.error) return typeof j.error === "string" ? j.error : JSON.stringify(j.error);
  } catch {
    /* ignore */
  }
  return fallback;
}

/** Thrown by `api.voiceTts` when the daemon answers 503 (Kokoro still loading). */
export class VoiceUnavailableError extends Error {
  readonly unavailable = true as const;
  constructor(message: string) {
    super(message);
    this.name = "VoiceUnavailableError";
  }
}

export type VoiceEngine = "kokoro" | "say";

/** `GET /api/voice/status`. */
export interface VoiceStatus {
  engine: VoiceEngine;
  ready: boolean;
  loading: boolean;
  voice: string;
  speed: number;
  modelDir?: string;
  detail?: string;
}

/** One entry of `GET /api/voice/voices`. */
export interface VoiceInfo {
  id: string;
  label: string;
  lang: string;
  gender: "m" | "f" | string;
}

/** Nested `voice` settings (MK2-API). `voice` is the legacy macOS `say` voice. */
export interface VoiceSettings {
  enabled: boolean;
  engine: VoiceEngine;
  voice: string;
  kokoroVoice: string;
  speed: number;
}

// ---------------------------------------------------------------------------
// Mark II response/request shapes that are route-local (not in @jarvis/shared).
// ---------------------------------------------------------------------------

/** `GET /api/tools` row (MK2-API `/api/tools`). */
export interface ToolRow {
  name: string;
  description: string;
  risk: ToolRisk;
  connectorId?: string;
  /** Configured policy: the override, else the risk default (ignores connector trust / shell allowlist). */
  policy: PolicyDecision;
  /** Effective policy the executor will apply (trust + allowlist aware). Prefer this for display. */
  effectivePolicy?: PolicyDecision;
  /** The explicit override, `null` when none (`PUT /api/tools/:name/policy` + `GET /api/tools`). */
  override?: PolicyDecision | null;
  /** True when the user set an explicit override (connector tool rows). */
  policyOverridden?: boolean;
  hidden?: boolean;
  inputSchema?: Record<string, unknown>;
}

/** `POST /api/tools/call` response — ToolResult-ish. */
export interface ToolCallResponse {
  content: { type: string; text?: string; value?: unknown; dataBase64?: string; mediaType?: string }[];
  isError?: boolean;
  summary?: string;
  approvalId?: string;
}

/** `GET/PUT /api/pulse/settings`. */
export interface PulseSettings {
  intervalMin: number;
  debounceSec: number;
  quietStart: string;
  quietEnd: string;
  channels: string[];
  model: string | null;
}

export type ProviderPreferred = "auto" | "anthropic" | "claude-cli";
export type AgentEffort = "low" | "medium" | "high" | "xhigh" | "max";

// ---------------------------------------------------------------------------
// Calls (MK2-API "Calls")

export type CallUrgency = "low" | "normal" | "high";

export interface PlaceCallRequest {
  message: string;
  urgency?: CallUrgency;
  /** Keep the line open for a conversation after the message (default true). */
  interactive?: boolean;
}

export interface PlaceCallResponse {
  ok: boolean;
  callId: string;
  backend: CallBackend | string;
  status: CallStatus | string;
}

/** `POST /api/calls/:id/answer` — the opening line to speak in the page. */
export interface CallAnswerResponse {
  ok: boolean;
  /** Opening message (falls back to the CallRecord's `message` when absent). */
  message?: string;
  /** True when the daemon wants a one-way call: speak the message, then end. */
  hangup?: boolean;
  call?: CallRecord;
}

/** `POST /api/calls/:id/say` — agent reply, ≤ 2 sentences, plus an optional hang-up flag. */
export interface CallSayResponse {
  ok: boolean;
  reply?: string;
  /** Alias some daemon builds use for `reply`. */
  text?: string;
  hangup?: boolean;
  status?: CallStatus | string;
  call?: CallRecord;
}

/** Nested `calls` settings (MK2-API). Twilio fields are accepted but unused by the PWA backend. */
export interface CallsSettings {
  enabled: boolean;
  backend: "twilio" | "pwa" | "auto";
  to: string;
  from: string;
  publicBaseUrl: string;
  voice: "kokoro" | "twilio";
  twilioVoice: string;
  maxMinutes: number;
  allowDuringQuiet: boolean;
  onHighUrgency: boolean;
}

export const DEFAULT_CALLS_SETTINGS: CallsSettings = {
  enabled: false,
  backend: "auto",
  to: "",
  from: "",
  publicBaseUrl: "",
  voice: "kokoro",
  twilioVoice: "Polly.Brian-Neural",
  maxMinutes: 5,
  allowDuringQuiet: false,
  onHighUrgency: false,
};

/** Nested shape of `GET /api/settings` (MK2-API). Mark I flat keys ride along. */
export interface Mk2Settings {
  provider: { preferred: ProviderPreferred };
  anthropic: { hasApiKey: boolean; apiKeyLast4: string | null; apiKeySource: "env" | "secret" | null };
  agent: { model: string; fastModel: string; effort: AgentEffort; maxIterations: number };
  persona: { address: string };
  voice: VoiceSettings;
  pulse: PulseSettings;
  shell: { allow: string[] };
  approvals: { timeoutMin: number };
  /** Absent on daemons predating the Calls channel. */
  calls?: Partial<CallsSettings>;
  timezone?: string;
  // Mark I
  concurrency?: number;
  defaultModel?: string | null;
  defaultPermissionMode?: string;
  briefingHour?: number;
  [k: string]: unknown;
}

/** `PUT /api/settings` body — same nesting, every field optional; `anthropic.apiKey` is write-only. */
export interface Mk2SettingsUpdate {
  provider?: { preferred?: ProviderPreferred };
  anthropic?: { apiKey?: string | null };
  agent?: Partial<Mk2Settings["agent"]>;
  persona?: { address?: string };
  voice?: Partial<Mk2Settings["voice"]>;
  pulse?: Partial<PulseSettings>;
  shell?: { allow?: string[] };
  approvals?: { timeoutMin?: number };
  calls?: Partial<CallsSettings>;
  timezone?: string;
  concurrency?: number;
  defaultModel?: string | null;
  defaultPermissionMode?: string;
  briefingHour?: number;
}

/** Re-exported for convenience so pages import one module. */
export type { Pulse, Approval, Memory, Protocol, ProtocolRun, ConnectorInfoFull, ChannelInfoFull, McpServerInfo, NodeInfo, NodeTokenInfo, NodesListResponse, MintNodeTokenResponse };
export type { CallRecord, CallStatus, CallBackend, CallTranscriptEntry } from "@/lib/calls";

// ---------------------------------------------------------------------------
// Knowledge (roadmap 3) wire shapes — mirror apps/daemon/src/knowledge/types.ts.
// ---------------------------------------------------------------------------

export const ENTITY_KINDS = ["person", "project", "org", "place", "thing"] as const;
export type EntityKind = (typeof ENTITY_KINDS)[number];

export interface SourceStatus {
  state: "ready" | "needs_setup" | "unavailable" | "error";
  detail?: string;
}

export interface SourceIngestStats {
  source: string;
  startedAt: number;
  finishedAt: number;
  inserted: number;
  updated: number;
  unchanged: number;
  skipped: number;
  removed: number;
  chunks: number;
  error: string | null;
  incremental: boolean;
}

export interface IngestRunResult {
  startedAt: number;
  finishedAt: number;
  sources: SourceIngestStats[];
  embedded: number;
  entitiesUpserted: number;
  relationsUpserted: number;
}

export interface KnowledgeSourceInfo {
  id: string;
  label: string;
  cheap: boolean;
  status: SourceStatus;
  docs: number;
  chunks: number;
  embedded: number;
  lastIngestAt: number | null;
  lastIngest: SourceIngestStats | null;
  running: boolean;
}

export interface KnowledgeHit {
  id: string;
  source: string;
  sourceRef: string;
  title: string;
  text: string;
  /** ≤ 300 chars, added by the search route. */
  snippet: string;
  chunkIndex: number;
  updatedAt: number;
  score: number;
  via: ("fts" | "vector")[];
}

export interface EmbedderStatus {
  model: string;
  ready: boolean;
  loading: boolean;
  error: string | null;
  loadMs: number | null;
  dims: number | null;
  cacheDir: string;
}

export interface KnowledgeStats {
  docs: number;
  chunks: number;
  embedded: number;
  entities: number;
  relations: number;
  sources: number;
  lastIngestAt: number | null;
  lastDreamAt: number | null;
  embedder: EmbedderStatus;
  fts: boolean;
}

export interface KnowledgeStatus {
  embedder: EmbedderStatus;
  fts: boolean;
  ingesting: boolean;
  dreaming: boolean;
}

export interface KnowledgeEntity {
  id: string;
  kind: EntityKind;
  name: string;
  summary: string;
  aliases: string[];
  updatedAt: number;
}

export interface KnowledgeRelation {
  id: string;
  fromId: string;
  toId: string;
  kind: string;
  note: string | null;
  updatedAt: number;
}

export interface EntityLookupResult {
  entity: KnowledgeEntity;
  relations: { relation: KnowledgeRelation; other: KnowledgeEntity | null }[];
  knowledge: KnowledgeHit[];
  memories: { id: string; kind: string; subject: string; content: string }[];
}

export interface DreamStats {
  conversationsRead: number;
  turnsRead: number;
  eventsRead: number;
  factsInserted: number;
  factsMerged: number;
  memoriesMerged: number;
  memoriesDecayed: number;
  memoriesArchived: number;
  profileRefreshed: boolean;
  briefsWritten: number;
  entitiesTouched: number;
  provider: string | null;
  durationMs: number;
}

export interface DreamRun {
  id: string;
  startedAt: number;
  finishedAt: number | null;
  stats: Partial<DreamStats>;
  notes: string | null;
}

export interface MemoryContextPreview {
  profileSummary: string;
  memories: { subject: string; content: string }[];
  knowledge: { source: string; sourceRef: string; title: string; snippet: string }[];
  chars: number;
}

// ---------------------------------------------------------------------------
// Camera attachments (roadmap 5 — eyes): client-side downscale to ≤ maxPx JPEG under maxBytes.
// ---------------------------------------------------------------------------
export interface DownscaledImage {
  mediaType: "image/jpeg";
  dataBase64: string;
  /** data: URL for a thumbnail chip. */
  preview: string;
  width: number;
  height: number;
}

/** Pure: target size for an image so its longest side is ≤ maxPx (never upscales). */
export function fitWithin(width: number, height: number, maxPx: number): { width: number; height: number } {
  const scale = Math.min(1, maxPx / Math.max(width, height, 1));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

/** Approximate decoded byte size of a base64 payload (pure). */
export function base64Bytes(b64: string): number {
  const pad = b64.endsWith("==") ? 2 : b64.endsWith("=") ? 1 : 0;
  return Math.floor((b64.length * 3) / 4) - pad;
}

function loadImageElement(file: Blob): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error("Could not decode the image."));
    };
    img.src = url;
  });
}

/**
 * Downscale a camera photo (File/Blob or a <video>/<canvas> source) to a JPEG with longest side ≤ maxPx
 * (default 1280) and ≤ maxBytes (default 400 KB), stepping quality down and halving once if needed.
 */
export async function downscaleImage(src: Blob | HTMLVideoElement | HTMLCanvasElement, opts: { maxPx?: number; maxBytes?: number } = {}): Promise<DownscaledImage> {
  const maxPx = opts.maxPx ?? 1280;
  const maxBytes = opts.maxBytes ?? 400_000;
  const source: CanvasImageSource = src instanceof Blob ? await loadImageElement(src) : src;
  const sw = src instanceof HTMLVideoElement ? src.videoWidth : (source as HTMLImageElement | HTMLCanvasElement).width;
  const sh = src instanceof HTMLVideoElement ? src.videoHeight : (source as HTMLImageElement | HTMLCanvasElement).height;
  let { width, height } = fitWithin(sw, sh, maxPx);
  for (let attempt = 0; attempt < 2; attempt++) {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d");
    if (!g) throw new Error("Canvas is not available.");
    g.drawImage(source, 0, 0, width, height);
    for (const q of [0.82, 0.7, 0.58, 0.45]) {
      const preview = canvas.toDataURL("image/jpeg", q);
      const dataBase64 = preview.slice(preview.indexOf(",") + 1);
      if (base64Bytes(dataBase64) <= maxBytes || (attempt === 1 && q === 0.45)) return { mediaType: "image/jpeg", dataBase64, preview, width, height };
    }
    width = Math.max(1, Math.round(width / 2));
    height = Math.max(1, Math.round(height / 2));
  }
  throw new Error("unreachable");
}

// ---- /api/imessage (docs/IMESSAGE.md §3) -------------------------------------
// Additive section for the MESSAGES screen. Errors keep the HTTP status so the
// UI can tell "not authorised" (401/403) from a server message.

export type IMessagePolicy = "auto" | "draft" | "ignore";
export type IMessageVoice = "owner" | "jarvis";
export type IMessageLogStatus = "drafted" | "pending" | "sent" | "failed" | "delivered" | "denied" | "cancelled" | "ignored" | "sending" | "unconfirmed";
export const IMESSAGE_LOG_STATUSES: IMessageLogStatus[] = ["drafted", "pending", "sending", "sent", "delivered", "unconfirmed", "failed", "denied", "cancelled", "ignored"];

export interface IMessageContact {
  handleNorm: string;
  displayName: string | null;
  contactRef: string | null;
  policy: IMessagePolicy;
  voice: IMessageVoice;
  allowGroup: boolean;
  notes: string | null;
  styleOverrides: string | null;
  updatedAt: number;
}
export type IMessageContactPatch = Partial<{
  displayName: string | null;
  contactRef: string | null;
  policy: IMessagePolicy;
  voice: IMessageVoice;
  allowGroup: boolean;
  notes: string | null;
  styleOverrides: string | null;
}>;

export interface IMessageLogEntry {
  id: string;
  direction: "in" | "out";
  handleNorm: string;
  chatGuid: string | null;
  text: string;
  status: IMessageLogStatus;
  voice: IMessageVoice | null;
  approvalId: string | null;
  chatRowid: number | null;
  reason: string | null;
  at: number;
  /** Pending auto-sends: when the daemon's timer fires (epoch ms). Null otherwise (and on rows queued before this field existed). */
  dueAt: number | null;
}

export interface IMessageThreadMessage {
  rowid: number;
  fromMe: boolean;
  text: string;
  at: string | null;
  sender: string;
  service: string;
  chatGuid: string;
  isGroup: boolean;
}

export interface IMessageThreadSummary {
  id: string;
  isGroup: boolean;
  handleNorm: string;
  chatGuid: string | null;
  last: IMessageLogEntry;
  unread: number;
  pending: number;
  contact: { displayName: string | null; policy: IMessagePolicy; voice: IMessageVoice; allowGroup: boolean } | null;
}

export interface IMessageThreadDetail {
  id: string;
  isGroup: boolean;
  contact: IMessageContact | null;
  messages: IMessageThreadMessage[];
  log: IMessageLogEntry[];
  messagesError?: string;
}

export interface IMessageQuietHours {
  start: string;
  end: string;
  timezone: string | null;
  until: number | null;
  source: "imessage" | "pulse";
}
export type IMessageReadBack = "always" | "ambiguous" | "never";

export interface IMessageSettings {
  enabled: boolean;
  defaultPolicy: IMessagePolicy;
  allowGroups: boolean;
  allowUnknown: boolean;
  allowShortCodes: boolean;
  quietHours: IMessageQuietHours;
  rate: { perContactPerHour: number; globalPerHour: number };
  /** Caps on responder model calls (drafts) per hour; over them the inbound is logged ignored. */
  modelCalls: { perContactPerHour: number; globalPerHour: number };
  minGapSec: number;
  contextMessages: number;
  styleProfile: string;
  readBack: IMessageReadBack;
  autoSendDelaySec: number;
  defaultVoice: IMessageVoice;
  /** The editable `imessage.ownerHandles` list only. */
  ownerHandles: string[];
  /** `channels.imessage.owner` (read-only here; set in Connectors → Channels → iMessage). */
  pairedOwner: string | null;
}
export type IMessageSettingsPatch = Partial<{
  enabled: boolean;
  defaultPolicy: IMessagePolicy;
  allowGroups: boolean;
  allowUnknown: boolean;
  allowShortCodes: boolean;
  quietHours: { start: string; end: string } | null;
  rate: { perContactPerHour?: number; globalPerHour?: number };
  modelCalls: { perContactPerHour?: number; globalPerHour?: number };
  minGapSec: number;
  contextMessages: number;
  styleProfile: string;
  readBack: IMessageReadBack;
  autoSendDelaySec: number;
  defaultVoice: IMessageVoice;
  ownerHandles: string[];
}>;
/** `defaults` is keyed by setting name (`"imessage.minGapSec"`, …), per the route. */
export interface IMessageSettingsResponse {
  settings: IMessageSettings;
  defaults: Record<string, unknown>;
}

export interface IMessageStatus {
  enabled: boolean;
  inbound: boolean;
  ownerHandlesConfigured: number;
  platform: string;
  fullDiskAccess: { ok: boolean; reason: string };
  messagesRunning: boolean | null;
  counts: { contacts: number; pending: number; drafted: number; sentLastHour: number; inboundLastHour: number; failedLastHour: number; sentToday: number };
  pendingTimers: number;
}

export interface IMessageRecipient {
  name: string;
  maskedHandle: string;
}
export type TextContactResult =
  | { status: "needs_disambiguation"; choices: { n: number; name: string; maskedHandle: string }[]; message: string }
  | { status: "awaiting_approval"; logId: string; approvalId: string; code: string; recipient: IMessageRecipient; effect: string }
  | { status: "sent" | "delivered" | "failed"; logId: string; recipient: IMessageRecipient; error?: string }
  | { status: "refused"; reason: string };

export type IMessageSendBody =
  | { who: string; text: string; service?: "auto" | "imessage" | "sms" }
  | { handle: string; text: string; service?: "auto" | "imessage" | "sms" }
  | { chatGuid: string; text: string; service?: "auto" | "imessage" | "sms" };

/** WS `global` event `{kind:"imessage", data}` payload. */
export interface IMessageWsEvent {
  kind: "inbound" | "drafted" | "pending" | "sent" | "failed" | "denied" | "cancelled";
  logId: string;
  handle: string;
}

/** HTTP error that keeps the status and the route's `issues`. */
export class ApiError extends Error {
  status: number;
  issues?: { path: string; message: string }[];
  body?: unknown;
  constructor(message: string, status: number, issues?: { path: string; message: string }[], body?: unknown) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.issues = issues;
    this.body = body;
  }
}

/** 401/403 from the daemon: the browser session is not the owner/UI session. */
export function isAuthError(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 401 || e.status === 403);
}

/** Human text for an error: auth failures say so; otherwise the server message
 *  (plus the first validation issue when present). */
export function apiErrorText(e: unknown): string {
  if (isAuthError(e)) return `This session is not authorised for iMessage (HTTP ${(e as ApiError).status}). ${(e as ApiError).message}`;
  if (e instanceof ApiError && e.issues?.length) {
    const i = e.issues[0];
    return `${e.message}: ${i.path ? `${i.path} ` : ""}${i.message}`;
  }
  return e instanceof Error ? e.message : String(e);
}

async function imHttp<T>(path: string, opts?: RequestInit, okStatuses: number[] = []): Promise<T> {
  const r = await fetch(DAEMON_BASE + "/api/imessage" + path, {
    headers: { "content-type": "application/json" },
    ...opts,
  });
  let j: unknown = null;
  try {
    j = await r.json();
  } catch {
    j = null;
  }
  if (!r.ok && !okStatuses.includes(r.status)) {
    const o = (j && typeof j === "object" ? j : {}) as { error?: unknown; issues?: { path: string; message: string }[] };
    const msg = typeof o.error === "string" ? o.error : o.error ? JSON.stringify(o.error) : r.statusText || `HTTP ${r.status}`;
    throw new ApiError(msg, r.status, Array.isArray(o.issues) ? o.issues : undefined, j);
  }
  return j as T;
}

const enc = encodeURIComponent;
const jsonBody = (method: string, b: unknown): RequestInit => ({ method, body: JSON.stringify(b) });

export const imessageApi = {
  contacts: () => imHttp<{ contacts: IMessageContact[] }>("/contacts").then((r) => r.contacts ?? []),
  saveContact: (handle: string, patch: IMessageContactPatch) =>
    imHttp<IMessageContact>(`/contacts/${enc(handle)}`, jsonBody("PUT", patch)),
  removeContact: (handle: string) =>
    imHttp<{ ok: true; handle: string }>(`/contacts/${enc(handle)}`, { method: "DELETE" }),

  threads: (limit = 50) =>
    imHttp<{ threads: IMessageThreadSummary[] }>(`/threads?limit=${limit}`).then((r) => r.threads ?? []),
  thread: (id: string, limit?: number) =>
    imHttp<IMessageThreadDetail>(`/threads/${enc(id)}${limit ? `?limit=${limit}` : ""}`),

  log: (opts: { status?: IMessageLogStatus[]; handle?: string; limit?: number } = {}) => {
    const q = new URLSearchParams();
    if (opts.status?.length) q.set("status", opts.status.join(","));
    if (opts.handle) q.set("handle", opts.handle);
    if (opts.limit) q.set("limit", String(opts.limit));
    const qs = q.toString();
    return imHttp<{ entries: IMessageLogEntry[] }>(`/log${qs ? `?${qs}` : ""}`).then((r) => r.entries ?? []);
  },

  settings: () => imHttp<IMessageSettingsResponse>("/settings"),
  saveSettings: (patch: IMessageSettingsPatch) => imHttp<IMessageSettingsResponse>("/settings", jsonBody("PUT", patch)),

  /** Kill switch: `enabled:false` engages it (stops everything). */
  setEnabled: (enabled: boolean) => imHttp<{ enabled: boolean; cancelled: number }>("/kill", jsonBody("POST", { enabled })),

  cancelPending: (logId: string) =>
    imHttp<{ ok: true; entry: IMessageLogEntry }>(`/pending/${enc(logId)}/cancel`, { method: "POST" }),
  /** Approve a queued auto-send: send it now (the daemon re-checks the kill switch). */
  sendNow: (logId: string) =>
    imHttp<{ ok: true; entry: IMessageLogEntry }>(`/pending/${enc(logId)}/send-now`, { method: "POST" }),

  /** Owner-initiated text. A 409 `refused` is a normal result, not a throw. */
  send: (b: IMessageSendBody) => imHttp<TextContactResult>("/send", jsonBody("POST", b), [409]).then((r) => {
    if (!r || typeof r !== "object" || !("status" in r)) throw new ApiError("send: unexpected response", 409, undefined, r);
    return r;
  }),

  status: () => imHttp<IMessageStatus>("/status"),
};
