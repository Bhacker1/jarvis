# JARVIS Mark II — handoff for cloud sessions (2026-10-02)

Read first: `docs/MK2-SPEC.md` (design), `docs/MK2-API.md` (REST/WS contract), `packages/core/src/types.ts`
(contract), `README.md` (run instructions). Review backlog: `docs/review-deferred-findings.json`
(44 medium/low findings from the adversarial review; unverified — confirm each by reading the code before fixing).

## State
- Mark I (Claude Code orchestration, CRM, Google OAuth, Apple Health) + Mark II (agent runtime, 73 connectors /
  239 tools, Pulse, Memory, Protocols, channels, Control Center UI, Kokoro voice) are complete and verified live
  on the owner's Mac. ~63k lines, ~820 tests (`bun test` per package), every package typechecks, UI builds.
- Provider: Anthropic API (key stored encrypted at runtime) or the owner's Claude Code subscription via
  `claude -p` + the stdio MCP bridge (`apps/daemon/src/mcp-bridge.ts`); automatic fallback when the key is out of
  credits. The owner currently prefers the subscription (settings `provider.preferred = claude-cli`).
- School module (added 2026-12-10, `docs/SCHOOL.md`): Google Classroom (second "school" Google OAuth slot,
  read-only REST) + PowerSchool (parsed from the owner's signed-in session in the daemon's Chrome profile, no
  password stored), a plain-code poller and reminder engine (`apps/daemon/src/school/`), `/api/school/*`, the
  `school` connector, the School page. Covered by tests on fakes and fixtures only; not yet run against the
  owner's real accounts.
- API auth: `/api/*` and `/ws` require same-origin + the `jarvis_ui` cookie (set when the daemon serves UI HTML)
  or `X-Jarvis-Internal`. For curl: `curl -c jar http://127.0.0.1:4321/` then `-b jar`.
- Safety invariants (do not weaken): shell allowlist applies only to `run_command` and rejects any
  `( ) $( \` ${ ~[`; `run_protocol`/`set_protocol_status` are risk `shell` (ask); filesystem writes refuse
  `~/.jarvis2`, `~/Library`, dotfiles; iMessage never auto-replies to unknown senders (inbound is opt-in);
  memory extractor never turns one-off instructions into standing preferences.

## What a cloud session CAN do
Code, tests (`bun test` in packages/core, packages/connectors, apps/daemon [auto :memory: DB under
NODE_ENV=test], apps/control-center/lib), typecheck (`npx tsc --noEmit -p <pkg>/tsconfig.json`), UI build
(`pnpm --filter @jarvis/control-center build`), boot the daemon headlessly (`JARVIS_PORT=4399
JARVIS_DATA_DIR=/tmp/j bun run apps/daemon/src/index.ts`) and curl its routes. Connectors that need macOS
(osascript, Messages, say, screencapture) report `unavailable` on Linux — that is expected.

## What only the owner's Mac can verify
Apple-app connectors, iMessage/notify channels, Kokoro playback via afplay, the Claude Code subscription
provider (needs the owner's `claude` login), Electron shell, Tailscale. School: live Classroom calls, the
district's real PowerSchool markup and session lifetime, the sign-in window, Telegram delivery.

## Conventions
pnpm workspace, Bun 1.3, TypeScript strict, zod (tools use `zod/v4`), Hono, bun:sqlite + Drizzle with raw DDL in
`apps/daemon/src/db/client.ts`. Keep commits scoped; never commit runtime data; never add attribution beyond the
existing `Co-Authored-By` line style.

## Suggested next work (in order)
1. Triage + fix `docs/review-deferred-findings.json` (confirm each first), with tests.
2. Electron packaging to a signed `.app` bundling Bun + the daemon (apps/desktop) — spec'd in README.
3. Streaming script-protocol logs; Gmail batch API for `gmail_search`; WHOOP/Oura OAuth refresh flows.
