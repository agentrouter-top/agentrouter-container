# Dual-PC Active-Active Watch & Hardened `sandboxd` Operations Guide

This guide explains how to run **two (or more) always-on Account Host PCs** in active-active load-balanced mode against a single AgentRouter Business Container runtime, and how to opt into hardened command isolation via **`sandboxd`**.

---

## 1. Architecture Overview

| Layer | Component | Responsibility |
| --- | --- | --- |
| **Control Plane** (`apps/container-runtime`) | `watch_workers` + `project_watch_leases` (PR #134) | Tracks live worker heartbeats, concurrency, quota headroom, monotonic `lease_epoch`, `X-Lease-Epoch` fencing, and quota-aware claim routing. |
| **Watch Client** (`packages/agent-bridge`) | `WatchLeaseManager` + `WorkerQuotaProbe` | Registers each PC on startup, sends periodic heartbeats with live active project counts + quota headroom, claims/renews/releases/steals leases, propagates `X-Lease-Epoch`, and steps down cleanly on `409 stale_lease_epoch`. |
| **Execution Isolation** (`apps/sandbox-runner`) | `sandboxd` + `SandboxdClient` (PR #132 + PR 2B) | Optional hardened HTTP / Unix-socket execution daemon (`docker` or `local` backend) enforcing fail-closed HS256 `AR-SBX` single-use scoped tokens, workspace path/symlink confinement, env scrubbing, and `networkMode=none` by default. |

### How Active-Active Routing & Failover Work

1. **Startup Registration & Heartbeats**: Each PC registers itself on startup via `POST /api/bridge/v1/workers/heartbeat` with a distinct stable `workerId` (`pc-a`, `pc-b`), `machineLabel`, `workerTier`, concurrency capacity, and live quota headroom. Heartbeats repeat every 15s (configurable via `AR_WATCH_WORKER_HEARTBEAT_MS`).
2. **Quota-Aware Spread**: When a worker's quota headroom drops below `AR_MIN_CLAIM_HEADROOM_PCT` (default `10%`) or it hits upstream HTTP `429` (`cooldown`), the server yields new claims (`409 worker_low_headroom`) to any healthier peer whose headroom is at least `+15%` higher, while preventing starvation if all workers are low.
3. **Monotonic Lease Fencing (`X-Lease-Epoch`)**:
   - Every new claim or failover bumps `lease_epoch` monotonically on the server.
   - Watch attaches `X-Lease-Epoch` and `X-Worker-Id` to all fenced bridge mutations (`post_message`, `post_card`, `publish_deliverables`, `propose_vault`, `writeSpaceFileText`, `heartbeat`, `release`, etc.) and synchronizes the active epoch to `<sandboxDir>/.ar-lease-context.json` so child MCP bridge calls (including warm sessions) always send the latest epoch.
   - If a partitioned/sleeping PC wakes up and sends a stale epoch, the server rejects the write with `409 stale_lease_epoch`. Watch immediately aborts the local zombie run, stops heartbeats, clears local lease context, and steps down **without duplicate writes or retry crash loops**.
4. **Dead-Worker Lease Steal Failover**:
   - On graceful drain/shutdown (`watch --drain` or `SIGTERM`), a PC releases idle leases immediately (`clearAffinity: true`) so the peer PC takes over in `< 1s`.
   - On hard crash or power loss, once `lease_expires_at` passes, the healthy peer automatically detects the expired lease (`watch_lease_steal_candidate`), steals the project with `lease_epoch + 1` (`watch_lease_stolen`), hydrates L2 Cloud Handoff Memory (`/handoff-context`), and resumes customer turns seamlessly.

---

## 2. Running Two Always-On PCs in Active-Active Mode

Both PCs connect to the same `AR_BRIDGE_URL` with the same scoped `AR_BRIDGE_TOKEN`, but **MUST use distinct `AGENTROUTER_WORKER_ID` (or `AR_WATCH_WORKER_ID`) values** and separate local `AR_WORK_DIR` paths.

### PC-A (Primary Office Workstation)

```bash
export AR_BRIDGE_URL="https://container.example.com"
export AR_BRIDGE_TOKEN="<scoped-bridge-token>"
export AR_AGENT_ID="agentrouter-fulfillment"

# Distinct stable worker identity & operator telemetry
export AGENTROUTER_WORKER_ID="pc-a-office"
export AGENTROUTER_WORKER_LABEL="Office-PC-A"
export AGENTROUTER_WORKER_TIER="primary"

# Capacity & lease tuning
export AR_WORK_DIR="/srv/ar-work-pca"
export AR_WATCH_LEASE_TTL=90
export AR_WATCH_WORKER_HEARTBEAT_MS=15000
export AR_WATCH_MAX_CONCURRENT=3
export AR_WATCH_MAX_CONCURRENT_WORKERS=4

node packages/agent-bridge/src/cli.ts watch
```

### PC-B (Secondary Always-On Workstation)

```bash
export AR_BRIDGE_URL="https://container.example.com"
export AR_BRIDGE_TOKEN="<scoped-bridge-token>"
export AR_AGENT_ID="agentrouter-fulfillment"

# Distinct stable worker identity & operator telemetry
export AGENTROUTER_WORKER_ID="pc-b-studio"
export AGENTROUTER_WORKER_LABEL="Studio-PC-B"
export AGENTROUTER_WORKER_TIER="secondary"

# Capacity & lease tuning
export AR_WORK_DIR="/srv/ar-work-pcb"
export AR_WATCH_LEASE_TTL=90
export AR_WATCH_WORKER_HEARTBEAT_MS=15000
export AR_WATCH_MAX_CONCURRENT=3
export AR_WATCH_MAX_CONCURRENT_WORKERS=4

node packages/agent-bridge/src/cli.ts watch
```

> **Windows PowerShell note**: Set variables with `$env:AGENTROUTER_WORKER_ID = "pc-a-office"` and use `D:\ar-work-pca` for `AR_WORK_DIR`.

### Quota Telemetry Configuration

`WorkerQuotaProbe` resolves quota headroom in strict priority order:

1. **Reactive `429` circuit breaker** (highest priority: sets `status=cooldown`, `quotaHeadroomPct=0` for `Retry-After` or 10 minutes).
2. **Explicit override** via `AGENTROUTER_WORKER_QUOTA_PCT` (or `AR_WATCH_QUOTA_PCT`, integer `0..100`) — ideal for manually steering traffic between PC-A and PC-B (e.g. set PC-A to `100` and PC-B to `40`, or drop a draining PC to `5`).
3. **Pluggable local probe command** via `AGENTROUTER_WORKER_QUOTA_PROBE_CMD` (or `--quota-probe-cmd`) — any script printing JSON (`{"remainingPct": 72}`) or plain text (`Remaining: 72%` or `72`).
4. **Built-in `agy usage --json` CLI probe** (refreshed every `AR_WATCH_QUOTA_PROBE_MS`, default `60000ms`, fail-open).
5. **Rolling 5-hour token burn estimator** (`soft_5h`, budget via `AR_WATCH_SOFT_5H_TOKEN_BUDGET`).

### Recommended Server Env Tuning (Container Runtime)

| Variable | Default | Purpose |
| --- | --- | --- |
| `AR_STRICT_LEASE_FENCING` | `false` | Set to `true` once all Watch PCs are upgraded to reject mutating writes missing `X-Lease-Epoch`. |
| `AR_MIN_CLAIM_HEADROOM_PCT` | `10` | Below this headroom %, a worker yields claims to a healthier peer. |
| `AR_QUOTA_YIELD_DELTA_PCT` | `15` | Minimum headroom advantage required for a peer to take yielded claims. |
| `AR_AFFINITY_MIN_HEADROOM_PCT` | `15` | Below this headroom %, soft-affinity grace drops to `0ms` for instant failover. |

---

## 3. Enabling Hardened `sandboxd` Execution (Opt-In)

`sandboxd` is **OFF by default** (`AGENTROUTER_SANDBOXD_ENABLED=0`) for 100% backwards compatibility.

### Step 1: Start `sandboxd` on Each Host PC

Generate a strong shared secret (minimum 16 bytes; 32+ random bytes recommended):

```bash
export SANDBOXD_TOKEN_SECRET="$(openssl rand -hex 32)"
export SANDBOXD_SANDBOX_ROOT="/srv/ar-work-pca"
export SANDBOXD_HOST="127.0.0.1"
export SANDBOXD_PORT=8090
# Use "docker" in hardened production (requires Docker image agentrouter-sandbox-base:latest),
# or "local" for non-Docker development testing.
export SANDBOXD_BACKEND="docker"

node apps/sandbox-runner/src/cli.ts
```

Verify daemon health:

```bash
curl -s http://127.0.0.1:8090/healthz
# {"ok":true,"service":"sandboxd","backend":"docker","activeExecs":0,"maxConcurrentExecs":16,...}
```

### Step 2: Wire Watch to `sandboxd`

#### Mode A — Safe Fallback (Recommended for Initial Rollout)

Dispatches executions to `sandboxd` when healthy; if `sandboxd` is temporarily unreachable, logs `sandboxd_fallback_local` and safely falls back to local Watch execution:

```bash
export AGENTROUTER_SANDBOXD_ENABLED=1
export AGENTROUTER_SANDBOXD_STRICT=0
export AGENTROUTER_SANDBOXD_ENDPOINT="http://127.0.0.1:8090"
export AGENTROUTER_SANDBOXD_TOKEN_SECRET="$SANDBOXD_TOKEN_SECRET"
export AGENTROUTER_SANDBOXD_SANDBOX_ROOT="/srv/ar-work-pca"
export AGENTROUTER_SANDBOXD_NETWORK_MODE="none" # or "egress_allowlist"
```

#### Mode B — Strict Fail-Closed (Production Hardening)

Refuses to spawn local host processes if `sandboxd` is unhealthy, unreachable, or misconfigured (logs `sandboxd_strict_reject` and fails the turn cleanly):

```bash
export AGENTROUTER_SANDBOXD_ENABLED=1
export AGENTROUTER_SANDBOXD_STRICT=1
export AGENTROUTER_SANDBOXD_ENDPOINT="http://127.0.0.1:8090"
export AGENTROUTER_SANDBOXD_TOKEN_SECRET="$SANDBOXD_TOKEN_SECRET"
export AGENTROUTER_SANDBOXD_SANDBOX_ROOT="/srv/ar-work-pca"
```

#### Unix Domain Socket / Windows Named Pipe Transport

If `sandboxd` is exposed via a local socket proxy instead of TCP:

```bash
export AGENTROUTER_SANDBOXD_SOCKET="/var/run/agentrouter/sandboxd.sock"
```

When `AGENTROUTER_SANDBOXD_SOCKET` is set, Watch communicates exclusively over that socket rather than TCP.

---

## 4. Verification & Troubleshooting

### Verify Active-Active Fleet View

```bash
curl -s -H "Authorization: Bearer $AR_BRIDGE_TOKEN" \
  "$AR_BRIDGE_URL/api/bridge/v1/workers?all=1" | jq .
```

Confirm both `pc-a-office` and `pc-b-studio` appear with `status: "online"`, fresh `lastHeartbeatAt`, accurate `activeRuns` / `maxConcurrent`, and `quotaHeadroomPct`.

### Key Watch Log Events

| Log Event | Level | Meaning |
| --- | --- | --- |
| `watch_worker_registered` | `INFO` | Worker registered on startup with `workerId`, `machineLabel`, `tier`, and `sandboxdEnabled`. |
| `watch_lease_steal_candidate` / `watch_lease_stolen` | `INFO` | Dead peer's lease expired; this PC stole ownership with `lease_epoch + 1`. |
| `zombie_run_aborted_stale_lease` | `WARN` | Server returned `409 stale_lease_epoch`; local process/turn aborted immediately. |
| `frontdesk_turn_stepped_down_lease_fenced` / `worker_turn_stepped_down_lease_fenced` | `WARN` | Fenced turn exited cleanly with zero duplicate writes and zero error-backoff loop. |
| `sandboxd_health_ok` / `sandboxd_exec_start` | `INFO` | `sandboxd` health verified and turn dispatched inside isolated sandbox. |
| `sandboxd_fallback_local` | `WARN` | `sandboxd` unavailable in non-strict mode; safely fell back to local runner. |
| `sandboxd_strict_reject` | `ERROR` | `sandboxd` unavailable or errored under `AGENTROUTER_SANDBOXD_STRICT=1`; local fallback blocked (fail-closed). |

### Graceful Maintenance Drain

Before rebooting PC-A for OS updates, drain it cleanly so PC-B absorbs all traffic with zero dropped turns:

```bash
node packages/agent-bridge/src/cli.ts watch --drain --work-dir /srv/ar-work-pca --wait
```
