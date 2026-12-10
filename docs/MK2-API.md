# Mark II REST/WS contract (daemon ⇄ UI ⇄ channels). Authoritative for Wave 2.
All JSON. Errors: `{error: string}` with 4xx/5xx. Types referenced are in `packages/shared/src/*.ts`
(agent.ts, approvals.ts, memory.ts, pulse.ts, protocols.ts, connectors.ts) — extend those files if a
field is missing (append only). Existing Mark I routes are unchanged.

## /api/agent
- GET  /conversations → AgentConversation[] (main first; includes messageCount,lastMessageAt)
- POST /conversations {title?} → AgentConversation (201)
- GET  /conversations/:id?limit=80 → {conversation, messages: AgentMessage[], busy: boolean}
- POST /conversations/:id/message {text, images?: AgentImageAttachment[]} → 202 {turnId}; events stream on WS channel `agent:<id>` using the job_event envelope: `{type:"job_event", event:{jobId:"agent:<id>", seq, type, payload, at}}` where `type`/`payload` = AgentTurnEvent (text_delta, thinking, tool_use_start, tool_result, approval_required{approval}, approval_resolved, protocol_debrief{protocolId}, usage, assistant_message{text}, error, turn_end{status}). Clients subscribe with `{type:"subscribe", jobId:"agent:<id>", after}` and receive a replay of persisted messages as `assistant_message`/`user_message` events (payload {text, createdAt}) — define `user_message` in AgentTurnEvent if absent.
- POST /conversations/:id/cancel → {ok}
- PATCH /conversations/:id {title} → AgentConversation ; DELETE → {ok} (main/pulse are cleared, not deleted)
- GET  /provider → ProviderInfo {id,label,model?,ready,detail?,reason?}
- POST /provider/test → {ok, detail, latencyMs?}  (one tiny completion)

## /api/tools
- GET / → {tools: [{name, description, risk, connectorId, policy: PolicyDecision, effectivePolicy, hidden}]}
- PUT /:name/policy {policy: "auto"|"ask"|"deny"|null} → tool row (null = clear override). Setting key `policy.<name>`.
- POST /call {name, input, channel?} → ToolResult-ish {content, isError, summary, approvalId?}. Auth: UI (same-origin, actor user:web) OR header `X-Jarvis-Internal: <token>` (actor protocol/system). Blocks while an approval is pending (max approvals.timeoutMin), then returns is_error "declined"/"expired".
- GET /calls?limit=100&toolName=&errorsOnly= → ToolCallRecord[] (audit)

## /api/approvals
- GET / → {pending: Approval[], recent: Approval[]}
- POST /:idOrCode/resolve {decision: "approved"|"denied"} → Approval ; WS global kind `approval` {approval} on create+resolve.

## /api/memory
- GET /?q=&kind=&limit=&includeArchived= → Memory[] (FTS when q)
- POST / CreateMemoryRequest → Memory ; PATCH /:id UpdateMemoryRequest → Memory ; DELETE /:id → {ok}
- POST /:id/pin {pinned:boolean} → Memory
- GET /profile → MemoryProfile {summary, updatedAt, factCount} ; PUT /profile {summary} ; POST /profile/regenerate → MemoryProfile
- GET /stats → {total, byKind, pinned, lastExtractedAt}

## /api/pulse
- GET /feed?limit=50 → PulseFeed {pulses: Pulse[], events: JarvisEvent[] (recent unhandled+handled), sources: PulseSourceStatus[]}
- POST /trigger → {ok, pulseId?} (run a heartbeat now, async; result arrives on WS global kind `pulse`)
- GET /settings → {intervalMin, debounceSec, quietStart, quietEnd, channels, model} ; PUT same
- POST /events {type,title,data?,urgency?} → JarvisEvent (manual event injection, dev/testing)
- POST /quiet {minutes} → {quietUntil}  (snooze)

