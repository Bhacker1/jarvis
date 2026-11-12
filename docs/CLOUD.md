# Run JARVIS in the cloud (hub) + your Mac as a node

JARVIS runs 24/7 on a small Linux VM — the **hub** — with the full Mark II brain (provider, memory,
Pulse, Protocols, channels, connectors, Kokoro voice). Your Mac runs the same daemon in **node mode**
whenever it is awake and lends its Mac-only powers (iMessage, Apple apps, screenshots, local shell,
Shortcuts, Claude Code on local repos, Apple Health). Design: `docs/CLOUD-SPEC.md`.

Budget: **Hetzner CAX11** (2 vCPU Ampere, 4 GB, ~€3.79/mo) or **Oracle Cloud Always-Free A1**
(up to 4 OCPU / 24 GB, $0). Both are arm64; everything here is arch-agnostic. Ubuntu 24.04 LTS.

What you need: a Tailscale account (free), your Claude Code subscription (or an Anthropic API key),
SSH to the VM.

---

## 1. Create the VM

**Hetzner:** Cloud Console → Add Server → location near you → Ubuntu 24.04 → **CAX11** → add your SSH key
→ name it `jarvis-hub`. In the server's **Firewall** allow only SSH (22) for now; everything else goes
through Tailscale.

**Oracle:** Compute → Instance → Ubuntu 24.04 (aarch64) → shape **VM.Standard.A1.Flex** (2 OCPU / 12 GB is
plenty) → add your SSH key. The default VCN security list already blocks everything but 22.

SSH in: `ssh ubuntu@<public ip>` (Oracle: `ubuntu`; Hetzner: `root`).

## 2. Install the hub

```bash
curl -fsSL https://raw.githubusercontent.com/Bhacker1/jarvis/main/deploy/install-ubuntu.sh | sudo bash
```

Idempotent — re-run it any time to update (`git pull` + rebuild + restart). It installs apt deps
(ffmpeg, unzip, git, …), Node 22, pnpm, Bun, Tailscale, the `claude` CLI, clones the repo to
`/opt/jarvis`, builds the UI, creates the `jarvis` user with data in `/var/lib/jarvis`, writes
`/etc/jarvis/env`, installs + starts `jarvis.service` (systemd, `Restart=always`) and prints the next
steps. Logs: `journalctl -u jarvis -f`. Health: `curl http://127.0.0.1:4321/health`.

Env overrides for the script: `JARVIS_BRANCH`, `JARVIS_DIR`, `JARVIS_DATA_DIR`, `SKIP_TAILSCALE=1`,
`SKIP_CLAUDE=1`, `SKIP_BUILD=1`.

## 3. Provider: your Claude subscription on the hub

On your **Mac** (where `claude` is logged in):

```bash
claude setup-token
```

Copy the long-lived OAuth token it prints. On the hub:

```bash
sudo nano /etc/jarvis/env        # CLAUDE_CODE_OAUTH_TOKEN=sk-ant-oat01-…
sudo systemctl restart jarvis
```

The daemon finds `claude` on PATH (`/usr/bin/claude` from `npm i -g`) and runs the existing claude-cli
provider + MCP bridge unchanged. Alternative: `ANTHROPIC_API_KEY=` in the same file, or paste the key in
Settings → Provider once the UI is up. Check: `curl -s http://127.0.0.1:4321/api/agent/provider -H "X-Jarvis-UI: $(sudo cat /var/lib/jarvis/ui-token)"`
→ `"ready": true`.

## 4. Tailscale: private UI, public webhooks only

```bash
sudo tailscale up                       # log in; the hub joins your tailnet
sudo tailscale serve --bg 4321          # https://jarvis-hub.<tailnet>.ts.net → daemon (tailnet only)
sudo tailscale funnel --bg --set-path /hooks http://127.0.0.1:4321/hooks   # public, /hooks/* only
tailscale serve status
```

Enable **HTTPS certificates** and **MagicDNS** in the Tailscale admin console (DNS tab) once, and
enable **Funnel** for the node (the first `funnel` command links you to the ACL change).

Security model: the UI cookie gate (`apps/daemon/src/core/ui-auth.ts`) already allows `*.ts.net` hosts.
The **Funnel ingress guard** in the same file refuses any request that reaches a `*.ts.net` Host
without the `Tailscale-User-Login` header `tailscale serve` adds to tailnet traffic — i.e. anything
arriving from the public internet via Funnel — unless the path is under `/hooks/*` (Twilio voice/SMS,
future Telegram webhook; each validates its own signature). Never funnel the root. Twilio's
`publicBaseUrl` is `https://jarvis-hub.<tailnet>.ts.net`.
To limit the UI to specific tailnet users, set `JARVIS_ALLOWED_TAILNET_USERS=you@example.com,other@example.com`:
any other `Tailscale-User-Login` gets 403 and no UI cookie (unset = every tailnet user; localhost is unaffected).

Without Tailscale (not recommended): keep `JARVIS_HOST=0.0.0.0`, set `JARVIS_ALLOWED_HOSTS=jarvis.example.com`,
put Caddy in front for TLS, and firewall 4321 to Caddy only. The host/origin/cookie guard still applies.

## 5. Move your data from the Mac

Quit the JARVIS desktop app / stop the local daemon (the script refuses to run while it is up), then:

