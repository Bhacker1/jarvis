# JARVIS always-on: cloud hub + Mac node (spec, 2026-10-02)

## Goal
JARVIS runs 24/7 on a small cloud VM (the **hub**) with the full Mark II brain: provider, memory, Pulse,
Protocols, channels (Telegram/Discord/Slack/SMS/WhatsApp/email/web/push/calls), web/data/dev/google/
productivity/home/media/business/health connectors, Kokoro voice. The owner's Mac runs the same daemon in
**node mode** whenever it is on: it connects OUT to the hub (no inbound ports on the Mac) and lends its
Mac-only capabilities — iMessage send/receive, Apple apps (Mail/Notes/Reminders/Calendar/Contacts/Music/
Safari/Finder), screenshots, local shell/filesystem, Shortcuts, local notifications/speech, Claude Code
jobs on local repos, Apple Health ingest. When the Mac is off those capabilities report
`unavailable — Mac offline` and JARVIS uses alternatives (SMS/Telegram instead of iMessage, hub-side
shell/filesystem are the hub's own, etc.). One source of truth: the hub's DB/secrets (`~/.jarvis2` on the hub).

## Networking
Tailscale on both machines: the hub joins the tailnet; the iPhone PWA and the Mac reach it privately
(`https://<hub>.<tailnet>.ts.net` via `tailscale serve`), the UI cookie auth keeps working (ts.net hosts are
already allowlisted). Public ingress ONLY for provider webhooks under `/hooks/*` via `tailscale funnel`
(Twilio voice/SMS, future Telegram webhook) — the daemon's ingress guard rejects any Funnel request outside
`/hooks/*`. Without Tailscale: bind 0.0.0.0 behind the existing host/origin/cookie guard + set
`JARVIS_ALLOWED_HOSTS`; Caddy/https recommended; documented but not the default.

## Provider on the hub
`claude` CLI installed on Linux (`npm i -g @anthropic-ai/claude-code`) + `CLAUDE_CODE_OAUTH_TOKEN` generated
once on the Mac with `claude setup-token` (subscription, no API key) — the existing claude-cli provider +
MCP bridge work unchanged; or `ANTHROPIC_API_KEY`. `JARVIS_CLAUDE_BIN` may point at the npm-installed binary;
selectProvider must also search PATH.

## Linux compatibility (hub)
- util/mem.ts: `/proc/meminfo` MemAvailable on Linux (vm_stat on macOS). util/tailscale.ts: `tailscale` on PATH.
- voice: Kokoro synth works on Linux; local playback (`afplay`) → no-op with a log; `say` fallback absent → skip.
- macOS-only connectors/channels report `unavailable` with a clear detail (already true for most; verify
  boot on Linux has zero crashes: brain/index.ts, orchestrator (git worktrees fine), health ingest (unzip present?
  use streaming unzip fallback), push (fine), briefing (fine)).
- Deployment kit: `deploy/Dockerfile` (oven/bun + node for next build; multi-stage; runs `bun run apps/daemon/src/index.ts`;
  volume `/data` = JARVIS_DATA_DIR; env JARVIS_HOST=0.0.0.0), `deploy/docker-compose.yml`,
  `deploy/install-ubuntu.sh` (idempotent: installs Bun/Node/pnpm/git/tailscale/claude CLI, clones
  github.com/Bhacker1/jarvis, builds the UI, writes `/etc/jarvis/env`, installs a systemd unit `jarvis.service`
  (Restart=always, user `jarvis`), prints next steps), `deploy/jarvis.service`, `scripts/migrate-to-cloud.sh`
  (rsync `~/.jarvis2/{jarvis.db,secret.key,models,uploads}` to the hub over Tailscale SSH; stops/starts the
  hub service), `docs/CLOUD.md` (step-by-step: Hetzner CAX11 €3.79/mo or Oracle Always-Free ARM $0; Tailscale;
  install script; token; migrate; Funnel for /hooks; Mac node via launchd; PWA re-install pointing at the hub).

## Node protocol (hub ⇄ node), `apps/daemon/src/nodes/` (hub) + `apps/daemon/src/node/` (node runtime)
- Node mode: `JARVIS_MODE=node JARVIS_HUB_URL=wss://<hub>.<tailnet>.ts.net JARVIS_NODE_TOKEN=<token>
  JARVIS_NODE_NAME=macbook`. In node mode the daemon does NOT start agent/memory/pulse/protocols/UI/http API
  (only a tiny local health endpoint on 127.0.0.1:4322) and does not open the hub's DB; it boots its local
  connectors (system, apple, screenshot, shortcuts, applescript, spotlight, claude_code (host), apple_health
  ingest, notify) and local channels (imessage, macos-notify) with a local settings/secrets store at
  `~/.jarvis2/node.db` (allowlists/pairings for iMessage live here, mirrored from the hub on connect), then
  connects to `wss://hub/node/ws` with header `Authorization: Bearer <token>`; auto-reconnect with backoff.
- Messages (JSON): node→hub `hello {name, version, platform, tools:[ProviderToolSpec+risk+connectorId+hidden],
  connectors:[{id,name,category,description,requirements,status}], channels:[{id,name,capabilities}]}`,
  `result {callId, result: ToolResult}`, `inbound {channel, message: InboundMessage}`, `status {connectors,
  channels}` (periodic), `event {JarvisEventInput}` (node-side event sources, e.g. system.battery_low),
  `pong`; hub→node `call {callId, name, input, actor, channel, timeoutMs}`, `cancel {callId}`,
  `send {channel, target, msg: OutboundMessage}`, `settings {allowlists…}`, `ping`.
- Hub side: `nodes/registry.ts` keeps connected nodes; for each node it registers a Connector per node
  connector as `node_<nodeName>_<connectorId>` (category of the original; detail prefixed "via macbook")
  whose tools proxy over the socket preserving name (tool names stay e.g. `send_imessage` — if a hub-local
  tool of the same name exists (e.g. hub shell `run_command`), the node's is registered as
  `<name>__<nodeName>` and the guidance tells the model the Mac variant exists), risk preserved → policy +
  approvals + audit happen on the hub exactly as today; node channels are registered as hub Channels
  (`imessage` → proxied send; inbound forwarded). Disconnect → connector states `unavailable — Mac offline`,
  tools unregistered (or kept with an `unavailable` error result), WS global `node` {name, online}.
- Hub routes: `GET /api/nodes` (list, online, tools/channels counts, lastSeen), `POST /api/nodes/tokens`
  (mint a node token, stored hashed in settings `nodes.tokens`), `DELETE /api/nodes/tokens/:id`,
  `/node/ws` (ui-auth exempt; token-authenticated; also allowed through Funnel is NOT needed — Tailscale).
- Mac auto-start: `scripts/install-node-launchd.sh` writes `~/Library/LaunchAgents/com.jarvis.node.plist`
  (KeepAlive, RunAtLoad, env above) so the node connects whenever the Mac is awake; `uninstall` counterpart.

## Texting when the Mac is off
SMS channel becomes two-way: `POST /hooks/twilio/sms` (signature-validated) → inbound → agent reply via SMS;
owner number from `calls.to`/`sms.to`; pairing = owner-only allowlist. WhatsApp sandbox likewise via the same
hook. Pulse `pulse.channels` default on the hub: ["web","push","sms"|"telegram" if configured]. The hub prefers
iMessage when the node is online (channel priority list setting `channels.preferText: ["imessage","sms",
"telegram"]`) and falls back automatically.

## UI
Connectors page: a **Nodes** card (connected Macs, online/offline, tools lent, mint/revoke token with the exact
launchd install command) and the Calls card (see MK2-API.md). Settings: text-channel preference order.
Dashboard: hub/Mac status chip. All Mac-lent connectors show a "via macbook" badge.

## Verification bar
Linux: build the Docker image locally? NO (16GB Mac) — instead a `deploy/check-linux.sh` that runs the daemon
under `NODE_ENV=production JARVIS_PLATFORM_OVERRIDE=linux` smoke (boot + routes) on the Mac, plus unit tests for
the node protocol (hub registry with a fake socket; node runtime with a fake hub), mem/meminfo parsing, ingress
guard, Twilio signature validation, SMS hook. End-to-end node test on this Mac: run a hub on :4390 (scratch data
dir) and a node on :4322 connecting to it; call a node tool through the hub's /api/tools/call; send an inbound
through the node and observe the hub's agent reply.
