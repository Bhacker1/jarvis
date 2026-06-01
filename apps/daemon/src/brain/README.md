# brain/ — JARVIS umbrella assistant (Phase 2)

The conversational "Jarvis". A long-lived Claude Code session driven via
`claude -p --input-format stream-json --output-format stream-json` with an
in-process MCP toolbelt exposing every JARVIS capability:

- `launch_claude_job`, `list_jobs`, `answer_job`
- `create_task`, `list_tasks`, `complete_task`
- `summarize_health`, `daily_briefing`
- `add_contact`, `update_deal`, `list_deals`
- `draft_email`, `check_calendar` (via the daemon's own Google OAuth — Phase 3)

Persisted to `chat_sessions` / `chat_messages`. Surfaced at `/chat` with Web
Speech voice in/out. Not wired in Phase 1.
