#!/usr/bin/env bash
# Expose the local JARVIS daemon to your tailnet over HTTPS — this is what lets
# the iPhone PWA reach your Mac securely from anywhere (and get a secure context
# for service workers / push).
#
# One-time prerequisite: enable HTTPS + MagicDNS in the Tailscale admin console
#   https://login.tailscale.com/admin/dns
set -euo pipefail
PORT="${JARVIS_PORT:-4321}"
echo "Exposing JARVIS daemon (127.0.0.1:$PORT) to your tailnet over HTTPS..."
sudo tailscale serve --bg "$PORT"
echo
tailscale serve status
echo
echo "Open the https://<machine>.<tailnet>.ts.net URL above on your iPhone,"
echo "then Share → Add to Home Screen, launch it, and enable notifications in Settings."
