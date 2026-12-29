import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BRIDGE_MCP_TOOL_COUNT,
  BRIDGE_TOOL_PROFILES,
  McpStdioServer,
  TOOL_GROUP_METADATA,
  createBridgeTools,
  estimateToolSchemaBudget,
  filterBridgeToolsByProfile,
  parseCliArgs,
  resolveToolProfile,
  type AgentBridgeClient,
  type HeartbeatManager,
} from '../src/index.ts'

function createStubContext(toolProfile?: string | null) {
  const client = {} as unknown as AgentBridgeClient
  const heartbeats = {
    start: () => ({ projectId: 'p1', leaseExpiresAt: '', leaseTtlSeconds: 300 }),
    stop: () => {},
    stopAll: () => {},
  } as unknown as HeartbeatManager
  return {
    client,
    heartbeats,
    workDir: '/tmp/ar-tool-profiles-test',
    ...(toolProfile !== undefined ? { toolProfile } : {}),
  }
}

async function sendRpc(
  server: McpStdioServer,
  output: PassThrough,
  payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const chunks: string[] = []
  const onData = (chunk: Buffer | string) => {
    chunks.push(typeof chunk === 'string' ? chunk : chunk.toString('utf8'))
  }
  output.on('data', onData)
  try {
    await server.handleLine(JSON.stringify(payload))
    const raw = chunks.join('').trim()
    return JSON.parse(raw) as Record<string, unknown>
  } finally {
    output.off('data', onData)
  }
}

