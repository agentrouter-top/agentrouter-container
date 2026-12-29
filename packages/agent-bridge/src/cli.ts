#!/usr/bin/env node
// AgentRouter Business Container Bridge CLI:
//   - Default / `mcp`: MCP stdio server for interactive or tool-calling local AI Agents
//   - `watch`: 100% autonomous zero-idle-cost Dual-Lane fulfillment daemon (`agy`, `claude`, `codex`, `custom`)
//
// Usage:
//   AR_BRIDGE_URL=https://your-container.example.com AR_BRIDGE_TOKEN=ar_brg_xxx node packages/agent-bridge/src/cli.ts
//   AR_BRIDGE_URL=https://your-container.example.com AR_BRIDGE_TOKEN=ar_brg_xxx node packages/agent-bridge/src/cli.ts watch
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentBridgeClient } from './client.ts'
import { runSandboxDocAssemble } from './doc-assembler.ts'
import { runSandboxDocCi } from './doc-ci.ts'
import {
  DiagramPaletteNameSchema,
  runSandboxDocDiagram,
  type DiagramPaletteName,
} from './doc-diagram.ts'
import { DocCitationStyleSchema, type DocCitationStyle } from './doc-engineering-types.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { McpStdioServer } from './mcp-server.ts'
import {
  executeOperatorCli,
  isOperatorCliSubcommand,
  parseOperatorCliArgs,
  type ParsedOperatorCliCommand,
} from './operator-cli.ts'
import { OperatorControlPlaneClient } from './operator-client.ts'
import { createOperatorMcpServer } from './operator-mcp.ts'
import {
  AgentSignalSidecar,
  DEFAULT_SIDECAR_AGENTAPI_MODEL,
  DEFAULT_WAIT_COALESCE_MS,
  MAX_A2A_AUTO_HOPS,
  executeSignalAck,
  executeSignalReply,
  isPlatformMessageAudience,
  isPlatformNotifyCustomerPolicy,
  isPlatformSignalSeverity,
  isSidecarSinkKind,
  isSignalWaitSource,
  resolveSignalSpoolDir,
  resolveSignalWaitSource,
  waitForSignals,
  type PlatformSignalSeverity,
  type SidecarConfig,
  type SidecarSinkKind,
  type SignalAckConfig,
  type SignalReplyConfig,
  type SignalWaitConfig,
  type SignalWaitSource,
} from './sidecar/index.ts'
import { DEFAULT_SSE_IDLE_TIMEOUT_MS, waitForSignalsSseWithWatchdog } from './signal-wait-sse.ts'
import { createBridgeTools } from './tools.ts'
import { resolveToolProfile, type BridgeToolProfile } from './tool-profiles.ts'
import {
  AgentWatchDaemon,
  DEFAULT_DRAIN_MAX_WAIT_MS,
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_FRONTDESK_IDLE_STALL_MS,
  DEFAULT_FRONTDESK_TIMEOUT_MS,
  DEFAULT_WORKER_AGY_MODEL,
  isProcessAlive,
  isWatchMode,
  isWatchRunnerKind,
  isWatchWorkspaceMode,
  parseQuotaPctOverride,
  redactSecrets,
  resolveSandboxdConfigFromEnv,
  sleep,
  writeDrainMarker,
  type SandboxdNetworkMode,
  type WatchConfig,
  type WatchMode,
  type WatchRunnerKind,
  type WatchWorkspaceMode,
} from './watch.ts'

export interface BridgeCliConfig {
  url: string
  token: string
  agentId: string
  workDir: string
  toolProfile?: BridgeToolProfile
}

export interface WatchDrainCliConfig {
  workDir: string
  pid?: number | 'all'
  reason?: string
  wait: boolean
  timeoutMs: number
  maxWaitMs?: number
}

export interface WatchDrainCliResult {
  drained: boolean
  signaled: boolean
  timedOut?: boolean
  targetPid: number | 'all'
  markerPath: string
  elapsedMs: number
}

export interface DocAssembleCliConfig {
  sandboxDir: string
  projectConfigPath?: string
  vaultLinksPath?: string
  outputPath?: string
  manifestPath?: string
  writeManifest: boolean
  citationStyle: DocCitationStyle
  failOnMissingVaultRef: boolean
  failOnDraftVaultRef: boolean
  failOnUnresolvedFact: boolean
}

export interface DocCiCliConfig {
  sandboxDir: string
  configPath?: string
  paths?: string[]
  failOnWarn: boolean
}

export interface DocDiagramCliConfig {
  sandboxDir: string
  specPath: string
  outputSvgPath?: string
  outputMermaidPath?: string
  writeMermaid: boolean
  palette?: DiagramPaletteName
}

export type ParsedCliArgs =
  | { mode: 'run'; config: BridgeCliConfig }
  | { mode: 'watch'; config: WatchConfig }
  | { mode: 'watch-drain'; config: WatchDrainCliConfig }
  | { mode: 'sidecar'; config: SidecarConfig }
  | { mode: 'signal-wait'; config: SignalWaitConfig }
  | { mode: 'signal-ack'; config: SignalAckConfig }
  | { mode: 'signal-reply'; config: SignalReplyConfig }
  | { mode: 'doc-assemble'; config: DocAssembleCliConfig }
  | { mode: 'doc-ci'; config: DocCiCliConfig }
  | { mode: 'doc-diagram'; config: DocDiagramCliConfig }
  | ParsedOperatorCliCommand
  | { mode: 'help' }
  | { mode: 'version' }

