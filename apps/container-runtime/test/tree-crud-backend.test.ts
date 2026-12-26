import { createHash } from 'node:crypto'
import { access, mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'
import {
  INTERNAL_PROCESS_DIR_LABELS,
  classifyProjectFileBucket,
  getVisualRelativePath,
  localizeInternalDirSegment,
} from '../server/domains/spaces/tree-taxonomy.ts'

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

async function fileExists(p: string): Promise<boolean> {
  try {
    await access(p)
    return true
  } catch {
    return false
  }
}

describe('PR #89 Backend: 4-Bucket Taxonomy, Tree CRUD, Replace/Versions & 7-Day Trash', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(extraEnv: Record<string, string> = {}) {
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-tree-crud-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_tree_crud_secret',
      ADMIN_TOKEN: 'adm_tree_crud_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
      ...extraEnv,
    })
    cleanups.push(() => runtime.close())
    return { runtime, storageDir, base: runtime.baseUrl, bridgeToken: 'brg_tree_crud_secret' }
  }

  it('classifies all 14+ golden 4-bucket taxonomy vectors deterministically without mutating raw paths', () => {
    // 1. Pinned README & Hidden system files
    expect(classifyProjectFileBucket({ area: 'deliverables', path: 'README.md', filename: 'README.md' })).toBe('pinned_readme')
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'inputs/README.md', filename: 'README.md' })).toBe('pinned_readme')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '.ar-sync-state.json', filename: '.ar-sync-state.json' })).toBe('hidden')
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'sub/.ar-hidden.txt', filename: '.ar-hidden.txt' })).toBe('hidden')
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'voice/note-1.webm', filename: 'note-1.webm', mimeType: 'audio/webm' })).toBe('hidden')
    expect(classifyProjectFileBucket({ area: 'inputs', path: 'voice/clip.bin', filename: 'clip.bin', mimeType: 'application/octet-stream' })).toBe('hidden')

    // 2. All 14 English internal directories route to `process` & localize cleanly
    for (const [dir, label] of Object.entries(INTERNAL_PROCESS_DIR_LABELS)) {
      expect(classifyProjectFileBucket({ area: 'working', path: `${dir}/sample.md`, filename: 'sample.md' })).toBe('process')
      expect(classifyProjectFileBucket({ area: 'inputs', path: `${dir}/legacy.md`, filename: 'legacy.md' })).toBe('process')
      expect(localizeInternalDirSegment(dir)).toBe(label)
      expect(localizeInternalDirSegment(dir.toUpperCase())).toBe(label)
    }
    expect(localizeInternalDirSegment('常规业务目录')).toBeNull()

    // 3. Explicit Chinese bucket prefixes
    expect(classifyProjectFileBucket({ area: 'inputs', path: '输入材料/招标书.pdf', filename: '招标书.pdf' })).toBe('input')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '过程性材料/草稿.md', filename: '草稿.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '输出材料/初稿.docx', filename: '初稿.docx' })).toBe('output')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '最终材料/盖章.pdf', filename: '盖章.pdf' })).toBe('final')

    // 4. Deliverables split (`output` vs `final`)
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节草稿/技术标_v1.docx', filename: '技术标_v1.docx' })).toBe('output')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '正式交付/技术标.docx', filename: '技术标.docx' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节/技术标_终稿.docx', filename: '技术标_终稿.docx' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '章节/draft.docx', filename: 'draft.docx', isAcceptedFinal: true })).toBe('final')

    // 5. Explicit lifecycleBucket override wins over area & path
    expect(classifyProjectFileBucket({ area: 'inputs', path: '01-governance/rules.md', filename: 'rules.md', lifecycleBucket: 'final' })).toBe('final')
    expect(classifyProjectFileBucket({ area: 'deliverables', path: '正式交付/doc.docx', filename: 'doc.docx', lifecycleBucket: 'input' })).toBe('input')

    // 6. Area fallback & visual wrapper stripping
    expect(classifyProjectFileBucket({ area: 'working', path: 'notes/todo.md', filename: 'todo.md' })).toBe('process')
    expect(classifyProjectFileBucket({ area: 'inputs', path: '招标文件/需求.pdf', filename: '需求.pdf' })).toBe('input')
    expect(getVisualRelativePath('inputs/项目原件/需求.pdf')).toBe('需求.pdf')
    expect(getVisualRelativePath('deliverables/交付成稿/主文档.docx')).toBe('主文档.docx')
    expect(getVisualRelativePath('输入材料/附件/规范.pdf')).toBe('附件/规范.pdf')
  })

  it(
    'supports folder creation, inline rename (file, explicit & implicit folder), batch move + undo, illegal move guards, and cross-tenant isolation',
    { timeout: 30_000 },
    async () => {
      const { base } = await bootRuntime()
      const hdrA = { 'X-Subject': 'cust_tree_a' }
      const hdrB = { 'X-Subject': 'cust_tree_b' }

      // Create project with README via /api/projects alias
      const createRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '树结构工程A', workflowMode: 'direct', initReadme: true }),
      })
      expect(createRes.status).toBe(201)
      const { project, readme } = (await createRes.json()) as {
        project: { id: string }
        readme: { fileId: string }
      }

      // 1. Create empty folder + nested subfolder; duplicate rejected 409
      const postJson = (urlPath: string, headers: Record<string, string>, body: unknown, method = 'POST') =>
        fetch(`${base}${urlPath}`, { method, headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })

      const f1Res = await postJson(`/api/container/v1/projects/${project.id}/folders`, hdrA, {
        bucket: 'input', parentPath: '', name: '招标与规范',
      })
      expect(f1Res.status).toBe(201)
      const { folder: f1 } = (await f1Res.json()) as { folder: { id: string; path: string; lifecycleBucket: string } }
      expect(f1.path).toBe('招标与规范')
      expect(f1.lifecycleBucket).toBe('input')

      expect((await postJson(`/api/container/v1/projects/${project.id}/folders`, hdrA, { bucket: 'input', parentPath: '', name: '招标与规范' })).status).toBe(409)
      expect((await postJson(`/api/container/v1/projects/${project.id}/folders`, hdrA, { bucket: 'input', parentPath: '招标与规范', name: '子规范' })).status).toBe(201)
      expect((await postJson(`/api/container/v1/projects/${project.id}/folders`, hdrB, { bucket: 'input', parentPath: '', name: '越权目录' })).status).toBe(403)

      // Upload files: one into explicit folder, two into an implicit folder `商务附件`
      const uploadFile = async (relPath: string, content: string, bucket = 'input') => {
        const res = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
          method: 'POST',
          headers: {
            ...hdrA,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(relPath.split('/').pop()!),
            'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
            'X-Sandbox-Bucket': bucket,
          },
          body: Buffer.from(content, 'utf8'),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { file: { id: string; path: string; filename: string } }).file
      }

      const fileInExplicit = await uploadFile('招标与规范/子规范/技术参数.txt', 'param v1')
      const fileImp1 = await uploadFile('商务附件/报价模板.txt', 'quote v1')
      const fileImp2 = await uploadFile('商务附件/付款说明.txt', 'pay v1')

      // 2. Inline rename file + sibling conflict + README protection
      const renFileRes = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/rename`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'file', fileId: fileImp1.id, newName: '报价单模板_V2.txt' }),
      })
      expect(renFileRes.status).toBe(200)
      const renFileJson = (await renFileRes.json()) as { renamedCount: number; newPath: string; file: { id: string; filename: string } }
      expect(renFileJson.renamedCount).toBe(1)
      expect(renFileJson.newPath).toBe('商务附件/报价单模板_V2.txt')
      expect(renFileJson.file.id).toBe(fileImp1.id)

      // Blob still readable with unchanged bytes (zero copy!)
      const dlAfterRen = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${fileImp1.id}/download`, { headers: hdrA })
      expect(dlAfterRen.status).toBe(200)
      expect(await dlAfterRen.text()).toBe('quote v1')

      // Sibling collision -> 409 name_conflict
      const conflictRen = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/rename`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'file', fileId: fileImp1.id, newName: '付款说明.txt' }),
      })
      expect(conflictRen.status).toBe(409)
      expect(((await conflictRen.json()) as { error: { code: string } }).error.code).toBe('name_conflict')

      // README rename blocked -> 400 cannot_rename_readme
      const renReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/rename`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'file', fileId: readme.fileId, newName: 'OTHER.md' }),
      })
      expect(renReadme.status).toBe(400)
      expect(((await renReadme.json()) as { error: { code: string } }).error.code).toBe('cannot_rename_readme')

      // 3. Inline rename IMPLICIT folder (`商务附件` -> `商务与报价`): materializes folder & rewrites descendants!
      const renFolderRes = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/rename`, {
        method: 'PATCH',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'folder', bucket: 'input', folderPath: '商务附件', newName: '商务与报价' }),
      })
      expect(renFolderRes.status).toBe(200)
      const renFolderJson = (await renFolderRes.json()) as { renamedCount: number; newPath: string; folder: { path: string } }
      expect(renFolderJson.newPath).toBe('商务与报价')
      expect(renFolderJson.folder.path).toBe('商务与报价')
      expect(renFolderJson.renamedCount).toBe(3) // 1 folder + 2 files

      // Verify extended GET /files returns folders, externalRefs, trashCount & rewritten file paths
      const listAfterRen = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdrA })
      ).json()) as {
        files: Array<{ id: string; path: string; lifecycleBucket: string | null; versionNum: number; versionCount: number }>
        folders: Array<{ path: string; lifecycleBucket: string }>
        externalRefs: unknown[]
        trashCount: number
      }
      expect(listAfterRen.files.find((f) => f.id === fileImp1.id)?.path).toBe('商务与报价/报价单模板_V2.txt')
      expect(listAfterRen.files.find((f) => f.id === fileImp2.id)?.path).toBe('商务与报价/付款说明.txt')
      expect(listAfterRen.folders.some((f) => f.path === '商务与报价')).toBe(true)
      expect(listAfterRen.externalRefs).toEqual([])
      expect(listAfterRen.trashCount).toBe(0)

      // 4. Illegal move guards (`self`, `descendant`, `already_in_target`, `README.md`)
      const moveSelf = await postJson(`/api/container/v1/projects/${project.id}/nodes/move`, hdrA, {
        items: [{ kind: 'folder', bucket: 'input', folderPath: '招标与规范' }],
        targetBucket: 'input', targetFolderPath: '招标与规范',
      })
      expect(moveSelf.status).toBe(400)
      expect(((await moveSelf.json()) as { error: { code: string } }).error.code).toBe('invalid_move_self')

      const moveDesc = await postJson(`/api/container/v1/projects/${project.id}/nodes/move`, hdrA, {
        items: [{ kind: 'folder', bucket: 'input', folderPath: '招标与规范' }],
        targetBucket: 'input', targetFolderPath: '招标与规范/子规范',
      })
      expect(moveDesc.status).toBe(400)
      expect(((await moveDesc.json()) as { error: { code: string } }).error.code).toBe('invalid_move_descendant')

      const moveSame = await postJson(`/api/container/v1/projects/${project.id}/nodes/move`, hdrA, {
        items: [{ kind: 'file', fileId: fileInExplicit.id }],
        targetBucket: 'input', targetFolderPath: '招标与规范/子规范',
      })
      expect(moveSame.status).toBe(400)
      expect(((await moveSame.json()) as { error: { code: string } }).error.code).toBe('already_in_target')

      const moveReadme = await postJson(`/api/container/v1/projects/${project.id}/nodes/move`, hdrA, {
        items: [{ kind: 'file', fileId: readme.fileId }],
        targetBucket: 'output', targetFolderPath: '',
      })
      expect(moveReadme.status).toBe(400)
      expect(((await moveReadme.json()) as { error: { code: string } }).error.code).toBe('cannot_move_readme')

      // 5. Batch move across buckets (folder + redundant descendant file deduplicated) + atomic Undo!
      const moveOk = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { kind: 'folder', bucket: 'input', folderPath: '商务与报价' },
            { kind: 'file', fileId: fileImp1.id }, // redundant descendant -> deduplicated cleanly
          ],
          targetBucket: 'output',
          targetFolderPath: '章节汇总',
        }),
      })
      expect(moveOk.status).toBe(200)
      const moveJson = (await moveOk.json()) as {
        movedFiles: number
        movedFolders: number
        undoSnapshot: Array<{ kind: string; id: string; prevBucket: string; prevPath: string }>
      }
      expect(moveJson.movedFiles).toBe(2)
      expect(moveJson.movedFolders).toBe(1)
      expect(moveJson.undoSnapshot.length).toBe(3)

      const afterMove = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdrA })
      ).json()) as { files: Array<{ id: string; path: string; lifecycleBucket: string }> }
      expect(afterMove.files.find((f) => f.id === fileImp1.id)).toMatchObject({
        lifecycleBucket: 'output',
        path: '章节汇总/商务与报价/报价单模板_V2.txt',
      })

      // Undo restores exact prior bucket & paths
      const undoRes = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move/undo`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ undoSnapshot: moveJson.undoSnapshot }),
      })
      expect(undoRes.status).toBe(200)
      expect(((await undoRes.json()) as { restoredCount: number }).restoredCount).toBe(3)

      const afterUndo = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdrA })
      ).json()) as { files: Array<{ id: string; path: string; lifecycleBucket: string }> }
      expect(afterUndo.files.find((f) => f.id === fileImp1.id)).toMatchObject({
        lifecycleBucket: 'input',
        path: '商务与报价/报价单模板_V2.txt',
      })
    },
  )

  it(
    'handles X-Sandbox-Collision (ask / copy / replace), in-place replace preserving fileId, version history & non-destructive forward rollback',
    { timeout: 30_000 },
    async () => {
      const { base } = await bootRuntime()
      const hdr = { 'X-Subject': 'cust_versions' }

      const { project } = (await (
        await fetch(`${base}/api/container/v1/projects`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '版本替换测试工程', workflowMode: 'direct' }),
        })
      ).json()) as { project: { id: string } }

      const upCol = (collision: 'ask' | 'copy' | 'replace', bodyText: string) =>
        fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
          method: 'POST',
          headers: {
            ...hdr,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': encodeURIComponent('清单/立项清单.txt'),
            'X-Sandbox-Filename': encodeURIComponent('立项清单.txt'),
            'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
            'X-Sandbox-Bucket': 'input',
            'X-Sandbox-Collision': collision,
          },
          body: Buffer.from(bodyText, 'utf8'),
        })

      // Initial upload v1
      const v1Body = '版本一内容 - 初始清单'
      const up1 = await upCol('ask', v1Body)
      expect(up1.status).toBe(201)
      const { file: origFile } = (await up1.json()) as { file: { id: string } }

      // Collision `ask` -> 409 filename_collision with existingFile metadata
      const askRes = await upCol('ask', '冲突版本')
      expect(askRes.status).toBe(409)
      const askErr = (await askRes.json()) as {
        error: { code: string; details: { existingFile: { id: string; filename: string; versionNum: number } } }
      }
      expect(askErr.error.code).toBe('filename_collision')
      expect(askErr.error.details.existingFile.id).toBe(origFile.id)
      expect(askErr.error.details.existingFile.versionNum).toBe(1)

      // Collision `copy` -> auto-suffixes `(1)`
      const copyRes = await upCol('copy', '副本内容')
      expect(copyRes.status).toBe(201)
      const { file: copyFile } = (await copyRes.json()) as { file: { id: string; filename: string; path: string } }
      expect(copyFile.id).not.toBe(origFile.id)
      expect(copyFile.filename).toBe('立项清单 (1).txt')
      expect(copyFile.path).toBe('清单/立项清单 (1).txt')

      // Collision `replace` via POST /files -> preserves file.id, archives v1, bumps to v2!
      const v2Body = '版本二内容 - 更新预算单价'
      const repViaUpload = await upCol('replace', v2Body)
      expect(repViaUpload.status).toBe(200)
      const repJson = (await repViaUpload.json()) as {
        replaced: boolean
        file: { id: string; version: string; versionNum: number; versionCount: number; sha256: string }
        previousVersion: { id: string; versionNum: number; versionLabel: string; sha256: string }
        versionCount: number
      }
      expect(repJson.replaced).toBe(true)
      expect(repJson.file.id).toBe(origFile.id)
      expect(repJson.file.version).toBe('v2')
      expect(repJson.file.versionNum).toBe(2)
      expect(repJson.versionCount).toBe(2)
      expect(repJson.previousVersion.versionNum).toBe(1)
      expect(repJson.previousVersion.sha256).toBe(sha256(v1Body))

      // Explicit POST /files/:fileId/replace -> v3
      const v3Body = '版本三内容 - 最终核对'
      const repExplicit = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${origFile.id}/replace`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
          'X-Sandbox-Version-Note': encodeURIComponent('补充最终核对项'),
        },
        body: Buffer.from(v3Body, 'utf8'),
      })
      expect(repExplicit.status).toBe(200)

      // List versions -> [v3 (current), v2, v1]
      const versRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${origFile.id}/versions`, { headers: hdr })
      expect(versRes.status).toBe(200)
      const versJson = (await versRes.json()) as {
        currentVersionNum: number
        versions: Array<{ id: string; versionNum: number; isCurrent: boolean }>
      }
      expect(versJson.currentVersionNum).toBe(3)
      expect(versJson.versions.map((v) => v.versionNum)).toEqual([3, 2, 1])
      expect(versJson.versions[0]?.isCurrent).toBe(true)

      // Non-destructive forward rollback to v1 -> creates v4 with exact v1 bytes!
      const v1Record = versJson.versions.find((v) => v.versionNum === 1)!
      const rbRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${origFile.id}/versions/${v1Record.id}/rollback`,
        { method: 'POST', headers: hdr },
      )
      expect(rbRes.status).toBe(201)
      const rbJson = (await rbRes.json()) as {
        file: { id: string; versionNum: number; versionCount: number; sha256: string }
        restoredFromVersionNum: number
        newVersionNum: number
      }
      expect(rbJson.file.id).toBe(origFile.id)
      expect(rbJson.restoredFromVersionNum).toBe(1)
      expect(rbJson.newVersionNum).toBe(4)
      expect(rbJson.file.versionCount).toBe(4)
      expect(rbJson.file.sha256).toBe(sha256(v1Body))

      const dlRolled = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${origFile.id}/download`, { headers: hdr })
      expect(await dlRolled.text()).toBe(v1Body)
    },
  )

  it(
    'enforces 7-day soft-delete trash, ALL 11 SQL leak audits, collision-safe restore, quota & cap guards, 2-step blob GC, and 7-day reaper',
    { timeout: 30_000 },
    async () => {
      const { runtime, storageDir, base, bridgeToken } = await bootRuntime({
        MAX_PROJECT_STORAGE_BYTES: '4096',
      })
      const hdr = { 'X-Subject': 'cust_trash' }
      const brgHdr = { Authorization: `Bearer ${bridgeToken}` }

      const { project, readme } = (await (
        await fetch(`${base}/api/projects`, {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: '回收站与审计测试工程', workflowMode: 'direct', initReadme: true }),
        })
      ).json()) as { project: { id: string }; readme: { fileId: string } }

      // Upload input file, working master-doc files, and deliverable file
      const upInput = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('旧版参考/说明.md'),
          'X-Sandbox-Filename': encodeURIComponent('说明.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Bucket': 'input',
        },
        body: Buffer.from('# 旧版说明 v1', 'utf8'),
      })
      const { file: inputFile } = (await upInput.json()) as { file: { id: string } }

      // Replace inputFile once so it also has a versioned historical blob in sandbox_file_versions!
      const repRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${inputFile.id}/replace`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/octet-stream', 'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8' },
        body: Buffer.from('# 旧版说明 v2', 'utf8'),
      })
      expect(repRes.status).toBe(200)

      // Bridge uploads working manifest + deliverable
      const upManifest = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'working',
          'X-Sandbox-Path': encodeURIComponent('doc-engineering/project.yaml'),
          'X-Sandbox-Filename': encodeURIComponent('project.yaml'),
          'X-Sandbox-Mime-Type': 'text/yaml',
        },
        body: Buffer.from('title: Demo\nsections:\n  - id: s1\n    file: 02-modules/s1.md\n', 'utf8'),
      })
      expect(upManifest.status).toBe(201)

      const upDeliv = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...brgHdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': encodeURIComponent('初稿/方案.md'),
          'X-Sandbox-Filename': encodeURIComponent('方案.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
        },
        body: Buffer.from('# 方案交付初稿', 'utf8'),
      })
      const { file: delivFile } = (await upDeliv.json()) as { file: { id: string } }

      // README cannot be soft-deleted -> 400 cannot_delete_readme
      const delReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'file', fileId: readme.fileId }] }),
      })
      expect(delReadme.status).toBe(400)
      expect(((await delReadme.json()) as { error: { code: string } }).error.code).toBe('cannot_delete_readme')

      // Legacy DELETE /files/:id soft-deletes deliverable cleanly!
      const legacyDel = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${delivFile.id}`, {
        method: 'DELETE',
        headers: hdr,
      })
      expect(legacyDel.status).toBe(200)
      const legacyDelJson = (await legacyDel.json()) as {
        deleted: boolean
        softDeleted: boolean
        trashBatchId: string
        fileId: string
      }
      expect(legacyDelJson.deleted).toBe(true)
      expect(legacyDelJson.softDeleted).toBe(true)
      expect(legacyDelJson.fileId).toBe(delivFile.id)

      // Soft-delete non-empty implicit folder `旧版参考` + working folder `doc-engineering`
      const trashFolderRes = await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          items: [
            { kind: 'folder', bucket: 'input', folderPath: '旧版参考' },
            { kind: 'folder', bucket: 'process', folderPath: 'doc-engineering' },
          ],
        }),
      })
      expect(trashFolderRes.status).toBe(200)
      const trashFolderJson = (await trashFolderRes.json()) as {
        trashBatchId: string
        deletedFilesCount: number
        deletedFoldersCount: number
        trashCount: number
      }
      expect(trashFolderJson.deletedFilesCount).toBe(2)
      expect(trashFolderJson.deletedFoldersCount).toBe(2)
      expect(trashFolderJson.trashCount).toBe(3) // delivFile + 旧版参考 folder + doc-engineering folder

      // ---- Verify ALL 11 SQL consumers exclude soft-deleted files! ----
      const filesList = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
      ).json()) as { files: Array<{ id: string }>; trashCount: number }
      expect(filesList.files.map((f) => f.id)).toEqual([readme.fileId])
      expect(filesList.trashCount).toBe(3)

      expect((await fetch(`${base}/api/container/v1/projects/${project.id}/files/${inputFile.id}/download`, { headers: hdr })).status).toBe(404)

      const manifest = (await (
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox`, { headers: brgHdr })
      ).json()) as { files: Array<{ id: string }> }
      expect(manifest.files.map((f) => f.id)).toEqual([readme.fileId])

      const spaces = (await (
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/spaces`, { headers: brgHdr })
      ).json()) as { projectFiles: Array<{ id: string }> }
      expect(spaces.projectFiles.map((f) => f.id)).toEqual([readme.fileId])

      expect(
        (await fetch(`${base}/api/bridge/v1/projects/${project.id}/space/files/${inputFile.id}/text`, { headers: brgHdr })).status,
      ).toBe(404)

      expect(
        (
          await fetch(`${base}/api/bridge/v1/projects/${project.id}/canvas-focus`, {
            method: 'POST',
            headers: { ...brgHdr, 'Content-Type': 'application/json' },
            body: JSON.stringify({ fileId: inputFile.id }),
          })
        ).status,
      ).toBe(404)

      const firstPreset = runtime.store.getAnnotationPresets()[0]!.id
      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, {
            method: 'POST',
            headers: { ...hdr, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              presetId: firstPreset,
              anchor: { targetKind: 'file', targetId: inputFile.id, locator: { kind: 'text_quote', exact: '旧版说明' } },
              comment: 'should fail on trashed file',
            }),
          })
        ).status,
      ).toBe(404)

      const handoff = (await (
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/handoff-context`, { headers: brgHdr })
      ).json()) as { spaceManifest: Array<{ fileId: string }> }
      expect(handoff.spaceManifest.map((f) => f.fileId)).not.toContain(inputFile.id)

      const readmeGet = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/readme`, { headers: hdr })
      ).json()) as { stats: { fileCount: number } }
      expect(readmeGet.stats.fileCount).toBe(1)

      const masterDoc = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/master-doc`, { headers: hdr })
      ).json()) as { available: boolean }
      expect(masterDoc.available).toBe(false)

      expect(
        (
          await fetch(`${base}/api/container/v1/projects/${project.id}/files/${inputFile.id}/promote`, {
            method: 'POST',
            headers: { ...hdr, 'Content-Type': 'application/json' },
            body: JSON.stringify({}),
          })
        ).status,
      ).toBe(404)

      const telemetry = (await (
        await fetch(`${base}/api/bridge/v1/telemetry`, { headers: brgHdr })
      ).json()) as { projectSpace: { fileCount: number } }
      expect(telemetry.projectSpace.fileCount).toBe(1) // ONLY README.md active!

      // ---- Restore with sibling conflict (` (恢复)` suffix) ----
      // Create an active file at `初稿/方案.md` before restoring delivFile
      await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          ...hdr,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('初稿/方案.md'),
          'X-Sandbox-Filename': encodeURIComponent('方案.md'),
          'X-Sandbox-Mime-Type': 'text/markdown',
          'X-Sandbox-Bucket': 'output',
        },
        body: Buffer.from('# 新版同名方案', 'utf8'),
      })

      const restoreDeliv = await fetch(`${base}/api/container/v1/projects/${project.id}/trash/restore`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashBatchId: legacyDelJson.trashBatchId }),
      })
      expect(restoreDeliv.status).toBe(200)
      const restoreDelivJson = (await restoreDeliv.json()) as {
        restoredFilesCount: number
        renamedItems: Array<{ from: string; to: string }>
      }
      expect(restoreDelivJson.restoredFilesCount).toBe(1)
      expect(restoreDelivJson.renamedItems[0]?.to).toContain('(恢复)')

      // ---- 2-Step Permanent Delete & Physical Blob + Version Blob GC ----
      const blobRows = await runtime.store.pool.query(
        `SELECT storage_rel_path FROM sandbox_files WHERE id = $1
         UNION
         SELECT storage_rel_path FROM sandbox_file_versions WHERE file_id = $1`,
        [inputFile.id],
      )
      const blobFullPaths = blobRows.rows.map((r) => path.join(storageDir, String(r.storage_rel_path)))
      expect(blobFullPaths.length).toBe(2) // head v2 + archived v1
      for (const bp of blobFullPaths) expect(await fileExists(bp)).toBe(true)

      const trashBeforePurge = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, { headers: hdr })
      ).json()) as { entries: Array<{ entryId: string; name: string; kind: string }> }
      const inputFolderEntry = trashBeforePurge.entries.find((e) => e.name === '旧版参考')!
      expect(inputFolderEntry.kind).toBe('folder')

      // Missing confirmPermanent fails 400
      const badPurge = await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
        method: 'DELETE',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryIds: [inputFolderEntry.entryId] }),
      })
      expect(badPurge.status).toBe(400)

      // Confirmed permanent delete physically deletes head + version blobs!
      const okPurge = await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
        method: 'DELETE',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ entryIds: [inputFolderEntry.entryId], confirmPermanent: true }),
      })
      expect(okPurge.status).toBe(200)
      const purgeJson = (await okPurge.json()) as { purgedFilesCount: number; purgedFoldersCount: number; reclaimedBytes: number }
      expect(purgeJson.purgedFilesCount).toBe(1)
      expect(purgeJson.purgedFoldersCount).toBe(1)
      expect(purgeJson.reclaimedBytes).toBeGreaterThan(0)
      for (const bp of blobFullPaths) expect(await fileExists(bp)).toBe(false)

      // ---- 7-Day Trash Reaper: purges 8-day-old items, preserves 6-day-old items ----
      const upOld = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: { ...hdr, 'X-Sandbox-Path': 'expired.txt', 'X-Sandbox-Filename': 'expired.txt' },
        body: Buffer.from('expired-content', 'utf8'),
      })
      const { file: expiredFile } = (await upOld.json()) as { file: { id: string } }
      const upFresh = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: { ...hdr, 'X-Sandbox-Path': 'recent.txt', 'X-Sandbox-Filename': 'recent.txt' },
        body: Buffer.from('recent-content', 'utf8'),
      })
      const { file: recentFile } = (await upFresh.json()) as { file: { id: string } }

      const expBlobRes = await runtime.store.pool.query(
        `SELECT storage_rel_path FROM sandbox_files WHERE id = $1`,
        [expiredFile.id],
      )
      const expBlobFull = path.join(storageDir, String(expBlobRes.rows[0]!.storage_rel_path))

      await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ items: [{ kind: 'file', fileId: expiredFile.id }, { kind: 'file', fileId: recentFile.id }] }),
      })

      const eightDaysAgo = new Date(Date.now() - 8 * 86_400_000).toISOString()
      const sixDaysAgo = new Date(Date.now() - 6 * 86_400_000).toISOString()
      await runtime.store.pool.query(`UPDATE sandbox_files SET deleted_at = $2 WHERE id = $1`, [expiredFile.id, eightDaysAgo])
      await runtime.store.pool.query(`UPDATE sandbox_files SET deleted_at = $2 WHERE id = $1`, [recentFile.id, sixDaysAgo])

      const reapRes = await runtime.trashReaper.runOnce()
      expect(reapRes.purgedFiles).toBe(1)
      expect(await fileExists(expBlobFull)).toBe(false)

      const remainingTrash = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/trash`, { headers: hdr })
      ).json()) as { entries: Array<{ name: string }> }
      expect(remainingTrash.entries.some((e) => e.name === 'recent.txt')).toBe(true)
      expect(remainingTrash.entries.some((e) => e.name === 'expired.txt')).toBe(false)

      // ---- Restore active storage quota check (413) & 2x trash safety cap (413) ----
      const big1 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: { ...hdr, 'X-Sandbox-Path': 'big1.bin', 'X-Sandbox-Filename': 'big1.bin' },
        body: Buffer.alloc(2500, 0x41),
      })
      expect(big1.status).toBe(201)
      const { file: big1File } = (await big1.json()) as { file: { id: string } }
      const delBig1 = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${big1File.id}`, {
        method: 'DELETE', headers: hdr,
      })
      const { trashBatchId: big1Batch } = (await delBig1.json()) as { trashBatchId: string }

      // Active space freed immediately -> upload big2 (2500B) succeeds, then restoring big1 exceeds 4096B -> 413!
      const big2 = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: { ...hdr, 'X-Sandbox-Path': 'big2.bin', 'X-Sandbox-Filename': 'big2.bin' },
        body: Buffer.alloc(2500, 0x42),
      })
      expect(big2.status).toBe(201)
      const restoreOverQuota = await fetch(`${base}/api/container/v1/projects/${project.id}/trash/restore`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ trashBatchId: big1Batch }),
      })
      expect(restoreOverQuota.status).toBe(413)
    },
  )

  it(
    '5. Security hardening: blocks README hijack/undo, manual_release undo bypass, hostile upload paths, and rollback quota bypass',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime({
        MAX_PROJECT_STORAGE_BYTES: '2000',
      })
      const hdr = { 'X-Subject': 'cust_sec_hardening' }

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '安全加固验证工程', workflowMode: 'direct', initReadme: true }),
      })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }

    const initFiles = (await (
      await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
    ).json()) as { files: Array<{ id: string; filename: string; path: string }> }
    const readme = initFiles.files.find((f) => f.filename.toLowerCase() === 'readme.md')!
    expect(readme).toBeDefined()

    // P0-2: undoMove cannot touch pinned README.md or overwrite root README.md
    const undoReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move/undo`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        undoSnapshot: [{ kind: 'file', id: readme.id, prevBucket: 'input', prevPath: 'pwned/unlocked.md' }],
      }),
    })
    expect(undoReadme.status).toBe(400)

    // P1-3: cannot replace README.md, upload README.md, or move A/README.md to root
    const repReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${readme.id}/replace`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/octet-stream', 'X-Sandbox-Filename': 'README.md' },
      body: Buffer.from('pwned'),
    })
    expect(repReadme.status).toBe(400)

    const upReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: { ...hdr, 'X-Sandbox-Path': 'README.md', 'X-Sandbox-Collision': 'replace' },
      body: Buffer.from('pwned'),
    })
    expect(upReadme.status).toBe(400)

    const upSubReadme = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: { ...hdr, 'X-Sandbox-Path': 'sub/README.md', 'X-Sandbox-Filename': 'README.md' },
      body: Buffer.from('sub readme'),
    })
    expect(upSubReadme.status).toBe(201)
    const { file: subReadme } = (await upSubReadme.json()) as { file: { id: string } }
    const moveSubReadmeToRoot = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        items: [{ kind: 'file', fileId: subReadme.id }],
        targetBucket: 'output',
        targetFolderPath: '',
      }),
    })
    expect(moveSubReadmeToRoot.status).toBe(409)

    // P1-4 + P2-2: hostile upload paths, filenames & leading-slash folder parentPath return clean 400 (never 201/500)
    for (const [p, fn] of [
      ['.ar-secret', '.ar-secret'],
      ['dir/.ar-secret', '.ar-secret'],
      ['safe1.txt', '../../outside'],
      ['safe2.txt', '..\\escape'],
      ['safe3.txt', 'bad%00null.txt'],
      ['C:evil.txt', 'evil.txt'],
    ] as const) {
      const badUp = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: { ...hdr, 'X-Sandbox-Path': p, 'X-Sandbox-Filename': fn },
        body: Buffer.from('x'),
      })
      expect(badUp.status).toBe(400)
    }
    const slashFolder = await fetch(`${base}/api/container/v1/projects/${project.id}/folders`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({ bucket: 'input', parentPath: '/etc/passwd', name: 'ok' }),
    })
    expect(slashFolder.status).toBe(400)

    // P1-5: rollback enforces MAX_PROJECT_STORAGE_BYTES (413)
    const upBig = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: { ...hdr, 'X-Sandbox-Path': 'quota-test.bin', 'X-Sandbox-Filename': 'quota-test.bin' },
      body: Buffer.alloc(700, 0x41),
    })
    expect(upBig.status).toBe(201)
    const { file: qFile } = (await upBig.json()) as { file: { id: string } }
    const repSmall = await fetch(`${base}/api/container/v1/projects/${project.id}/files/${qFile.id}/replace`, {
      method: 'POST',
      headers: { ...hdr, 'X-Sandbox-Filename': 'quota-test.bin' },
      body: Buffer.alloc(10, 0x42),
    })
    expect(repSmall.status).toBe(200)
    const vers = (await (
      await fetch(`${base}/api/container/v1/projects/${project.id}/files/${qFile.id}/versions`, { headers: hdr })
    ).json()) as { versions: Array<{ id: string; versionNum: number }> }
    const v1 = vers.versions.find((v) => v.versionNum === 1)!
    const curFiles = (await (
      await fetch(`${base}/api/container/v1/projects/${project.id}/files`, { headers: hdr })
    ).json()) as { files: Array<{ bytes: number }> }
    const curUsed = curFiles.files.reduce((s, f) => s + Number(f.bytes || 0), 0)
    const fillerSize = Math.max(100, 2000 - curUsed - 100)
    const upFiller = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
      method: 'POST',
      headers: { ...hdr, 'X-Sandbox-Path': 'filler.bin', 'X-Sandbox-Filename': 'filler.bin' },
      body: Buffer.alloc(fillerSize, 0x43),
    })
    expect(upFiller.status).toBe(201)
    const rbOverQuota = await fetch(
      `${base}/api/container/v1/projects/${project.id}/files/${qFile.id}/versions/${v1.id}/rollback`,
      { method: 'POST', headers: hdr },
    )
    expect(rbOverQuota.status).toBe(413)

    // P0-2: manual_release undoMove rejects hidden working file (404) & forbidden process bucket (403)
    await runtime.store.pool.query(
      `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
      [project.id],
    )
    const upWork = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${bridgeToken}`,
        'X-Sandbox-Area': 'working',
        'X-Sandbox-Path': '01-governance/secret.md',
        'X-Sandbox-Filename': 'secret.md',
      },
      body: Buffer.from('internal'),
    })
    expect(upWork.status).toBe(201)
    const { file: workFile } = (await upWork.json()) as { file: { id: string } }
    const undoWork = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move/undo`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        undoSnapshot: [{ kind: 'file', id: workFile.id, prevBucket: 'input', prevPath: 'leaked.md' }],
      }),
    })
    expect(undoWork.status).toBe(404)
    const undoProc = await fetch(`${base}/api/container/v1/projects/${project.id}/nodes/move/undo`, {
      method: 'POST',
      headers: { ...hdr, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        undoSnapshot: [{ kind: 'file', id: subReadme.id, prevBucket: 'process', prevPath: 'stolen.md' }],
      }),
    })
    expect(undoProc.status).toBe(403)

    // P0-2 UX Hydration + manual_release guardrail: GET /projects/:id includes folders, externalRefs, trashCount with 0 hidden working leakage
    const detailRes = await fetch(`${base}/api/container/v1/projects/${project.id}`, { headers: hdr })
    expect(detailRes.status).toBe(200)
    const detailJson = (await detailRes.json()) as {
      files: Array<{ area: string }>
      folders: Array<{ area: string }>
      externalRefs: unknown[]
      trashCount: number
    }
    expect(Array.isArray(detailJson.folders)).toBe(true)
    expect(Array.isArray(detailJson.externalRefs)).toBe(true)
    expect(typeof detailJson.trashCount).toBe('number')
    expect(detailJson.files.some((f) => f.area === 'working')).toBe(false)
    expect(detailJson.folders.some((fl) => fl.area === 'working')).toBe(false)
  })
})
