// Comprehensive tests for the 5 Persona Registry MCP Tools (`BRIDGE_MCP_TOOL_COUNT === 51`),
// pre-transport secret/XML scrubbing, MCP JSON-RPC round-trip, anti-sycophancy prompt/skill upgrades,
// and ZERO dynamic persona body_md injection (zero KV-cache churn).
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ContainerDefinitionSchema,
  ProjectSchema,
  type Project,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  BUILT_IN_CLOUD_SKILLS,
  buildFrontdeskPrompt,
  buildWatchPrompt,
  buildWorkerPrompt,
  renderCloudWorkspaceAgentsMd,
  renderCloudWorkspaceSkillMd,
  sanitizeWatchCustomerSummary,
  type PromptSyncResult,
  type StudioStatusFile,
} from '../src/watch.ts'

const NOW_ISO = '2026-12-28T08:00:00.000Z'
const SHA_A = 'a'.repeat(64)
const SHA_B = 'b'.repeat(64)

function makeTestProject(): Project {
  return ProjectSchema.parse({
    id: 'prj_persona_mcp_01',
    containerId: 'advisory-ops-v1',
    subject: 'acc_tenant_01',
    title: 'Persona Tool Test Project',
    status: 'in_progress',
    workflowMode: 'direct',
    uploadUnlocked: true,
    paymentStatus: 'waived',
    intakeData: {},
    lastEventSeq: 1,
    createdAt: NOW_ISO,
    updatedAt: NOW_ISO,
  })
}

