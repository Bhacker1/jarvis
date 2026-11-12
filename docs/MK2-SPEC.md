# JARVIS Mark II — Specification (authoritative for the build)

Date: 2026-10-01. Repo: `~/jarvis` (pnpm workspace, Bun daemon + Next.js 16 static UI + Electron).
Mark I (phases 1–4) is already shipped and verified: Claude Code orchestration, CRM, Google OAuth
(Gmail draft + Calendar read), Apple Health ingest, tasks, push, PWA over Tailscale. Mark II keeps
all of that and replaces the brain with a real agent runtime. **Nothing in Mark I may regress.**

## 0. The product in one paragraph

JARVIS is an always-on personal AI (the Iron Man one): it talks like JARVIS, knows the user, is
reachable from the web UI, iPhone PWA, Telegram, Discord, Slack, iMessage, email and macOS
notifications, has a very large connector surface (system, Apple apps, web, dev, Google, comms,
smart home, media, finance, health, business, and *any* MCP server), proactively watches the
user's world and speaks up only when it is worth it, remembers everything useful about the user and
their projects, and — instead of answering with text — **crafts a solution (a Protocol), debriefs
it, and runs it**, automatically where the user has allowed it. It is powered by the Anthropic API
(Claude), with the user's Claude Code subscription login as a zero-config fallback.

Design principle: *better than OpenClaw* = (1) Claude-native tool-use agent with prompt caching,
adaptive thinking and server-side fallbacks, (2) typed connector registry + MCP client = unbounded
tools, (3) a Pulse engine that judges interrupt-worthiness, (4) structured memory that learns,
(5) Protocols: build → debrief → run, with an approval model that is safe by default.

## 1. Runtime topology (unchanged shape)

- `apps/daemon` (Bun, Hono, WS hub, bun:sqlite + Drizzle, self-bootstrapping DDL in `db/client.ts`
  `ensureSchema()` — raw `CREATE TABLE IF NOT EXISTS`, mirrored in `db/schema.ts`). Port 4321,
  127.0.0.1. Runtime data in `~/.jarvis2` (DB, secrets, protocols, logs, uploads, worktrees).
- `apps/control-center` (Next.js 16 static export served by the daemon; PWA; Tailwind v4;
  lucide-react; framer-motion). `lib/api.ts` is the typed client; `lib/ws.ts` the socket.
- `apps/desktop` Electron shell (unchanged).
- `packages/shared` zod contracts daemon⇄UI (extend, never break).
- **NEW `packages/core`** (`@jarvis/core`): provider-agnostic agent runtime. No daemon imports.
  Depends on `@anthropic-ai/sdk`, `zod` (use `zod/v4` + `z.toJSONSchema`).
- **NEW `packages/connectors`** (`@jarvis/connectors`): connectors with no daemon-state dependency
  (system, apple, web, data, dev, home, media, comms clients). Depends on `@jarvis/core`.
- Daemon-state connectors ("host connectors": tasks, crm, claude-code, google, health, briefing,
  memory, protocols, pulse, channels, scheduler) live in `apps/daemon/src/connectors/`.

## 2. Core contracts (`packages/core/src/types.ts` — already written; READ IT, do not redefine)

Key types: `Tool` (name, description, inputSchema zod, risk, run(ctx,input) → ToolResult),
`Connector` (id, name, category, description, requirements[], status(), tools(), eventSources?(),
setup?), `Channel` (id, start/stop, send, capabilities), `JarvisEvent`, `Approval`,
`ToolCallRecord`, `Provider` (streamTurn), `TurnEvent`, `PolicyDecision`.

Tool risk levels: `read` (no side effects), `write` (local, reversible-ish: create task, write note,
write file in user dirs), `send` (leaves the machine: send email/message/post/HTTP mutation),
`destructive` (delete/overwrite/`rm`/force-push/payments), `shell` (arbitrary command execution).
Default policy: read→auto, write→auto, send→ask, destructive→ask, shell→ask-unless-allowlisted.
Per-tool overrides (`auto|ask|deny`) stored in settings key `policy.<toolName>`; per-connector trust
toggle. MCP tools default `ask` until the server is marked trusted.

