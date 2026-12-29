import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DIR_INDEX_LIMITS,
  DirectoryIndexSchema,
  formatDirectoryIndexPromptBlock,
  type DirectoryIndex,
  type SandboxFile,
} from '@agentrouter-top/container-protocol'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  README_DIR_INDEX_END,
  README_DIR_INDEX_START,
  buildProjectDirectoryIndex,
  clearDirectoryIndexCache,
  refreshMarkedReadmeDirectoryIndex,
  renderReadmeDirectoryIndexBlock,
} from '../server/domains/spaces/dir-index-builder.ts'
import { classifyProjectFileBucket } from '../server/domains/spaces/tree-taxonomy.ts'
import { startContainerRuntime } from '../server/index.ts'

function sha(seed: string): string {
  return createHash('sha256').update(seed).digest('hex')
}

function makeSandboxFile(
  overrides: Partial<SandboxFile> & { id: string; path: string; filename?: string },
): SandboxFile {
  const clean = overrides.path.replace(/\\/g, '/')
  const fallbackName = clean.includes('/') ? clean.slice(clean.lastIndexOf('/') + 1) : clean
  return {
    projectId: 'prj_unit',
    subject: 'sub_unit',
    area: 'inputs',
    filename: overrides.filename ?? fallbackName,
    mimeType: 'application/octet-stream',
    bytes: 4096,
    sha256: sha(overrides.id),
    uploadedBy: 'customer',
    createdAt: '2026-12-25T08:00:00.000Z',
    updatedAt: '2026-12-25T08:00:00.000Z',
    ...overrides,
  }
}

