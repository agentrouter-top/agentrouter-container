# AgentRouter Business Container

Open, domain-agnostic **AI-Native Business Container** stack implementing the **Agent Bridge Protocol (`ABP v1`)**, a zero-native-dependency local **MCP stdio bridge**, and a persistent **Generic Container Runtime** (`PostgreSQL` + local sandbox storage + declarative UI).

## Packages

| Workspace | Package | Purpose |
| --- | --- | --- |
| `packages/container-protocol` | `@agentrouter-top/container-protocol` | TypeScript + Zod v4 schemas for capability catalog, declarative container definitions (`recipes`), 5 interactive cards, monotonic event stream, sandbox/vault/credit ledger models, and `ABP v1` contracts |
| `packages/agent-bridge` | `@agentrouter-top/agent-bridge` | Lightweight MCP stdio server, CLI, HTTPS+SSE client, heartbeat manager, and local sandbox synchronizer connecting any local AI Agent (Antigravity, Claude Code, Codex, Cursor, OpenClaw) to a Business Container |
| `apps/container-runtime` | `@agentrouter-top/container-runtime` | Generic persistent Business Container HTTP/SSE server (Node 24 + PostgreSQL + local volume + declarative thin Web UI) and production `Dockerfile` |

## Quick Start

Requires Node.js `>=24.0.0` (pinned in `.node-version`).

```bash
npm install
npm run check --workspace apps/container-runtime
```

## Container Image

Published to GitHub Container Registry:

```bash
docker pull ghcr.io/agentrouter-top/agentrouter-container:dev
```

## License

MIT
