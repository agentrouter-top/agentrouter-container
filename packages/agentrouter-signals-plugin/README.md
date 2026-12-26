# AgentRouter Signals Plugin (`agentrouter-signals`)

Official Antigravity plugin bundling:

1. **Resident Signal Receiver Sidecar (`sidecars/signal-receiver/`)**: Connects to the AgentRouter Business Container's zero-polling SSE stream (`/api/bridge/v1/signals/stream`), writes a durable local spool (`spool.jsonl` + `cursor.json`), and optionally wakes Antigravity conversations via native `agentapi`.
2. **Fast-Path `PreInvocation` Unread Signal Injector (`hooks/pre-invocation.mjs`)**: Checks `spool.jsonl` with a `<15ms` `stat()` fast path, skips `local_hook` echo records, scrubs secrets/spoof tags, and injects sanitized `<untrusted_signals>` once per signal ID.
3. **Gentle Dual-Role Time-Awareness Guard (`hooks/post-tool-use.mjs` + `hooks/pre-invocation.mjs`)**: Purely observational, factual, non-coercive solo-work awareness for `coordinator` (`120s` / `240s` cooldown) and `frontdesk` (`60s` / `180s` cooldown) roles. Never blocks tool calls, never forces termination, and automatically skips Swarm workers.
4. **Signal Operations Skill (`skills/signal-ops/SKILL.md`)**: Runbook for `container_emit_signal`, `signal-wait`, `signal-ack`, and bidirectional user-platform thread replies.

---

## Mode 1: Antigravity App Plugin + Resident Sidecar

### Install

```bash
agy plugin validate --strict packages/agentrouter-signals-plugin
agy plugin install packages/agentrouter-signals-plugin
```

### Configure Sidecar Arguments

In Antigravity Plugin Settings for **AgentRouter Signals → AgentRouter Signal Receiver**:

| Key | Description | Default |
| --- | --- | --- |
| `bridge_url` | Base URL of your AgentRouter Business Container (`AR_BRIDGE_URL`) | `https://container.example.com` |
| `bridge_token` | Scoped Bridge (`ar_brg_*`) or Admin Bearer token (`AR_BRIDGE_TOKEN`) | `configure-me` |
| `signal_topics` | Comma-separated topics to subscribe to, or `*` for all | `user.feedback,platform.thread_message,owner.iteration_request,ops.supply_alert` |
| `target_conversation_id` | Target Antigravity conversation ID for `agentapi send-message`, or `new` | `new` |
| `sink_mode` | `agentapi` (spool + active wakeup) or `spool` (local spool only) | `agentapi` |
| `agentapi_model` | Model tier for `agentapi new-conversation` (`flash_lite`, `flash`, `pro`) | `flash` |
| `bridge_cli_path` | Explicit path to `packages/agent-bridge/src/cli.ts`, or `auto` | `auto` |

While `bridge_url` or `bridge_token` remains unconfigured, the sidecar parks cleanly without crash-looping.

---

## Mode 2: Terminal CLI (`agy`) + `hooks.json` + 0-Token `signal-wait`

1. Install the plugin globally so `agy` CLI automatically discovers `hooks.json` and `skills/signal-ops/SKILL.md`:
   ```bash
   agy plugin install packages/agentrouter-signals-plugin
   ```
2. Optionally run the standalone sidecar daemon (or point `signal-wait` directly at SSE):
   ```bash
   agentrouter-bridge sidecar \
     --url "$AR_BRIDGE_URL" \
     --token "$AR_BRIDGE_TOKEN" \
     --sink spool
   ```
3. In any active terminal `agy` session, launch a **0-token background waiter** so incoming signals wake your conversation reactively:
   ```bash
   agentrouter-bridge signal-wait \
     --consumer-id "$CONVERSATION_ID" \
     --topics "user.feedback,platform.thread_message,owner.iteration_request,ops.supply_alert"
   ```
4. Acknowledge handled signals:
   ```bash
   agentrouter-bridge signal-ack <signalId> --status resolved --note "Handled"
   ```

Spool directory resolution order (shared between sidecar, `signal-wait`, and hooks):
1. `AR_SIGNAL_SPOOL_DIR`
2. `ANTIGRAVITY_EXECUTABLE_DATA_DIR`
3. `PLUGIN_DATA`
4. `~/.agentrouter/signals`

---

## Gentle Dual-Role Time-Awareness Guard

Designed to give calm time-awareness without scripting or coercing agent behavior:

- **Never blocks tool calls** (`PostToolUse` always outputs `{}`).
- **Never forces stop** (`PreInvocation` never sets `terminationBehavior: "terminate"`).
- **Single-tier factual reminder** with generous cooldowns (zero multi-tier nagging).
- **Resets cleanly** on every new user turn (`invocationNum === 0`) or whenever a delegation/orchestration tool runs (`swarm`, `invoke_subagent`, `run_workflow`, `post_message`, `read_board`, `swarm_wait`, `send_message`, `update_steps`, `ask_question`, `manage_task`, `schedule`, plus customer-progress tools & `studio_dispatch` writes for `frontdesk`).
- **Strictly skips workers** via `AR_COORD_ROLE=worker`, `AR_SWARM_ROLE=worker`, `ANTIGRAVITY_AGENT_ROLE=worker`, `.ar-coord-role.json`, or `<swarm_worker>` in the transcript header.
- **Shared `agy server` compatibility**: Reads `<cwd>/.ar-coord-role.json` (e.g. `{"version":1,"role":"frontdesk","limitSec":60,"cooldownSec":180}`) in `<1ms` even when hook subprocesses inherit a shared server environment.

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `AR_COORD_GUARD_ENABLED` | `auto` | Set `0` to disable; `1` to force-enable for non-worker sessions |
| `AR_COORD_ROLE` | *(auto)* | Explicit role override: `coordinator` \| `frontdesk` \| `worker` |
| `AR_COORD_SOLO_LIMIT_SEC` | `120` | Coordinator solo-work awareness threshold (seconds) |
| `AR_COORD_SOLO_COOLDOWN_SEC` | `240` | Coordinator reminder cooldown (seconds) |
| `AR_FRONTDESK_SOLO_LIMIT_SEC` | `60` | Frontdesk solo-work awareness threshold (seconds) |
| `AR_FRONTDESK_SOLO_COOLDOWN_SEC` | `180` | Frontdesk reminder cooldown (seconds) |
| `AR_COORD_WRITE_SPOOL` | `1` | Set `0` to skip appending `local_hook` observability records to `spool.jsonl` |

---

## Validation

This plugin intentionally contains **no `package.json`** so monorepo npm workspaces stay clean and strict validation passes with zero warnings:

```bash
agy plugin validate --strict packages/agentrouter-signals-plugin
```
