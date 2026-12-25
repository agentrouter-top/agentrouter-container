// Pluggable Generic Sheet & Financial Reconciliation Canvas Viewer (`sheet-canvas`).
// Multi-sheet tabs, anti-double-counting source discovery, integer-fen KPIs,
// 5 deterministic anomaly rules, decoupled row-level staged marks (0 AI turns),
// drag-and-drop CSV/XLSX upload, and one-click XLSX + neutralized UTF-8 BOM CSV export.

import {
  buildXlsxWorkbookBuffer,
  exportRowsToCsvBytes,
  isLegacyXlsBuffer,
  parseCsvBuffer,
  parseXlsxBuffer,
} from './modules/sheet-ooxml.js'
import {
  buildReconciliationModel,
  filterLedgerRows,
  formatFenToYuan,
  formatTaxRateBps,
  shouldSkipSheetName,
  sortLedgerRows,
} from './modules/sheet-reconcile.js'
import {
  getFileExtension,
  isSharedSpaceScope,
  resolveFileSpaceScope,
} from './modules/workspace-canvas.js'

const STARTER_CSV_FILENAMES = new Set([
  '银行流水明细_2026-12.csv',
  '报销与发票台账_2026-12.csv',
])

const SHEET_EXTENSIONS = new Set(['.xlsx', '.xls', '.csv'])

/**
 * Finance Reconciliation dashboard (5 KPI cards, anomaly rules, `核对状态`, `标记待核`,
 * drag-and-drop reconciliation) is strictly scoped to sheet-plugin recipes (`canvasPluginId === 'sheet'`).
 * All other recipes receive a clean read-only spreadsheet table viewer.
 */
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

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

function isQuotaGateError(err) {
  const code = err?.code
  return (
    code === 'member_monthly_limit_reached' ||
    code === 'project_quota_hard_cap' ||
    code === 'insufficient_credits_for_overage' ||
    code === 'insufficient_credits_for_quota' ||
    code === 'insufficient_credits' ||
    code === 'member_disabled'
  )
}

function triggerBytesDownload(bytes, filename, mimeType) {
  const blob = new Blob([bytes], { type: mimeType })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.style.display = 'none'
  document.body.appendChild(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 2000)
}

function parseSheetJsonText(rawText, file, { keepAllSheets = false } = {}) {
  const parsed = JSON.parse(rawText)
  if (parsed && Array.isArray(parsed.sheets)) {
    return parsed.sheets
      .filter((s) => s && (keepAllSheets || !shouldSkipSheetName(s.name || s.sheetName || '')))
      .map((s, idx) => ({
        fileId: file.id,
        spaceScope: resolveFileSpaceScope(file),
        fileName: file.filename,
        sheetName: String(s.name || s.sheetName || `工作表 ${idx + 1}`),
        rows: Array.isArray(s.rows) ? s.rows : [],
      }))
  }
  if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === 'object') {
    const headers = Array.from(
      parsed.reduce((set, item) => {
        if (item && typeof item === 'object') {
          Object.keys(item).forEach((k) => set.add(k))
        }
        return set
      }, new Set()),
    )
    const rows = [
      headers,
      ...parsed.map((item) => headers.map((h) => item?.[h] ?? '')),
    ]
    return [
      {
        fileId: file.id,
        spaceScope: resolveFileSpaceScope(file),
        fileName: file.filename,
        sheetName: String(file.filename || '数据明细').replace(/\.[^.]+$/, ''),
        rows,
      },
    ]
  }
  return []
}

function getPoolFilesForScope(ctx, scope) {
  if (scope === 'shared_customer') {
    return Array.isArray(ctx?.sharedSpaces?.customerFiles) ? ctx.sharedSpaces.customerFiles : []
  }
  if (scope === 'shared_studio') {
    return Array.isArray(ctx?.sharedSpaces?.studioFiles) ? ctx.sharedSpaces.studioFiles : []
  }
  return Array.isArray(ctx?.files) ? ctx.files : []
}

function deduplicateCsvCandidates(candidates, primaryFile) {
  const byName = new Map()
  for (const f of candidates) {
    if (!f || !f.id) continue
    const key = String(f.filename || f.id).trim().toLowerCase()
    const prev = byName.get(key)
    if (!prev) {
      byName.set(key, f)
      continue
    }
    if (f.id === primaryFile.id) {
      byName.set(key, f)
      continue
    }
    if (prev.id === primaryFile.id) continue
    const prevTs = String(prev.updatedAt || prev.createdAt || '')
    const curTs = String(f.updatedAt || f.createdAt || '')
    if (curTs >= prevTs) {
      byName.set(key, f)
    }
  }
  return Array.from(byName.values())
}

/**
 * Resolve RawSheetSource[] strictly enforcing anti-double-counting precedence:
 * - Opening `.xlsx`/`.xls`: reads ONLY sheets inside that workbook (never sibling CSVs).
 * - Opening `.csv`: pairs sibling `.csv` files in the same spaceScope & area (ignoring `.xlsx` deliverables).
 *   Starter CSVs only pair with starter CSVs; newly uploaded CSVs isolate from stale starter CSVs.
 */
export async function loadSheetSourcesForContext(ctx) {
  const primary = ctx?.file
  if (!primary) return []

  const ext = getFileExtension(primary.filename)
  const scope = resolveFileSpaceScope(primary)
  const financeMode = isFinanceReconciliationMode(ctx)

  if (ext === '.xlsx' || ext === '.xls') {
    const buf = await ctx.fetchFileBuffer(primary.id)
    const wb = await parseXlsxBuffer(buf)
    return (wb.sheets || [])
      .filter((s) => s && (!financeMode || !shouldSkipSheetName(s.name)))
      .map((s) => ({
        fileId: primary.id,
        spaceScope: scope,
        fileName: primary.filename,
        sheetName: s.name,
        rows: s.rows || [],
      }))
  }

  if (ext === '.json' || String(primary.filename || '').toLowerCase().endsWith('.sheet.json')) {
    const text = await ctx.fetchFileText(primary.id)
    return parseSheetJsonText(text, primary, { keepAllSheets: !financeMode })
  }

  if (!financeMode) {
    const buf = await ctx.fetchFileBuffer(primary.id)
    const rows = parseCsvBuffer(buf)
    const sheetName = String(primary.filename || '数据表').replace(/\.csv$/i, '')
    return [
      {
        fileId: primary.id,
        spaceScope: scope,
        fileName: primary.filename,
        sheetName,
        rows,
      },
    ]
  }

  // CSV path: pair sibling CSVs in same spaceScope & area, never merging deliverables/*.xlsx
  const targetArea = isSharedSpaceScope(scope) ? scope : (primary.area || 'inputs')
  const isStarterPrimary = STARTER_CSV_FILENAMES.has(String(primary.filename || '').trim())
  const pool = getPoolFilesForScope(ctx, scope)

  const siblings = pool.filter((f) => {
    if (!f || f.purgedAt) return false
    if (getFileExtension(f.filename) !== '.csv') return false
    const fScope = resolveFileSpaceScope(f)
    if (fScope !== scope) return false
    const fArea = isSharedSpaceScope(fScope) ? fScope : (f.area || 'inputs')
    if (fArea !== targetArea) return false
    const isStarter = STARTER_CSV_FILENAMES.has(String(f.filename || '').trim())
    return isStarterPrimary ? isStarter : !isStarter
  })

  if (!siblings.some((f) => f.id === primary.id)) {
    siblings.push(primary)
  }

  const chosen = deduplicateCsvCandidates(siblings, primary)
  const sources = []
  for (const fileItem of chosen) {
    const buf = await ctx.fetchFileBuffer(fileItem.id)
    const rows = parseCsvBuffer(buf)
    const sheetName = String(fileItem.filename || '数据明细')
      .replace(/\.csv$/i, '')
      .replace(/_\d{4}-\d{2}$/, '')
    sources.push({
      fileId: fileItem.id,
      spaceScope: resolveFileSpaceScope(fileItem),
      fileName: fileItem.filename,
      sheetName,
      rows,
    })
  }
  return sources
}

/** Rows rendered per page: huge statements (10k+ rows) are paginated instead of freezing the tab. */
export const SHEET_RENDER_PAGE_SIZE = 500
const SEARCH_DEBOUNCE_MS = 200
const SEARCH_DEBOUNCE_MIN_ROWS = 1000

/** Sheet row marks are `cell_range` annotations (others, e.g. doc highlights, are not ours to count). */
export function isSheetAnnotation(ann) {
  const loc = ann?.anchor?.locator || {}
  return loc.kind === 'cell_range' || Boolean(loc.custom?.rowKey) || Boolean(loc.custom?.sheetId)
}

function getAllActiveAnnotations(ctx) {
  const list = Array.isArray(ctx?.allAnnotations)
    ? ctx.allAnnotations
    : Array.isArray(ctx?.annotations)
      ? ctx.annotations
      : []
  return list.filter(
    (ann) => ann && ann.id && ann.status === 'open' && ann.intent !== 'approve' && isSheetAnnotation(ann),
  )
}

/** Index open annotations by rowKey and by cellRef so per-row lookup is O(1) instead of O(annotations). */
export function buildAnnotationIndex(openAnnotations) {
  const byRowKey = new Map()
  const byCellRef = new Map()
  const push = (map, key, ann) => {
    const list = map.get(key)
    if (list) list.push(ann)
    else map.set(key, [ann])
  }
  for (const ann of Array.isArray(openAnnotations) ? openAnnotations : []) {
    const loc = ann?.anchor?.locator || {}
    if (loc.custom?.rowKey) push(byRowKey, loc.custom.rowKey, ann)
    if (loc.cellRef) push(byCellRef, loc.cellRef, ann)
  }
  return { byRowKey, byCellRef, size: Array.isArray(openAnnotations) ? openAnnotations.length : 0 }
}

