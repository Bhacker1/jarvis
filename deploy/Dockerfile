# syntax=docker/dockerfile:1.7
# JARVIS hub image (docs/CLOUD-SPEC.md "Deployment kit").
#   docker build -f deploy/Dockerfile -t jarvis .          (context = repo root)
# Stage 1 builds the Control Center (Next.js static export) with Node 22 + pnpm;
# stage 2 is oven/bun:1 with production deps, the built UI, ffmpeg/unzip, Node (for the
# `claude` CLI) and @anthropic-ai/claude-code so the subscription provider works headless
# with CLAUDE_CODE_OAUTH_TOKEN. Runtime data lives in the /data volume (JARVIS_DATA_DIR).

ARG PNPM_VERSION=10.33.2

# ---------------------------------------------------------------- stage 1: UI build
FROM node:22-bookworm-slim AS ui
ARG PNPM_VERSION
ENV CI=1 NEXT_TELEMETRY_DISABLED=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    NODE_OPTIONS=--max-old-space-size=2048
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates git python3 make g++ \
 && rm -rf /var/lib/apt/lists/* \
 && corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate
WORKDIR /app
# Manifests first so the dependency layer caches across source changes.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/daemon/package.json apps/daemon/
COPY apps/control-center/package.json apps/control-center/
COPY apps/desktop/package.json apps/desktop/
COPY packages/core/package.json packages/core/
COPY packages/connectors/package.json packages/connectors/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --filter '!@jarvis/desktop'
COPY apps/control-center apps/control-center
COPY packages packages
RUN pnpm --filter @jarvis/control-center build

# ---------------------------------------------------------------- stage 2: runtime
FROM oven/bun:1 AS runtime
ARG PNPM_VERSION
ENV NODE_ENV=production CI=1 ELECTRON_SKIP_BINARY_DOWNLOAD=1 \
    JARVIS_HOST=0.0.0.0 JARVIS_PORT=4321 JARVIS_DATA_DIR=/data \
    HOME=/home/bun PATH=/usr/local/bin:/usr/bin:/bin
RUN apt-get update && apt-get install -y --no-install-recommends \
      ca-certificates curl git ffmpeg unzip rsync openssh-client tini \
 && rm -rf /var/lib/apt/lists/*
# Node (for the claude CLI + pnpm) copied from the build stage — no second toolchain download.
COPY --from=ui /usr/local/bin/node /usr/local/bin/node
COPY --from=ui /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -sf /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
 && ln -sf /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
 && ln -sf /usr/local/lib/node_modules/corepack/dist/corepack.js /usr/local/bin/corepack \
 && corepack enable && corepack prepare "pnpm@${PNPM_VERSION}" --activate \
 && npm install -g @anthropic-ai/claude-code \
 && npm cache clean --force
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc tsconfig.base.json ./
COPY apps/daemon/package.json apps/daemon/
COPY apps/control-center/package.json apps/control-center/
COPY apps/desktop/package.json apps/desktop/
COPY packages/core/package.json packages/core/
COPY packages/connectors/package.json packages/connectors/
COPY packages/shared/package.json packages/shared/
RUN pnpm install --frozen-lockfile --prod --filter '!@jarvis/desktop' --filter '!@jarvis/control-center' \
 && pnpm store prune || true
COPY apps/daemon apps/daemon
COPY packages packages
COPY --from=ui /app/apps/control-center/out apps/control-center/out
RUN mkdir -p /data && chown -R bun:bun /data /app
USER bun
VOLUME ["/data"]
EXPOSE 4321
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${JARVIS_PORT:-4321}/health" || exit 1
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["bun", "run", "apps/daemon/src/index.ts"]
