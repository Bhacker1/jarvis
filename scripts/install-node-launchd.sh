#!/usr/bin/env bash
# Install the JARVIS Mac node as a launchd user agent (docs/CLOUD-SPEC.md "Node protocol").
# The node connects OUT to the hub whenever the Mac is awake and lends its Mac-only
# capabilities (iMessage, Apple apps, screenshots, local shell/files, Shortcuts, …).
#   bash scripts/install-node-launchd.sh --hub wss://hub.tailnet.ts.net --token <node token> [--name macbook]
#        [--repo ~/jarvis] [--bun ~/.bun/bin/bun] [--port 4322]
# Writes ~/Library/LaunchAgents/com.jarvis.node.plist (0600 — it contains the token),
# KeepAlive + RunAtLoad, logs in ~/.jarvis2/logs/node.{out,err}.log. Re-run to update.
set -euo pipefail
LABEL="com.jarvis.node"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
HUB=""; TOKEN=""; NAME="$(scutil --get ComputerName 2>/dev/null | tr 'A-Z ' 'a-z-' | tr -cd 'a-z0-9-' || hostname -s)"
REPO="${JARVIS_REPO_DIR:-$HOME/jarvis}"
BUN="${BUN:-$HOME/.bun/bin/bun}"
PORT="${JARVIS_NODE_PORT:-4322}"
usage() { sed -n '2,9p' "$0"; exit "${1:-0}"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --hub) HUB="$2"; shift ;;
    --token) TOKEN="$2"; shift ;;
    --name) NAME="$2"; shift ;;
    --repo) REPO="$2"; shift ;;
    --bun) BUN="$2"; shift ;;
    --port) PORT="$2"; shift ;;
    -h|--help) usage ;;
    *) echo "unknown argument $1" >&2; usage 1 ;;
  esac
  shift
done
[[ -n "$HUB" && -n "$TOKEN" ]] || { echo "--hub and --token are required" >&2; usage 1; }
[[ "$HUB" =~ ^wss?:// ]] || { echo "--hub must be a ws:// or wss:// URL (got $HUB)" >&2; exit 1; }
[[ -f "$REPO/apps/daemon/src/index.ts" ]] || { echo "JARVIS checkout not found at $REPO (use --repo)" >&2; exit 1; }
[[ -x "$BUN" ]] || BUN="$(command -v bun || true)"
[[ -x "${BUN:-}" ]] || { echo "bun not found (use --bun)" >&2; exit 1; }
[[ -n "$NAME" ]] || NAME="macbook"

xml() { printf '%s' "$1" | sed -e 's/&/\&amp;/g' -e 's/</\&lt;/g' -e 's/>/\&gt;/g' -e "s/'/\&apos;/g" -e 's/"/\&quot;/g'; }
LOGS="$HOME/.jarvis2/logs"; mkdir -p "$LOGS" "$(dirname "$PLIST")"

# Unload a previous copy first (ignore "not loaded").
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true

umask 077
cat > "$PLIST" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$(xml "$BUN")</string>
    <string>run</string>
    <string>apps/daemon/src/index.ts</string>
  </array>
  <key>WorkingDirectory</key><string>$(xml "$REPO")</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>JARVIS_MODE</key><string>node</string>
    <key>JARVIS_HUB_URL</key><string>$(xml "$HUB")</string>
    <key>JARVIS_NODE_TOKEN</key><string>$(xml "$TOKEN")</string>
    <key>JARVIS_NODE_NAME</key><string>$(xml "$NAME")</string>
    <key>JARVIS_PORT</key><string>$(xml "$PORT")</string>
    <key>HOME</key><string>$(xml "$HOME")</string>
    <key>PATH</key><string>$(xml "$(dirname "$BUN"):$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin")</string>
    <key>NODE_ENV</key><string>production</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$(xml "$LOGS/node.out.log")</string>
  <key>StandardErrorPath</key><string>$(xml "$LOGS/node.err.log")</string>
</dict>
</plist>
PLIST
chmod 600 "$PLIST"
plutil -lint "$PLIST" >/dev/null

launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || true
sleep 2
if launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -q "state = running"; then
  echo "JARVIS node '$NAME' installed and running → $HUB"
else
  echo "JARVIS node '$NAME' installed (launchd will keep it alive). Check: tail -f $LOGS/node.err.log"
fi
echo "plist: $PLIST   logs: $LOGS/node.{out,err}.log   remove: bash scripts/uninstall-node-launchd.sh"
