#!/usr/bin/env node
// Unified Matrix Client-Server API v3 terminal CLI & stdio MCP server.
// Subcommands:
//   mcp (default)  - stdio JSON-RPC 2.0 MCP server (6 orthogonal tools)
//   watch          - zero-token single-shot /sync signal watcher with --takeover lock preemption
//   check-unread   - one-shot unread actionable signal drain (--peek for read-only)
//   reply          - send single or queued multi-message reply with Pre-send Freshness Guard
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  loadTerminalConfig,
  parseAlertSeverities,
  type TerminalCliOverrides,
} from './identity.ts'
import { McpStdioServer } from './mcp-server.ts'
import { DEFAULT_SEGMENT_DELAY_MS, DEFAULT_WATCH_SYNC_TIMEOUT_MS, ImTerminalRuntime } from './runtime.ts'
import { redactSecret } from './sanitize.ts'
import { createImTerminalTools } from './tools.ts'

const HELP_TEXT = `im-terminal-mcp 0.2.0 - Unified Matrix Client-Server API v3 terminal MCP & watcher CLI

Usage:
  im-terminal-mcp [mcp] [common-options]
  im-terminal-mcp watch [--takeover] [--include-backlog] [--timeout-ms <ms>] [--max-wait-ms <ms>] [common-options]
  im-terminal-mcp check-unread [--peek] [--room <id|alias|shortcut>] [common-options]
  im-terminal-mcp reply --room <id|alias|dm|supply|feedback|infra> (--body "<text>" ... | --messages-file <json>) [reply-options] [common-options]

Common Options:
  --env-file <path>                 Explicit terminal credential .env file (IM_TERMINAL_ENV_FILE)
  --homeserver <url>                Matrix homeserver base URL (IM_HOMESERVER)
  --access-token-file <path>        File containing Matrix device access token (IM_ACCESS_TOKEN_FILE)
  --state-file, --cursor-file <p>   Cursor/handled-events state JSON file (IM_STATE_FILE)
  --state-dir <path>                Directory for per-(user,device) state files (IM_STATE_DIR)
  --media-dir <path>                Directory for downloaded mxc:// media attachments (IM_MEDIA_DIR)
  --lock-file <path>                Single-instance watcher lock file (IM_LOCK_FILE)
  --topology-file <path>            Optional room topology JSON file for shortcuts (IM_TOPOLOGY_FILE)
  --subscribe-types <csv>           Alert event types that trigger wake-up (IM_SUBSCRIBE_TYPES)
  --task-senders <csv>              Optional allowlist of task sender user IDs (IM_TASK_SENDERS)
  --waking-alert-severities <csv|*> Allowed alert severities (default: CRITICAL,HIGH; * = all)
  --ignore-recovered-alerts         Suppress alerts with state="recovered" (default: true)
  --no-ignore-recovered-alerts      Allow alerts with state="recovered"
  --ignore-dev-alerts               Suppress alerts with env="dev" (default: true)
  --no-ignore-dev-alerts            Allow alerts with env="dev"
  --help, -h                        Show this help text
  --version, -v                     Show version

Reply Options:
  --room <target>                   Room ID (!id:server), #alias, or shortcut (dm|supply|feedback|infra)
  --body "<text>"                   Message body (repeatable for queued multi-message reply)
  --messages-file <json>            JSON file containing string[] or { "messages": string[] }
  --ack <eventId>                   Event ID to reply to and mark handled
  --expect-latest <eventId>         Pre-send Freshness Guard baseline event ID
  --force                           Bypass Pre-send Freshness Guard checks
  --segment-delay-ms <ms>           Delay between queued segments (default: 800)
  --with-result / --no-result       Emit companion top.agentrouter.result (default: true if --ack set)
  --msgtype <m.text|m.notice>       Explicit message type override
  --outcome <status>                Result status field for top.agentrouter.result (default: ok)
  --mention <userId>                Explicit Matrix user ID to mention (repeatable)
  --txn-id <id>                     Optional idempotent transaction ID / base txnId
`