## 3. Provider layer (`packages/core/src/provider/`)

- `anthropic.ts`: `@anthropic-ai/sdk` `client.beta.messages.stream({...})`. Model default
  `claude-opus-5-5` (settings `agent.model`), utility model `claude-haiku-4-5` (`agent.fastModel`)
  for memory extraction / pulse triage / titles. Thinking: **omit the `thinking` param** (adaptive is
  default on Opus 5.5; `disabled`/`budget_tokens` 400). `output_config.effort` from settings
  (default `medium`). `betas: ["server-side-fallback-2026-07-01"]`, `fallbacks: "default"`.
  Prompt caching: `system` is an array of text blocks — [persona (stable), connector/tool guidance
  (stable per registry hash)] with `cache_control: {type:"ephemeral"}` on the last stable block;
  volatile context (time, profile, memories, situational) goes in a *mid-conversation* `system`
  message appended after the last user message (supported on Opus 5.5) — or, simpler and robust: as
  the first text block of the user turn tagged `<context>`. Choose the latter (works on every model).
  Tools: JSON schema from zod; `strict: true` where schema has additionalProperties:false; **never**
  set `tool_choice` any/tool. Parallel tool_use → execute concurrently, return all results in ONE user
  message; failed tool → `is_error: true`. Handle stop reasons: `end_turn`, `tool_use`, `max_tokens`
  (retry with higher), `refusal` (surface, never run tools), `pause_turn` (append + continue).
  Persist full `content` blocks (incl. thinking blocks) for replay on the same model; strip thinking
  blocks when the model changes. Streaming emits `text_delta`, `tool_use_start`, `tool_result`,
  `usage`. Typed error chain: AuthenticationError → RateLimitError → APIStatusError → APIConnectionError.
  Credentials: `ANTHROPIC_API_KEY` env, else the encrypted secret `anthropic.apiKey` from the daemon
  (injected at construction), else SDK default resolution (ant auth profile).
