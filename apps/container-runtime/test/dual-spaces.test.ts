import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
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
      `TRUNCATE TABLE space_files, project_usage_reports, project_usage_conversations,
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

describe('Dual-Layer Spaces Runtime (Shared Space [studio + customer] & Project Space)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'supports studio upload/read/forbid-customer-write-delete, customer upload/read/delete, strict cross-customer isolation, promote + dedup, docx export, quota-exempt static access, and bridge unified spaces manifest',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dual-spaces-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_dual_spaces_secret'
      const adminToken = 'adm_dual_spaces_secret'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '20000',
        USAGE_QUOTA_OVERAGE_MODE: 'hard_stop',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const baseUrl = runtime.baseUrl
      const custA = 'sub_customer_alpha'
      const custB = 'sub_customer_beta'

      // 1. Admin uploads a studio shared reference file (raw upload)
      const studioMd = '# 工作室技术标编写规范\n\n## 1. 评分响应矩阵要求\n\n每条评分点必须对应章节页码。'
      const studioUpRes = await fetch(`${baseUrl}/api/container/v1/spaces/studio/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('templates/技术标编写规范.md'),
          'X-Space-Filename': encodeURIComponent('技术标编写规范.md'),
          'X-Space-Mime-Type': 'text/markdown; charset=utf-8',
          'X-Space-Description': encodeURIComponent('工作室统一交付标准'),
          'X-Space-Tags': encodeURIComponent('template,standard'),
        },
        body: Buffer.from(studioMd, 'utf8'),
      })
      expect(studioUpRes.status).toBe(201)
      const { file: studioFile } = (await studioUpRes.json()) as {
        file: { id: string; scope: string; ownerSubject: string | null; path: string; tags: string[] }
      }
      expect(studioFile.scope).toBe('shared_studio')
      expect(studioFile.ownerSubject).toBeNull()
      expect(studioFile.path).toBe('templates/技术标编写规范.md')
      expect(studioFile.tags).toEqual(['template', 'standard'])

      // 2. Customer attempting to write or delete studio shared file MUST get 403!
      const custWriteStudio = await fetch(`${baseUrl}/api/container/v1/spaces/studio/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Filename': encodeURIComponent('hack.txt'),
        },
        body: Buffer.from('nope', 'utf8'),
      })
      expect(custWriteStudio.status).toBe(403)

      const custDelStudioDirect = await fetch(
        `${baseUrl}/api/container/v1/spaces/studio/files/${studioFile.id}`,
        { method: 'DELETE', headers: { 'X-Subject': custA } },
      )
      expect(custDelStudioDirect.status).toBe(403)

      const custDelStudioViaShared = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${studioFile.id}`,
        { method: 'DELETE', headers: { 'X-Subject': custA } },
      )
      expect(custDelStudioViaShared.status).toBe(403)

      // 3. Customer A uploads to shared_customer via BOTH raw upload AND multipart/form-data!
      const custAMd = '# 华星科技企业资质与历史业绩\n\n- ISO 9001 质量管理体系认证\n- 某市智慧园区 1200 万运维项目'
      const rawUpRes = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('company/企业资质摘要.md'),
          'X-Space-Filename': encodeURIComponent('企业资质摘要.md'),
        },
        body: Buffer.from(custAMd, 'utf8'),
      })
      expect(rawUpRes.status).toBe(201)
      const { file: custAFile1 } = (await rawUpRes.json()) as {
        file: { id: string; scope: string; ownerSubject: string; mimeType: string; sha256: string }
      }
      expect(custAFile1.scope).toBe('shared_customer')
      expect(custAFile1.ownerSubject).toBe(custA)
      expect(custAFile1.mimeType).toContain('text/markdown')

      const form = new FormData()
      form.append('file', new Blob(['营业执照副本文本内容'], { type: 'text/plain' }), '营业执照说明.txt')
      form.append('path', 'company/营业执照说明.txt')
      form.append('description', '客户通用营业执照说明')
      form.append('tags', 'company,license')
      const mpUpRes = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: { 'X-Subject': custA },
        body: form,
      })
      expect(mpUpRes.status).toBe(201)
      const { file: custAFile2 } = (await mpUpRes.json()) as {
        file: { id: string; path: string; tags: string[]; description?: string }
      }
      expect(custAFile2.path).toBe('company/营业执照说明.txt')
      expect(custAFile2.tags).toEqual(['company', 'license'])
      expect(custAFile2.description).toBe('客户通用营业执照说明')

      // Path traversal and dangerous file extension rejection
      const badPathRes = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'X-Space-Path': encodeURIComponent('../etc/passwd'),
          'X-Space-Filename': encodeURIComponent('passwd.txt'),
        },
        body: Buffer.from('bad', 'utf8'),
      })
      expect(badPathRes.status).toBe(400)

      const badExtRes = await fetch(`${baseUrl}/api/container/v1/spaces/shared/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'X-Space-Filename': encodeURIComponent('payload.exe'),
        },
        body: Buffer.from('MZ', 'utf8'),
      })
      expect(badExtRes.status).toBe(400)

      // 4. Listing & strict cross-customer isolation!
      const listA = await (
        await fetch(`${baseUrl}/api/container/v1/spaces/shared`, { headers: { 'X-Subject': custA } })
      ).json() as { studioFiles: Array<{ id: string }>; customerFiles: Array<{ id: string }> }
      expect(listA.studioFiles.map((f) => f.id)).toEqual([studioFile.id])
      expect(listA.customerFiles.map((f) => f.id)).toHaveLength(2)

      const listB = await (
        await fetch(`${baseUrl}/api/container/v1/spaces/shared`, { headers: { 'X-Subject': custB } })
      ).json() as { studioFiles: Array<{ id: string }>; customerFiles: Array<{ id: string }> }
      expect(listB.studioFiles.map((f) => f.id)).toEqual([studioFile.id])
      expect(listB.customerFiles).toEqual([])

      // Customer B CAN read studio file, CANNOT read/export/delete Customer A's shared file!
      const bReadStudio = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${studioFile.id}/content?inline=1`,
        { headers: { 'X-Subject': custB } },
      )
      expect(bReadStudio.status).toBe(200)
      expect(bReadStudio.headers.get('content-disposition')).toContain('inline')
      expect(await bReadStudio.text()).toBe(studioMd)

      const bReadCustA = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile1.id}/content`,
        { headers: { 'X-Subject': custB } },
      )
      expect([403, 404]).toContain(bReadCustA.status)

      const bExportCustA = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile1.id}/export?format=docx`,
        { headers: { 'X-Subject': custB } },
      )
      expect([403, 404]).toContain(bExportCustA.status)

      const bDelCustA = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile1.id}`,
        { method: 'DELETE', headers: { 'X-Subject': custB } },
      )
      expect([403, 404]).toContain(bDelCustA.status)

      // 5. DOCX export of Customer A's shared Markdown file works cleanly
      const exportRes = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile1.id}/export?format=docx`,
        { headers: { 'X-Subject': custA } },
      )
      expect(exportRes.status).toBe(200)
      expect(exportRes.headers.get('content-type')).toContain('wordprocessingml.document')
      const docxBuf = Buffer.from(await exportRes.arrayBuffer())
      expect(docxBuf[0]).toBe(0x50)
      expect(docxBuf[1]).toBe(0x4b)
      const zip = await JSZip.loadAsync(docxBuf)
      const xml = await zip.file('word/document.xml')?.async('string')
      expect(xml).toContain('华星科技企业资质与历史业绩')

      // 6. Create project for Customer A, upload project file, 1-click promote -> shared_customer + dedup
      const prjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'X-Subject': custA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '智慧园区一期投标', workflowMode: 'direct' }),
      })
      expect(prjRes.status).toBe(201)
      const { project } = (await prjRes.json()) as { project: { id: string } }

      const prjFileUp = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': custA,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('案例业绩表.md'),
          'X-Sandbox-Filename': encodeURIComponent('案例业绩表.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
        },
        body: Buffer.from('# 过往中标业绩\n\n1. 政务云二期项目', 'utf8'),
      })
      expect(prjFileUp.status).toBe(201)
      const { file: prjFile } = (await prjFileUp.json()) as { file: { id: string; sha256: string } }

      // Hit hard cap on project — verify shared space operations & promote remain available!
      const capRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/usage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          idempotencyKey: 'cap_test_1',
          inputTokens: 25_000,
          outputTokens: 0,
        }),
      })
      expect(capRes.status).toBe(201)

      // 1st promote creates new spaceFile
      const promote1 = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${prjFile.id}/promote`,
        {
          method: 'POST',
          headers: { 'X-Subject': custA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ description: '从项目空间归档的业绩表', tags: ['cases'] }),
        },
      )
      expect(promote1.status).toBe(201)
      const promote1Data = (await promote1.json()) as {
        spaceFile: { id: string; sha256: string; filename: string }
        deduplicated: boolean
      }
      expect(promote1Data.deduplicated).toBe(false)
      expect(promote1Data.spaceFile.sha256).toBe(prjFile.sha256)
      expect(promote1Data.spaceFile.filename).toBe('案例业绩表.md')

      // 2nd promote deduplicates cleanly
      const promote2 = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${prjFile.id}/promote`,
        {
          method: 'POST',
          headers: { 'X-Subject': custA, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      )
      expect(promote2.status).toBe(200)
      const promote2Data = (await promote2.json()) as {
        spaceFile: { id: string }
        deduplicated: boolean
      }
      expect(promote2Data.deduplicated).toBe(true)
      expect(promote2Data.spaceFile.id).toBe(promote1Data.spaceFile.id)

      // Customer B cannot promote Customer A's project file
      const bPromote = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${prjFile.id}/promote`,
        {
          method: 'POST',
          headers: { 'X-Subject': custB, 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        },
      )
      expect(bPromote.status).toBe(403)

      // 7. Bridge unified spaces manifest + content download
      const bridgeSpacesRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${project.id}/spaces`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(bridgeSpacesRes.status).toBe(200)
      const bridgeSpaces = (await bridgeSpacesRes.json()) as {
        projectId: string
        ownerSubject: string
        sharedStudio: Array<{ id: string }>
        sharedCustomer: Array<{ id: string }>
        projectFiles: Array<{ id: string }>
      }
      expect(bridgeSpaces.projectId).toBe(project.id)
      expect(bridgeSpaces.ownerSubject).toBe(custA)
      expect(bridgeSpaces.sharedStudio.map((f) => f.id)).toEqual([studioFile.id])
      expect(bridgeSpaces.sharedCustomer).toHaveLength(3)
      expect(bridgeSpaces.projectFiles.map((f) => f.id)).toEqual([prjFile.id])

      const bridgeDownloadRes = await fetch(
        `${baseUrl}/api/bridge/v1/spaces/files/${custAFile1.id}/content`,
        { headers: { Authorization: `Bearer ${bridgeToken}` } },
      )
      expect(bridgeDownloadRes.status).toBe(200)
      expect(bridgeDownloadRes.headers.get('x-content-sha256')).toBe(custAFile1.sha256)
      expect(await bridgeDownloadRes.text()).toBe(custAMd)

      // 8. Customer A deletes own shared file, Admin deletes studio file
      const delCustA = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile2.id}`,
        { method: 'DELETE', headers: { 'X-Subject': custA } },
      )
      expect(delCustA.status).toBe(200)

      const afterDelRead = await fetch(
        `${baseUrl}/api/container/v1/spaces/shared/files/${custAFile2.id}/content`,
        { headers: { 'X-Subject': custA } },
      )
      expect(afterDelRead.status).toBe(404)

      const delStudio = await fetch(
        `${baseUrl}/api/container/v1/spaces/studio/files/${studioFile.id}`,
        { method: 'DELETE', headers: { Authorization: `Bearer ${adminToken}` } },
      )
      expect(delStudio.status).toBe(200)
    },
  )
})
