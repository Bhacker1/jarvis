#!/usr/bin/env bash
# Linux-compat smoke test that runs ON THE MAC (no Docker — 16GB): boots the daemon with
# JARVIS_PLATFORM_OVERRIDE=linux + NODE_ENV=production on a scratch data dir and port,
# then curls every GET route in docs/MK2-API.md (+ Mark I) and the Funnel ingress guard.
# Pass = daemon stays alive, no 5xx, no "mk2 boot failed" in the log.
#   bash deploy/check-linux.sh            (port 4394, data /tmp/jarvis-cloudcheck)
#   JARVIS_PORT=4399 KEEP=1 bash deploy/check-linux.sh   (KEEP=1 leaves the scratch dir)
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PORT="${JARVIS_PORT:-4394}"
DATA="${JARVIS_DATA_DIR:-/tmp/jarvis-cloudcheck}"
BASE="http://127.0.0.1:$PORT"
LOG="$DATA/check-linux.log"
JAR="$DATA/cookies.jar"
BUN="${BUN:-$(command -v bun || echo "$HOME/.bun/bin/bun")}"
TS_HOST="hub.tailnet.ts.net"

pass=0; fail=0; warnc=0
ok()   { pass=$((pass+1)); printf '  \033[32mok\033[0m   %s\n' "$*"; }
bad()  { fail=$((fail+1)); printf '  \033[31mFAIL\033[0m %s\n' "$*"; }
warn() { warnc=$((warnc+1)); printf '  \033[33mwarn\033[0m %s\n' "$*"; }

if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "port $PORT is already in use — pick another with JARVIS_PORT=…"; exit 2
fi
rm -rf "$DATA"; mkdir -p "$DATA"
# Reuse the Mac's downloaded Kokoro/Whisper models (read-only) so the voice preload does
# not re-download ~300MB into the scratch dir.
[[ -d "$HOME/.jarvis2/models" ]] && ln -s "$HOME/.jarvis2/models" "$DATA/models"

echo "booting daemon: platform=linux port=$PORT data=$DATA"
(
  cd "$ROOT" && exec env NODE_ENV=production JARVIS_PLATFORM_OVERRIDE=linux JARVIS_PORT="$PORT" \
    JARVIS_DATA_DIR="$DATA" JARVIS_HOST=127.0.0.1 "$BUN" run apps/daemon/src/index.ts
) >"$LOG" 2>&1 &
PID=$!
cleanup() {
  if kill -0 "$PID" 2>/dev/null; then kill -TERM "$PID" 2>/dev/null; for _ in $(seq 1 20); do kill -0 "$PID" 2>/dev/null || break; sleep 0.5; done; kill -KILL "$PID" 2>/dev/null || true; fi
  [[ "${KEEP:-0}" == "1" ]] || rm -rf "$DATA"
}
trap cleanup EXIT

alive() { kill -0 "$PID" 2>/dev/null; }
for i in $(seq 1 60); do
  alive || { echo "daemon exited during boot:"; tail -40 "$LOG"; exit 1; }
  [[ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$BASE/health")" == "200" ]] && break
  sleep 1
