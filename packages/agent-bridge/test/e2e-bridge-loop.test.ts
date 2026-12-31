import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BID_DELIVERY_RECIPE_V1,
  ContainerDefinitionSchema,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { InMemoryContainerServer } from '../src/mock-server.ts'
import { createBridgeTools } from '../src/tools.ts'

interface RpcHarness {
  request: (method: string, params?: Record<string, unknown>) => Promise<Record<string, unknown>>
  callTool: (name: string, args?: Record<string, unknown>) => Promise<Record<string, unknown>>
  close: () => Promise<void>
}

function createInProcessMcpHarness(server: McpStdioServer, input: PassThrough, output: PassThrough): RpcHarness {
  let nextId = 1
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  let buf = ''

  output.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8')
    const lines = buf.split('\n')
    buf = lines.pop() ?? ''
    for (const line of lines) {
      if (!line.trim()) continue
      const msg = JSON.parse(line) as Record<string, unknown>
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const resolve = pending.get(msg.id)!
        pending.delete(msg.id)
        resolve(msg)
      }
    }
  })

  const runPromise = server.start()

  const request = (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++
    return new Promise<Record<string, unknown>>((resolve) => {
      pending.set(id, resolve)
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
    })
  }

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const res = await request('tools/call', { name, arguments: args })
    if (res.error) {
      throw new Error(`RPC error: ${JSON.stringify(res.error)}`)
    }
    const result = res.result as { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text: string }> }
    if (result.isError) {
      throw new Error(`Tool ${name} returned error: ${result.content?.[0]?.text ?? 'unknown'}`)
    }
    return result.structuredContent ?? (JSON.parse(result.content?.[0]?.text ?? '{}') as Record<string, unknown>)
  }

  return {
    request,
    callTool,
    close: async () => {
      input.end()
      await runPromise
    },
  }
}