```bash
cd ~/jarvis
bash scripts/migrate-to-cloud.sh ubuntu@jarvis-hub            # --dry-run first if you like
```

It rsyncs `~/.jarvis2/{jarvis.db,secret.key,models,uploads}` over Tailscale SSH to `/var/lib/jarvis`,
stopping/starting `jarvis.service` around the copy and keeping the hub's pre-migration DB as
`jarvis.db.pre-migrate.<ts>`. `secret.key` travels with the DB, so every encrypted secret (API keys,
Telegram token, Google refresh token, …) keeps working. Your Mac copy stays as a backup.

## 6. iPhone: re-install the PWA from the hub

Open `https://jarvis-hub.<tailnet>.ts.net` in Safari (iPhone on Tailscale) → Share → **Add to Home
Screen** → open it → Settings → enable notifications (push subscriptions are per-origin, so the old
Mac-origin PWA must be removed and re-added). Everything — chat, Pulse, approvals, calls — now comes
from the hub even when the Mac is asleep.

## 7. Mac node: lend the Mac's powers to the hub

In the hub UI: Connectors → **Nodes** → *Mint token*. Then on the Mac:

```bash
cd ~/jarvis
bash scripts/install-node-launchd.sh --hub wss://jarvis-hub.<tailnet>.ts.net --token <token> --name macbook
```

This writes `~/Library/LaunchAgents/com.jarvis.node.plist` (KeepAlive + RunAtLoad; env `JARVIS_MODE=node`,
`JARVIS_HUB_URL`, `JARVIS_NODE_TOKEN`, `JARVIS_NODE_NAME`; logs in `~/.jarvis2/logs/node.*.log`). The node
dials out over the tailnet — no inbound ports on the Mac — and the hub shows `via macbook` connectors;
when the Mac sleeps they report `unavailable — Mac offline` and JARVIS falls back (SMS/Telegram instead
of iMessage). Remove with `bash scripts/uninstall-node-launchd.sh`. Stop running the old full daemon on
the Mac (and the Electron app) — the hub is now the single source of truth.

## 8. Verify

- `curl -fsS http://127.0.0.1:4321/health` on the hub → `ok`; `journalctl -u jarvis -n 50` shows
  `listening on http://0.0.0.0:4321` and no `mk2 boot failed`.
- From the iPhone/Mac: the PWA loads over `https://…ts.net`, Dashboard shows the provider ready.
- `curl -I https://jarvis-hub.<tailnet>.ts.net/` from a non-tailnet network → connection refused (serve is
  tailnet-only); `curl https://jarvis-hub.<tailnet>.ts.net/hooks/twilio/status/x -X POST` → 4xx from the
  hook (reachable), while `/api/system` through Funnel → 403.
- Connectors page: Nodes card shows `macbook` online; `send_imessage` appears with the `via macbook` badge.
- Before touching a VM, the Linux code paths can be smoke-tested on the Mac:
  `bash deploy/check-linux.sh` (boots the daemon with `JARVIS_PLATFORM_OVERRIDE=linux` on :4394 and curls
  every GET route in `docs/MK2-API.md`).

## Pure-Docker path

Any Docker host (the same VM, a NAS, …). The image is multi-stage (Node 22 builds the UI, `oven/bun:1`
runs the daemon with the `claude` CLI, ffmpeg and unzip baked in). It is **not** built on the 16 GB Mac.

```bash
git clone https://github.com/Bhacker1/jarvis /opt/jarvis && cd /opt/jarvis
sudo install -d /etc/jarvis && sudo cp deploy/env.example /etc/jarvis/env && sudo nano /etc/jarvis/env
docker compose -f deploy/docker-compose.yml up -d --build
docker compose -f deploy/docker-compose.yml logs -f
```

Data lives in the `jarvis-data` volume (`/data` = `JARVIS_DATA_DIR`); the container listens on
`127.0.0.1:4321` of the host, so `tailscale serve`/`funnel` on the host work exactly as in step 4.
Migrate with `bash scripts/migrate-to-cloud.sh --no-service --remote-dir /var/lib/docker/volumes/jarvis-data/_data user@host`
(stop the container first: `docker compose … stop`, then `start`). Health: `docker inspect --format '{{.State.Health.Status}}' jarvis`.

## Operations

| task | command |
|---|---|
| logs | `journalctl -u jarvis -f` |
| restart / stop | `sudo systemctl restart jarvis` / `sudo systemctl stop jarvis` |
| update | re-run the installer, or `cd /opt/jarvis && sudo -u jarvis git pull && sudo -u jarvis pnpm install --frozen-lockfile --filter '!@jarvis/desktop' && sudo -u jarvis pnpm --filter @jarvis/control-center build && sudo systemctl restart jarvis` |
| backup | `sudo tar czf jarvis-$(date +%F).tgz -C /var/lib/jarvis jarvis.db secret.key uploads` (stop the service first for a consistent DB) |
| rotate the UI token | `sudo rm /var/lib/jarvis/ui-token && sudo systemctl restart jarvis` (re-open the PWA) |
| provider check | `/api/agent/provider` via the UI token header |

Memory: a CAX11 has 4 GB. The daemon's memory guard (`JARVIS_MIN_FREE_BYTES`, default 1.5 GB) throttles
Claude Code jobs; Kokoro + Whisper models load lazily. Set `JARVIS_CONCURRENCY=1` in `/etc/jarvis/env` on
the smallest VMs.
