# Standalone hardened Linux/Docker sandbox execution daemon (sandboxd).
# Designed for Linux k3s / Hetzner execution nodes.
# Build from repository root:
#   docker build -f apps/sandbox-runner/Dockerfile -t agentrouter-sandboxd:latest .
FROM node:24-alpine AS runtime
WORKDIR /app

# Install only the minimal Docker CLI client (talks to host/sidecar Docker socket; no daemon)
# and wget for container healthchecks.
RUN apk add --no-cache docker-cli ca-certificates

ENV NODE_ENV=production \
    SANDBOXD_HOST=0.0.0.0 \
    SANDBOXD_PORT=8090 \
    SANDBOXD_BACKEND=docker \
    SANDBOXD_SANDBOX_ROOT=/var/lib/ar-sandbox/workspaces \
    SANDBOXD_DOCKER_IMAGE=agentrouter-sandbox-base:latest \
    SANDBOXD_MEMORY_LIMIT=2g \
    SANDBOXD_CPU_LIMIT=2 \
    SANDBOXD_PIDS_LIMIT=128 \
    SANDBOXD_MAX_CONCURRENT=16 \
    SANDBOXD_DEFAULT_TIMEOUT_SEC=120 \
    SANDBOXD_MAX_TIMEOUT_SEC=600

RUN addgroup -g 10001 -S sandboxd \
 && adduser -u 10001 -S -G sandboxd sandboxd \
 && mkdir -p /var/lib/ar-sandbox/workspaces /app/apps/sandbox-runner \
 && chown -R sandboxd:sandboxd /var/lib/ar-sandbox /app

COPY --chown=sandboxd:sandboxd apps/sandbox-runner/package.json ./apps/sandbox-runner/package.json
COPY --chown=sandboxd:sandboxd apps/sandbox-runner/src ./apps/sandbox-runner/src

USER sandboxd
EXPOSE 8090

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -qO- http://127.0.0.1:8090/healthz >/dev/null || exit 1

CMD ["node", "apps/sandbox-runner/src/cli.ts"]