const HELP_TEXT = `agentrouter-bridge (ABP v1 MCP stdio server + autonomous Dual-Lane watch daemon + Universal Signal Bus sidecar)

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
  op-audit                             Operator v1: reverse-chronological immutable audit ledger
  op-grant <subject>                   Operator v1: audited credit grant/debit (--credits, --reason)
  op-override <subject>                Operator v1: hot-tune tenant caps/laneQuotaOverride (--reason)
  op-control <projectId>               Operator v1: release-mode / lifecycle / stale-lease recovery (alias: op-project-control)
  op-mcp                               Operator v1: isolated Operator MCP stdio server (NEVER uses AR_BRIDGE_TOKEN)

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

function parseBoolEnv(val: string | undefined, defaultValue: boolean): boolean {
  if (val === undefined || val === '') return defaultValue
  const lower = val.trim().toLowerCase()
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false
  return defaultValue
}

function parseIntArg(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`Invalid integer value for ${name}: ${raw}`)
  }
  return n
}

function parseTopicsCsv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '*') return undefined
  const list = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '*')
  return list.length > 0 ? list : undefined
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): ParsedCliArgs {
  if (isOperatorCliSubcommand(argv[0])) {
    const rest = argv.slice(1)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    return parseOperatorCliArgs(argv[0], rest, env)
  }

  if (argv[0] === 'doc-assemble') {
    const rest = argv.slice(1)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    let sandboxDir = process.cwd()
    let projectConfigPath: string | undefined
    let vaultLinksPath: string | undefined
    let outputPath: string | undefined
    let manifestPath: string | undefined
    let writeManifest = true
    let citationStyle: DocCitationStyle = 'inline'
    let failOnMissingVaultRef = true
    let failOnDraftVaultRef = false
    let failOnUnresolvedFact = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      const next = () => {
        const val = rest[i + 1]
        if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
        i += 1
        return val
      }
      if (arg === '--sandbox') sandboxDir = path.resolve(next())
      else if (arg === '--config') projectConfigPath = next()
      else if (arg === '--vault-links') vaultLinksPath = next()
      else if (arg === '--output') outputPath = next()
      else if (arg === '--manifest-path') manifestPath = next()
      else if (arg === '--no-manifest') writeManifest = false
      else if (arg === '--citation-style') citationStyle = DocCitationStyleSchema.parse(next())
      else if (arg === '--allow-missing-vault-ref') failOnMissingVaultRef = false
      else if (arg === '--fail-on-draft-vault-ref') failOnDraftVaultRef = true
      else if (arg === '--fail-on-unresolved-fact') failOnUnresolvedFact = true
      else throw new Error(`Unknown flag for doc-assemble: ${arg}`)
    }
    return {
      mode: 'doc-assemble',
      config: {
        sandboxDir,
        ...(projectConfigPath ? { projectConfigPath } : {}),
        ...(vaultLinksPath ? { vaultLinksPath } : {}),
        ...(outputPath ? { outputPath } : {}),
        ...(manifestPath ? { manifestPath } : {}),
        writeManifest,
        citationStyle,
        failOnMissingVaultRef,
        failOnDraftVaultRef,
        failOnUnresolvedFact,
      },
    }
  }

  if (argv[0] === 'doc-ci') {
    const rest = argv.slice(1)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    let sandboxDir = process.cwd()
    let configPath: string | undefined
    const paths: string[] = []
    let failOnWarn = false

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      const next = () => {
        const val = rest[i + 1]
        if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
        i += 1
        return val
      }
      if (arg === '--sandbox') sandboxDir = path.resolve(next())
      else if (arg === '--config') configPath = next()
      else if (arg === '--paths') {
        for (const p of next().split(',').map((s) => s.trim()).filter(Boolean)) paths.push(p)
      } else if (arg === '--fail-on-warn') failOnWarn = true
      else if (!arg.startsWith('--')) paths.push(arg)
      else throw new Error(`Unknown flag for doc-ci: ${arg}`)
    }
    return {
      mode: 'doc-ci',
      config: {
        sandboxDir,
        ...(configPath ? { configPath } : {}),
        ...(paths.length > 0 ? { paths } : {}),
        failOnWarn,
      },
    }
  }

  if (argv[0] === 'doc-diagram') {
    const rest = argv.slice(1)
    if (rest.includes('--help') || rest.includes('-h')) return { mode: 'help' }
    if (rest.includes('--version') || rest.includes('-v')) return { mode: 'version' }
    let sandboxDir = process.cwd()
    let specPath = ''
    let outputSvgPath: string | undefined
    let outputMermaidPath: string | undefined
    let writeMermaid = true
    let palette: DiagramPaletteName | undefined

    for (let i = 0; i < rest.length; i += 1) {
      const arg = rest[i]!
      const next = () => {
        const val = rest[i + 1]
        if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`)
        i += 1
        return val
      }
      if (arg === '--sandbox') sandboxDir = path.resolve(next())
      else if (arg === '--spec') specPath = next()
      else if (arg === '--output' || arg === '--svg') outputSvgPath = next()
      else if (arg === '--mermaid-output' || arg === '--mmd') outputMermaidPath = next()
      else if (arg === '--no-mermaid') writeMermaid = false
      else if (arg === '--palette') palette = DiagramPaletteNameSchema.parse(next())
      else if (!arg.startsWith('--') && !specPath) specPath = arg
      else throw new Error(`Unknown flag for doc-diagram: ${arg}`)
    }
    if (!specPath) {
      throw new Error('doc-diagram requires --spec <relative-path-to-spec.diagram.json>')
    }
    return {
      mode: 'doc-diagram',
      config: {
        sandboxDir,
        specPath,
        ...(outputSvgPath ? { outputSvgPath } : {}),
        ...(outputMermaidPath ? { outputMermaidPath } : {}),
        writeMermaid,
        ...(palette ? { palette } : {}),
      },
    }
  }

  let subcommand: 'mcp' | 'watch' | 'sidecar' | 'signal-wait' | 'signal-ack' | 'signal-reply' =
    'mcp'
  let startIdx = 0

  if (argv[0] === 'watch') {
    subcommand = 'watch'
    startIdx = 1
  } else if (argv[0] === 'mcp') {
    subcommand = 'mcp'
    startIdx = 1
  } else if (argv[0] === 'sidecar') {
    subcommand = 'sidecar'
    startIdx = 1
  } else if (argv[0] === 'signal-wait') {
    subcommand = 'signal-wait'
    startIdx = 1
  } else if (argv[0] === 'signal-ack') {
    subcommand = 'signal-ack'
    startIdx = 1
  } else if (argv[0] === 'signal-reply') {
    subcommand = 'signal-reply'
    startIdx = 1
  }

  let url = env.AR_BRIDGE_URL ?? ''
  let token = env.AR_BRIDGE_TOKEN ?? ''
  let agentId =
    env.AR_AGENT_ID ??
    (subcommand === 'sidecar'
      ? `sidecar-${os.hostname()}`
      : subcommand === 'signal-wait'
        ? `wait-${os.hostname()}`
        : `local-${os.hostname()}`)
  let workDir = env.AR_WORK_DIR
    ? path.resolve(env.AR_WORK_DIR)
    : path.resolve(process.cwd(), 'ar-work')
  let explicitWorkDir: string | undefined
  let toolProfileRaw = env.AR_TOOL_PROFILE || undefined

  // Sidecar / Signal CLI variables
  let spoolDirRaw = env.AR_SIGNAL_SPOOL_DIR || undefined
  let signalTopicsRaw = env.AR_SIGNAL_TOPICS || undefined
  let minSeverityRaw = env.AR_SIGNAL_MIN_SEVERITY || undefined
  let sidecarSinkRaw = env.AR_SIGNAL_SINK || 'spool'
  let targetConversationId = env.AR_SIGNAL_TARGET_CONV_ID || undefined
  let agentapiBin = env.AR_SIGNAL_AGENTAPI_BIN || undefined
  let agentapiModel = env.AR_SIGNAL_AGENTAPI_MODEL || DEFAULT_SIDECAR_AGENTAPI_MODEL
  let signalAgyBin = env.AR_SIGNAL_AGY_BIN || undefined
  let dangerouslySkipPermissions = false
  let autoAck = parseBoolEnv(env.AR_SIGNAL_AUTO_ACK, false)
  let waitSourceRaw = 'auto'
  let consumerId = env.AR_SIGNAL_CONSUMER_ID?.trim() || 'default'
  let afterSeq: number | undefined
  let waitTimeoutMs = 0
  let coalesceMs = DEFAULT_WAIT_COALESCE_MS
  let includeLocalHooks = false
  let ackSignalId: string | undefined
  let ackStatusRaw = 'acked'
  let replyStatusRaw: string | undefined
  let ackActorId: string | undefined
  let ackNote: string | undefined
  let replyMessage: string | undefined
  let replyAudienceRaw = 'agent_only'
  let replyNotifyCustomerRaw = 'next_turn'
  let replyExpectAgentReply = false
  let replyMaxAutoHops = MAX_A2A_AUTO_HOPS
  let replyThreadStatusRaw: string | undefined
  let replyActorRoleRaw = 'platform_agent'
  let replyAuthorName: string | undefined
  let replyIdempotencyKey: string | undefined

  let watchModeRaw = env.AR_WATCH_MODE ?? 'dual'
  let workspaceModeRaw = env.AR_WATCH_WORKSPACE_MODE ?? 'cloud_mcp'
  let runnerRaw = env.AR_WATCH_RUNNER ?? 'agy'
  let model = env.AR_WATCH_MODEL || undefined
  let frontdeskModel = env.AR_WATCH_FRONTDESK_MODEL || undefined
  let workerModel = env.AR_WATCH_WORKER_MODEL || undefined
  let effort = env.AR_WATCH_EFFORT || undefined
  const frontdeskEffort = env.AR_WATCH_FRONTDESK_EFFORT || undefined
  let pollIntervalMs = parseIntArg(env.AR_WATCH_POLL_MS, 3_000, 'AR_WATCH_POLL_MS')
  let leaseTtlSeconds = parseIntArg(env.AR_WATCH_LEASE_TTL, 300, 'AR_WATCH_LEASE_TTL')
  let instructionsFile = env.AR_WATCH_INSTRUCTIONS_FILE
    ? path.resolve(env.AR_WATCH_INSTRUCTIONS_FILE)
    : undefined
  let customCmd = env.AR_WATCH_CUSTOM_CMD || undefined
  let once = parseBoolEnv(env.AR_WATCH_ONCE, false)
  let logFile = env.AR_WATCH_LOG_FILE ? path.resolve(env.AR_WATCH_LOG_FILE) : undefined
  let maxConcurrentRuns = parseIntArg(
    env.AR_WATCH_MAX_CONCURRENT,
    3,
    'AR_WATCH_MAX_CONCURRENT',
  )
  const maxConcurrentFrontdesk = env.AR_WATCH_MAX_CONCURRENT_FRONTDESK
    ? parseIntArg(env.AR_WATCH_MAX_CONCURRENT_FRONTDESK, 6, 'AR_WATCH_MAX_CONCURRENT_FRONTDESK')
    : undefined
  let maxConcurrentWorkers = env.AR_WATCH_MAX_CONCURRENT_WORKERS
    ? parseIntArg(env.AR_WATCH_MAX_CONCURRENT_WORKERS, 4, 'AR_WATCH_MAX_CONCURRENT_WORKERS')
    : undefined
  let maxConcurrentSpecialistsPerProject = env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT
    ? parseIntArg(
        env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT,
        3,
        'AR_WATCH_MAX_SPECIALISTS_PER_PROJECT',
      )
    : undefined
  let isolationProfileId = env.AR_WATCH_ISOLATION_PROFILE || undefined
  let strictIsolation = parseBoolEnv(env.AR_WATCH_STRICT_ISOLATION, false)

  let explicitRunner = Boolean(env.AR_WATCH_RUNNER)
  let explicitFrontdeskModel = Boolean(env.AR_WATCH_FRONTDESK_MODEL || env.AR_WATCH_MODEL)
  let explicitWorkerModel = Boolean(env.AR_WATCH_WORKER_MODEL || env.AR_WATCH_MODEL)
  let explicitInstructionsFile = Boolean(env.AR_WATCH_INSTRUCTIONS_FILE)
  let explicitIsolationProfile = Boolean(env.AR_WATCH_ISOLATION_PROFILE)
  let explicitMaxSpecialists = Boolean(env.AR_WATCH_MAX_SPECIALISTS_PER_PROJECT)
  let runTimeoutMs = parseIntArg(
    env.AR_WATCH_RUN_TIMEOUT_MS,
    1_800_000,
    'AR_WATCH_RUN_TIMEOUT_MS',
  )
  let frontdeskTimeoutMs = parseIntArg(
    env.AR_WATCH_FRONTDESK_TIMEOUT_MS,
    DEFAULT_FRONTDESK_TIMEOUT_MS,
    'AR_WATCH_FRONTDESK_TIMEOUT_MS',
  )
  let frontdeskIdleStallMs = parseIntArg(
    env.AR_FRONTDESK_IDLE_STALL_MS,
    DEFAULT_FRONTDESK_IDLE_STALL_MS,
    'AR_FRONTDESK_IDLE_STALL_MS',
  )
  const frontdeskWarmTtlMs = parseIntArg(
    env.AR_WATCH_FRONTDESK_WARM_TTL_MS,
    900_000,
    'AR_WATCH_FRONTDESK_WARM_TTL_MS',
  )
  const agyBin = env.AR_WATCH_AGY_BIN || undefined
  const claudeBin = env.AR_WATCH_CLAUDE_BIN || undefined
  const codexBin = env.AR_WATCH_CODEX_BIN || undefined
  const agySkipPermissions = parseBoolEnv(env.AR_WATCH_AGY_SKIP_PERMISSIONS, true)
  const agyNoServer = parseBoolEnv(env.AR_WATCH_AGY_NO_SERVER, false)
  let useServer = parseBoolEnv(env.AR_WATCH_USE_SERVER, true)
  let useSse = parseBoolEnv(env.AR_WATCH_USE_SSE, true)
  let smartStartupSeed = !parseBoolEnv(env.AR_WATCH_NO_SEED, false)
  let emitCoordinatorReceipts = parseBoolEnv(env.AR_WATCH_COORDINATOR_RECEIPTS, true)
  let storeApiUrl = env.AR_STORE_API_URL?.trim() || undefined
  let storeProjectId = env.AR_STORE_PROJECT_ID?.trim() || undefined
  let storeTelemetryToken = env.AR_STORE_TELEMETRY_TOKEN?.trim() || undefined
  let storeAppId = env.AR_STORE_APP_ID?.trim() || undefined
  let executorNodeId = env.AR_EXECUTOR_NODE_ID?.trim() || undefined
  let workerId =
    env.AR_WATCH_WORKER_ID?.trim() || env.AGENTROUTER_WORKER_ID?.trim() || undefined
  let machineLabel =
    env.AR_WATCH_MACHINE_LABEL?.trim() ||
    env.AGENTROUTER_WORKER_LABEL?.trim() ||
    undefined
  let workerTier =
    env.AR_WATCH_WORKER_TIER?.trim() ||
    env.AGENTROUTER_WORKER_TIER?.trim() ||
    undefined
  let quotaPctOverride = parseQuotaPctOverride(
    env.AGENTROUTER_WORKER_QUOTA_PCT ?? env.AR_WATCH_QUOTA_PCT,
  )
  let quotaProbeCmd =
    env.AGENTROUTER_WORKER_QUOTA_PROBE_CMD?.trim() ||
    env.AR_WATCH_QUOTA_PROBE_CMD?.trim() ||
    undefined
  const sandboxdBase = resolveSandboxdConfigFromEnv(env)
  let sandboxdEnabled = sandboxdBase.enabled
  let sandboxdStrict = sandboxdBase.strict
  let sandboxdEndpoint = sandboxdBase.endpoint
  let sandboxdSocketPath = sandboxdBase.socketPath
  let sandboxdNetworkMode: SandboxdNetworkMode = sandboxdBase.networkMode
  const rawAuthMode = env.AR_WATCH_AUTH_MODE?.trim().toLowerCase()
  const authMode: 'keyring' | 'adc_payg' | 'api_key' =
    rawAuthMode === 'adc_payg' || rawAuthMode === 'api_key' || rawAuthMode === 'keyring'
      ? rawAuthMode
      : parseBoolEnv(env.AGY_ADC_AUTH, false)
        ? 'adc_payg'
        : 'keyring'
  const workerHeartbeatIntervalMs = env.AR_WATCH_WORKER_HEARTBEAT_MS
    ? parseIntArg(env.AR_WATCH_WORKER_HEARTBEAT_MS, 15_000, 'AR_WATCH_WORKER_HEARTBEAT_MS')
    : undefined
  const quotaProbeIntervalMs = env.AR_WATCH_QUOTA_PROBE_MS
    ? parseIntArg(env.AR_WATCH_QUOTA_PROBE_MS, 60_000, 'AR_WATCH_QUOTA_PROBE_MS')
    : undefined
  let executorDisplayName = env.AR_EXECUTOR_DISPLAY_NAME?.trim() || undefined
  let storeHeartbeatIntervalMs = env.AR_STORE_HEARTBEAT_INTERVAL_MS
    ? parseIntArg(
        env.AR_STORE_HEARTBEAT_INTERVAL_MS,
        30_000,
        'AR_STORE_HEARTBEAT_INTERVAL_MS',
      )
    : undefined
  let standbyGatePath = env.AR_WATCH_STANDBY_GATE?.trim()
    ? path.resolve(env.AR_WATCH_STANDBY_GATE.trim())
    : undefined
  let standbyTimeoutMs = env.AR_WATCH_STANDBY_TIMEOUT_MS
    ? parseIntArg(
        env.AR_WATCH_STANDBY_TIMEOUT_MS,
        60_000,
        'AR_WATCH_STANDBY_TIMEOUT_MS',
      )
    : undefined

  let drain = false
  let drainPid: number | 'all' | undefined
  let drainReason: string | undefined
  let drainWait = false
  let drainTimeoutMs = DEFAULT_DRAIN_MAX_WAIT_MS
  let drainMaxWaitMs: number | undefined

  for (let i = startIdx; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { mode: 'help' }
    if (arg === '--version' || arg === '-v') return { mode: 'version' }
    if (arg === '--drain') {
      drain = true
    } else if (arg === '--pid' && argv[i + 1]) {
      const rawPid = argv[++i]!.trim()
      if (rawPid === 'all') {
        drainPid = 'all'
      } else {
        const parsedPid = parseIntArg(rawPid, 0, '--pid')
        if (parsedPid <= 0) {
          throw new Error(`Invalid positive PID for --pid: ${rawPid}`)
        }
        drainPid = parsedPid
      }
    } else if (arg === '--reason' && argv[i + 1]) {
      drainReason = argv[++i]!.trim() || undefined
    } else if (arg === '--wait') {
      drainWait = true
    } else if (arg === '--timeout-ms' && argv[i + 1]) {
      const parsedTimeout = Math.max(
        0,
        parseIntArg(
          argv[++i],
          subcommand === 'signal-wait' ? 0 : DEFAULT_DRAIN_MAX_WAIT_MS,
          '--timeout-ms',
        ),
      )
      drainTimeoutMs = parsedTimeout
      waitTimeoutMs = parsedTimeout
    } else if (arg === '--max-wait-ms' && argv[i + 1]) {
      drainMaxWaitMs = Math.max(
        0,
        parseIntArg(argv[++i], DEFAULT_DRAIN_MAX_WAIT_MS, '--max-wait-ms'),
      )
    } else if (arg === '--url' && argv[i + 1]) {
      url = argv[++i]!
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i]!
    } else if (arg === '--agent-id' && argv[i + 1]) {
      agentId = argv[++i]!
    } else if (arg === '--work-dir' && argv[i + 1]) {
      explicitWorkDir = argv[++i]!
      workDir = path.resolve(explicitWorkDir)
    } else if (arg === '--tool-profile' && argv[i + 1]) {
      toolProfileRaw = argv[++i]!
    } else if (arg === '--spool-dir' && argv[i + 1]) {
      spoolDirRaw = argv[++i]!
    } else if (arg === '--topics' && argv[i + 1]) {
      signalTopicsRaw = argv[++i]!
    } else if (arg === '--min-severity' && argv[i + 1]) {
      minSeverityRaw = argv[++i]!
    } else if (arg === '--sink' && argv[i + 1]) {
      sidecarSinkRaw = argv[++i]!
    } else if (arg === '--target-conv' && argv[i + 1]) {
      targetConversationId = argv[++i]!
    } else if (arg === '--agentapi-bin' && argv[i + 1]) {
      agentapiBin = argv[++i]!
    } else if (arg === '--agentapi-model' && argv[i + 1]) {
      agentapiModel = argv[++i]!
    } else if (arg === '--agy-bin' && argv[i + 1]) {
      signalAgyBin = argv[++i]!
    } else if (arg === '--dangerously-skip-permissions') {
      dangerouslySkipPermissions = true
    } else if (arg === '--auto-ack') {
      autoAck = true
    } else if (arg === '--source' && argv[i + 1]) {
      waitSourceRaw = argv[++i]!
    } else if (arg === '--consumer-id' && argv[i + 1]) {
      consumerId = argv[++i]!.trim() || 'default'
    } else if (arg === '--after-seq' && argv[i + 1]) {
      const parsedAfterSeq = parseIntArg(argv[++i], 0, '--after-seq')
      if (parsedAfterSeq < 0) {
        throw new Error(`Invalid non-negative integer for --after-seq: ${parsedAfterSeq}`)
      }
      afterSeq = parsedAfterSeq
    } else if (arg === '--coalesce-ms' && argv[i + 1]) {
      coalesceMs = Math.max(0, parseIntArg(argv[++i], DEFAULT_WAIT_COALESCE_MS, '--coalesce-ms'))
    } else if (arg === '--include-local-hooks') {
      includeLocalHooks = true
    } else if (arg === '--status' && i + 1 < argv.length) {
      const nextStatus = argv[++i]!
      ackStatusRaw = nextStatus
      replyStatusRaw = nextStatus
    } else if (arg === '--actor-id' && i + 1 < argv.length) {
      ackActorId = argv[++i]!.trim() || undefined
    } else if (arg === '--note' && i + 1 < argv.length) {
      ackNote = argv[++i]!
    } else if ((arg === '--message' || arg === '-m') && i + 1 < argv.length) {
      replyMessage = argv[++i]!
    } else if (arg === '--audience' && i + 1 < argv.length) {
      replyAudienceRaw = argv[++i]!
    } else if (arg === '--notify-customer' && i + 1 < argv.length) {
      replyNotifyCustomerRaw = argv[++i]!
    } else if (arg === '--expect-reply') {
      replyExpectAgentReply = true
    } else if (arg === '--max-auto-hops' && i + 1 < argv.length) {
      replyMaxAutoHops = parseIntArg(argv[++i], MAX_A2A_AUTO_HOPS, '--max-auto-hops')
    } else if (arg === '--thread-status' && i + 1 < argv.length) {
      replyThreadStatusRaw = argv[++i]!
    } else if (arg === '--actor-role' && i + 1 < argv.length) {
      replyActorRoleRaw = argv[++i]!
    } else if (arg === '--author-name' && i + 1 < argv.length) {
      replyAuthorName = argv[++i]!
    } else if (arg === '--idempotency-key' && i + 1 < argv.length) {
      replyIdempotencyKey = argv[++i]!
    } else if ((arg === '--signal-id' || arg === '--id') && i + 1 < argv.length) {
      ackSignalId = argv[++i]!.trim() || undefined
    } else if (arg === '--frontdesk-timeout-ms' && argv[i + 1]) {
      frontdeskTimeoutMs = parseIntArg(
        argv[++i],
        DEFAULT_FRONTDESK_TIMEOUT_MS,
        '--frontdesk-timeout-ms',
      )
    } else if (arg === '--frontdesk-idle-stall-ms' && argv[i + 1]) {
      frontdeskIdleStallMs = parseIntArg(
        argv[++i],
        DEFAULT_FRONTDESK_IDLE_STALL_MS,
        '--frontdesk-idle-stall-ms',
      )
    } else if (arg === '--mode' && argv[i + 1]) {
      watchModeRaw = argv[++i]!
    } else if (arg === '--workspace-mode' && argv[i + 1]) {
      workspaceModeRaw = argv[++i]!
    } else if (arg === '--runner' && argv[i + 1]) {
      runnerRaw = argv[++i]!
      explicitRunner = true
    } else if (arg === '--model' && argv[i + 1]) {
      model = argv[++i]!
      explicitFrontdeskModel = true
      explicitWorkerModel = true
    } else if (arg === '--frontdesk-model' && argv[i + 1]) {
      frontdeskModel = argv[++i]!
      explicitFrontdeskModel = true
    } else if (arg === '--worker-model' && argv[i + 1]) {
      workerModel = argv[++i]!
      explicitWorkerModel = true
    } else if (arg === '--effort' && argv[i + 1]) {
      effort = argv[++i]!
    } else if (arg === '--poll-ms' && argv[i + 1]) {
      pollIntervalMs = parseIntArg(argv[++i], 3_000, '--poll-ms')
    } else if (arg === '--lease-ttl' && argv[i + 1]) {
      leaseTtlSeconds = parseIntArg(argv[++i], 300, '--lease-ttl')
    } else if (arg === '--instructions-file' && argv[i + 1]) {
      instructionsFile = path.resolve(argv[++i]!)
      explicitInstructionsFile = true
    } else if (arg === '--custom-cmd' && argv[i + 1]) {
      customCmd = argv[++i]!
    } else if (arg === '--log-file' && argv[i + 1]) {
      logFile = path.resolve(argv[++i]!)
    } else if (arg === '--max-concurrent' && argv[i + 1]) {
      maxConcurrentRuns = parseIntArg(argv[++i], 3, '--max-concurrent')
    } else if (arg === '--max-workers' && argv[i + 1]) {
      maxConcurrentWorkers = parseIntArg(argv[++i], 4, '--max-workers')
    } else if (arg === '--max-specialists-per-project' && argv[i + 1]) {
      maxConcurrentSpecialistsPerProject = parseIntArg(
        argv[++i],
        3,
        '--max-specialists-per-project',
      )
      explicitMaxSpecialists = true
    } else if (arg === '--isolation-profile' && argv[i + 1]) {
      isolationProfileId = argv[++i]!
      explicitIsolationProfile = true
    } else if (arg === '--strict-isolation') {
      strictIsolation = true
    } else if (arg === '--run-timeout-ms' && argv[i + 1]) {
      runTimeoutMs = parseIntArg(argv[++i], 1_800_000, '--run-timeout-ms')
    } else if (arg === '--once') {
      once = true
    } else if (arg === '--no-seed') {
      smartStartupSeed = false
    } else if (arg === '--no-coordinator-receipts') {
      emitCoordinatorReceipts = false
    } else if (arg === '--no-sse') {
      useSse = false
    } else if (arg === '--no-use-server') {
      useServer = false
    } else if (arg === '--store-api-url' && argv[i + 1]) {
      storeApiUrl = argv[++i]!.trim() || undefined
    } else if (arg === '--store-project-id' && argv[i + 1]) {
      storeProjectId = argv[++i]!.trim() || undefined
    } else if (arg === '--store-telemetry-token' && argv[i + 1]) {
      storeTelemetryToken = argv[++i]!.trim() || undefined
    } else if (arg === '--store-app-id' && argv[i + 1]) {
      storeAppId = argv[++i]!.trim() || undefined
    } else if (arg === '--executor-node-id' && argv[i + 1]) {
      executorNodeId = argv[++i]!.trim() || undefined
    } else if (arg === '--worker-id' && argv[i + 1]) {
      workerId = argv[++i]!.trim() || undefined
    } else if (arg === '--machine-label' && argv[i + 1]) {
      machineLabel = argv[++i]!.trim() || undefined
    } else if (arg === '--worker-tier' && argv[i + 1]) {
      workerTier = argv[++i]!.trim() || undefined
    } else if (arg === '--quota-pct' && argv[i + 1]) {
      const rawPct = argv[++i]!
      const parsedPct = parseQuotaPctOverride(rawPct)
      if (parsedPct === null) {
        throw new Error(`Invalid numeric value for --quota-pct: ${rawPct}`)
      }
      quotaPctOverride = parsedPct
    } else if (arg === '--quota-probe-cmd' && argv[i + 1]) {
      quotaProbeCmd = argv[++i]!.trim() || undefined
    } else if (arg === '--sandboxd') {
      sandboxdEnabled = true
    } else if (arg === '--sandboxd-strict') {
      sandboxdStrict = true
    } else if (arg === '--sandboxd-endpoint' && argv[i + 1]) {
      sandboxdEndpoint = argv[++i]!.trim().replace(/\/+$/, '') || sandboxdBase.endpoint
    } else if (arg === '--sandboxd-socket' && argv[i + 1]) {
      sandboxdSocketPath = argv[++i]!.trim() || undefined
    } else if (arg === '--sandboxd-network-mode' && argv[i + 1]) {
      const rawNet = argv[++i]!.trim().toLowerCase()
      if (rawNet !== 'none' && rawNet !== 'egress_allowlist') {
        throw new Error(
          `Unsupported --sandboxd-network-mode "${rawNet}". Expected none or egress_allowlist.`,
        )
      }
      sandboxdNetworkMode = rawNet
    } else if (arg === '--executor-display-name' && argv[i + 1]) {
      executorDisplayName = argv[++i]!.trim() || undefined
    } else if (arg === '--store-heartbeat-interval-ms' && argv[i + 1]) {
      storeHeartbeatIntervalMs = parseIntArg(
        argv[++i],
        30_000,
        '--store-heartbeat-interval-ms',
      )
    } else if (arg === '--standby-gate' && argv[i + 1]) {
      const rawGate = argv[++i]!.trim()
      standbyGatePath = rawGate ? path.resolve(rawGate) : undefined
    } else if (arg === '--standby-timeout-ms' && argv[i + 1]) {
      standbyTimeoutMs = parseIntArg(argv[++i], 60_000, '--standby-timeout-ms')
    } else if (
      (subcommand === 'signal-ack' || subcommand === 'signal-reply') &&
      arg &&
      !arg.startsWith('-') &&
      !ackSignalId
    ) {
      ackSignalId = arg.trim()
    }
  }

  if (subcommand === 'signal-wait') {
    if (!isSignalWaitSource(waitSourceRaw)) {
      throw new Error(
        `Unsupported --source "${waitSourceRaw}". Expected one of: auto, spool, sse.`,
      )
    }
    let minSeverity: PlatformSignalSeverity | undefined
    if (minSeverityRaw) {
      const normalized = minSeverityRaw.trim().toLowerCase()
      if (!isPlatformSignalSeverity(normalized)) {
        throw new Error(
          `Unsupported --min-severity "${minSeverityRaw}". Expected one of: critical, high, medium, low, info.`,
        )
      }
      minSeverity = normalized
    }
    const source: SignalWaitSource = waitSourceRaw
    if (source === 'sse' && (!url || !token)) {
      throw new Error('signal-wait --source sse requires AR_BRIDGE_URL (--url) and AR_BRIDGE_TOKEN (--token).')
    }
    return {
      mode: 'signal-wait',
      config: {
        source,
        spoolDir: resolveSignalSpoolDir({ spoolDir: spoolDirRaw, workDir: explicitWorkDir }, env),
        url: url || undefined,
        token: token || undefined,
        agentId,
        consumerId,
        afterSeq,
        topics: parseTopicsCsv(signalTopicsRaw),
        minSeverity,
        timeoutMs: Math.max(0, waitTimeoutMs),
        coalesceMs: Math.max(0, coalesceMs),
        includeLocalHooks,
      },
    }
  }

  if (subcommand === 'sidecar') {
    if (!url) {
      throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
    }
    if (!token) {
      throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
    }
    const normalizedSink = sidecarSinkRaw.trim().toLowerCase()
    if (!isSidecarSinkKind(normalizedSink)) {
      throw new Error(
        `Unsupported --sink "${sidecarSinkRaw}". Expected one of: spool, agentapi, agy-print.`,
      )
    }
    const sink: SidecarSinkKind = normalizedSink
    const severityStr = (minSeverityRaw ?? 'low').trim().toLowerCase()
    if (!isPlatformSignalSeverity(severityStr)) {
      throw new Error(
        `Unsupported --min-severity "${minSeverityRaw}". Expected one of: critical, high, medium, low, info.`,
      )
    }
    const normalizedTarget = targetConversationId?.trim()
    return {
      mode: 'sidecar',
      config: {
        url,
        token,
        agentId,
        spoolDir: resolveSignalSpoolDir({ spoolDir: spoolDirRaw, workDir: explicitWorkDir }, env),
        topics: parseTopicsCsv(signalTopicsRaw),
        minSeverity: severityStr,
        sink,
        targetConversationId: normalizedTarget || undefined,
        agentapiBin,
        agentapiModel: agentapiModel.trim() || DEFAULT_SIDECAR_AGENTAPI_MODEL,
        agyBin: signalAgyBin ?? agyBin,
        dangerouslySkipPermissions,
        autoAck,
        once,
        logFile,
      },
    }
  }

  if (subcommand === 'signal-ack') {
    if (!ackSignalId) {
      throw new Error('Missing signalId. Usage: agentrouter-bridge signal-ack <signalId> [--status acked|resolved] [--note <text>]')
    }
    if (!url) {
      throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
    }
    if (!token) {
      throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
    }
    const status = ackStatusRaw.trim().toLowerCase()
    if (status !== 'acked' && status !== 'resolved') {
      throw new Error(`Unsupported --status "${ackStatusRaw}". Expected acked or resolved.`)
    }
    return {
      mode: 'signal-ack',
      config: {
        url,
        token,
        agentId,
        signalId: ackSignalId,
        status,
        actorId: ackActorId,
        note: ackNote,
      },
    }
  }

  if (subcommand === 'signal-reply') {
    if (!ackSignalId) {
      throw new Error(
        'Missing signalId. Usage: agentrouter-bridge signal-reply <signalId> --message "<text>" [--audience agent_only|user_visible|all] [--notify-customer when_idle|next_turn|internal_only]',
      )
    }
    if (!url) {
      throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
    }
    if (!token) {
      throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
    }
    const trimmedMessage = (replyMessage ?? '').trim()
    if (!trimmedMessage) {
      throw new Error('Missing or empty --message (-m). Reply text (1..4000 chars) is required.')
    }
    if (trimmedMessage.length > 4000) {
      throw new Error('--message exceeds maximum length of 4000 characters.')
    }
    const audience = replyAudienceRaw.trim().toLowerCase()
    if (!isPlatformMessageAudience(audience)) {
      throw new Error(
        `Unsupported --audience "${replyAudienceRaw}". Expected one of: agent_only, user_visible, all.`,
      )
    }
    const notifyCustomer = replyNotifyCustomerRaw.trim().toLowerCase()
    if (!isPlatformNotifyCustomerPolicy(notifyCustomer)) {
      throw new Error(
        `Unsupported --notify-customer "${replyNotifyCustomerRaw}". Expected one of: when_idle, next_turn, internal_only.`,
      )
    }
    if (replyMaxAutoHops < 1 || replyMaxAutoHops > MAX_A2A_AUTO_HOPS) {
      throw new Error(
        `Invalid --max-auto-hops "${replyMaxAutoHops}". Expected an integer between 1 and ${MAX_A2A_AUTO_HOPS}.`,
      )
    }
    let status: 'acked' | 'resolved' | undefined
    if (replyStatusRaw !== undefined) {
      const normalizedStatus = replyStatusRaw.trim().toLowerCase()
      if (normalizedStatus !== 'acked' && normalizedStatus !== 'resolved') {
        throw new Error(`Unsupported --status "${replyStatusRaw}". Expected acked or resolved.`)
      }
      status = normalizedStatus
    }
    let threadStatus: 'open' | 'awaiting_user' | 'awaiting_platform' | 'resolved' | undefined
    if (replyThreadStatusRaw !== undefined) {
      const normalizedTs = replyThreadStatusRaw.trim().toLowerCase()
      if (
        normalizedTs !== 'open' &&
        normalizedTs !== 'awaiting_user' &&
        normalizedTs !== 'awaiting_platform' &&
        normalizedTs !== 'resolved'
      ) {
        throw new Error(
          `Unsupported --thread-status "${replyThreadStatusRaw}". Expected one of: open, awaiting_user, awaiting_platform, resolved.`,
        )
      }
      threadStatus = normalizedTs
    }
    const actorRole = replyActorRoleRaw.trim().toLowerCase()
    if (actorRole !== 'platform_agent' && actorRole !== 'operator') {
      throw new Error(
        `Unsupported --actor-role "${replyActorRoleRaw}". Expected platform_agent or operator.`,
      )
    }
    const normalizedAuthorName = replyAuthorName?.trim() || undefined
    const normalizedIdempotencyKey = replyIdempotencyKey?.trim() || undefined
    if (normalizedIdempotencyKey && normalizedIdempotencyKey.length > 128) {
      throw new Error('--idempotency-key exceeds maximum length of 128 characters.')
    }
    return {
      mode: 'signal-reply',
      config: {
        url,
        token,
        agentId,
        signalId: ackSignalId,
        message: trimmedMessage,
        audience,
        notifyCustomer,
        expectAgentReply: replyExpectAgentReply,
        maxAutoHops: replyMaxAutoHops,
        ...(status ? { status } : {}),
        ...(threadStatus ? { threadStatus } : {}),
        actorRole,
        actorId: ackActorId,
        ...(normalizedAuthorName ? { authorName: normalizedAuthorName } : {}),
        ...(normalizedIdempotencyKey ? { idempotencyKey: normalizedIdempotencyKey } : {}),
      },
    }
  }

  if (subcommand === 'watch' && drain) {
    return {
      mode: 'watch-drain',
      config: {
        workDir,
        pid: drainPid,
        reason: drainReason,
        wait: drainWait,
        timeoutMs: drainTimeoutMs,
        maxWaitMs: drainMaxWaitMs,
      },
    }
  }

  if (!url) {
    throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
  }
  if (!token) {
    throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
  }

  if (subcommand === 'watch') {
    if (!isWatchRunnerKind(runnerRaw)) {
      throw new Error(
        `Unsupported AR_WATCH_RUNNER "${runnerRaw}". Expected one of: agy, claude, codex, custom.`,
      )
    }
    if (!isWatchMode(watchModeRaw)) {
      throw new Error(
        `Unsupported AR_WATCH_MODE "${watchModeRaw}". Expected one of: dual, single.`,
      )
    }
    if (!isWatchWorkspaceMode(workspaceModeRaw)) {
      throw new Error(
        `Unsupported AR_WATCH_WORKSPACE_MODE "${workspaceModeRaw}". Expected one of: cloud_mcp, legacy_sync.`,
      )
    }
    const runner: WatchRunnerKind = runnerRaw
    const watchMode: WatchMode = watchModeRaw
    const workspaceMode: WatchWorkspaceMode = workspaceModeRaw
    if (runner === 'custom' && (!customCmd || !customCmd.trim())) {
      throw new Error('Runner "custom" requires AR_WATCH_CUSTOM_CMD (or --custom-cmd).')
    }
    const resolvedFrontdeskModel =
      frontdeskModel ?? (runner === 'agy' ? DEFAULT_FRONTDESK_AGY_MODEL : model)
    const resolvedWorkerModel =
      workerModel ?? model ?? (runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : undefined)

    return {
      mode: 'watch',
      config: {
        url,
        token,
        agentId,
        workDir,
        runner,
        mode: watchMode,
        workspaceMode,
        model,
        frontdeskModel: resolvedFrontdeskModel,
        workerModel: resolvedWorkerModel,
        effort,
        frontdeskEffort,
        pollIntervalMs: Math.max(250, pollIntervalMs),
        leaseTtlSeconds: Math.max(30, Math.min(3600, leaseTtlSeconds)),
        instructionsFile,
        customCmd,
        once,
        logFile,
        maxConcurrentRuns: Math.max(1, maxConcurrentRuns),
        maxConcurrentFrontdesk:
          maxConcurrentFrontdesk !== undefined ? Math.max(1, maxConcurrentFrontdesk) : undefined,
        maxConcurrentWorkers:
          maxConcurrentWorkers !== undefined ? Math.max(1, maxConcurrentWorkers) : undefined,
        maxConcurrentSpecialistsPerProject:
          maxConcurrentSpecialistsPerProject !== undefined
            ? Math.max(1, maxConcurrentSpecialistsPerProject)
            : undefined,
        isolationProfileId,
        strictIsolation,
        explicitOverrides: {
          runner: explicitRunner,
          frontdeskModel: explicitFrontdeskModel,
          workerModel: explicitWorkerModel,
          instructionsFile: explicitInstructionsFile,
          isolationProfileId: explicitIsolationProfile,
          maxConcurrentSpecialists: explicitMaxSpecialists,
        },
        runTimeoutMs: Math.max(0, runTimeoutMs),
        frontdeskTimeoutMs: Math.max(0, frontdeskTimeoutMs),
        frontdeskIdleStallMs: Math.max(0, frontdeskIdleStallMs),
        frontdeskWarmTtlMs: Math.max(0, frontdeskWarmTtlMs),
        agyBin,
        claudeBin,
        codexBin,
        agySkipPermissions,
        agyNoServer,
        useServer,
        useSse,
        smartStartupSeed,
        emitCoordinatorReceipts,
        storeApiUrl,
        storeProjectId,
        storeTelemetryToken,
        storeAppId,
        executorNodeId,
        executorDisplayName,
        ...(workerId ? { workerId } : {}),
        ...(machineLabel ? { machineLabel } : {}),
        ...(workerTier ? { workerTier } : {}),
        ...(quotaPctOverride !== null ? { quotaPctOverride } : {}),
        ...(quotaProbeCmd ? { quotaProbeCmd } : {}),
        authMode,
        ...(workerHeartbeatIntervalMs !== undefined ? { workerHeartbeatIntervalMs } : {}),
        ...(quotaProbeIntervalMs !== undefined ? { quotaProbeIntervalMs } : {}),
        ...(sandboxdEnabled || sandboxdStrict
          ? {
              sandboxd: {
                ...sandboxdBase,
                enabled: sandboxdEnabled,
                strict: sandboxdStrict,
                endpoint: sandboxdEndpoint,
                ...(sandboxdSocketPath ? { socketPath: sandboxdSocketPath } : {}),
                networkMode: sandboxdNetworkMode,
              },
            }
          : {}),
        storeHeartbeatIntervalMs,
        ...(standbyGatePath ? { standbyGatePath } : {}),
        ...(standbyTimeoutMs !== undefined
          ? { standbyTimeoutMs: Math.max(50, standbyTimeoutMs) }
          : {}),
      },
    }
  }

  const toolProfile = resolveToolProfile(toolProfileRaw, env)

  return {
    mode: 'run',
    config: { url, token, agentId, workDir, toolProfile },
  }
}

