// MCP stdio server & Operator MCP stdio server runners for `agentrouter-bridge`.
import { AgentBridgeClient } from '../client.ts'
import { HeartbeatManager } from '../heartbeat.ts'
import { McpStdioServer } from '../mcp-server.ts'
import { OperatorControlPlaneClient } from '../operator-client.ts'
import { createOperatorMcpServer } from '../operator-mcp.ts'
import { createBridgeTools } from '../tools.ts'
import { redactSecrets } from '../watch.ts'
import type { BridgeCliConfig } from './parse-shared.ts'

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
