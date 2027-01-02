# `@agentrouter-top/im-terminal-mcp`

Generic, zero-runtime-dependency Matrix Client-Server API v3 terminal MCP server and unified signal-watcher CLI for Node 24+.

## Architecture

- `src/identity.ts`: Explicit terminal credential & optional topology loading (`IM_TERMINAL_ENV_FILE` or `IM_HOMESERVER` + `IM_ACCESS_TOKEN_FILE` / `IM_ACCESS_TOKEN` + `IM_STATE_FILE`). Never falls back to implicit global credentials.
- `src/matrix-client.ts`: Native `fetch` HTTP client for Matrix Client-Server API v3 and v1.11 authenticated media download (`/_matrix/client/v1/media/download/:server/:mediaId` with v3 fallback on 404/405 and 20 MiB cap).
- `src/media-inbox.ts`: Strict `mxc://` validation, MIME/magic-byte extension detection, path-traversal guard, and atomic writes into `IM_MEDIA_DIR`.
- `src/watcher-lock.ts`: Single-instance `.lock` + `fs.watch` + poll preemption supporting `--takeover` and clean `{"status":"superseded"}` handoff.
- `src/cursor-store.ts`: Atomic persistence of per-`(user_id, device_id)` `/sync` `next_batch` cursors, bounded 500-entry `handledByUser` ring buffer, and lossless auto-migration of legacy `coordinator-watch-cursor.json`.
- `src/sync-engine.ts`: Long-polling `/sync` loop with automatic `timeline.limited` offline gap backfill via `/rooms/{roomId}/messages` before advancing `next_batch`, plus media attachment enrichment.
- `src/wakeup-gate.ts`: Unified anti-echo-storm wake-up gate with configurable alert filters (`ignoreRecoveredAlerts`, `ignoreDevAlerts`, `wakingAlertSeverities`) shared identically by MCP and CLI modes.
- `src/sanitize.ts`: Secret redaction and untrusted external event tag sanitization.
- `src/runtime.ts`: Terminal runtime implementing Pre-send Freshness Guard, Queued Multi-Message Reply (per-segment freshness checks with mid-queue interruption), `watchSignals`, `checkUnread`, and `reply`.
- `src/tools.ts`: Six orthogonal MCP tools (`im_whoami`, `im_rooms`, `im_read`, `im_send`, `im_room_manage`, `im_wait`).
- `src/mcp-server.ts` & `src/cli.ts`: Lightweight NDJSON JSON-RPC 2.0 MCP stdio server and unified CLI (`mcp`, `watch`, `check-unread`, `reply`).

## Configuration

Set either an explicit terminal env file or explicit environment variables:

```bash
# Option A: explicit env file
IM_TERMINAL_ENV_FILE=/path/to/terminal.env
IM_STATE_FILE=/path/to/terminal-state.json

# Option B: direct env vars
IM_HOMESERVER=https://matrix.example.com
IM_ACCESS_TOKEN_FILE=/path/to/access.token
IM_STATE_FILE=/path/to/terminal-state.json
```

Optional capabilities & wake-up gate configuration:

- `IM_MEDIA_DIR`: Directory for auto-downloaded `mxc://` media attachments (`mediaPath`/`mimetype`).
- `IM_LOCK_FILE`: Single-instance watcher `.lock` file for `watch [--takeover]`.
- `IM_TOPOLOGY_FILE`: Optional room topology JSON for shortcuts (`dm`, `supply`, `feedback`, `infra`).
- `IM_SUBSCRIBE_TYPES`: Comma-separated alert event types that wake this terminal (default: `top.agentrouter.alert`).
- `IM_TASK_TYPES`: Comma-separated structured task event types (default: `top.agentrouter.task`).
- `IM_RESULT_TYPES`: Comma-separated result event types that never re-trigger wake-up (default: `top.agentrouter.result`).
- `IM_TASK_SENDERS`: Optional comma-separated allowlist of Matrix user IDs permitted to dispatch structured tasks.
- `IM_IGNORE_RECOVERED_ALERTS`: Suppress `state="recovered"` alerts (default: `true`).
- `IM_IGNORE_DEV_ALERTS`: Suppress `env="dev"` alerts (default: `true`).
- `IM_WAKING_ALERT_SEVERITIES`: Allowed alert severities (default: `CRITICAL,HIGH`; `*` or empty allows all).

## Running

```bash
# Default: stdio MCP server (6 orthogonal tools)
node packages/im-terminal-mcp/src/cli.ts

# Zero-token single-shot signal watcher with takeover lock
node packages/im-terminal-mcp/src/cli.ts watch --takeover --env-file ... --state-file ... --lock-file ... --media-dir ...

# One-shot unread drain (or read-only --peek)
node packages/im-terminal-mcp/src/cli.ts check-unread [--peek] --env-file ... --state-file ...

# Reply with Pre-send Freshness Guard and optional queued multi-message segments
node packages/im-terminal-mcp/src/cli.ts reply --room dm --expect-latest '$evtId' --body "First part" --body "Second part" --segment-delay-ms 800
```
