# `@agentrouter-top/im-terminal-mcp`

Generic, zero-runtime-dependency Matrix Client-Server API v3 terminal MCP server for Node 24+.

## Architecture

- `src/identity.ts`: Explicit terminal credential loading (`IM_TERMINAL_ENV_FILE` or `IM_HOMESERVER` + `IM_ACCESS_TOKEN_FILE` / `IM_ACCESS_TOKEN` + `IM_STATE_FILE`). Never falls back to implicit global credentials.
- `src/matrix-client.ts`: Native `fetch` HTTP client for standard Matrix Client-Server API v3.
- `src/cursor-store.ts`: Atomic persistence of per-`(user_id, device_id)` `/sync` `next_batch` cursors and per-`user_id` handled event IDs.
- `src/sync-engine.ts`: Long-polling `/sync` loop with automatic `timeline.limited` offline gap backfill via `/rooms/{roomId}/messages` before advancing `next_batch`.
- `src/wakeup-gate.ts`: Separates 0-token background sync reception from actionable wake-up decisions to prevent self-echo and multi-agent echo storms.
- `src/sanitize.ts`: Secret redaction and untrusted external event tag sanitization.
- `src/runtime.ts`: Terminal runtime wiring identity, MatrixClient, CursorStore, and SyncEngine.
- `src/tools.ts`: Six orthogonal MCP tools (`im_whoami`, `im_rooms`, `im_read`, `im_send`, `im_room_manage`, `im_wait`).
- `src/mcp-server.ts` & `src/cli.ts`: Lightweight NDJSON JSON-RPC 2.0 MCP stdio server and CLI entrypoint.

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

Optional wake-up gate configuration:

- `IM_SUBSCRIBE_TYPES`: Comma-separated alert event types that wake this terminal (default: `top.agentrouter.alert`).
- `IM_TASK_TYPES`: Comma-separated structured task event types (default: `top.agentrouter.task`).
- `IM_RESULT_TYPES`: Comma-separated result event types that never re-trigger wake-up (default: `top.agentrouter.result`).
- `IM_TASK_SENDERS`: Optional comma-separated allowlist of Matrix user IDs permitted to dispatch structured tasks.

## Running

```bash
node packages/im-terminal-mcp/src/cli.ts
```