export function findAnnotationForRow(row, annotationsOrIndex, fallbackFileId) {
  if (!row || !annotationsOrIndex) return null
  const index = Array.isArray(annotationsOrIndex)
    ? buildAnnotationIndex(annotationsOrIndex)
    : annotationsOrIndex
  if (!index.size) return null
  const rowTargetId = row.sourceFileId || fallbackFileId || ''
  const sameTarget = (ann) => {
    const annTargetId = ann.targetId || ann.anchor?.targetId || ''
    return !rowTargetId || annTargetId === rowTargetId
  }
  for (const ann of index.byRowKey.get(row.rowKey) ?? []) {
    if (sameTarget(ann)) return ann
  }
  // Legacy marks (created before rowKey became file-scoped) only carry the row id + sheet title.
  for (const ann of index.byCellRef.get(row.rowId) ?? []) {
    const loc = ann.anchor?.locator || {}
    const annRowKey = loc.custom?.rowKey
    // A current-format rowKey that is not this row's belongs to a different row sharing the same rowId.
    if (annRowKey && annRowKey !== row.rowKey && annRowKey !== `${row.sheetId}:${row.rowId}`) continue
    if (loc.sectionTitle && row.sheetName && loc.sectionTitle !== row.sheetName) continue
    if (sameTarget(ann)) return ann
  }
  return null
}

function getStatusDisplay(status) {
  if (status === 'reconciled') return { label: '已平账', cls: 'status-reconciled' }
  if (status === 'anomaly') return { label: '异常待核', cls: 'status-anomaly' }
  return { label: '未平账', cls: 'status-unreconciled' }
}

function buildWorkbookSheetsForExport(model, title) {
  const kpis = model.kpis
  const summaryRows = [
    ['对账项目', title || '财务与报销对账报告', ''],
    ['指标名称', '金额 / 数值', '说明'],
    [
      kpis.isGenericOnly ? '数据汇总金额' : '银行支出总额',
      { value: Number(((kpis.isGenericOnly ? kpis.genericTotalFen : kpis.bankOutflowFen) / 100).toFixed(2)), type: 'currency' },
      `${kpis.isGenericOnly ? kpis.genericCount : kpis.bankCount} 笔`,
    ],
    [
      '发票/报销总额',
      { value: Number((kpis.invoiceTotalFen / 100).toFixed(2)), type: 'currency' },
      `${kpis.invoiceCount} 笔`,
    ],
    [
      '已平账金额',
      { value: Number((kpis.reconciledFen / 100).toFixed(2)), type: 'currency' },
      `共 ${kpis.reconciledCount} 笔完全平账`,
    ],
    [
      '未平账差额',
      { value: Number((kpis.netVarianceFen / 100).toFixed(2)), type: 'currency' },
      kpis.netVarianceFen === 0 ? '借贷平账' : '银行支出减发票台账净差额',
    ],
    [
      '异常风险项数',
      { value: kpis.anomalyCount, type: 'number' },
      `高风险 ${kpis.highRiskCount} 项 / 中风险 ${kpis.mediumRiskCount} 项`,
    ],
  ]

  const bankHeaders = ['流水号', '交易日期', '对方户名', '摘要', '科目', '支出金额(元)', '关联发票单号', '差额(元)', '对账状态', '异常说明']
  const bankSourceRows = model.bankRows.length > 0 ? model.bankRows : model.genericRows
  const bankRows = [
    bankHeaders,
    ...bankSourceRows.map((r) => [
      r.rowId,
      r.date,
      r.counterparty,
      r.summary,
      r.category,
      { value: Number((r.amountFen / 100).toFixed(2)), type: 'currency' },
      r.matchedPartnerId || '',
      { value: Number((r.varianceFen / 100).toFixed(2)), type: 'currency' },
      getStatusDisplay(r.reconcileStatus).label,
      (r.anomalies || []).map((a) => `${a.label}: ${a.reason}`).join('；'),
    ]),
  ]

  const invHeaders = ['报销单号', '开票日期', '收款方/报销人', '摘要', '科目', '含税金额(元)', '不含税金额(元)', '税额(元)', '税率', '发票号码', '关联流水', '差额(元)', '对账状态', '异常说明']
  const invRows = [
    invHeaders,
    ...model.invoiceRows.map((r) => [
      r.rowId,
      r.date,
      r.counterparty,
      r.summary,
      r.category,
      { value: Number((r.amountFen / 100).toFixed(2)), type: 'currency' },
      r.exclTaxFen !== null ? { value: Number((r.exclTaxFen / 100).toFixed(2)), type: 'currency' } : '',
      r.taxFen !== null ? { value: Number((r.taxFen / 100).toFixed(2)), type: 'currency' } : '',
      r.taxRateBps !== null ? formatTaxRateBps(r.taxRateBps) : '',
      r.invoiceNo || '缺失',
      r.matchedPartnerId || '',
      { value: Number((r.varianceFen / 100).toFixed(2)), type: 'currency' },
      getStatusDisplay(r.reconcileStatus).label,
      (r.anomalies || []).map((a) => `${a.label}: ${a.reason}`).join('；'),
    ]),
  ]

  const discHeaders = ['异常编号', '来源单号', '关联单号', '日期', '对方户名', '异常类别', '风险等级', '银行金额(元)', '发票金额(元)', '差额(元)', '审计说明']
  const discRows = [
    discHeaders,
    ...model.discrepancies.map((d) => [
      d.id,
      d.rowId,
      d.partnerRowId || '',
      d.date,
      d.counterparty,
      d.label,
      d.severity === 'high' ? '高风险' : '中风险',
      { value: Number((d.bankFen / 100).toFixed(2)), type: 'currency' },
      { value: Number((d.invoiceFen / 100).toFixed(2)), type: 'currency' },
      { value: Number((d.varianceFen / 100).toFixed(2)), type: 'currency' },
      d.reason,
    ]),
  ]

  return [
    { name: '对账汇总', rows: summaryRows },
    { name: '银行流水明细', rows: bankRows },
    { name: '报销与发票台账', rows: invRows },
    { name: '对账差异清单', rows: discRows },
  ]
}

function buildCsvExportForActiveTab(tab, model) {
  if (!tab) return { headers: [], rows: [] }
  if (tab.kind === 'generic') {
    const headers = [...(tab.rawHeaders || []), '对账状态', '异常提示']
    const rows = tab.rows.map((r) => [
      ...(tab.rawHeaders || []).map((h) => r.rawCells?.[h] ?? ''),
      getStatusDisplay(r.reconcileStatus).label,
      (r.anomalies || []).map((a) => `${a.label}: ${a.reason}`).join('；'),
    ])
    return { headers, rows }
  }
  if (tab.kind === 'discrepancy') {
    const headers = ['异常单号', '关联单号', '日期', '对方户名', '异常类别', '银行金额', '发票金额', '差额', '审计说明']
    const rows = model.discrepancies.map((d) => [
      d.rowId,
      d.partnerRowId || '',
      d.date,
      d.counterparty,
      d.label,
      { value: (d.bankFen / 100).toFixed(2), numeric: true },
      { value: (d.invoiceFen / 100).toFixed(2), numeric: true },
      { value: (d.varianceFen / 100).toFixed(2), numeric: true },
      d.reason,
    ])
    return { headers, rows }
  }
  if (tab.kind === 'invoice') {
    const headers = ['报销单号', '日期', '收款方/报销人', '摘要', '含税金额', '不含税金额', '税额', '税率', '发票号码', '关联流水', '差额', '对账状态', '异常说明']
    const rows = tab.rows.map((r) => [
      r.rowId,
      r.date,
      r.counterparty,
      r.summary,
      { value: (r.amountFen / 100).toFixed(2), numeric: true },
      r.exclTaxFen !== null ? { value: (r.exclTaxFen / 100).toFixed(2), numeric: true } : '',
      r.taxFen !== null ? { value: (r.taxFen / 100).toFixed(2), numeric: true } : '',
      r.taxRateBps !== null ? formatTaxRateBps(r.taxRateBps) : '',
      r.invoiceNo || '缺失',
      r.matchedPartnerId || '',
      { value: (r.varianceFen / 100).toFixed(2), numeric: true },
      getStatusDisplay(r.reconcileStatus).label,
      (r.anomalies || []).map((a) => `${a.label}: ${a.reason}`).join('；'),
    ])
    return { headers, rows }
  }
  const headers = ['流水号', '交易日期', '对方户名', '摘要', '支出金额', '关联发票', '差额', '对账状态', '异常说明']
  const rows = tab.rows.map((r) => [
    r.rowId,
    r.date,
    r.counterparty,
    r.summary,
    { value: (r.amountFen / 100).toFixed(2), numeric: true },
    r.matchedPartnerId || '',
    { value: (r.varianceFen / 100).toFixed(2), numeric: true },
    getStatusDisplay(r.reconcileStatus).label,
    (r.anomalies || []).map((a) => `${a.label}: ${a.reason}`).join('；'),
  ])
  return { headers, rows }
}

/**
 * Build a clean, lossless generic spreadsheet display model for non-finance recipes.
 * Preserves all sheets and raw cell values without injecting financial reconciliation columns.
 */
