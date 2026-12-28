import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import JSZip from 'jszip'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'
import {
  buildLatestBundleDownloadFilename,
  isArchivedOrSupersededDeliverablePath,
  isInternalWorkingDeliverablePath,
  parseDeliverableVersionFamily,
  selectLatestOfficialDeliverables,
  type LatestDeliverableCandidate,
} from '../server/domains/projects/latest-deliverables-bundle.ts'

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

function makeCandidate(overrides: Partial<LatestDeliverableCandidate>): LatestDeliverableCandidate {
  const filename = overrides.filename ?? '技术方案_V1.5.docx'
  return {
    id: overrides.id ?? 'fil_1',
    area: overrides.area ?? 'deliverables',
    path: overrides.path ?? filename,
    filename,
    mimeType:
      overrides.mimeType ??
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    bytes: overrides.bytes ?? 1024,
    sha256: overrides.sha256 ?? 'a'.repeat(64),
    storageRelPath: overrides.storageRelPath ?? `blobs/${overrides.id ?? 'fil_1'}`,
    version: overrides.version ?? null,
    versionNum: overrides.versionNum ?? 1,
    lifecycleBucket: overrides.lifecycleBucket ?? null,
    createdAt: overrides.createdAt ?? '2026-12-28T08:00:00.000Z',
    updatedAt: overrides.updatedAt ?? '2026-12-28T09:00:00.000Z',
    activeArtifactCount: overrides.activeArtifactCount ?? 0,
    archivedArtifactCount: overrides.archivedArtifactCount ?? 0,
    excludedByArtifactPolicy: overrides.excludedByArtifactPolicy ?? false,
  }
}