describe('agent-bridge full E2E Business Container loop', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('completes the entire Customer <-> Local Agent Bridge MCP loop with atomic credit hold/settle and Vault commit', async () => {
    // 1. Boot Product 1 container server configured with Consumer Recipe #1 (bid-delivery-v1).
    const containerServer = new InMemoryContainerServer({
      container: BID_DELIVERY_RECIPE_V1,
      bridgeToken: 'ar_brg_secret_demo',
    })
    const baseUrl = await containerServer.start()
    cleanups.push(() => containerServer.stop())

    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-e2e-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))

    const customerHeaders = (subject = 'sub_acme_corp', extra: Record<string, string> = {}) => ({
      'X-Subject': subject,
      ...extra,
    })

    // 2. Customer tops up ¥500 (= 50,000 credits), creates Vault profile + 1 initial item, creates project, uploads input file.
    const topupRes = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
      method: 'POST',
      headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        amountCredits: 50_000,
        reason: 'Alipay top-up ¥500',
        idempotencyKey: 'topup_001',
      }),
    })
    expect(topupRes.status).toBe(201)

    const vaultProfileRes = await fetch(`${baseUrl}/api/container/v1/vault/profiles`, {
      method: 'POST',
      headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        profileType: 'company_bid_vault',
        name: '星辰信息科技有限公司',
        metadata: { creditCode: '91110108MA00123456' },
      }),
    })
    const { profile: vaultProfile } = (await vaultProfileRes.json()) as { profile: { id: string } }

    await fetch(`${baseUrl}/api/container/v1/vault/profiles/${vaultProfile.id}/items`, {
      method: 'POST',
      headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        category: 'qualification',
        title: 'ISO 9001 质量管理体系认证',
        content: { certNo: 'ISO9001-2025-881', validUntil: '2028-05-01' },
        tags: ['iso', 'quality'],
      }),
    })

    const createProjectRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        title: '某省政务云信创升级项目投标',
        mountedVaultProfileId: vaultProfile.id,
        intakeData: {
          project_code: 'ZFCG-2026-0812',
          bid_deadline: '2026-12-30',
          bid_category: 'software',
        },
      }),
    })
    expect(createProjectRes.status).toBe(201)
    const { project } = (await createProjectRes.json()) as { project: { id: string } }

    const rfpContent = '招标评分标准：技术方案60分，信创适配15分，售后服务10分，业绩15分。废标项：须具备ISO9001。'
    const uploadInputRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: customerHeaders('sub_acme_corp', {
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': encodeURIComponent('rfp/政务云招标文件.txt'),
        'X-Sandbox-Filename': encodeURIComponent('政务云招标文件.txt'),
        'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
      }),
      body: Buffer.from(rfpContent, 'utf8'),
    })
    expect(uploadInputRes.status).toBe(201)

    // 3. Start Local Agent Bridge MCP stdio server.
    const client = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_secret_demo',
      agentId: 'antigravity-local-01',
    })
    const heartbeats = new HeartbeatManager(client)
    const tools = createBridgeTools({ client, heartbeats, workDir })
    const input = new PassThrough()
    const output = new PassThrough()
    const mcpServer = new McpStdioServer({
      tools,
      input,
      output,
      onClose: () => heartbeats.stopAll(),
    })
    const rpc = createInProcessMcpHarness(mcpServer, input, output)
    cleanups.push(() => rpc.close())

    // MCP handshake + tools/list check
    const initRes = await rpc.request('initialize', { protocolVersion: '2025-03-26' })
    expect((initRes.result as { serverInfo: { name: string } }).serverInfo.name).toBe(
      'agentrouter-container-bridge',
    )
    const toolsListRes = await rpc.request('tools/list')
    const listedTools = (toolsListRes.result as { tools: Array<{ name: string; description: string }> }).tools
    const listedNames = listedTools.map(t => t.name)
    expect(listedNames).toEqual([
      'container_catalog',
      'container_list_projects',
      'container_create_space',
      'container_claim_project',
      'container_release_project',
      'container_sync_sandbox',
      'container_get_spaces',
      'container_space_list',
      'container_space_read',
      'container_space_write',
      'container_space_patch',
      'container_space_organize',
      'container_space_fetch_local',
      'container_get_events',
      'container_wait_reply',
      'container_post_message',
      'container_emit_ui',
      'container_post_card',
      'container_publish_deliverables',
      'container_propose_vault',
      'container_list_annotations',
      'container_update_annotation',
      'container_resolve_annotations',
      'container_dispatch_specialist',
      'container_post_team_event',
      'container_canvas_focus',
      'container_report_feedback',
      'container_emit_signal',
      'container_reply_platform_thread',
      'container_read_platform_thread',
      'container_artifact_upsert',
      'container_artifact_list',
      'container_artifact_archive',
      'container_mesh_list_peers',
      'container_mesh_send',
      'container_reply_external_channel',
      'container_office_render_verify',
      'container_office_verify_status',
      'container_pulse_schedule',
      'container_pulse_list',
      'container_pulse_cancel',
      'container_im_contact_upsert',
      'container_im_contact_list',
      'container_im_send',
      'container_im_list_conversations',
      'container_im_read_messages',
      'container_im_friend_request',
      'container_im_friend_respond',
      'container_persona_list',
      'container_persona_get',
      'container_persona_upsert',
      'container_persona_bind',
      'container_persona_bindings',
      'container_doc_lint',
      'container_xlsx_preserve_sheets',
      'container_doc_assemble',
      'container_doc_ci_run',
      'container_doc_diagram',
      'container_office_extract',
      'container_docx_patch',
      'container_doc_diff',
      'container_facts_ledger',
      'container_doc_build',
      'container_vault_search',
      'container_vault_link',
      'container_mp_preview',
      'container_mp_upload',
      'container_ops_inspect',
      'container_ops_logs',
      'container_ops_execute',
      'container_ssh_workspace',
      'container_web_deploy',
      'container_git_workspace',
      'container_tool_catalog',
    ])
    const waitTool = listedTools.find(t => t.name === 'container_wait_reply')
    expect(waitTool?.description).toContain('request_changes')

    // 4. Agent inspects catalog ("Agent as Primary Developer")
    const catalogData = await rpc.callTool('container_catalog')
    expect((catalogData.validation as { valid: boolean }).valid).toBe(true)
    expect((catalogData.pricingEstimate as { disabledPrimitives: string[] }).disabledPrimitives).toEqual([
      'model_compute',
    ])

    // 5. Agent lists & claims the open project
    const listed = await rpc.callTool('container_list_projects', { status: ['open'] })
    expect((listed.projects as Array<{ id: string }>).map(p => p.id)).toContain(project.id)

    const claimed = await rpc.callTool('container_claim_project', {
      projectId: project.id,
      leaseTtlSeconds: 180,
    })
    expect((claimed.project as { claimedBy: string; status: string }).claimedBy).toBe('antigravity-local-01')
    expect((claimed.project as { status: string }).status).toBe('claimed')

    // 6. Agent syncs sandbox locally (downloads input + mounted Vault), then verifies idempotent 2nd sync
    const sync1 = await rpc.callTool('container_sync_sandbox', { projectId: project.id })
    expect((sync1.downloaded as unknown[]).length).toBe(1)
    expect(sync1.vaultItemsCount).toBe(1)
    const localRfpPath = (sync1.downloaded as Array<{ localPath: string }>)[0]!.localPath
    expect(await readFile(localRfpPath, 'utf8')).toBe(rfpContent)

    const sync2 = await rpc.callTool('container_sync_sandbox', { projectId: project.id })
    expect((sync2.downloaded as unknown[]).length).toBe(0)
    expect((sync2.skipped as unknown[]).length).toBe(1)

    // 7. Agent posts milestone + analysis_report + clarification_form
    await rpc.callTool('container_post_message', {
      projectId: project.id,
      kind: 'milestone',
      stageId: 'analysis',
      label: '已完成招标文件拆解',
      status: 'completed',
      progress: 30,
    })

    await rpc.callTool('container_post_card', {
      projectId: project.id,
      cardId: 'crd_analysis_1',
      card: {
        type: 'analysis_report',
        title: '招标文件评分与风险初诊',
        summary: '已识别 4 大评分维度与 1 项核心资质要求，Vault 中 ISO9001 有效覆盖。',
        severity: 'info',
        metrics: [
          { label: '技术分权重', value: 60, unit: '分', status: 'good' },
          { label: '废标风险项', value: 1, unit: '项', status: 'warning' },
        ],
        sections: [
          {
            id: 'scoring',
            heading: '评分点拆解',
            bullets: ['技术方案 60 分', '信创适配 15 分', '同类业绩 15 分'],
          },
        ],
      },
    })

    const clarCardRes = await rpc.callTool('container_post_card', {
      projectId: project.id,
      cardId: 'crd_clarify_1',
      card: {
        type: 'clarification_form',
        title: '请补充 2 项关键商务与技术参数',
        fields: [
          {
            id: 'xinchuang_cpu',
            label: '拟采用信创芯片路线',
            type: 'select',
            required: true,
            options: [
              { value: 'kunpeng', label: '鲲鹏 ARM' },
              { value: 'hygon', label: '海光 x86' },
            ],
          },
          {
            id: 'sla_hours',
            label: '承诺现场响应时效（小时）',
            type: 'number',
            required: true,
          },
        ],
      },
    })
    const clarSeq = (clarCardRes.event as { seq: number }).seq

    // 8. Agent starts live SSE wait (`container_wait_reply`), customer responds concurrently!
    const waitPromise = rpc.callTool('container_wait_reply', {
      projectId: project.id,
      afterSeq: clarSeq,
      cardId: 'crd_clarify_1',
      timeoutMs: 5_000,
    })

    // Small delay to ensure SSE stream is open before customer submits
    await new Promise(r => setTimeout(r, 40))

    const customerClarRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_clarify_1/respond`,
      {
        method: 'POST',
        headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'submit',
          values: { xinchuang_cpu: 'kunpeng', sla_hours: 2 },
        }),
      },
    )
    expect(customerClarRes.status).toBe(200)

    const waitResult = await waitPromise
    expect(waitResult.timedOut).toBe(false)
    const matchedPayload = (waitResult.matched as { payload: { values: Record<string, unknown> } }).payload
    expect(matchedPayload.values).toEqual({ xinchuang_cpu: 'kunpeng', sla_hours: 2 })

    // 9. Agent posts approval_gate requiring atomic 29,900 credits hold (¥299)
    await rpc.callTool('container_post_card', {
      projectId: project.id,
      cardId: 'crd_approve_1',
      card: {
        type: 'approval_gate',
        title: '确认标书目录大纲与积分预冻结',
        summary: '确认后将预冻结 29,900 积分（¥299），成稿交付时自动结算。',
        scopeItems: [
          { label: '技术方案全稿（鲲鹏信创架构 + 2小时 SLA）' },
          { label: '评分点逐条响应自检矩阵' },
        ],
        quote: {
          credits: 29_900,
          breakdown: [{ label: '标准技术标 + 商务响应包', credits: 29_900 }],
        },
        requireCreditHold: true,
      },
    })

    // 10. Customer approves approval_gate -> atomic credit hold!
    const approveRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_approve_1/respond`,
      {
        method: 'POST',
        headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'approve',
          comment: '大纲清晰，同意冻结积分开始编制',
          idempotencyKey: 'approve_001',
        }),
      },
    )
    expect(approveRes.status).toBe(200)
    const approveBody = (await approveRes.json()) as {
      creditHold: { id: string; amountCredits: number; status: string }
    }
    expect(approveBody.creditHold.amountCredits).toBe(29_900)
    expect(approveBody.creditHold.status).toBe('held')

    const creditsAfterHold = containerServer.getCreditStatus('sub_acme_corp')
    expect(creditsAfterHold.account.balanceCredits).toBe(20_100)
    expect(creditsAfterHold.account.heldCredits).toBe(29_900)

    // 11. Simulate local PC sleep / MCP restart -> cursor persisted on disk catches up losslessly!
    await rpc.close()

    const client2 = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_secret_demo',
      agentId: 'antigravity-local-01',
    })
    const heartbeats2 = new HeartbeatManager(client2)
    const tools2 = createBridgeTools({ client: client2, heartbeats: heartbeats2, workDir })
    const input2 = new PassThrough()
    const output2 = new PassThrough()
    const mcpServer2 = new McpStdioServer({
      tools: tools2,
      input: input2,
      output: output2,
      onClose: () => heartbeats2.stopAll(),
    })
    const rpc2 = createInProcessMcpHarness(mcpServer2, input2, output2)
    cleanups.push(() => rpc2.close())

    const caughtUp = await rpc2.callTool('container_get_events', { projectId: project.id })
    const caughtEvents = caughtUp.events as Array<{
      payload: { kind: string; cardId?: string; creditHoldId?: string }
    }>
    const approvalResponseEvt = caughtEvents.find(
      e => e.payload.kind === 'card_response' && e.payload.cardId === 'crd_approve_1',
    )
    expect(approvalResponseEvt).toBeDefined()
    expect(approvalResponseEvt!.payload.creditHoldId).toBe(approveBody.creditHold.id)

    // 12. Agent generates local deliverable files and atomically publishes deliverable_bundle + settles hold!
    const deliverableDocPath = path.join(sync1.sandboxDir as string, 'deliverables', '技术标方案_v1.md')
    await writeFile(deliverableDocPath, '# 某省政务云信创升级技术方案\n\n采用鲲鹏架构与2小时现场响应 SLA。\n', 'utf8')

    const publishRes = await rpc2.callTool('container_publish_deliverables', {
      projectId: project.id,
      version: 'v1.0',
      title: '完整投标成稿包 v1.0',
      summary: '已完成技术方案、偏离响应矩阵与自检，全部评分项 100% 响应。',
      files: [
        {
          localPath: deliverableDocPath,
          role: 'primary_proposal',
          description: '技术方案主文档',
        },
      ],
      matrix: {
        title: '评分点逐条响应矩阵',
        columns: [
          { key: 'clause', label: '评分项' },
          { key: 'weight', label: '分值' },
          { key: 'coverage', label: '响应状态' },
        ],
        rows: [
          { clause: '信创鲲鹏架构', weight: 15, coverage: '完全响应' },
          { clause: '2小时现场SLA', weight: 10, coverage: '完全响应' },
        ],
      },
      settleHoldId: approveBody.creditHold.id,
      idempotencyKey: 'deliver_v1',
    })

    expect((publishRes.deliverables as unknown[]).length).toBe(1)
    expect((publishRes.settledHold as { status: string }).status).toBe('settled')

    const creditsAfterSettle = containerServer.getCreditStatus('sub_acme_corp')
    expect(creditsAfterSettle.account.balanceCredits).toBe(20_100)
    expect(creditsAfterSettle.account.heldCredits).toBe(0)
    expect(creditsAfterSettle.ledger.map(l => l.type)).toEqual(['topup', 'hold', 'settle'])

    // 13. Agent proposes reusable Vault assets (`vault_proposal`)
    const proposeRes = await rpc2.callTool('container_propose_vault', {
      projectId: project.id,
      title: '建议沉淀本次项目整理的企业资产',
      summary: '发现 1 条新的信创架构案例与 1 条 SLA 服务承诺模板，可一键存入企业库。',
      items: [
        {
          proposalItemId: 'vp_case_1',
          category: 'case_study',
          title: '鲲鹏政务云信创升级方案模板',
          content: { architecture: 'kunpeng', slaHours: 2 },
          tags: ['xinchuang', 'gov-cloud'],
        },
        {
          proposalItemId: 'vp_skip_2',
          category: 'key_personnel',
          title: '临时项目组名单',
          content: { lead: 'TBD' },
        },
      ],
    })
    const vaultCardId = (proposeRes.event as { payload: { cardId: string } }).payload.cardId

    // 14. Customer approves only item #1 into Vault (1-click selective commit)
    const vaultCommitRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${vaultCardId}/respond`,
      {
        method: 'POST',
        headers: customerHeaders('sub_acme_corp', { 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'commit_vault',
          approvedItemIds: ['vp_case_1'],
        }),
      },
    )
    expect(vaultCommitRes.status).toBe(200)
    const vaultCommitBody = (await vaultCommitRes.json()) as {
      committedVaultItems: Array<{ title: string }>
    }
    expect(vaultCommitBody.committedVaultItems.map(i => i.title)).toEqual([
      '鲲鹏政务云信创升级方案模板',
    ])

    const finalVaultRes = await fetch(`${baseUrl}/api/container/v1/vault/profiles/${vaultProfile.id}`, {
      headers: customerHeaders('sub_acme_corp'),
    })
    const finalVault = (await finalVaultRes.json()) as { items: Array<{ title: string }> }
    expect(finalVault.items).toHaveLength(2)
  })

  it('enforces tenant subject isolation, scoped Bearer auth, insufficient credit 402, and domain generality', async () => {
    const customContainer = ContainerDefinitionSchema.parse({
      id: 'design-sprint-v1',
      version: '1.0.0',
      name: 'Async Design Sprint Container',
      description: 'Pure non-bidding creative workflow container.',
      branding: { title: 'Design Sprint', locale: 'en-US' },
      primitives: [
        { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
        { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
        { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
      ],
      intake: { fields: [] },
      stages: [{ id: 'brief', label: 'Brief' }],
    })

    const server = new InMemoryContainerServer({
      container: customContainer,
      bridgeToken: 'ar_brg_design_only',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    // Wrong Bearer token -> 401
    const badClient = new AgentBridgeClient({
      baseUrl,
      token: 'wrong_token',
      agentId: 'intruder',
    })
    await expect(badClient.listProjects()).rejects.toBeInstanceOf(BridgeHttpError)

    // Tenant A creates project
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'X-Subject': 'tenant_a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Landing page redesign' }),
    })
    const { project } = (await createRes.json()) as { project: { id: string } }

    // Tenant B cannot upload to or respond on Tenant A's project -> 403
    const crossTenantRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: {
        'X-Subject': 'tenant_b',
        'X-Sandbox-Path': 'steal.txt',
      },
      body: 'nope',
    })
    expect(crossTenantRes.status).toBe(403)

    // Insufficient credits on approval_gate -> 402
    const goodClient = new AgentBridgeClient({
      baseUrl,
      token: 'ar_brg_design_only',
      agentId: 'design-agent',
    })
    await goodClient.postEvent(project.id, {
      payload: {
        kind: 'card',
        cardId: 'crd_pay_gate',
        card: {
          type: 'approval_gate',
          title: 'Approve Sprint Fee',
          summary: 'Lock 10,000 credits.',
          scopeItems: [{ label: '3 hero concepts', included: true }],
          quote: { credits: 10_000, currency: 'CNY', creditsPerYuan: 100, breakdown: [] },
          requireCreditHold: true,
          approveLabel: 'Approve',
          reviseLabel: 'Revise',
          rejectLabel: 'Reject',
        },
      },
    })

    const brokeRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_pay_gate/respond`,
      {
        method: 'POST',
        headers: { 'X-Subject': 'tenant_a', 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve' }),
      },
    )
    expect(brokeRes.status).toBe(402)
  })

  it('runs the real CLI binary over OS stdio pipes (ready for Antigravity / Claude Code / Cursor)', async () => {
    const server = new InMemoryContainerServer({ bridgeToken: 'ar_brg_cli_test' })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const cliPath = path.resolve(import.meta.dirname, '../src/cli.ts')
    const child = spawn(process.execPath, [cliPath], {
      env: {
        ...process.env,
        AR_BRIDGE_URL: baseUrl,
        AR_BRIDGE_TOKEN: 'ar_brg_cli_test',
        AR_AGENT_ID: 'cli-smoke-agent',
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const responses: Array<Record<string, unknown>> = []
    let buffer = ''
    child.stdout.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (line.trim()) responses.push(JSON.parse(line) as Record<string, unknown>)
      }
    })

    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } })}\n`,
    )
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'container_catalog', arguments: {} } })}\n`,
    )
    child.stdin.end()

    const exitCode = await new Promise<number | null>((resolve) => {
      child.once('exit', resolve)
    })

    expect(exitCode).toBe(0)
    expect(responses).toHaveLength(2)
    expect(responses[0]!.id).toBe(1)
    const toolResult = responses[1]!.result as {
      isError: boolean
      structuredContent: { container: { id: string } }
    }
    expect(toolResult.isError).toBe(false)
    expect(toolResult.structuredContent.container.id).toBe('generic-workspace-v1')
  })

  it('supports container_release_project handoff and outcome-based revision fees (free rounds -> paid escrow hold -> settle)', async () => {
    const server = new InMemoryContainerServer({
      container: BID_DELIVERY_RECIPE_V1,
      bridgeToken: 'ar_brg_outcome_test',
    })
    const baseUrl = await server.start()
    cleanups.push(() => server.stop())

    const workDirA = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-handoff-a-'))
    const workDirB = await mkdtemp(path.join(os.tmpdir(), 'ar-bridge-handoff-b-'))
    cleanups.push(() => rm(workDirA, { recursive: true, force: true }))
    cleanups.push(() => rm(workDirB, { recursive: true, force: true }))

    const customerHeaders = (extra: Record<string, string> = {}) => ({
      'X-Subject': 'sub_outcome_user',
      ...extra,
    })

    // Fund customer with 40,000 credits (¥400)
    const topupRes = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
      method: 'POST',
      headers: customerHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        amountCredits: 40_000,
        reason: 'Outcome test topup',
        idempotencyKey: 'outcome_topup_1',
      }),
    })
    expect(topupRes.status).toBe(201)

    const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: customerHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ title: 'Outcome Milestone Bid Project' }),
    })
    expect(projRes.status).toBe(201)
    const { project } = (await projRes.json()) as { project: { id: string } }

    // Agent A (Platform AI) claims, starts heartbeat, then releases for Agent B (Local AI)
    const clientA = new AgentBridgeClient({ baseUrl, token: 'ar_brg_outcome_test', agentId: 'platform-ai-1' })
    const heartbeatsA = new HeartbeatManager(clientA)
    const toolsA = createBridgeTools({ client: clientA, heartbeats: heartbeatsA, workDir: workDirA })
    const callA = (name: string, args: Record<string, unknown>) =>
      toolsA.find(t => t.name === name)!.execute(args) as Promise<Record<string, unknown>>

    await callA('container_claim_project', { projectId: project.id, leaseTtlSeconds: 120 })
    expect(heartbeatsA.list()).toHaveLength(1)

    const released = await callA('container_release_project', {
      projectId: project.id,
      reason: 'Triage complete; hand off to local specialist',
    })
    expect(released.releasedBy).toBe('platform-ai-1')
    expect((released.project as { claimedBy: string | null; status: string }).claimedBy).toBeNull()
    expect((released.project as { status: string }).status).toBe('open')
    expect(heartbeatsA.list()).toHaveLength(0)

    // Agent B claims the released project
    const clientB = new AgentBridgeClient({ baseUrl, token: 'ar_brg_outcome_test', agentId: 'local-specialist-1' })
    const heartbeatsB = new HeartbeatManager(clientB)
    cleanups.push(async () => heartbeatsB.stopAll())
    const toolsB = createBridgeTools({ client: clientB, heartbeats: heartbeatsB, workDir: workDirB })
    const callB = (name: string, args: Record<string, unknown>) =>
      toolsB.find(t => t.name === name)!.execute(args) as Promise<Record<string, unknown>>

    const claimedB = await callB('container_claim_project', { projectId: project.id })
    expect((claimedB.project as { claimedBy: string }).claimedBy).toBe('local-specialist-1')

    // Unauthorized release by Agent A now fails with 409 lease_owned_by_other
    await expect(clientA.releaseProject(project.id)).rejects.toMatchObject({
      status: 409,
      code: 'lease_owned_by_other',
    })

    // Initial draft approval_gate (29,900 credits)
    await callB('container_post_card', {
      projectId: project.id,
      cardId: 'crd_init_gate',
      card: {
        type: 'approval_gate',
        title: 'Initial Draft Fee',
        summary: 'Hold 29,900 credits for initial draft + 2 free revisions.',
        scopeItems: [{ label: 'Initial draft package' }],
        quote: { credits: 29_900 },
        requireCreditHold: true,
      },
    })
    const approveInit = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/crd_init_gate/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'approve', idempotencyKey: 'appr_init_1' }),
      },
    )
    expect(approveInit.status).toBe(200)

    // Publish v1.0 -> settles 29,900 hold, exposes 2 free revisions remaining
    const docV1 = path.join(workDirB, 'draft-v1.md')
    await writeFile(docV1, '# Draft v1.0\n', 'utf8')
    const pub1 = await callB('container_publish_deliverables', {
      projectId: project.id,
      version: 'v1.0',
      title: 'Initial Draft v1.0',
      summary: 'First draft ready.',
      files: [{ localPath: docV1 }],
      revisionNumber: 0,
      includedRevisionsRemaining: 2,
      nextRevisionFeeCredits: 0,
      idempotencyKey: 'pub_v1_outcome',
    })
    expect((pub1.settledHold as { amountCredits: number }).amountCredits).toBe(29_900)
    const cardV1Id = (pub1.event as { payload: { cardId: string } }).payload.cardId

    // Upload attachment for revision #1 and request free revision #1
    const refFileRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: customerHeaders({
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': 'notes/rev1-notes.txt',
        'X-Sandbox-Filename': 'rev1-notes.txt',
      }),
      body: 'Add section on DR plan',
    })
    const { file: refFile } = (await refFileRes.json()) as { file: { id: string } }

    const rev1Res = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV1Id}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'request_changes',
          comment: 'Please add disaster recovery details.',
          attachmentFileIds: [refFile.id],
          expectedCredits: 0,
          idempotencyKey: 'rev_req_1',
        }),
      },
    )
    expect(rev1Res.status).toBe(200)
    const rev1Body = (await rev1Res.json()) as {
      creditHold: unknown
      event: { payload: { chargedCredits: number; attachmentFileIds: string[] } }
    }
    expect(rev1Body.creditHold).toBeNull()
    expect(rev1Body.event.payload.chargedCredits).toBe(0)
    expect(rev1Body.event.payload.attachmentFileIds).toEqual([refFile.id])

    // Publish v1.1 (1 free revision remaining)
    const pub11 = await callB('container_publish_deliverables', {
      projectId: project.id,
      version: 'v1.1',
      title: 'Revision v1.1',
      summary: 'Added DR section.',
      files: [{ localPath: docV1 }],
      idempotencyKey: 'pub_v1_1',
    })
    const cardV11Id = (pub11.event as { payload: { cardId: string; card: { revisionNumber: number; includedRevisionsRemaining: number } } }).payload.cardId
    expect((pub11.event as { payload: { card: { revisionNumber: number } } }).payload.card.revisionNumber).toBe(1)
    expect((pub11.event as { payload: { card: { includedRevisionsRemaining: number } } }).payload.card.includedRevisionsRemaining).toBe(1)

    // Free revision #2
    const rev2Res = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV11Id}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'request_changes',
          comment: 'Adjust formatting in Appendix A.',
          expectedCredits: 0,
          idempotencyKey: 'rev_req_2',
        }),
      },
    )
    expect(rev2Res.status).toBe(200)

    // Publish v1.2 (0 free revisions remaining, nextRevisionFeeCredits = 5000)
    const pub12 = await callB('container_publish_deliverables', {
      projectId: project.id,
      version: 'v1.2',
      title: 'Revision v1.2',
      summary: 'Adjusted Appendix A.',
      files: [{ localPath: docV1 }],
      idempotencyKey: 'pub_v1_2',
    })
    const cardV12Payload = (pub12.event as {
      payload: { cardId: string; card: { includedRevisionsRemaining: number; nextRevisionFeeCredits: number } }
    }).payload
    expect(cardV12Payload.card.includedRevisionsRemaining).toBe(0)
    expect(cardV12Payload.card.nextRevisionFeeCredits).toBe(5000)

    // Mismatched expectedCredits fails with 409 fee_mismatch
    const mismatchRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV12Payload.cardId}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'request_changes',
          comment: 'One more change.',
          expectedCredits: 0,
        }),
      },
    )
    expect(mismatchRes.status).toBe(409)

    // Paid revision #3 -> holds 5,000 credits in escrow!
    const rev3Res = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV12Payload.cardId}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({
          action: 'request_changes',
          comment: 'Add executive summary matrix.',
          expectedCredits: 5000,
          idempotencyKey: 'rev_req_3',
        }),
      },
    )
    expect(rev3Res.status).toBe(200)
    const rev3Body = (await rev3Res.json()) as {
      creditHold: { id: string; amountCredits: number; status: string }
      event: { payload: { chargedCredits: number; creditHoldId: string } }
    }
    expect(rev3Body.creditHold.amountCredits).toBe(5000)
    expect(rev3Body.creditHold.status).toBe('held')
    expect(rev3Body.event.payload.chargedCredits).toBe(5000)
    expect(rev3Body.event.payload.creditHoldId).toBe(rev3Body.creditHold.id)

    // Publish v2.0 -> automatically settles the 5,000 revision hold!
    const pub20 = await callB('container_publish_deliverables', {
      projectId: project.id,
      version: 'v2.0',
      title: 'Final Revised Draft v2.0',
      summary: 'Added executive summary matrix.',
      files: [{ localPath: docV1 }],
      idempotencyKey: 'pub_v2_0',
    })
    expect((pub20.settledHold as { id: string; status: string; amountCredits: number }).status).toBe('settled')
    expect((pub20.settledHold as { amountCredits: number }).amountCredits).toBe(5000)

    const creditSummary = server.getCreditStatus('sub_outcome_user')
    expect(creditSummary.account.balanceCredits).toBe(5100)
    expect(creditSummary.account.heldCredits).toBe(0)

    // Customer accepts v2.0 -> completed; subsequent card response rejected with 409 project_closed
    const cardV20Id = (pub20.event as { payload: { cardId: string } }).payload.cardId
    const acceptRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV20Id}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'accept' }),
      },
    )
    expect(acceptRes.status).toBe(200)

    const closedRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardV20Id}/respond`,
      {
        method: 'POST',
        headers: customerHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ action: 'request_changes', comment: 'Too late' }),
      },
    )
    expect(closedRes.status).toBe(409)
  })
})
