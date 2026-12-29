# Production-grade Business Container Runtime image (Node 24.22.0 Alpine, digest-pinned).
# Build from repository root:
#   docker build -f apps/container-runtime/Dockerfile -t agentrouter-container-runtime:latest .
FROM node:24.22.0-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/container-protocol/package.json ./packages/container-protocol/
COPY packages/agent-bridge/package.json ./packages/agent-bridge/
COPY apps/container-runtime/package.json ./apps/container-runtime/

RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --ignore-scripts \
      --workspace packages/container-protocol \
      --workspace apps/container-runtime

FROM node:24.22.0-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS web-build
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/container-protocol/package.json ./packages/container-protocol/
COPY packages/agent-bridge/package.json ./packages/agent-bridge/
COPY apps/container-runtime/package.json ./apps/container-runtime/

RUN --mount=type=cache,target=/root/.npm \
    npm ci --no-audit --no-fund --ignore-scripts \
      --workspace apps/container-runtime

COPY apps/container-runtime/scripts/build-web-bundle.mjs ./apps/container-runtime/scripts/build-web-bundle.mjs
COPY apps/container-runtime/web ./apps/container-runtime/web

RUN npm run build:web --workspace apps/container-runtime

FROM node:24.22.0-alpine@sha256:44fce696f38ba8c987c4db89954051000bbd05ffd8d8659ba15ed4a8602e937f AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STORAGE_DIR=/data/sandbox \
    NODE_OPTIONS="--dns-result-order=ipv4first --no-network-family-autoselection"

# Install tini for proper PID 1 signal forwarding (SIGTERM/SIGINT) and zombie reaping.
RUN apk add --no-cache tini \
 && mkdir -p /data/sandbox \
 && chown -R node:node /data/sandbox /app

COPY --from=deps --chown=node:node /app/package.json ./package.json
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node packages/container-protocol/package.json ./packages/container-protocol/package.json
COPY --chown=node:node packages/container-protocol/src ./packages/container-protocol/src
COPY --chown=node:node apps/container-runtime/package.json ./apps/container-runtime/package.json
COPY --chown=node:node apps/container-runtime/server ./apps/container-runtime/server

# Ship only runtime-served web assets and server-imported isomorphic sheet modules;
# raw app/feature/module/kit/view JS sources are already bundled into web/.dist/.
COPY --chown=node:node apps/container-runtime/web/index.html \
     apps/container-runtime/web/changelog.html \
     apps/container-runtime/web/styles.css \
     apps/container-runtime/web/sheet-canvas.css \
     ./apps/container-runtime/web/
COPY --chown=node:node apps/container-runtime/web/styles ./apps/container-runtime/web/styles
COPY --chown=node:node apps/container-runtime/web/assets ./apps/container-runtime/web/assets
COPY --chown=node:node apps/container-runtime/web/vendor ./apps/container-runtime/web/vendor
COPY --chown=node:node apps/container-runtime/web/features/v5-changelog/index.js \
     ./apps/container-runtime/web/features/v5-changelog/index.js
COPY --chown=node:node apps/container-runtime/web/features/v5-meetings/pcm-ring-worklet.js \
     ./apps/container-runtime/web/features/v5-meetings/pcm-ring-worklet.js
COPY --chown=node:node apps/container-runtime/web/modules/sheet-ooxml.js \
     apps/container-runtime/web/modules/sheet-reconcile.js \
     ./apps/container-runtime/web/modules/
COPY --chown=node:node apps/container-runtime/web/modules/sheet-ooxml \
     ./apps/container-runtime/web/modules/sheet-ooxml
COPY --chown=node:node apps/container-runtime/web/modules/sheet-reconcile \
     ./apps/container-runtime/web/modules/sheet-reconcile
COPY --from=web-build --chown=node:node /app/apps/container-runtime/web/.dist ./apps/container-runtime/web/.dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--"]
CMD ["node", "apps/container-runtime/server/index.ts"]
