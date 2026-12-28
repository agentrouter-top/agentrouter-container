// Lightweight zero-dependency MCP stdio JSON-RPC 2.0 server.
// Speaks standard newline-delimited JSON-RPC 2.0 over stdin/stdout compatible with
// Antigravity, Claude Code, Codex, Cursor, and OpenClaw.
import { createInterface } from 'node:readline'
import type { Readable, Writable } from 'node:stream'
import {
  filterBridgeToolsByProfile,
  resolveToolProfile,
  type BridgeToolProfile,
} from './tool-profiles.ts'
import type { BridgeToolDefinition } from './tools.ts'

export const MCP_PROTOCOL_VERSION = '2025-03-26'

interface JsonRpcRequest {
  jsonrpc?: unknown
  id?: string | number | null
  method?: unknown
  params?: Record<string, unknown>
}

export interface McpStdioServerOptions {
  name?: string
  version?: string
  instructions?: string
  tools: BridgeToolDefinition[]
  toolProfile?: BridgeToolProfile | string | null
  input?: Readable
  output?: Writable
  onClose?: () => void | Promise<void>
}

export class McpStdioServer {
  private readonly name: string
  private readonly version: string
  private readonly instructions: string
  private readonly toolProfile: BridgeToolProfile
  private readonly toolsByName: Map<string, BridgeToolDefinition>
  private readonly input: Readable
  private readonly output: Writable
  private readonly onClose?: () => void | Promise<void>
  private closed = false

  constructor(options: McpStdioServerOptions) {
    this.name = options.name ?? 'agentrouter-container-bridge'
    this.version = options.version ?? '0.1.0'
    this.instructions =
      options.instructions ??
      'Connected to an AgentRouter Business Container (ABP v1). Use container_catalog to inspect primitives/pricing, container_list_projects + container_claim_project + container_sync_sandbox to work on projects, and card tools to interact with the customer.'
    this.toolProfile =
      options.toolProfile !== undefined && options.toolProfile !== null
        ? resolveToolProfile(options.toolProfile)
        : 'full'
    const exposedTools =
      options.toolProfile !== undefined && options.toolProfile !== null
        ? filterBridgeToolsByProfile(options.tools, this.toolProfile)
        : options.tools
    this.toolsByName = new Map(exposedTools.map(t => [t.name, t]))
    this.input = options.input ?? process.stdin
    this.output = options.output ?? process.stdout
    this.onClose = options.onClose
  }

  getToolProfile(): BridgeToolProfile {
    return this.toolProfile
  }

  /** Start reading NDJSON JSON-RPC 2.0 messages until stdin closes. */
  start(): Promise<void> {
    return new Promise((resolve) => {
      const rl = createInterface({
        input: this.input,
        crlfDelay: Infinity,
      })

      const inFlight = new Set<Promise<void>>()

      rl.on('line', (line) => {
        const trimmed = line.trim()
        if (!trimmed) return
        const task = this.handleLine(trimmed).finally(() => {
          inFlight.delete(task)
        })
        inFlight.add(task)
      })

      rl.on('close', () => {
        void Promise.allSettled([...inFlight]).then(async () => {
          await this.close()
          resolve()
        })
      })
    })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    await this.onClose?.()
  }

  private writeMessage(payload: Record<string, unknown>): void {
    this.output.write(`${JSON.stringify(payload)}\n`)
  }

  private writeResult(id: string | number | null, result: unknown): void {
    this.writeMessage({ jsonrpc: '2.0', id, result })
  }

  private writeError(id: string | number | null, code: number, message: string, data?: unknown): void {
    this.writeMessage({
      jsonrpc: '2.0',
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    })
  }

  async handleLine(line: string): Promise<void> {
    let req: JsonRpcRequest
    try {
      req = JSON.parse(line) as JsonRpcRequest
    } catch {
      this.writeError(null, -32700, 'Parse error: invalid JSON')
      return
    }

    if (!req || typeof req !== 'object' || typeof req.method !== 'string') {
      this.writeError(req?.id ?? null, -32600, 'Invalid Request')
      return
    }

    const isNotification = req.id === undefined
    const id = req.id ?? null

    try {
      const result = await this.dispatch(req.method, req.params ?? {})
      if (!isNotification) {
        this.writeResult(id, result)
      }
    } catch (err) {
      if (!isNotification) {
        const rpcCode =
          typeof (err as { rpcCode?: unknown })?.rpcCode === 'number'
            ? (err as { rpcCode: number }).rpcCode
            : -32603
        const message = err instanceof Error ? err.message : String(err)
        this.writeError(id, rpcCode, message)
      }
    }
  }

  private async dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'initialize': {
        const clientVersion =
          typeof params.protocolVersion === 'string' && params.protocolVersion.length > 0
            ? params.protocolVersion
            : MCP_PROTOCOL_VERSION
        return {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
          },
          serverInfo: {
            name: this.name,
            version: this.version,
          },
          instructions: this.instructions,
        }
      }

      case 'notifications/initialized':
      case 'notifications/cancelled':
        return {}

      case 'ping':
        return {}

      case 'tools/list':
        return {
          tools: [...this.toolsByName.values()].map(tool => ({
            name: tool.name,
            description: tool.description,
            inputSchema: tool.jsonSchema,
          })),
        }

      case 'tools/call': {
        const toolName = typeof params.name === 'string' ? params.name : ''
        const tool = this.toolsByName.get(toolName)
        if (!tool) {
          const error = new Error(`Unknown tool: ${toolName}`) as Error & { rpcCode: number }
          error.rpcCode = -32602
          throw error
        }

        try {
          const data = await tool.execute(params.arguments ?? {})
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify(data, null, 2),
              },
            ],
            structuredContent: data,
            isError: false,
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err)
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ error: message }, null, 2),
              },
            ],
            isError: true,
          }
        }
      }

      default: {
        const error = new Error(`Method not found: ${method}`) as Error & { rpcCode: number }
        error.rpcCode = -32601
        throw error
      }
    }
  }
}
