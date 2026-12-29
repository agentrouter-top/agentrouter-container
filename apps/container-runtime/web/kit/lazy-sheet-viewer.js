// Lightweight Lazy Proxy for `sheet-canvas` (`sheet-canvas-viewer.bundle.js`).
// Keeps synchronous viewer registration & file-matching parity in `app.bundle.js`
// while deferring `sheet-canvas-viewer.js`, `modules/sheet-reconcile/*`, and XLSX writer
// until a spreadsheet or finance-reconciliation workbook is actually opened.

import { ensureSheetCanvasCssLoaded } from '../modules/boot-fastpath.js'
import { getFileExtension } from '../modules/workspace-canvas/canvas-registry-core.js'

const SHEET_EXTENSIONS = new Set(['.xlsx', '.xls', '.csv'])

export function isFinanceReconciliationMode(ctx) {
  const pluginId = ctx?.definition?.canvasPluginId
  return pluginId === 'sheet' || pluginId === 'sheet-canvas'
}

function isSheetFile(file, ctx) {
  if (!file) return false
  const name = String(file.filename || '').trim().toLowerCase()
  const ext = getFileExtension(name)
  const mime = String(file.mimeType || '').toLowerCase()
  if (name.endsWith('.sheet.json') || name === 'reconciliation-ledger.sheet.json') {
    return true
  }
  if (
    SHEET_EXTENSIONS.has(ext) ||
    mime === 'text/csv' ||
    mime.includes('spreadsheetml') ||
    mime === 'application/vnd.ms-excel'
  ) {
    return true
  }
  if (isFinanceReconciliationMode(ctx) && ext === '.json') {
    return true
  }
  return false
}

export function matchesLazySheetCanvasViewer(file, ctx) {
  if (!isSheetFile(file, ctx)) return false
  const name = String(file?.filename || '').trim().toLowerCase()
  const ext = getFileExtension(name)
  return (
    isFinanceReconciliationMode(ctx) ||
    ext === '.xlsx' ||
    ext === '.xls' ||
    name.endsWith('.sheet.json')
  )
}

function defaultLoadSheetViewerModule() {
  return import('../sheet-canvas-viewer.js')
}

export function createLazySheetCanvasViewer(options = {}) {
  const loadModule =
    typeof options.loadModule === 'function' ? options.loadModule : defaultLoadSheetViewerModule
  const ensureCss =
    typeof options.ensureCss === 'function'
      ? options.ensureCss
      : (doc) => {
          if (doc) ensureSheetCanvasCssLoaded(doc)
        }

  let cachedModPromise = null

  async function resolveRealViewer() {
    if (!cachedModPromise) {
      let rawPromise
      try {
        rawPromise = Promise.resolve(loadModule())
      } catch (err) {
        return Promise.reject(err)
      }
      cachedModPromise = rawPromise
        .then((mod) => {
          const viewer = mod?.sheetCanvasViewer
          if (!viewer || typeof viewer.mount !== 'function') {
            throw new Error('Sheet canvas viewer bundle missing sheetCanvasViewer.mount')
          }
          return viewer
        })
        .catch((err) => {
          cachedModPromise = null
          throw err
        })
    }
    return cachedModPromise
  }

  return {
    id: 'sheet-canvas',
    pluginId: 'sheet',
    label: '电子表格工作表',
    priority: 100,
    match(file, ctx) {
      return matchesLazySheetCanvasViewer(file, ctx)
    },
    async mount(container, ctx) {
      const doc = container?.ownerDocument || (typeof document !== 'undefined' ? document : null)
      if (doc) ensureCss(doc)
      const realViewer = await resolveRealViewer()
      return realViewer.mount(container, ctx)
    },
  }
}

export const lazySheetCanvasViewer = createLazySheetCanvasViewer()

export function registerLazySheetViewers(registerFn, options = {}) {
  if (typeof registerFn !== 'function') return
  const hasOverrides =
    options && (typeof options.loadModule === 'function' || typeof options.ensureCss === 'function')
  registerFn(hasOverrides ? createLazySheetCanvasViewer(options) : lazySheetCanvasViewer)
}
