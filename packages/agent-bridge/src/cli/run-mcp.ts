// MCP stdio server & Operator MCP stdio server runners for `agentrouter-bridge`.
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { AgentBridgeClient } from '../client.ts'
import { HeartbeatManager } from '../heartbeat.ts'
import { McpStdioServer } from '../mcp-server.ts'
import { OperatorControlPlaneClient } from '../operator-client.ts'
import { createOperatorMcpServer } from '../operator-mcp.ts'
import { createBridgeTools } from '../tools.ts'
import { LEASE_CONTEXT_FILENAME, redactSecrets, type PersistedLeaseContext } from '../watch.ts'
import type { BridgeCliConfig } from './parse-shared.ts'

export interface LeaseContextTokenRefresherOptions {
  fallbackToken: string
  projectId?: string
  sandboxDir?: string
  onLeaseEpoch?: (projectId: string, leaseEpoch: number) => void
  onTokenRefreshed?: (token: string) => void
}

export interface LeaseContextTokenRefresher {
  getToken: () => string
  getRedactedSecrets: () => string[]
}

/**
 * Lightweight mtime-cached `.ar-lease-context.json` refresher for Watch-spawned MCP child processes.
 * Allows long-lived child MCP processes to pick up renewed project-scoped lease tokens written by
 * the parent Watch daemon without ever needing global `BRIDGE_TOKEN` in child environment.
 */
export function createLeaseContextTokenRefresher(
  options: LeaseContextTokenRefresherOptions,
): LeaseContextTokenRefresher {
  const projectId = options.projectId?.trim() || ''
  const sandboxDir = options.sandboxDir?.trim() || ''
  const leaseContextPath =
    projectId && sandboxDir ? path.join(sandboxDir, LEASE_CONTEXT_FILENAME) : ''
  let lastMtimeMs = -1
  let cachedToken = options.fallbackToken
  const seenTokens = new Set<string>(options.fallbackToken ? [options.fallbackToken] : [])

  const getToken = (): string => {
    if (!leaseContextPath) return cachedToken
    try {
      const st = statSync(leaseContextPath)
      if (st.mtimeMs !== lastMtimeMs) {
        lastMtimeMs = st.mtimeMs
        const raw = readFileSync(leaseContextPath, 'utf8')
        const parsed = JSON.parse(raw) as Partial<PersistedLeaseContext>
        if (parsed.projectId === projectId) {
          if (typeof parsed.leaseToken === 'string' && parsed.leaseToken.trim().length > 0) {
            const nextToken = parsed.leaseToken.trim()
            if (nextToken !== cachedToken) {
              cachedToken = nextToken
              seenTokens.add(nextToken)
              options.onTokenRefreshed?.(nextToken)
            }
          }
          if (
            typeof parsed.leaseEpoch === 'number' &&
            Number.isInteger(parsed.leaseEpoch) &&
            parsed.leaseEpoch >= 0
          ) {
            options.onLeaseEpoch?.(projectId, parsed.leaseEpoch)
          }
        }
      }
    } catch {
      // Missing or transiently unavailable lease context file: keep current scoped token.
    }
    return cachedToken
  }

  return {
    getToken,
    getRedactedSecrets: () => [...seenTokens],
  }
}

export async function runBridgeMcpServer(config: BridgeCliConfig): Promise<void> {
  const mcpWorkerId =
    process.env.AR_WATCH_WORKER_ID?.trim() ||
    process.env.AGENTROUTER_WORKER_ID?.trim() ||
    undefined
  const bindSource =
    process.env.AR_WATCH_MCP_FORCE_ENV === '1' && process.env.AR_WATCH_BRIDGE_URL?.trim()
      ? 'watch_forced'
      : process.env.AR_WATCH_BRIDGE_URL?.trim()
        ? 'watch_env'
        : 'cli_or_env'
  let safeOrigin = config.url
  try {
    safeOrigin = new URL(config.url).origin
  } catch {
    safeOrigin = '<invalid-url>'
  }
  process.stderr.write(
    `[agent-bridge:mcp] bound url=${safeOrigin} agentId=${config.agentId} source=${bindSource} profile=${config.toolProfile}\n`,
  )
  const envProjectId = process.env.AR_PROJECT_ID?.trim()
  const envSandboxDir =
    process.env.AR_SANDBOX_DIR?.trim() ||
    (envProjectId ? path.join(config.workDir, envProjectId) : undefined)
  let clientRef: AgentBridgeClient | null = null
  const tokenRefresher = createLeaseContextTokenRefresher({
    fallbackToken: config.token,
    projectId: envProjectId,
    sandboxDir: envSandboxDir,
    onLeaseEpoch: (pid, epoch) => {
      clientRef?.setProjectLeaseEpoch(pid, epoch)
    },
  })
  const client = new AgentBridgeClient({
    baseUrl: config.url,
    token: config.token,
    tokenProvider: () => tokenRefresher.getToken(),
    agentId: config.agentId,
    ...(mcpWorkerId ? { workerId: mcpWorkerId, executorId: mcpWorkerId } : {}),
  })
  clientRef = client
  const envLeaseEpochRaw = process.env.AR_LEASE_EPOCH?.trim()
  if (envProjectId && envLeaseEpochRaw && /^\d+$/.test(envLeaseEpochRaw)) {
    client.setProjectLeaseEpoch(envProjectId, Number(envLeaseEpochRaw))
  }
  // Prime initial lease token & epoch from `.ar-lease-context.json` if already present
  tokenRefresher.getToken()
  const heartbeats = new HeartbeatManager(client, {
    onError: (projectId, err) => {
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        tokenRefresher.getRedactedSecrets(),
      )
      process.stderr.write(`[agent-bridge] heartbeat error (${projectId}): ${msg}\n`)
    },
  })
  const tools = createBridgeTools(
    { client, heartbeats, workDir: config.workDir, toolProfile: config.toolProfile },
    { profile: config.toolProfile },
  )
  const server = new McpStdioServer({
    tools,
    toolProfile: config.toolProfile,
    onClose: () => heartbeats.stopAll(),
  })

  const shutdown = () => {
    heartbeats.stopAll()
    process.exit(0)
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try {
    await server.start()
  } finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
  }
}

export async function runOperatorMcpServer(connection: {
  baseUrl: string
  operatorToken: string
  actor?: string
}): Promise<void> {
  const opClient = new OperatorControlPlaneClient(connection)
  const opServer = createOperatorMcpServer({ client: opClient })
  const shutdown = () => process.exit(0)
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)
  try {
    await opServer.start()
  } finally {
    process.off('SIGINT', shutdown)
    process.off('SIGTERM', shutdown)
  }
}