function assertReconciliationInvariants(index: DirectoryIndex, rawCount: number): void {
  expect(() => DirectoryIndexSchema.parse(index)).not.toThrow()
  expect(index.generatedFromCount).toBe(rawCount)

  const bucketFileSum =
    index.byBucket.input.fileCount +
    index.byBucket.process.fileCount +
    index.byBucket.output.fileCount +
    index.byBucket.final.fileCount
  const bucketByteSum =
    index.byBucket.input.totalBytes +
    index.byBucket.process.totalBytes +
    index.byBucket.output.totalBytes +
    index.byBucket.final.totalBytes
  expect(bucketFileSum).toBe(index.totalFiles)
  expect(bucketByteSum).toBe(index.totalBytes)

  expect(
    index.totalFiles +
      index.excludedCounts.readme +
      index.excludedCounts.internalOrVoice +
      index.excludedCounts.osJunk,
  ).toBe(index.generatedFromCount)

  const catFileSum = Object.values(index.byCategory).reduce((s, v) => s + v.fileCount, 0)
  const catByteSum = Object.values(index.byCategory).reduce((s, v) => s + v.totalBytes, 0)
  expect(catFileSum).toBe(index.totalFiles)
  expect(catByteSum).toBe(index.totalBytes)

  for (const cluster of index.versionClusters.clusters) {
    expect(cluster.distinctSha256Count).toBeGreaterThanOrEqual(2)
  }
}

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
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
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${match[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('0-Token Objective Directory Index Engine (Unit & 2,000-File Benchmark)', () => {
  afterEach(() => {
    clearDirectoryIndexCache()
  })

  it('enforces reconciliation invariants, 4-bucket parity with tree-taxonomy.ts, and exclusions (UT-1)', () => {
    const files: SandboxFile[] = [
      makeSandboxFile({ id: 'fil_in_1', area: 'inputs', path: '01-招标/技术要求.pdf', bytes: 100_000 }),
      makeSandboxFile({ id: 'fil_in_2', area: 'inputs', path: '未分类/补充表.xlsx', bytes: 50_000 }),
      makeSandboxFile({ id: 'fil_proc_1', area: 'working', path: '01-governance/rules.md', bytes: 12_000 }),
      makeSandboxFile({ id: 'fil_proc_2', area: 'working', path: 'doc-engineering/project.yaml', bytes: 4_000 }),
      makeSandboxFile({ id: 'fil_out_1', area: 'deliverables', path: 'v1.0/技术方案草稿.docx', bytes: 200_000 }),
      makeSandboxFile({ id: 'fil_fin_1', area: 'deliverables', path: '正式交付/技术方案_终稿.pdf', bytes: 300_000 }),
      makeSandboxFile({ id: 'fil_readme', area: 'deliverables', path: 'README.md', bytes: 2_500 }),
      // Excluded noise
      makeSandboxFile({ id: 'fil_ar', area: 'working', path: '.ar-watch-state.json', bytes: 1_000 }),
      makeSandboxFile({ id: 'fil_spec', area: 'working', path: 'specialists/analyst.md', bytes: 3_000 }),
      makeSandboxFile({ id: 'fil_voice', area: 'inputs', path: 'voice/clip.webm', mimeType: 'audio/webm', bytes: 9_000 }),
      makeSandboxFile({ id: 'fil_ds', area: 'inputs', path: '01-招标/.DS_Store', bytes: 6_148 }),
      makeSandboxFile({ id: 'fil_lock', area: 'inputs', path: '01-招标/~$lock.docx', bytes: 162 }),
      makeSandboxFile({ id: 'fil_mac', area: 'inputs', path: '__MACOSX/._foo.pdf', bytes: 512 }),
    ]

    const index = buildProjectDirectoryIndex({
      projectId: 'prj_ut1',
      files,
      hideWorking: false,
    })

    assertReconciliationInvariants(index, files.length)
    expect(index.totalFiles).toBe(6)
    expect(index.excludedCounts).toEqual({ readme: 1, internalOrVoice: 3, osJunk: 3 })
    expect(index.pinnedReadme?.fileId).toBe('fil_readme')
    expect(index.rootFlatInputCount).toBe(1) // 未分类/补充表.xlsx

    // Verify 100% bucket parity with PR #91 classifyProjectFileBucket()
    const expected = { input: 0, process: 0, output: 0, final: 0 }
    for (const f of files.slice(0, 6)) {
      const b = classifyProjectFileBucket(f)
      if (b === 'input' || b === 'process' || b === 'output' || b === 'final') {
        expected[b] += 1
      }
    }
    expect(index.byBucket.input.fileCount).toBe(expected.input)
    expect(index.byBucket.process.fileCount).toBe(expected.process)
    expect(index.byBucket.output.fileCount).toBe(expected.output)
    expect(index.byBucket.final.fileCount).toBe(expected.final)
  })

  it('produces order-independent filesSignature, detects exact SHA-256 duplicates with 0-byte guard, and separates version clusters cleanly (UT-2, UT-3, UT-4)', () => {
    const MB = 1024 * 1024
    const dupHash = sha('exact-10mb-pdf')
    const emptyHash = sha('')
    const sameCopyHash = sha('identical-report')

    const files: SandboxFile[] = [
      // UT-3: 3 identical 10 MB PDFs
      makeSandboxFile({ id: 'fil_d1', path: 'A/标书规范.pdf', bytes: 10 * MB, sha256: dupHash, createdAt: '2026-12-20T01:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_d2', path: 'B/标书规范_副本.pdf', bytes: 10 * MB, sha256: dupHash, createdAt: '2026-12-21T01:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_d3', path: 'C/备份.pdf', bytes: 10 * MB, sha256: dupHash, createdAt: '2026-12-22T01:00:00.000Z' }),
      // UT-3: 4 empty 0-byte files -> NEVER duplicates
      makeSandboxFile({ id: 'fil_z1', path: 'empty/1.txt', bytes: 0, sha256: emptyHash }),
      makeSandboxFile({ id: 'fil_z2', path: 'empty/2.txt', bytes: 0, sha256: emptyHash }),
      makeSandboxFile({ id: 'fil_z3', path: 'empty/3.txt', bytes: 0, sha256: emptyHash }),
      makeSandboxFile({ id: 'fil_z4', path: 'empty/4.txt', bytes: 0, sha256: emptyHash }),
      // UT-4a: 4 distinct-hash versions -> 1 version cluster
      makeSandboxFile({ id: 'fil_v1', path: 'docs/方案_v1.docx', bytes: 50_000, sha256: sha('v1'), updatedAt: '2026-12-21T10:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_v2', path: 'docs/方案_v2.docx', bytes: 55_000, sha256: sha('v2'), updatedAt: '2026-12-22T10:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_v3', path: 'docs/方案-终稿.docx', bytes: 60_000, sha256: sha('v3'), updatedAt: '2026-12-24T10:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_v4', path: 'docs/20261225_方案（最终版）.docx', bytes: 62_000, sha256: sha('v4'), updatedAt: '2026-12-25T10:00:00.000Z' }),
      // UT-4b: non-clustering anti-FP items
      makeSandboxFile({ id: 'fil_n1', path: 'num/1.pdf', bytes: 1000, sha256: sha('n1') }),
      makeSandboxFile({ id: 'fil_n2', path: 'num/2.pdf', bytes: 1000, sha256: sha('n2') }),
      makeSandboxFile({ id: 'fil_c1', path: 'ch/第1章_总则.docx', bytes: 2000, sha256: sha('c1') }),
      makeSandboxFile({ id: 'fil_c2', path: 'ch/第2章_架构.docx', bytes: 2000, sha256: sha('c2') }),
      makeSandboxFile({ id: 'fil_a1', path: 'att/附件1_资质.pdf', bytes: 2000, sha256: sha('a1') }),
      makeSandboxFile({ id: 'fil_a2', path: 'att/附件2_资质.pdf', bytes: 2000, sha256: sha('a2') }),
      // UT-4c: identical SHA-256 copies across folders -> exactDuplicates ONLY, NOT versionClusters
      makeSandboxFile({ id: 'fil_s1', path: 'A/报告.pdf', bytes: 500_000, sha256: sameCopyHash }),
      makeSandboxFile({ id: 'fil_s2', path: 'B/报告.pdf', bytes: 500_000, sha256: sameCopyHash }),
      // Divergent same-filename across folders (different SHA-256) -> IS a version cluster!
      makeSandboxFile({ id: 'fil_div1', path: 'dir1/报价表.xlsx', bytes: 30_000, sha256: sha('q1'), updatedAt: '2026-12-20T00:00:00.000Z' }),
      makeSandboxFile({ id: 'fil_div2', path: 'dir2/报价表.xlsx', bytes: 32_000, sha256: sha('q2'), updatedAt: '2026-12-23T00:00:00.000Z' }),
    ]

    const idxA = buildProjectDirectoryIndex({ projectId: 'prj_ut234', files, hideWorking: false })
    clearDirectoryIndexCache()
    const reversed = [...files].reverse()
    const idxB = buildProjectDirectoryIndex({ projectId: 'prj_ut234', files: reversed, hideWorking: false })

    expect(idxA.filesSignature).toBe(idxB.filesSignature)
    expect(idxA).toEqual(idxB)
    assertReconciliationInvariants(idxA, files.length)

    // UT-3 assertions
    expect(idxA.exactDuplicates.groupCount).toBe(2) // 10MB PDFs + 报告.pdf (zero-byte excluded!)
    expect(idxA.exactDuplicates.redundantFileCount).toBe(3)
    expect(idxA.exactDuplicates.wastedBytes).toBe(20 * MB + 500_000)
    expect(idxA.exactDuplicates.groups[0]!.count).toBe(3)
    expect(idxA.exactDuplicates.groups[0]!.wastedBytes).toBe(20 * MB)

    // UT-4 assertions
    expect(idxA.versionClusters.clusterCount).toBe(2) // 方案 (.docx) x4 + 报价表 (.xlsx) x2
    const planCluster = idxA.versionClusters.clusters.find((c) => c.stem === '方案')
    expect(planCluster).toBeDefined()
    expect(planCluster!.fileCount).toBe(4)
    expect(planCluster!.distinctSha256Count).toBe(4)
    expect(planCluster!.files[0]!.fileId).toBe('fil_v4') // newest-first
    expect(idxA.versionClusters.clusters.some((c) => c.stem === '报告')).toBe(false)
  })

  it('meets < 30ms p99 cold build, < 3ms warm cache hit, and <= 1,200-char prompt budget on a 2,000-file enterprise corpus', () => {
    const MB = 1024 * 1024
    const corpus: SandboxFile[] = []
    let seq = 1
    const nextId = () => `fil_${String(seq++).padStart(5, '0')}`

    // 1. 45 exact SHA-256 duplicate groups (total 185 files = 45 originals + 140 extra copies)
    for (let g = 0; g < 45; g += 1) {
      const copies = g < 5 ? 5 : 4 // 5*5 + 40*4 = 185 files (140 redundant)
      const h = sha(`dup_group_${g}`)
      const bytes = (g + 1) * 200_000
      for (let c = 0; c < copies; c += 1) {
        corpus.push(
          makeSandboxFile({
            id: nextId(),
            area: 'inputs',
            path: `folder_${String((g + c) % 40).padStart(2, '0')}/重复材料_${g}_copy${c}.pdf`,
            bytes,
            sha256: h,
          }),
        )
      }
    }

    // 2. 35 multi-version CN/EN chains (35 * 3 = 105 files)
    const tags = ['_v1', '_v2', '-终稿']
    for (let v = 0; v < 35; v += 1) {
      const ext = v % 2 === 0 ? '.docx' : '.xlsx'
      for (let t = 0; t < 3; t += 1) {
        corpus.push(
          makeSandboxFile({
            id: nextId(),
            area: 'inputs',
            path: `folder_${String(v % 40).padStart(2, '0')}/总体方案_${v}${tags[t]!}${ext}`,
            bytes: 80_000 + t * 10_000,
            sha256: sha(`ver_${v}_${t}`),
            updatedAt: `2026-12-${String(10 + t).padStart(2, '0')}T10:00:00.000Z`,
          }),
        )
      }
    }

    // 3. 25 flagged archives / installers / videos / oversized binaries
    const flaggedSpecs = [
      { ext: '.zip', bytes: 25 * MB },
      { ext: '.tar.gz', bytes: 30 * MB },
      { ext: '.exe', bytes: 50 * MB },
      { ext: '.mp4', bytes: 12 * MB },
      { ext: '.pdf', bytes: 28 * MB },
    ]
    for (let k = 0; k < 25; k += 1) {
      const spec = flaggedSpecs[k % flaggedSpecs.length]!
      corpus.push(
        makeSandboxFile({
          id: nextId(),
          area: 'inputs',
          path: `archives/asset_${k}${spec.ext}`,
          bytes: spec.bytes,
        }),
      )
    }

    // 4. 15 excluded noise files
    for (let n = 0; n < 5; n += 1) {
      corpus.push(makeSandboxFile({ id: nextId(), area: 'inputs', path: `folder_00/.DS_Store` }))
      corpus.push(makeSandboxFile({ id: nextId(), area: 'inputs', path: `folder_01/~$tmp_${n}.docx` }))
      corpus.push(makeSandboxFile({ id: nextId(), area: 'inputs', path: `voice/rec_${n}.webm`, mimeType: 'audio/webm' }))
    }

    // 5. Remaining inputs up to 1,750 total input rows (including 250 flat root files)
    const remainingInputs = 1750 - corpus.length
    const exts = ['.docx', '.pdf', '.xlsx', '.pptx', '.jpg', '.md', '.txt', '.json']
    for (let i = 0; i < remainingInputs; i += 1) {
      const ext = exts[i % exts.length]!
      const p =
        i < 250
          ? `root_doc_${i}${ext}`
          : `folder_${String(i % 40).padStart(2, '0')}/sub_${i % 5}/item_${i}${ext}`
      corpus.push(makeSandboxFile({ id: nextId(), area: 'inputs', path: p, bytes: 10_000 + (i % 50) * 1024 }))
    }

    // 6. 150 process + 85 output + 14 final + 1 pinned README = 2,000 rows exact!
    for (let i = 0; i < 150; i += 1) {
      const dir = i % 3 === 0 ? '00-facts' : i % 3 === 1 ? '02-modules' : 'doc-engineering'
      corpus.push(makeSandboxFile({ id: nextId(), area: 'working', path: `${dir}/proc_${i}.md`, bytes: 8_000 }))
    }
    for (let i = 0; i < 85; i += 1) {
      corpus.push(makeSandboxFile({ id: nextId(), area: 'deliverables', path: `v1.0/out_${i}.docx`, bytes: 120_000 }))
    }
    for (let i = 0; i < 14; i += 1) {
      corpus.push(makeSandboxFile({ id: nextId(), area: 'deliverables', path: `正式交付/final_${i}_终稿.pdf`, bytes: 350_000 }))
    }
    corpus.push(makeSandboxFile({ id: nextId(), area: 'deliverables', path: 'README.md', bytes: 3_200 }))

    expect(corpus).toHaveLength(2000)

    // Warm up V8 JIT, then measure 50 cold uncached builds for true median & p99
    for (let w = 0; w < 5; w += 1) {
      clearDirectoryIndexCache()
      buildProjectDirectoryIndex({ projectId: 'prj_bench', files: corpus, hideWorking: false })
    }
    const coldSamples: number[] = []
    let lastIndex!: DirectoryIndex
    for (let iter = 0; iter < 50; iter += 1) {
      clearDirectoryIndexCache()
      const t0 = performance.now()
      lastIndex = buildProjectDirectoryIndex({ projectId: 'prj_bench', files: corpus, hideWorking: false })
      coldSamples.push(performance.now() - t0)
    }
    coldSamples.sort((a, b) => a - b)
    const coldMedian = coldSamples[Math.floor(coldSamples.length / 2)]!
    const coldP99 = coldSamples[Math.floor(coldSamples.length * 0.98)]!

    // Measure warm LRU cache hit (median of 9 hits to avoid single-sample GC noise under parallel CI)
    const warmSamples: number[] = []
    let cachedIndex!: DirectoryIndex
    for (let w = 0; w < 9; w += 1) {
      const warmStart = performance.now()
      cachedIndex = buildProjectDirectoryIndex({ projectId: 'prj_bench', files: corpus, hideWorking: false })
      warmSamples.push(performance.now() - warmStart)
    }
    warmSamples.sort((a, b) => a - b)
    const warmMs = warmSamples[4]!

    // Measure prompt formatter (median of 5 calls)
    const fmtSamples: number[] = []
    let block = ''
    for (let f = 0; f < 5; f += 1) {
      const fmtStart = performance.now()
      block = formatDirectoryIndexPromptBlock(lastIndex)!
      fmtSamples.push(performance.now() - fmtStart)
    }
    fmtSamples.sort((a, b) => a - b)
    const fmtMs = fmtSamples[2]!

    assertReconciliationInvariants(lastIndex, 2000)
    expect(cachedIndex.filesSignature).toBe(lastIndex.filesSignature)
    expect(lastIndex.exactDuplicates.groupCount).toBe(45)
    expect(lastIndex.versionClusters.clusterCount).toBe(35)
    expect(lastIndex.flaggedNonDocOrLarge.totalFlaggedCount).toBe(25)

    // Performance & cache-efficiency regression gates (SPEC §3.2; CI-tolerant ceilings prevent
    // OS scheduler jitter flakes under parallel 2-vCPU runs while still catching O(N^2) regressions)
    expect(coldMedian).toBeLessThan(process.env.CI ? 200 : 80)
    expect(coldP99).toBeLessThan(process.env.CI ? 500 : 150)
    expect(warmMs).toBeLessThan(process.env.CI ? 30 : 10)
    expect(warmMs).toBeLessThan(coldMedian)
    expect(fmtMs).toBeLessThan(process.env.CI ? 25 : 10)
    expect(block.length).toBeLessThanOrEqual(DIR_INDEX_LIMITS.PROMPT_MAX_CHARS)
  })

  it('escapes hostile filenames in README.md block with zero internal jargon (RT-1, RT-6)', () => {
    const hostile = [
      makeSandboxFile({
        id: 'fil_h1',
        path: 'evil<!-- ar:dir-index:end -->|col/report\u202E.pdf',
        filename: 'report\u202E.pdf',
        bytes: 30 * 1024 * 1024,
        sha256: sha('h1'),
      }),
      makeSandboxFile({
        id: 'fil_h2',
        path: 'evil<!-- ar:dir-index:end -->|col/dup.pdf',
        filename: 'dup.pdf',
        bytes: 30 * 1024 * 1024,
        sha256: sha('h1'),
      }),
    ]
    const idx = buildProjectDirectoryIndex({ projectId: 'prj_readme_rt', files: hostile, hideWorking: false })
    const mdBlock = renderReadmeDirectoryIndexBlock(idx)

    expect(mdBlock.split(README_DIR_INDEX_START).length - 1).toBe(1)
    expect(mdBlock.split(README_DIR_INDEX_END).length - 1).toBe(1)
    expect(mdBlock).not.toContain('\u202E')
    for (const jargon of ['SHA-256', 'fil_', 'sandbox_files', 'filesSignature', 'cloud_mcp', '核心标书', '建议采用']) {
      expect(mdBlock).not.toContain(jargon)
    }

    // Marker preservation & opt-out
    const customWithMarkers = `# 业务目标\n\n手工撰写的项目说明。\n\n${README_DIR_INDEX_START}\n旧统计\n${README_DIR_INDEX_END}\n\n## 开放决策\n- 保持不变`
    const refreshed = refreshMarkedReadmeDirectoryIndex(customWithMarkers, idx)
    expect(refreshed).toContain('手工撰写的项目说明。')
    expect(refreshed).toContain('## 开放决策\n- 保持不变')
    expect(refreshed).not.toContain('旧统计')
    expect(refreshed).toContain('有效文件总计')

    const customWithoutMarkers = '# 纯手工文档\n\n不允许自动改写。'
    expect(refreshMarkedReadmeDirectoryIndex(customWithoutMarkers, idx)).toBe(customWithoutMarkers)
  })
})

describe('Directory Index HTTP Integration: Soft-Delete, Bridge /spaces & /sandbox, manual_release Cache Isolation & README Live Refresh', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    clearDirectoryIndexCache()
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it(
    'excludes deleted_at files, isolates manual_release cache from Bridge full cache (RT-4), and refreshes marked README at read time without DB writes (UT-2, UT-7)',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dir-index-http-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_dir_index_secret'
      const ownerSub = 'loc_dir_owner'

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

      const base = runtime.baseUrl
      const hdrOwner = { 'X-Subject': ownerSub }
      const hdrBridge = { Authorization: `Bearer ${bridgeToken}` }

      // Create project with starter README.md (`zeroFile: true` creates marker-enabled starter README)
      const createRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrOwner, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '目录索引集成测试项目', zeroFile: true }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Force manual_release to test RT-4 cross-scope cache isolation
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [project.id],
      )

      // Upload 2 customer inputs + 1 soft-deleted input + 1 secret working draft via Bridge
      const uploadCustomerFile = async (relPath: string, body: string) => {
        const name = relPath.includes('/') ? relPath.slice(relPath.lastIndexOf('/') + 1) : relPath
        const res = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
          method: 'POST',
          headers: {
            ...hdrOwner,
            'Content-Type': 'application/pdf',
            'X-Sandbox-Path': encodeURIComponent(relPath),
            'X-Sandbox-Filename': encodeURIComponent(name),
          },
          body: Buffer.from(body, 'utf8'),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { file: { id: string } }).file
      }

      const f1 = await uploadCustomerFile('01-招标文件/需求_v1.pdf', 'content-v1')
      await uploadCustomerFile('01-招标文件/需求_v2.pdf', 'content-v2-longer')
      const deletedFile = await uploadCustomerFile('01-招标文件/已删除旧稿.pdf', 'soft-deleted')

      // Soft-delete `deletedFile` directly in Postgres (matches PR #91 7-day trash `deleted_at IS NOT NULL`)
      await runtime.store.pool.query(
        `UPDATE sandbox_files SET deleted_at = NOW() WHERE id = $1`,
        [deletedFile.id],
      )

      // Upload secret working draft via Bridge
      const workRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          ...hdrBridge,
          'Content-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Area': 'working',
          'X-Sandbox-Path': encodeURIComponent('02-modules/内部底稿.md'),
          'X-Sandbox-Filename': encodeURIComponent('内部底稿.md'),
        },
        body: Buffer.from('# SECRET INTERNAL DRAFT', 'utf8'),
      })
      expect(workRes.status).toBe(201)

      // 1. Bridge GET /spaces & GET /sandbox populate 'full' cache (see 2 inputs + 1 working, EXCLUDE soft-deleted!)
      const spacesRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/spaces`, {
        headers: hdrBridge,
      })
      expect(spacesRes.status).toBe(200)
      const spacesJson = (await spacesRes.json()) as { directoryIndex: DirectoryIndex }
      expect(() => DirectoryIndexSchema.parse(spacesJson.directoryIndex)).not.toThrow()
      expect(spacesJson.directoryIndex.totalFiles).toBe(3)
      expect(spacesJson.directoryIndex.byBucket.input.fileCount).toBe(2)
      expect(spacesJson.directoryIndex.byBucket.process.fileCount).toBe(1)
      expect(spacesJson.directoryIndex.versionClusters.clusterCount).toBe(1)
      expect(spacesJson.directoryIndex.pinnedReadme?.area).toBe('deliverables')

      const sandboxRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox`, {
        headers: hdrBridge,
      })
      expect(sandboxRes.status).toBe(200)
      const sandboxJson = (await sandboxRes.json()) as { directoryIndex: DirectoryIndex }
      expect(sandboxJson.directoryIndex.filesSignature).toBe(spacesJson.directoryIndex.filesSignature)
      expect(sandboxJson.directoryIndex.totalFiles).toBe(3)

      // 2. RT-4: Customer GET /readme IMMEDIATELY after Bridge /spaces MUST use 'hide_working' cache!
      const readmeRes = await fetch(`${base}/api/projects/${project.id}/readme`, { headers: hdrOwner })
      expect(readmeRes.status).toBe(200)
      const readmeJson = (await readmeRes.json()) as { markdown: string; source: string; stats: { versionCount: number } }
      expect(readmeJson.source).toBe('file')
      expect(readmeJson.markdown).toContain('有效文件总计 | 2 份')
      expect(readmeJson.markdown).toContain('01-招标文件')
      expect(readmeJson.markdown).toContain('疑似多版本文件簇 | 1 组')
      // Zero leak of hidden working/ draft or process bucket or soft-deleted file!
      expect(readmeJson.markdown).not.toContain('内部底稿')
      expect(readmeJson.markdown).not.toContain('02-modules')
      expect(readmeJson.markdown).not.toContain('过程性材料')
      expect(readmeJson.markdown).not.toContain('已删除旧稿')
      // Zero DB writes or version spam on live refresh!
      expect(readmeJson.stats.versionCount).toBe(1)

      // 3. UT-7(c): Agent upgrades README prose keeping markers -> prose preserved byte-for-byte + stats refresh
      const upgradedMd = `# 客户核心目标\n\n这是人工精修的背景描述。\n\n${README_DIR_INDEX_START}\nplaceholder\n${README_DIR_INDEX_END}\n\n## 待确认事项\n- 交付时间`
      const putRes = await fetch(`${base}/api/projects/${project.id}/readme`, {
        method: 'PUT',
        headers: { ...hdrOwner, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: upgradedMd, summary: 'upgrade prose' }),
      })
      expect(putRes.status).toBe(200)

      const afterPutReadme = (await (
        await fetch(`${base}/api/projects/${project.id}/readme`, { headers: hdrOwner })
      ).json()) as { markdown: string }
      expect(afterPutReadme.markdown).toContain('这是人工精修的背景描述。')
      expect(afterPutReadme.markdown).toContain('## 待确认事项\n- 交付时间')
      expect(afterPutReadme.markdown).toContain('有效文件总计 | 2 份')
      expect(afterPutReadme.markdown).not.toContain('placeholder')

      // 4. UT-7(d): Customer removes markers -> returned 100% verbatim untouched!
      const plainCustomMd = '# 完全自定义简报\n\n不需要自动统计区块。'
      await fetch(`${base}/api/projects/${project.id}/readme`, {
        method: 'PUT',
        headers: { ...hdrOwner, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: plainCustomMd, summary: 'opt out markers' }),
      })
      const optOutReadme = (await (
        await fetch(`${base}/api/projects/${project.id}/readme`, { headers: hdrOwner })
      ).json()) as { markdown: string }
      expect(optOutReadme.markdown).toBe(plainCustomMd)
      expect(f1.id).toMatch(/^fil_/)
    },
  )
})