export async function executeWatchDrainCli(
  config: WatchDrainCliConfig,
  options: { isAliveFn?: (pid: number) => boolean; pollIntervalMs?: number } = {},
): Promise<WatchDrainCliResult> {
  const startedAt = Date.now()
  let targetPid: number | 'all' | undefined = config.pid

  if (targetPid === undefined) {
    const pidFilePath = path.join(config.workDir, 'watch.pid.json')
    try {
      const raw = await readFile(pidFilePath, 'utf8')
      const parsed = JSON.parse(raw) as Record<string, unknown>
      if (
        typeof parsed.nodePid === 'number' &&
        Number.isInteger(parsed.nodePid) &&
        parsed.nodePid > 0
      ) {
        targetPid = parsed.nodePid
      }
    } catch {
      // handled below
    }
    if (targetPid === undefined) {
      throw new Error(
        `Cannot resolve target Watch PID: pass --pid <pid> or ensure ${pidFilePath} contains a valid nodePid.`,
      )
    }
  }

  const markerPath = await writeDrainMarker(config.workDir, {
    targetPid,
    reason: config.reason ?? 'cli_drain',
    maxWaitMs: config.maxWaitMs ?? config.timeoutMs,
  })

  if (!config.wait || targetPid === 'all') {
    return {
      drained: false,
      signaled: true,
      targetPid,
      markerPath,
      elapsedMs: Math.max(0, Date.now() - startedAt),
    }
  }

  const checkAlive = options.isAliveFn ?? isProcessAlive
  const pollMs = Math.max(20, options.pollIntervalMs ?? 200)
  const deadlineMs = startedAt + Math.max(0, config.timeoutMs)

  while (true) {
    if (!checkAlive(targetPid)) {
      return {
        drained: true,
        signaled: true,
        targetPid,
        markerPath,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      }
    }
    const remainingMs = deadlineMs - Date.now()
    if (remainingMs <= 0) {
      return {
        drained: false,
        signaled: true,
        timedOut: true,
        targetPid,
        markerPath,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      }
    }
    await sleep(Math.min(pollMs, remainingMs))
  }
}

