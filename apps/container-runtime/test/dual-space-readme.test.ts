import { createHash } from 'node:crypto'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  classifyPreviewKind,
  computeLineDiff,
  computeNextVersionLabel,
  linkPersonalSpaceFileToProject,
  listPersonalSpaceFilesForProjectOwner,
  validatePersonalSpaceRelativePath,
} from '../server/domains/personal-space/index.ts'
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

describe('Dual-Space Personal Material Space, Repo README.md, Versions & Preview Classifier (Unit)', () => {
  it('classifies canonical previewKind across Word, PDF, image, spreadsheet, markdown, code and binary', () => {
    expect(classifyPreviewKind('技术方案总稿_v2.4.docx')).toBe('a4_doc')
    expect(classifyPreviewKind('旧版规范.doc')).toBe('a4_doc')
    expect(classifyPreviewKind('memo.rtf')).toBe('a4_doc')
    expect(classifyPreviewKind('第1号补遗_P19.pdf')).toBe('pdf')
    expect(classifyPreviewKind('陈总手写批注_18人.jpg')).toBe('image')
    expect(classifyPreviewKind('topology.png')).toBe('image')
    expect(classifyPreviewKind('scan.webp')).toBe('image')
    expect(classifyPreviewKind('备品备件核价.xlsx')).toBe('spreadsheet')
    expect(classifyPreviewKind('ledger.csv')).toBe('spreadsheet')
    expect(classifyPreviewKind('README.md')).toBe('markdown')
    expect(classifyPreviewKind('outline.markdown')).toBe('markdown')
    expect(classifyPreviewKind('config.json')).toBe('code')
    expect(classifyPreviewKind('notes.txt')).toBe('code')
    expect(classifyPreviewKind('schema.yaml')).toBe('code')
    expect(classifyPreviewKind('archive.zip')).toBe('binary')
    expect(classifyPreviewKind('deck.pptx')).toBe('binary')
    // MIME fallback when filename has no extension
    expect(classifyPreviewKind('unnamed', 'application/pdf')).toBe('pdf')
    expect(classifyPreviewKind('unnamed', 'image/png')).toBe('image')
    expect(classifyPreviewKind('unnamed', 'text/markdown; charset=utf-8')).toBe('markdown')
    // SVG is never classified as a safe inline raster image
    expect(classifyPreviewKind('vector.svg', 'image/svg+xml')).toBe('binary')
  })

  it('rejects path traversal, drive letters, backslashes, URL schemes and reserved internal prefixes', () => {
    expect(validatePersonalSpaceRelativePath('南网标书补充件/01 规范/补遗.pdf')).toEqual({
      normalizedPath: '南网标书补充件/01 规范/补遗.pdf',
      filename: '补遗.pdf',
    })
    const badPaths = [
      '',
      '../etc/passwd',
      'folder/../../etc/passwd',
      '/etc/passwd',
      '\\windows\\system32\\cmd.exe',
      'folder\\sub\\file.txt',
      'C:\\Users\\secret.txt',
      'file:///etc/passwd',
      'http://example.com/a.pdf',
      '~root/secret.txt',
      'docs/bad\0file.txt',
      '.ar-internal/secret.md',
      'a/.ar-hidden/x.txt',
      'folder//double.txt',
      './relative.txt',
    ]
    for (const p of badPaths) {
      expect(() => validatePersonalSpaceRelativePath(p), `expected reject: ${JSON.stringify(p)}`).toThrow()
    }
  })

  it('computes deterministic version increments and accurate line-level diffs', () => {
    expect(computeNextVersionLabel(null)).toBe('v0.1')
    expect(computeNextVersionLabel('v0.1')).toBe('v0.2')
    expect(computeNextVersionLabel('v0.9')).toBe('v0.10')
    expect(computeNextVersionLabel('v2.4')).toBe('v2.5')
    expect(computeNextVersionLabel('v1.2.3')).toBe('v1.2.4')

    const diff = computeLineDiff('# Title\r\nLine A\r\nLine B\r\nFooter', '# Title\nLine A\nLine B revised\nLine C\nFooter')
    expect(diff.stats).toEqual({ added: 2, removed: 1 })
    expect(diff.lines).toEqual([
      { type: 'context', text: '# Title', oldLine: 1, newLine: 1 },
      { type: 'context', text: 'Line A', oldLine: 2, newLine: 2 },
      { type: 'del', text: 'Line B', oldLine: 3 },
      { type: 'add', text: 'Line B revised', newLine: 3 },
      { type: 'add', text: 'Line C', newLine: 4 },
      { type: 'context', text: 'Footer', oldLine: 4, newLine: 5 },
    ])
  })
})

