#!/usr/bin/env node
// AgentRouter Business Container Bridge CLI & MCP stdio server.
// Usage:
//   AR_BRIDGE_URL=https://your-container.example.com AR_BRIDGE_TOKEN=ar_brg_xxx node packages/agent-bridge/src/cli.ts
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { AgentBridgeClient } from './client.ts'
import { HeartbeatManager } from './heartbeat.ts'
import { McpStdioServer } from './mcp-server.ts'
import { createBridgeTools } from './tools.ts'

export interface BridgeCliConfig {
  url: string
  token: string
  agentId: string
  workDir: string
}

const HELP_TEXT = `agentrouter-bridge (ABP v1 MCP stdio server)

Environment variables (or CLI flags):
  AR_BRIDGE_URL   / --url <url>        Base URL of the Business Container (required)
  AR_BRIDGE_TOKEN / --token <token>    Scoped Bearer token for Agent Bridge (required)
  AR_AGENT_ID     / --agent-id <id>    Agent identifier (default: local-<hostname>)
  AR_WORK_DIR     / --work-dir <dir>   Local sandbox directory (default: ./ar-work)
  --help                               Show this help
  --version                            Print version
`

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env,
): { mode: 'run'; config: BridgeCliConfig } | { mode: 'help' | 'version' } {
  let url = env.AR_BRIDGE_URL ?? ''
  let token = env.AR_BRIDGE_TOKEN ?? ''
  let agentId = env.AR_AGENT_ID ?? `local-${os.hostname()}`
  let workDir = env.AR_WORK_DIR ?? path.resolve(process.cwd(), 'ar-work')

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--help' || arg === '-h') return { mode: 'help' }
    if (arg === '--version' || arg === '-v') return { mode: 'version' }
    if (arg === '--url' && argv[i + 1]) {
      url = argv[++i]!
    } else if (arg === '--token' && argv[i + 1]) {
      token = argv[++i]!
    } else if (arg === '--agent-id' && argv[i + 1]) {
      agentId = argv[++i]!
    } else if (arg === '--work-dir' && argv[i + 1]) {
      workDir = path.resolve(argv[++i]!)
    }
  }

  if (!url) {
    throw new Error('Missing AR_BRIDGE_URL (or --url). Run with --help for usage.')
  }
  if (!token) {
    throw new Error('Missing AR_BRIDGE_TOKEN (or --token). Run with --help for usage.')
  }

  return {
    mode: 'run',
    config: { url, token, agentId, workDir },
  }
}

export async function runBridgeCli(argv: string[] = process.argv.slice(2)): Promise<void> {
  const parsed = parseCliArgs(argv)
  if (parsed.mode !== 'run') {
    if (parsed.mode === 'help') {
      process.stderr.write(HELP_TEXT)
    } else {
      process.stderr.write('agentrouter-bridge 0.1.0\n')
    }
    return
  }

  const { config } = parsed
  const client = new AgentBridgeClient({
    baseUrl: config.url,
    token: config.token,
    agentId: config.agentId,
  })
  const heartbeats = new HeartbeatManager(client, {
    onError: (projectId, err) => {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[agent-bridge] heartbeat error (${projectId}): ${msg}\n`)
    },
  })
  const tools = createBridgeTools({
    client,
    heartbeats,
    workDir: config.workDir,
  })
  const server = new McpStdioServer({
    tools,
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
  runBridgeCli().catch((err) => {
    process.stderr.write(`[agent-bridge] fatal: ${err instanceof Error ? err.message : String(err)}\n`)
    process.exit(1)
  })
}