export async function runBridgeCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv)
  if (parsed.mode === 'help') {
    process.stderr.write(HELP_TEXT)
    return
  }
  if (parsed.mode === 'version') {
    process.stderr.write('agentrouter-bridge 0.1.0\n')
    return
  }

  if (parsed.mode === 'doc-assemble') {
    const result = await runSandboxDocAssemble(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return
  }

  if (parsed.mode === 'doc-ci') {
    const result = await runSandboxDocCi(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    if (!result.ok) process.exitCode = 1
    return
  }

  if (parsed.mode === 'doc-diagram') {
    const result = await runSandboxDocDiagram(parsed.config)
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
    return
  }

  if (parsed.mode === 'watch-drain') {
    const result = await executeWatchDrainCli(parsed.config)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.timedOut) {
      process.exitCode = 1
    }
    return
  }

  if (parsed.mode === 'sidecar') {
    const sidecar = new AgentSignalSidecar({ config: parsed.config })
    let shuttingDown = false
    const handleSignal = () => {
      if (shuttingDown) return
      shuttingDown = true
      void sidecar.stop().finally(() => {
        process.exit(0)
      })
    }
    process.once('SIGINT', handleSignal)
    process.once('SIGTERM', handleSignal)
    const summary = await sidecar.start()
    if (parsed.config.once && summary) {
      process.stdout.write(`${JSON.stringify(summary)}\n`)
    }
    return
  }

  if (parsed.mode === 'signal-wait') {
    const abortController = new AbortController()
    const handleSignal = () => {
      abortController.abort()
    }
    process.once('SIGINT', handleSignal)
    process.once('SIGTERM', handleSignal)
    try {
      const resolvedSource = await resolveSignalWaitSource(parsed.config)
      const envIdleMs = Number(process.env.AR_SIGNAL_SSE_IDLE_TIMEOUT_MS)
      const idleTimeoutMs =
        Number.isFinite(envIdleMs) && envIdleMs >= 20 ? Math.floor(envIdleMs) : DEFAULT_SSE_IDLE_TIMEOUT_MS
      const result =
        resolvedSource === 'sse'
          ? await waitForSignalsSseWithWatchdog(parsed.config, {
              signal: abortController.signal,
              idleTimeoutMs,
            })
          : await waitForSignals(parsed.config, { signal: abortController.signal })
      process.stdout.write(`${JSON.stringify(result)}\n`)
      if (result.interrupted) {
        process.exitCode = 130
      } else if (result.timedOut) {
        process.exitCode = 124
      } else if (!result.ok) {
        process.exitCode = 1
      }
    } finally {
      process.off('SIGINT', handleSignal)
      process.off('SIGTERM', handleSignal)
    }
    return
  }

  if (parsed.mode === 'signal-ack') {
    const result = await executeSignalAck(parsed.config)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }

  if (parsed.mode === 'signal-reply') {
    const result = await executeSignalReply(parsed.config)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return
  }

  if (parsed.mode === 'op-mcp') {
    const opClient = new OperatorControlPlaneClient({
      baseUrl: parsed.connection.baseUrl,
      operatorToken: parsed.connection.operatorToken,
      actor: parsed.connection.actor,
    })
    const opServer = createOperatorMcpServer({ client: opClient })
    const shutdown = () => {
      process.exit(0)
    }
    process.once('SIGINT', shutdown)
    process.once('SIGTERM', shutdown)
    await opServer.start()
    return
  }

  if (
    parsed.mode === 'op-pulse' ||
    parsed.mode === 'op-fleet' ||
    parsed.mode === 'op-audit' ||
    parsed.mode === 'op-grant' ||
    parsed.mode === 'op-override' ||
    parsed.mode === 'op-control'
  ) {
    const result = await executeOperatorCli(parsed)
    process.stdout.write(`${result.output}\n`)
    return
  }

  if (parsed.mode === 'watch') {
    const daemon = new AgentWatchDaemon({ config: parsed.config })
    let hardStopping = false
    const handleHardStop = () => {
      if (hardStopping) return
      hardStopping = true
      void daemon.stop().finally(() => {
        process.exit(0)
      })
    }
    const handleGracefulDrain = (reason: string) => {
      if (hardStopping) return
      if (daemon.isDraining()) {
        handleHardStop()
        return
      }
      void daemon.drain({ reason }).finally(() => {
        process.exit(0)
      })
    }
    process.on('SIGINT', handleHardStop)
    process.on('SIGTERM', () => handleGracefulDrain('sigterm'))
    if (process.platform !== 'win32') {
      process.on('SIGUSR2', () => handleGracefulDrain('sigusr2'))
    }
    await daemon.start()
    return
  }

  const { config } = parsed
  const mcpWorkerId =
    process.env.AR_WATCH_WORKER_ID?.trim() ||
    process.env.AGENTROUTER_WORKER_ID?.trim() ||
    undefined
  const client = new AgentBridgeClient({
    baseUrl: config.url,
    token: config.token,
    agentId: config.agentId,
    ...(mcpWorkerId ? { workerId: mcpWorkerId, executorId: mcpWorkerId } : {}),
  })
  const envProjectId = process.env.AR_PROJECT_ID?.trim()
  const envLeaseEpochRaw = process.env.AR_LEASE_EPOCH?.trim()
  if (envProjectId && envLeaseEpochRaw && /^\d+$/.test(envLeaseEpochRaw)) {
    client.setProjectLeaseEpoch(envProjectId, Number(envLeaseEpochRaw))
  }
  const heartbeats = new HeartbeatManager(client, {
    onError: (projectId, err) => {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), [config.token])
      process.stderr.write(`[agent-bridge] heartbeat error (${projectId}): ${msg}\n`)
    },
  })
  const tools = createBridgeTools(
    {
      client,
      heartbeats,
      workDir: config.workDir,
      toolProfile: config.toolProfile,
    },
    { profile: config.toolProfile },
  )
  const server = new McpStdioServer({
    tools,
    toolProfile: config.toolProfile,
    onClose: () => {
      heartbeats.stopAll()
    },
  })

  const shutdown = () => {
    heartbeats.stopAll()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  await server.start()
}

