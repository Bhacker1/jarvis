#!/usr/bin/env bash
# JARVIS hub installer for Ubuntu 22.04/24.04 (x86_64 or arm64 — Hetzner CAX11, Oracle A1, …).
# Idempotent: re-run it any time to pull the latest code, rebuild the UI and restart.
#   curl -fsSL https://raw.githubusercontent.com/Bhacker1/jarvis/main/deploy/install-ubuntu.sh | sudo bash
# or, from a checkout:  sudo bash deploy/install-ubuntu.sh
# Env overrides: JARVIS_REPO, JARVIS_BRANCH, JARVIS_DIR, JARVIS_USER, JARVIS_DATA_DIR, JARVIS_ENV_FILE,
#                PNPM_VERSION, SKIP_TAILSCALE=1, SKIP_CLAUDE=1, SKIP_BUILD=1
set -euo pipefail

JARVIS_REPO="${JARVIS_REPO:-https://github.com/Bhacker1/jarvis}"
JARVIS_BRANCH="${JARVIS_BRANCH:-main}"
JARVIS_DIR="${JARVIS_DIR:-/opt/jarvis}"
JARVIS_USER="${JARVIS_USER:-jarvis}"
JARVIS_DATA_DIR="${JARVIS_DATA_DIR:-/var/lib/jarvis}"
JARVIS_ENV_FILE="${JARVIS_ENV_FILE:-/etc/jarvis/env}"
PNPM_VERSION="${PNPM_VERSION:-10.33.2}"
NODE_MAJOR=22

log()  { printf '\033[1;36m[jarvis]\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m[jarvis]\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31m[jarvis]\033[0m %s\n' "$*" >&2; exit 1; }

[[ $EUID -eq 0 ]] || die "run as root (sudo bash deploy/install-ubuntu.sh)"
command -v apt-get >/dev/null || die "this installer targets Debian/Ubuntu (apt-get not found)"
export DEBIAN_FRONTEND=noninteractive

# ----------------------------------------------------------------------------- apt deps
log "apt dependencies"
apt-get update -qq
apt-get install -y -qq --no-install-recommends \
  ca-certificates curl gnupg git unzip ffmpeg rsync openssh-client sqlite3 jq build-essential python3 >/dev/null

# ----------------------------------------------------------------------------- Node 22
node_ok() { command -v node >/dev/null && [[ "$(node -p 'process.versions.node.split(".")[0]')" -ge $NODE_MAJOR ]]; }
if node_ok; then
  log "node $(node -v) present"
else
  log "installing Node ${NODE_MAJOR}.x (NodeSource)"
  install -d -m 0755 /etc/apt/keyrings
  curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key | gpg --dearmor --yes -o /etc/apt/keyrings/nodesource.gpg
  echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
    > /etc/apt/sources.list.d/nodesource.list
  apt-get update -qq && apt-get install -y -qq nodejs >/dev/null
  node_ok || die "node ${NODE_MAJOR}+ not available after install"
fi

# ----------------------------------------------------------------------------- pnpm
if command -v pnpm >/dev/null && [[ "$(pnpm -v)" == "$PNPM_VERSION" ]]; then
  log "pnpm $(pnpm -v) present"
else
  log "installing pnpm ${PNPM_VERSION}"
  if command -v corepack >/dev/null; then
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack enable
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack prepare "pnpm@${PNPM_VERSION}" --activate
  fi
  command -v pnpm >/dev/null || npm install -g "pnpm@${PNPM_VERSION}" >/dev/null
fi

# ----------------------------------------------------------------------------- Bun
if [[ -x /usr/local/bin/bun ]]; then
  log "bun $(/usr/local/bin/bun --version) present"
else
  log "installing Bun to /usr/local/bin"
  curl -fsSL https://bun.sh/install | BUN_INSTALL=/usr/local bash >/dev/null
  [[ -x /usr/local/bin/bun ]] || die "bun install failed"
fi

# ----------------------------------------------------------------------------- Tailscale
if [[ "${SKIP_TAILSCALE:-0}" != "1" ]]; then
  if command -v tailscale >/dev/null; then
    log "tailscale $(tailscale version | head -1) present"
  else
    log "installing Tailscale (official script)"
    curl -fsSL https://tailscale.com/install.sh | sh >/dev/null
  fi
  systemctl enable --now tailscaled >/dev/null 2>&1 || true
fi

# ----------------------------------------------------------------------------- claude CLI
if [[ "${SKIP_CLAUDE:-0}" != "1" ]]; then
  if command -v claude >/dev/null; then
    log "claude CLI present ($(claude --version 2>/dev/null | head -1 || echo installed))"
  else
    log "installing @anthropic-ai/claude-code"
    npm install -g @anthropic-ai/claude-code >/dev/null
  fi
fi

# ----------------------------------------------------------------------------- user + dirs
if id "$JARVIS_USER" >/dev/null 2>&1; then
  log "user $JARVIS_USER present"
else
  log "creating system user $JARVIS_USER (home $JARVIS_DATA_DIR)"
  useradd --system --create-home --home-dir "$JARVIS_DATA_DIR" --shell /usr/sbin/nologin "$JARVIS_USER"
fi
install -d -m 0750 -o "$JARVIS_USER" -g "$JARVIS_USER" "$JARVIS_DATA_DIR"
install -d -m 0755 "$(dirname "$JARVIS_ENV_FILE")"

