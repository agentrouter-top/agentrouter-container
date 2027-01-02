// Usage help text for the `agentrouter-bridge` CLI.
import { DEFAULT_SIDECAR_AGENTAPI_MODEL, DEFAULT_WAIT_COALESCE_MS } from '../sidecar/index.ts'
import { DEFAULT_FRONTDESK_AGY_MODEL, DEFAULT_WORKER_AGY_MODEL } from '../watch.ts'

export const HELP_TEXT = `agentrouter-bridge (ABP v1 MCP stdio server + autonomous Dual-Lane watch daemon + Universal Signal Bus sidecar)

Subcommands:
  mcp (default)                        Run the MCP stdio server over stdin/stdout
  watch                                Run the zero-idle-cost autonomous fulfillment daemon
  watch --drain [--pid <pid>] [--work-dir <dir>] [--wait] [--timeout-ms <ms>]
                                       Signal a running watch daemon to gracefully drain in-flight turns and exit
  sidecar                              Run the resident Signal Bus SSE receiver daemon (spool / agentapi / agy-print)
  signal-wait                          0-token blocking waiter for unread platform signals (spool or SSE)
  signal-ack <signalId>                Acknowledge or resolve a platform signal (POST /api/bridge/v1/signals/:id/ack)
  signal-reply <signalId>              Reply to a platform signal & deliver <platform_ops_reply> to Project Frontdesk
  doc-assemble [--sandbox <dir>]       Deterministically assemble modular docs + resolve ref://vault/* citations + manifest
  doc-ci [--sandbox <dir>]             Run declarative project Document CI (.docci.json / .doc-ci.json) with exit code 0/1
  doc-diagram --spec <file> [--sandbox <dir>]
                                       Render declarative JSON diagram spec (flowchart/gantt/matrix/org_roadmap) to SVG + Mermaid
  op-pulse <subject>                   Operator v1: single-call tenant pulse (AR_OPERATOR_TOKEN required)
  op-fleet                             Operator v1: single-call live fleet health, executors & errors
  op-digest                            Operator v1: 1-call customer activity digest (alias: digest)
  op-audit                             Operator v1: reverse-chronological immutable audit ledger
  op-users [--q <text>] [--limit <n>]  Operator v1: discover users/subjects by name, username, or subject
  op-projects [--subject <s>] [--status <csv>]
                                       Operator v1: list projects/spaces across tenants
  op-grant <subject>                   Operator v1: audited credit grant/debit (--credits, --reason)
  op-override <subject>                Operator v1: hot-tune tenant caps/laneQuotaOverride (--reason)
  op-control <projectId>               Operator v1: release-mode / lifecycle / stale-lease recovery (alias: op-project-control)
  op-mcp                               Operator v1: isolated Operator MCP stdio server (NEVER uses AR_BRIDGE_TOKEN)
                                       All operator subcommands accept --env-file <path> (preferred over --operator-token on argv)

Core environment variables (or CLI flags):
  AR_BRIDGE_URL   / --url <url>        Base URL of the Business Container (required)
  AR_BRIDGE_TOKEN / --token <token>    Scoped Bearer token for Agent Bridge (required)
  AR_AGENT_ID     / --agent-id <id>    Agent identifier (default: local-<hostname>)
  AR_WORK_DIR     / --work-dir <dir>   Local sandbox directory (default: ./ar-work)
  AR_TOOL_PROFILE / --tool-profile <p> Role-scoped MCP tool profile: full (default), frontdesk, doc_specialist, reviewer, ops

Sidecar & Signal CLI options:
  AR_SIGNAL_SPOOL_DIR / --spool-dir <dir>
                                       Isolated signal spool directory (default: ~/.agentrouter/signals)
  AR_SIGNAL_TOPICS / --topics <csv>    Comma-separated signal topics (default: all)
  AR_SIGNAL_MIN_SEVERITY / --min-severity <lvl>
                                       Minimum severity (critical|high|medium|low|info)
  AR_SIGNAL_SINK / --sink <spool|agentapi|agy-print>
                                       Active dispatch sink for sidecar (default: spool)
  AR_SIGNAL_TARGET_CONV_ID / --target-conv <id>
                                       Target Antigravity conversation ID for agentapi/agy-print
  AR_SIGNAL_AGENTAPI_MODEL / --agentapi-model <m>
                                       Model for agentapi new-conversation (default: ${DEFAULT_SIDECAR_AGENTAPI_MODEL})
  AR_SIGNAL_AGY_BIN / --agy-bin <path> Path to agy binary (for agy-print sink)
  --dangerously-skip-permissions       Explicit opt-in ONLY for agy-print unattended fallback (default: false)
  AR_SIGNAL_AUTO_ACK=1 / --auto-ack    Auto-POST /signals/:id/ack after sink dispatch (default: false)
  AR_SIGNAL_CONSUMER_ID / --consumer-id <id>
                                       Watermark namespace for signal-wait (default: default)
  --source <auto|spool|sse>            Signal source for signal-wait (default: auto)
  --after-seq <n>                      Explicit starting seq for signal-wait
  --coalesce-ms <ms>                   Batch coalesce window for signal-wait (default: ${DEFAULT_WAIT_COALESCE_MS})
  --status <acked|resolved>            Ack/source signal status for signal-ack / signal-reply
  --note <text>                        Optional note for signal-ack
  --message, -m <text>                 Reply text for signal-reply (required, 1..4000 chars)
  --audience <agent_only|user_visible|all>
                                       Message visibility for signal-reply (default: agent_only)
  --notify-customer <when_idle|next_turn|internal_only>
                                       Frontdesk delivery policy for signal-reply (default: next_turn)
  --expect-reply                       Set deliveryPolicy.expectAgentReply=true (default: false)
  --max-auto-hops <1..3>               Max A2A auto-reply hops for signal-reply (default: 3, max: 3)
  --thread-status <open|awaiting_user|awaiting_platform|resolved>
                                       Optional thread status override for signal-reply
  --actor-role <platform_agent|operator>
                                       Author role for signal-reply (default: platform_agent)
  --author-name <name>                 Optional display author name for signal-reply
  --idempotency-key <key>              Optional client-side dedup key for signal-reply

Watch mode environment variables (or CLI flags):
  AR_WATCH_MODE   / --mode <dual|single>
                                       Lane mode: dual (default: fast Frontdesk + async Worker) or single
  AR_WATCH_WORKSPACE_MODE / --workspace-mode <cloud_mcp|legacy_sync>
                                       Workspace mode: cloud_mcp (default: direct Cloud Space MCP, zero full-dir disk sync) or legacy_sync
  AR_WATCH_RUNNER / --runner <name>    AI CLI runner: agy (default), claude, codex, custom
  AR_WATCH_FRONTDESK_MODEL / --frontdesk-model <name>
                                       Fast Lane 1 Frontdesk model (default for agy: "${DEFAULT_FRONTDESK_AGY_MODEL}")
  AR_WATCH_WORKER_MODEL / --worker-model <name>
                                       Flagship Lane 2 Studio Worker model (default for agy: "${DEFAULT_WORKER_AGY_MODEL}")
  AR_WATCH_MODEL  / --model <name>     Fallback / single-lane model passed to the AI runner
  AR_WATCH_EFFORT / --effort <level>   Optional reasoning effort for worker / single lane (agy)
  AR_WATCH_POLL_MS / --poll-ms <ms>    Discovery poll interval in ms (default: 3000)
  AR_WATCH_USE_SSE=true|false          Real-time SSE event stream subscriptions (default: true)
  AR_WATCH_USE_SERVER=true|false       Keep warm agy stream-json Frontdesk sessions (default: true)
  AR_WATCH_LEASE_TTL / --lease-ttl <s> Project lease TTL in seconds (default: 300)
  AR_WATCH_INSTRUCTIONS_FILE / --instructions-file <path>
                                       Optional external domain prompt/persona file
  AR_WATCH_CUSTOM_CMD / --custom-cmd <cmd>
                                       Shell command when runner=custom (uses AR_* env vars)
  AR_WATCH_LOG_FILE / --log-file <p>   Operational log file (default: <workDir>/watch.log)
  AR_WATCH_MAX_CONCURRENT / --max-concurrent <n>
                                       Max concurrent frontdesk/legacy runs (default: 3)
  AR_WATCH_MAX_CONCURRENT_WORKERS / --max-workers <n>
                                       Max concurrent worker jobs globally (default: 4)
  AR_WATCH_MAX_SPECIALISTS_PER_PROJECT / --max-specialists-per-project <n>
                                       Max concurrent specialist workers per project (default: 3)
  AR_WATCH_ISOLATION_PROFILE / --isolation-profile <id>
                                       Optional sandbox isolation profile directory
  AR_WATCH_STRICT_ISOLATION / --strict-isolation
                                       Force isolated profile directory even if legacy state exists
  AR_WATCH_RUN_TIMEOUT_MS / --run-timeout-ms <ms>
                                       Per-turn worker timeout in ms (default: 1800000; 0 disables)
  AR_WATCH_FRONTDESK_TIMEOUT_MS / --frontdesk-timeout-ms <ms>
                                       Optional per-turn frontdesk wall-clock cap in ms (default: 0 = disabled)
  AR_FRONTDESK_IDLE_STALL_MS / --frontdesk-idle-stall-ms <ms>
                                       Activity-resettable frontdesk zero-output stall detector in ms (default: 300000; 0 disables)
  AR_WATCH_FRONTDESK_WARM_TTL_MS <ms>  Idle eviction TTL for warm frontdesk sessions (default: 900000)
  AR_WATCH_AUTO_HANDOFF=true|false     Enable proactive/reactive L1->L2 session compaction (default: true)
  AR_WATCH_SESSION_MAX_CONTEXT_TOKENS <n>
                                       Rotate CLI session when real context tokens >= n (default: 120000; 0 disables)
  AR_WATCH_SESSION_COLD_CACHE_IDLE_MS <ms>
                                       Rotate idle sessions once prompt cache is cold (default: 1200000 = 20m; 0 disables)
  AR_WATCH_SESSION_COLD_CACHE_MIN_TOKENS <n>
                                       Min context tokens before Frontdesk cold-cache idle rotation fires (default: 60000)
  AR_WATCH_ONCE=1 / --once             Run a single poll pass and exit cleanly
  AR_WATCH_NO_SEED=1 / --no-seed       Disable smart startup seeding of pre-existing projects
  AR_WATCH_STANDBY_GATE / --standby-gate <path>
                                       Passive standby promotion gate file for Blue/Green zero-downtime swap
  AR_WATCH_STANDBY_TIMEOUT_MS / --standby-timeout-ms <ms>
                                       Max wait for standby promotion gate before self-exit (default: 60000)
  AR_WATCH_WORKER_ID / AGENTROUTER_WORKER_ID / --worker-id <id>
                                       Stable multi-host Account Host worker ID (e.g. pc-1, pc-2; optional)
  AR_WATCH_MACHINE_LABEL / AGENTROUTER_WORKER_LABEL / --machine-label <label>
                                       Human-readable PC/host label reported to control plane
  AR_WATCH_WORKER_TIER / AGENTROUTER_WORKER_TIER / --worker-tier <tier>
                                       Optional worker quota tier metadata (e.g. primary, secondary, payg)
  AGENTROUTER_WORKER_QUOTA_PCT / AR_WATCH_QUOTA_PCT / --quota-pct <0..100>
                                       Optional explicit quota headroom percentage override for routing
  AGENTROUTER_WORKER_QUOTA_PROBE_CMD / --quota-probe-cmd <cmd>
                                       Optional local shell probe command returning JSON or headroom %
  AR_WATCH_AUTH_MODE <keyring|adc_payg|api_key>
                                       Account Host auth mode reported to control plane (default: keyring or adc_payg if AGY_ADC_AUTH=true)
  AGENTROUTER_SANDBOXD_ENABLED=1 / --sandboxd
                                       Opt-in: dispatch Watch executions through hardened sandboxd daemon
  AGENTROUTER_SANDBOXD_STRICT=1 / --sandboxd-strict
                                       Fail-closed: reject local fallback if sandboxd is unhealthy/unreachable
  AGENTROUTER_SANDBOXD_ENDPOINT / --sandboxd-endpoint <url>
                                       sandboxd HTTP endpoint (default: http://127.0.0.1:8090)
  AGENTROUTER_SANDBOXD_SOCKET / --sandboxd-socket <path>
                                       Optional sandboxd Unix domain socket or Windows named pipe path
  AGENTROUTER_SANDBOXD_TOKEN_SECRET    Shared HMAC-SHA256 secret (>= 16 bytes) for sandboxd AR-SBX tokens
  AGENTROUTER_SANDBOXD_NETWORK_MODE    Sandbox network policy: none (default) or egress_allowlist
  --no-sse                             Disable outbound SSE subscriptions (poll-only fallback)

Optional Store Project Control Plane executor heartbeat (fail-open, active only when all 3 required vars are set):
  AR_STORE_API_URL / --store-api-url <url>
                                       Store API base URL (e.g. https://api-dev.agentrouter.page)
  AR_STORE_PROJECT_ID / --store-project-id <id>
                                       Store Project ID (e.g. pj-my-project-dev)
  AR_STORE_TELEMETRY_TOKEN / --store-telemetry-token <art_...>
                                       Scoped Store project telemetry token (art_...)
  AR_STORE_APP_ID / --store-app-id <id>
                                       Optional bound Store app ID (defaults to token's bound app)
  AR_EXECUTOR_NODE_ID / --executor-node-id <id>
                                       Optional stable executor node ID (default: hostname)
  AR_EXECUTOR_DISPLAY_NAME / --executor-display-name <name>
                                       Optional human-friendly executor display name
  AR_STORE_HEARTBEAT_INTERVAL_MS / --store-heartbeat-interval-ms <ms>
                                       Heartbeat cadence in ms (default: 30000; server TTL is 90000)
  --help                               Show this help
  --version                            Print version
`
