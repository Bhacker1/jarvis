#!/usr/bin/env bash
# Remove the JARVIS Mac node launchd agent installed by scripts/install-node-launchd.sh.
set -uo pipefail
LABEL="com.jarvis.node"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
launchctl bootout "gui/$(id -u)/$LABEL" >/dev/null 2>&1 && echo "stopped $LABEL" || echo "$LABEL was not loaded"
if [[ -f "$PLIST" ]]; then rm -f "$PLIST" && echo "removed $PLIST"; else echo "no plist at $PLIST"; fi
pkill -TERM -f 'JARVIS_MODE=node' >/dev/null 2>&1 || true
echo "The node's local store (~/.jarvis2/node.db) and logs (~/.jarvis2/logs/node.*.log) were left in place."