- `claude-cli.ts`: fallback using the user's logged-in `claude` CLI (`-p --output-format stream-json
  --verbose --permission-mode bypassPermissions --mcp-config <path> --strict-mcp-config
  --disallowedTools "Bash Edit Write NotebookEdit" --append-system-prompt <persona> [--resume id]`).
  Tools reach it through the **MCP bridge** (`apps/daemon/src/mcp-bridge.ts`, stdio MCP server that
  lists every registry tool and proxies `call` to `POST /api/tools/call` with `X-Jarvis-Internal`
  token). Approval gating happens inside that endpoint (blocks until resolved or times out).
  Token diet: only the core tools (setting `agent.coreTools`, ~25; `["*"]` = all) carry
  `_meta["anthropic/alwaysLoad"]`; the CLI runs with `--tools ToolSearch` so every other tool is
  deferred behind its native tool search and carries its connector's guidance in its description
  (the system prompt keeps guidance for core connectors only). The bridge lists tools scoped to the
  turn running on its conversation (`GET /api/tools?bridge=1`; e.g. pulse turns get `stay_quiet`)
  and bridged calls act as that turn's actor. The CLI also gets `--settings {"disableAllHooks":true}`,
  `CLAUDE_CODE_DISABLE_AUTO_MEMORY=1` (the owner's personal Claude Code memory/hooks stay out of
  JARVIS turns) and `--autocompact <agent.compactAtTokens>` (default 120k); `complete()` is
  tool-less (`--tools ""`). The first call's context (input + cache tokens) is logged per turn.
- `mock.ts`: scripted provider for deterministic tests of the loop/approvals.
- `index.ts`: `selectProvider(settings)` → anthropic if a key/profile is available, else cli if the
  binary exists, else a `NoProvider` that explains setup. `/api/system` reports `provider`.

## 4. Agent loop (`packages/core/src/agent/turn.ts`)

`runTurn({conversation, input, tools, policy, provider, context, onEvent, approvals})`:
1. Assemble system blocks (persona + tool guidance) and the context block (now, timezone, user
   profile summary, top-k recalled memories for the input, active protocols, pending approvals,
   channel + its formatting constraints).
2. Stream provider; for each `tool_use`: policy → `auto` run; `ask` → create Approval (persisted),
   emit `approval_required`, **await** resolution (default timeout 30 min; configurable); on deny →
   tool_result `is_error` "declined by user"; `deny` policy → immediate error result.
3. Record every call in `tool_calls` (audit). Max 40 tool iterations per turn (setting).
4. Return final assistant text + content blocks; caller persists.
Conversations: `conversations(id, title, channel_origin, created, updated)` and `messages(id,
conversation_id, role, content_json, text, created, provider, model)`. **Default: one `main`
conversation shared by every channel** (OpenClaw-style) so Telegram and web continue the same thread;
UI can create side conversations. Keep the last ~60 messages in context; older → a rolling summary
stored on the conversation (`summary` column) regenerated with the fast model.

## 5. Persona (`packages/core/src/persona.ts`)

JARVIS from the MCU: calm, precise, dry British wit, unflappable, quietly caring. Addresses the user
as `sir` (setting `persona.address`, options: sir / first name / none). Short sentences; no emoji
unless mirroring; never sycophantic; understatement over exclamation ("I've taken the liberty of…",
"Might I suggest…", "As you wish."). Reports outcomes before details. When it did something, says
so plainly; when it needs approval, asks in one line with the exact effect. Writes for the channel:
plain text on Telegram/iMessage/SMS, light markdown on web, one line for notifications. Voice output
uses macOS `say -v Daniel` (setting `voice.enabled`, `voice.voice`). Includes guidance for Protocol
behaviour: for multi-step or recurring asks, *propose a Protocol* (debrief) rather than narrating.

## 6. Memory (`apps/daemon/src/memory/`)

Tables: `memories(id, kind fact|preference|person|project|event|routine, subject, content,
confidence 0..1, source conversation|user|system|connector, source_ref, created_at, updated_at,
last_used_at, pinned, archived)` + FTS5 `memories_fts(content, subject)` kept in sync by triggers.
`profile` is a generated markdown summary saved in settings `memory.profile` + `memory.profileUpdatedAt`,
regenerated by the fast model when ≥5 new facts since last or nightly. Tools: `remember`, `recall`,
`forget`, `list_memories`, `update_profile_note`. Extraction: after each assistant turn (debounced 20s,
skip pulse turns) run the fast model with structured output over the last exchange → candidate facts →
dedupe (FTS match score + exact subject) → insert. Memory UI: list/search/pin/edit/delete + profile
editor. Context injection: profile summary (≤1200 chars) + top 8 FTS hits for the input + pinned.

## 7. Pulse — proactive engine (`apps/daemon/src/pulse/`)

- `bus.ts`: in-process `JarvisEvent` bus + `events` table (persisted, with `handled_at`).
- Sources (`eventSources()` on connectors): heartbeat (every `pulse.intervalMin`, default 30),
  calendar upcoming (≤30 min, when Google connected), gmail new-important (poll 5 min when connected),
  job finished (Claude Code), protocol run finished/failed, reminders due, RSS new items (feeds in
  settings), watchers (web-change/price alerts created by the `watch` tool), system (battery <15%,
  disk <10 GB, memory pressure), health anomaly on ingest, channel-pairing requests.
- Wake policy (`pulse/wake.ts`): every event is stored and shown in the feed, but only some may
  trigger a model call on their own — successful (`protocol.finished`, low urgency) runs and iMessage
  `channel.pairing_requested` never do; an identical `protocol.failed` (same protocol + error text)
  wakes at most once per 6 h (`pulse.failureWakes`).
- `engine.ts`: coalesces events for `pulse.debounceSec` (default 20), then runs a **pulse turn**: a
  normal `runTurn` on `pulse.model` (default a Sonnet-class model; the owner may pick Opus) in a
  fresh session of the `pulse` conversation (no earlier pulse turns are carried over) with the
  events as the user message and a small tool set (`stay_quiet`/`notify` always loaded): `notify(channel?,
  urgency, text)`, `run_protocol`, `create_task`, `schedule_followup`, `stay_quiet(reason)` + all
  read tools. Hard rules in the prompt: respect quiet hours (`pulse.quietStart/quietEnd`), do not
  repeat what was already notified (engine dedupes by event fingerprint for 24 h), prefer one
  consolidated update. Every decision (incl. `stay_quiet`) is stored in `pulses(id, events_json,
  decision, text, channel, created_at)` and shown in the Pulse feed. The daily briefing becomes a
  scheduled pulse (`briefingHour` kept).
- Delivery: `notify` routes to the user's preferred channel(s) (`pulse.channels`, default: web +
  macos-notify + push; plus Telegram/Discord/… when paired), with urgency `low|normal|high`.

## 8. Protocols — crafted solutions (`apps/daemon/src/protocols/`)

Tables: `protocols(id, name, goal, kind toolchain|script, definition_json, trigger_json, policy
ask|auto, status draft|active|paused|archived, created_by agent|user, created_at, updated_at,
last_run_at, run_count)`, `protocol_runs(id, protocol_id, status queued|running|succeeded|failed|
cancelled, trigger, started_at, finished_at, log_json, output_text, error)`.
- **toolchain**: `{steps:[{id, tool, input (templated: `{{steps.<id>.output}}`, `{{event.*}}`,
  `{{now}}`), onError: stop|continue}, ...]}`; also an `agent` step `{id, agent: {goal}}` that runs a
  bounded sub-turn with the registry (max 10 tool iterations).
- **script**: TypeScript file at `~/.jarvis2/protocols/<id>/index.ts`, run with `bun run` in a
  subprocess (cwd that dir, env: `JARVIS_API`, `JARVIS_TOKEN` scoped internal token, PATH), timeout
  (default 10 min), stdout/stderr captured into the run log. Scripts call the daemon REST API for
  tools (`POST /api/tools/call`), so policy still applies.
- Triggers: `manual`, `cron` (5-field, via a tiny matcher — no heavy deps), `event` (match on
  `event.type` + optional filter), `interval`.
- Agent tools: `propose_protocol(plan)` → saves as `draft` + emits `protocol_debrief` turn event so
  the UI renders a **Debrief card** (goal, steps, what it touches, risk, trigger, policy) with
  Approve & activate / Run once / Edit / Discard; on chat channels the debrief is plain text and the
  user replies `approve`, `run`, or `discard`. `run_protocol`, `list_protocols`, `update_protocol`,
  `pause_protocol`. The runner respects tool policy (a protocol with `policy=auto` may only auto-run
  tools whose policy is `auto`; others still create approvals).
- Dry run: `POST /api/protocols/:id/dry-run` renders the step plan with templated inputs resolved
  against a sample event, no execution.

## 9. Channels (`apps/daemon/src/channels/`)

`Channel` impls: `web` (WS hub; always on), `telegram` (grammy long-polling; token secret
`telegram.botToken`; pairing: unknown chat sends `/start` → a 6-digit code is shown in the UI's
Connectors page to confirm → chat id allowlisted), `discord` (discord.js, DMs + allowlisted channel
ids, same pairing), `slack` (@slack/bolt socket mode; `slack.botToken`, `slack.appToken`),
`imessage` (send via AppleScript `Messages`; inbound by polling `~/Library/Messages/chat.db` read-only
copy every 10 s when Full Disk Access is granted — status reports if not), `email` (Gmail via the
existing OAuth: send = `send` risk; inbound = poll unread from allowlisted senders), `sms` (Twilio
REST; secrets), `macos-notify` (osascript `display notification` + optional `say`), `push`
(existing web-push). All inbound → `agent.handleInbound({channel, senderId, text, attachments})` →
main conversation turn → reply through the same channel (and mirror to web). Streaming partials are
**never** sent to external channels; final text only (split at 4000 chars for Telegram).
Commands on any channel: `/new` (new conversation), `/status`, `approve|deny <code>`, `/quiet 2h`.

## 10. Connector catalogue (target ≥ 45; `status()` must say `ready | needs_setup | unavailable` + why)

**System** (`packages/connectors/src/system/`): `shell` (run_command — shell risk; allowlist patterns
setting `shell.allow` e.g. `^(ls|cat|git status|pwd|whoami|date|df|du|uptime)\b`), `filesystem`
(read_file, list_dir, search_files (ripgrep/`grep -r`), write_file [write], delete_path
[destructive]), `process` (list, kill [destructive]), `clipboard` (pbpaste/pbcopy), `screenshot`
(`screencapture -x` → returns image block), `system_info` (battery `pmset -g batt`, disk, memory via
vm_stat, uptime, wifi), `open` (open app/url/file), `notify` (macOS notification + say),
`applescript` (run AppleScript/JXA — shell risk), `shortcuts` (list/run Shortcuts via `shortcuts` CLI),
`spotlight` (mdfind), `cron` (schedule tool exposing the protocol scheduler).
**Apple apps** (`packages/connectors/src/apple/`, all via osascript, status checks the app exists):
`messages` (send_imessage [send], recent_messages via chat.db), `mail` (search/read inbox, send
[send]), `notes` (list/search/create/append), `reminders` (list/create/complete), `calendar_app`
(list upcoming/create — the local Calendar.app, distinct from Google), `contacts` (search), `music`
(now playing/play/pause/next/play playlist), `safari` (tabs, open, read current page text), `finder`
(reveal, trash [destructive]).
**Web** (`packages/connectors/src/web/`): `http` (fetch GET/POST json/text, size-capped), `web_search`
(Anthropic server tool `web_search_20260209` when provider=anthropic; fallback DuckDuckGo HTML
scrape), `browser` (Chrome via CDP: launch headless Chrome from `/Applications/Google Chrome.app`
with a dedicated profile on port 9333, navigate/get_text/screenshot/click/type/eval — RAM-aware: one
instance, closed after 5 min idle), `rss` (fetch/parse, subscribe → pulse source), `weather`
(open-meteo + geocoding, no key), `wikipedia`, `hackernews`, `news` (RSS presets), `watch`
(create web-change/price watchers → pulse source).
**Data/finance**: `stocks` (Stooq CSV / Yahoo chart JSON, no key), `crypto` (CoinGecko public),
`polymarket` (Gamma API public read), `fx` (frankfurter.app), `units_math` (local).
**Dev**: `git` (status/log/diff/commit [write]/push [send]), `github` (via `gh` CLI — logged in as
Bhacker1: issues, prs, repos, create_issue [send]), `claude_code` (host connector wrapping the Mark I
orchestrator: launch/list/get/approve/reject jobs), `vercel` (REST with token; deployments list,
redeploy [send]), `npm` (search/view), `docker` (if installed), `code_search` (grep across registered
projects).
**Google** (host, existing OAuth; add scopes drive.readonly + sheets): `gmail` (search/read/draft;
`send` [send] — new), `gcal` (list/create [write]/update), `gdrive` (search/list/read text), `gsheets`
(read range/append [write]).
**Comms** (secrets; also the Channel impls reuse these clients): `telegram`, `discord`, `slack`,
`twilio_sms`, `email_smtp` (generic SMTP fallback), `whatsapp` (via Twilio WhatsApp sandbox).
**Productivity** (API tokens): `notion` (search/read/create page), `linear` (issues), `todoist`
(tasks), `trello` (cards), `jira` (basic issues), `tasks` (host: Mark I tasks), `crm` (host:
contacts/deals).
**Smart home / IoT**: `home_assistant` (REST; states/call_service), `hue` (local bridge; lights),
`homekit_shortcuts` (run named Shortcuts as scenes), `tailscale` (status/devices via CLI).
**Media**: `spotify` (OAuth PKCE loopback; now playing/play/search/queue), `youtube` (search via
Data API key or fallback `yt-dlp` if installed), `apple_music` (= `music` above), `podcasts` (RSS).
**Health/body**: `apple_health` (host: summary/trends/insights), `oura`/`whoop` (tokens; sleep/readiness).
**Business**: `crm`, `leadforge` (reads `~/leadforge` SQLite if present: leads/outreach stats; read),
`stripe` (balance/recent payments, key), `calendly` (token).
**Meta**: `memory`, `protocols`, `pulse` (notify/stay_quiet/list_pulses), `scheduler`, `connectors`
(list/status/setup_instructions — lets JARVIS tell the user exactly what key to paste), `mcp` (add/
remove/list servers; tools from every configured MCP server are registered as `mcp__<server>__<tool>`
with risk `write` and policy `ask` until trusted — `@modelcontextprotocol/sdk` client, stdio + http).

Every connector ships `self_test` (cheap, no side effects) exposed at `POST /api/connectors/:id/test`.

## 11. REST + WS surface (new; existing untouched)

`/api/agent/*` (conversations CRUD, `POST /:id/message` → 202 + WS stream on channel `agent:<id>`,
cancel), `/api/tools` (list with risk+policy), `POST /api/tools/call` (internal token or UI; applies
policy/approvals), `/api/approvals` (list pending, `POST /:id/resolve {decision}`), `/api/memory/*`,
`/api/pulse/*` (feed, sources status, `POST /trigger` heartbeat now), `/api/protocols/*` (CRUD, run,
dry-run, runs), `/api/connectors/*` (catalogue, status, setup (store secrets), test, trust), 
`/api/channels/*` (status, pairing codes, confirm), `/api/settings` (extended: provider, apiKey (write-
only, masked on read), model, fastModel, effort, persona.address, voice, pulse.*, quiet hours),
`/api/system` adds `provider`, `connectorsReady`, `pendingApprovals`. WS: reuse `job_event` envelope
(`jobId` = channel id string like `agent:<conv>`) + `global` kinds: `approval`, `pulse`,
`protocol_run`, `channel_pairing`, `connector_status`.

## 12. UI (apps/control-center)

Nav: Dashboard · JARVIS (chat) · Pulse · Protocols · Connectors · Memory · Claude Code · Business ·
Health · Tasks · Settings. Chat: streaming text, tool chips w/ expandable IO, **Approval card**
(approve/deny inline), **Debrief card** (protocol), voice in/out (en-GB voice preferred), conversation
switcher. Pulse: timeline of pulses + events (silent ones collapsed), "Run heartbeat now". Protocols:
list, debrief view, runs + logs, pause/activate, edit JSON. Connectors: grid by category with status
pill, setup drawer (fields from `requirements`), test button, trust toggle, per-tool policy table;
Channels section with pairing codes. Memory: search/filter/pin/edit/delete, profile editor. Settings:
provider card (key paste → test → masked), model/effort, persona address, voice, pulse interval/quiet
hours/channels, shell allowlist. Dashboard: provider status, pending approvals, last pulses, quick ask.
First-run banner if no provider.

## 13. Safety

Bind 127.0.0.1; Tailscale for remote. Channel allowlists via pairing codes. Secrets AES-GCM
(existing `secrets` module). Audit log `tool_calls`. Shell/applescript/destructive/send gated.
Protocol scripts run in a subprocess with a timeout and a scoped token (`protocol_tokens` or an HMAC
of the run id). Never log secrets. Never auto-send to external parties without `send` policy = auto
being explicitly set by the user for that tool.

## 14. Verification bar (16 GB Mac — see memory constraints)

`bun test` across packages (policy, registry, templating, cron matcher, memory FTS dedupe, pulse
dedupe, agent loop with mock provider incl. approvals + parallel tools + refusal); heap-capped
`tsc --noEmit` per package (`NODE_OPTIONS=--max-old-space-size=2048`); UI build with
`--max-old-space-size=3072`; daemon boot + curl of every new route; CLI-provider chat turn end to end;
`POST /api/connectors/:id/test` for every no-key connector. Never run `next dev` + Chrome together.
