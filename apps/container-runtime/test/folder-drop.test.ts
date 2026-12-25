import { describe, expect, it } from 'vitest'
import { SafeRelativePathSchema } from '@agentrouter-top/container-protocol'
import {
  DEFAULT_GIANT_FILE_CONCURRENCY,
  DEFAULT_GIANT_FILE_THRESHOLD_BYTES,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  DEFAULT_MAX_FILE_BYTES,
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  computeFileSha256,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
  findResumableDropProject,
  formatUploadCompletionSummary,
  formatUploadFailureSummary,
  formatUploadProgressText,
  isJunkPath,
  isRetryableUploadError,
  normalizeRelativePath,
  normalizeUploadErrorMessage,
  partitionUploadBatches,
  selectResumableDropProjectCandidates,
  uploadFilesInBatches,
// @ts-expect-error Untyped browser ESM module tested in Node
} from '../web/modules/folder-drop.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { attachGlobalSpaceDropController } from '../web/modules/workspace-canvas.js'

interface PreparedFile extends File {
  uploadName?: string
  uploadRelativePath?: string
  relativePath?: string
  displayPath?: string
}

interface MockFileEntry {
  isFile: true
  isDirectory: false
  name: string
  file: (ok: (f: File) => void, err?: (e: Error) => void) => void
}

interface MockDirEntry {
  isFile: false
  isDirectory: true
  name: string
  createReader: () => {
    readEntries: (ok: (entries: MockFsEntry[]) => void, err?: (e: Error) => void) => void
  }
}

type MockFsEntry = MockFileEntry | MockDirEntry

function mockFile(name: string, content = 'hello', type = 'text/plain', lastModified = 1700000000000): File {
  return new File([content], name, { type, lastModified })
}

function makeFileEntry(name: string, content = 'content', type = 'application/octet-stream'): MockFileEntry {
  return {
    isFile: true,
    isDirectory: false,
    name,
    file: (ok) => {
      queueMicrotask(() => ok(mockFile(name, content, type)))
    },
  }
}

function makeDirEntry(name: string, children: MockFsEntry[], pageSize = 100): MockDirEntry {
  return {
    isFile: false,
    isDirectory: true,
    name,
    createReader: () => {
      let offset = 0
      return {
        readEntries: (ok) => {
          queueMicrotask(() => {
            if (offset >= children.length) {
              ok([])
              return
            }
            const slice = children.slice(offset, offset + pageSize)
            offset += slice.length
            ok(slice)
          })
        },
      }
    },
  }
}

function makeEntryDataTransfer(entries: MockFsEntry[], useStandardGetAsEntry = false) {
  return {
    types: ['Files'],
    files: entries.map((e) => mockFile(e.name, e.isDirectory ? '' : 'stub', '')),
    items: entries.map((entry) => ({
      kind: 'file',
      ...(useStandardGetAsEntry
        ? { getAsEntry: () => entry }
        : { webkitGetAsEntry: () => entry }),
      getAsFile: () => (entry.isDirectory ? mockFile(entry.name, '', '') : mockFile(entry.name, 'stub')),
    })),
  }
}

