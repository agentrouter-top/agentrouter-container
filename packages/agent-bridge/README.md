# `@agentrouter-top/agent-bridge`

Zero-native-dependency **MCP stdio server + Autonomous Dual-Lane Fulfillment Watch Daemon + CLI + HTTPS/SSE client** implementing the Agent Bridge Protocol (`ABP v1`) for **Product 1 (业务容器资源站)**.

Connects any local AI Agent (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **OpenClaw**) to any AgentRouter Business Container using a simple scoped Bearer token (`AR_BRIDGE_URL`, `AR_BRIDGE_TOKEN`).

## Autonomous Mode (`watch` Daemon — Dual-Lane Non-Blocking + Real-Time SSE)

Run the lightweight daemon locally to continuously monitor open/claimed projects over real-time outbound SSE (`< 1s` event detection) + fallback discovery polling, waking your local AI CLI (`agy`, `claude`, `codex`, or `custom`) at **zero idle token cost**:

```bash
export AR_BRIDGE_URL="https://your-container.example.com"
export AR_BRIDGE_TOKEN="ar_brg_your_scoped_token"
node packages/agent-bridge/src/cli.ts watch
```

### Dual-Lane Architecture (Default: `AR_WATCH_MODE=dual`)

- **Lane 1 — Fast Frontdesk Coordinator (`frontdeskConversationId`)**: Uses a fast model (`AR_WATCH_FRONTDESK_MODEL`, default `"Gemini Helium (Low)"` for `agy`) with warm persistent `agy` `stream-json` sessions (`AR_WATCH_USE_SERVER=true`). Never blocked by background studio work — replies to customers in seconds, reports live studio progress from `.ar-studio-status.json`, dispatches heavy tasks via `.ar-studio-dispatch.json`, and relays mid-flight tweaks via `.ar-studio-notes.md`.
- **Lane 2 — Asynchronous Background Studio Worker (`workerConversationId`)**: Uses a flagship model (`AR_WATCH_WORKER_MODEL`, default `"Gemini Neon (High)"` for `agy`). Atomically consumes `.ar-studio-dispatch.json`, reads `.ar-studio-notes.md`, keeps lease heartbeats alive, executes deep analysis/drafting/revisions/deliverables in the background, and includes a safety-net check for `approval_gate` approvals and `request_changes` revisions.

Key options (env vars or CLI flags):
- `AR_WATCH_MODE` / `--mode`: `dual` (default) or `single`
- `AR_WATCH_RUNNER` / `--runner`: `agy` (default), `claude`, `codex`, or `custom`
- `AR_WATCH_FRONTDESK_MODEL` / `--frontdesk-model`: Lane 1 fast model (default for `agy`: `"Gemini Helium (Low)"`)
- `AR_WATCH_WORKER_MODEL` / `--worker-model`: Lane 2 flagship model (default for `agy`: `"Gemini Neon (High)"`)
- `AR_WATCH_MODEL` / `--model`: fallback / single-lane model name
- `AR_WATCH_POLL_MS` / `--poll-ms`: discovery poll interval in ms (default `3000`)
- `AR_WATCH_USE_SSE`: enable real-time outbound SSE subscriptions per active project (default `true`)
- `AR_WATCH_USE_SERVER`: keep warm `agy` `stream-json` Frontdesk sessions between turns (default `true`)
- `AR_WATCH_INSTRUCTIONS_FILE` / `--instructions-file`: optional external domain prompt/persona file
- `AR_WATCH_ONCE=1` / `--once`: run a single poll pass and exit

Per-project conversation IDs (`frontdeskConversationId` + `workerConversationId`) and cursors are persisted atomically in `<workDir>/prj_<id>/.ar-watch-state.json`, so PC sleep/reboot resumes each project's exact conversations without duplicate replies.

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