describe('Feature A Backend: latest official deliverables selector & GET /deliverables/latest-bundle.zip', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime() {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    cleanups.push(async () => {
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    })
    const db = await createIsolatedDb()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-latest-bundle-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_latest_bundle_secret',
      ADMIN_TOKEN: 'adm_latest_bundle_secret',
      AUTH_MODE: 'dev_header',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      SSE_POLL_INTERVAL_MS: '60000',
      TRASH_REAPER_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())
    return { runtime, base: runtime.baseUrl, bridgeToken: 'brg_latest_bundle_secret' }
  }

  it('1. Unit selector strictly picks latest version per family and excludes archived/superseded/00-facts/README/companion', () => {
    expect(parseDeliverableVersionFamily('投标技术方案_V1.4.docx')).toEqual({
      familyKey: '投标技术方案',
      ext: '.docx',
      versionTuple: [1, 4],
      hasExplicitVersion: true,
    })
    expect(parseDeliverableVersionFamily('投标技术方案_V1.5_定稿.docx')).toEqual({
      familyKey: '投标技术方案',
      ext: '.docx',
      versionTuple: [1, 5],
      hasExplicitVersion: true,
    })
    expect(parseDeliverableVersionFamily('预算表_第10版.xlsx').versionTuple).toEqual([10])

    expect(isArchivedOrSupersededDeliverablePath('archived/技术方案_V1.3.docx', '技术方案_V1.3.docx')).toBe(true)
    expect(isArchivedOrSupersededDeliverablePath('历史版本/旧稿.pdf', '旧稿.pdf')).toBe(true)
    expect(isArchivedOrSupersededDeliverablePath('报告_superseded.docx', '报告_superseded.docx')).toBe(true)
    expect(isArchivedOrSupersededDeliverablePath('正式交付/技术方案_V1.5.docx', '技术方案_V1.5.docx')).toBe(false)

    expect(isInternalWorkingDeliverablePath('00-facts/facts.md')).toBe(true)
    expect(isInternalWorkingDeliverablePath('deliverables/00-facts/style-contract.md')).toBe(true)
    expect(isInternalWorkingDeliverablePath('正式交付/技术方案_V1.5.docx')).toBe(false)

    expect(buildLatestBundleDownloadFilename('智慧园区标书')).toBe('智慧园区标书-最新正式送审包.zip')
    expect(buildLatestBundleDownloadFilename('../../evil/项目:名')).not.toContain('..')
    expect(buildLatestBundleDownloadFilename('../../evil/项目:名')).not.toContain('/')
    expect(buildLatestBundleDownloadFilename('../../evil/项目:名')).toMatch(/-最新正式送审包\.zip$/)

    const res = selectLatestOfficialDeliverables([
      makeCandidate({ id: 'f_v14', filename: '技术方案_V1.4.docx', updatedAt: '2026-12-28T10:35:00.000Z' }),
      makeCandidate({ id: 'f_v15', filename: '技术方案_V1.5.docx', updatedAt: '2026-12-28T10:00:00.000Z' }),
      makeCandidate({ id: 'f_v15_pdf', filename: '技术方案_V1.5.pdf', mimeType: 'application/pdf' }),
      makeCandidate({ id: 'f_v12', filename: '报价明细_v1.2.xlsx' }),
      makeCandidate({ id: 'f_v110', filename: '报价明细_v1.10.xlsx' }),
      makeCandidate({ id: 'f_arch_dir', path: 'archived/技术方案_V1.3.docx', filename: '技术方案_V1.3.docx' }),
      makeCandidate({ id: 'f_sup_name', filename: '商务函_superseded.docx' }),
      makeCandidate({ id: 'f_facts', path: '00-facts/baseline.md', filename: 'baseline.md' }),
      makeCandidate({ id: 'f_readme', path: 'README.md', filename: 'README.md' }),
      makeCandidate({ id: 'f_working', area: 'working', path: 'working/draft.md', filename: 'draft.md' }),
      makeCandidate({ id: 'f_art_arch', filename: '旧版正件.pdf', archivedArtifactCount: 1, activeArtifactCount: 0 }),
      makeCandidate({ id: 'f_companion', filename: '汇报讲稿.md', activeArtifactCount: 1, excludedByArtifactPolicy: true }),
    ])

    expect(res.selected.map((x) => x.id).sort()).toEqual(['f_v110', 'f_v15', 'f_v15_pdf'])
    expect(res.supersededIds.sort()).toEqual(['f_v12', 'f_v14'])
    expect(res.excludedCount).toBe(9)
  })

  it(
    '2. HTTP E2E: streams clean UTF-8 ZIP with ONLY latest official deliverables, excludes archived/superseded/00-facts/older versions, and enforces strict tenant auth',
    { timeout: 30_000 },
    async () => {
      const { runtime, base, bridgeToken } = await bootRuntime()
      const ownerHdr = { 'X-Subject': 'cust_bundle_owner' }
      const foreignHdr = { 'X-Subject': 'cust_bundle_intruder' }
      const bridgeHdr = { Authorization: `Bearer ${bridgeToken}` }

      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...ownerHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '智慧政务一期投标', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const uploadDeliverable = async (relPath: string, filename: string, content: string, area: 'deliverables' | 'inputs' | 'working' = 'deliverables') => {
        return runtime.store.uploadFile({
          projectId: project.id,
          area,
          relativePath: relPath,
          filename,
          mimeType: filename.endsWith('.md') ? 'text/markdown; charset=utf-8' : 'application/octet-stream',
          uploadedBy: area === 'inputs' ? 'customer' : 'agent',
          data: Buffer.from(content, 'utf8'),
        })
      }

      // 1. Older duplicate (_V1.4) + latest official (_V1.5)
      await uploadDeliverable('技术方案_V1.4.docx', '技术方案_V1.4.docx', 'OLD-V1.4-CONTENT')
      await uploadDeliverable('正式交付/技术方案_V1.5.docx', '技术方案_V1.5.docx', 'LATEST-V1.5-CONTENT')

      // 2. In-place upgraded deliverable (v1 -> v2): zip MUST serve v2 bytes ONLY!
      await uploadDeliverable('商务报价/报价明细表.xlsx', '报价明细表.xlsx', 'XLSX-V1-OLD')
      await uploadDeliverable('商务报价/报价明细表.xlsx', '报价明细表.xlsx', 'XLSX-V2-LATEST')

      // 3. Files that MUST be strictly excluded from latest-bundle.zip
      await uploadDeliverable('archived/技术方案_V1.3.docx', '技术方案_V1.3.docx', 'ARCHIVED-V1.3')
      await uploadDeliverable('历史版本/商务函_V1.0.docx', '商务函_V1.0.docx', 'HISTORY-DIR')
      await uploadDeliverable('承诺函_superseded.docx', '承诺函_superseded.docx', 'SUPERSEDED-NAME')
      await uploadDeliverable('00-facts/style-contract.md', 'style-contract.md', 'INTERNAL-FACTS')
      await uploadDeliverable('README.md', 'README.md', '# 项目简报')
      await uploadDeliverable('招标文件.pdf', '招标文件.pdf', 'RAW-INPUT', 'inputs')
      await uploadDeliverable('00-facts/notes.md', 'notes.md', 'RAW-WORKING', 'working')

      // 4. Companion aid (includeInPack=false) & archived artifact -> MUST be excluded!
      const companionFile = await uploadDeliverable('述标讲稿.md', '述标讲稿.md', 'SPEAKER-SCRIPT')
      const archivedArtFile = await uploadDeliverable('废止附表.pdf', '废止附表.pdf', 'ARCHIVED-ARTIFACT')

      const upComp = await fetch(`${base}/api/bridge/v1/projects/${project.id}/artifacts/upsert`, {
        method: 'POST',
        headers: { ...bridgeHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: companionFile.id, kind: 'companion', includeInPack: false }),
      })
      expect(upComp.status).toBe(201)

      const upArch = await fetch(`${base}/api/bridge/v1/projects/${project.id}/artifacts/upsert`, {
        method: 'POST',
        headers: { ...bridgeHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileId: archivedArtFile.id, kind: 'official', includeInPack: true }),
      })
      expect(upArch.status).toBe(201)
      const { artifact: archArt } = (await upArch.json()) as { artifact: { id: string } }
      const doArchive = await fetch(
        `${base}/api/bridge/v1/projects/${project.id}/artifacts/${archArt.id}/archive`,
        {
          method: 'POST',
          headers: { ...bridgeHdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'superseded', reason: 'replaced by v1.5' }),
        },
      )
      expect(doArchive.status).toBe(200)

      // A. Unauthenticated caller -> 401
      const unauthRes = await fetch(`${base}/api/container/v1/projects/${project.id}/deliverables/latest-bundle.zip`)
      expect(unauthRes.status).toBe(401)

      // B. Foreign tenant -> strictly blocked (403 or 404)
      const foreignRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/deliverables/latest-bundle.zip`,
        { headers: foreignHdr },
      )
      expect([403, 404]).toContain(foreignRes.status)

      // C. HEAD request returns 200 with clean UTF-8 Chinese Content-Disposition and file count
      const headRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/deliverables/latest-bundle.zip`,
        { method: 'HEAD', headers: ownerHdr },
      )
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('content-type')).toBe('application/zip')
      expect(headRes.headers.get('x-pack-file-count')).toBe('2')
      const disp = headRes.headers.get('content-disposition') ?? ''
      expect(disp).toContain("filename*=UTF-8''")
      const starMatch = disp.match(/filename\*=UTF-8''([^;\r\n]+)/i)
      expect(decodeURIComponent(starMatch?.[1] ?? '')).toBe('智慧政务一期投标-最新正式送审包.zip')

      // D. GET downloads real PKZIP archive containing ONLY the 2 active latest official deliverables
      const zipRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/deliverables/latest-bundle.zip`,
        { headers: ownerHdr },
      )
      expect(zipRes.status).toBe(200)
      const zipBuf = Buffer.from(await zipRes.arrayBuffer())
      const zip = await JSZip.loadAsync(zipBuf)
      const entryNames = Object.keys(zip.files).sort()
      expect(entryNames).toEqual(['商务报价/报价明细表.xlsx', '技术方案_V1.5.docx'])
      expect(await zip.file('技术方案_V1.5.docx')!.async('string')).toBe('LATEST-V1.5-CONTENT')
      expect(await zip.file('商务报价/报价明细表.xlsx')!.async('string')).toBe('XLSX-V2-LATEST')

      // E. V5 alias `/api/projects/:id/deliverables/latest-bundle.zip` works identically
      const aliasRes = await fetch(
        `${base}/api/projects/${project.id}/deliverables/latest-bundle.zip`,
        { headers: ownerHdr },
      )
      expect(aliasRes.status).toBe(200)
      expect(aliasRes.headers.get('x-pack-file-count')).toBe('2')

      // F. Empty project (only archived/00-facts/inputs) -> 404 empty_latest_deliverables_bundle
      const emptyProjRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...ownerHdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '空交付校验', workflowMode: 'direct' }),
      })
      const { project: emptyProj } = (await emptyProjRes.json()) as { project: { id: string } }
      await runtime.store.uploadFile({
        projectId: emptyProj.id,
        area: 'deliverables',
        relativePath: 'archived/old.docx',
        filename: 'old.docx',
        mimeType: 'application/octet-stream',
        uploadedBy: 'agent',
        data: Buffer.from('ARCHIVED-ONLY', 'utf8'),
      })
      const emptyBundleRes = await fetch(
        `${base}/api/container/v1/projects/${emptyProj.id}/deliverables/latest-bundle.zip`,
        { headers: ownerHdr },
      )
      expect(emptyBundleRes.status).toBe(404)
      const emptyErr = (await emptyBundleRes.json()) as { error?: { code?: string } }
      expect(emptyErr.error?.code).toBe('empty_latest_deliverables_bundle')
    },
  )
})