export type ParsedCliCommand =
  | { mode: 'help' }
  | { mode: 'version' }
  | { mode: 'mcp'; overrides: TerminalCliOverrides }
  | {
      mode: 'watch'
      overrides: TerminalCliOverrides
      takeover: boolean
      includeBacklog: boolean
      timeoutMs: number
      maxWaitMs?: number
      roomIds: string[]
    }
  | {
      mode: 'check-unread'
      overrides: TerminalCliOverrides
      peek: boolean
      roomIds: string[]
    }
  | {
      mode: 'reply'
      overrides: TerminalCliOverrides
      room: string
      bodies: string[]
      messagesFile?: string
      ackEventId?: string
      expectedLatestEventId?: string
      force: boolean
      segmentDelayMs: number
      withResult?: boolean
      msgtype?: 'm.text' | 'm.notice'
      outcome: string
      mentions: string[]
      txnId?: string
    }

function parseNonNegativeNumber(raw: string, flagName: string): number {
  const num = Number(raw)
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid numeric value for ${flagName}: "${raw}" (expected non-negative number).`)
  }
  return num
}

export function loadMessagesFromFile(filePath: string): string[] {
  const resolved = path.resolve(filePath)
  const raw = readFileSync(resolved, 'utf8')
  const parsed: unknown = JSON.parse(raw)
  let list: unknown
  if (Array.isArray(parsed)) {
    list = parsed
  } else if (parsed && typeof parsed === 'object' && Array.isArray((parsed as Record<string, unknown>).messages)) {
    list = (parsed as Record<string, unknown>).messages
  } else {
    throw new Error(`--messages-file (${resolved}) must contain a JSON array of strings or { "messages": string[] }.`)
  }
  const segments = (list as unknown[]).map((item) => {
    if (typeof item !== 'string' || item.trim().length === 0) {
      throw new Error(`--messages-file (${resolved}) contains a non-string or empty segment.`)
    }
    return item
  })
  if (segments.length === 0) {
    throw new Error(`--messages-file (${resolved}) must contain at least one message segment.`)
  }
  return segments
}

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  const overrides: TerminalCliOverrides = {}
  let mode: 'mcp' | 'watch' | 'check-unread' | 'reply' = 'mcp'
  let modeSet = false

  // Watch & check-unread options
  let takeover = false
  let includeBacklog = false
  let timeoutMs = DEFAULT_WATCH_SYNC_TIMEOUT_MS
  let maxWaitMs: number | undefined
  let peek = false
  const watchRoomIds: string[] = []

  // Reply options
  let room = ''
  const bodies: string[] = []
  let messagesFile: string | undefined
  let ackEventId: string | undefined
  let expectedLatestEventId: string | undefined
  let force = false
  let segmentDelayMs = DEFAULT_SEGMENT_DELAY_MS
  let withResult: boolean | undefined
  let msgtype: 'm.text' | 'm.notice' | undefined
  let outcome = 'ok'
  const mentions: string[] = []
  let txnId: string | undefined

  const requireValue = (flag: string, next: string | undefined): string => {
    if (next === undefined) {
      throw new Error(`Missing value for CLI option: ${flag}`)
    }
    return next
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!
    if (arg === '--help' || arg === '-h') return { mode: 'help' }
    if (arg === '--version' || arg === '-v') return { mode: 'version' }

    if (!modeSet && (arg === 'mcp' || arg === 'watch' || arg === 'check-unread' || arg === 'reply')) {
      mode = arg
      modeSet = true
      continue
    }

    const next = argv[i + 1]

    // Common options
    if (arg === '--env-file') {
      overrides.envFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--homeserver') {
      overrides.homeserver = requireValue(arg, next)
      i += 1
    } else if (arg === '--access-token-file') {
      overrides.accessTokenFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--state-file' || arg === '--cursor-file') {
      overrides.stateFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--state-dir') {
      overrides.stateDir = requireValue(arg, next)
      i += 1
    } else if (arg === '--media-dir') {
      overrides.mediaDir = requireValue(arg, next)
      i += 1
    } else if (arg === '--lock-file') {
      overrides.lockFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--topology-file') {
      overrides.topologyFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--subscribe-types') {
      overrides.subscribedAlertTypes = requireValue(arg, next)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      i += 1
    } else if (arg === '--task-senders') {
      overrides.authorizedTaskSenders = requireValue(arg, next)
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
      i += 1
    } else if (arg === '--waking-alert-severities') {
      overrides.wakingAlertSeverities = parseAlertSeverities(requireValue(arg, next)) ?? null
      i += 1
    } else if (arg === '--ignore-recovered-alerts') {
      overrides.ignoreRecoveredAlerts = true
    } else if (arg === '--no-ignore-recovered-alerts') {
      overrides.ignoreRecoveredAlerts = false
    } else if (arg === '--ignore-dev-alerts') {
      overrides.ignoreDevAlerts = true
    } else if (arg === '--no-ignore-dev-alerts') {
      overrides.ignoreDevAlerts = false
    }
    // Watch / check-unread options
    else if (arg === '--takeover') {
      takeover = true
    } else if (arg === '--include-backlog') {
      includeBacklog = true
    } else if (arg === '--timeout-ms') {
      timeoutMs = parseNonNegativeNumber(requireValue(arg, next), arg)
      i += 1
    } else if (arg === '--max-wait-ms') {
      maxWaitMs = parseNonNegativeNumber(requireValue(arg, next), arg)
      i += 1
    } else if (arg === '--peek') {
      peek = true
    }
    // Reply options (and --room shared with watch/check-unread)
    else if (arg === '--room') {
      const val = requireValue(arg, next)
      room = val
      watchRoomIds.push(val)
      i += 1
    } else if (arg === '--body') {
      bodies.push(requireValue(arg, next))
      i += 1
    } else if (arg === '--messages-file') {
      messagesFile = requireValue(arg, next)
      i += 1
    } else if (arg === '--ack') {
      ackEventId = requireValue(arg, next)
      i += 1
    } else if (arg === '--expect-latest') {
      expectedLatestEventId = requireValue(arg, next)
      i += 1
    } else if (arg === '--force') {
      force = true
    } else if (arg === '--segment-delay-ms') {
      segmentDelayMs = parseNonNegativeNumber(requireValue(arg, next), arg)
      i += 1
    } else if (arg === '--with-result') {
      withResult = true
    } else if (arg === '--no-result') {
      withResult = false
    } else if (arg === '--msgtype') {
      const val = requireValue(arg, next)
      if (val !== 'm.text' && val !== 'm.notice') {
        throw new Error(`Invalid --msgtype "${val}". Expected "m.text" or "m.notice".`)
      }
      msgtype = val
      i += 1
    } else if (arg === '--outcome') {
      outcome = requireValue(arg, next)
      i += 1
    } else if (arg === '--mention') {
      mentions.push(requireValue(arg, next))
      i += 1
    } else if (arg === '--txn-id') {
      txnId = requireValue(arg, next)
      i += 1
    } else {
      throw new Error(`Unknown or incomplete CLI option: ${arg}`)
    }
  }

  if (mode === 'watch') {
    return {
      mode: 'watch',
      overrides,
      takeover,
      includeBacklog,
      timeoutMs,
      maxWaitMs,
      roomIds: watchRoomIds,
    }
  }

  if (mode === 'check-unread') {
    return {
      mode: 'check-unread',
      overrides,
      peek,
      roomIds: watchRoomIds,
    }
  }

  if (mode === 'reply') {
    if (!room.trim()) {
      throw new Error('reply requires --room <id|alias|dm|supply|feedback|infra>.')
    }
    if (bodies.length > 0 && messagesFile) {
      throw new Error('reply accepts either --body or --messages-file, not both.')
    }
    if (bodies.length === 0 && !messagesFile) {
      throw new Error('reply requires at least one --body "<text>" or --messages-file <json>.')
    }
    return {
      mode: 'reply',
      overrides,
      room: room.trim(),
      bodies,
      messagesFile,
      ackEventId,
      expectedLatestEventId,
      force,
      segmentDelayMs,
      withResult,
      msgtype,
      outcome,
      mentions,
      txnId,
    }
  }

  return { mode: 'mcp', overrides }
}

export function isDirectEntrypoint(argv1: string | undefined, metaUrl: string): boolean {
  if (!argv1) return false
  try {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl))
  } catch {
    return false
  }
}

export async function runCli(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
  options?: { fetchImpl?: typeof fetch; stdout?: NodeJS.WritableStream; stderr?: NodeJS.WritableStream },
): Promise<number> {
  const stdout = options?.stdout ?? process.stdout
  const stderr = options?.stderr ?? process.stderr
  const parsed = parseCliArgs(argv)

  if (parsed.mode === 'help') {
    stderr.write(HELP_TEXT)
    return 0
  }
  if (parsed.mode === 'version') {
    stderr.write('im-terminal-mcp 0.2.0\n')
    return 0
  }

  const configResult = loadTerminalConfig(env, parsed.overrides)
  const runtime = new ImTerminalRuntime(configResult, { fetchImpl: options?.fetchImpl })

  if (parsed.mode === 'mcp') {
    const server = new McpStdioServer({
      version: '0.2.0',
      tools: createImTerminalTools(runtime),
      redactionSecret: runtime.getRedactionSecret(),
    })
    await server.start()
    return 0
  }

  const sigController = new AbortController()
  const onSignal = (): void => sigController.abort()
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)

  try {
    if (parsed.mode === 'check-unread') {
      const res = await runtime.checkUnread({
        peek: parsed.peek,
        roomIds: parsed.roomIds.length > 0 ? parsed.roomIds : undefined,
        signal: sigController.signal,
      })
      stdout.write(`${JSON.stringify(res)}\n`)
      return 0
    }

    if (parsed.mode === 'watch') {
      const res = await runtime.watchSignals({
        takeover: parsed.takeover,
        includeBacklog: parsed.includeBacklog,
        timeoutMs: parsed.timeoutMs,
        maxWaitMs: parsed.maxWaitMs,
        roomIds: parsed.roomIds.length > 0 ? parsed.roomIds : undefined,
        signal: sigController.signal,
      })
      stdout.write(`${JSON.stringify(res)}\n`)
      return res.status === 'locked' ? 2 : 0
    }

    // parsed.mode === 'reply'
    const segments = parsed.messagesFile ? loadMessagesFromFile(parsed.messagesFile) : parsed.bodies
    const res = await runtime.reply({
      room: parsed.room,
      body: segments.length === 1 ? segments[0] : undefined,
      messages: segments.length > 1 ? segments : undefined,
      ackEventId: parsed.ackEventId,
      expectedLatestEventId: parsed.expectedLatestEventId,
      force: parsed.force,
      segmentDelayMs: parsed.segmentDelayMs,
      withResult: parsed.withResult,
      msgtype: parsed.msgtype,
      outcome: parsed.outcome,
      mentions: parsed.mentions.length > 0 ? parsed.mentions : undefined,
      txnId: parsed.txnId,
      signal: sigController.signal,
    })
    stdout.write(`${JSON.stringify(res)}\n`)
    return res.ok ? 0 : 3
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  }
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  runCli()
    .then((code) => {
      process.exitCode = code
    })
    .catch((err) => {
      const raw = err instanceof Error ? err.message : String(err)
      const safe = redactSecret(raw, process.env.IM_ACCESS_TOKEN)
      process.stderr.write(`${JSON.stringify({ status: 'error', error: safe })}\n`)
      process.exitCode = 1
    })
}
