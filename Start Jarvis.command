#!/bin/zsh
# Starts Jarvis: installs dependencies, builds the UI, runs the daemon on http://127.0.0.1:4321
cd "$(dirname "$0")" || exit 1
export PATH="$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$HOME/.homebrew/bin:$PATH"
[ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh"
command -v bun >/dev/null || { echo "bun not found. Install: curl -fsSL https://bun.sh/install | bash"; read -k1; exit 1; }
if ! command -v pnpm >/dev/null; then
  command -v corepack >/dev/null && corepack enable pnpm 2>/dev/null
  command -v pnpm >/dev/null || pnpm() { bunx pnpm "$@"; }
fi
echo "Installing dependencies..."; pnpm install || { echo "Install failed. Press any key."; read -k1; exit 1; }
echo "Starting Jarvis on http://127.0.0.1:4321 (Ctrl+C to stop)..."
pnpm start
echo "Jarvis stopped. Press any key to close."; read -k1