done
[[ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' "$BASE/health")" == "200" ]] || { echo "no /health after 60s"; tail -40 "$LOG"; exit 1; }
ok "/health 200 (boot $i s)"
sleep 4   # let mk2 boot (connectors, channels, voice preload) settle

# UI HTML sets the jarvis_ui cookie.
code=$(curl -s -m 5 -c "$JAR" -o /dev/null -w '%{http_code}' "$BASE/")
[[ "$code" == "200" ]] && ok "GET / $code (cookie jar)" || bad "GET / → $code"

get() { # path [expected-regex]
  local p="$1" want="${2:-^200$}" code
  code=$(curl -s -m 20 -b "$JAR" -o "$DATA/last.json" -w '%{http_code}' "$BASE$p")
  if [[ "$code" =~ ^5 ]]; then bad "GET $p → $code  $(head -c 200 "$DATA/last.json")"
  elif [[ "$code" =~ $want ]]; then ok "GET $p $code"
  else warn "GET $p → $code (expected $want) $(head -c 160 "$DATA/last.json")"; fi
  alive || { bad "daemon died after GET $p"; tail -30 "$LOG"; exit 1; }
}

echo "— Mark I"
for p in /api/system /api/health/status /api/health/summary /api/projects /api/jobs /api/tasks /api/settings \
         /api/chat/sessions /api/contacts /api/deals /api/briefing /api/push/vapid /api/google/status /oauth/status; do get "$p" "^(200|204|404)$"; done
echo "— Mark II (docs/MK2-API.md)"
for p in /api/agent/conversations /api/agent/provider \
         /api/tools "/api/tools/calls?limit=5" \
         /api/approvals \
         "/api/memory?limit=5" /api/memory/profile /api/memory/stats \
         "/api/pulse/feed?limit=5" /api/pulse/settings /api/pulse/sources "/api/pulse/events?limit=5" \
         /api/protocols "/api/protocols/runs?limit=5" \
         /api/connectors /api/connectors/categories /api/channels /api/mcp \
         /api/voice/status /api/voice/voices "/api/calls?limit=5"; do get "$p"; done

# Per-id routes from the lists above.
cid=$("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); const a=Array.isArray(j)?j:(j.conversations??[]); console.log(a[0]?.id??"")' "$DATA/last.json" 2>/dev/null); : # (last.json is /api/calls; re-fetch below)
curl -s -m 10 -b "$JAR" -o "$DATA/conv.json" "$BASE/api/agent/conversations"
cid=$("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); const a=Array.isArray(j)?j:(j.conversations??[]); console.log(a[0]?.id??"")' "$DATA/conv.json" 2>/dev/null || true)
[[ -n "$cid" ]] && get "/api/agent/conversations/$cid?limit=5" || warn "no conversation id to probe"
curl -s -m 10 -b "$JAR" -o "$DATA/conn.json" "$BASE/api/connectors"
for c in $("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); console.log((j.connectors??[]).map(c=>c.id).join(" "))' "$DATA/conn.json" 2>/dev/null); do
  get "/api/connectors/$c"
done
curl -s -m 10 -b "$JAR" -o "$DATA/tools.json" "$BASE/api/tools"
for t in $("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); console.log((j.tools??[]).slice(0,5).map(t=>t.name).join(" "))' "$DATA/tools.json" 2>/dev/null); do
  get "/api/tools/$t"
done
curl -s -m 10 -b "$JAR" -o "$DATA/ch.json" "$BASE/api/channels"
for c in $("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); console.log((Array.isArray(j)?j:(j.channels??[])).map(c=>c.id).join(" "))' "$DATA/ch.json" 2>/dev/null); do
  get "/api/channels/$c"
done

echo "— Linux paths"
mac_connectors=$("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); const u=(j.connectors??[]).filter(c=>c.state==="unavailable").map(c=>c.id); console.log(u.length+" unavailable: "+u.join(","))' "$DATA/conn.json" 2>/dev/null || echo "?")
ok "connectors on linux override → $mac_connectors"
get "/api/system"
sysmem=$("$BUN" -e 'const j=JSON.parse(await Bun.file(process.argv[1]).text()); console.log(JSON.stringify({availableMemBytes:j.availableMemBytes??j.freeMemBytes??null, totalMemBytes:j.totalMemBytes??null, tailscale:j.tailscaleUrl??j.tailscale??null, platform:j.platform??null}))' "$DATA/last.json" 2>/dev/null || echo "?")
ok "system → $sysmem"

echo "— Funnel ingress guard (Host *.ts.net without Tailscale-User-Login)"
code=$(curl -s -m 5 -b "$JAR" -H "Host: $TS_HOST" -o /dev/null -w '%{http_code}' "$BASE/api/system")
[[ "$code" == "403" ]] && ok "Funnel → /api/system 403" || bad "Funnel → /api/system expected 403, got $code"
# curl scopes jar cookies to the Host header, so present the UI token as a header here.
code=$(curl -s -m 5 -H "X-Jarvis-UI: $(cat "$DATA/ui-token")" -H "Host: $TS_HOST" -H "Tailscale-User-Login: owner@github" -o /dev/null -w '%{http_code}' "$BASE/api/system")
[[ "$code" == "200" ]] && ok "tailnet (identity header) → /api/system 200" || bad "tailnet → /api/system expected 200, got $code"
code=$(curl -s -m 5 -H "Host: $TS_HOST" -o /dev/null -w '%{http_code}' "$BASE/hooks/twilio/status/none" -X POST)
[[ "$code" != "403" ]] && ok "Funnel → /hooks/* not blocked by the guard ($code)" || bad "Funnel → /hooks/* 403"
code=$(curl -s -m 5 -H "Host: $TS_HOST" -o /dev/null -w '%{http_code}' "$BASE/")
if [[ "$code" == "403" ]]; then ok "Funnel → / 403 (app-wide guard mounted)"; else warn "Funnel → / returned $code: mount funnelIngressGuard app-wide (app.use(\"*\", funnelIngressGuard)) so the static UI is never served over Funnel"; fi

echo "— log scan"
if grep -qiE "mk2 boot failed|uncaught|unhandled|FATAL" "$LOG"; then bad "log has boot/uncaught errors:"; grep -iE "mk2 boot failed|uncaught|unhandled|FATAL" "$LOG" | head -10; else ok "no boot failures / uncaught errors in the log"; fi
errs=$(grep -ciE '"level":"error"|\berror\b' "$LOG" || true)
[[ "$errs" -gt 0 ]] && warn "$errs error-level log lines (expected for macOS-only modules on linux; review): $(grep -iE 'error' "$LOG" | head -5 | cut -c1-180 | tr '\n' '|')"
alive && ok "daemon still alive after all routes" || bad "daemon not alive"

echo
echo "check-linux: $pass ok, $warnc warn, $fail fail   (log: $LOG$([[ "${KEEP:-0}" == 1 ]] || echo ' — removed; KEEP=1 to keep'))"
[[ $fail -eq 0 ]]