describe('Role-Scoped Tool Profiles & container_tool_catalog', () => {
  const savedEnvProfile = process.env.AR_TOOL_PROFILE

  afterEach(() => {
    if (savedEnvProfile === undefined) {
      delete process.env.AR_TOOL_PROFILE
    } else {
      process.env.AR_TOOL_PROFILE = savedEnvProfile
    }
  })

  it('defaults to full profile (backward-compatible) and registers all 64 tools in non-overlapping groups', () => {
    delete process.env.AR_TOOL_PROFILE
    expect(resolveToolProfile()).toBe('full')

    const tools = createBridgeTools(createStubContext())
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(72)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    // Verify every tool name is unique and covered by exactly one group in TOOL_GROUP_METADATA
    const registeredNames = new Set(tools.map((t) => t.name))
    expect(registeredNames.size).toBe(BRIDGE_MCP_TOOL_COUNT)

    const seenInGroups = new Map<string, string>()
    for (const group of TOOL_GROUP_METADATA) {
      for (const name of group.tools) {
        expect(seenInGroups.has(name), `Duplicate tool ${name} in groups`).toBe(false)
        seenInGroups.set(name, group.id)
      }
    }
    for (const name of registeredNames) {
      expect(seenInGroups.has(name), `Unmapped tool ${name}`).toBe(true)
    }
  })

  it('resolves AR_TOOL_PROFILE env var, explicit override precedence, and rejects invalid profiles cleanly', () => {
    process.env.AR_TOOL_PROFILE = 'reviewer'
    expect(resolveToolProfile()).toBe('reviewer')
    expect(resolveToolProfile('ops')).toBe('ops')
    expect(resolveToolProfile('  DOC_SPECIALIST  ')).toBe('doc_specialist')

    expect(() => resolveToolProfile('nonexistent_role')).toThrow(/Invalid tool profile/i)
    expect(() => resolveToolProfile(undefined, { AR_TOOL_PROFILE: 'bad_env_role' })).toThrow(
      /Invalid tool profile/i,
    )
  })

  it('exposes the expected focused toolsets for all 5 profiles while preserving registration order', () => {
    delete process.env.AR_TOOL_PROFILE
    const allTools = createBridgeTools(createStubContext())
    const fullNames = allTools.map((t) => t.name)

    const counts: Record<string, number> = {}
    for (const profile of BRIDGE_TOOL_PROFILES) {
      const scoped = createBridgeTools(createStubContext(), { profile })
      const filtered = filterBridgeToolsByProfile(allTools, profile)
      expect(scoped.map((t) => t.name)).toEqual(filtered.map((t) => t.name))
      counts[profile] = scoped.length

      // Every profile includes container_tool_catalog for on-demand discovery
      expect(scoped.some((t) => t.name === 'container_tool_catalog')).toBe(true)

      // Order must be a strict subsequence of fullNames
      let cursor = -1
      for (const tool of scoped) {
        const idx = fullNames.indexOf(tool.name)
        expect(idx).toBeGreaterThan(cursor)
        cursor = idx
      }
    }

    expect(counts.full).toBe(72)
    expect(counts.frontdesk).toBeGreaterThanOrEqual(18)
    expect(counts.frontdesk).toBeLessThanOrEqual(22)
    expect(counts.doc_specialist).toBeGreaterThanOrEqual(22)
    expect(counts.doc_specialist).toBeLessThanOrEqual(32)
    expect(counts.reviewer).toBeGreaterThanOrEqual(18)
    expect(counts.reviewer).toBeLessThanOrEqual(22)
    expect(counts.ops).toBeGreaterThanOrEqual(18)
    expect(counts.ops).toBeLessThanOrEqual(28)

    // Spot-check role boundaries
    const frontdeskNames = new Set(createBridgeTools(createStubContext('frontdesk')).map((t) => t.name))
    expect(frontdeskNames.has('container_post_message')).toBe(true)
    expect(frontdeskNames.has('container_dispatch_specialist')).toBe(true)
    expect(frontdeskNames.has('container_vault_search')).toBe(true)
    expect(frontdeskNames.has('container_im_send')).toBe(false)
    expect(frontdeskNames.has('container_xlsx_preserve_sheets')).toBe(false)

    const reviewerNames = new Set(createBridgeTools(createStubContext('reviewer')).map((t) => t.name))
    expect(reviewerNames.has('container_doc_ci_run')).toBe(true)
    expect(reviewerNames.has('container_resolve_annotations')).toBe(true)
    expect(reviewerNames.has('container_vault_search')).toBe(true)
    expect(reviewerNames.has('container_office_extract')).toBe(true)
    expect(reviewerNames.has('container_doc_diff')).toBe(true)
    expect(reviewerNames.has('container_facts_ledger')).toBe(true)
    expect(reviewerNames.has('container_docx_patch')).toBe(false)
    expect(reviewerNames.has('container_doc_build')).toBe(false)
    expect(reviewerNames.has('container_space_write')).toBe(false)
    expect(reviewerNames.has('container_publish_deliverables')).toBe(false)

    const docNames = new Set(createBridgeTools(createStubContext('doc_specialist')).map((t) => t.name))
    expect(docNames.has('container_doc_assemble')).toBe(true)
    expect(docNames.has('container_office_extract')).toBe(true)
    expect(docNames.has('container_docx_patch')).toBe(true)
    expect(docNames.has('container_doc_build')).toBe(true)
    expect(docNames.has('container_doc_diff')).toBe(true)
    expect(docNames.has('container_facts_ledger')).toBe(true)
    expect(docNames.has('container_vault_link')).toBe(true)
    expect(docNames.has('container_publish_deliverables')).toBe(true)
    expect(docNames.has('container_im_send')).toBe(false)

    const opsNames = new Set(createBridgeTools(createStubContext('ops')).map((t) => t.name))
    expect(opsNames.has('container_emit_signal')).toBe(true)
    expect(opsNames.has('container_mesh_send')).toBe(true)
    expect(opsNames.has('container_im_send')).toBe(true)
    expect(opsNames.has('container_pulse_schedule')).toBe(true)
    expect(opsNames.has('container_mp_preview')).toBe(true)
    expect(opsNames.has('container_ops_inspect')).toBe(true)
    expect(opsNames.has('container_doc_assemble')).toBe(false)
  })

  it('wires --tool-profile and AR_TOOL_PROFILE into CLI parsing and McpStdioServer', async () => {
    const parsedFlag = parseCliArgs(
      ['mcp', '--url', 'https://example.test', '--token', 'tok', '--tool-profile', 'reviewer'],
      {},
    )
    expect(parsedFlag.mode).toBe('run')
    if (parsedFlag.mode === 'run') {
      expect(parsedFlag.config.toolProfile).toBe('reviewer')
    }

    const parsedEnv = parseCliArgs(['mcp', '--url', 'https://example.test', '--token', 'tok'], {
      AR_TOOL_PROFILE: 'ops',
    })
    expect(parsedEnv.mode).toBe('run')
    if (parsedEnv.mode === 'run') {
      expect(parsedEnv.config.toolProfile).toBe('ops')
    }

    expect(() =>
      parseCliArgs(['mcp', '--url', 'https://example.test', '--token', 'tok', '--tool-profile', 'bad'], {}),
    ).toThrow(/Invalid tool profile/i)

    // McpStdioServer with scoped tools exposes only profile tools and executes container_tool_catalog
    const tools = createBridgeTools(createStubContext(), { profile: 'reviewer' })
    const output = new PassThrough()
    const server = new McpStdioServer({
      tools,
      toolProfile: 'reviewer',
      output,
    })
    expect(server.getToolProfile()).toBe('reviewer')

    const listResp = await sendRpc(server, output, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/list',
      params: {},
    })
    const listedTools = (listResp.result as { tools: Array<{ name: string }> }).tools
    expect(listedTools).toHaveLength(tools.length)
    expect(listedTools.some((t) => t.name === 'container_tool_catalog')).toBe(true)
    expect(listedTools.some((t) => t.name === 'container_space_write')).toBe(false)

    // Progressive disclosure: reviewer calls container_tool_catalog to inspect full catalog & schema savings
    const callResp = await sendRpc(server, output, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'container_tool_catalog',
        arguments: { group: 'vault', includeSchemas: true },
      },
    })
    const structured = (callResp.result as { structuredContent: Record<string, unknown> })
      .structuredContent
    expect(structured.activeProfile).toBe('reviewer')
    expect(structured.totalToolCount).toBe(72)
    expect(structured.exposedToolCount).toBe(tools.length)

    const savings = structured.schemaSavings as {
      fullBytes: number
      activeBytes: number
      savedBytes: number
      savedEstimatedTokens: number
      savedPct: number
    }
    const fullBudget = estimateToolSchemaBudget(createBridgeTools(createStubContext(), { profile: 'full' }))
    expect(savings.fullBytes).toBe(fullBudget.bytes)
    expect(savings.activeBytes).toBeLessThan(savings.fullBytes)
    expect(savings.savedBytes).toBeGreaterThan(0)
    expect(savings.savedEstimatedTokens).toBeGreaterThan(500)
    expect(savings.savedPct).toBeGreaterThan(50)

    const matches = structured.matches as Array<{
      name: string
      exposedInActiveProfile: boolean
      inputSchema?: Record<string, unknown>
    }>
    expect(matches.map((m) => m.name).sort()).toEqual([
      'container_propose_vault',
      'container_vault_link',
      'container_vault_search',
    ])
    const linkMatch = matches.find((m) => m.name === 'container_vault_link')!
    expect(linkMatch.exposedInActiveProfile).toBe(false)
    expect(linkMatch.inputSchema).toBeDefined()
  })
})
