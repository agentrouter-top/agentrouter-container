// Pluggable Operations Decision Canvas Viewer (`ops-canvas`) — thin lifecycle & focus controller.

import { normalizeOpsCanvasData } from './ops-canvas/normalize.js'
import { renderApprovalGatePanel, renderPlanGrid } from './ops-canvas/plan-and-approval.js'
import {
  PROBE_TYPE_META,
  detectProbeType,
  filterAndSortVendors,
  makeEl,
} from './ops-canvas/probes-and-vendors.js'
import {
  captureEditableFocus,
  fileIdentityKey,
  renderSecurityBar,
  renderSignalEvidenceCard,
  restoreEditableFocus,
  syncOpsToolbarActions,
} from './ops-canvas/signal-panel.js'
import { renderVendorComparisonSection } from './ops-canvas/vendor-table.js'

export { PROBE_TYPE_META, detectProbeType, filterAndSortVendors, normalizeOpsCanvasData }

export const opsCanvasViewer = {
  id: 'ops-canvas',
  pluginId: 'ops-canvas',
  label: '供给运维决策画布',
  priority: 120,
  match(file, ctx) {
    if (ctx?.definition?.canvasPluginId !== 'ops-canvas') return false
    if (!file) return false
    if (file.isVirtualOpsCanvas) return true
    const name = String(file.filename || '').toLowerCase()
    if (name.endsWith('.ops.json') || name === 'ops-decision.json') return true
    if (file.area === 'deliverables' && name.endsWith('.json')) return true
    return false
  },
  async mount(container, initialCtx) {
    let currentCtx = initialCtx
    let parsedArtifact = null
    let destroyed = false
    let loadToken = 0
    let loadedFileKey = ''

    async function loadArtifactIfRealFile(ctx) {
      const token = ++loadToken
      loadedFileKey = fileIdentityKey(ctx?.file)
      if (!ctx?.file || ctx.file.isVirtualOpsCanvas) {
        parsedArtifact = null
        return !destroyed && token === loadToken
      }
      try {
        const rawText = await ctx.fetchFileText(ctx.file.id)
        if (destroyed || token !== loadToken) return false
        const parsed = JSON.parse(rawText)
        parsedArtifact = parsed && typeof parsed === 'object' ? parsed : null
      } catch {
        if (destroyed || token !== loadToken) return false
        parsedArtifact = null
      }
      return !destroyed && token === loadToken
    }

    await loadArtifactIfRealFile(currentCtx)

    const viewState = {
      searchQuery: '',
      onlyPassed: false,
      onlyRecommended: false,
      sortKey: 'realCacheHitPct',
      sortDir: 'desc',
      reasonDraft: '',
      submittingAction: null,
      errorMessage: '',
    }

    const root = makeEl('div', 'ops-canvas-root')
    container.replaceChildren(root)

    function renderAll() {
      if (destroyed) return
      const focusSnapshot = captureEditableFocus(root)
      const data = normalizeOpsCanvasData(currentCtx, parsedArtifact)
      syncOpsToolbarActions(currentCtx)

      const frag = document.createDocumentFragment()
      frag.append(
        renderSecurityBar(data),
        renderSignalEvidenceCard(data, () => currentCtx),
        renderVendorComparisonSection({ data, viewState, onSortChange: renderAll }),
        renderPlanGrid(data),
        renderApprovalGatePanel({
          data,
          viewState,
          getCurrentCtx: () => currentCtx,
          isDestroyed: () => destroyed,
          renderAll,
        }),
      )
      root.replaceChildren(frag)
      restoreEditableFocus(root, focusSnapshot)
    }

    renderAll()

    return {
      updateContext(nextCtx) {
        if (destroyed) return
        const prevFileId = currentCtx?.file?.id || null
        currentCtx = { ...currentCtx, ...nextCtx }
        const nextKey = fileIdentityKey(currentCtx?.file)
        if (nextKey !== loadedFileKey) {
          if (!nextKey || currentCtx?.file?.id !== prevFileId) {
            parsedArtifact = null
          }
          void loadArtifactIfRealFile(currentCtx).then((applied) => {
            if (applied && !destroyed) renderAll()
          })
        }
        renderAll()
      },
      destroy() {
        if (destroyed) return
        destroyed = true
        loadToken += 1
        root.replaceChildren()
      },
    }
  },
}

export function registerOpsViewers(registerFn) {
  if (typeof registerFn !== 'function') return
  registerFn(opsCanvasViewer)
}