export function buildGenericSpreadsheetModel(sources) {
  const list = Array.isArray(sources) ? sources : []
  const tabs = list.map((src, idx) => {
    const rawAll = Array.isArray(src?.rows) ? src.rows : []
    const nonEmptyRows = rawAll
      .filter((r) => Array.isArray(r) && r.some((cell) => String(cell ?? '').trim() !== ''))
      .map((r) => r.map((cell) => (cell === null || cell === undefined ? '' : String(cell))))

    const colCount = nonEmptyRows.reduce((max, r) => Math.max(max, r.length), 0)

    let titleBanner = ''
    let headerIdx = 0
    if (nonEmptyRows.length >= 2) {
      const firstFilled = nonEmptyRows[0].filter((c) => c.trim() !== '')
      const secondFilled = nonEmptyRows[1].filter((c) => c.trim() !== '')
      if (firstFilled.length === 1 && secondFilled.length >= 2) {
        titleBanner = firstFilled[0].trim()
        headerIdx = 1
      }
    }

    const headerSource = nonEmptyRows[headerIdx] || []
    const effectiveCols = Math.max(colCount, headerSource.length)
    const headers = Array.from({ length: effectiveCols }, (_, cIdx) => {
      const label = String(headerSource[cIdx] ?? '').trim()
      return label || `列 ${cIdx + 1}`
    })

    const dataSlice = nonEmptyRows.length > headerIdx ? nonEmptyRows.slice(headerIdx + 1) : []
    const rows = dataSlice.map((r, rIdx) => {
      const cells = Array.from({ length: effectiveCols }, (_, cIdx) => String(r[cIdx] ?? ''))
      return {
        rowIndex: rIdx + 1,
        cells,
        searchText: cells.join(' ').toLowerCase(),
      }
    })

    return {
      id: `sheet_${idx}`,
      name: String(src?.sheetName || `工作表 ${idx + 1}`),
      titleBanner,
      headers,
      rows,
      rawRows: nonEmptyRows,
    }
  })

  return { tabs }
}

