// Core tool set (token diet, setting `agent.coreTools`).
//
// With the claude-cli provider every MCP tool used to be sent up front (~260
// schemas, ~45k tokens before the user said a word). Now only these load with
// the first request; every other registry tool is deferred behind the CLI's
// native ToolSearch and loads by name when the model needs it. A connector's
// guidance stays in the system prompt only when one of its tools is core; for
// the rest it rides along in the deferred tools' descriptions.
//
// `["*"]` turns deferral off (every schema up front, the old behaviour).

/** ~25 everyday tools: memory, comms, tasks, calendar, mail, quick facts, files, protocols, jobs. */
export const DEFAULT_CORE_TOOLS: readonly string[] = [
  "remember",
  "recall",
  "knowledge_search",
  "notify",
  "text_contact",
  "read_recent_messages",
  "list_tasks",
  "create_task",
  "reminders_create",
  "gcal_list",
  "calendar_app_list_upcoming",
  "gmail_search",
  "get_weather",
  "calculate",
  "run_command",
  "read_file",
  "search_files",
  "write_file",
  "list_protocols",
  "propose_protocol",
  "run_protocol",
  "launch_claude_job",
  "get_job",
  "look_at_screen",
  "http_get",
  "search_web",
];

/** Tools a pulse turn always needs up front (it must end with one of the first two). */
export const PULSE_ALWAYS_LOAD: readonly string[] = ["stay_quiet", "notify", "schedule_followup"];

/** True when the list means "do not defer anything". */
export function isLoadEverything(list: readonly string[] | null | undefined): boolean {
  return !!list && list.some((n) => n.trim() === "*");
}

/** Normalised, de-duplicated tool names from a raw setting value (falls back to the default list). */
export function normaliseCoreTools(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [...DEFAULT_CORE_TOOLS];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== "string") continue;
    const n = v.trim();
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}
