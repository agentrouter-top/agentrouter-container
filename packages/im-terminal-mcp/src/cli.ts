#!/usr/bin/env node
// Generic Matrix terminal MCP stdio CLI entrypoint.
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadTerminalConfig, type TerminalCliOverrides } from './identity.ts'
import { McpStdioServer } from './mcp-server.ts'
import { ImTerminalRuntime } from './runtime.ts'
import { redactSecret } from './sanitize.ts'
import { createImTerminalTools } from './tools.ts'

const HELP_TEXT = `im-terminal-mcp 0.1.0 - Generic Matrix Client-Server API v3 terminal MCP server

Usage:
  im-terminal-mcp [options]

Options:
  --env-file <path>          Explicit terminal credential .env file (IM_TERMINAL_ENV_FILE)
  --homeserver <url>         Matrix homeserver base URL (IM_HOMESERVER)
  --access-token-file <path> File containing Matrix device access token (IM_ACCESS_TOKEN_FILE)
  --state-file <path>        Cursor/handled-events state JSON file (IM_STATE_FILE)
  --state-dir <path>         Directory for per-(user,device) state files (IM_STATE_DIR)
  --subscribe-types <csv>    Alert event types that trigger wake-up (IM_SUBSCRIBE_TYPES)
  --task-senders <csv>       Optional allowlist of task sender user IDs (IM_TASK_SENDERS)
  --help, -h                 Show this help text
  --version, -v              Show version
`

export type ParsedCliCommand =
  | { mode: 'help' }
  | { mode: 'version' }
  | { mode: 'mcp'; overrides: TerminalCliOverrides }

export function parseCliArgs(argv: string[]): ParsedCliCommand {
  const overrides: TerminalCliOverrides = {}
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { mode: 'help' }
    if (arg === '--version' || arg === '-v') return { mode: 'version' }
    if (arg === 'mcp') continue

    const next = argv[i + 1]
    if (arg === '--env-file' && next) {
      overrides.envFile = next
      i += 1
    } else if (arg === '--homeserver' && next) {
      overrides.homeserver = next
      i += 1
    } else if (arg === '--access-token-file' && next) {
      overrides.accessTokenFile = next
      i += 1
    } else if (arg === '--state-file' && next) {
      overrides.stateFile = next
      i += 1
    } else if (arg === '--state-dir' && next) {
      overrides.stateDir = next
      i += 1
    } else if (arg === '--subscribe-types' && next) {
      overrides.subscribedAlertTypes = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else if (arg === '--task-senders' && next) {
      overrides.authorizedTaskSenders = next.split(',').map((s) => s.trim()).filter(Boolean)
      i += 1
    } else {
      throw new Error(`Unknown or incomplete CLI option: ${arg}`)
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

export async function runCli(argv: string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const parsed = parseCliArgs(argv)
  if (parsed.mode === 'help') {
    process.stderr.write(HELP_TEXT)
    return
  }
  if (parsed.mode === 'version') {
    process.stderr.write('im-terminal-mcp 0.1.0\n')
    return
  }

  const configResult = loadTerminalConfig(env, parsed.overrides)
  const runtime = new ImTerminalRuntime(configResult)
  const server = new McpStdioServer({
    tools: createImTerminalTools(runtime),
    redactionSecret: runtime.getRedactionSecret(),
  })
  await server.start()
}

if (isDirectEntrypoint(process.argv[1], import.meta.url)) {
  runCli().catch((err) => {
    const raw = err instanceof Error ? err.message : String(err)
    const safe = redactSecret(raw, process.env.IM_ACCESS_TOKEN)
    process.stderr.write(`[im-terminal-mcp] fatal: ${safe}\n`)
    process.exit(1)
  })
}