# ----------------------------------------------------------------------------- repo
if [[ -d "$JARVIS_DIR/.git" ]]; then
  log "updating $JARVIS_DIR ($JARVIS_BRANCH)"
  git -C "$JARVIS_DIR" fetch --quiet origin "$JARVIS_BRANCH"
  git -C "$JARVIS_DIR" checkout --quiet "$JARVIS_BRANCH"
  git -C "$JARVIS_DIR" pull --ff-only --quiet origin "$JARVIS_BRANCH" || warn "git pull failed (local changes?) — continuing with the current checkout"
else
  log "cloning $JARVIS_REPO → $JARVIS_DIR"
  git clone --quiet --branch "$JARVIS_BRANCH" "$JARVIS_REPO" "$JARVIS_DIR"
fi
chown -R "$JARVIS_USER:$JARVIS_USER" "$JARVIS_DIR"

# ----------------------------------------------------------------------------- deps + UI build
if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  log "pnpm install (as $JARVIS_USER; Electron excluded)"
  sudo -u "$JARVIS_USER" -H env PATH="/usr/local/bin:/usr/bin:/bin" CI=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    bash -c "cd '$JARVIS_DIR' && pnpm install --frozen-lockfile --filter '!@jarvis/desktop'"
  log "building the Control Center UI (next build → apps/control-center/out)"
  sudo -u "$JARVIS_USER" -H env PATH="/usr/local/bin:/usr/bin:/bin" CI=1 NEXT_TELEMETRY_DISABLED=1 \
    NODE_OPTIONS=--max-old-space-size=2048 \
    bash -c "cd '$JARVIS_DIR' && pnpm --filter @jarvis/control-center build"
fi

# ----------------------------------------------------------------------------- /etc/jarvis/env
if [[ -f "$JARVIS_ENV_FILE" ]]; then
  log "$JARVIS_ENV_FILE exists — left untouched"
else
  log "writing $JARVIS_ENV_FILE template"
  cat > "$JARVIS_ENV_FILE" <<ENV
# /etc/jarvis/env — JARVIS hub environment (systemd EnvironmentFile). root:$JARVIS_USER 0640.
JARVIS_HOST=0.0.0.0
JARVIS_PORT=4321
JARVIS_DATA_DIR=$JARVIS_DATA_DIR
NODE_ENV=production
# Provider — ONE of these. (a) Claude Code subscription: run \`claude setup-token\` on your Mac and paste:
CLAUDE_CODE_OAUTH_TOKEN=
# (b) or an Anthropic API key:
ANTHROPIC_API_KEY=
# Extra hostnames the daemon may be addressed as (comma-separated); *.ts.net/loopback/private are always allowed.
JARVIS_ALLOWED_HOSTS=
ENV
fi
chown "root:$JARVIS_USER" "$JARVIS_ENV_FILE"; chmod 0640 "$JARVIS_ENV_FILE"

# ----------------------------------------------------------------------------- systemd
log "installing jarvis.service"
sed -e "s|^User=.*|User=$JARVIS_USER|" -e "s|^Group=.*|Group=$JARVIS_USER|" \
    -e "s|^WorkingDirectory=.*|WorkingDirectory=$JARVIS_DIR|" \
    -e "s|^EnvironmentFile=.*|EnvironmentFile=$JARVIS_ENV_FILE|" \
    -e "s|^Environment=HOME=.*|Environment=HOME=$JARVIS_DATA_DIR|" \
    -e "s|^ReadWritePaths=.*|ReadWritePaths=$JARVIS_DATA_DIR|" \
    "$JARVIS_DIR/deploy/jarvis.service" > /etc/systemd/system/jarvis.service
systemctl daemon-reload
systemctl enable jarvis >/dev/null 2>&1 || true
if systemctl is-active --quiet jarvis; then
  log "restarting jarvis"; systemctl restart jarvis
else
  log "starting jarvis"; systemctl start jarvis
fi
sleep 3
if curl -fsS -m 5 "http://127.0.0.1:$(grep -E '^JARVIS_PORT=' "$JARVIS_ENV_FILE" | cut -d= -f2 || echo 4321)/health" >/dev/null 2>&1; then
  log "daemon answers /health"
else
  warn "daemon not answering yet — check: journalctl -u jarvis -n 50 --no-pager"
fi

# ----------------------------------------------------------------------------- next steps
cat <<NEXT

================================================================================
JARVIS hub installed.   Code: $JARVIS_DIR   Data: $JARVIS_DATA_DIR   Env: $JARVIS_ENV_FILE

Next steps (docs/CLOUD.md has the long version):
  1. Provider token — on your Mac run:   claude setup-token
     then paste it here:  sudo nano $JARVIS_ENV_FILE   (CLAUDE_CODE_OAUTH_TOKEN=…)   and
     sudo systemctl restart jarvis
  2. Join your tailnet:                  sudo tailscale up
  3. Private HTTPS for the UI/API:       sudo tailscale serve --bg 4321
  4. Public ingress ONLY for webhooks:   sudo tailscale funnel --bg --set-path /hooks http://127.0.0.1:4321/hooks
  5. Move your Mac's data over (from the Mac, daemon stopped):
       bash scripts/migrate-to-cloud.sh <user>@<hub-tailnet-name>
  6. Open https://<hub>.<tailnet>.ts.net on the iPhone → Add to Home Screen (re-install the PWA).
  7. Mac node:  bash scripts/install-node-launchd.sh --hub wss://<hub>.<tailnet>.ts.net --token <node token>

Logs:  journalctl -u jarvis -f        Health:  curl http://127.0.0.1:4321/health
================================================================================
NEXT
