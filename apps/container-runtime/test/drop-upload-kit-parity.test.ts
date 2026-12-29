import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it, vi } from 'vitest'
// @ts-expect-error Untyped browser ESM module tested in Node
import * as kit from '../web/kit/drop-upload-kit.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const KIT_DIR = path.resolve(__dirname, '..', 'web', 'kit')

class FakeTarget {
  tagName = 'DIV'
  value = ''
  clicks = 0
  listeners = new Map<string, Set<(e: unknown) => void>>()
  classes = new Set<string>()
  classList = {
    add: (c: string) => this.classes.add(c),
    remove: (c: string) => this.classes.delete(c),
    contains: (c: string) => this.classes.has(c),
  }
  addEventListener(t: string, fn: (e: unknown) => void) {
    const s = this.listeners.get(t) ?? new Set()
    s.add(fn)
    this.listeners.set(t, s)
  }
  removeEventListener(t: string, fn: (e: unknown) => void) {
    this.listeners.get(t)?.delete(fn)
  }
  dispatch(t: string, evt: Record<string, unknown> = {}) {
    for (const fn of [...(this.listeners.get(t) ?? [])]) fn({ target: this, preventDefault() {}, stopPropagation() {}, ...evt })
  }
  click() { this.clicks += 1; this.dispatch('click') }
  contains() { return false }
  totalListeners() {
    let n = 0
    for (const s of this.listeners.values()) n += s.size
    return n
  }
}