describe('Dual-Space Personal Material Space, Repo README.md & Version History (HTTP Integration)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'supports decoupled Personal Space (single/multi/nested upload, partial batch errors, owner isolation, inline/range preview, delete, link-to-project), zero-file direct project creation, universal README.md read/fallback/write, multi-repo list enrichment, version diff & non-destructive restore, and manual_release legacy pilot safety',
    { timeout: 45_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v5-dual-space-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_v5_dual_space_secret'
      const adminToken = 'adm_v5_dual_space_secret'
      const ownerA = 'loc_owner_alpha'
      const ownerB = 'loc_owner_beta'
      const operatorSub = 'loc_operator_root'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: operatorSub,
        MAX_UPLOAD_BYTES: String(2 * 1024 * 1024),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': ownerA }
      const hdrB = { 'X-Subject': ownerB }
      const hdrOp = { 'X-Subject': operatorSub }

      // -------------------------------------------------------------------
      // 1. Zero-file direct project creation BEFORE any Personal Space files exist
      // -------------------------------------------------------------------
      const psEmptyRes = await fetch(`${base}/api/personal-space/files`, { headers: hdrA })
      expect(psEmptyRes.status).toBe(200)
      const psEmpty = (await psEmptyRes.json()) as {
        ownerSubject: string
        totalFiles: number
        totalBytes: number
        groups: unknown[]
        looseFiles: unknown[]
        files: unknown[]
      }
      expect(psEmpty.ownerSubject).toBe(ownerA)
      expect(psEmpty.totalFiles).toBe(0)
      expect(psEmpty.totalBytes).toBe(0)
      expect(psEmpty.groups).toEqual([])
      expect(psEmpty.looseFiles).toEqual([])
      expect(psEmpty.files).toEqual([])

      const zeroCreateRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          title: '2026 广东人工智能算力中心可行性研究报告',
          description: '拟定珠三角智算中心建设方案的可行性研究大纲并起草正文。',
          zeroFile: true,
        }),
      })
      const zeroCreateText = await zeroCreateRes.text()
      expect(zeroCreateRes.status, zeroCreateText).toBe(201)
      const zeroCreated = JSON.parse(zeroCreateText) as {
        project: {
          id: string
          title: string
          fileCount: number
          hasReadme: boolean
          latestVersion: string
          primaryDocFileId: string | null
        }
        readme: { fileId: string; version: string; updatedAt: string }
      }
      expect(zeroCreated.project.title).toBe('2026 广东人工智能算力中心可行性研究报告')
      expect(zeroCreated.project.fileCount).toBe(1)
      expect(zeroCreated.project.hasReadme).toBe(true)
      expect(zeroCreated.project.latestVersion).toBe('v0.1')
      expect(zeroCreated.readme.version).toBe('v0.1')
      expect(zeroCreated.readme.fileId).toMatch(/^fil_/)

      // Verify starter README.md content is universal & domain-agnostic (zero bidding-only pills!)
      const zeroReadmeRes = await fetch(
        `${base}/api/projects/${zeroCreated.project.id}/readme`,
        { headers: hdrA },
      )
      expect(zeroReadmeRes.status).toBe(200)
      const zeroReadme = (await zeroReadmeRes.json()) as {
        projectId: string
        title: string
        markdown: string
        source: string
        fileId: string | null
        version: string
        stats: { fileCount: number; totalBytes: number; versionCount: number }
      }
      expect(zeroReadme.source).toBe('file')
      expect(zeroReadme.fileId).toBe(zeroCreated.readme.fileId)
      expect(zeroReadme.version).toBe('v0.1')
      expect(zeroReadme.markdown).toContain('2026 广东人工智能算力中心可行性研究报告')
      expect(zeroReadme.markdown).toContain('零参考件起草')
      expect(zeroReadme.markdown).not.toContain('评分覆盖')
      expect(zeroReadme.markdown).not.toContain('98.4%')
      expect(zeroReadme.stats.fileCount).toBe(1)
      expect(zeroReadme.stats.versionCount).toBe(1)

      // Also verify canonical `/api/container/v1/projects/:id/readme` returns identical data
      const canonicalReadmeRes = await fetch(
        `${base}/api/container/v1/projects/${zeroCreated.project.id}/readme`,
        { headers: hdrA },
      )
      expect(canonicalReadmeRes.status).toBe(200)
      expect(((await canonicalReadmeRes.json()) as { fileId: string }).fileId).toBe(
        zeroCreated.readme.fileId,
      )

      // -------------------------------------------------------------------
      // 2. Decoupled Personal Material Space: single, multi-file, nested folder, partial failure & security
      // -------------------------------------------------------------------
      // Upload a studio shared file first to prove studio files NEVER leak into Personal Space!
      const studioRes = await fetch(`${base}/api/container/v1/spaces/studio/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${adminToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('templates/工作室标准.md'),
          'X-Space-Filename': encodeURIComponent('工作室标准.md'),
        },
        body: Buffer.from('# Studio Standard', 'utf8'),
      })
      expect(studioRes.status).toBe(201)
      const { file: studioFile } = (await studioRes.json()) as { file: { id: string } }

      // 2a. Raw binary single-file loose drop at root of Personal Space
      const loosePdfBytes = Buffer.from('%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n', 'utf8')
      const looseSha = createHash('sha256').update(loosePdfBytes).digest('hex')
      const singleUpRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/pdf',
          'X-Space-Path': encodeURIComponent('第1号补遗_P19.pdf'),
          'X-Space-Filename': encodeURIComponent('第1号补遗_P19.pdf'),
          'X-Space-Sha256': looseSha,
          'X-Space-Tags': encodeURIComponent('addendum,raw'),
        },
        body: loosePdfBytes,
      })
      expect(singleUpRes.status).toBe(201)
      const singleUp = (await singleUpRes.json()) as {
        file: {
          id: string
          path: string
          folder: string | null
          filename: string
          previewKind: string
          contentUrl: string
          tags: string[]
        }
        uploaded: unknown[]
        totalFiles: number
        errors: unknown[]
      }
      expect(singleUp.file.path).toBe('第1号补遗_P19.pdf')
      expect(singleUp.file.folder).toBeNull()
      expect(singleUp.file.previewKind).toBe('pdf')
      expect(singleUp.file.tags).toEqual(['addendum', 'raw'])
      expect(singleUp.uploaded).toHaveLength(1)
      expect(singleUp.totalFiles).toBe(1)
      expect(singleUp.errors).toEqual([])

      // 2b. Multi-file + nested folder multipart upload (via canonical `/api/container/v1/personal-space/upload`)
      const multiForm = new FormData()
      multiForm.append(
        'files',
        new Blob([new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])], { type: 'image/jpeg' }),
        '陈总手写批注_18人.jpg',
      )
      multiForm.append(
        'files',
        new Blob(['项目,单价,数量\nDTU模块,4800,12\n'], { type: 'text/csv' }),
        '备品备件核价.csv',
      )
      multiForm.append(
        'files',
        new Blob(['# 智算中心规划摘要\n\n机房 PUE 目标 <= 1.25。'], { type: 'text/markdown' }),
        '规划摘要.md',
      )
      multiForm.append(
        'relativePaths',
        JSON.stringify([
          '项目原始资料包/01 扫描件/陈总手写批注_18人.jpg',
          '项目原始资料包/02 表格/备品备件核价.csv',
          '通用参考资料/规划摘要.md',
        ]),
      )

      const multiUpRes = await fetch(`${base}/api/container/v1/personal-space/upload`, {
        method: 'POST',
        headers: hdrA,
        body: multiForm,
      })
      expect(multiUpRes.status).toBe(201)
      const multiUp = (await multiUpRes.json()) as {
        file: { id: string }
        uploaded: Array<{ id: string; path: string; folder: string | null; previewKind: string }>
        totalFiles: number
        errors: unknown[]
      }
      expect(multiUp.uploaded).toHaveLength(3)
      expect(multiUp.totalFiles).toBe(4)
      expect(multiUp.errors).toEqual([])
      expect(multiUp.uploaded[0]).toMatchObject({
        path: '项目原始资料包/01 扫描件/陈总手写批注_18人.jpg',
        folder: '项目原始资料包/01 扫描件',
        previewKind: 'image',
      })
      expect(multiUp.uploaded[1]).toMatchObject({
        path: '项目原始资料包/02 表格/备品备件核价.csv',
        folder: '项目原始资料包/02 表格',
        previewKind: 'spreadsheet',
      })
      expect(multiUp.uploaded[2]).toMatchObject({
        path: '通用参考资料/规划摘要.md',
        folder: '通用参考资料',
        previewKind: 'markdown',
      })

      // 2c. Partial batch failure (1 valid + 1 dangerous .exe + 1 path traversal) -> 201 with errors[]
      const partialForm = new FormData()
      partialForm.append('files', new Blob(['valid note'], { type: 'text/plain' }), '说明.txt')
      partialForm.append('files', new Blob(['MZ'], { type: 'application/octet-stream' }), 'evil.exe')
      partialForm.append('files', new Blob(['bad'], { type: 'text/plain' }), 'passwd.txt')
      partialForm.append('relativePaths', '通用参考资料/说明.txt')
      partialForm.append('relativePaths', '通用参考资料/evil.exe')
      partialForm.append('relativePaths', '../etc/passwd.txt')

      const partialRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: hdrA,
        body: partialForm,
      })
      expect(partialRes.status).toBe(201)
      const partialJson = (await partialRes.json()) as {
        uploaded: Array<{ filename: string; previewKind: string }>
        totalFiles: number
        errors: Array<{ path: string; code: string; message: string }>
      }
      expect(partialJson.uploaded).toHaveLength(1)
      expect(partialJson.uploaded[0]!.previewKind).toBe('code')
      expect(partialJson.totalFiles).toBe(5)
      expect(partialJson.errors).toHaveLength(2)
      expect(partialJson.errors.map((e) => e.code)).toEqual([
        'disallowed_file_type',
        'path_traversal_blocked',
      ])

      // 2d. Strict single-file security rejections (traversal, dangerous ext/MIME, oversized)
      const traversalRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'text/plain',
          'X-Space-Path': encodeURIComponent('../../etc/passwd'),
          'X-Space-Filename': encodeURIComponent('passwd.txt'),
        },
        body: 'nope',
      })
      expect(traversalRes.status).toBe(400)

      const svgRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'image/svg+xml',
          'X-Space-Path': encodeURIComponent('xss.svg'),
        },
        body: '<svg onload=alert(1)/>',
      })
      expect(svgRes.status).toBe(400)

      // 2e. Listing: groups + looseFiles + recursive tree + total count (studio file excluded!)
      const psListRes = await fetch(`${base}/api/personal-space/files`, { headers: hdrA })
      expect(psListRes.status).toBe(200)
      const psList = (await psListRes.json()) as {
        ownerSubject: string
        totalFiles: number
        totalBytes: number
        groups: Array<{ folder: string; fileCount: number; files: Array<{ id: string }> }>
        looseFiles: Array<{ id: string; filename: string; previewKind: string }>
        files: Array<{ id: string }>
        tree: Array<{ kind: string; name: string }>
      }
      expect(psList.totalFiles).toBe(5)
      expect(psList.totalBytes).toBeGreaterThan(0)
      expect(psList.files.some((f) => f.id === studioFile.id)).toBe(false)
      expect(psList.looseFiles.map((f) => f.filename)).toEqual(['第1号补遗_P19.pdf'])
      const groupByName = new Map(psList.groups.map((g) => [g.folder, g.fileCount]))
      expect(groupByName.get('项目原始资料包')).toBe(2)
      expect(groupByName.get('通用参考资料')).toBe(2)
      expect(psList.tree.length).toBeGreaterThanOrEqual(3)

      // Confirm Personal Space files on disk live under `spaces/customers/<subject>/` outside `tenants/`!
      const ownerSpaceDir = path.join(storageDir, 'spaces', 'customers', ownerA)
      const ownerDirStat = await stat(ownerSpaceDir)
      expect(ownerDirStat.isDirectory()).toBe(true)

      // 2f. Inline preview + HTTP Range + ?download=1 + strict cross-owner isolation
      const inlineRes = await fetch(`${base}/api/personal-space/files/${singleUp.file.id}/content`, {
        headers: hdrA,
      })
      expect(inlineRes.status).toBe(200)
      expect(inlineRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(inlineRes.headers.get('content-disposition')).toContain('inline')
      expect(Buffer.from(await inlineRes.arrayBuffer())).toEqual(loosePdfBytes)

      const rangeRes = await fetch(`${base}/api/personal-space/files/${singleUp.file.id}/content`, {
        headers: { ...hdrA, Range: 'bytes=0-7' },
      })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-7/${loosePdfBytes.byteLength}`)
      expect(await rangeRes.text()).toBe('%PDF-1.4')

      const dlRes = await fetch(
        `${base}/api/personal-space/files/${singleUp.file.id}/content?download=1`,
        { headers: hdrA },
      )
      expect(dlRes.status).toBe(200)
      expect(dlRes.headers.get('content-disposition')).toContain('attachment')

      // Owner B cannot list, preview, or delete Owner A's files; Owner A cannot access studio via personal-space
      const listB = (await (
        await fetch(`${base}/api/personal-space/files`, { headers: hdrB })
      ).json()) as { totalFiles: number }
      expect(listB.totalFiles).toBe(0)

      expect(
        (
          await fetch(`${base}/api/personal-space/files/${singleUp.file.id}/content`, {
            headers: hdrB,
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/personal-space/files/${singleUp.file.id}`, {
            method: 'DELETE',
            headers: hdrB,
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/personal-space/files/${studioFile.id}/content`, {
            headers: hdrA,
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/personal-space/files/${studioFile.id}`, {
            method: 'DELETE',
            headers: hdrA,
          })
        ).status,
      ).toBe(404)
      // Encoded traversal in fileId param
      expect(
        (
          await fetch(`${base}/api/personal-space/files/..%2F..%2Fetc%2Fpasswd/content`, {
            headers: hdrA,
          })
        ).status,
      ).toBe(404)

      // 2g. Link Personal Space file into Engineering Repo via helper + alias route + bridge visibility
      const planMdId = multiUp.uploaded[2]!.id
      const linkedViaHelper = await linkPersonalSpaceFileToProject(
        runtime.store,
        ownerA,
        zeroCreated.project.id,
        planMdId,
      )
      expect(linkedViaHelper.deduplicated).toBe(false)
      expect(linkedViaHelper.file.filename).toBe('规划摘要.md')
      expect(linkedViaHelper.file.previewKind).toBe('markdown')

      const ownerPsViaHelper = await listPersonalSpaceFilesForProjectOwner(
        runtime.store,
        zeroCreated.project.id,
        ownerA,
      )
      expect(ownerPsViaHelper.totalFiles).toBe(5)

      const importAliasRes = await fetch(
        `${base}/api/projects/${zeroCreated.project.id}/files/import-shared`,
        {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ spaceFileId: singleUp.file.id }),
        },
      )
      expect(importAliasRes.status).toBe(201)

      // Bridge `/spaces` sees owner's Personal Space files seamlessly in `sharedCustomer`
      const bridgeSpacesRes = await fetch(
        `${base}/api/bridge/v1/projects/${zeroCreated.project.id}/spaces`,
        { headers: { Authorization: `Bearer ${bridgeToken}` } },
      )
      expect(bridgeSpacesRes.status).toBe(200)
      const bridgeSpaces = (await bridgeSpacesRes.json()) as {
        sharedCustomer: Array<{ id: string }>
      }
      expect(bridgeSpaces.sharedCustomer).toHaveLength(5)

      // Delete one Personal Space file -> 200 and gone on subsequent fetch
      const delRes = await fetch(`${base}/api/personal-space/files/${singleUp.file.id}`, {
        method: 'DELETE',
        headers: hdrA,
      })
      expect(delRes.status).toBe(200)
      expect(await delRes.json()).toEqual({ deleted: true, id: singleUp.file.id })
      expect(
        (
          await fetch(`${base}/api/personal-space/files/${singleUp.file.id}/content`, {
            headers: hdrA,
          })
        ).status,
      ).toBe(404)

      // -------------------------------------------------------------------
      // 3. Engineering Repo `PUT /readme` (Customer + Bridge), Version History, Diff & Safe 1-Click Restore
      // -------------------------------------------------------------------
      const mdV2 = [
        '# 2026 广东人工智能算力中心可行性研究报告',
        '',
        '## 第一章 项目背景',
        '- 新增粤港澳大湾区算力需求测算。',
        '- PUE 目标锁定 <= 1.25。',
      ].join('\n')

      const putCustRes = await fetch(`${base}/api/projects/${zeroCreated.project.id}/readme`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          markdown: mdV2,
          summary: '补充第一章算力需求与 PUE 指标',
        }),
      })
      expect(putCustRes.status).toBe(200)
      const putCust = (await putCustRes.json()) as {
        fileId: string
        version: string
        snapshot: { id: string; version: string; createdBy: string }
      }
      expect(putCust.version).toBe('v0.2')
      expect(putCust.fileId).toBe(zeroCreated.readme.fileId)
      expect(putCust.snapshot.createdBy).toBe('customer')

      // Bridge / Agent updates README.md -> v0.3
      const mdV3 = [
        '# 2026 广东人工智能算力中心可行性研究报告',
        '',
        '## 第一章 项目背景',
        '- 新增粤港澳大湾区算力需求测算。',
        '- PUE 目标锁定 <= 1.22（液冷集群升级）。',
        '',
        '## 第二章 投资与收益',
        '- 测算 5 年内部收益率。',
      ].join('\n')

      const putBridgeRes = await fetch(
        `${base}/api/container/v1/projects/${zeroCreated.project.id}/readme`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${bridgeToken}`,
            'X-Bridge-Project-Id': zeroCreated.project.id,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            markdown: mdV3,
            summary: 'Agent 同步液冷 PUE 与第二章投资框架',
          }),
        },
      )
      expect(putBridgeRes.status).toBe(200)
      const putBridge = (await putBridgeRes.json()) as {
        version: string
        snapshot: { id: string; version: string; createdBy: string }
      }
      expect(putBridge.version).toBe('v0.3')
      expect(putBridge.snapshot.createdBy).toBe('agent')

      // GET /versions returns descending snapshots [v0.3, v0.2, v0.1]
      const versionsRes = await fetch(
        `${base}/api/projects/${zeroCreated.project.id}/versions`,
        { headers: hdrA },
      )
      expect(versionsRes.status).toBe(200)
      const versionsJson = (await versionsRes.json()) as {
        projectId: string
        currentVersion: string
        versions: Array<{ id: string; version: string; summary: string; createdBy: string }>
      }
      expect(versionsJson.currentVersion).toBe('v0.3')
      expect(versionsJson.versions.map((v) => v.version)).toEqual(['v0.3', 'v0.2', 'v0.1'])

      // GET /versions/:v2/diff compares v0.2 -> current (v0.3)
      const v2Id = versionsJson.versions[1]!.id
      const v3Id = versionsJson.versions[0]!.id
      const diffRes = await fetch(
        `${base}/api/projects/${zeroCreated.project.id}/versions/${v2Id}/diff`,
        { headers: hdrA },
      )
      expect(diffRes.status).toBe(200)
      const diffJson = (await diffRes.json()) as {
        fromVersion: string
        toVersion: string
        stats: { added: number; removed: number }
        lines: Array<{ type: string; text: string }>
      }
      expect(diffJson.fromVersion).toBe('v0.2')
      expect(diffJson.toVersion).toBe('v0.3')
      expect(diffJson.stats.removed).toBe(1)
      expect(diffJson.stats.added).toBe(4)
      expect(diffJson.lines.some((l) => l.type === 'del' && l.text.includes('1.25'))).toBe(true)
      expect(diffJson.lines.some((l) => l.type === 'add' && l.text.includes('1.22'))).toBe(true)

      // Diff of latest version without compareTo compares predecessor (v0.2) -> v0.3
      const diffLatestRes = await fetch(
        `${base}/api/container/v1/projects/${zeroCreated.project.id}/versions/${v3Id}/diff`,
        { headers: hdrA },
      )
      expect(diffLatestRes.status).toBe(200)
      const diffLatest = (await diffLatestRes.json()) as { fromVersion: string; toVersion: string }
      expect(diffLatest.fromVersion).toBe('v0.2')
      expect(diffLatest.toVersion).toBe('v0.3')

      // POST /versions/:v2/restore non-destructively creates forward v0.4 with v0.2's content!
      const restoreRes = await fetch(
        `${base}/api/projects/${zeroCreated.project.id}/versions/${v2Id}/restore`,
        { method: 'POST', headers: hdrA },
      )
      expect(restoreRes.status).toBe(201)
      const restoreJson = (await restoreRes.json()) as {
        ok: true
        restoredFromVersion: string
        newVersion: string
        fileId: string
        snapshot: { version: string; summary: string }
      }
      expect(restoreJson.ok).toBe(true)
      expect(restoreJson.restoredFromVersion).toBe('v0.2')
      expect(restoreJson.newVersion).toBe('v0.4')
      expect(restoreJson.snapshot.summary).toContain('v0.2')

      // Active README now matches v0.2, while v0.1..v0.4 immutable history is intact!
      const readmeAfterRestore = (await (
        await fetch(`${base}/api/projects/${zeroCreated.project.id}/readme`, { headers: hdrA })
      ).json()) as { markdown: string; version: string }
      expect(readmeAfterRestore.version).toBe('v0.4')
      expect(readmeAfterRestore.markdown).toBe(mdV2)

      const versionsAfterRestore = (await (
        await fetch(`${base}/api/projects/${zeroCreated.project.id}/versions`, { headers: hdrA })
      ).json()) as { versions: Array<{ version: string }> }
      expect(versionsAfterRestore.versions.map((v) => v.version)).toEqual([
        'v0.4',
        'v0.3',
        'v0.2',
        'v0.1',
      ])

      // Verify files endpoint has ONE README.md (not duplicates) + accurate previewKind on all files
      const filesRes = await fetch(`${base}/api/projects/${zeroCreated.project.id}/files`, {
        headers: hdrA,
      })
      expect(filesRes.status).toBe(200)
      const filesJson = (await filesRes.json()) as {
        files: Array<{ filename: string; previewKind: string }>
      }
      expect(filesJson.files.filter((f) => f.filename === 'README.md')).toHaveLength(1)
      const kindByFile = new Map(filesJson.files.map((f) => [f.filename, f.previewKind]))
      expect(kindByFile.get('README.md')).toBe('markdown')
      expect(kindByFile.get('规划摘要.md')).toBe('markdown')
      expect(kindByFile.get('第1号补遗_P19.pdf')).toBe('pdf')

      // -------------------------------------------------------------------
      // 4. Legacy Pilot Project Simulation (`manual_release`, NO README.md, hidden working/README.md)
      //    & Multi-Repo Switcher Enrichment (`GET /api/projects`)
      // -------------------------------------------------------------------
      const legacyCreateRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '存量试点项目 · 零侵入兼容性验证', workflowMode: 'direct' }),
      })
      expect(legacyCreateRes.status).toBe(201)
      const { project: legacyProj } = (await legacyCreateRes.json()) as {
        project: { id: string }
      }

      // Force legacy project into manual_release (mirrors real pilot prj_8b829145-6c2)
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [legacyProj.id],
      )

      // Upload customer input + agent internal working/README.md (MUST stay hidden from customer!)
      const legacyInputRes = await fetch(
        `${base}/api/container/v1/projects/${legacyProj.id}/files`,
        {
          method: 'POST',
          headers: {
            ...hdrA,
            'Content-Type': 'application/pdf',
            'X-Sandbox-Path': encodeURIComponent('01-原始卷宗/需求说明.pdf'),
            'X-Sandbox-Filename': encodeURIComponent('需求说明.pdf'),
          },
          body: loosePdfBytes,
        },
      )
      expect(legacyInputRes.status).toBe(201)

      const secretWorkingReadme = '# INTERNAL WORKING DRAFT DO NOT LEAK'
      const workingReadmeRes = await fetch(
        `${base}/api/bridge/v1/projects/${legacyProj.id}/sandbox/files`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bridgeToken}`,
            'Content-Type': 'text/markdown; charset=utf-8',
            'X-Sandbox-Area': 'working',
            'X-Sandbox-Path': encodeURIComponent('README.md'),
            'X-Sandbox-Filename': encodeURIComponent('README.md'),
          },
          body: Buffer.from(secretWorkingReadme, 'utf8'),
        },
      )
      expect(workingReadmeRes.status).toBe(201)

      // Customer GET /readme MUST NOT see working/README.md -> returns universal generated fallback!
      const legacyReadmeCustRes = await fetch(`${base}/api/projects/${legacyProj.id}/readme`, {
        headers: hdrA,
      })
      expect(legacyReadmeCustRes.status).toBe(200)
      const legacyReadmeCust = (await legacyReadmeCustRes.json()) as {
        source: string
        fileId: string | null
        markdown: string
        stats: { fileCount: number }
      }
      expect(legacyReadmeCust.source).toBe('generated')
      expect(legacyReadmeCust.fileId).toBeNull()
      expect(legacyReadmeCust.stats.fileCount).toBe(1)
      expect(legacyReadmeCust.markdown).toContain('存量试点项目 · 零侵入兼容性验证')
      expect(legacyReadmeCust.markdown).toContain('01-原始卷宗')
      expect(legacyReadmeCust.markdown).not.toContain('INTERNAL WORKING DRAFT')
      expect(legacyReadmeCust.markdown).not.toContain('评分覆盖')
      expect(legacyReadmeCust.markdown).not.toContain('98.4%')

      // Verify zero mutation of sandbox_files or project_events on legacy project!
      const legacyEventsRes = await runtime.store.pool.query(
        `SELECT COUNT(*)::int AS cnt FROM project_events WHERE project_id = $1`,
        [legacyProj.id],
      )
      expect(Number(legacyEventsRes.rows[0]?.cnt)).toBe(0)

      // Explicit operator CAN read working/README.md (`source: 'file'`)
      const legacyReadmeOpRes = await fetch(`${base}/api/projects/${legacyProj.id}/readme`, {
        headers: hdrOp,
      })
      expect(legacyReadmeOpRes.status).toBe(200)
      const legacyReadmeOp = (await legacyReadmeOpRes.json()) as {
        source: string
        markdown: string
      }
      expect(legacyReadmeOp.source).toBe('file')
      expect(legacyReadmeOp.markdown).toBe(secretWorkingReadme)

      // Legacy project GET /versions synthesizes read-only versions safely without hiding working leak
      const legacyVersionsRes = await fetch(`${base}/api/projects/${legacyProj.id}/versions`, {
        headers: hdrA,
      })
      expect(legacyVersionsRes.status).toBe(200)
      const legacyVersions = (await legacyVersionsRes.json()) as {
        versions: Array<{ id: string; path: string; synthetic?: boolean }>
      }
      expect(legacyVersions.versions).toHaveLength(1)
      expect(legacyVersions.versions[0]!.synthetic).toBe(true)
      expect(legacyVersions.versions[0]!.path).toBe('01-原始卷宗/需求说明.pdf')

      // Enriched GET /api/projects multi-repo list for Left Rail switcher
      const repoListRes = await fetch(`${base}/api/projects`, { headers: hdrA })
      expect(repoListRes.status).toBe(200)
      const repoList = (await repoListRes.json()) as {
        projects: Array<{
          id: string
          fileCount: number
          hasReadme: boolean
          latestVersion: string
          primaryDocFileId: string | null
          primaryDocFilename: string | null
        }>
        projectQuota: { activeCount: number }
      }
      expect(repoList.projects).toHaveLength(2)
      const byId = new Map(repoList.projects.map((p) => [p.id, p]))
      expect(byId.get(zeroCreated.project.id)).toMatchObject({
        fileCount: 3,
        hasReadme: true,
        latestVersion: 'v0.4',
        primaryDocFilename: '规划摘要.md',
      })
      expect(byId.get(legacyProj.id)).toMatchObject({
        fileCount: 1,
        hasReadme: false,
        primaryDocFilename: '需求说明.pdf',
      })
    },
  )

  it(
    'enforces auth/tenant isolation, 413 size limits, HEAD content headers, explicit compareTo diff, closed-project 409 guards, and legacy POST /api/container/v1/projects backward compatibility',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v5-dual-edge-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_edge_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        MAX_UPLOAD_BYTES: '1024',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': 'loc_edge_a' }
      const hdrB = { 'X-Subject': 'loc_edge_b' }

      // 1. Unauthenticated access rejected with 401
      expect((await fetch(`${base}/api/personal-space/files`)).status).toBe(401)
      expect((await fetch(`${base}/api/projects`)).status).toBe(401)

      // 2. Oversized single-file upload -> 413; all-bad multi-file batch -> 400/413; partial batch with oversized -> 201 + errors
      const bigPayload = Buffer.alloc(2048, 0x61)
      const singleBigRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'text/plain',
          'X-Space-Path': encodeURIComponent('too-big.txt'),
        },
        body: bigPayload,
      })
      expect(singleBigRes.status).toBe(413)

      const allBigForm = new FormData()
      allBigForm.append('files', new Blob([bigPayload], { type: 'text/plain' }), 'big1.txt')
      allBigForm.append('files', new Blob([bigPayload], { type: 'text/plain' }), 'big2.txt')
      const allBigRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: hdrA,
        body: allBigForm,
      })
      expect(allBigRes.status).toBe(413)

      const mixedSizeForm = new FormData()
      mixedSizeForm.append('files', new Blob(['ok-small'], { type: 'text/plain' }), 'small.txt')
      mixedSizeForm.append('files', new Blob([bigPayload], { type: 'text/plain' }), 'oversize.txt')
      const mixedSizeRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: hdrA,
        body: mixedSizeForm,
      })
      expect(mixedSizeRes.status).toBe(201)
      const mixedJson = (await mixedSizeRes.json()) as {
        file: { id: string }
        uploaded: unknown[]
        errors: Array<{ path: string; code: string }>
      }
      expect(mixedJson.uploaded).toHaveLength(1)
      expect(mixedJson.errors).toEqual([
        expect.objectContaining({ path: 'oversize.txt', code: 'payload_too_large' }),
      ])

      // 3. HEAD /api/personal-space/files/:fileId/content returns headers with empty body
      const headRes = await fetch(`${base}/api/personal-space/files/${mixedJson.file.id}/content`, {
        method: 'HEAD',
        headers: hdrA,
      })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-length')).toBe('8')
      expect(headRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(headRes.headers.get('content-disposition')).toContain('inline')
      expect(await headRes.text()).toBe('')

      // 4. Legacy POST /api/container/v1/projects without zeroFile keeps 0 files (backward compatibility),
      //    while POST /api/container/v1/projects with zeroFile=true initializes README.md + v0.1
      const legacyRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Legacy Direct Repo', workflowMode: 'direct' }),
      })
      expect(legacyRes.status).toBe(201)
      const legacyCreated = (await legacyRes.json()) as { project: { id: string }; readme?: unknown }
      expect(legacyCreated.readme).toBeUndefined()
      const legacyFiles = (await (
        await fetch(`${base}/api/container/v1/projects/${legacyCreated.project.id}/files`, {
          headers: hdrA,
        })
      ).json()) as { files: unknown[] }
      expect(legacyFiles.files).toHaveLength(0)

      const zeroCanonicalRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Canonical Zero-File Repo', zeroFile: true }),
      })
      expect(zeroCanonicalRes.status).toBe(201)
      const zeroCanonical = (await zeroCanonicalRes.json()) as {
        project: { id: string; hasReadme: boolean }
        readme: { version: string }
      }
      expect(zeroCanonical.project.hasReadme).toBe(true)
      expect(zeroCanonical.readme.version).toBe('v0.1')

      // 5. Cross-tenant isolation (Owner B gets 403 on Owner A's README/versions/diff/restore)
      const putV2 = await fetch(`${base}/api/projects/${zeroCanonical.project.id}/readme`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: '# V2 Content\nLine 2', summary: 'v2 edit' }),
      })
      expect(putV2.status).toBe(200)
      const putV3 = await fetch(`${base}/api/projects/${zeroCanonical.project.id}/readme`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: '# V3 Content\nLine 2\nLine 3', summary: 'v3 edit' }),
      })
      expect(putV3.status).toBe(200)

      const versA = (await (
        await fetch(`${base}/api/projects/${zeroCanonical.project.id}/versions`, { headers: hdrA })
      ).json()) as { versions: Array<{ id: string; version: string }> }
      const v1Id = versA.versions[2]!.id
      const v3Id = versA.versions[0]!.id

      // Explicit ?compareTo=<v3Id> diff
      const cmpRes = await fetch(
        `${base}/api/projects/${zeroCanonical.project.id}/versions/${v1Id}/diff?compareTo=${encodeURIComponent(v3Id)}`,
        { headers: hdrA },
      )
      expect(cmpRes.status).toBe(200)
      const cmpJson = (await cmpRes.json()) as { fromVersion: string; toVersion: string; stats: { added: number } }
      expect(cmpJson.fromVersion).toBe('v0.1')
      expect(cmpJson.toVersion).toBe('v0.3')
      expect(cmpJson.stats.added).toBeGreaterThan(0)

      // Owner B rejected with 403 across all repo endpoints
      expect(
        (await fetch(`${base}/api/projects/${zeroCanonical.project.id}/readme`, { headers: hdrB }))
          .status,
      ).toBe(403)
      expect(
        (
          await fetch(`${base}/api/projects/${zeroCanonical.project.id}/readme`, {
            method: 'PUT',
            headers: { ...hdrB, 'Content-Type': 'application/json' },
            body: JSON.stringify({ markdown: '# Hijack' }),
          })
        ).status,
      ).toBe(403)
      expect(
        (await fetch(`${base}/api/projects/${zeroCanonical.project.id}/versions`, { headers: hdrB }))
          .status,
      ).toBe(403)
      expect(
        (
          await fetch(`${base}/api/projects/${zeroCanonical.project.id}/versions/${v1Id}/diff`, {
            headers: hdrB,
          })
        ).status,
      ).toBe(403)
      expect(
        (
          await fetch(`${base}/api/projects/${zeroCanonical.project.id}/versions/${v1Id}/restore`, {
            method: 'POST',
            headers: hdrB,
          })
        ).status,
      ).toBe(403)

      // 6. Closed project blocks README writes & version restores with 409
      await runtime.store.pool.query(`UPDATE projects SET status = 'completed' WHERE id = $1`, [
        zeroCanonical.project.id,
      ])
      expect(
        (
          await fetch(`${base}/api/projects/${zeroCanonical.project.id}/readme`, {
            method: 'PUT',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({ markdown: '# Late edit' }),
          })
        ).status,
      ).toBe(409)
      expect(
        (
          await fetch(`${base}/api/projects/${zeroCanonical.project.id}/versions/${v1Id}/restore`, {
            method: 'POST',
            headers: hdrA,
          })
        ).status,
      ).toBe(409)
    },
  )
})