export const sheetCanvasViewer = {
  id: 'sheet-canvas',
  pluginId: 'sheet',
  label: '电子表格工作表',
  priority: 100,

  match(file, ctx) {
    if (!isSheetFile(file, ctx)) return false
    return isFinanceReconciliationMode(ctx) ||
      getFileExtension(file?.filename) === '.xlsx' ||
      getFileExtension(file?.filename) === '.xls' ||
      String(file?.filename || '').toLowerCase().endsWith('.sheet.json')
  },

  async mount(container, ctx) {
    let currentCtx = { ...ctx }
    let destroyed = false
    let genericModel = { tabs: [] }
    let model = {
      tabs: [],
      bankRows: [],
      invoiceRows: [],
      genericRows: [],
      discrepancies: [],
      discrepancyRows: [],
      kpis: {
        bankOutflowFen: 0,
        invoiceTotalFen: 0,
        genericTotalFen: 0,
        reconciledCount: 0,
        reconciledFen: 0,
        netVarianceFen: 0,
        anomalyCount: 0,
        highRiskCount: 0,
        mediumRiskCount: 0,
        bankCount: 0,
        invoiceCount: 0,
        genericCount: 0,
        isGenericOnly: false,
      },
    }

    const isFinanceMode = () => isFinanceReconciliationMode(currentCtx)

    const viewState = {
      activeTabId: '',
      filterMode: 'all',
      searchQuery: '',
      searchDraft: '',
      searchTimer: null,
      renderLimit: SHEET_RENDER_PAGE_SIZE,
      revealRow: null,
      loadError: '',
      sortBy: 'date',
      sortDir: 'asc',
      editingNoteRowKey: null,
      noteDraft: '',
      busyRowKeys: new Set(),
      exporting: false,
      uploading: false,
      loadedSignature: '',
    }

    const root = makeEl('div', 'sheet-workbench')
    root.id = 'sheet-workbench'
    container.replaceChildren(root)

    // Render minimal header actions into workspace-canvas toolbarActionsEl
    function syncHeaderActions() {
      const slot = currentCtx.toolbarActionsEl
      if (!slot) return
      slot.replaceChildren()
      if (!currentCtx.file?.isVirtualOpsCanvas && currentCtx.file?.id) {
        const dl = makeEl('a', 'canvas-tool-btn', '下载原文件')
        dl.id = 'btn-canvas-download'
        dl.href = currentCtx.getDownloadUrl(currentCtx.file.id)
        dl.target = '_blank'
        dl.rel = 'noopener'
        dl.setAttribute('download', '')
        slot.appendChild(dl)
      }
    }
    syncHeaderActions()

    function computeSourceSignature(c) {
      const primary = c?.file
      if (!primary) return ''
      const modeTag = isFinanceReconciliationMode(c) ? 'fin' : 'gen'
      const ext = getFileExtension(primary.filename)
      if (ext !== '.csv' || !isFinanceReconciliationMode(c)) {
        return `${modeTag}:${primary.id}:${primary.sha256 || primary.updatedAt || ''}`
      }
      const scope = resolveFileSpaceScope(primary)
      const pool = getPoolFilesForScope(c, scope)
        .filter((f) => f && getFileExtension(f.filename) === '.csv')
        .map((f) => `${f.id}:${f.sha256 || f.updatedAt || ''}`)
        .sort()
        .join('|')
      return `${modeTag}:${primary.id}::${pool}`
    }

    function describeLoadError(err) {
      if (err?.code === 'legacy_xls_format') return err.message
      if (err?.code === 'zip_limit_exceeded') {
        return '表格文件解压后体积异常，已拒绝打开以保护浏览器（请确认文件来源）'
      }
      return `无法解析该表格文件：${err?.message || '未知错误'}`
    }

    function resetPaging() {
      viewState.renderLimit = SHEET_RENDER_PAGE_SIZE
    }

    /** Never rejects: failures surface as a visible, retryable error banner instead of an unhandled rejection. */
    async function loadAndReconcile() {
      const signature = computeSourceSignature(currentCtx)
      const financeMode = isFinanceMode()
      try {
        const sources = await loadSheetSourcesForContext(currentCtx)
        if (destroyed) return
        if (financeMode) {
          model = buildReconciliationModel(sources)
          genericModel = { tabs: [] }
        } else {
          genericModel = buildGenericSpreadsheetModel(sources)
          model = buildReconciliationModel([])
        }
        viewState.loadError = ''
      } catch (err) {
        if (destroyed) return
        model = buildReconciliationModel([])
        genericModel = { tabs: [] }
        viewState.loadError = describeLoadError(err)
        currentCtx.showToast?.(viewState.loadError, 'warn', 4500)
      }
      viewState.loadedSignature = signature
      const tabs = financeMode ? model.tabs : genericModel.tabs
      if (!tabs.some((t) => t.id === viewState.activeTabId)) {
        viewState.activeTabId = tabs[0]?.id || ''
      }
    }

    async function handleUploadSheetFiles(fileList) {
      let picked = Array.from(fileList || []).filter((f) => {
        const ext = getFileExtension(f?.name)
        return ext === '.csv' || ext === '.xlsx' || ext === '.xls'
      })
      if (picked.length === 0) {
        currentCtx.showToast?.('请选择 .csv 或 .xlsx 格式的财务表格文件', 'warn')
        return
      }
      // Legacy binary .xls (OLE2) cannot be parsed in the browser: ask for .xlsx before uploading.
      const legacy = []
      const accepted = []
      for (const f of picked) {
        if (getFileExtension(f?.name) === '.xls' && typeof f.slice === 'function') {
          try {
            const head = new Uint8Array(await f.slice(0, 4).arrayBuffer())
            if (isLegacyXlsBuffer(head)) {
              legacy.push(f)
              continue
            }
          } catch {
            // fall through: let the normal path surface any error
          }
        }
        accepted.push(f)
      }
      if (legacy.length > 0) {
        currentCtx.showToast?.(`${legacy.map((f) => f.name).join('、')}：请先将 .xls 另存为 .xlsx 后上传`, 'warn', 4500)
      }
      picked = accepted
      if (picked.length === 0) return
      if (typeof currentCtx.uploadFiles !== 'function') {
        currentCtx.showToast?.('当前环境暂不支持快捷上传，请使用项目空间上传', 'warn')
        return
      }
      viewState.uploading = true
      render()
      try {
        await currentCtx.uploadFiles(picked)
      } catch (err) {
        currentCtx.showToast?.(err?.message || '上传表格失败，请重试', 'warn')
      } finally {
        viewState.uploading = false
        if (!destroyed) render()
      }
    }

    async function handleExportXlsx() {
      if (viewState.exporting) return
      viewState.exporting = true
      render()
      try {
        const base = String(currentCtx.file?.filename || '工作簿').replace(/\.[^.]+$/, '')
        if (!isFinanceMode()) {
          const sheets = (genericModel.tabs || []).map((t) => ({
            name: t.name,
            rows: t.rawRows || [],
          }))
          const bytes = await buildXlsxWorkbookBuffer(sheets.length > 0 ? sheets : [{ name: 'Sheet1', rows: [] }])
          triggerBytesDownload(
            bytes,
            `${base}.xlsx`,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          )
          currentCtx.showToast?.('已导出 .xlsx 工作簿', 'info')
        } else {
          const sheets = buildWorkbookSheetsForExport(model, currentCtx.project?.title || currentCtx.file?.filename)
          const bytes = await buildXlsxWorkbookBuffer(sheets)
          triggerBytesDownload(
            bytes,
            `${base}_对账报告.xlsx`,
            'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
          )
          currentCtx.showToast?.('已导出多表 .xlsx 对账报告', 'info')
        }
      } catch (err) {
        currentCtx.showToast?.(err?.message || '导出 .xlsx 失败', 'warn')
      } finally {
        viewState.exporting = false
        if (!destroyed) render()
      }
    }

    function handleExportCsv() {
      try {
        const base = String(currentCtx.file?.filename || '数据明细').replace(/\.[^.]+$/, '')
        if (!isFinanceMode()) {
          const activeTab = genericModel.tabs.find((t) => t.id === viewState.activeTabId) || genericModel.tabs[0]
          const headers = activeTab?.headers || []
          const rows = (activeTab?.rows || []).map((r) => r.cells)
          const bytes = exportRowsToCsvBytes(rows, headers)
          const tabSuffix = activeTab?.name && genericModel.tabs.length > 1 ? `_${activeTab.name}` : ''
          triggerBytesDownload(bytes, `${base}${tabSuffix}.csv`, 'text/csv;charset=utf-8')
          currentCtx.showToast?.('已导出 UTF-8 CSV 表格', 'info')
          return
        }
        const activeTab = model.tabs.find((t) => t.id === viewState.activeTabId) || model.tabs[0]
        const { headers, rows } = buildCsvExportForActiveTab(activeTab, model)
        const bytes = exportRowsToCsvBytes(rows, headers)
        const tabSuffix = activeTab?.name ? `_${activeTab.name}` : ''
        triggerBytesDownload(bytes, `${base}${tabSuffix}.csv`, 'text/csv;charset=utf-8')
        currentCtx.showToast?.('已导出 UTF-8 CSV 明细表', 'info')
      } catch (err) {
        currentCtx.showToast?.(err?.message || '导出 .csv 失败', 'warn')
      }
    }

    async function handleToggleStageRow(row, explicitNote) {
      if (!row || viewState.busyRowKeys.has(row.rowKey)) return
      const openAnns = getAllActiveAnnotations(currentCtx)
      const existing = findAnnotationForRow(row, openAnns, currentCtx.file?.id)

      viewState.busyRowKeys.add(row.rowKey)
      render()
      try {
        if (existing) {
          await currentCtx.updateAnnotation(existing.id, { status: 'dismissed' })
          viewState.editingNoteRowKey = null
          viewState.noteDraft = ''
        } else {
          const targetId = row.sourceFileId || currentCtx.file?.id
          if (!targetId) {
            currentCtx.showToast?.('未找到行所属文件，无法暂存标记', 'warn')
            return
          }
          const targetScope = row.sourceSpaceScope || currentCtx.spaceScope || 'project'
          const targetKind = isSharedSpaceScope(targetScope) ? 'space_file' : 'file'
          const anomalySummary = row.anomalies?.length
            ? row.anomalies.map((a) => a.label).join('、')
            : row.reconcileStatus === 'reconciled'
              ? '已平账复核'
              : '未平账待核'
          const exactText = `${row.rowId} · ${row.counterparty || '未填户名'} · ${formatFenToYuan(row.amountFen)} · ${anomalySummary}`
          const comment = typeof explicitNote === 'string' && explicitNote.trim() ? explicitNote.trim() : undefined

          await currentCtx.createAnnotation({
            anchor: {
              targetKind,
              targetId,
              locator: {
                kind: 'cell_range',
                cellRef: row.rowId,
                sectionTitle: row.sheetName,
                exact: exactText.slice(0, 1900),
                custom: {
                  sheetId: row.sheetId,
                  sheetName: row.sheetName,
                  rowId: row.rowId,
                  rowKey: row.rowKey,
                  counterparty: row.counterparty,
                  amountFen: row.amountFen,
                  varianceFen: row.varianceFen,
                  anomalyTypes: (row.anomalies || []).map((a) => a.type),
                },
              },
            },
            presetId: 'verify_fact',
            comment,
          })
          viewState.editingNoteRowKey = null
          viewState.noteDraft = ''
        }
      } catch (err) {
        if (isQuotaGateError(err)) {
          currentCtx.showToast?.(
            err?.message || '当前账户额度已受限，暂无法新增待核标记（仍可导出报表）',
            'warn',
            4500,
          )
          currentCtx.onQuotaBlocked?.(err)
        } else {
          currentCtx.showToast?.(err?.message || '标记状态更新失败，请重试', 'warn')
        }
      } finally {
        viewState.busyRowKeys.delete(row.rowKey)
        if (!destroyed) render()
      }
    }

    function buildKpiStrip(kpis) {
      const strip = makeEl('section', 'sheet-kpi-strip')
      strip.id = 'sheet-kpi-strip'
      strip.setAttribute('aria-label', '对账核心指标汇总')

      const cards = [
        {
          id: 'kpi-bank-outflow',
          label: kpis.isGenericOnly ? '数据汇总金额' : '银行支出总额',
          value: formatFenToYuan(kpis.isGenericOnly ? kpis.genericTotalFen : kpis.bankOutflowFen),
          sub: kpis.isGenericOnly ? `${kpis.genericCount} 条记录` : `${kpis.bankCount} 笔银行支出`,
          cls: '',
        },
        {
          id: 'kpi-invoice-total',
          label: '发票/报销总额',
          value: formatFenToYuan(kpis.invoiceTotalFen),
          sub: `${kpis.invoiceCount} 笔票据与报销`,
          cls: '',
        },
        {
          id: 'kpi-reconciled',
          label: '已平账金额',
          value: formatFenToYuan(kpis.reconciledFen),
          sub: `已平账 ${kpis.reconciledCount} 笔`,
          cls: kpis.reconciledCount > 0 ? 'is-balanced' : '',
        },
        {
          id: 'kpi-net-variance',
          label: '未平账净差额',
          value: formatFenToYuan(kpis.netVarianceFen, { signed: true }),
          sub: kpis.netVarianceFen === 0 ? '借贷总额已平衡' : '流水与台账差额',
          cls: kpis.netVarianceFen === 0 ? 'is-balanced' : 'is-variance',
        },
        {
          id: 'kpi-anomaly-count',
          label: '待核异常项数',
          value: `${kpis.anomalyCount} 项`,
          sub:
            kpis.anomalyCount > 0
              ? `高风险 ${kpis.highRiskCount} · 中风险 ${kpis.mediumRiskCount}`
              : '未发现规则异常',
          cls: kpis.highRiskCount > 0 ? 'is-variance' : kpis.mediumRiskCount > 0 ? 'is-warn' : 'is-balanced',
        },
      ]

      for (const c of cards) {
        const card = makeEl('div', `sheet-kpi-card${c.cls ? ` ${c.cls}` : ''}`)
        card.id = c.id
        card.append(
          makeEl('span', 'sheet-kpi-label', c.label),
          makeEl('strong', 'sheet-kpi-value', c.value),
          makeEl('span', 'sheet-kpi-sub', c.sub),
        )
        strip.appendChild(card)
      }
      return strip
    }

    function buildSortHeader(label, sortField, alignClass = '') {
      const th = makeEl('th', alignClass)
      const isSorted = viewState.sortBy === sortField
      const arrow = isSorted ? (viewState.sortDir === 'asc' ? ' ↑' : ' ↓') : ''
      const btn = makeEl('button', `sheet-sort-btn${isSorted ? ' is-sorted' : ''}`, `${label}${arrow}`)
      btn.type = 'button'
      btn.dataset.sortField = sortField
      btn.addEventListener('click', () => {
        if (viewState.sortBy === sortField) {
          viewState.sortDir = viewState.sortDir === 'asc' ? 'desc' : 'asc'
        } else {
          viewState.sortBy = sortField
          viewState.sortDir = sortField === 'amountFen' || sortField === 'varianceFen' ? 'desc' : 'asc'
        }
        resetPaging()
        render()
      })
      th.appendChild(btn)
      return th
    }

    function renderStageActionCell(td, row, isStaged, existingAnn) {
      const wrap = makeEl('div', 'sheet-stage-cell')
      const busy = viewState.busyRowKeys.has(row.rowKey)

      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.className = 'sheet-row-check'
      cb.checked = isStaged
      cb.disabled = busy
      cb.setAttribute('aria-label', `标记 ${row.rowId} 待核`)
      cb.addEventListener('change', () => {
        void handleToggleStageRow(row)
      })

      const stageBtn = makeEl(
        'button',
        `sheet-stage-btn${isStaged ? ' is-staged' : ''}`,
        busy ? '处理中…' : isStaged ? '已标待核' : '标记待核',
      )
      stageBtn.type = 'button'
      stageBtn.disabled = busy
      stageBtn.dataset.stageRowId = row.rowId
      stageBtn.addEventListener('click', () => {
        void handleToggleStageRow(row)
      })

      wrap.append(cb, stageBtn)

      if (!busy) {
        const noteBtn = makeEl('button', 'sheet-note-btn', '备注')
        noteBtn.type = 'button'
        noteBtn.title = isStaged ? '编辑核验备注' : '附带简短核验备注并标记待核'
        noteBtn.addEventListener('click', () => {
          viewState.editingNoteRowKey =
            viewState.editingNoteRowKey === row.rowKey ? null : row.rowKey
          viewState.noteDraft = existingAnn?.comment || ''
          render()
        })
        wrap.appendChild(noteBtn)
      }

      td.appendChild(wrap)

      if (existingAnn?.comment) {
        td.appendChild(makeEl('div', 'sheet-cell-sub', `备注：${existingAnn.comment}`))
      }

      if (viewState.editingNoteRowKey === row.rowKey) {
        const submitNote = async () => {
          const clean = String(viewState.noteDraft || '').trim()
          if (isStaged && existingAnn) {
            if (viewState.busyRowKeys.has(row.rowKey)) return
            viewState.busyRowKeys.add(row.rowKey)
            render()
            try {
              await currentCtx.updateAnnotation(existingAnn.id, { comment: clean || null })
              viewState.editingNoteRowKey = null
              viewState.noteDraft = ''
            } catch (err) {
              currentCtx.showToast?.(err?.message || '更新备注失败，请重试', 'warn')
            } finally {
              viewState.busyRowKeys.delete(row.rowKey)
              if (!destroyed) render()
            }
            return
          }
          await handleToggleStageRow(row, clean)
        }
        const pop = makeEl('div', 'sheet-note-popover')
        const input = document.createElement('input')
        input.type = 'text'
        input.className = 'sheet-note-input'
        input.placeholder = '输入核验备注…'
        input.maxLength = 120
        input.value = viewState.noteDraft
        input.addEventListener('input', (e) => {
          viewState.noteDraft = e.target.value || ''
        })
        input.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault()
            void submitNote()
          } else if (e.key === 'Escape') {
            viewState.editingNoteRowKey = null
            render()
          }
        })
        const okBtn = makeEl('button', 'sheet-stage-btn', '确定')
        okBtn.type = 'button'
        okBtn.addEventListener('click', () => {
          void submitNote()
        })
        pop.append(input, okBtn)
        td.appendChild(pop)
      }
    }

    function getCompactAnomalyPill(row) {
      if (row.reconcileStatus === 'reconciled') {
        return { label: '已平账', cls: 'status-reconciled', severity: '' }
      }
      const primary = row.anomalies?.[0]
      if (!primary) {
        return { label: '未匹配', cls: 'status-unreconciled', severity: '' }
      }
      if (primary.type === 'amount_diff') {
        return {
          label: `金额不符 ${formatFenToYuan(row.varianceFen, { signed: true })}`,
          cls: 'status-anomaly',
          severity: primary.severity,
        }
      }
      const shortLabels = {
        missing_voucher: row.sheetId === 'bank' ? '无票支出' : '缺失凭证',
        duplicate: '重复报销',
        tax_mismatch: '税率异常',
        cutoff_or_threshold: '跨期/大额',
      }
      return {
        label: shortLabels[primary.type] || primary.label,
        cls: 'status-anomaly',
        severity: primary.severity,
      }
    }

    function renderAnomalyCell(td, row) {
      td.className = 'col-status'
      const list = makeEl('div', 'sheet-anomaly-list')
      const badge = getCompactAnomalyPill(row)
      if (row.reconcileStatus === 'reconciled') {
        list.appendChild(makeEl('span', 'sheet-status-pill status-reconciled', '已平账'))
      } else if (row.anomalies && row.anomalies.length > 0) {
        const pill = makeEl(
          'span',
          `sheet-status-pill sev-${badge.severity || 'high'}`,
          badge.label,
        )
        const fullReasons = row.anomalies
          .map((a) => (a.reason ? `${a.label}：${a.reason}` : a.label))
          .join('；')
        if (fullReasons) {
          pill.title = fullReasons
          td.title = fullReasons
        }
        list.appendChild(pill)
      } else {
        list.appendChild(makeEl('span', 'sheet-status-pill status-unreconciled', '未匹配'))
      }
      td.appendChild(list)
    }

    function appendMobileMeta(tdCp, row, refLabel) {
      const meta = makeEl('div', 'sheet-mobile-meta')
      meta.appendChild(makeEl('span', 'sheet-nowrap-token', row.rowId))
      meta.appendChild(document.createTextNode(' · '))
      meta.appendChild(makeEl('span', 'sheet-nowrap-token', row.date || '—'))
      if (refLabel) {
        meta.appendChild(makeEl('div', 'sheet-mobile-ref', refLabel))
      }
      tdCp.appendChild(meta)
    }

    function renderTable(activeTab, openAnnotations) {
      const scroll = makeEl('div', 'sheet-table-scroll')
      scroll.id = 'sheet-table-wrap'

      const annotationIndex = buildAnnotationIndex(openAnnotations)
      const stagedRowKeys = new Set()
      for (const row of activeTab?.rows || []) {
        if (findAnnotationForRow(row, annotationIndex, currentCtx.file?.id)) {
          stagedRowKeys.add(row.rowKey)
        }
      }

      const filtered = filterLedgerRows(activeTab?.rows || [], {
        filter: viewState.filterMode,
        search: viewState.searchQuery,
        stagedRowKeys,
      })
      const sorted = sortLedgerRows(filtered, viewState.sortBy, viewState.sortDir)

      // Make sure a row we are asked to reveal (locate / focusAnchor) falls inside the rendered page.
      if (viewState.revealRow) {
        const { rowKey, rowId } = viewState.revealRow
        const at = sorted.findIndex((r) => (rowKey ? r.rowKey === rowKey : r.rowId === rowId))
        if (at >= viewState.renderLimit) {
          viewState.renderLimit = at + 1 + Math.floor(SHEET_RENDER_PAGE_SIZE / 5)
        }
        viewState.revealRow = null
      }
      const rendered = sorted.length > viewState.renderLimit ? sorted.slice(0, viewState.renderLimit) : sorted

      const table = makeEl('table', `sheet-ledger-table kind-${activeTab?.kind || 'bank'}`)
      table.id = 'sheet-ledger-table'

      const thead = document.createElement('thead')
      const headTr = document.createElement('tr')

      if (activeTab?.kind === 'generic') {
        const headers = activeTab.rawHeaders || []
        let markedCp = false
        let markedAmount = false
        for (let idx = 0; idx < headers.length; idx += 1) {
          const h = headers[idx]
          const isNumericCol = /金额|税|价|费|amount|total|tax/i.test(h)
          const cls = isNumericCol
            ? (!markedAmount ? ((markedAmount = true), 'is-num col-amount') : 'is-num col-extra')
            : (!markedCp ? ((markedCp = true), 'col-cp') : 'col-extra')
          headTr.appendChild(makeEl('th', cls, h))
        }
        headTr.appendChild(buildSortHeader('核对状态', 'reconcileStatus', 'col-status'))
        headTr.appendChild(makeEl('th', 'col-actions-head', '操作'))
      } else if (activeTab?.kind === 'discrepancy') {
        headTr.appendChild(buildSortHeader('异常单号', 'rowId', 'col-id'))
        headTr.appendChild(buildSortHeader('日期', 'date', 'col-date'))
        headTr.appendChild(buildSortHeader('对方户名', 'counterparty', 'col-cp'))
        headTr.appendChild(buildSortHeader('涉及金额', 'amountFen', 'is-num col-amount'))
        headTr.appendChild(buildSortHeader('核对状态', 'varianceFen', 'col-status'))
        headTr.appendChild(makeEl('th', 'col-ref', '审计说明'))
        headTr.appendChild(makeEl('th', 'col-actions-head', '操作'))
      } else if (activeTab?.kind === 'invoice') {
        headTr.appendChild(buildSortHeader('单号', 'rowId', 'col-id'))
        headTr.appendChild(buildSortHeader('开票日期', 'date', 'col-date'))
        headTr.appendChild(buildSortHeader('收款方 / 摘要', 'counterparty', 'col-cp'))
        headTr.appendChild(buildSortHeader('金额', 'amountFen', 'is-num col-amount'))
        headTr.appendChild(buildSortHeader('核对状态', 'reconcileStatus', 'col-status'))
        headTr.appendChild(makeEl('th', 'col-ref', '发票 / 关联'))
        headTr.appendChild(makeEl('th', 'col-actions-head', '操作'))
      } else {
        headTr.appendChild(buildSortHeader('流水号', 'rowId', 'col-id'))
        headTr.appendChild(buildSortHeader('交易日期', 'date', 'col-date'))
        headTr.appendChild(buildSortHeader('对方户名 / 摘要', 'counterparty', 'col-cp'))
        headTr.appendChild(buildSortHeader('金额', 'amountFen', 'is-num col-amount'))
        headTr.appendChild(buildSortHeader('核对状态', 'reconcileStatus', 'col-status'))
        headTr.appendChild(makeEl('th', 'col-ref', '关联单号'))
        headTr.appendChild(makeEl('th', 'col-actions-head', '操作'))
      }

      thead.appendChild(headTr)
      table.appendChild(thead)

      const tbody = document.createElement('tbody')
      if (sorted.length === 0) {
        const emptyTr = document.createElement('tr')
        const td = makeEl('td', 'sheet-table-empty', '当前筛选条件下暂无匹配记录')
        td.colSpan = headTr.children.length || 7
        emptyTr.appendChild(td)
        tbody.appendChild(emptyTr)
      } else {
        for (const row of rendered) {
          const existingAnn = findAnnotationForRow(row, annotationIndex, currentCtx.file?.id)
          const isStaged = Boolean(existingAnn)
          const isAnom = row.reconcileStatus === 'anomaly' || (row.anomalies && row.anomalies.length > 0)
          const tr = makeEl(
            'tr',
            `sheet-row${isAnom ? ' is-anomaly' : ''}${isStaged ? ' is-staged' : ''}`,
          )
          tr.dataset.rowId = row.rowId
          tr.dataset.rowKey = row.rowKey

          if (activeTab?.kind === 'generic') {
            const headers = activeTab.rawHeaders || []
            let markedCp = false
            let markedAmount = false
            for (let idx = 0; idx < headers.length; idx += 1) {
              const h = headers[idx]
              const isNumericCol = /金额|税|价|费|amount|total|tax/i.test(h)
              const cls = isNumericCol
                ? (!markedAmount ? ((markedAmount = true), 'is-num col-amount') : 'is-num col-extra')
                : (!markedCp ? ((markedCp = true), 'col-cp') : 'col-extra')
              const cellTd = makeEl('td', cls, row.rawCells?.[h] ?? '')
              if (cls === 'col-cp') {
                appendMobileMeta(cellTd, row, '')
              }
              tr.appendChild(cellTd)
            }
            const tdStatus = document.createElement('td')
            renderAnomalyCell(tdStatus, row)
            tr.appendChild(tdStatus)
          } else if (activeTab?.kind === 'discrepancy') {
            const idTd = makeEl('td', 'sheet-cell-id col-id', row.rowId)
            idTd.title = row.rowId
            tr.appendChild(idTd)
            tr.appendChild(makeEl('td', 'sheet-cell-date col-date', row.date || '—'))

            const tdCp = makeEl('td', 'sheet-cell-cp col-cp', row.counterparty || '—')
            if (row.matchedPartnerId) {
              tdCp.appendChild(makeEl('div', 'sheet-cell-sub', `关联 ${row.matchedPartnerId}`))
            }
            appendMobileMeta(tdCp, row, row.matchedPartnerId ? `关联 ${row.matchedPartnerId}` : '')
            tr.appendChild(tdCp)

            tr.appendChild(makeEl('td', 'is-num col-amount', formatFenToYuan(row.amountFen)))

            const tdStatus = makeEl('td', 'col-status')
            const list = makeEl('div', 'sheet-anomaly-list')
            const anom = row.anomalies?.[0]
            if (anom) {
              const diffText = row.varianceFen === 0
                ? ''
                : ` ${formatFenToYuan(row.varianceFen, { signed: true })}`
              const pill = makeEl(
                'span',
                `sheet-status-pill sev-${anom.severity}`,
                `${anom.label}${diffText}`,
              )
              pill.title = row.summary || anom.reason || anom.label
              list.appendChild(pill)
            }
            tdStatus.appendChild(list)
            if (row.summary) tdStatus.title = row.summary
            tr.appendChild(tdStatus)

            const tdRef = makeEl('td', 'sheet-cell-summary col-ref', row.summary || '—')
            if (row.summary) tdRef.title = row.summary
            tr.appendChild(tdRef)
          } else if (activeTab?.kind === 'invoice') {
            const idTd = makeEl('td', 'sheet-cell-id col-id', row.rowId)
            idTd.title = row.rowId
            tr.appendChild(idTd)
            tr.appendChild(makeEl('td', 'sheet-cell-date col-date', row.date || '—'))

            const tdCp = makeEl('td', 'sheet-cell-cp col-cp', row.counterparty || '—')
            if (row.summary) {
              const sub = makeEl('div', 'sheet-cell-sub', row.summary)
              sub.title = row.summary
              tdCp.appendChild(sub)
            }
            appendMobileMeta(
              tdCp,
              row,
              row.invoiceNo ? `发票 ${row.invoiceNo}` : '发票缺失',
            )
            tr.appendChild(tdCp)

            const tdAmt = makeEl('td', 'is-num col-amount', formatFenToYuan(row.amountFen))
            if (row.taxRateBps !== null) {
              tdAmt.title = `税率 ${formatTaxRateBps(row.taxRateBps)}${row.taxFen !== null ? ` · 税额 ${formatFenToYuan(row.taxFen)}` : ''}`
            }
            tr.appendChild(tdAmt)

            const tdStatus = document.createElement('td')
            renderAnomalyCell(tdStatus, row)
            tr.appendChild(tdStatus)

            const tdRef = makeEl('td', 'sheet-cell-id col-ref', row.invoiceNo || '缺失')
            if (!row.invoiceNo && row.hasInvoiceColumn) {
              tdRef.style.color = '#b91c1c'
            }
            if (row.matchedPartnerId) {
              tdRef.title = `关联流水 ${row.matchedPartnerId}`
            }
            tr.appendChild(tdRef)
          } else {
            const idTd = makeEl('td', 'sheet-cell-id col-id', row.rowId)
            idTd.title = row.rowId
            tr.appendChild(idTd)
            tr.appendChild(makeEl('td', 'sheet-cell-date col-date', row.date || '—'))

            const tdCp = makeEl('td', 'sheet-cell-cp col-cp', row.counterparty || '—')
            if (row.summary) {
              const sub = makeEl('div', 'sheet-cell-sub', row.summary)
              sub.title = row.summary
              tdCp.appendChild(sub)
            }
            appendMobileMeta(
              tdCp,
              row,
              row.matchedPartnerId ? `关联 ${row.matchedPartnerId}` : '无关联发票',
            )
            tr.appendChild(tdCp)

            tr.appendChild(makeEl('td', 'is-num col-amount', formatFenToYuan(row.amountFen)))

            const tdStatus = document.createElement('td')
            renderAnomalyCell(tdStatus, row)
            tr.appendChild(tdStatus)

            const refTd = makeEl('td', 'sheet-cell-id col-ref', row.matchedPartnerId || '—')
            if (row.matchedPartnerId) refTd.title = row.matchedPartnerId
            tr.appendChild(refTd)
          }

          const tdStage = makeEl('td', 'col-actions')
          renderStageActionCell(tdStage, row, isStaged, existingAnn)
          tr.appendChild(tdStage)

          tbody.appendChild(tr)
        }

        if (rendered.length < sorted.length) {
          const moreTr = document.createElement('tr')
          const moreTd = makeEl('td', 'sheet-table-empty')
          moreTd.colSpan = headTr.children.length || 7
          const moreBtn = makeEl(
            'button',
            'sheet-btn',
            `显示更多（已渲染 ${rendered.length} / ${sorted.length} 行）`,
          )
          moreBtn.type = 'button'
          moreBtn.id = 'btn-sheet-show-more'
          moreBtn.addEventListener('click', () => {
            viewState.renderLimit += SHEET_RENDER_PAGE_SIZE
            render()
          })
          moreTd.appendChild(moreBtn)
          moreTr.appendChild(moreTd)
          tbody.appendChild(moreTr)
        }
      }

      table.appendChild(tbody)
      scroll.appendChild(table)
      return { scroll, visibleCount: sorted.length, totalCount: activeTab?.rows?.length || 0, stagedCount: stagedRowKeys.size }
    }

    function renderGenericSpreadsheet(hadSearchFocus) {
      root.className = 'sheet-workbench is-generic-sheet'
      const tabs = genericModel.tabs || []
      const activeTab = tabs.find((t) => t.id === viewState.activeTabId) || tabs[0] || null
      const frag = document.createDocumentFragment()

      // 1. Clean Generic Toolbar (ZERO finance KPI jargon, ZERO "上传表格")
      const toolbar = makeEl('header', 'sheet-toolbar is-generic')
      toolbar.id = 'sheet-toolbar'

      const titleWrap = makeEl('div', 'sheet-toolbar-title-wrap')
      const displayTitle = String(currentCtx.file?.filename || '电子表格').replace(/\.(xlsx|xls|csv|sheet\.json|json)$/i, '')
      titleWrap.appendChild(makeEl('h2', 'sheet-toolbar-title', displayTitle))
      const rowTotal = activeTab?.rows?.length || 0
      const colTotal = activeTab?.headers?.length || 0
      const metaText =
        tabs.length > 0
          ? `${tabs.length} 张工作表 · ${rowTotal} 行 × ${colTotal} 列`
          : '空工作簿'
      titleWrap.appendChild(makeEl('span', 'sheet-toolbar-sub', metaText))

      const actions = makeEl('div', 'sheet-toolbar-actions')

      const searchBox = makeEl('div', 'sheet-search-box')
      const searchInput = document.createElement('input')
      searchInput.type = 'search'
      searchInput.id = 'sheet-search-input'
      searchInput.className = 'sheet-search-input'
      searchInput.placeholder = '搜索表格内容…'
      searchInput.value = viewState.searchDraft
      searchInput.addEventListener('input', (e) => {
        viewState.searchDraft = e.target.value || ''
        if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
        const applySearch = () => {
          viewState.searchTimer = null
          if (destroyed) return
          viewState.searchQuery = viewState.searchDraft
          resetPaging()
          render()
          const refocused = root.querySelector('#sheet-search-input')
          if (refocused) {
            refocused.focus()
            const len = refocused.value.length
            try {
              refocused.setSelectionRange(len, len)
            } catch {
              // ignore
            }
          }
        }
        const tabRowCount = activeTab?.rows?.length || 0
        if (tabRowCount <= SEARCH_DEBOUNCE_MIN_ROWS) {
          applySearch()
          return
        }
        viewState.searchTimer = setTimeout(applySearch, SEARCH_DEBOUNCE_MS)
      })
      searchBox.appendChild(searchInput)
      if (viewState.searchDraft) {
        const clr = makeEl('button', 'sheet-search-clear', '×')
        clr.type = 'button'
        clr.setAttribute('aria-label', '清空搜索')
        clr.addEventListener('click', () => {
          if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
          viewState.searchTimer = null
          viewState.searchQuery = ''
          viewState.searchDraft = ''
          resetPaging()
          render()
        })
        searchBox.appendChild(clr)
      }

      const exportCsvBtn = makeEl('button', 'sheet-btn', '导出 .csv')
      exportCsvBtn.type = 'button'
      exportCsvBtn.id = 'btn-sheet-export-csv'
      exportCsvBtn.addEventListener('click', handleExportCsv)

      const exportXlsxBtn = makeEl('button', 'sheet-btn is-primary', viewState.exporting ? '生成中…' : '导出 .xlsx')
      exportXlsxBtn.type = 'button'
      exportXlsxBtn.id = 'btn-sheet-export-xlsx'
      exportXlsxBtn.disabled = viewState.exporting
      exportXlsxBtn.addEventListener('click', () => void handleExportXlsx())

      actions.append(searchBox, exportCsvBtn, exportXlsxBtn)
      toolbar.append(titleWrap, actions)
      frag.appendChild(toolbar)

      if (viewState.loadError) {
        const banner = makeEl('div', 'sheet-table-empty sheet-load-error', viewState.loadError)
        banner.id = 'sheet-load-error'
        banner.setAttribute('role', 'alert')
        banner.style.color = '#b91c1c'
        const retry = makeEl('button', 'sheet-btn', '重试')
        retry.type = 'button'
        retry.id = 'btn-sheet-load-retry'
        retry.style.marginLeft = '12px'
        retry.addEventListener('click', () => {
          void loadAndReconcile().then(() => {
            if (!destroyed) render()
          })
        })
        banner.appendChild(retry)
        frag.appendChild(banner)
        root.replaceChildren(frag)
        return
      }

      // 2. Clean Sheet Tabs (ZERO KPI strip, ZERO finance filter pills)
      if (tabs.length > 0) {
        const controls = makeEl('div', 'sheet-controls-row is-generic')
        const tabsBar = makeEl('div', 'sheet-tabs-bar')
        tabsBar.id = 'sheet-tabs-bar'
        tabsBar.setAttribute('role', 'tablist')
        tabsBar.setAttribute('aria-label', '工作表切换')

        for (const tab of tabs) {
          const isActive = activeTab && tab.id === activeTab.id
          const btn = makeEl('button', `sheet-tab-btn${isActive ? ' is-active' : ''}`)
          btn.type = 'button'
          btn.setAttribute('role', 'tab')
          btn.setAttribute('aria-selected', String(isActive))
          btn.dataset.sheetTabId = tab.id
          btn.appendChild(makeEl('span', '', tab.name))
          btn.appendChild(makeEl('span', 'sheet-tab-count', String(tab.rows.length)))
          btn.addEventListener('click', () => {
            viewState.activeTabId = tab.id
            resetPaging()
            render()
          })
          tabsBar.appendChild(btn)
        }
        controls.appendChild(tabsBar)
        if (activeTab?.titleBanner) {
          controls.appendChild(makeEl('span', 'sheet-generic-banner', activeTab.titleBanner))
        }
        frag.appendChild(controls)
      }

      // 3. Clean Read-Only Data Grid
      const scroll = makeEl('div', 'sheet-table-scroll is-generic')
      scroll.id = 'sheet-table-wrap'

      const q = String(viewState.searchQuery || '').trim().toLowerCase()
      const allRows = activeTab?.rows || []
      const filteredRows = q ? allRows.filter((r) => r.searchText.includes(q)) : allRows
      const renderedRows =
        filteredRows.length > viewState.renderLimit
          ? filteredRows.slice(0, viewState.renderLimit)
          : filteredRows

      const table = makeEl('table', 'sheet-ledger-table kind-readonly')
      table.id = 'sheet-ledger-table'

      const headers = activeTab?.headers || []
      const thead = document.createElement('thead')
      const headTr = document.createElement('tr')
      headTr.appendChild(makeEl('th', 'col-rownum', '#'))
      for (const h of headers) {
        headTr.appendChild(makeEl('th', 'col-generic-cell', h))
      }
      thead.appendChild(headTr)
      table.appendChild(thead)

      const tbody = document.createElement('tbody')
      if (filteredRows.length === 0) {
        const emptyTr = document.createElement('tr')
        const emptyTd = makeEl(
          'td',
          'sheet-table-empty',
          q ? '当前搜索条件下暂无匹配行' : '当前工作表暂无数据',
        )
        emptyTd.colSpan = Math.max(2, headers.length + 1)
        emptyTr.appendChild(emptyTd)
        tbody.appendChild(emptyTr)
      } else {
        for (const row of renderedRows) {
          const tr = makeEl('tr', 'sheet-row')
          tr.dataset.rowIndex = String(row.rowIndex)
          tr.appendChild(makeEl('td', 'col-rownum', String(row.rowIndex)))
          for (const cellVal of row.cells) {
            const td = makeEl('td', 'col-generic-cell', cellVal)
            if (cellVal.length > 48) td.title = cellVal
            tr.appendChild(td)
          }
          tbody.appendChild(tr)
        }
        if (renderedRows.length < filteredRows.length) {
          const moreTr = document.createElement('tr')
          const moreTd = makeEl('td', 'sheet-table-empty')
          moreTd.colSpan = Math.max(2, headers.length + 1)
          const moreBtn = makeEl(
            'button',
            'sheet-btn',
            `显示更多（已渲染 ${renderedRows.length} / ${filteredRows.length} 行）`,
          )
          moreBtn.type = 'button'
          moreBtn.id = 'btn-sheet-show-more'
          moreBtn.addEventListener('click', () => {
            viewState.renderLimit += SHEET_RENDER_PAGE_SIZE
            render()
          })
          moreTd.appendChild(moreBtn)
          moreTr.appendChild(moreTd)
          tbody.appendChild(moreTr)
        }
      }

      table.appendChild(tbody)
      scroll.appendChild(table)
      frag.appendChild(scroll)

      // 4. Clean Generic Footer (ZERO finance reconciliation copy)
      const footer = makeEl('footer', 'sheet-status-footer is-generic')
      footer.append(
        makeEl(
          'span',
          '',
          `当前工作表：${activeTab?.name || '—'} · 显示 ${filteredRows.length} / ${allRows.length} 行${filteredRows.length > viewState.renderLimit ? `（已渲染前 ${viewState.renderLimit} 行）` : ''}`,
        ),
        makeEl('span', '', '只读表格预览'),
      )
      frag.appendChild(footer)

      root.replaceChildren(frag)
      if (hadSearchFocus) {
        const again = root.querySelector('#sheet-search-input')
        if (again) {
          again.focus()
          try {
            again.setSelectionRange(again.value.length, again.value.length)
          } catch {
            // ignore
          }
        }
      }
    }

    function render() {
      if (destroyed) return
      const hadSearchFocus = Boolean(root.querySelector('#sheet-search-input:focus'))
      if (!isFinanceMode()) {
        renderGenericSpreadsheet(hadSearchFocus)
        return
      }
      root.className = 'sheet-workbench'
      const openAnnotations = getAllActiveAnnotations(currentCtx)
      const activeTab = model.tabs.find((t) => t.id === viewState.activeTabId) || model.tabs[0] || null
      root.classList.toggle('has-staged-bar', openAnnotations.length > 0)

      const frag = document.createDocumentFragment()

      // 1. Toolbar
      const toolbar = makeEl('header', 'sheet-toolbar')
      toolbar.id = 'sheet-toolbar'

      const titleWrap = makeEl('div', 'sheet-toolbar-title-wrap')
      const displayTitle = String(currentCtx.file?.filename || '月度对账工作台').replace(/\.(xlsx|xls|csv|sheet\.json|json)$/i, '')
      titleWrap.appendChild(makeEl('h2', 'sheet-toolbar-title', displayTitle))
      const subEl = makeEl(
        'span',
        'sheet-toolbar-sub',
        `精确到分 · ${model.tabs.length} 张工作表 · 已标记 ${openAnnotations.length} 项待核`,
      )
      subEl.title = '勾选或标记待核仅暂存至工作台，不消耗对话次数'
      titleWrap.appendChild(subEl)

      const actions = makeEl('div', 'sheet-toolbar-actions')

      const searchBox = makeEl('div', 'sheet-search-box')
      const searchInput = document.createElement('input')
      searchInput.type = 'search'
      searchInput.id = 'sheet-search-input'
      searchInput.className = 'sheet-search-input'
      searchInput.placeholder = '搜索单号、对方户名、发票号…'
      searchInput.value = viewState.searchDraft
      searchInput.addEventListener('input', (e) => {
        // Debounced: filtering + rebuilding a large ledger on every keystroke freezes the tab.
        viewState.searchDraft = e.target.value || ''
        if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
        const applySearch = () => {
          viewState.searchTimer = null
          if (destroyed) return
          viewState.searchQuery = viewState.searchDraft
          resetPaging()
          render()
          const refocused = root.querySelector('#sheet-search-input')
          if (refocused) {
            refocused.focus()
            const len = refocused.value.length
            try {
              refocused.setSelectionRange(len, len)
            } catch {
              // ignore
            }
          }
        }
        // Small ledgers filter instantly; only large ones (where each pass is expensive) are debounced.
        const tabRowCount = (model.tabs.find((t) => t.id === viewState.activeTabId) || model.tabs[0])?.rows?.length || 0
        if (tabRowCount <= SEARCH_DEBOUNCE_MIN_ROWS) {
          applySearch()
          return
        }
        viewState.searchTimer = setTimeout(applySearch, SEARCH_DEBOUNCE_MS)
      })
      searchBox.appendChild(searchInput)
      if (viewState.searchDraft) {
        const clr = makeEl('button', 'sheet-search-clear', '×')
        clr.type = 'button'
        clr.setAttribute('aria-label', '清空搜索')
        clr.addEventListener('click', () => {
          if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
          viewState.searchTimer = null
          viewState.searchQuery = ''
          viewState.searchDraft = ''
          resetPaging()
          render()
        })
        searchBox.appendChild(clr)
      }

      const fileInput = document.createElement('input')
      fileInput.type = 'file'
      fileInput.id = 'sheet-file-input'
      fileInput.accept = '.csv,.xlsx,.xls'
      fileInput.multiple = true
      fileInput.hidden = true
      fileInput.addEventListener('change', (e) => {
        const files = e.target.files
        if (files && files.length > 0) {
          void handleUploadSheetFiles(files)
        }
        e.target.value = ''
      })

      const uploadBtn = makeEl('button', 'sheet-btn', viewState.uploading ? '上传中…' : '上传表格')
      uploadBtn.type = 'button'
      uploadBtn.id = 'btn-sheet-upload'
      uploadBtn.disabled = viewState.uploading
      uploadBtn.addEventListener('click', () => fileInput.click())

      const exportCsvBtn = makeEl('button', 'sheet-btn', '导出 .csv')
      exportCsvBtn.type = 'button'
      exportCsvBtn.id = 'btn-sheet-export-csv'
      exportCsvBtn.addEventListener('click', handleExportCsv)

      const exportXlsxBtn = makeEl('button', 'sheet-btn is-primary', viewState.exporting ? '生成中…' : '导出 .xlsx')
      exportXlsxBtn.type = 'button'
      exportXlsxBtn.id = 'btn-sheet-export-xlsx'
      exportXlsxBtn.disabled = viewState.exporting
      exportXlsxBtn.addEventListener('click', () => void handleExportXlsx())

      actions.append(searchBox, fileInput, uploadBtn, exportCsvBtn, exportXlsxBtn)
      toolbar.append(titleWrap, actions)
      frag.appendChild(toolbar)

      if (viewState.loadError) {
        const banner = makeEl('div', 'sheet-table-empty sheet-load-error', viewState.loadError)
        banner.id = 'sheet-load-error'
        banner.setAttribute('role', 'alert')
        banner.style.color = '#b91c1c'
        const retry = makeEl('button', 'sheet-btn', '重试')
        retry.type = 'button'
        retry.id = 'btn-sheet-load-retry'
        retry.style.marginLeft = '12px'
        retry.addEventListener('click', () => {
          void loadAndReconcile().then(() => {
            if (!destroyed) render()
          })
        })
        banner.appendChild(retry)
        frag.appendChild(banner)
        root.replaceChildren(frag)
        return
      }

      // 2. 5-Card KPI Strip
      frag.appendChild(buildKpiStrip(model.kpis))

      // 3. Multi-sheet Tabs + Filter Pills
      const controls = makeEl('div', 'sheet-controls-row')
      const tabsBar = makeEl('div', 'sheet-tabs-bar')
      tabsBar.id = 'sheet-tabs-bar'
      tabsBar.setAttribute('role', 'tablist')
      tabsBar.setAttribute('aria-label', '对账工作表切换')

      for (const tab of model.tabs) {
        const isActive = activeTab && tab.id === activeTab.id
        const btn = makeEl('button', `sheet-tab-btn${isActive ? ' is-active' : ''}`)
        btn.type = 'button'
        btn.setAttribute('role', 'tab')
        btn.setAttribute('aria-selected', String(isActive))
        btn.dataset.sheetTabId = tab.id
        btn.appendChild(makeEl('span', '', tab.name))
        const countPill = makeEl(
          'span',
          `sheet-tab-count${tab.kind === 'discrepancy' && tab.rows.length > 0 ? ' is-alert' : ''}`,
          String(tab.rows.length),
        )
        btn.appendChild(countPill)
        btn.addEventListener('click', () => {
          viewState.activeTabId = tab.id
          resetPaging()
          render()
        })
        tabsBar.appendChild(btn)
      }

      const filtersBar = makeEl('div', 'sheet-filter-pills')
      filtersBar.id = 'sheet-filter-pills'
      const filterDefs = [
        { id: 'all', label: '全部' },
        { id: 'anomaly', label: '仅看异常' },
        { id: 'unreconciled', label: '未平账' },
        { id: 'staged', label: '已标待核' },
      ]
      for (const f of filterDefs) {
        const isSelected = viewState.filterMode === f.id
        const pill = makeEl('button', `sheet-filter-pill${isSelected ? ' is-active' : ''}`, f.label)
        pill.type = 'button'
        pill.dataset.sheetFilter = f.id
        pill.setAttribute('aria-pressed', String(isSelected))
        pill.addEventListener('click', () => {
          viewState.filterMode = f.id
          resetPaging()
          render()
        })
        filtersBar.appendChild(pill)
      }

      controls.append(tabsBar, filtersBar)
      frag.appendChild(controls)

      // 4. Spreadsheet-Grade Table
      const tableResult = renderTable(activeTab, openAnnotations)
      frag.appendChild(tableResult.scroll)

      // 5. Persistent Canvas-Level Staged Bar (visible whenever stagedCount > 0)
      if (openAnnotations.length > 0) {
        const allRowsFlat = model.tabs.flatMap((t) => t.rows || [])
        const firstAnn = openAnnotations[0]
        const firstMatchedRow =
          allRowsFlat.find((r) => findAnnotationForRow(r, [firstAnn], currentCtx.file?.id)) || null
        const stagedSummaryLabel =
          openAnnotations.length === 1 && firstMatchedRow
            ? `已标待核 1 笔 · ${firstMatchedRow.rowId} · ${formatFenToYuan(firstMatchedRow.amountFen)}`
            : `已标待核 ${openAnnotations.length} 条流水`

        const stagedBar = makeEl('div', 'sheet-canvas-staged-bar')
        stagedBar.id = 'sheet-canvas-staged-bar'
        stagedBar.setAttribute('role', 'region')
        stagedBar.setAttribute('aria-label', '待核流水暂存操作栏')

        const left = makeEl('div', 'sheet-canvas-staged-left')
        left.append(
          makeEl('span', 'sheet-canvas-staged-dot'),
          makeEl('span', 'sheet-canvas-staged-label', stagedSummaryLabel),
        )

        const right = makeEl('div', 'sheet-canvas-staged-actions')
        const locateBtn = makeEl('button', 'sheet-btn', '定位')
        locateBtn.type = 'button'
        locateBtn.id = 'btn-sheet-staged-locate'
        locateBtn.addEventListener('click', () => {
          if (firstMatchedRow) {
            const targetTab = model.tabs.find((t) =>
              (t.rows || []).some((r) => r.rowKey === firstMatchedRow.rowKey),
            )
            if (targetTab) viewState.activeTabId = targetTab.id
            viewState.filterMode = 'all'
            viewState.searchQuery = ''
            viewState.revealRow = { rowKey: firstMatchedRow.rowKey, rowId: firstMatchedRow.rowId }
            if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
            viewState.searchTimer = null
            viewState.searchDraft = ''
            render()
            const rowEl = root.querySelector(`tr[data-row-id="${CSS.escape(firstMatchedRow.rowId)}"]`)
            rowEl?.scrollIntoView({ behavior: 'smooth', block: 'center' })
          }
        })

        const submitBtn = makeEl('button', 'sheet-btn is-indigo-primary', '提交复核')
        submitBtn.type = 'button'
        submitBtn.id = 'btn-sheet-staged-submit'
        submitBtn.addEventListener('click', () => {
          currentCtx.submitStagedAnnotations?.()
        })

        const clearBtn = makeEl('button', 'sheet-btn', '清空')
        clearBtn.type = 'button'
        clearBtn.id = 'btn-sheet-staged-clear'
        clearBtn.addEventListener('click', () => {
          currentCtx.clearStagedAnnotations?.()
        })

        right.append(locateBtn, submitBtn, clearBtn)
        stagedBar.append(left, right)
        frag.appendChild(stagedBar)
      }

      // 6. Status Footer
      const footer = makeEl('footer', 'sheet-status-footer')
      footer.append(
        makeEl(
          'span',
          '',
          `当前视图：${activeTab?.name || '—'} · 显示 ${tableResult.visibleCount} / ${tableResult.totalCount} 行${tableResult.visibleCount > viewState.renderLimit ? `（已渲染前 ${viewState.renderLimit} 行）` : ''} · 本表已标待核 ${tableResult.stagedCount} 项`,
        ),
        makeEl('span', '', '支持拖拽 .csv / .xlsx 到工作区直接对账'),
      )
      frag.appendChild(footer)

      root.replaceChildren(frag)
      if (hadSearchFocus) {
        const again = root.querySelector('#sheet-search-input')
        if (again) {
          again.focus()
          try {
            again.setSelectionRange(again.value.length, again.value.length)
          } catch {
            // ignore
          }
        }
      }
    }

    // Canvas-level drag-and-drop for CSV / XLSX reconciliation (finance recipes only)
    const onDragEnter = (e) => {
      if (!isFinanceMode()) return
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
      e.preventDefault()
      root.classList.add('is-drag-over')
    }
    const onDragOver = (e) => {
      if (!isFinanceMode()) return
      if (!e.dataTransfer || !Array.from(e.dataTransfer.types || []).includes('Files')) return
      e.preventDefault()
      root.classList.add('is-drag-over')
    }
    const onDragLeave = (e) => {
      if (!root.contains(e.relatedTarget)) {
        root.classList.remove('is-drag-over')
      }
    }
    const onDrop = (e) => {
      root.classList.remove('is-drag-over')
      if (!isFinanceMode()) return
      const dropped = Array.from(e.dataTransfer?.files || [])
      const hasSheet = dropped.some((f) => {
        const ext = getFileExtension(f?.name)
        return ext === '.csv' || ext === '.xlsx' || ext === '.xls'
      })
      if (!hasSheet) return
      e.preventDefault()
      e.stopPropagation()
      void handleUploadSheetFiles(dropped)
    }

    root.addEventListener('dragenter', onDragEnter)
    root.addEventListener('dragover', onDragOver)
    root.addEventListener('dragleave', onDragLeave)
    root.addEventListener('drop', onDrop)

    await loadAndReconcile()
    if (!destroyed) render()

    return {
      updateContext(nextCtx) {
        currentCtx = { ...currentCtx, ...nextCtx }
        const nextSig = computeSourceSignature(currentCtx)
        if (nextSig && nextSig !== viewState.loadedSignature) {
          void loadAndReconcile().then(() => {
            if (!destroyed) render()
          })
          return
        }
        render()
      },
      setAnnotations(nextAnnotations) {
        currentCtx = {
          ...currentCtx,
          annotations: Array.isArray(nextAnnotations) ? nextAnnotations : [],
          allAnnotations: Array.isArray(nextAnnotations) ? nextAnnotations : [],
        }
        render()
      },
      async focusAnchor(anchor) {
        const loc = anchor?.locator || {}
        const targetSheetName = loc.sectionTitle || loc.custom?.sheetName
        if (targetSheetName) {
          const hit = model.tabs.find((t) => t.name === targetSheetName || t.id === loc.custom?.sheetId)
          if (hit) viewState.activeTabId = hit.id
        }
        const cellRef = loc.cellRef || loc.custom?.rowId
        if (cellRef) {
          viewState.revealRow = { rowKey: loc.custom?.rowKey && model.tabs.some((t) => (t.rows || []).some((r) => r.rowKey === loc.custom.rowKey)) ? loc.custom.rowKey : null, rowId: cellRef }
        }
        render()
        if (cellRef) {
          const rowEl = root.querySelector(`tr[data-row-id="${CSS.escape(cellRef)}"]`)
          rowEl?.scrollIntoView({ behavior: 'smooth', block: 'center' })
        }
      },
      destroy() {
        destroyed = true
        if (viewState.searchTimer) clearTimeout(viewState.searchTimer)
        viewState.searchTimer = null
        root.removeEventListener('dragenter', onDragEnter)
        root.removeEventListener('dragover', onDragOver)
        root.removeEventListener('dragleave', onDragLeave)
        root.removeEventListener('drop', onDrop)
        root.replaceChildren()
      },
    }
  },
}

export function registerSheetViewers(registerFn) {
  if (typeof registerFn !== 'function') return
  registerFn(sheetCanvasViewer)
}
