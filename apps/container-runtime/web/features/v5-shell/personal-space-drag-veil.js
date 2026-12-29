// Global Solid #F5F3FA Drag-and-Drop Veil Controller for Personal Material Space.
// Pure createElement/textContent DOM builders via `h()`, zero raw HTML injection.

import { extractFilesFromDataTransfer } from '../../modules/folder-drop.js'
import { getPreviewProjectId, state } from '../../modules/state.js'
import { clearEl, createFolderDropGlyphSvg, h } from './dom-utils.js'

export function createPersonalDragVeilController({
  getDoc,
  getWin,
  onSwitchSpace = null,
  onUploadFiles = null,
  onDataChanged = null,
}) {
  let dragVeilActive = false
  let dragDepth = 0
  let draggedHintCount = 0

  function setC3DragHint(active) {
    const d = getDoc()
    const dock = d?.getElementById?.('v5-c3-composer-mount') || d?.getElementById?.('composer-dock')
    dock?.classList?.toggle?.('is-drag-target', Boolean(active))
  }

  function renderDropVeil(targetEl) {
    const d = getDoc()
    if (!d || !targetEl) return
    clearEl(targetEl)
    const countSuffix = draggedHintCount > 0 ? `（${draggedHintCount} 份）` : ''
    targetEl.appendChild(
      h('div', { id: 'v5-personal-drop-veil', class: 'v5-drop-veil', role: 'region', 'aria-label': '拖拽导入至个人资料空间' }, [
        h('div', { class: 'v5-drop-frame' }, [
          createFolderDropGlyphSvg('v5-drop-veil-glyph', d),
          h('h1', { class: 'v5-drop-title', text: `松手导入至个人资料空间${countSuffix}` }, [], d),
          h('p', { class: 'v5-drop-sub', text: '跨项目永久保存 · 无需先建项目；如需作为当前轮附件，可直接拖至右侧底部输入框。' }, [], d),
        ], d),
      ], d),
    )
  }

  const hasFileTransfer = (e) => Boolean(e?.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files'))
  const isDropTargetingRightComposer = (t) => Boolean(t?.closest?.('#composer-dock') || t?.closest?.('#v5-c3-composer-mount') || t?.closest?.('.v5-c3-pill'))
  const isDropTargetingActiveRepoRail = (t) => state.activeSpace === 'repo' && Boolean(getPreviewProjectId()) && Boolean(t?.closest?.('#v5-shell-rail-host') || t?.closest?.('#v5-space-rail'))

  function clearDragVeil() {
    if (!dragVeilActive && dragDepth === 0) return
    dragDepth = 0; dragVeilActive = false; draggedHintCount = 0
    setC3DragHint(false); onDataChanged?.()
  }

  function handleDragEnter(e) {
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) { clearDragVeil(); return }
    if (state.layer !== 'workroom' || !hasFileTransfer(e)) return
    e.preventDefault?.()
    dragDepth += 1
    draggedHintCount = Number(e.dataTransfer?.items?.length || e.dataTransfer?.files?.length || 0)
    if (!dragVeilActive) { dragVeilActive = true; setC3DragHint(true); onDataChanged?.() }
  }

  function handleDragOver(e) {
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) { clearDragVeil(); return }
    if (!dragVeilActive) return
    e.preventDefault?.()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
  }

  function handleCaptureDragOrDrop(e) {
    if (dragVeilActive && (isDropTargetingActiveRepoRail(e.target) || isDropTargetingRightComposer(e.target))) clearDragVeil()
  }

  function handleDragLeave(e) {
    if (!dragVeilActive) return
    dragDepth = Math.max(0, dragDepth - 1)
    if (dragDepth === 0 || e.relatedTarget === null) clearDragVeil()
  }

  async function handleDrop(e) {
    if (!dragVeilActive) return
    dragDepth = 0; dragVeilActive = false; draggedHintCount = 0; setC3DragHint(false)
    if (isDropTargetingRightComposer(e.target) || isDropTargetingActiveRepoRail(e.target)) { onDataChanged?.(); return }
    e.preventDefault?.(); e.stopPropagation?.()
    try {
      const extracted = await extractFilesFromDataTransfer(e.dataTransfer)
      const files = Array.isArray(extracted?.files) ? extracted.files : Array.from(e.dataTransfer?.files || [])
      if (files.length > 0) { onSwitchSpace?.('personal', { skipFetch: true }); await onUploadFiles?.(files) }
      else onDataChanged?.()
    } catch { onDataChanged?.() }
  }

  function bind() {
    const w = getWin()
    w?.addEventListener?.('dragenter', handleDragEnter)
    w?.addEventListener?.('dragover', handleCaptureDragOrDrop, true)
    w?.addEventListener?.('dragover', handleDragOver)
    w?.addEventListener?.('dragleave', handleDragLeave)
    w?.addEventListener?.('drop', handleCaptureDragOrDrop, true)
    w?.addEventListener?.('drop', handleDrop)
    w?.addEventListener?.('dragend', clearDragVeil)
  }

  function unbind() {
    const w = getWin()
    w?.removeEventListener?.('dragenter', handleDragEnter)
    w?.removeEventListener?.('dragover', handleCaptureDragOrDrop, true)
    w?.removeEventListener?.('dragover', handleDragOver)
    w?.removeEventListener?.('dragleave', handleDragLeave)
    w?.removeEventListener?.('drop', handleCaptureDragOrDrop, true)
    w?.removeEventListener?.('drop', handleDrop)
    w?.removeEventListener?.('dragend', clearDragVeil)
    setC3DragHint(false)
  }

  return {
    bind, unbind, renderDropVeil,
    isActive: () => dragVeilActive,
    setForTest: (active, count = 0) => {
      dragVeilActive = Boolean(active)
      draggedHintCount = count
      setC3DragHint(dragVeilActive)
      onDataChanged?.()
    },
  }
}