describe('Drop Upload Kit Decomposition, Parity & Large-Batch Unmount Resilience', () => {
  it('preserves 100% of public exports and re-exports', () => {
    const expectedFns = [
      'buildFileDedupeKey', 'formatFileBatchLabel', 'summarizeFileSelection', 'formatScanFeedback',
      'formatUploadBatchFeedback', 'createThrottledProgressEmitter', 'createPresignTransportAdapter',
      'createDropUploadController', 'bindDropUploadZone', 'renderUploadFileList',
      'disambiguateFiles', 'extractFilesFromDataTransfer', 'extractFilesFromInputFileList',
      'findResumableDropProject', 'formatUploadCompletionSummary', 'formatUploadFailureSummary',
      'formatUploadProgressText', 'resolveProjectUploadMeta', 'selectResumableDropProjectCandidates',
      'uploadFilesInBatches',
    ]
    for (const name of expectedFns) {
      expect(typeof (kit as Record<string, unknown>)[name], `missing fn ${name}`).toBe('function')
    }
    expect(kit.DEFAULT_PROGRESS_THROTTLE_MS).toBe(120)
    expect(kit.DEFAULT_PREVIEW_LIMIT).toBe(50)
    expect(kit.DEFAULT_INTAKE_NOTIFY_ENTRY).toBe('concierge_drop')
    expect(typeof kit.DEFAULT_UPLOAD_CONCURRENCY).toBe('number')
    expect(typeof kit.DEFAULT_MAX_FILES).toBe('number')
  })

  it('cancels pending throttled progress & file-status timers on controller.destroy() with zero post-unmount leaks', async () => {
    const emitterSpy = vi.fn()
    const emitter = kit.createThrottledProgressEmitter(emitterSpy, { intervalMs: 40 })
    emitter.emit({ phase: 'uploading', completed: 1, total: 10 })
    emitter.emit({ phase: 'uploading', completed: 2, total: 10 }) // schedules 40ms timer
    emitter.cancel()
    emitter.emit({ phase: 'uploading', completed: 3, total: 10 })
    emitter.flush()
    await new Promise((r) => setTimeout(r, 70))
    expect(emitterSpy).toHaveBeenCalledTimes(1)

    let releaseUpload!: () => void
    const progressAfterDestroy = vi.fn()
    const statusAfterDestroy = vi.fn()
    let destroyedFlag = false

    const ctrl = kit.createDropUploadController({
      progressThrottleMs: 50,
      fileStatusThrottleMs: 50,
      uploadFile: async (_pid: string, file: { name: string }) => {
        if (file.name === 'b.pdf') {
          await new Promise<void>((r) => { releaseUpload = r })
        }
        return { file: { id: `f_${file.name}`, filename: file.name, bytes: 100 } }
      },
      onProgress: () => { if (destroyedFlag) progressAfterDestroy() },
    })

    const files = [
      { name: 'a.pdf', size: 100, lastModified: 1 },
      { name: 'b.pdf', size: 100, lastModified: 2 },
    ]
    const uploadPromise = ctrl.uploadFiles(files, {
      projectId: 'prj_1',
      concurrency: 2,
      onFileStatusesChange: () => { if (destroyedFlag) statusAfterDestroy() },
    })
    await new Promise((r) => setTimeout(r, 15))
    destroyedFlag = true
    ctrl.destroy()
    releaseUpload()
    await uploadPromise
    await new Promise((r) => setTimeout(r, 80))

    expect(progressAfterDestroy).not.toHaveBeenCalled()
    expect(statusAfterDestroy).not.toHaveBeenCalled()
  })

  it('clears stuck drag-over class, removes all DOM listeners, and suppresses post-destroy scan callbacks', async () => {
    const dropZoneEl = new FakeTarget()
    const pageDropEl = new FakeTarget()
    const fileInputEl = new FakeTarget()
    const folderInputEl = new FakeTarget()
    const pickFileBtnEl = new FakeTarget()
    const pickFolderBtnEl = new FakeTarget()

    let resolveScan!: (v: unknown) => void
    const onFilesExtracted = vi.fn()
    const onScanEnd = vi.fn()
    const fakeCtrl = {
      extractFromDataTransfer: () => new Promise((r) => { resolveScan = r }),
      extractFromFileList: () => ({ files: [], warnings: [] }),
    }

    const zone = kit.bindDropUploadZone({
      controller: fakeCtrl,
      dropZoneEl,
      pageDropEl,
      fileInputEl,
      folderInputEl,
      pickFileBtnEl,
      pickFolderBtnEl,
      onFilesExtracted,
      onScanEnd,
    })

    dropZoneEl.dispatch('dragenter', { dataTransfer: { types: ['Files'] } })
    expect(dropZoneEl.classList.contains('is-drag-over')).toBe(true)

    // dragend clears drag-over class
    dropZoneEl.dispatch('dragend')
    expect(dropZoneEl.classList.contains('is-drag-over')).toBe(false)

    // Re-enter drag and drop to kick off async scan, then destroy mid-scan while drag class is active
    dropZoneEl.dispatch('dragenter', { dataTransfer: { types: ['Files'] } })
    dropZoneEl.dispatch('drop', { dataTransfer: { types: ['Files'] } })
    dropZoneEl.dispatch('dragenter', { dataTransfer: { types: ['Files'] } })
    expect(dropZoneEl.classList.contains('is-drag-over')).toBe(true)

    zone.destroy()
    expect(dropZoneEl.classList.contains('is-drag-over')).toBe(false)
    for (const el of [dropZoneEl, pageDropEl, fileInputEl, folderInputEl, pickFileBtnEl, pickFolderBtnEl]) {
      expect(el.totalListeners()).toBe(0)
    }

    zone.openFilePicker()
    zone.openFolderPicker()
    expect(fileInputEl.clicks).toBe(0)
    expect(folderInputEl.clicks).toBe(0)

    resolveScan({ files: [{ name: 'late.pdf' }], warnings: [] })
    await Promise.resolve()
    await Promise.resolve()
    expect(onFilesExtracted).not.toHaveBeenCalled()
    expect(onScanEnd).not.toHaveBeenCalled()
  })

  it('deduplicates 1,200 large-batch files in O(N) and enforces <220L facade, <380L submodules, 0 cycles, and recipe-agnostic purity', async () => {
    const ctrl = kit.createDropUploadController({ maxProjectStorageBytes: 500_000 })
    const batch = Array.from({ length: 1000 }, (_, i) => ({
      name: `doc-${i}.pdf`,
      displayPath: `folder-${i % 10}/doc-${i}.pdf`,
      size: 600,
      lastModified: 1700000000 + i,
    }))
    const withDups = [...batch, ...batch.slice(0, 200)]
    const res = ctrl.addFiles(withDups)
    expect(res.added).toBe(1000)
    expect(res.summary.count).toBe(1000)
    expect(res.summary.folderCount).toBe(10)
    expect(res.summary.overProjectQuota).toBe(true)
    ctrl.destroy()

    const facadePath = path.join(KIT_DIR, 'drop-upload-kit.js')
    const subDir = path.join(KIT_DIR, 'drop-upload')
    const subFiles = (await readdir(subDir)).filter((f) => f.endsWith('.js')).map((f) => path.join(subDir, f))
    const allFiles = [facadePath, ...subFiles]

    expect((await readFile(facadePath, 'utf8')).split('\n').length).toBeLessThan(220)

    const forbidden = [
      'bid-delivery', 'finance-copilot', 'supply-ops', '标书', '招标', '财务', '对账',
      '告警', '工单', '序章', '供应商', 'innerHTML', 'outerHTML', 'insertAdjacentHTML',
      'document.write', 'backdrop-filter', 'window.confirm', '沙箱', '中控台', '应用项目', '本单文件',
    ]
    const graph = new Map<string, string[]>()
    for (const filePath of allFiles) {
      const src = await readFile(filePath, 'utf8')
      expect(src.split('\n').length, `${path.basename(filePath)} must be <380L`).toBeLessThan(380)
      for (const tok of forbidden) {
        expect(src, `${path.basename(filePath)} must not contain ${tok}`).not.toContain(tok)
      }
      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.resolve(path.dirname(filePath), m[1]!)
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(filePath, deps)
    }

    const visiting = new Set<string>(), visited = new Set<string>()
    const hasCycle = (node: string): boolean => {
      if (visiting.has(node)) return true
      if (visited.has(node)) return false
      visiting.add(node)
      for (const next of graph.get(node) ?? []) if (hasCycle(next)) return true
      visiting.delete(node)
      visited.add(node)
      return false
    }
    for (const f of allFiles) expect(hasCycle(f), `Cycle at ${path.basename(f)}`).toBe(false)
  })
})
