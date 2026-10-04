#!/usr/bin/env bash
# Move the Mac's JARVIS data to the cloud hub over Tailscale SSH (docs/CLOUD.md step 5).
#   bash scripts/migrate-to-cloud.sh <user>@<hub>            e.g. ubuntu@jarvis-hub (MagicDNS name)
#   options: --dry-run  --data-dir ~/.jarvis2  --remote-dir /var/lib/jarvis  --no-service  --extra
# Copies jarvis.db (+ -wal/-shm), secret.key, models/, uploads/ with rsync; stops the hub's
# jarvis.service first and starts it after. REFUSES to run while the local daemon is running
# (an open SQLite WAL would copy inconsistently) — quit the desktop app / stop the daemon first.
set -euo pipefail

usage() { sed -n '2,7p' "$0"; exit "${1:-0}"; }
[[ $# -ge 1 ]] || usage 1
TARGET=""; DRY=0; SERVICE=1; EXTRA=0
DATA_DIR="${JARVIS_DATA_DIR:-$HOME/.jarvis2}"
REMOTE_DIR="/var/lib/jarvis"
LOCAL_PORT="${JARVIS_PORT:-4321}"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --dry-run) DRY=1 ;;
    --data-dir) DATA_DIR="$2"; shift ;;
    --remote-dir) REMOTE_DIR="$2"; shift ;;
    --no-service) SERVICE=0 ;;
    --extra) EXTRA=1 ;;
    -h|--help) usage ;;
    -*) echo "unknown option $1" >&2; usage 1 ;;
    *) TARGET="$1" ;;
  esac
  shift
done
[[ -n "$TARGET" ]] || usage 1
[[ "$TARGET" == *@* ]] || { echo "target must be user@host (got '$TARGET')" >&2; exit 1; }

log() { printf '\033[1;36m[migrate]\033[0m %s\n' "$*"; }
die() { printf '\033[1;31m[migrate]\033[0m %s\n' "$*" >&2; exit 1; }

# --- refuse while the local daemon runs ------------------------------------------------
if pgrep -f 'apps/daemon/src/index.ts' >/dev/null 2>&1; then
  die "the local JARVIS daemon is running (pid $(pgrep -f 'apps/daemon/src/index.ts' | tr '\n' ' ')). Quit the JARVIS app or: pkill -TERM -f apps/daemon/src/index.ts — then re-run."
fi
if curl -s -m 2 -o /dev/null "http://127.0.0.1:$LOCAL_PORT/health"; then
  die "something answers http://127.0.0.1:$LOCAL_PORT/health — stop the local daemon first."
fi
if launchctl print "gui/$(id -u)/com.jarvis.node" >/dev/null 2>&1; then
  log "note: the Mac node agent (com.jarvis.node) is loaded; it uses ~/.jarvis2/node.db only, which is not migrated."
fi

# --- what to copy ----------------------------------------------------------------------
[[ -d "$DATA_DIR" ]] || die "data dir $DATA_DIR not found"
[[ -f "$DATA_DIR/jarvis.db" ]] || die "$DATA_DIR/jarvis.db not found"
[[ -f "$DATA_DIR/secret.key" ]] || die "$DATA_DIR/secret.key not found (secrets could not be decrypted on the hub)"
ITEMS=(jarvis.db secret.key)
for f in jarvis.db-wal jarvis.db-shm; do [[ -f "$DATA_DIR/$f" ]] && ITEMS+=("$f"); done
for d in models uploads; do [[ -d "$DATA_DIR/$d" ]] && ITEMS+=("$d") || log "skipping $d/ (absent)"; done
if [[ $EXTRA -eq 1 ]]; then for d in protocols brain; do [[ -d "$DATA_DIR/$d" ]] && ITEMS+=("$d"); done; fi

log "source  : $DATA_DIR  → ${ITEMS[*]}"
log "target  : $TARGET:$REMOTE_DIR"
du -shc "${ITEMS[@]/#/$DATA_DIR/}" 2>/dev/null | tail -1 | sed 's/^/[migrate] size    : /'

SSH=(ssh -o BatchMode=yes -o ConnectTimeout=15 "$TARGET")
"${SSH[@]}" true 2>/dev/null || die "cannot ssh to $TARGET (is the hub on your tailnet? try: tailscale status; ssh $TARGET)"
REMOTE_USER="${REMOTE_USER:-jarvis}"
"${SSH[@]}" "sudo -n true" 2>/dev/null || die "passwordless sudo on the hub is required (install-ubuntu.sh runs as root; use the same admin user)"

RSYNC=(rsync -az --info=progress2 --human-readable --no-owner --no-group --rsync-path="sudo rsync")
[[ $DRY -eq 1 ]] && RSYNC+=(--dry-run)

if [[ $SERVICE -eq 1 && $DRY -eq 0 ]]; then
  log "stopping jarvis.service on the hub"
  "${SSH[@]}" "sudo systemctl stop jarvis" || die "could not stop jarvis.service"
fi
"${SSH[@]}" "sudo install -d -o $REMOTE_USER -g $REMOTE_USER -m 0750 '$REMOTE_DIR'"
if [[ $DRY -eq 0 ]]; then
  # The hub may have created an empty DB on first boot — keep a copy aside, then replace it.
  "${SSH[@]}" "cd '$REMOTE_DIR' && if [ -f jarvis.db ]; then sudo mv -f jarvis.db jarvis.db.pre-migrate.\$(date +%s); sudo rm -f jarvis.db-wal jarvis.db-shm; fi"
fi
log "rsync…"
"${RSYNC[@]}" "${ITEMS[@]/#/$DATA_DIR/}" "$TARGET:$REMOTE_DIR/"
if [[ $DRY -eq 0 ]]; then
  "${SSH[@]}" "sudo chown -R $REMOTE_USER:$REMOTE_USER '$REMOTE_DIR' && sudo chmod 0600 '$REMOTE_DIR/secret.key' '$REMOTE_DIR/jarvis.db'"
  if [[ $SERVICE -eq 1 ]]; then
    log "starting jarvis.service"
    "${SSH[@]}" "sudo systemctl start jarvis"
    for i in $(seq 1 30); do
      if "${SSH[@]}" "curl -fsS -m 3 http://127.0.0.1:4321/health" >/dev/null 2>&1; then log "hub answers /health after ${i}s"; break; fi
      sleep 1
      [[ $i -eq 30 ]] && die "hub did not answer /health in 30s: ssh $TARGET journalctl -u jarvis -n 50"
    done
  fi
  log "done. Open the hub URL on the iPhone and re-add the PWA; Settings → Provider should show the same provider."
  log "keep $DATA_DIR on the Mac as a backup; the Mac node (JARVIS_MODE=node) uses ~/.jarvis2/node.db only."
else
  log "dry run complete (nothing copied, service untouched)"
fi
