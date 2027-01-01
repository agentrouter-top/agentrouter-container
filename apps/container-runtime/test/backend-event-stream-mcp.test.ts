import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import {
  AgentBridgeClient,
  BridgeHttpError,
  HeartbeatManager,
  McpStdioServer,
  createBridgeTools,
} from '@agentrouter-top/agent-bridge'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'

async function createIsolatedDb() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function callMcpTool(
  server: McpStdioServer,
  output: PassThrough,
  id: number,
  name: string,
  args: Record<string, unknown>,
) {
  const chunks: string[] = []
  const onData = (c: Buffer | string) => chunks.push(c.toString())
  output.on('data', onData)
  try {
    await server.handleLine(
      JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    )
  } finally {
    output.off('data', onData)
  }
  const line = chunks.join('').trim().split('\n').pop()!
  return JSON.parse(line) as {
    result?: { isError?: boolean; structuredContent?: Record<string, unknown>; content?: Array<{ text: string }> }
    error?: { message: string }
  }
}

describe('Backend PR 2: Event Stream v2, /interact, pending-decisions, container_emit_ui, container_create_space', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(envExtra: Record<string, string> = {}) {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr2-contract-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const bridgeToken = 'brg_pr2_contract_secret'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      ADMIN_TOKEN: 'adm_pr2_contract_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '50',
      TRASH_REAPER_INTERVAL_MS: '0',
      ...envExtra,
    })
    cleanups.push(() => runtime.close())
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-pr2-work-'))
    cleanups.push(() => rm(workDir, { recursive: true, force: true }))
    const client = new AgentBridgeClient({
      baseUrl: runtime.baseUrl,
      token: bridgeToken,
      agentId: 'agent_pr2_test',
    })
    return {
      runtime,
      base: runtime.baseUrl,
      bridgeToken,
      brgHdr: { Authorization: `Bearer ${bridgeToken}`, 'Content-Type': 'application/json' },
      client,
      workDir,
    }
  }

  async function createProject(
    base: string,
    hdr: Record<string, string>,
    title: string,
    kind: 'main' | 'chat' | 'space' = 'space',
  ) {
    const res = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, kind, workflowMode: 'direct' }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { project: { id: string; title: string; kind: string } }).project
  }

  it(
    '1. Emits ui_component & system_notice, handles supersedesComponentId & pending-decisions filtering, and executes /interact with idempotency + turn lock',
    { timeout: 30_000 },
    async () => {
      const { base, brgHdr, runtime } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_pr2_a' }
      const hdrB = { 'X-Subject': 'tenant_pr2_b' }
      const projA = await createProject(base, hdrA, 'PR2 测试空间')

      // 1a. Emit interactive choice component (bell-eligible), report (non-interactive), and quiet form (requiresBell=false)
      const emitChoice1 = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/ui-components`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          componentId: 'uic_choice_1',
          componentType: 'choice',
          title: '确认技术方案',
          summary: '请选择水冷或风冷方案',
          props: { options: ['水冷', '风冷'] },
        }),
      })
      expect(emitChoice1.status).toBe(201)
      const choice1Res = (await emitChoice1.json()) as { event: ProjectEvent }
      expect(choice1Res.event.payload).toMatchObject({
        kind: 'ui_component',
        componentId: 'uic_choice_1',
        componentType: 'choice',
        interactive: true,
        status: 'open',
      })

      const emitReport = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/ui-components`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          componentType: 'report',
          title: '自动诊断报告',
          props: { sections: [{ title: '结论', body: '正常' }] },
        }),
      })
      expect(emitReport.status).toBe(201)
      const reportRes = (await emitReport.json()) as { event: ProjectEvent }
      expect(reportRes.event.payload).toMatchObject({
        kind: 'ui_component',
        componentType: 'report',
        interactive: false,
      })

      const emitQuiet = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/ui-components`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          componentId: 'uic_quiet_1',
          componentType: 'form',
          requiresBell: false,
          title: '可选补充问卷',
          props: { fields: [] },
        }),
      })
      expect(emitQuiet.status).toBe(201)

      // 1b. Supersede uic_choice_1 with uic_choice_2, emit legacy card + system_notice
      const emitChoice2 = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'ui_component',
            componentId: 'uic_choice_2',
            componentType: 'choice',
            interactive: true,
            title: '确认技术方案（更新版）',
            supersedesComponentId: 'uic_choice_1',
            props: { options: ['浸没液冷', '冷板液冷'] },
          },
        }),
      })
      expect(emitChoice2.status).toBe(201)

      const emitCard = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_legacy_1',
            card: {
              type: 'approval_gate',
              title: '旧版审批门',
              summary: '请确认旧版审批',
              scopeItems: [{ label: '同意旧版审批' }],
            },
          },
        }),
      })
      expect(emitCard.status).toBe(201)

      const emitNotice = await fetch(`${base}/api/bridge/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'system_notice',
            noticeId: 'ntc_1',
            noticeType: 'info',
            tone: 'info',
            title: '系统已完成预检',
            detail: '全部文件格式有效',
          },
        }),
      })
      expect(emitNotice.status).toBe(201)

      // Verify uic_choice_1 row in PG was marked superseded
      const oldRow = await runtime.store.pool.query(
        `SELECT card_status, payload->>'status' AS payload_status FROM project_events WHERE project_id = $1 AND card_id = 'uic_choice_1'`,
        [projA.id],
      )
      expect(oldRow.rows[0]).toEqual({ card_status: 'superseded', payload_status: 'superseded' })

      // 1c. pending-decisions includes uic_choice_2 + crd_legacy_1 ONLY, and enforces tenant isolation
      const pendingARes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      expect(pendingARes.status).toBe(200)
      const pendingA = (await pendingARes.json()) as {
        count: number
        items: Array<{ cardId: string; componentId: string; kind: string; componentType?: string }>
      }
      expect(pendingA.count).toBe(2)
      expect(pendingA.items.map((i) => i.componentId)).toEqual(['crd_legacy_1', 'uic_choice_2'])
      expect(pendingA.items.find((i) => i.componentId === 'uic_choice_2')?.componentType).toBe('choice')

      const pendingBRes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrB })
      expect((await pendingBRes.json()) as { count: number }).toMatchObject({ count: 0 })

      // 1d. Interact with uic_choice_2 using /interact -> resolves component, clears bell, supports idempotency replay while in-flight
      const interactRes = await fetch(
        `${base}/api/container/v1/projects/${projA.id}/components/uic_choice_2/interact`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            action: 'select',
            selectedIds: ['cold_plate'],
            comment: '采用冷板液冷',
            idempotencyKey: 'int_key_1',
          }),
        },
      )
      expect(interactRes.status).toBe(200)
      const interacted = (await interactRes.json()) as {
        deduplicated: boolean
        componentId: string
        status: string
        event: ProjectEvent
      }
      expect(interacted).toMatchObject({
        deduplicated: false,
        componentId: 'uic_choice_2',
        status: 'resolved',
      })
      expect(interacted.event.payload).toMatchObject({
        kind: 'ui_interaction',
        componentId: 'uic_choice_2',
        componentType: 'choice',
        action: 'select',
        selectedIds: ['cold_plate'],
        comment: '采用冷板液冷',
      })

      // Replay with same idempotencyKey while turn is in-flight succeeds
      const replayRes = await fetch(
        `${base}/api/container/v1/projects/${projA.id}/components/uic_choice_2/interact`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'select', idempotencyKey: 'int_key_1' }),
        },
      )
      expect(replayRes.status).toBe(200)
      expect((await replayRes.json()) as { deduplicated: boolean }).toMatchObject({ deduplicated: true })

      // Second distinct interact returns 409 component_already_resolved
      const secondRes = await fetch(
        `${base}/api/container/v1/projects/${projA.id}/components/uic_choice_2/interact`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'select', idempotencyKey: 'int_key_2' }),
        },
      )
      expect(secondRes.status).toBe(409)

      // Dismiss works even while turn is in-flight, and removes uic_quiet_1
      const dismissRes = await fetch(
        `${base}/api/container/v1/projects/${projA.id}/components/uic_quiet_1/interact`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'dismiss', idempotencyKey: 'int_dismiss_1' }),
        },
      )
      expect(dismissRes.status).toBe(200)
      expect((await dismissRes.json()) as { status: string }).toMatchObject({ status: 'dismissed' })

      // Legacy card on /interact is rejected with 409 legacy_card
      const legacyOnInteract = await fetch(
        `${base}/api/container/v1/projects/${projA.id}/components/crd_legacy_1/interact`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'dismiss' }),
        },
      )
      expect(legacyOnInteract.status).toBe(409)

      // Now only crd_legacy_1 remains in pending-decisions
      const pendingAfter = (await (
        await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      ).json()) as { count: number; items: Array<{ componentId: string }> }
      expect(pendingAfter.count).toBe(1)
      expect(pendingAfter.items[0]!.componentId).toBe('crd_legacy_1')
    },
  )

  it(
    '2. Normalizes legacy events on ?format=v2 / ?normalized=1 for /projects/:id, /events, beforeSeq hydration, and SSE while preserving raw default',
    { timeout: 30_000 },
    async () => {
      const { base, brgHdr } = await bootRuntime()
      const hdr = { 'X-Subject': 'tenant_pr2_norm' }
      const proj = await createProject(base, hdr, '流式归一化测试')

      // Intake landed (legacy text + meta.eventKind === 'materials_landed')
      const intakeRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/intake-landed`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batchId: 'batch_norm_1',
          destination: 'project',
          destinationLabel: '当前空间',
          files: [{ filename: '招标书.pdf', bytes: 1024, area: 'inputs' }],
        }),
      })
      expect(intakeRes.status).toBe(201)

      // Legacy card + card_response
      const cardRes = await fetch(`${base}/api/bridge/v1/projects/${proj.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_norm_1',
            card: {
              type: 'approval_gate',
              title: '旧版确认卡片',
              summary: '是否继续生成标书',
              scopeItems: [{ label: '继续生成标书' }],
            },
          },
        }),
      })
      expect(cardRes.status).toBe(201)

      const respondRes = await fetch(`${base}/api/container/v1/projects/${proj.id}/cards/crd_norm_1/respond`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'approve', comment: '继续' }),
      })
      expect(respondRes.status).toBe(200)

      // Raw GET /events preserves legacy kinds
      const rawEvents = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/events`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(rawEvents.events.map((e) => e.payload.kind)).toEqual(['text', 'card', 'card_response'])

      // Normalized GET /events?format=v2 and ?normalized=1 and GET /projects/:id?format=v2
      // On format=v2, server-driven `turn_status` tracks in-flight/completed turns; hydration drops completed turn_status
      // and keeps only the live active `running` turn_status for the unanswered ui_interaction.
      const v2Events = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/events?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(v2Events.events.map((e) => e.payload.kind)).toEqual([
        'materials_landed',
        'turn_status',
        'ui_component',
        'turn_status',
        'ui_interaction',
        'turn_status',
      ])
      expect(v2Events.events[2]!.payload).toMatchObject({
        kind: 'ui_component',
        componentId: 'crd_norm_1',
        componentType: 'choice',
        status: 'resolved',
      })

      const norm1Events = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}/events?normalized=1&beforeSeq=999`, {
          headers: hdr,
        })
      ).json()) as { events: ProjectEvent[] }
      expect(norm1Events.events.map((e) => e.payload.kind)).toEqual([
        'materials_landed',
        'ui_component',
        'ui_interaction',
      ])

      const v2Proj = (await (
        await fetch(`${base}/api/container/v1/projects/${proj.id}?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(v2Proj.events.map((e) => e.payload.kind)).toEqual([
        'materials_landed',
        'ui_component',
        'ui_interaction',
        'turn_status',
      ])

      // Live SSE stream with ?format=v2 emits normalized project_event payloads
      const ac = new AbortController()
      const sseRes = await fetch(
        `${base}/api/container/v1/projects/${proj.id}/events/stream?format=v2&afterSeq=0`,
        { headers: hdr, signal: ac.signal },
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let buf = ''
      const seenKinds: string[] = []
      while (seenKinds.length < 4) {
        const { value, done } = await reader.read()
        if (done) break
        buf += decoder.decode(value, { stream: true })
        for (const frame of buf.split('\n\n')) {
          if (!frame.includes('event: project_event')) continue
          const dataLine = frame.split('\n').find((l) => l.startsWith('data:'))
          if (dataLine) {
            const evt = JSON.parse(dataLine.slice(5).trim()) as ProjectEvent
            if (!seenKinds.includes(evt.payload.kind)) seenKinds.push(evt.payload.kind)
          }
        }
      }
      ac.abort()
      expect(seenKinds).toEqual(['materials_landed', 'turn_status', 'ui_component', 'ui_interaction'])
    },
  )

  it(
    '3. Executes container_emit_ui and container_create_space over real McpStdioServer + AgentBridgeClient, copies project & personal files, enforces idempotency & active space quota',
    { timeout: 30_000 },
    async () => {
      const { base, client, workDir } = await bootRuntime({
        MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
      })
      const hdr = { 'X-Subject': 'tenant_pr2_mcp' }
      const mainRes = await fetch(`${base}/api/container/v1/spaces/main`, {
        method: 'POST',
        headers: hdr,
      })
      expect(mainRes.status).toBe(200)
      const mainProj = ((await mainRes.json()) as { project: { id: string; title: string; kind: string } }).project
      expect(mainProj.kind).toBe('main')

      // Upload 1 project file + 1 personal space file
      const upProjRes = await fetch(`${base}/api/container/v1/projects/${mainProj.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('招标要求.md'),
          'X-Sandbox-Filename': encodeURIComponent('招标要求.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
          'X-Sandbox-Area': 'inputs',
        },
        body: '# 招标要求\n按期交付。\n',
      })
      expect(upProjRes.status).toBe(201)
      const projFile = ((await upProjRes.json()) as { file: { id: string } }).file

      const upPersonalRes = await fetch(`${base}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('company/资质汇总.txt'),
          'X-Sandbox-Filename': encodeURIComponent('资质汇总.txt'),
          'X-Sandbox-Mime-Type': 'text/plain',
        },
        body: 'ISO9001 有效期内',
      })
      expect(upPersonalRes.status).toBe(201)
      const personalFile = ((await upPersonalRes.json()) as { file: { id: string } }).file

      const output = new PassThrough()
      const tools = createBridgeTools(
        { client, heartbeats: new HeartbeatManager(client), workDir, toolProfile: 'frontdesk' },
        { profile: 'frontdesk' },
      )
      const server = new McpStdioServer({ tools, toolProfile: 'frontdesk', output })

      // 3a. container_emit_ui via real MCP JSON-RPC
      const emitResp = await callMcpTool(server, output, 1, 'container_emit_ui', {
        projectId: mainProj.id,
        componentType: 'comparison',
        title: '方案对比',
        props: { columns: ['A', 'B'], rows: [] },
      })
      expect(emitResp.result?.isError).not.toBe(true)
      expect(emitResp.result?.structuredContent).toMatchObject({
        deduplicated: false,
        event: { payload: { kind: 'ui_component', componentType: 'comparison', interactive: true } },
      })

      // 3b. Missing copyFileId fails cleanly without creating an orphan space
      const missingResp = await callMcpTool(server, output, 2, 'container_create_space', {
        projectId: mainProj.id,
        title: '不应创建成功',
        copyFileIds: ['fil_missing_123'],
      })
      expect(missingResp.result?.isError).toBe(true)
      const afterMissingList = (await (
        await fetch(`${base}/api/container/v1/projects`, { headers: hdr })
      ).json()) as { projects: Array<{ id: string }> }
      expect(afterMissingList.projects).toHaveLength(1)

      // 3c. container_create_space creates space, copies both files into inputs/, writes README.md, emits space_entry ui_component
      const createResp = await callMcpTool(server, output, 3, 'container_create_space', {
        projectId: mainProj.id,
        title: '智慧园区标书空间',
        description: '从主助理拆分出来的独立空间',
        initialPrompt: '先梳理技术得分表',
        copyFileIds: [projFile.id, personalFile.id],
        idempotencyKey: 'space_create_1',
      })
      expect(createResp.result?.isError).not.toBe(true)
      const created = createResp.result?.structuredContent as {
        space: { id: string; kind: string; title: string }
        event: ProjectEvent
        copiedFilesCount: number
        deduplicated: boolean
      }
      expect(created.deduplicated).toBe(false)
      expect(created.copiedFilesCount).toBe(2)
      expect(created.space).toMatchObject({ kind: 'space', title: '智慧园区标书空间' })
      expect(created.event.payload).toMatchObject({
        kind: 'ui_component',
        componentType: 'space_entry',
        interactive: false,
        requiresBell: false,
        props: { spaceId: created.space.id, title: '智慧园区标书空间', fileCount: 2 },
      })

      // Verify copied files + README in the new space
      const spaceDetail = (await (
        await fetch(`${base}/api/container/v1/projects/${created.space.id}`, { headers: hdr })
      ).json()) as { files: Array<{ area: string; filename: string }> }
      expect(spaceDetail.files.filter((f) => f.area === 'inputs').map((f) => f.filename).sort()).toEqual([
        '招标要求.md',
        '资质汇总.txt',
      ])
      const readmeRes = await fetch(`${base}/api/container/v1/projects/${created.space.id}/readme`, {
        headers: hdr,
      })
      expect(readmeRes.status).toBe(200)
      expect(((await readmeRes.json()) as { markdown: string }).markdown).toContain('先梳理技术得分表')

      // 3d. Idempotency replay returns same space without hitting quota limit (currently 2/2 active!)
      const replayResp = await callMcpTool(server, output, 4, 'container_create_space', {
        projectId: mainProj.id,
        title: '智慧园区标书空间',
        copyFileIds: [projFile.id, personalFile.id],
        idempotencyKey: 'space_create_1',
      })
      expect(replayResp.result?.isError).not.toBe(true)
      expect(replayResp.result?.structuredContent).toMatchObject({
        deduplicated: true,
        copiedFilesCount: 2,
        space: { id: created.space.id },
      })

      // 3e. Creating a 3rd active project hits MAX_ACTIVE_PROJECTS_PER_SUBJECT=2 -> 403 active_project_limit_reached
      await expect(
        client.createSpaceFromProject(mainProj.id, {
          title: '超额空间',
          idempotencyKey: 'space_create_quota_hit',
        }),
      ).rejects.toMatchObject({
        status: 403,
        code: 'active_project_limit_reached',
      } satisfies Partial<BridgeHttpError>)
    },
  )
})