## /api/protocols
- GET / → Protocol[] ; POST / {name, goal, kind, definition, trigger, policy} → Protocol ; GET /:id → {protocol, runs: ProtocolRun[]}
- PATCH /:id {name?,goal?,definition?,trigger?,policy?} → Protocol ; DELETE /:id → {ok}
- POST /:id/status {status: active|paused|archived|draft} → Protocol  (approve a debrief = status active)
- POST /:id/run {event?} → ProtocolRun (202; progress on WS global kind `protocol_run`)
- POST /:id/dry-run {event?} → {steps: [{id, tool, resolvedInput}] | {script: string}}
- GET /runs?limit= → ProtocolRun[] ; GET /runs/:runId → ProtocolRun (with log)
- POST /runs/:runId/cancel → {ok}

## /api/connectors
- GET / → {connectors: ConnectorInfo[]} where ConnectorInfo = {id,name,category,description,icon?,state,detail?,missing?: string[],requirements: ConnectorRequirement[] (secrets flagged, values never returned; `configured: boolean` per requirement),tools: {name,risk,policy}[], trusted: boolean, eventSources: {id,description,running}[]}
- GET /:id → ConnectorInfo ; POST /:id/setup {values: Record<key,string>} → ConnectorInfo (secrets → setSecret; settings → setSetting; '' clears) ; POST /:id/test → SelfTestResult ; POST /:id/trust {trusted:boolean} → ConnectorInfo ; POST /:id/refresh → ConnectorInfo (re-status + re-register tools e.g. MCP)
- GET /categories → [{id,label,count,ready}]

## /api/channels
- GET / → [{id,name,state,detail?,capabilities,requirements(+configured),allowlist: [{target,name?}],pending: [{target,code,ts,name?}]}]
- POST /:id/setup {values} → channel row ; POST /:id/pairings/confirm {code} → {ok, target} ; DELETE /:id/pairings/:target → {ok}
- POST /:id/test {text?} → {ok, detail} (sends a test message to the owner/allowlisted target)
- WS global kind `channel_pairing` {channel, code, target, status}

## /api/mcp
- GET / → McpServer[] (env values masked) ; POST / {name, transport, command?, args?, url?, env?, trusted?} → McpServer (validates + attempts connect, returns tools discovered) ; PATCH /:id ; DELETE /:id → {ok}
- POST /:id/test → {ok, detail, tools: [{name, description}]} ; POST /:id/trust {trusted} → McpServer

