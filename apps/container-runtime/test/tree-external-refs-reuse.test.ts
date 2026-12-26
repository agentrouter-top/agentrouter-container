import { createHash } from 'node:crypto'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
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

function sha256(buf: Buffer | string): string {
  return createHash('sha256').update(buf).digest('hex')
}

async function countFilesRecursively(dir: string): Promise<number> {
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    let total = 0
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) total += await countFilesRecursively(full)
      else total += 1
    }
    return total
  } catch {
    return 0
  }
}

describe('PR #89 Backend: External Read-Only Mounts, Bridge Write-Protection & Folder Reuse', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(extraEnv: Record<string, string> = {}) {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-tree-xref-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_xref_secret',
      ADMIN_TOKEN: 'adm_xref_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
      ...extraEnv,
    })
    cleanups.push(() => runtime.close())
    return { runtime, storageDir, base: runtime.baseUrl, bridgeToken: 'brg_xref_secret' }
  }

  it(
    'mounts Personal Space & Sibling Project files/folders read-only with 0 blob copies, enforces cross-tenant security, stale 410 handling, and 403 readonly_external_ref on all write paths',
    { timeout: 30_000 },
    async () => {
      const { runtime, storageDir, base, bridgeToken } = await bootRuntime()
      const hdrA = { 'X-Subject': 'tenant_alpha' }
      const hdrB = { 'X-Subject': 'tenant_beta' }
      const brgHdr = { Authorization: `Bearer ${bridgeToken}` }

      // Create two projects for Tenant A and one project for Tenant B
      const createProj = async (headers: Record<string, string>, title: string) => {
        const res = await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...headers, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project
      }

      const projA1 = await createProj(hdrA, '目标工程_A1')
      const projA2 = await createProj(hdrA, '兄弟参考工程_A2')
      const projB1 = await createProj(hdrB, '他租户工程_B1')

      // Upload Personal Space files for Tenant A and Tenant B
      const psFile1Res = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('资质与合规库/ISO27001证书.md'),
          'X-Space-Filename': encodeURIComponent('ISO27001证书.md'),
          'X-Space-Mime-Type': 'text/markdown; charset=utf-8',
        },
        body: Buffer.from('# ISO 27001 认证有效期至 2028', 'utf8'),
      })
      expect(psFile1Res.status).toBe(201)
      const psFileA = ((await psFile1Res.json()) as { uploaded: Array<{ id: string }> }).uploaded[0]!

      const psFileBRes = await fetch(`${base}/api/personal-space/upload`, {
        method: 'POST',
        headers: {
          ...hdrB,
          'Content-Type': 'application/octet-stream',
          'X-Space-Path': encodeURIComponent('机密库/secret.md'),
          'X-Space-Filename': encodeURIComponent('secret.md'),
          'X-Space-Mime-Type': 'text/markdown',
        },
        body: Buffer.from('# Tenant B Secret', 'utf8'),
      })
      const psFileB = ((await psFileBRes.json()) as { uploaded: Array<{ id: string }> }).uploaded[0]!

      // Upload files into projA2 and projB1
      const sibFileRes = await fetch(`${base}/api/container/v1/projects/${projA2.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrA,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('过往架构/网络拓扑.md'),
          'X-Sandbox-Filename': encodeURIComponent('网络拓扑.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Bucket': 'output',
        },
        body: Buffer.from('# 双活网络拓扑基线', 'utf8'),
      })
      const { file: sibFileA } = (await sibFileRes.json()) as { file: { id: string } }

      const foreignFileRes = await fetch(`${base}/api/container/v1/projects/${projB1.id}/files`, {
        method: 'POST',
        headers: {
          ...hdrB,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('私密/doc.md'),
          'X-Sandbox-Filename': encodeURIComponent('doc.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
        },
        body: Buffer.from('# Foreign Secret', 'utf8'),
      })
      const { file: foreignFileB } = (await foreignFileRes.json()) as { file: { id: string } }

      // 1. Cross-tenant & self-mount rejection!
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceKind: 'project',
              sourceProjectId: projA1.id,
              targetType: 'file',
              sourceFileId: sibFileA.id,
            }),
          })
        ).status,
      ).toBe(400)

      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceKind: 'project',
              sourceProjectId: projB1.id,
              targetType: 'file',
              sourceFileId: foreignFileB.id,
            }),
          })
        ).status,
      ).toBe(403)

      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
            method: 'POST',
            headers: { ...hdrA, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              sourceKind: 'personal_space',
              targetType: 'file',
              sourceFileId: psFileB.id,
            }),
          })
        ).status,
      ).toBe(404)

      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
            method: 'GET',
            headers: hdrB,
          })
        ).status,
      ).toBe(403)

      // 2. Catalog lists same-tenant personalSpace & sibling projA2 (NEVER projA1 or projB1!)
      const catRes = await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs/catalog`, { headers: hdrA })
      expect(catRes.status).toBe(200)
      const catalog = (await catRes.json()) as {
        personalSpace: { folders: Array<{ path: string }>; files: Array<{ id: string }> }
        projects: Array<{ projectId: string; folders: Array<{ path: string }>; files: Array<{ id: string }> }>
      }
      expect(catalog.personalSpace.folders.map((f) => f.path)).toContain('资质与合规库')
      expect(catalog.personalSpace.files.map((f) => f.id)).toEqual([psFileA.id])
      expect(catalog.projects.map((p) => p.projectId)).toEqual([projA2.id])

      // 3. Mount Personal Space folder + Sibling Project file -> ZERO blob copies in projA1 dir!
      const projA1DiskDir = runtime.store.storage.getProjectRootDir('tenant_alpha', projA1.id)
      const beforeDiskFiles = await countFilesRecursively(projA1DiskDir)

      const m1Res = await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'personal_space',
          targetType: 'folder',
          sourceFolderPath: '资质与合规库',
        }),
      })
      expect(m1Res.status).toBe(201)
      const { ref: refPsFolder } = (await m1Res.json()) as { ref: { id: string; fileCount: number; stale: boolean } }
      expect(refPsFolder.fileCount).toBe(1)
      expect(refPsFolder.stale).toBe(false)

      // Duplicate mount deduplicates cleanly -> 200
      const m1Dup = await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'personal_space',
          targetType: 'folder',
          sourceFolderPath: '资质与合规库',
        }),
      })
      expect(m1Dup.status).toBe(200)
      expect(((await m1Dup.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

      const m2Res = await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sourceKind: 'project',
          sourceProjectId: projA2.id,
          targetType: 'file',
          sourceFileId: sibFileA.id,
        }),
      })
      expect(m2Res.status).toBe(201)
      const { ref: refSibFile } = (await m2Res.json()) as { ref: { id: string } }

      expect(await countFilesRecursively(projA1DiskDir)).toBe(beforeDiskFiles) // ZERO blob copies!

      // 4. Customer read-only browsing & download (X-External-Ref-ReadOnly: 1)
      const folderFiles = (await (
        await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs/${refPsFolder.id}/files`, { headers: hdrA })
      ).json()) as { stale: boolean; files: Array<{ id: string; readOnly: boolean }> }
      expect(folderFiles.stale).toBe(false)
      expect(folderFiles.files.map((f) => f.id)).toEqual([psFileA.id])
      expect(folderFiles.files[0]?.readOnly).toBe(true)

      const custDl = await fetch(
        `${base}/api/container/v1/projects/${projA1.id}/external-refs/${refPsFolder.id}/download?fileId=${psFileA.id}`,
        { headers: hdrA },
      )
      expect(custDl.status).toBe(200)
      expect(custDl.headers.get('x-external-ref-readonly')).toBe('1')
      expect(await custDl.text()).toContain('ISO 27001')

      // 5. Bridge /sandbox, /spaces, content download, cloud-text read, and 403 readonly_external_ref write guards!
      const brgSandbox = (await (
        await fetch(`${base}/api/bridge/v1/projects/${projA1.id}/sandbox`, { headers: brgHdr })
      ).json()) as { externalRefs: Array<{ refId: string; sourceFileId: string; downloadPath: string; readOnly: boolean }> }
      expect(brgSandbox.externalRefs.length).toBe(2)
      expect(brgSandbox.externalRefs.every((e) => e.readOnly === true)).toBe(true)

      const brgSpaces = (await (
        await fetch(`${base}/api/bridge/v1/projects/${projA1.id}/spaces`, { headers: brgHdr })
      ).json()) as { externalRefs: Array<{ sourceFileId: string }> }
      expect(brgSpaces.externalRefs.map((e) => e.sourceFileId).sort()).toEqual([psFileA.id, sibFileA.id].sort())

      const brgContent = await fetch(
        `${base}/api/bridge/v1/projects/${projA1.id}/external-refs/${refSibFile.id}/files/${sibFileA.id}/content`,
        { headers: brgHdr },
      )
      expect(brgContent.status).toBe(200)
      expect(brgContent.headers.get('x-external-ref-readonly')).toBe('1')
      expect(brgContent.headers.get('x-content-sha256')).toBe(sha256('# 双活网络拓扑基线'))

      // Cloud-text read resolves sibling project mounted external ref as scope='external_ref', readOnly=true
      const cloudRead = await fetch(
        `${base}/api/bridge/v1/projects/${projA1.id}/space/files/${sibFileA.id}/text`,
        { headers: brgHdr },
      )
      expect(cloudRead.status).toBe(200)
      const cloudReadJson = (await cloudRead.json()) as { scope: string; readOnly: boolean; content: string }
      expect(cloudReadJson.scope).toBe('external_ref')
      expect(cloudReadJson.readOnly).toBe(true)
      expect(cloudReadJson.content).toContain('双活网络拓扑基线')

      // ALL write paths against mounted external ref MUST return 403 readonly_external_ref!
      const patchExt = await fetch(`${base}/api/bridge/v1/projects/${projA1.id}/space/files/${sibFileA.id}`, {
        method: 'PATCH',
        headers: { ...brgHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ edits: [{ target: '双活', replacement: '单活' }] }),
      })
      expect(patchExt.status).toBe(403)
      expect(((await patchExt.json()) as { error: { code: string } }).error.code).toBe('readonly_external_ref')

      const orgExt = await fetch(`${base}/api/bridge/v1/projects/${projA1.id}/space/organize`, {
        method: 'POST',
        headers: { ...brgHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ operations: [{ fileId: sibFileA.id, targetFolder: '偷改目录' }] }),
      })
      expect(orgExt.status).toBe(403)
      expect(((await orgExt.json()) as { error: { code: string } }).error.code).toBe('readonly_external_ref')

      const custRenExt = await fetch(`${base}/api/container/v1/projects/${projA1.id}/nodes/rename`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'file', fileId: sibFileA.id, newName: 'tamper.md' }),
      })
      expect(custRenExt.status).toBe(403)
      expect(((await custRenExt.json()) as { error: { code: string } }).error.code).toBe('readonly_external_ref')

      const custTrashExt = await fetch(`${base}/api/container/v1/projects/${projA1.id}/trash`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'file', fileId: sibFileA.id }] }),
      })
      expect(custTrashExt.status).toBe(403)
      expect(((await custTrashExt.json()) as { error: { code: string } }).error.code).toBe('readonly_external_ref')

      // 6. Source soft-deleted -> mount becomes stale:true & download returns 410 external_ref_stale!
      await fetch(`${base}/api/container/v1/projects/${projA2.id}/files/${sibFileA.id}`, {
        method: 'DELETE',
        headers: hdrA,
      })
      const refsAfterDel = (await (
        await fetch(`${base}/api/container/v1/projects/${projA1.id}/external-refs`, { headers: hdrA })
      ).json()) as { externalRefs: Array<{ id: string; stale: boolean }> }
      expect(refsAfterDel.externalRefs.find((r) => r.id === refSibFile.id)?.stale).toBe(true)

      const staleDl = await fetch(
        `${base}/api/container/v1/projects/${projA1.id}/external-refs/${refSibFile.id}/download`,
        { headers: hdrA },
      )
      expect(staleDl.status).toBe(410)
      expect(((await staleDl.json()) as { error: { code: string } }).error.code).toBe('external_ref_stale')

      // 7. Unmounting leaves source files 100% intact!
      const unmountRes = await fetch(
        `${base}/api/container/v1/projects/${projA1.id}/external-refs/${refPsFolder.id}`,
        { method: 'DELETE', headers: hdrA },
      )
      expect(unmountRes.status).toBe(200)
      const psStillAlive = await fetch(`${base}/api/personal-space/files/${psFileA.id}/content`, { headers: hdrA })
      expect(psStillAlive.status).toBe(200)
      expect(await psStillAlive.text()).toContain('ISO 27001')
      void storageDir
    },
  )

  it(
    'supports extract-to-project (copy & migrate + quota enforcement) and promote-to-personal (keep & convertToMount with SHA-256 dedup)',
    { timeout: 30_000 },
    async () => {
      const { base } = await bootRuntime({
        MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '3',
      })
      const hdrA = { 'X-Subject': 'tenant_reuse' }
      const hdrB = { 'X-Subject': 'tenant_other' }

      const { project: srcProj } = (await (
        await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '综合总包工程', workflowMode: 'direct' }),
        })
      ).json()) as { project: { id: string } }

      const up = async (relPath: string, content: string, bucket = 'input') => {
        const res = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/files`, {
          method: 'POST',
          headers: {
            ...hdrA,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(relPath.split('/').pop()!),
            'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
            'X-Sandbox-Bucket': bucket,
          },
          body: Buffer.from(content, 'utf8'),
        })
        expect(res.status).toBe(201)
      }

      await up('分包二_弱电智能化/拓扑/方案.md', '# 弱电拓扑设计')
      await up('分包二_弱电智能化/清单.md', '# 弱电设备清单')
      await up('资质与合规基线/等保三级.md', '# 等保三级测评报告')
      await up('资质与合规基线/信创认证.md', '# 信创兼容认证')

      // Cross-tenant extract & promote blocked 403
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/extract-to-project`, {
            method: 'POST',
            headers: { ...hdrB, 'Content-Type': 'application/json' },
            body: JSON.stringify({ bucket: 'input', folderPath: '分包二_弱电智能化', newProjectTitle: '越权', mode: 'copy' }),
          })
        ).status,
      ).toBe(403)

      // 1. Extract-to-project (`mode: 'copy'`): active projects becomes 2/3
      const extCopy = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/extract-to-project`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: 'input',
          folderPath: '分包二_弱电智能化',
          newProjectTitle: '弱电智能化专项_副本',
          mode: 'copy',
        }),
      })
      expect(extCopy.status).toBe(201)
      const extCopyJson = (await extCopy.json()) as {
        newProject: { id: string; title: string }
        copiedFilesCount: number
        copiedFoldersCount: number
        sourceTrashBatchId: string | null
      }
      expect(extCopyJson.copiedFilesCount).toBe(2)
      expect(extCopyJson.copiedFoldersCount).toBe(1) // `拓扑`
      expect(extCopyJson.sourceTrashBatchId).toBeNull()

      // Verify new project files + provenance README.md are immediately downloadable
      const newProjFiles = (await (
        await fetch(`${base}/api/container/v1/projects/${extCopyJson.newProject.id}/files`, { headers: hdrA })
      ).json()) as { files: Array<{ id: string; path: string; filename: string }> }
      expect(newProjFiles.files.map((f) => f.path).sort()).toEqual(['README.md', '拓扑/方案.md', '清单.md'])
      const copiedDoc = newProjFiles.files.find((f) => f.path === '拓扑/方案.md')!
      const dlCopied = await fetch(
        `${base}/api/container/v1/projects/${extCopyJson.newProject.id}/files/${copiedDoc.id}/download`,
        { headers: hdrA },
      )
      expect(await dlCopied.text()).toBe('# 弱电拓扑设计')

      // 2. Extract-to-project (`mode: 'migrate'`): active projects becomes 3/3 & source folder moved to 7-day trash!
      const extMig = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/extract-to-project`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: 'input',
          folderPath: '分包二_弱电智能化',
          newProjectTitle: '弱电智能化专项_迁移',
          mode: 'migrate',
        }),
      })
      expect(extMig.status).toBe(201)
      const extMigJson = (await extMig.json()) as { sourceTrashBatchId: string | null }
      expect(extMigJson.sourceTrashBatchId).toMatch(/^tb_/)

      // 3. Active project limit enforcement (3/3 already active -> 403 active_project_limit_reached!)
      const overQuotaExt = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/extract-to-project`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: 'input',
          folderPath: '资质与合规基线',
          newProjectTitle: '超额工程',
          mode: 'copy',
        }),
      })
      expect(overQuotaExt.status).toBe(403)
      expect(((await overQuotaExt.json()) as { code: string }).code).toBe('active_project_limit_reached')

      // 4. Promote-to-personal (`convertToMount: false`) + SHA-256 dedup on repeat + `convertToMount: true`!
      const prom1 = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/promote-to-personal`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: 'input',
          folderPath: '资质与合规基线',
          convertToMount: false,
        }),
      })
      expect(prom1.status).toBe(201)
      const prom1Json = (await prom1.json()) as {
        promotedFilesCount: number
        deduplicatedCount: number
        personalFolderPath: string
        externalRef: unknown
        sourceTrashBatchId: string | null
      }
      expect(prom1Json.promotedFilesCount).toBe(2)
      expect(prom1Json.deduplicatedCount).toBe(0)
      expect(prom1Json.personalFolderPath).toBe('资质与合规基线')
      expect(prom1Json.externalRef).toBeNull()
      expect(prom1Json.sourceTrashBatchId).toBeNull()

      // Repeat with `convertToMount: true` -> deduplicates both files, mounts Personal Space folder read-only, soft-deletes local folder!
      const prom2 = await fetch(`${base}/api/container/v1/projects/${srcProj.id}/folders/promote-to-personal`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          bucket: 'input',
          folderPath: '资质与合规基线',
          convertToMount: true,
        }),
      })
      expect(prom2.status).toBe(201)
      const prom2Json = (await prom2.json()) as {
        promotedFilesCount: number
        deduplicatedCount: number
        externalRef: { id: string; sourceKind: string; targetType: string; fileCount: number; stale: boolean } | null
        sourceTrashBatchId: string | null
      }
      expect(prom2Json.promotedFilesCount).toBe(0)
      expect(prom2Json.deduplicatedCount).toBe(2)
      expect(prom2Json.externalRef?.sourceKind).toBe('personal_space')
      expect(prom2Json.externalRef?.targetType).toBe('folder')
      expect(prom2Json.externalRef?.fileCount).toBe(2)
      expect(prom2Json.externalRef?.stale).toBe(false)
      expect(prom2Json.sourceTrashBatchId).toMatch(/^tb_/)

      // Verify local project now has 0 active files in `资质与合规基线` and 1 live read-only externalRef mount!
      const srcAfter = (await (
        await fetch(`${base}/api/container/v1/projects/${srcProj.id}/files`, { headers: hdrA })
      ).json()) as {
        files: Array<{ path: string }>
        externalRefs: Array<{ id: string; displayName: string; fileCount: number }>
        trashCount: number
      }
      expect(srcAfter.files).toEqual([])
      expect(srcAfter.externalRefs).toHaveLength(1)
      expect(srcAfter.externalRefs[0]?.displayName).toBe('资质与合规基线')
      expect(srcAfter.externalRefs[0]?.fileCount).toBe(2)
      expect(srcAfter.trashCount).toBe(2) // migrated folder + converted folder
    },
  )
})
