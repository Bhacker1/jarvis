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
- GET  /status → {engine: "kokoro"|"say", ready: boolean, loading: boolean, voice, speed, modelDir, detail?}
- GET  /voices → [{id: "bm_fable", label: "Fable (British male)", lang: "en-GB", gender: "m"}, ...] (all Kokoro voices, British first)
- POST /tts {text, voice?, speed?} → audio/wav bytes (Content-Type audio/wav; X-Jarvis-Audio-Seconds header). Text capped 2000 chars; markdown stripped server-side. 503 {error} while the model is loading (client falls back to speechSynthesis), 400 on empty text.
- POST /speak {text, voice?, speed?} → {ok, seconds} — synthesises and plays on the Mac speakers (afplay), queued so utterances never overlap.
- POST /preload → {ok, loading} — start loading the model now.
- Settings (nested `voice`): {enabled, engine ("kokoro" default | "say"), voice (macOS `say` voice, legacy), kokoroVoice ("bm_fable" default), speed (0.95 default, 0.5–1.5)}. The UI speaks through POST /tts when engine==="kokoro" and falls back to browser speechSynthesis otherwise/when 503.
