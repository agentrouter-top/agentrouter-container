import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

const STARTER_MD = `# 智慧园区综合运维技术方案（范本）

## 1. 项目概况与建设边界

本方案面向 [待替换：招标单位名称] 下属 [待替换：园区名称及总建筑面积] 综合运维服务。

## 2. 故障分级与 SLA 响应矩阵

| 故障级别 | 响应时限 | 到场时限 | 恢复目标 |
| --- | :---: | :---: | --- |
| P1 重大故障 | [待替换：P1响应时限，如15分钟] | 30 分钟 | 2 小时内 |
| P2 一般故障 | 30 分钟 | 2 小时 | 4 小时内 |
`

const OPENING_GUIDE =
  '已为您展开《智慧园区运维技术标_范本.md》（v0.1）。您可以直接上传招标文件、语音或文字补充核心参数，或直接点击右侧高亮的 `[待替换：...]` 槽位发起改稿。'

describe('Template-First Atomic Project Creation & Version Diff Readiness', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'atomically seeds deliverables/v0.1 template file, proactive agent opening event, intake metadata, immediate docx export, and v0.1->v1.0 readiness',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-starter-tpl-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_starter_tpl_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const subject = 'starter_tpl_customer'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-tpl-1' })

      // 1. Reject unsafe path traversal in starterTemplate filename or versionLabel
      const badFilenameRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          title: 'Bad Template',
          workflowMode: 'direct',
          starterTemplate: {
            templateId: 'case-smart-park',
            templateTitle: '智慧园区千万级运维技术标',
            filename: '../evil.md',
            contentMarkdown: STARTER_MD,
            openingMessage: OPENING_GUIDE,
          },
        }),
      })
      expect(badFilenameRes.status).toBe(400)

      const badVerRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          title: 'Bad Version',
          workflowMode: 'direct',
          starterTemplate: {
            templateId: 'case-smart-park',
            templateTitle: '智慧园区千万级运维技术标',
            filename: '智慧园区运维技术标_范本.md',
            contentMarkdown: STARTER_MD,
            openingMessage: OPENING_GUIDE,
            versionLabel: '../v0.1',
          },
        }),
      })
      expect(badVerRes.status).toBe(400)

      // 2. Atomic project creation with starterTemplate
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          title: '智慧园区千万级运维技术标',
          workflowMode: 'direct',
          intakeData: { entry: 'template_first' },
          starterTemplate: {
            templateId: 'case-smart-park',
            templateTitle: '智慧园区千万级运维技术标',
            filename: '智慧园区运维技术标_范本.md',
            contentMarkdown: STARTER_MD,
            openingMessage: OPENING_GUIDE,
            versionLabel: 'v0.1',
          },
        }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as {
        project: {
          id: string
          lastEventSeq: number
          intakeData: Record<string, unknown>
        }
        starterFile: {
          id: string
          area: string
          path: string
          filename: string
          version: string
          uploadedBy: string
          sha256: string
          bytes: number
        }
        openingEvent: {
          seq: number
          actor: { role: string; id: string; name?: string }
          payload: { kind: string; body: string; meta?: Record<string, unknown> }
        }
      }

      expect(created.project.lastEventSeq).toBe(1)
      expect(created.project.intakeData).toMatchObject({
        entry: 'template_first',
        templateId: 'case-smart-park',
        templateTitle: '智慧园区千万级运维技术标',
        starterTemplateFileId: created.starterFile.id,
        starterTemplateFilename: '智慧园区运维技术标_范本.md',
        starterTemplatePath: 'deliverables/v0.1/智慧园区运维技术标_范本.md',
        starterTemplateVersion: 'v0.1',
      })

      expect(created.starterFile.area).toBe('deliverables')
      expect(created.starterFile.path).toBe('v0.1/智慧园区运维技术标_范本.md')
      expect(created.starterFile.filename).toBe('智慧园区运维技术标_范本.md')
      expect(created.starterFile.version).toBe('v0.1')
      expect(created.starterFile.uploadedBy).toBe('agent')
      expect(created.starterFile.sha256).toMatch(/^[a-f0-9]{64}$/)
      expect(created.starterFile.bytes).toBe(Buffer.byteLength(STARTER_MD, 'utf8'))

      expect(created.openingEvent.seq).toBe(1)
      expect(created.openingEvent.actor).toEqual({
        role: 'agent',
        id: 'template_guide',
        name: '专属顾问',
      })
      expect(created.openingEvent.payload.kind).toBe('text')
      expect(created.openingEvent.payload.body).toBe(OPENING_GUIDE)
      expect(created.openingEvent.payload.meta).toMatchObject({
        templateId: 'case-smart-park',
        starterFileId: created.starterFile.id,
      })

      // 3. Verify GET /projects/:id returns the persisted file + opening event cleanly
      const detailRes = await fetch(`${baseUrl}/api/container/v1/projects/${created.project.id}`, {
        headers: { 'X-Subject': subject },
      })
      expect(detailRes.status).toBe(200)
      const detail = (await detailRes.json()) as {
        files: Array<{ id: string; path: string; version?: string }>
        events: Array<{ seq: number; actor: { role: string; id: string } }>
      }
      expect(detail.files).toHaveLength(1)
      expect(detail.files[0]!.id).toBe(created.starterFile.id)
      expect(detail.events).toHaveLength(1)
      expect(detail.events[0]!.actor.role).toBe('agent')

      // 4. Verify immediate GET /export?format=docx returns a valid Word (.docx) archive on second 0
      const exportRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${created.project.id}/files/${created.starterFile.id}/export?format=docx`,
        { headers: { 'X-Subject': subject } },
      )
      expect(exportRes.status).toBe(200)
      expect(exportRes.headers.get('content-type')).toBe(
        'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      )
      const docxBuf = Buffer.from(await exportRes.arrayBuffer())
      expect(docxBuf[0]).toBe(0x50)
      expect(docxBuf[1]).toBe(0x4b)
      const zip = await JSZip.loadAsync(docxBuf)
      const xml = await zip.file('word/document.xml')?.async('string')
      expect(xml).toContain('智慧园区综合运维技术方案')
      expect(xml).toContain('待替换：招标单位名称')

      // 5. Verify Bridge sandbox manifest exposes the starter file under deliverables/v0.1/
      const manifest = await bridge.getSandbox(created.project.id)
      expect(manifest.files).toHaveLength(1)
      expect(manifest.files[0]!.area).toBe('deliverables')
      expect(manifest.files[0]!.path).toBe('v0.1/智慧园区运维技术标_范本.md')
      expect(manifest.project.intakeData.starterTemplateFilename).toBe('智慧园区运维技术标_范本.md')

      // 6. Verify ordinary project creation WITHOUT starterTemplate remains 100% backward compatible
      const plainRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Plain Project', workflowMode: 'consult' }),
      })
      expect(plainRes.status).toBe(201)
      const plainJson = (await plainRes.json()) as Record<string, unknown>
      expect(plainJson.project).toBeTruthy()
      expect('starterFile' in plainJson).toBe(false)
      expect('openingEvent' in plainJson).toBe(false)

      // 7. Verify Blank Project creation (workflowMode='direct', entry='blank_project', no starterTemplate)
      // has uploadUnlocked=true, starterFile=null/absent, lastEventSeq=0, and allows immediate silent file upload with 0 events
      const blankRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          title: '未命名空白项目',
          workflowMode: 'direct',
          intakeData: { entry: 'blank_project' },
        }),
      })
      expect(blankRes.status).toBe(201)
      const blankJson = (await blankRes.json()) as {
        project: {
          id: string
          title: string
          workflowMode: string
          uploadUnlocked: boolean
          lastEventSeq: number
          intakeData: Record<string, unknown>
        }
        starterFile?: unknown
        openingEvent?: unknown
      }
      expect(blankJson.project.title).toBe('未命名空白项目')
      expect(blankJson.project.workflowMode).toBe('direct')
      expect(blankJson.project.uploadUnlocked).toBe(true)
      expect(blankJson.project.lastEventSeq).toBe(0)
      expect(blankJson.project.intakeData).toMatchObject({ entry: 'blank_project' })
      expect(blankJson.starterFile ?? null).toBeNull()
      expect(blankJson.openingEvent ?? null).toBeNull()

      const blankUploadRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${blankJson.project.id}/files`,
        {
          method: 'POST',
          headers: {
            'X-Subject': subject,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': encodeURIComponent('空白项目资料.txt'),
            'X-Sandbox-Filename': encodeURIComponent('空白项目资料.txt'),
            'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          },
          body: '用于验证空白项目上传就绪',
        },
      )
      expect(blankUploadRes.status).toBe(201)

      const blankDetailRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${blankJson.project.id}`,
        { headers: { 'X-Subject': subject } },
      )
      expect(blankDetailRes.status).toBe(200)
      const blankDetail = (await blankDetailRes.json()) as {
        files: Array<{ filename: string; area: string }>
        events: unknown[]
      }
      expect(blankDetail.files).toHaveLength(1)
      expect(blankDetail.files[0]!.area).toBe('inputs')
      expect(blankDetail.files[0]!.filename).toBe('空白项目资料.txt')
      expect(blankDetail.events).toHaveLength(0)
    },
  )
})
