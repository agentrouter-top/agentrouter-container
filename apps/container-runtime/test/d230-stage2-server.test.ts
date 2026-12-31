import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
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

describe('D2.30 Stage 2 Server Contracts: Line-Level Source Citation Slice & Pending-Decision Separation', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime() {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-d230-s2-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const bridgeToken = 'brg_d230_stage2_secret'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      ADMIN_TOKEN: 'adm_d230_stage2_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return {
      runtime,
      base: runtime.baseUrl,
      brgHdr: { Authorization: `Bearer ${bridgeToken}` },
    }
  }

  async function createSpace(base: string, hdr: Record<string, string>, title: string) {
    const res = await fetch(`${base}/api/container/v1/projects`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title, workflowMode: 'direct' }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { project: { id: string; title: string } }).project
  }

  async function uploadFile(
    base: string,
    hdr: Record<string, string>,
    projectId: string,
    { filename, relPath, mimeType, body }: { filename: string; relPath: string; mimeType: string; body: string | Uint8Array },
  ) {
    const res = await fetch(`${base}/api/container/v1/projects/${projectId}/files`, {
      method: 'POST',
      headers: {
        ...hdr,
        'Content-Type': 'application/octet-stream',
        'X-Sandbox-Path': encodeURIComponent(relPath),
        'X-Sandbox-Filename': encodeURIComponent(filename),
        'X-Sandbox-Mime-Type': mimeType,
        'X-Sandbox-Area': 'inputs',
      },
      body: typeof body === 'string' ? body : new Uint8Array(body),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { file: { id: string; filename: string; bytes: number } }).file
  }

  it(
    '1. GET /files/:fileId/lines returns exact line slice + optional headerLine and strictly rejects out-of-range, binary, and cross-tenant reads',
    { timeout: 30_000 },
    async () => {
      const { base } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_s2_cite_a' }
      const hdrB = { 'X-Subject': 'tenant_s2_cite_b' }

      const spaceA = await createSpace(base, hdrA, '标书引用空间A')
      const spaceB = await createSpace(base, hdrB, '他人空间B')

      const mdFile = await uploadFile(base, hdrA, spaceA.id, {
        filename: '技术规格.md',
        relPath: '技术规格.md',
        mimeType: 'text/markdown',
        body: [
          '# 液冷智算中心规范',
          '第 2 行：全年设计 PUE <= 1.15',
          '第 3 行：核心机柜单柜功率 40kW',
          '第 4 行：交付周期 60 个自然日',
          '第 5 行：质保期 5 年',
        ].join('\n'),
      })

      const csvFile = await uploadFile(base, hdrA, spaceA.id, {
        filename: '报价清单.csv',
        relPath: '报价清单.csv',
        mimeType: 'text/csv',
        body: [
          '分项名称,数量,含税总价(元)',
          '液冷机柜,12,1800000',
          '配电列头柜,4,420000',
          '驻场运维服务,1,360000',
        ].join('\n'),
      })

      const pdfFile = await uploadFile(base, hdrA, spaceA.id, {
        filename: '营业执照.pdf',
        relPath: '营业执照.pdf',
        mimeType: 'application/pdf',
        body: Buffer.from('%PDF-1.4 binary payload', 'utf8'),
      })

      const secretFileB = await uploadFile(base, hdrB, spaceB.id, {
        filename: '机密报价.md',
        relPath: '机密报价.md',
        mimeType: 'text/markdown',
        body: 'Tenant B line 1\nTenant B line 2\n',
      })

      // 1a. Valid Markdown slice
      const mdRes = await fetch(
        `${base}/api/container/v1/projects/${spaceA.id}/files/${mdFile.id}/lines?startLine=2&endLine=4`,
        { headers: hdrA },
      )
      expect(mdRes.status).toBe(200)
      const mdJson = (await mdRes.json()) as {
        fileId: string
        filename: string
        path: string
        area: string
        scope: string
        startLine: number
        endLine: number
        totalLines: number
        lines: string[]
      }
      expect(mdJson).toMatchObject({
        fileId: mdFile.id,
        filename: '技术规格.md',
        area: 'inputs',
        scope: 'project',
        startLine: 2,
        endLine: 4,
        totalLines: 5,
        lines: [
          '第 2 行：全年设计 PUE <= 1.15',
          '第 3 行：核心机柜单柜功率 40kW',
          '第 4 行：交付周期 60 个自然日',
        ],
      })

      // 1b. Valid CSV slice with headerLine=1
      const csvRes = await fetch(
        `${base}/api/container/v1/projects/${spaceA.id}/files/${csvFile.id}/lines?startLine=3&endLine=4&headerLine=1`,
        { headers: hdrA },
      )
      expect(csvRes.status).toBe(200)
      const csvJson = (await csvRes.json()) as {
        headerLine: number
        headerText: string
        startLine: number
        endLine: number
        totalLines: number
        lines: string[]
      }
      expect(csvJson).toMatchObject({
        headerLine: 1,
        headerText: '分项名称,数量,含税总价(元)',
        startLine: 3,
        endLine: 4,
        totalLines: 4,
        lines: ['配电列头柜,4,420000', '驻场运维服务,1,360000'],
      })

      // 1c. Rejects out-of-range lines, inverted range, invalid headerLine, oversized span (NEVER fabricates!)
      for (const [label, qs] of [
        ['endLine > totalLines', 'startLine=4&endLine=9'],
        ['startLine > totalLines', 'startLine=99&endLine=100'],
        ['endLine < startLine', 'startLine=4&endLine=2'],
        ['headerLine >= startLine', 'startLine=2&endLine=3&headerLine=2'],
        ['span > 200', 'startLine=1&endLine=250'],
        ['non-positive startLine', 'startLine=0&endLine=2'],
      ] as const) {
        const badRes = await fetch(
          `${base}/api/container/v1/projects/${spaceA.id}/files/${mdFile.id}/lines?${qs}`,
          { headers: hdrA },
        )
        expect(badRes.status, label).toBe(400)
        const err = (await badRes.json()) as { error?: { code?: string } }
        expect(err.error?.code, label).toBe('invalid_line_range')
      }

      // 1d. Rejects binary file cleanly
      const binRes = await fetch(
        `${base}/api/container/v1/projects/${spaceA.id}/files/${pdfFile.id}/lines?startLine=1&endLine=1`,
        { headers: hdrA },
      )
      expect(binRes.status).toBe(400)
      const binErr = (await binRes.json()) as { error?: { code?: string } }
      expect(binErr.error?.code).toBe('binary_file_use_fetch_local')

      // 1e. Rejects cross-tenant fileId (404) & cross-tenant projectId (403)
      const crossFileRes = await fetch(
        `${base}/api/container/v1/projects/${spaceA.id}/files/${secretFileB.id}/lines?startLine=1&endLine=1`,
        { headers: hdrA },
      )
      expect(crossFileRes.status).toBe(404)

      const crossProjRes = await fetch(
        `${base}/api/container/v1/projects/${spaceB.id}/files/${secretFileB.id}/lines?startLine=1&endLine=1`,
        { headers: hdrA },
      )
      expect(crossProjRes.status).toBe(403)
    },
  )

  it(
    '2. GET /api/container/v1/pending-decisions returns ONLY open interactive cards across spaces, excludes ordinary messages/receipts, enforces tenant scope, and clears immediately after card respond',
    { timeout: 30_000 },
    async () => {
      const { base, brgHdr } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_s2_bell_a' }
      const hdrB = { 'X-Subject': 'tenant_s2_bell_b' }

      const spaceA1 = await createSpace(base, hdrA, '华东园区交付空间')
      const spaceA2 = await createSpace(base, hdrA, '华南智算投标空间')
      const spaceOther = await createSpace(base, hdrB, '其他租户空间')

      // Post ordinary customer text, agent text with citations, and materials_landed receipt
      const custMsgRes = await fetch(`${base}/api/container/v1/projects/${spaceA1.id}/events`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '先帮我梳理资料', format: 'plain' }),
      })
      expect(custMsgRes.status).toBe(201)

      const agentTextRes = await fetch(`${base}/api/bridge/v1/projects/${spaceA1.id}/events`, {
        method: 'POST',
        headers: { ...brgHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          payload: {
            kind: 'text',
            body: '已初步核对招标规范。',
            citations: [{ fileId: 'fil_dummy_1', filename: '规范.md', startLine: 1, endLine: 2 }],
          },
        }),
      })
      expect(agentTextRes.status).toBe(201)

      const landedRes = await fetch(`${base}/api/container/v1/projects/${spaceA1.id}/intake-landed`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          batchId: 'drop_s2_quiet_1',
          destination: 'project',
          destinationLabel: '华东园区交付空间',
          files: [{ filename: '需求说明.md', bytes: 120, mimeType: 'text/markdown', area: 'inputs' }],
        }),
      })
      expect(landedRes.status).toBe(201)

      // Zero open cards yet -> pending-decisions MUST be empty (ordinary events & receipts excluded!)
      const emptyRes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      expect(emptyRes.status).toBe(200)
      const emptyJson = (await emptyRes.json()) as { count: number; items: unknown[] }
      expect(emptyJson).toEqual({ count: 0, items: [] })

      // Post open clarification_form on spaceA1, open approval_gate on spaceA2, and an open card on tenant B
      const postCard = async (projectId: string, cardId: string, card: Record<string, unknown>) => {
        const res = await fetch(`${base}/api/bridge/v1/projects/${projectId}/events`, {
          method: 'POST',
          headers: { ...brgHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ payload: { kind: 'card', cardId, card } }),
        })
        expect(res.status).toBe(201)
      }

      await postCard(spaceA1.id, 'crd_s2_qa_1', {
        type: 'clarification_form',
        title: '确认投标重点方向',
        description: '需要确认评分侧重点',
        fields: [
          {
            id: 'focus',
            label: '优先强化哪项？',
            type: 'select',
            required: true,
            options: [
              { value: 'tech', label: '技术方案深度' },
              { value: 'price', label: '商务报价优势' },
            ],
          },
        ],
      })
      await postCard(spaceA2.id, 'crd_s2_gate_2', {
        type: 'approval_gate',
        title: '审批执行大纲',
        summary: '按三章结构输出初稿',
        scopeItems: [{ label: '技术方案初稿' }],
      })
      await postCard(spaceOther.id, 'crd_s2_other_tenant', {
        type: 'approval_gate',
        title: '他人审批卡片',
        summary: '绝不能泄露给租户A',
        scopeItems: [{ label: '隔离项' }],
      })

      // Tenant A sees strictly 2 open cards (never tenant B's card, never text/receipt events!)
      const twoRes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      expect(twoRes.status).toBe(200)
      const twoJson = (await twoRes.json()) as {
        count: number
        items: Array<{
          cardId: string
          projectId: string
          projectTitle: string
          cardType: string
          title: string
          summary: string
          seq: number
          createdAt: string
        }>
      }
      expect(twoJson.count).toBe(2)
      expect(twoJson.items.map((i) => i.cardId).sort()).toEqual(['crd_s2_gate_2', 'crd_s2_qa_1'])
      const qaItem = twoJson.items.find((i) => i.cardId === 'crd_s2_qa_1')!
      expect(qaItem).toMatchObject({
        projectId: spaceA1.id,
        projectTitle: '华东园区交付空间',
        cardType: 'clarification_form',
        title: '确认投标重点方向',
        summary: '需要确认评分侧重点',
      })
      expect(qaItem.seq).toBeGreaterThan(0)
      expect(qaItem.createdAt).toBeTruthy()

      // Respond to crd_s2_qa_1 -> immediately disappears from pending-decisions!
      const respond1 = await fetch(
        `${base}/api/container/v1/projects/${spaceA1.id}/cards/crd_s2_qa_1/respond`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit', values: { focus: 'tech' }, comment: '技术方案深度' }),
        },
      )
      expect(respond1.status).toBe(200)

      const oneRes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      const oneJson = (await oneRes.json()) as { count: number; items: Array<{ cardId: string }> }
      expect(oneJson.count).toBe(1)
      expect(oneJson.items[0]!.cardId).toBe('crd_s2_gate_2')

      // Respond to crd_s2_gate_2 -> pending-decisions drops to 0!
      const respond2 = await fetch(
        `${base}/api/container/v1/projects/${spaceA2.id}/cards/crd_s2_gate_2/respond`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve', comment: '同意按大纲推进' }),
        },
      )
      expect(respond2.status).toBe(200)

      const zeroRes = await fetch(`${base}/api/container/v1/pending-decisions`, { headers: hdrA })
      expect(await zeroRes.json()).toEqual({ count: 0, items: [] })
    },
  )
})
