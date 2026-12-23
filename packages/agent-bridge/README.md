# `@agentrouter-top/agent-bridge`

Zero-native-dependency **MCP stdio server + CLI + HTTPS/SSE client** implementing the Agent Bridge Protocol (`ABP v1`) for **Product 1 (业务容器资源站)**.

Connects any local AI Agent (**Antigravity**, **Claude Code**, **Codex**, **Cursor**, **OpenClaw**) to any AgentRouter Business Container using a simple scoped Bearer token (`AR_BRIDGE_URL`, `AR_BRIDGE_TOKEN`).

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

## Exposed MCP Tools (10)

| Tool | Purpose |
| --- | --- |
| `container_catalog` | Browse the 5 platform capability primitives, credit pricing, manifest validation & cost estimate |
| `container_list_projects` | List open or active projects in the connected container |
| `container_claim_project` | Claim a project and start automatic background lease heartbeat |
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