## /oauth
- GET /spotify/callback?code&state → HTML page "Connected — you can close this" (stores refresh token secret `spotify.refreshToken`)
- (google keeps /oauth/google/* from Mark I)

## /api/settings (already extended by the backbone) — nested shape:
{provider:{preferred}, anthropic:{hasApiKey, apiKeyLast4, apiKeySource}, agent:{model,fastModel,effort,maxIterations}, persona:{address}, voice:{enabled,voice}, pulse:{intervalMin,debounceSec,quietStart,quietEnd,channels,model}, shell:{allow}, approvals:{timeoutMin}, timezone, + Mark I flat keys}. PUT accepts the same nesting; anthropic.apiKey write-only.

## /api/system — SystemInfo now includes provider{id,label,model,ready,detail}, connectorsReady, connectorsTotal, pendingApprovals, mk2Version.

## WS global kinds (envelope `{type:"global", event:{kind, data, at}}`): approval, pulse, event, protocol_run, protocol_debrief, channel_pairing, connector_status, notification {text, urgency, source} (web-channel deliveries), job_created/job_status (Mark I).

## /api/voice (Kokoro local TTS; added 2026-10-02)
- GET  /status → {engine: "kokoro"|"say", ready: boolean, loading: boolean, voice, speed, modelDir, detail?, stt: {modelId, ready, loading, error, loadMs, detail}}
  (`stt` is the local Whisper speech-to-text model — setting `voice.sttModel`, default onnx-community/whisper-base.en — used for Telegram voice notes; it loads on the first voice note, never at boot)
- GET  /voices → [{id: "bm_fable", label: "Fable (British male)", lang: "en-GB", gender: "m"}, ...] (all Kokoro voices, British first)
- POST /tts {text, voice?, speed?} → audio/wav bytes (Content-Type audio/wav; X-Jarvis-Audio-Seconds header). Text capped 2000 chars; markdown stripped server-side. 503 {error} while the model is loading (client falls back to speechSynthesis), 400 on empty text.
- POST /speak {text, voice?, speed?} → {ok, seconds} — synthesises and plays on the Mac speakers (afplay), queued so utterances never overlap.
- POST /preload → {ok, loading} — start loading the model now.
- Settings (nested `voice`): {enabled, engine ("kokoro" default | "say"), voice (macOS `say` voice, legacy), kokoroVoice ("bm_fable" default), speed (0.95 default, 0.5–1.5)}. The UI speaks through POST /tts when engine==="kokoro" and falls back to browser speechSynthesis otherwise/when 503.

## Calls (added 2026-10-02) — outbound phone calls + PWA "JARVIS calling"
Settings (nested `calls`): {enabled, backend: "auto"|"pwa"|"bland"|"twilio" (default auto = bland when the secret `bland.apiKey` exists, else pwa; "twilio" is accepted but not implemented → pwa; "bland" without the secret → pwa with a warning), ownerPhone (E.164, default "+18605108692"), maxMinutes (5), allowDuringQuiet: boolean (high urgency only), onHighUrgency: boolean (with enabled: every delivered urgency "high" notification also places a call with its text; the same text within 10 min is not called twice; skipped when the "call" channel is already a target; text channels deliver as normal), bland: {voice ("013813f0-e96f-4c55-8c2c-b36a6d4d7916" = Bland Curated "Max", warm British male; a Bland voice id or name), maxMinutes (2; max_duration = min(calls.maxMinutes, calls.bland.maxMinutes)), maxPerHour (3), maxPerDay (8), from ("" = Bland's number pool; set an E.164 number only if one is purchased)}}. Flat keys: calls.backend, calls.ownerPhone, calls.bland.voice, calls.bland.maxMinutes, calls.bland.maxPerHour, calls.bland.maxPerDay, calls.bland.from. Legacy Twilio fields (to, from, publicBaseUrl, voice, twilioVoice) are still stored but unused. Backends: `pwa` (free: rings the installed Control Center PWA) and `bland` (a real outbound phone call to ownerPhone via Bland.ai). Secret `bland.apiKey` (sent as the `authorization` header; never returned by the API).
- POST /api/calls {message, urgency?, interactive?} → {ok, callId, backend, status, note} — place a call now (UI/REST; approval not needed from the UI). `note` (else null) says why a Bland phone call fell back to the PWA; same shape from POST /api/calls/test.
- GET  /api/calls?limit= → CallRecord[] {id, backend, to, status (queued|ringing|in-progress|completed|failed|no-answer|busy|declined|answered), startedAt, endedAt, durationSec?, message, transcript: [{role, text, at}], error?}
- GET  /api/calls/:id → CallRecord ; POST /api/calls/:id/hangup → {ok}
- POST /api/calls/test → places a short test call ("This is JARVIS. Your calling channel works, sir.")
- Twilio webhooks (NO cookie; authenticated by X-Twilio-Signature HMAC-SHA1 over url+params with twilio.authToken; mounted OUTSIDE /api): POST /hooks/twilio/voice/:callId (initial TwiML), POST /hooks/twilio/gather/:callId (speech result → agent turn on conversation `call:<callId>`, channel "call", plain text, ≤ 2 sentences → TwiML <Say|Play> + <Gather> or <Hangup/>), POST /hooks/twilio/status/:callId (lifecycle), GET /hooks/twilio/audio/:token.wav (signed one-time Kokoro audio, 16 kHz mono PCM16, expires 10 min).
- Public-ingress guard: a request whose Host is *.ts.net and lacks the `Tailscale-User-Login` header (i.e. arrived via Funnel, not the tailnet) is allowed ONLY under /hooks/*; everything else → 403. Never funnel the root.
- PWA backend: POST /api/calls with backend pwa → push notification {title:"JARVIS is calling", tag:"call", url:"/jarvis/?call=<id>", requireInteraction} + WS global `call` {id, status}; the JARVIS page shows an incoming-call sheet (Answer/Decline); Answer → POST /api/calls/:id/answer → the daemon speaks the message via POST /api/voice/tts audio in the page, then a live loop: mic → speech recognition → POST /api/calls/:id/say {text} → agent turn → spoken reply; Decline → POST /api/calls/:id/decline. Status transitions broadcast on WS global `call`.
- Bland backend: guards in order — calls.enabled + quiet hours, single active call, hourly/daily limits (refused with a reason, no fallback), then GET https://api.bland.ai/v1/me: balance < $0.30 (or unreadable) → no phone call, the PWA is rung instead and a normal notification says why. Then POST https://api.bland.ai/v1/calls {phone_number, task, first_sentence, voice, max_duration, wait_for_greeting: true, record: false, voicemail: {action: "leave_message", message}} (`from` only when calls.bland.from is set). No webhook (the daemon is local): GET /v1/calls/{call_id} is polled every 5 s until final or maxMinutes + 2 min. Status: ringing → in-progress → completed | no-answer (also voicemail; the alert is left as a message) | busy | failed. The CallRecord then carries providerCallId (Bland call_id), to, durationSec, transcript, summary. Balance under $1.00 after a call → one low-balance notification per day at most. Who may dial Bland: automatic sources (Pulse, `notify`, the "call" channel) only with urgency "high"; `call_user` (agent or protocol), the UI and POST /api/calls/test with any urgency; lower-urgency automatic calls ring the PWA. CallRecord gains providerCallId and summary (nullable); backend may be "bland". Bland calls are not broadcast on WS global `call` (that drives the PWA's incoming-call sheet) and cannot be answered/declined/hung up through /api/calls/:id/* (409). POST /api/calls/test uses the resolved backend — with Bland active it places a REAL phone call (costs money).
- Tools: `call_user {message, urgency?, interactive?}` [send] and `get_call {callId?}` [read] (status, duration, summary, transcript of a call; latest when omitted) (connector `calls`, category comms); `notify` accepts channel "call". Pulse: urgency high + calls.onHighUrgency → may call; quiet hours block unless calls.allowDuringQuiet.

## School (added 2026-12-10) — Google Classroom + PowerSchool, see docs/SCHOOL.md
Shapes live in `packages/shared/src/school.ts`. Standard `/api/*` auth; protocol-run tokens reach the GETs only.
- GET  /api/school/status → SchoolStatus {connected, classroom: SchoolSourceStatus, powerschool: SchoolSourceStatus & {signinInProgress}, counts {todo, dueSoon, dueToday, overdue, courses}, reminders {enabled, digestTime, leadHours, tag, channel, channelReady, channelDetail, lastSentAt, lastError}, powerschoolSettings {url, autoRenewSession, debugCapture}, timezone}
  SchoolSourceStatus = {id, label, state ("ready"|"needs_setup"|"needs_signin"|"error"|"unavailable"), detail, missing: string[] (exact remaining setup steps), account, syncing, lastSuccessAt, lastAttemptAt, lastError, nextSyncAt, courses, assignments, signinInProgress? (PowerSchool; Classroom in browser mode), mode? ("api"|"browser", Classroom only)}. Not connected is a normal 200 answer with state needs_setup, never an error.
- GET  /api/school/overview → SchoolOverview {generatedAt, status, todo {today, tomorrow, week, later, noDue: SchoolAssignment[]}, overdue {total, courses: [{courseId, courseName, items (oldest first)}]}, grades: SchoolGrades}
- GET  /api/school/assignments?status=open|todo|overdue|done|all (default open) &course=<id or part of the name> &source=classroom|powerschool &dueWithinHours=<n> &dueAfter=<epoch ms|ISO> &dueBefore=<epoch ms|ISO> &limit=<n> → {total, assignments: SchoolAssignment[]} ; 400 {error} on an unusable filter
  SchoolAssignment = {id, source, courseId, courseName, title, description, dueAt (epoch ms|null), dueDateOnly?, link, status ("todo"|"overdue"|"done"), submissionState, late, missing, collected, exempt, maxPoints, assignedGrade, draftGrade, scoreText, percent, letter, category, term, workType, updatedAt, firstSeenAt}
- GET  /api/school/grades → SchoolGrades {source ("powerschool"|"classroom"|"none"), note, classes: [{courseId, courseName, teacher, period, absences, tardies, missing, terms: [{term, letter, percent, current?}], recentScores: SchoolAssignment[]}], recentChanges: [{courseName, term, oldLetter, oldPercent, newLetter, newPercent, at}]}
- POST /api/school/sync {source?: "classroom"|"powerschool"|"all"} → SchoolSyncResult {ok, classroom, powerschool (one line each: "synced …" | "skipped: …" | "not requested" | the error), status} — runs now, bypassing the poller's throttle; answers when done
- POST /api/school/classroom/connect → {url: "/oauth/google/start?account=school" | null, message} — open `url` in a browser on the Mac ; POST /api/school/classroom/disconnect → SchoolStatus (forgets the school account and its synced rows)
- POST /api/school/classroom/browser-signin → 202 {started: true, message, status} — Classroom browser mode: opens a VISIBLE Chrome window at classroom.google.com on the Mac (the owner signs in there) and returns at once; on success the mode becomes "browser" and Classroom syncs (200 {started: false, message} when it cannot) ; POST /api/school/classroom/browser-disconnect → SchoolStatus (forgets the browser sign-in and, in browser mode, the synced rows)
- POST /api/school/powerschool/signin → 202 {started: true, message, status} — opens a VISIBLE Chrome window on the Mac and returns at once (200 {started: false, message} when it cannot) ; POST /api/school/powerschool/disconnect → SchoolStatus
- PUT  /api/school/settings {reminders?: {enabled?, digestTime? ("HH:MM"), leadHours? (number[], hours), tag?}, powerschool?: {url?, autoRenewSession?, debugCapture? (also covers Classroom browser mode)}, classroom?: {mode?: "api"|"browser"}, term?: {quarter?, start?}} → SchoolStatus ; 400 {error} on a bad body or a portal address that is not https
- POST /api/school/reminders/test → {ok, error?} — sends one tagged test message to the reminder channel
- OAuth: GET /oauth/google/start?account=school starts the read-only Classroom consent for the separate "school" Google slot (secret `school_google_refresh_token`); the shared GET /oauth/google/callback routes by the recorded single-use `state` and returns to /school/. Without `account=school` the personal flow is unchanged.
- WS global kind `school` {reason} after every sync and status change (clients refetch /status and /overview).
- Tools (connector `school`, category productivity): `school_overview {}` [read], `school_assignments {status?, course?, due_within_hours?, due_after?, due_before?, source?, limit?}` [read], `school_grades {}` [read], `school_sync {source?}` [write], `school_classroom_signin {}` [write], `school_powerschool_signin {}` [write]. Connector status is `needs_setup` with the remaining steps until at least one source is connected.
- Settings (flat keys): school.classroom.mode ("api"|"browser"; unset = api when connected, else browser), school.classroom.browser.connected, school.classroom.browser.account, school.powerschool.url, school.powerschool.debugCapture, school.powerschool.autoRenewSession, school.reminders.enabled, school.reminders.leadHours, school.reminders.digestTime, school.reminders.channel, school.telegram.tag ; browser.keepSessionCookies (browser connector; default true).
