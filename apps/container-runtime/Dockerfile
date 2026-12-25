# Production-grade Business Container Runtime image (Node 24 Alpine).
# Build from repository root:
#   docker build -f apps/container-runtime/Dockerfile -t agentrouter-container-runtime:latest .
FROM node:24-alpine AS deps
WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/container-protocol/package.json ./packages/container-protocol/
COPY packages/agent-bridge/package.json ./packages/agent-bridge/
COPY apps/container-runtime/package.json ./apps/container-runtime/

RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --no-audit --no-fund --ignore-scripts \
      --workspace packages/container-protocol \
      --workspace apps/container-runtime

FROM node:24-alpine AS web-build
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

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STORAGE_DIR=/data/sandbox

RUN mkdir -p /data/sandbox && chown -R node:node /data/sandbox /app

COPY --from=deps --chown=node:node /app/package.json ./package.json
COPY --from=deps --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node packages/container-protocol ./packages/container-protocol
COPY --chown=node:node apps/container-runtime/package.json ./apps/container-runtime/package.json
COPY --chown=node:node apps/container-runtime/server ./apps/container-runtime/server
COPY --chown=node:node apps/container-runtime/web ./apps/container-runtime/web
COPY --from=web-build --chown=node:node /app/apps/container-runtime/web/.dist ./apps/container-runtime/web/.dist

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health >/dev/null || exit 1

CMD ["node", "apps/container-runtime/server/index.ts"]