// Execute only when run directly as the main entrypoint.
const isDirectMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectMain) {
  runBridgeCli().catch(async (err) => {
    const raw = err instanceof Error ? err.message : String(err)
    const cliArgs = process.argv.slice(2)
    const argvSecrets: string[] = []
    for (let i = 0; i < cliArgs.length; i += 1) {
      const a = cliArgs[i]!
      if (a === '--token' || a === '--operator-token' || a === '--store-telemetry-token') {
        const next = cliArgs[i + 1]
        if (next) argvSecrets.push(next)
      } else if (
        a.startsWith('--token=') ||
        a.startsWith('--operator-token=') ||
        a.startsWith('--store-telemetry-token=')
      ) {
        const val = a.slice(a.indexOf('=') + 1)
        if (val) argvSecrets.push(val)
      }
    }
    const safe = redactSecrets(
      raw,
      [
        process.env.AR_BRIDGE_TOKEN ?? '',
        process.env.AR_OPERATOR_TOKEN ?? '',
        process.env.AR_ADMIN_TOKEN ?? '',
        process.env.AR_STORE_TELEMETRY_TOKEN ?? '',
        process.env.AGENTROUTER_SANDBOXD_TOKEN_SECRET ?? '',
        process.env.SANDBOXD_TOKEN_SECRET ?? '',
        ...argvSecrets,
      ].filter(Boolean),
    )
    if (cliArgs[0] === 'watch') {
      const logFileEnv = process.env.AR_WATCH_LOG_FILE?.trim()
      const workDirEnv = process.env.AR_WORK_DIR?.trim()
      const logPath =
        logFileEnv || (workDirEnv ? path.join(path.resolve(workDirEnv), 'watch.log') : null)
      if (logPath) {
        try {
          await mkdir(path.dirname(logPath), { recursive: true })
          const line = `[${new Date().toISOString()}] [ERROR] watch_fatal pid=${process.pid} error=${JSON.stringify(safe.replace(/\s+/g, ' ').trim().slice(0, 500))}\n`
          await appendFile(logPath, line, 'utf8')
        } catch {
          // Best-effort fatal log append
        }
      }
    }
    process.stderr.write(`[agent-bridge] fatal: ${safe}\n`)
    process.exit(1)
  })
}