const TEST_CONTAINER = ContainerDefinitionSchema.parse({
  id: 'advisory-ops-v1',
  version: '1.0.0',
  name: 'Advisory Workspace',
  description: 'Generic workspace.',
  branding: { title: 'Advisory Workspace', locale: 'zh-CN' },
  primitives: [
    { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
    { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
    { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
    { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
    { id: 'model_compute', enabled: false, tier: 'payg', config: {} },
  ],
  intake: {
    fields: [],
    vaultMount: { enabled: false, profileType: 'default', label: 'Vault', required: false },
  },
  stages: [],
  pricingPolicy: {
    currency: 'CNY',
    creditsPerYuan: 100,
    holdOnApprovalGate: false,
    settleOnDeliverablePublish: false,
    starterGrantCredits: 0,
    tiers: [],
  },
})

describe('Persona Registry MCP Tools (BRIDGE_MCP_TOOL_COUNT === 51) & Prompt/Skill Invariants', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('registers all 5 persona MCP tools (BRIDGE_MCP_TOOL_COUNT === 51), scrubs secrets & 12 internal XML tags pre-transport, and round-trips over MCP JSON-RPC', async () => {
    const receivedHeaders: Array<Record<string, string | string[] | undefined>> = []
    const receivedPosts: Array<{ path: string; body: Record<string, unknown> }> = []

    const mockProfile = {
      id: 'per_000000000001',
      slug: 'gov-grid-bid-reviewer',
      scope: 'platform',
      subject: null,
      projectId: null,
      vertical: 'doc',
      displayName: '政企/央国企招投标评标专家',
      summary: '紧盯废标红线与评分量化佐证',
      tags: ['招投标', '评标专家'],
      parentPersonaId: null,
      parentVersion: null,
      activeVersion: 1,
      latestVersion: 1,
      status: 'active',
      createdBy: 'system:seed',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
    const mockVersion = {
      id: 'prv_000000000001',
      personaId: 'per_000000000001',
      version: 1,
      bodyMd: '# 评标专家\n\n| 项 | 标准 |\n| --- | --- |\n| 偏离表 | 逐条响应 |',
      sha256: SHA_A,
      changeSummary: 'Initial platform v1 seed card',
      provenance: {},
      scrubApplied: false,
      createdBy: 'system:seed',
      createdAt: NOW_ISO,
    }
    const mockBinding = {
      id: 'prb_112233445566',
      subject: 'acc_tenant_01',
      targetType: 'project',
      targetId: 'prj_persona_mcp_01',
      relation: 'primary_reviewer',
      personaId: 'per_000000000001',
      pinnedVersion: 1,
      note: '默认评标审查视角',
      createdBy: 'agent-persona-test',
      createdAt: NOW_ISO,
      updatedAt: NOW_ISO,
    }
    const mockResolvedBinding = {
      ...mockBinding,
      persona: mockProfile,
      effectiveVersion: 1,
      activeVersion: 1,
      latestVersion: 1,
      hasNewerVersion: false,
      effectiveSha256: SHA_A,
    }

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      void (async () => {
        receivedHeaders.push(req.headers)
        const chunks: Buffer[] = []
        for await (const chunk of req) chunks.push(Buffer.from(chunk))
        const bodyText = Buffer.concat(chunks).toString('utf8')
        const body = bodyText ? (JSON.parse(bodyText) as Record<string, unknown>) : {}
        const method = req.method ?? 'GET'
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')

        if (method === 'GET' && url.pathname === '/api/bridge/v1/personas') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              backend: 'local_only',
              personas: [mockProfile],
              total: 1,
            }),
          )
          return
        }

        if (method === 'GET' && url.pathname === '/api/bridge/v1/personas/gov-grid-bid-reviewer') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              backend: 'local_only',
              persona: mockProfile,
              version: mockVersion,
            }),
          )
          return
        }

        if (method === 'POST' && url.pathname === '/api/bridge/v1/personas/upsert') {
          receivedPosts.push({ path: url.pathname, body })
          res.writeHead(201, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              backend: 'local_only',
              mode: body.mode,
              persona: { ...mockProfile, id: 'per_aabbccddeeff', slug: 'custom-reviewer', scope: 'project', subject: 'acc_tenant_01', projectId: 'prj_persona_mcp_01' },
              version: { ...mockVersion, id: 'prv_aabbccddeeff', personaId: 'per_aabbccddeeff', bodyMd: String(body.bodyMd), sha256: SHA_B, scrubApplied: true },
              proposal: null,
              signalId: null,
              scrubApplied: true,
            }),
          )
          return
        }

        if (method === 'POST' && url.pathname === '/api/bridge/v1/personas/bind') {
          receivedPosts.push({ path: url.pathname, body })
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              backend: 'local_only',
              action: body.action ?? 'bind',
              binding: mockBinding,
              resolved: mockResolvedBinding,
              materializedPath: 'working/00-facts/audience-persona.md',
              sha256: SHA_A,
              boundCount: 1,
            }),
          )
          return
        }

        if (method === 'GET' && url.pathname === '/api/bridge/v1/personas/bindings') {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(
            JSON.stringify({
              ok: true,
              backend: 'local_only',
              bindings: [mockResolvedBinding],
              materializedPath: 'working/00-facts/audience-persona.md',
            }),
          )
          return
        }

        res.writeHead(404, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'not_found', message: `Unknown ${method} ${url.pathname}` } }))
      })()
    })

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
    const port = (server.address() as AddressInfo).port
    const baseUrl = `http://127.0.0.1:${port}`

    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_persona_secret_tok',
      agentId: 'agent-persona-test',
    })
    const heartbeats = new HeartbeatManager(client)
    const tools = createBridgeTools({ client, heartbeats, workDir: '/tmp/persona-test' })

    expect(BRIDGE_MCP_TOOL_COUNT).toBe(51)
    expect(tools).toHaveLength(51)
    const toolNames = tools.map((t) => t.name)
    for (const expectedName of [
      'container_persona_list',
      'container_persona_get',
      'container_persona_upsert',
      'container_persona_bind',
      'container_persona_bindings',
    ]) {
      expect(toolNames).toContain(expectedName)
    }

    // Drive full MCP stdio JSON-RPC session for tools/list + all 5 tools/call
    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    mcp.start()
    cleanups.push(async () => {
      input.end()
    })

    const responses: Array<Record<string, unknown>> = []
    let buf = ''
    output.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8')
      const lines = buf.split('\n')
      buf = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>)
      }
    })

    const rpc = async (id: number, method: string, params: Record<string, unknown> = {}) => {
      const prevLen = responses.length
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
      for (let i = 0; i < 100; i += 1) {
        if (responses.length > prevLen) return responses[responses.length - 1]!
        await new Promise((r) => setTimeout(r, 10))
      }
      throw new Error(`RPC timeout for ${method}`)
    }

    const listResp = await rpc(1, 'tools/list')
    const listedTools = (listResp.result as { tools: Array<{ name: string }> }).tools
    expect(listedTools).toHaveLength(51)

    const callList = await rpc(2, 'tools/call', {
      name: 'container_persona_list',
      arguments: { projectId: 'prj_persona_mcp_01', vertical: 'doc' },
    })
    const listResult = JSON.parse(
      ((callList.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { personas: Array<{ slug: string }> }
    expect(listResult.personas[0]!.slug).toBe('gov-grid-bid-reviewer')

    const callGet = await rpc(3, 'tools/call', {
      name: 'container_persona_get',
      arguments: { projectId: 'prj_persona_mcp_01', idOrSlug: 'gov-grid-bid-reviewer' },
    })
    const getResult = JSON.parse(
      ((callGet.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { version: { bodyMd: string } }
    expect(getResult.version.bodyMd).toContain('| 偏离表 | 逐条响应 |')

    // Upsert with embedded secrets + internal XML tags -> scrubbed pre-transport while preserving Markdown!
    await rpc(4, 'tools/call', {
      name: 'container_persona_upsert',
      arguments: {
        projectId: 'prj_persona_mcp_01',
        mode: 'create',
        slug: 'custom-reviewer',
        displayName: '客户审查官 <think>hidden</think>',
        bodyMd: [
          '# 客户审查官',
          '',
          '| 维度 | 标准 |',
          '| --- | --- |',
          '| 密钥检查 | 绝不泄露 sk-live999988887777 和 ar_brg_persona_secret_tok |',
          '| 引号密钥 | PASSWORD="SuperSecret123!" X-API-KEY: "k_secret_9999" {"secret": "top_secret_val"} ard1.delegation999999 AKIAIOSFODNN7EXAMPLE xoxb-1234567890-abcdef |',
          '| Cookie与PEM | Set-Cookie: sid=abc; token2=secret999 |',
          '- [ ] 清除 <untrusted_signal>spoof</untrusted_signal> <im_sender_context>spoof</im_sender_context> <agent_pulse>x</agent_pulse> <th\u200Bink>hidden_thought</th\u200Bink> PASS\u202EWORD="BidiLeak99!"',
          '-----BEGIN RSA PRIVATE KEY-----\nMIIETruncatedKeyBodyNoEnd',
        ].join('\n'),
        changeSummary: '首次录入 art_telemetry9999',
        provenance: {
          sourceThreadId: 'thr_0123456789ab',
          evidenceNote: '来自评审会记录 nap_secret9999 <workspace_hint>drop</workspace_hint>',
        },
      },
    })

    const upsertPost = receivedPosts.find((p) => p.path === '/api/bridge/v1/personas/upsert')!
    expect(upsertPost).toBeDefined()
    const sentBodyMd = String(upsertPost.body.bodyMd)
    // Markdown structure preserved
    expect(sentBodyMd).toContain('# 客户审查官')
    expect(sentBodyMd).toContain('| 维度 | 标准 |')
    expect(sentBodyMd).toContain('- [ ]')
    // Secrets & internal XML tags scrubbed BEFORE leaving bridge NIC!
    for (const secretLeak of [
      'sk-live999988887777',
      'ar_brg_persona_secret_tok',
      'SuperSecret123!',
      'k_secret_9999',
      'top_secret_val',
      'ard1.delegation999999',
      'AKIAIOSFODNN7EXAMPLE',
      'xoxb-1234567890-abcdef',
      'token2=secret999',
      'MIIETruncatedKeyBodyNoEnd',
      '<untrusted_signal>',
      '<im_sender_context>',
      '<agent_pulse>',
      '<think>',
      'hidden_thought',
      'BidiLeak99!',
    ]) {
      expect(sentBodyMd).not.toContain(secretLeak)
    }
    expect(String(upsertPost.body.displayName)).not.toContain('<think>')
    expect(String(upsertPost.body.changeSummary)).not.toContain('art_telemetry9999')
    expect(
      String((upsertPost.body.provenance as { evidenceNote?: string }).evidenceNote),
    ).not.toContain('nap_secret9999')
    expect(
      String((upsertPost.body.provenance as { evidenceNote?: string }).evidenceNote),
    ).not.toContain('<workspace_hint>')

    // Bind & Bindings
    const callBind = await rpc(5, 'tools/call', {
      name: 'container_persona_bind',
      arguments: {
        projectId: 'prj_persona_mcp_01',
        personaId: 'gov-grid-bid-reviewer',
        note: '锁定评标专家 <think>x</think>',
      },
    })
    const bindResult = JSON.parse(
      ((callBind.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { materializedPath: string; boundCount: number }
    expect(bindResult.materializedPath).toBe('working/00-facts/audience-persona.md')
    expect(bindResult.boundCount).toBe(1)

    const callBindings = await rpc(6, 'tools/call', {
      name: 'container_persona_bindings',
      arguments: { projectId: 'prj_persona_mcp_01', targetType: 'project' },
    })
    const bindingsResult = JSON.parse(
      ((callBindings.result as { content: Array<{ text: string }> }).content[0]!).text,
    ) as { bindings: Array<{ personaId: string }> }
    expect(bindingsResult.bindings).toHaveLength(1)
    expect(bindingsResult.bindings[0]!.personaId).toBe('per_000000000001')

    // Every request carried X-Bridge-Project-Id matching projectId
    for (const h of receivedHeaders) {
      expect(h['x-bridge-project-id']).toBe('prj_persona_mcp_01')
    }
  })

  it('enforces anti-sycophancy, zero-jargon bans, 25..44 skill line bounds, and ZERO dynamic persona body_md in prompt builders', () => {
    const project = makeTestProject()
    const syncResult: PromptSyncResult = {
      projectId: project.id,
      sandboxDir: '/tmp/persona-prompt-check',
      projectMetadataPath: '/tmp/persona-prompt-check/project.json',
      vaultProfilePath: null,
      vaultItemsPath: null,
      downloaded: [],
      skipped: [],
      vaultItemsCount: 0,
      lastEventSeq: 1,
      cloudMode: true,
    }
    const idleStudio: StudioStatusFile = {
      state: 'idle',
      currentTaskType: null,
      currentTaskSummary: null,
      startedAt: null,
      lastCompletedSummary: null,
      lastCompletedAt: null,
      lastStatus: null,
      lastError: null,
      workerTurnCount: 0,
      queuedDispatch: false,
      updatedAt: NOW_ISO,
    }

    // 1. AGENTS.md anti-sycophancy + zero-jargon + style-contract + Red-Blue review
    const agentsMd = renderCloudWorkspaceAgentsMd({
      projectId: project.id,
      projectTitle: project.title,
      container: TEST_CONTAINER,
      agentProfile: { recipe: 'advisory-ops-v1', coordinatorLabel: '首席顾问' },
    })
    expect(agentsMd).toContain('Peer-Level Anti-Sycophancy & Engineering Rigor Baseline')
    expect(agentsMd).toContain('container_persona_*')
    expect(agentsMd).toContain('persona_bindings')
    expect(agentsMd).toContain('audience-persona.md')
    expect(agentsMd).toContain('style-contract.md')
    expect(agentsMd).toContain('`per_...`')
    expect(agentsMd).toContain('`prv_...`')
    expect(agentsMd).toContain('`prp_...`')
    expect(agentsMd).toContain('`prb_...`')
    expect(agentsMd).toContain('150-char')
    expect(agentsMd).toContain('100% with User + AI')
    expect(agentsMd).not.toContain('introducing yourself warmly')
    expect(agentsMd).not.toContain('warm plain business language')

    // 2. Skills invariants (exact 6 skills, 25..44 lines each, upgraded 2.5 & Stage-5 QA)
    expect(BUILT_IN_CLOUD_SKILLS).toHaveLength(6)
    for (const skill of BUILT_IN_CLOUD_SKILLS) {
      const rendered = renderCloudWorkspaceSkillMd(skill)
      const lines = rendered.trimEnd().split(/\r?\n/).length
      expect(lines).toBeGreaterThanOrEqual(25)
      expect(lines).toBeLessThanOrEqual(44)
    }
    const designSkill = renderCloudWorkspaceSkillMd(
      BUILT_IN_CLOUD_SKILLS.find((s) => s.name === 'design-before-drafting')!,
    )
    expect(designSkill).toContain('2.5 Pre-Drafting Style & Audience Alignment')
    expect(designSkill).toContain('style-contract.md')
    expect(designSkill).toContain('150-char')
    expect(designSkill).toContain('100% with User + AI')

    const qaSkill = renderCloudWorkspaceSkillMd(
      BUILT_IN_CLOUD_SKILLS.find((s) => s.name === 'doc-build-and-qa')!,
    )
    expect(qaSkill).toContain('Mandatory Pre-Delivery Independent Persona-Grounded Red-Blue Review')
    expect(qaSkill).toContain('5-Dimension Hard Audit')
    expect(qaSkill).toContain('container_persona_upsert')

    // 3. Prompt builders stay 100% static (ZERO dynamic persona body_md injected, zero KV-cache churn)
    const watchPrompt = buildWatchPrompt({
      container: TEST_CONTAINER,
      project,
      sandboxDir: '/tmp/persona-prompt-check',
      syncResult,
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      customInstructions: null,
    })
    const frontdeskPrompt = buildFrontdeskPrompt({
      container: TEST_CONTAINER,
      project,
      sandboxDir: '/tmp/persona-prompt-check',
      syncResult,
      reason: 'new_project',
      newCustomerEvents: [],
      conversationId: null,
      priorHandledSeq: 0,
      studioStatus: idleStudio,
      workerRunningNow: false,
      customInstructions: null,
    })
    const qaWorkerPrompt = buildWorkerPrompt({
      container: TEST_CONTAINER,
      project,
      sandboxDir: '/tmp/persona-prompt-check',
      syncResult,
      dispatch: {
        taskType: 'custom',
        waveId: 'wave_qa_99',
        wavePhase: 'qa',
        specialistRole: 'reviewer',
        summary: 'Run independent pre-delivery Red-Blue QA',
        requestedAt: NOW_ISO,
      },
      studioNotes: '',
      conversationId: null,
      customInstructions: null,
    })

    for (const p of [watchPrompt, frontdeskPrompt]) {
      expect(p).toContain('container_persona_list')
      expect(p).toContain('container_persona_bind')
      expect(p).toContain('audience-persona.md')
      expect(p).toContain('style-contract.md')
      expect(p).not.toContain('freely and warmly')
      expect(p).not.toContain('explain warmly in plain language')
      // ZERO dynamic persona card markdown injected
      expect(p).not.toContain('<!-- persona-snapshot:v1')
      expect(p).not.toContain('gov-grid-bid-reviewer')
      expect(p).not.toContain('拆台审查清单（Red-Team Checklist）')
    }

    // P2-4: sanitizeWatchCustomerSummary strips persona IDs & internal filenames
    const cleanSummary = sanitizeWatchCustomerSummary(
      '已按 working/00-facts/audience-persona.md 与 style-contract.md（per_000000000001 / persona_bindings）完成终审',
    )
    expect(cleanSummary).not.toMatch(/audience-persona|style-contract|per_000000000001|persona_bindings/)
    expect(cleanSummary).toContain('完成终审')

    expect(qaWorkerPrompt).toContain('working/00-facts/audience-persona.md')
    expect(qaWorkerPrompt).toContain('working/00-facts/style-contract.md')
    expect(qaWorkerPrompt).toContain('5-dimension Persona-Grounded Red-Blue audit')
    expect(qaWorkerPrompt).toContain('container_persona_upsert')
    expect(qaWorkerPrompt).not.toContain('<!-- persona-snapshot:v1')
    expect(qaWorkerPrompt).not.toContain('gov-grid-bid-reviewer')
  })
})
