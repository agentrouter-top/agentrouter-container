import { describe, expect, it } from 'vitest'
import { SafeRelativePathSchema } from '@agentrouter-top/container-protocol'
import {
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_FILES,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
  formatUploadFailureSummary,
  isJunkPath,
  normalizeRelativePath,
  partitionUploadBatches,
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

  it('enforces maxFiles (default 200) and maxDepth (default 12) safety guards with Chinese warnings', async () => {
    expect(DEFAULT_MAX_FILES).toBe(200)
    expect(DEFAULT_MAX_DEPTH).toBe(12)

    const manyFiles = Array.from({ length: 215 }, (_, i) =>
      makeFileEntry(`doc-${String(i + 1).padStart(3, '0')}.txt`, 'x'),
    )
    const bigRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([makeDirEntry('超大目录', manyFiles)]))
    const bigWarnings = bigRes.warnings as string[]
    expect(bigRes.files).toHaveLength(200)
    expect(bigRes.truncated).toBe(true)
    expect(bigWarnings.some((w: string) => w.includes('200'))).toBe(true)

    let deepNode: MockFsEntry = makeFileEntry('too-deep.txt', 'deep')
    for (let d = 14; d >= 1; d -= 1) {
      deepNode = makeDirEntry(`L${d}`, [deepNode, makeFileEntry(`at-L${d}.txt`, `lvl-${d}`)])
    }
    const deepRoot = makeDirEntry('L0', [deepNode])
    const deepRes = await extractFilesFromDataTransfer(makeEntryDataTransfer([deepRoot]))
    const deepFiles = deepRes.files as PreparedFile[]
    const deepWarnings = deepRes.warnings as string[]
    expect(deepRes.depthTruncated).toBe(true)
    expect(deepWarnings.some((w: string) => w.includes('12'))).toBe(true)
    expect(deepFiles.some((f: PreparedFile) => f.name === 'too-deep.txt')).toBe(false)
    expect(deepFiles.some((f: PreparedFile) => f.name === 'at-L1.txt')).toBe(true)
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