describe('folder-drop helper (recursive traversal, junk filtering, disambiguation, batch upload)', () => {
  it('recursively traverses 3-level nested folders and preserves SafeRelativePath-compliant paths', async () => {
    const tree = makeDirEntry('2026招标资料包', [
      makeFileEntry('招标公告.pdf', 'notice', 'application/pdf'),
      makeDirEntry('第一层-技术部分', [
        makeFileEntry('评分标准.docx', 'criteria'),
        makeDirEntry('第二层-图纸与清单', [
          makeFileEntry('设备清单.xlsx', 'bom'),
          makeDirEntry('第三层-补充附件', [
            makeFileEntry('现场照片.png', 'pngbytes', 'image/png'),
          ]),
        ]),
      ]),
    ])

    const result = await extractFilesFromDataTransfer(makeEntryDataTransfer([tree]))

    expect(result.truncated).toBe(false)
    expect(result.depthTruncated).toBe(false)
    expect(result.folderCount).toBe(4)
    expect(result.warnings).toEqual([])
    expect(result.files).toHaveLength(4)

    const files = result.files as PreparedFile[]
    const paths = files.map((f: PreparedFile) => f.relativePath).sort()
    expect(paths).toEqual(
      [
        '2026招标资料包/招标公告.pdf',
        '2026招标资料包/第一层-技术部分/评分标准.docx',
        '2026招标资料包/第一层-技术部分/第二层-图纸与清单/第三层-补充附件/现场照片.png',
        '2026招标资料包/第一层-技术部分/第二层-图纸与清单/设备清单.xlsx',
      ].sort(),
    )

    for (const f of files) {
      expect(SafeRelativePathSchema.safeParse(f.uploadRelativePath).success).toBe(true)
    }
  })

  it('supports standard getAsEntry fallback when webkitGetAsEntry is absent', async () => {
    const dir = makeDirEntry('标准接口目录', [makeFileEntry('清单.xlsx', 'sheet')])
    const result = await extractFilesFromDataTransfer(makeEntryDataTransfer([dir], true))
    const files = result.files as PreparedFile[]
    expect(files).toHaveLength(1)
    expect(files[0]?.name).toBe('清单.xlsx')
    expect(files[0]?.relativePath).toBe('标准接口目录/清单.xlsx')
  })

  it('loops readEntries() until empty array to capture >100 entries in a single folder (Chrome pagination)', async () => {
    const children: MockFsEntry[] = []
    for (let i = 1; i <= 145; i += 1) {
      children.push(makeFileEntry(`file-${String(i).padStart(3, '0')}.pdf`, `payload-${i}`, 'application/pdf'))
    }
    const bigDir = makeDirEntry('大型标书文件夹', children, 100)
    const result = await extractFilesFromDataTransfer(makeEntryDataTransfer([bigDir]))
    const files = result.files as PreparedFile[]

    expect(files).toHaveLength(145)
    expect(result.truncated).toBe(false)
    expect(files[0]?.name).toBe('file-001.pdf')
    expect(files[144]?.name).toBe('file-145.pdf')
  })

  it('filters OS, Office, AppleDouble, .git and __MACOSX junk files cleanly without wasting file cap', async () => {
    const messyDir = makeDirEntry('客户压缩包解压', [
      makeFileEntry('.DS_Store', 'junk'),
      makeFileEntry('Thumbs.db', 'junk'),
      makeFileEntry('desktop.ini', 'junk'),
      makeFileEntry('~$预算表.xlsx', 'office-lock'),
      makeFileEntry('.__hidden_meta', 'apple-double-2'),
      makeFileEntry('._报价单.pdf', 'apple-double-1'),
      makeDirEntry('.git', [makeFileEntry('config', 'gitcfg'), makeFileEntry('HEAD', 'ref')]),
      makeDirEntry('__MACOSX', [makeFileEntry('招标文件.pdf', 'mac-fork')]),
      makeFileEntry('正式招标文件.pdf', 'real-pdf', 'application/pdf'),
      makeDirEntry('附件', [
        makeFileEntry('.DS_Store', 'junk2'),
        makeFileEntry('~$技术方案.docx', 'lock2'),
        makeFileEntry('技术方案.docx', 'real-docx'),
      ]),
    ])

    const result = await extractFilesFromDataTransfer(makeEntryDataTransfer([messyDir]))
    const files = result.files as PreparedFile[]
    expect(files.map((f: PreparedFile) => f.name).sort()).toEqual(['技术方案.docx', '正式招标文件.pdf'])
    expect(result.skippedJunkCount).toBe(10)

    expect(isJunkPath('foo/.git/objects/aa/bb')).toBe(true)
    expect(isJunkPath('__MACOSX/bar/doc.pdf')).toBe(true)
    expect(isJunkPath('sub/~$draft.docx')).toBe(true)
    expect(isJunkPath('sub/.__resource')).toBe(true)
    expect(isJunkPath('sub/Thumbs.db')).toBe(true)
    expect(isJunkPath('sub/desktop.ini')).toBe(true)
    expect(isJunkPath('sub/正常文件.docx')).toBe(false)
  })

  it('disambiguates duplicate basenames across subfolders without overwriting or path-traversal failures', async () => {
    const root = makeDirEntry('总包资料', [
      makeDirEntry('商务部分', [makeFileEntry('报价.xlsx', 'biz')]),
      makeDirEntry('技术部分', [makeFileEntry('报价.xlsx', 'tech')]),
      makeDirEntry('甲标段', [makeDirEntry('明细', [makeFileEntry('清单.xlsx', 'a')])]),
      makeDirEntry('乙标段', [makeDirEntry('明细', [makeFileEntry('清单.xlsx', 'b')])]),
      makeFileEntry('唯一总说明.pdf', 'unique'),
    ])

    const result = await extractFilesFromDataTransfer(makeEntryDataTransfer([root]))
    const files = result.files as PreparedFile[]
    const names = files.map((f: PreparedFile) => f.name).sort()
    expect(names).toEqual(
      [
        '商务部分__报价.xlsx',
        '唯一总说明.pdf',
        '技术部分__报价.xlsx',
        '乙标段__明细__清单.xlsx',
        '甲标段__明细__清单.xlsx',
      ].sort(),
    )

    for (const f of files) {
      expect(SafeRelativePathSchema.safeParse(f.uploadRelativePath).success).toBe(true)
    }

    const dangerous = normalizeRelativePath(`${'../../etc\\..\\..\\C:\\超长目录/'.repeat(12)}报告.pdf`)
    expect(SafeRelativePathSchema.safeParse(dangerous).success).toBe(true)
    expect(dangerous.length).toBeLessThanOrEqual(256)
    expect(dangerous.endsWith('.pdf')).toBe(true)
  })

  it('extracts all 500 files across nested folders without 200-file truncation, fires onProgress, and supports unlimited maxFiles', async () => {
    expect(DEFAULT_MAX_FILES).toBe(10_000)
    expect(DEFAULT_MAX_DEPTH).toBe(24)
    expect(DEFAULT_MAX_FILE_BYTES).toBe(104_857_600)
    expect(DEFAULT_MAX_PROJECT_STORAGE_BYTES).toBe(20 * 1024 * 1024 * 1024)

    // 10 nested folders x 50 files = 500 files + 2 junk files
    const subdirs: MockFsEntry[] = Array.from({ length: 10 }, (_, d) =>
      makeDirEntry(`分册-${String(d + 1).padStart(2, '0')}`, [
        ...Array.from({ length: 50 }, (_, i) =>
          makeFileEntry(`doc-${String(d * 50 + i + 1).padStart(3, '0')}.pdf`, 'x', 'application/pdf'),
        ),
        ...(d === 0 ? [makeFileEntry('.DS_Store', 'junk'), makeFileEntry('~$temp.docx', 'junk')] : []),
      ]),
    )
    const root = makeDirEntry('超大投标资料库', subdirs)
    const progressEvents: Array<{ foundCount: number; skippedJunkCount: number }> = []

    const bigRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([root]), {
      onProgress: (info: { foundCount: number; skippedJunkCount: number }) => {
        progressEvents.push(info)
      },
    })

    expect(bigRes.files).toHaveLength(500)
    expect(bigRes.truncated).toBe(false)
    expect(bigRes.skippedJunkCount).toBe(2)
    expect(bigRes.warnings).toEqual([])
    expect(progressEvents.length).toBeGreaterThanOrEqual(1)
    expect(progressEvents[progressEvents.length - 1]?.foundCount).toBe(500)
    expect(progressEvents[progressEvents.length - 1]?.skippedJunkCount).toBe(2)

    // Explicit maxFiles: 0 or Infinity means unlimited; explicit numeric cap still enforces cleanly
    const unlimitedRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([root]), { maxFiles: 0 })
    expect(unlimitedRes.files).toHaveLength(500)
    expect(unlimitedRes.truncated).toBe(false)
    expect(unlimitedRes.maxFiles).toBe(Infinity)

    const cappedRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([root]), { maxFiles: 120 })
    const cappedWarnings = cappedRes.warnings as string[]
    expect(cappedRes.files).toHaveLength(120)
    expect(cappedRes.truncated).toBe(true)
    expect(cappedWarnings.some((w: string) => w.includes('120'))).toBe(true)

    // Depth guard now defaults to 24
    let deepNode: MockFsEntry = makeFileEntry('too-deep.txt', 'deep')
    for (let d = 26; d >= 1; d -= 1) {
      deepNode = makeDirEntry(`L${d}`, [deepNode, makeFileEntry(`at-L${d}.txt`, `lvl-${d}`)])
    }
    const deepRoot = makeDirEntry('L0', [deepNode])
    const deepRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([deepRoot]))
    const deepFiles = deepRes.files as PreparedFile[]
    const deepWarnings = deepRes.warnings as string[]
    expect(deepRes.depthTruncated).toBe(true)
    expect(deepWarnings.some((w: string) => w.includes('24'))).toBe(true)
    expect(deepFiles.some((f: PreparedFile) => f.name === 'too-deep.txt')).toBe(false)
    expect(deepFiles.some((f: PreparedFile) => f.name === 'at-L24.txt')).toBe(true)
  })

  it('gracefully falls back to dataTransfer.files when webkitGetAsEntry is absent and strips 0-byte directory stubs', async () => {
    const syntheticDt = {
      types: ['Files'],
      files: [mockFile('招标需求.pdf', 'pdfdata', 'application/pdf'), mockFile('.DS_Store', 'junk', '')],
    }
    const res1 = await extractFilesFromDataTransfer(syntheticDt)
    expect((res1.files as PreparedFile[]).map((f: PreparedFile) => f.name)).toEqual(['招标需求.pdf'])
    expect(res1.skippedJunkCount).toBe(1)

    const dirStub = mockFile('招标文件夹', '', '')
    const emptyTxt = mockFile('空白说明.txt', '', '')
    const realPdf = mockFile('说明.pdf', 'abc', 'application/pdf')
    const noEntryItemsDt = {
      types: ['Files'],
      files: [dirStub, emptyTxt, realPdf],
      items: [dirStub, emptyTxt, realPdf].map((f) => ({
        kind: 'file',
        getAsFile: () => f,
      })),
    }
    const res2 = await extractFilesFromDataTransfer(noEntryItemsDt)
    expect((res2.files as PreparedFile[]).map((f: PreparedFile) => f.name)).toEqual(['空白说明.txt', '说明.pdf'])
  })

  it('extracts, filters junk, and disambiguates files from <input webkitdirectory> FileList', () => {
    const mkWebkitFile = (relPath: string, name: string, content = 'body') => {
      const f = mockFile(name, content)
      Object.defineProperty(f, 'webkitRelativePath', { value: relPath, configurable: true })
      return f
    }

    const inputList = [
      mkWebkitFile('项目包/.DS_Store', '.DS_Store'),
      mkWebkitFile('项目包/__MACOSX/报价.xlsx', '报价.xlsx'),
      mkWebkitFile('项目包/商务/~$报价.xlsx', '~$报价.xlsx'),
      mkWebkitFile('项目包/商务/报价.xlsx', '报价.xlsx', 'biz-xlsx'),
      mkWebkitFile('项目包/技术/报价.xlsx', '报价.xlsx', 'tech-xlsx'),
      mkWebkitFile('项目包/资质.pdf', '资质.pdf', 'cert-pdf'),
    ]

    const result = extractFilesFromInputFileList(inputList)
    const files = result.files as PreparedFile[]
    expect(result.skippedJunkCount).toBe(3)
    expect(result.folderCount).toBe(1)
    expect(files.map((f: PreparedFile) => f.name)).toEqual(['商务__报价.xlsx', '技术__报价.xlsx', '资质.pdf'])
    expect(files[0]?.uploadRelativePath).toBe('项目包/商务/报价.xlsx')
  })

  it('chunks large uploads into size- and count-bounded batches with live progress and resilient partial failure summary', async () => {
    const files = Array.from({ length: 25 }, (_, i) => mockFile(`doc-${i + 1}.txt`, 'a'.repeat(1024)))
    const batches = partitionUploadBatches(files, {
      batchSize: 8,
      maxBatchBytes: 40 * 1024 * 1024,
    }) as Array<Array<{ file: File; index: number }>>
    expect(batches.map((b) => b.length)).toEqual([8, 8, 8, 1])

    const bigSizedMocks = [1, 2, 3].map((i) => ({ name: `big-${i}.pdf`, size: 15 * 1024 * 1024 }))
    const sizeBatches = partitionUploadBatches(bigSizedMocks, {
      batchSize: 8,
      maxBatchBytes: 25 * 1024 * 1024,
    }) as Array<Array<{ file: { name: string; size: number }; index: number }>>
    expect(sizeBatches.map((b) => b.length)).toEqual([1, 1, 1])

    const mixedFiles: Array<{ name: string; size: number }> = [
      ...Array.from({ length: 18 }, (_, i) => ({ name: `ok-${i + 1}.pdf`, size: 2048 })),
      { name: '超大录像.mp4', size: 60 * 1024 * 1024 },
      { name: '损坏附件.zip', size: 4096 },
    ]
    const progressMarks: Array<{ completed: number; total: number }> = []
    let maxInFlight = 0
    let currentInFlight = 0

    const res = await uploadFilesInBatches(
      mixedFiles,
      async (file: { name: string; size: number }) => {
        currentInFlight += 1
        if (currentInFlight > maxInFlight) maxInFlight = currentInFlight
        await new Promise((r) => setTimeout(r, 4))
        currentInFlight -= 1
        if (file.name === '损坏附件.zip') {
          const err = new Error('不支持的文件格式') as Error & { status?: number }
          err.status = 400
          throw err
        }
        return { file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        batchSize: 8,
        concurrency: 3,
        maxFileBytes: 50 * 1024 * 1024,
        onProgress: ({ completed, total }: { completed: number; total: number }) =>
          progressMarks.push({ completed, total }),
      },
    )

    // 8 + 8 + 2 (before 60MB file) + 1 (60MB isolated) + 1 (after 60MB) = 5 size/count-bounded batches
    expect(res.batches).toBe(5)
    expect(maxInFlight).toBeLessThanOrEqual(3)
    expect(res.uploaded).toHaveLength(18)
    expect(res.errors).toHaveLength(2)
    expect(progressMarks).toHaveLength(20)
    expect(progressMarks[progressMarks.length - 1]).toEqual({ completed: 20, total: 20 })
    expect(res.summary).toContain('已成功上传 18 / 20 份资料')
    expect(res.summary).toContain('超大录像.mp4')
    expect(res.summary).toContain('50 MB')
    expect(res.summary).toContain('损坏附件.zip')
    expect(formatUploadFailureSummary([], res.errors)).toContain('上传失败（2 份资料未能上传）')
  })

  it('retries transient 503 and network errors cleanly, never retries 413/4xx, runs 30 MB files at 4-way concurrency, and caps >100 MB giants at 2-way concurrency', async () => {
    expect(DEFAULT_GIANT_FILE_THRESHOLD_BYTES).toBe(100 * 1024 * 1024)
    expect(DEFAULT_GIANT_FILE_CONCURRENCY).toBe(2)
    expect(isRetryableUploadError({ status: 408 })).toBe(true)
    expect(isRetryableUploadError({ status: 429 })).toBe(true)
    expect(isRetryableUploadError({ status: 502 })).toBe(true)
    expect(isRetryableUploadError({ status: 503 })).toBe(true)
    expect(isRetryableUploadError({ status: 504 })).toBe(true)
    expect(isRetryableUploadError(new TypeError('Failed to fetch'))).toBe(true)
    expect(isRetryableUploadError({ status: 400 })).toBe(false)
    expect(isRetryableUploadError({ status: 401 })).toBe(false)
    expect(isRetryableUploadError({ status: 403 })).toBe(false)
    expect(isRetryableUploadError({ status: 413 })).toBe(false)
    expect(isRetryableUploadError({ status: 413, code: 'project_storage_quota_exceeded' })).toBe(false)
    expect(
      normalizeUploadErrorMessage({
        status: 413,
        code: 'project_storage_quota_exceeded',
        message: '项目存储空间已达到上限（20 GB）',
      }),
    ).toContain('20 GB')

    const attempts = new Map<string, number>()
    const sleepDelays: number[] = []
    const richProgress: Array<{
      completed: number
      total: number
      percent: number
      uploadedCount: number
      failedCount: number
    }> = []

    const testFiles = [
      { name: 'flaky-503.pdf', size: 1024 },
      { name: 'flaky-net.pdf', size: 2048 },
      { name: 'server-413.pdf', size: 4096 },
      { name: 'exact-100mb.zip', size: 100 * 1024 * 1024 },
    ]

    const res = await uploadFilesInBatches(
      testFiles,
      async (file: { name: string; size: number }) => {
        const count = (attempts.get(file.name) ?? 0) + 1
        attempts.set(file.name, count)
        if (file.name === 'flaky-503.pdf' && count === 1) {
          const err = new Error('Service Unavailable') as Error & { status?: number }
          err.status = 503
          throw err
        }
        if (file.name === 'flaky-net.pdf' && count <= 2) {
          throw new TypeError('Failed to fetch')
        }
        if (file.name === 'server-413.pdf') {
          const err = new Error('Payload Too Large') as Error & { status?: number }
          err.status = 413
          throw err
        }
        return { file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        maxFileBytes: 104_857_600,
        sleepFn: async (ms: number) => {
          sleepDelays.push(ms)
        },
        onProgress: (p: {
          completed: number
          total: number
          percent: number
          uploadedCount: number
          failedCount: number
        }) => {
          richProgress.push({
            completed: p.completed,
            total: p.total,
            percent: p.percent,
            uploadedCount: p.uploadedCount,
            failedCount: p.failedCount,
          })
        },
      },
    )

    expect(attempts.get('flaky-503.pdf')).toBe(2)
    expect(attempts.get('flaky-net.pdf')).toBe(3)
    expect(attempts.get('server-413.pdf')).toBe(1) // NEVER retried
    expect(attempts.get('exact-100mb.zip')).toBe(1) // 100 MB accepted cleanly
    expect(sleepDelays).toContain(600)
    expect(sleepDelays).toContain(1800)
    expect(res.uploaded.map((u: { filename: string }) => u.filename)).toEqual([
      'flaky-503.pdf',
      'flaky-net.pdf',
      'exact-100mb.zip',
    ])
    expect(res.errors).toHaveLength(1)
    expect(res.errors[0]?.file.name).toBe('server-413.pdf')
    expect(res.summary).toContain('已成功上传 3 / 4 份资料')
    expect(richProgress[richProgress.length - 1]).toEqual({
      completed: 4,
      total: 4,
      percent: 100,
      uploadedCount: 3,
      failedCount: 1,
    })

    // Streaming backend unlocks 4-way concurrency for >20 MB..<=100 MB files (no longer serialized to 1!)
    let mediumInFlight = 0
    let maxMediumInFlight = 0
    const mediumLargeFiles = [1, 2, 3, 4].map((i) => ({ name: `video-${i}.mp4`, size: 30 * 1024 * 1024 }))
    const mediumRes = await uploadFilesInBatches(
      mediumLargeFiles,
      async (file: { name: string; size: number }) => {
        mediumInFlight += 1
        if (mediumInFlight > maxMediumInFlight) maxMediumInFlight = mediumInFlight
        await new Promise((r) => setTimeout(r, 12))
        mediumInFlight -= 1
        return { file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        batchSize: 8,
        concurrency: 4,
        maxFileBytes: 209_715_200,
      },
    )
    expect(mediumRes.uploaded).toHaveLength(4)
    expect(maxMediumInFlight).toBe(4)

    // Anti-OOM safeguard for 1Gi pod: giant >100 MB files clamp cleanly to concurrency = 2
    let giantInFlight = 0
    let maxGiantInFlight = 0
    const giantFiles = [1, 2, 3, 4].map((i) => ({ name: `archive-${i}.zip`, size: 120 * 1024 * 1024 }))
    const giantRes = await uploadFilesInBatches(
      giantFiles,
      async (file: { name: string; size: number }) => {
        giantInFlight += 1
        if (giantInFlight > maxGiantInFlight) maxGiantInFlight = giantInFlight
        await new Promise((r) => setTimeout(r, 12))
        giantInFlight -= 1
        return { file: { id: `fil_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        batchSize: 8,
        concurrency: 4,
        maxFileBytes: 209_715_200,
      },
    )
    expect(giantRes.uploaded).toHaveLength(4)
    expect(maxGiantInFlight).toBe(2)
  })

  it('performs Pass 1 instant resume skip (chunked <=500), Pass 2 bounded SHA-256 in-batch & server dedup, >64MB hash skip, and graceful no-subtle fallback', async () => {
    // 1. Pass 1: 520 files -> chunked into [500, 20]; 356 already exist -> 0 re-uploads for those 356
    const resumeFiles = Array.from({ length: 520 }, (_, i) => ({
      name: `file-${String(i + 1).padStart(4, '0')}.pdf`,
      relativePath: `pkg/file-${String(i + 1).padStart(4, '0')}.pdf`,
      size: 2048 + i,
    }))
    const checkBatchSizes: number[] = []
    const uploadedNames: string[] = []
    const progressTexts: string[] = []

    const resumeRes = await uploadFilesInBatches(
      resumeFiles,
      async (file: { name: string; size: number }) => {
        uploadedNames.push(file.name)
        return { file: { id: `fil_new_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        concurrency: 4,
        instantCheckFn: async (items: Array<{ clientKey: string; filename: string; bytes: number }>) => {
          checkBatchSizes.push(items.length)
          return {
            results: items.map((item) => {
              const idx = Number(item.clientKey)
              if (idx < 356) {
                return {
                  clientKey: item.clientKey,
                  status: 'already_exists',
                  file: { id: `fil_exist_${idx}`, filename: item.filename, bytes: item.bytes },
                }
              }
              return { clientKey: item.clientKey, status: 'upload_required' }
            }),
          }
        },
        onProgress: (p: unknown) => {
          progressTexts.push(formatUploadProgressText(p))
        },
      },
    )

    expect(checkBatchSizes).toEqual([500, 20])
    expect(resumeRes.skippedExistingCount).toBe(356)
    expect(resumeRes.instantDedupedCount).toBe(0)
    expect(resumeRes.uploadedNewCount).toBe(164)
    expect(resumeRes.uploaded).toHaveLength(520)
    expect(uploadedNames).toHaveLength(164)
    expect(progressTexts.some((t) => t.includes('已秒跳过 356 份已传文件') && t.includes('正在上传剩余 164 份'))).toBe(true)
    expect(formatUploadCompletionSummary(resumeRes, { resumed: true })).toContain('已秒跳过 356 份')
    expect(formatUploadCompletionSummary(resumeRes, { resumed: true })).toContain('新上传 164 份')

    // 2. Pass 2: In-batch duplicate SHA-256 uploads ONCE and instant-dedups the second copy!
    const dupContent = 'DUPLICATE_ARCHIVE_PAYLOAD_'.repeat(128) // ~3.3 KB
    const dupA = mockFile('dirA__deerflow.zip', dupContent, 'application/zip')
    Object.defineProperty(dupA, 'uploadRelativePath', { value: 'pkg/dirA/deerflow.zip', configurable: true })
    const dupB = mockFile('dirB__deerflow.zip', dupContent, 'application/zip')
    Object.defineProperty(dupB, 'uploadRelativePath', { value: 'pkg/dirB/deerflow.zip', configurable: true })

    // Also include a >64 MB mock file whose arrayBuffer() MUST NOT be called (browser RAM protection)
    let hugeArrayBufferCalled = false
    const hugeMock = {
      name: 'giant-70mb.bin',
      size: 70 * 1024 * 1024,
      arrayBuffer: async () => {
        hugeArrayBufferCalled = true
        return new ArrayBuffer(0)
      },
    }

    const serverFilesBySha = new Map<string, { id: string; filename: string; bytes: number; sha256: string }>()
    const streamedUploads: string[] = []
    const dedupRes = await uploadFilesInBatches(
      [dupA, dupB, hugeMock],
      async (file: { name: string; size: number }, ctx: { sha256?: string }) => {
        streamedUploads.push(file.name)
        const stored = {
          id: `fil_up_${streamedUploads.length}`,
          filename: file.name,
          bytes: file.size,
          sha256: ctx?.sha256 || '',
        }
        if (ctx?.sha256) {
          serverFilesBySha.set(`${ctx.sha256}:${file.size}`, stored)
        }
        return { file: stored }
      },
      {
        hashMinBytes: 1024, // lower threshold in unit test to avoid allocating 2MB test buffers
        hashMaxBytes: 64 * 1024 * 1024,
        maxFileBytes: 104_857_600,
        instantCheckFn: async (
          items: Array<{ clientKey: string; filename: string; bytes: number; sha256?: string }>,
        ) => ({
          results: items.map((item) => {
            if (item.sha256 && serverFilesBySha.has(`${item.sha256}:${item.bytes}`)) {
              return {
                clientKey: item.clientKey,
                status: 'instant_deduped',
                file: {
                  id: `fil_dedup_${item.clientKey}`,
                  filename: item.filename,
                  bytes: item.bytes,
                  sha256: item.sha256,
                },
              }
            }
            return { clientKey: item.clientKey, status: 'upload_required' }
          }),
        }),
      },
    )

    expect(hugeArrayBufferCalled).toBe(false)
    expect(streamedUploads).toEqual(['dirA__deerflow.zip', 'giant-70mb.bin'])
    expect(dedupRes.uploaded).toHaveLength(3)
    expect(dedupRes.uploadedNewCount).toBe(2)
    expect(dedupRes.instantDedupedCount).toBe(1)
    expect(dedupRes.skippedExistingCount).toBe(0)
    expect(dedupRes.completionSummary).toContain('秒传复用 1 份')

    // 3. Graceful fallback when crypto.subtle is unavailable (insecure HTTP context)
    expect(await computeFileSha256(dupA, null)).toBeNull()
    const noSubtleUploads: string[] = []
    const noSubtleRes = await uploadFilesInBatches(
      [dupA, dupB],
      async (file: { name: string; size: number }) => {
        noSubtleUploads.push(file.name)
        return { file: { id: `fil_fb_${file.name}`, filename: file.name, bytes: file.size } }
      },
      {
        hashMinBytes: 1024,
        cryptoSubtle: null,
        instantCheckFn: async (items: Array<{ clientKey: string }>) => ({
          results: items.map((item) => ({ clientKey: item.clientKey, status: 'upload_required' })),
        }),
      },
    )
    expect(noSubtleRes.errors).toHaveLength(0)
    expect(noSubtleUploads).toEqual(['dirA__deerflow.zip', 'dirB__deerflow.zip'])
  })

  it('selects returning-user resumable drop project cleanly within 48h window (recipe-agnostic)', async () => {
    const now = Date.parse('2026-12-25T12:00:00Z')
    const projects = [
      // Too old (>48h)
      {
        id: 'prj_old',
        title: '三天前项目',
        status: 'open',
        deliveryReleaseMode: 'manual_release',
        updatedAt: '2026-12-22T10:00:00Z',
        createdAt: '2026-12-22T10:00:00Z',
      },
      // Auto mode (excluded by default requireManualRelease=true)
      {
        id: 'prj_auto',
        title: '自动交付项目',
        status: 'open',
        deliveryReleaseMode: 'auto',
        updatedAt: '2026-12-25T11:30:00Z',
        createdAt: '2026-12-25T11:30:00Z',
      },
      // Completed (excluded)
      {
        id: 'prj_done',
        title: '已完成项目',
        status: 'completed',
        deliveryReleaseMode: 'manual_release',
        updatedAt: '2026-12-25T11:40:00Z',
        createdAt: '2026-12-25T11:40:00Z',
      },
      // Most recent open manual_release, but 0 files -> skipped in favor of next with >=1 file
      {
        id: 'prj_empty',
        title: '空白项目',
        status: 'open',
        deliveryReleaseMode: 'manual_release',
        updatedAt: '2026-12-25T11:50:00Z',
        createdAt: '2026-12-25T11:50:00Z',
      },
      // Recent open manual_release with 356 uploaded input files (any recipe!)
      {
        id: 'prj_pilot_resume',
        title: '政企投标资料包',
        status: 'open',
        deliveryReleaseMode: 'manual_release',
        updatedAt: '2026-12-25T10:00:00Z',
        createdAt: '2026-12-25T09:00:00Z',
      },
    ]

    const candidates = selectResumableDropProjectCandidates(projects, { nowMs: now })
    expect(candidates.map((p: { id: string }) => p.id)).toEqual(['prj_empty', 'prj_pilot_resume'])

    const found = await findResumableDropProject({
      projects,
      nowMs: now,
      listFilesFn: async (projectId: string) => {
        if (projectId === 'prj_empty') return { files: [] }
        if (projectId === 'prj_pilot_resume') {
          return {
            files: [
              { id: 'f1', area: 'inputs', filename: 'a.pdf', bytes: 500_000 },
              { id: 'f2', area: 'inputs', filename: 'b.zip', bytes: 1_500_000 },
              { id: 'f3', area: 'deliverables', filename: 'out.md', bytes: 4000 },
            ],
          }
        }
        return { files: [] }
      },
    })
    expect(found).not.toBeNull()
    expect(found?.project.id).toBe('prj_pilot_resume')
    expect(found?.existingFileCount).toBe(2)
    expect(found?.existingTotalBytes).toBe(2_000_000)
  })

  it('wires async folder extraction cleanly inside attachGlobalSpaceDropController', async () => {
    const listeners = new Map<string, Array<(e: unknown) => void>>()
    const target = {
      addEventListener: (type: string, fn: (e: unknown) => void) => {
        if (!listeners.has(type)) listeners.set(type, [])
        listeners.get(type)!.push(fn)
      },
      removeEventListener: (type: string, fn: (e: unknown) => void) => {
        listeners.set(type, (listeners.get(type) || []).filter((f) => f !== fn))
      },
    }
    const overlayClasses = new Set(['hidden'])
    const overlayEl = {
      dataset: {} as Record<string, string>,
      classList: {
        add: (c: string) => overlayClasses.add(c),
        remove: (c: string) => overlayClasses.delete(c),
        contains: (c: string) => overlayClasses.has(c),
      },
    }

    let scanStarted = false
    let droppedFiles: File[] = []
    let droppedFolderCount = 0
    let resolveDropDone!: () => void
    const dropDone = new Promise<void>((resolve) => {
      resolveDropDone = resolve
    })

    const ctrl = attachGlobalSpaceDropController({
      target,
      overlayEl,
      isEnabled: () => true,
      extractFiles: (dt: unknown) => extractFilesFromDataTransfer(dt),
      onScanStart: () => {
        scanStarted = true
      },
      onDropProjectFiles: (files: File[], meta: { folderCount?: number } | null) => {
        droppedFiles = files
        droppedFolderCount = meta?.folderCount ?? 0
        resolveDropDone()
      },
    })

    const dir = makeDirEntry('标书文件夹', [
      makeFileEntry('目录.pdf', 'toc'),
      makeDirEntry('子目录', [makeFileEntry('附件.docx', 'att')]),
    ])
    const dt = makeEntryDataTransfer([dir])
    for (const fn of listeners.get('drop') || []) {
      fn({ dataTransfer: dt, preventDefault() {}, stopPropagation() {} })
    }

    expect(scanStarted).toBe(true)
    expect(overlayEl.classList.contains('hidden')).toBe(true)
    await dropDone
    expect(droppedFiles.map((f) => f.name).sort()).toEqual(['目录.pdf', '附件.docx'])
    expect(droppedFolderCount).toBe(2)

    ctrl.destroy()
  })
})
