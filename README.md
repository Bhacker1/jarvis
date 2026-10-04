# JARVIS

Your personal agentic command center for Mac + iPhone. One local Bun daemon (the
brain) runs the show: it orchestrates **Claude Code** across your repos, serves a
Next.js Control Center UI, exposes a realtime API, and (in later phases) handles
business outreach, health intelligence, and tasks — reachable from your Mac
(Electron app) and iPhone (installable PWA over Tailscale).

## Architecture

```
apps/daemon         long-running Bun process — the brain + HTTP/WS server + SQLite
  src/server        Hono app: REST (/api/*), WebSocket hub (/ws), static UI
  src/orchestrator  FLAGSHIP — drives Claude Code (CLI stream-json), worktrees, diffs, queue
  src/db            bun:sqlite + Drizzle (self-bootstrapping schema, WAL)
  src/push          Web Push (VAPID)
apps/control-center Next.js 16 static export (the UI) — served by the daemon, PWA for iPhone
apps/desktop        Electron 33 shell — spawns the daemon and loads it
packages/shared     zod schemas + types: the daemon⇄UI contract
```

Runtime data lives in `~/.jarvis2/` (SQLite DB, worktrees, logs, secrets) — outside the repo.

## How the Claude Code orchestration works (Phase 1, the flagship)

- Register a git repo → launch a job → it runs in an **isolated `git worktree`**.
- The daemon spawns `claude -p --output-format stream-json --permission-mode bypassPermissions`
  (reusing your existing Claude Code **subscription login** — no API key).
- Every event (`system/assistant/tool_use/tool_result/result`) is streamed over
  WebSocket **and** persisted, so a reconnecting phone replays the full transcript.
- On finish: the diff is captured and a push notification fires. **Approve** commits
  + merges the branch into your default branch; **Reject** removes the worktree.
- Concurrency is capped (default 2) and gated on real available memory (16GB-safe).

## Run it

```bash
cd ~/jarvis
pnpm install
pnpm --filter @jarvis/control-center build   # build the UI (static export)
bun run apps/daemon/src/index.ts              # start the brain + server
```

Then open **http://127.0.0.1:4321**

- **Desktop app:** `pnpm --filter @jarvis/desktop dev` (spawns the daemon, opens the window).
- **iPhone:** `bash scripts/serve-tailscale.sh` then open the `*.ts.net` URL in Safari →
  Add to Home Screen → enable notifications in Settings.
- **Run in the cloud (24/7 hub + Mac node):** `docs/CLOUD.md` — one-line Ubuntu installer
  (`deploy/install-ubuntu.sh`), Docker image (`deploy/Dockerfile`), Tailscale serve/funnel, data
  migration (`scripts/migrate-to-cloud.sh`) and the Mac node launchd agent
  (`scripts/install-node-launchd.sh`). Smoke-test the Linux paths locally: `bash deploy/check-linux.sh`.
- **API access from a browser is gated** (`apps/daemon/src/core/ui-auth.ts`): every
  `/api/*` request and the `/ws` upgrade must come to a loopback/private/`*.ts.net` Host,
  must not name a foreign `Origin`, and must carry the UI token — a random secret in
  `~/.jarvis2/ui-token` (0600) that the Control Center receives automatically as an
  HttpOnly `jarvis_ui` cookie when its HTML is served. Scripts send it as
  `X-Jarvis-UI: $(cat ~/.jarvis2/ui-token)`; the MCP bridge and protocol scripts keep
  using `X-Jarvis-Internal`. There is no wildcard CORS any more. For `next dev` on another
  port set `JARVIS_ALLOWED_ORIGINS=http://localhost:3000` (and `NEXT_PUBLIC_DAEMON_URL`);
  `JARVIS_ALLOWED_HOSTS` adds extra hostnames the daemon may be addressed as.

## Phases

- **Phase 1 (done):** daemon + Claude Code orchestration end-to-end, Control Center
  (Dashboard, Claude Code, Tasks, Settings), PWA + push, Electron shell, Tailscale.
- **Phase 2:** conversational voice brain (chat that routes to every module).
- **Phase 3:** business/CRM + Gmail/Calendar + daily briefing.
- **Phase 4:** Apple Health ingestion + AI recommendations.

## Implementation notes

- Claude Code is driven via the **CLI in `stream-json` mode** (Bun-native, full
  process control) rather than the SDK package — same event model, more reliable
  under Bun. The orchestrator is structured so the SDK can be swapped in later.
- Packaging the Electron app to a signed `.app`/`.dmg` (bundling the Bun binary +
  daemon deps) is a Phase-1.5 task; `pnpm --filter @jarvis/desktop dev` runs it now.
