# `@agentrouter-top/agent-bridge`

Zero-native-dependency **MCP stdio server + Autonomous Fulfillment Watch Daemon + CLI + HTTPS/SSE client** implementing the Agent Bridge Protocol (`ABP v1`) for **Product 1 (业务容器资源站)**.

Connects any local AI Agent (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **OpenClaw**) to any AgentRouter Business Container using a simple scoped Bearer token (`AR_BRIDGE_URL`, `AR_BRIDGE_TOKEN`).

## Autonomous Mode (`watch` Daemon — Zero Idle Token Cost)

Run the lightweight daemon locally to continuously monitor open/claimed projects and wake your local AI CLI (`agy`, `claude`, `codex`, or `custom`) **only** when a new project arrives or a customer replies:

```bash
export AR_BRIDGE_URL="https://your-container.example.com"
export AR_BRIDGE_TOKEN="ar_brg_your_scoped_token"
node packages/agent-bridge/src/cli.ts watch
```

Key options (env vars or CLI flags):
- `AR_WATCH_RUNNER` / `--runner`: `agy` (default), `claude`, `codex`, or `custom`
- `AR_WATCH_MODEL` / `--model`: optional model name passed to the runner
- `AR_WATCH_POLL_MS` / `--poll-ms`: poll interval in ms (default `5000`)
- `AR_WATCH_INSTRUCTIONS_FILE` / `--instructions-file`: optional external domain prompt/persona file
- `AR_WATCH_ONCE=1` / `--once`: run a single poll pass and exit

Per-project session IDs and cursors are persisted atomically in `<workDir>/prj_<id>/.ar-watch-state.json`, so PC sleep/reboot resumes each project's exact AI conversation without duplicate replies.

## Quick MCP Configuration

```json
{
  "mcpServers": {
    "agentrouter-container": {
      "command": "node",
      "args": ["packages/agent-bridge/src/cli.ts"],
      "env": {
        "AR_BRIDGE_URL": "https://your-container.example.com",
        "AR_BRIDGE_TOKEN": "ar_brg_your_scoped_token",
        "AR_AGENT_ID": "local-agent-01",
        "AR_WORK_DIR": "./ar-work"
      }
    }
  }
}
```

## Exposed MCP Tools (11)

| Tool | Purpose |
| --- | --- |
| `container_catalog` | Browse the 5 platform capability primitives, credit pricing, manifest validation & cost estimate |
| `container_list_projects` | List open or active projects in the connected container |
| `container_claim_project` | Claim a project and start automatic background lease heartbeat |
| `container_release_project` | Release an active project lease so another Platform or Local AI Agent can take over |
| `container_sync_sandbox` | Download project input files + mounted Customer Vault into isolated `./ar-work/prj_<id>/` with safe filename sanitization & SHA-256 verification |
| `container_get_events` | Catch up on ordered project timeline events using locally persisted `afterSeq` cursor |
| `container_wait_reply` | Wait for customer reply / `card_response` over SSE with automatic cursor catch-up fallback |
| `container_post_message` | Post proactive `text` or `milestone` timeline updates |
| `container_post_card` | Post any of the 5 structured interactive cards (`analysis_report`, `clarification_form`, `approval_gate`, `deliverable_bundle`, `vault_proposal`) |
| `container_publish_deliverables` | Upload local deliverable files and atomically publish `deliverable_bundle` (+ settle credit hold) |
| `container_propose_vault` | Propose extracted reusable assets (`vault_proposal`) for customer 1-click Vault commit |

## Reference In-Memory Runtime & E2E Harness

`@agentrouter-top/agent-bridge/mock-server` exports `InMemoryContainerServer` (HTTP + real SSE + `X-Subject` tenant isolation + atomic credit ledger + Vault commits) for local demos and E2E testing.

## Checks

```bash
npm run check --workspace packages/agent-bridge
```
