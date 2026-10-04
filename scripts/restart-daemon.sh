#!/bin/zsh
# JARVIS daemon restart — detached, self-verifying. Written by JARVIS on 2026-10-02.
# Usage: zsh ~/jarvis/scripts/restart-daemon.sh [delaySec] [oldPid]
# Logs to ~/jarvis/scripts/logs/daemon-restart.log (readable by JARVIS's file tools).
# Starts the daemon from ~/jarvis with the user's shell environment (zshenv/zprofile/zshrc)
# so API keys and PATH match a terminal launch. Bun also loads ~/jarvis/.env automatically.
set -u
DELAY="${1:-10}"
OLD_PID="${2:-}"
REPO="$HOME/jarvis"
LOG_DIR="$REPO/scripts/logs"
LOG="$LOG_DIR/daemon-restart.log"
DAEMON_LOG="$LOG_DIR/daemon.log"
PORT="${JARVIS_PORT:-4321}"
mkdir -p "$LOG_DIR"
log() { print -r -- "$(date '+%Y-%m-%d %H:%M:%S') $*" >> "$LOG"; }

health() { curl -s -m 2 -o /dev/null -w '%{http_code}' "http://127.0.0.1:$PORT/api/health" 2>/dev/null || echo 000; }

find_daemon_pids() {
  pgrep -f 'bun run apps/daemon/src/index.ts' 2>/dev/null
}

log "=== restart requested (delay ${DELAY}s, oldPid '${OLD_PID}') by $(whoami) tty=${TTY:-none}"
sleep "$DELAY"

# 1. Stop the running daemon(s).
if [[ -n "$OLD_PID" ]]; then PIDS="$OLD_PID"; else PIDS="$(find_daemon_pids | tr '\n' ' ')"; fi
log "stopping: ${PIDS:-none found}"
for p in ${=PIDS}; do
  if kill -0 "$p" 2>/dev/null; then log "sending TERM to $p"; kill -TERM "$p" 2>/dev/null; fi
done
for i in {1..20}; do
  alive=0
  for p in ${=PIDS}; do kill -0 "$p" 2>/dev/null && alive=1; done
  [[ $alive -eq 0 ]] && break
  sleep 1
done
for p in ${=PIDS}; do
  if kill -0 "$p" 2>/dev/null; then log "pid $p ignored TERM; sending KILL"; kill -KILL "$p" 2>/dev/null; sleep 1; fi
done
# Wait for the port to free up.
for i in {1..15}; do
  if ! lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then break; fi
  sleep 1
done
log "old daemon stopped; port $PORT free"

# 2. Start the new daemon with the user's shell environment.
start_daemon() {
  cd "$REPO" || { log "cannot cd to $REPO"; return 1; }
  nohup zsh -c '
    [[ -f ~/.zshenv ]] && source ~/.zshenv >/dev/null 2>&1
    [[ -f ~/.zprofile ]] && source ~/.zprofile >/dev/null 2>&1
    [[ -f ~/.zshrc ]] && source ~/.zshrc >/dev/null 2>&1
    export PATH="$HOME/.bun/bin:$PATH"
    cd ~/jarvis && exec bun run apps/daemon/src/index.ts
  ' >> "$DAEMON_LOG" 2>&1 &
  NEW_PID=$!
  disown 2>/dev/null
  log "started new daemon pid $NEW_PID (log: $DAEMON_LOG)"
}

start_daemon
# 3. Verify it answers (401 = alive but wants the UI token; 200 = alive).
ok=0
for i in {1..45}; do
  code="$(health)"
  if [[ "$code" == "200" || "$code" == "401" ]]; then ok=1; log "daemon healthy after ${i}s (http $code)"; break; fi
  sleep 1
done
if [[ $ok -eq 0 ]]; then
  log "daemon did not answer within 45s; last 20 log lines follow"; tail -n 20 "$DAEMON_LOG" >> "$LOG" 2>/dev/null
  log "retrying once with a plain environment"
  cd "$REPO" && nohup "$HOME/.bun/bin/bun" run apps/daemon/src/index.ts >> "$DAEMON_LOG" 2>&1 &
  disown 2>/dev/null
  for i in {1..45}; do
    code="$(health)"
    if [[ "$code" == "200" || "$code" == "401" ]]; then ok=1; log "daemon healthy on retry after ${i}s (http $code)"; break; fi
    sleep 1
  done
fi
[[ $ok -eq 1 ]] && log "=== restart complete" || log "=== restart FAILED — start it manually: cd ~/jarvis && pnpm daemon"
