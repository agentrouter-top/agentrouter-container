// T1 Inset Drop Highlight + D1 Pure Desktop-Native Multi-Select Engine (`v5-shell`).
// - ZERO mode-toggle button, ZERO permanent checkboxes!
// - Pure D1: Click, Shift+Click range, Ctrl/Cmd+Click toggle, Esc clear, guarded Delete soft-delete.
// - Pure T1: syncDragVisuals() mutates classes/pills in-place with ZERO DOM detachment during drag,
//   500ms dwell auto-expand on collapsed folders, stacked multi-drag badge & illegal drop guards.

import { extractFilesFromDataTransfer } from '../../modules/folder-drop.js'
import { state } from '../../modules/state.js'
import { createTreeActionSvg, h, resolveDoc, resolveWin } from './dom-utils.js'
import {
  buildTreeNodeIndex,
  makeBucketNodeKey,
  makeFolderNodeKey,
  parseTreeNodeKey,
} from './tree-taxonomy.js'

const INTERNAL_DRAG_MIME = 'application/x-xuzhang-internal-nodes'
const DWELL_EXPAND_MS = 500

export function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false
  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  if (typeof target.getAttribute === 'function') {
    const ce = target.getAttribute('contenteditable')
    if (ce === '' || ce === 'true') return true
  }
  if (typeof target.closest === 'function') {
    if (target.closest('[contenteditable="true"]')) return true
  }
  return false
}

export function hasBlockingTreeModalOpen(docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d || typeof d.querySelector !== 'function') return false
  return Boolean(
    d.getElementById?.('v5-active-confirm-popover') ||
      d.getElementById?.('v5-trash-modal') ||
      d.querySelector('.v5-modal-scrim') ||
      d.querySelector('.v5-modal-backdrop') ||
      d.querySelector('.v5-ctx-menu') ||
      d.querySelector('.v5-ar-scrim'),
  )
}

export function normalizeTopLevelSelectedKeys(rawKeys = [], nodeIndex = null) {
  const keySet = new Set(Array.from(rawKeys || []).filter(Boolean))
  if (keySet.size <= 1) return Array.from(keySet)
  const parentByKey = nodeIndex?.parentByKey
  if (!parentByKey) return Array.from(keySet)

  const out = []
  for (const key of keySet) {
    let cur = parentByKey.get(key) || null
    let covered = false
    while (cur) {
      if (keySet.has(cur)) {
        covered = true
        break
      }
      cur = parentByKey.get(cur) || null
    }
    if (!covered) out.push(key)
  }
  return out
}

export function validateInternalMoveDrop(dragKeys = [], targetBucket = '', targetFolderPath = '', nodeIndex = null) {
  const topKeys = normalizeTopLevelSelectedKeys(dragKeys, nodeIndex)
  if (topKeys.length === 0) return { valid: false, reason: '无可移动项', movableKeys: [] }

  const normTargetPath = String(targetFolderPath || '').replace(/^\/+|\/+$/g, '')
  const movableKeys = []
  let skippedAlreadyHere = 0

  for (const key of topKeys) {
    if (key === 'readme' || key === 'file:readme') {
      return { valid: false, reason: '项目简报不可移动', movableKeys: [] }
    }
    const parsed = parseTreeNodeKey(key)
    const entry = nodeIndex?.byKey?.get(key) || null
    if (!parsed) continue

    if (parsed.kind === 'folder') {
      const srcBucket = parsed.bucket
      const srcPath = parsed.folderPath
      if (srcBucket === targetBucket && srcPath === normTargetPath) {
        return { valid: false, reason: '不可移入自身', movableKeys: [] }
      }
      if (srcBucket === targetBucket && normTargetPath.startsWith(`${srcPath}/`)) {
        return { valid: false, reason: '不可移入子目录', movableKeys: [] }
      }
      const parentParts = srcPath.split('/')
      parentParts.pop()
      const currentParentPath = parentParts.join('/')
      if (srcBucket === targetBucket && currentParentPath === normTargetPath) {
        skippedAlreadyHere += 1
        continue
      }
      movableKeys.push(key)
    } else if (parsed.kind === 'file') {
      const srcBucket = entry?.bucket || ''
      const currentParentPath = String(entry?.parentRawPath || '')
      if (srcBucket === targetBucket && currentParentPath === normTargetPath) {
        skippedAlreadyHere += 1
        continue
      }
      movableKeys.push(key)
    }
  }

  if (movableKeys.length === 0 && skippedAlreadyHere > 0) {
    return { valid: false, reason: '已在当前目录', movableKeys: [] }
  }
  return { valid: movableKeys.length > 0, reason: null, movableKeys }
}

function ensureSelectionSet() {
  if (!(state.treeSelectedIds instanceof Set)) {
    state.treeSelectedIds = new Set(Array.isArray(state.treeSelectedIds) ? state.treeSelectedIds : [])
  }
  return state.treeSelectedIds
}

export function createTreeDndSelectionController({
  doc = null,
  win = null,
  getRailEl = () => null,
  getBuckets = () => [],
  getVisibleSelectableKeys = () => [],
  isFolderKeyExpanded = () => true,
  onSelectionChange = null,
  onAutoExpandFolder = null,
  onDropInternalNodes = null,
  onDropExternalFiles = null,
  onRequestSoftDelete = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  const dragState = {
    isDragging: false,
    dragKind: null, // 'internal' | 'external' | null
    dragKeys: [],
    dragSourceKeys: new Set(),
    dragCount: 0,
    dragSingleLabel: '',
    dropTargetKey: null,
    dropHoverRefZone: false,
    dropInvalidReason: null,
    dwellTargetKey: null,
    dwellTimer: null,
  }

  let keyBound = false

  function clearDwellTimer() {
    if (dragState.dwellTimer) {
      clearTimeout(dragState.dwellTimer)
      dragState.dwellTimer = null
    }
    dragState.dwellTargetKey = null
  }

  function resetDragState() {
    clearDwellTimer()
    dragState.isDragging = false
    dragState.dragKind = null
    dragState.dragKeys = []
    dragState.dragSourceKeys = new Set()
    dragState.dragCount = 0
    dragState.dragSingleLabel = ''
    dragState.dropTargetKey = null
    dragState.dropHoverRefZone = false
    dragState.dropInvalidReason = null
    syncDragVisuals()
  }

  function setCustomDragImage(dataTransfer, label, count) {
    const d = getDoc()
    if (!d?.body || !dataTransfer || typeof dataTransfer.setDragImage !== 'function') return
    try {
      const ghost = h(
        'div',
        { class: `v5-drag-ghost-pill${count > 1 ? ' is-stacked' : ''}` },
        [
          createTreeActionSvg('move', 13, d),
          count > 1 ? h('span', { class: 'v5-drag-stack-count-dot', text: String(count) }, [], d) : null,
          h('span', { text: label }, [], d),
        ],
        d,
      )
      d.body.appendChild(ghost)
      dataTransfer.setDragImage(ghost, 20, 15)
      const raf = getWin()?.requestAnimationFrame || ((fn) => setTimeout(fn, 0))
      raf(() => ghost.remove?.())
    } catch {
      // Synthetic DragEvents in tests may not implement setDragImage
    }
  }

  function startDwellIfCollapsed(targetKey) {
    if (!targetKey || String(state.railSearchQuery || '').trim()) {
      clearDwellTimer()
      return
    }
    if (isFolderKeyExpanded(targetKey)) {
      clearDwellTimer()
      return
    }
    if (dragState.dwellTargetKey === targetKey) return
    clearDwellTimer()
    dragState.dwellTargetKey = targetKey
    dragState.dwellTimer = setTimeout(() => {
      dragState.dwellTimer = null
      if (!dragState.isDragging || dragState.dropInvalidReason || dragState.dwellTargetKey !== targetKey) return
      dragState.dwellTargetKey = null
      onAutoExpandFolder?.(targetKey)
      syncDragVisuals()
    }, DWELL_EXPAND_MS)
  }

  /**
   * Mutates T1 drop highlights, inline pills, dwell bars, external-ref block feedback, and
   * stacked drag badges IN-PLACE without detaching or rebuilding any tree DOM nodes!
   */
  function syncDragVisuals() {
    const d = getDoc()
    const rail = getRailEl()
    if (!d || !rail) return

    rail.classList?.toggle?.('is-file-dragging', dragState.isDragging)
    rail.classList?.toggle?.('is-internal-dragging', dragState.isDragging && dragState.dragKind === 'internal')

    const isInternal = dragState.dragKind === 'internal'
    const count = dragState.dragCount || dragState.dragKeys.length || 1
    const dropLabel = isInternal
      ? count > 1
        ? `松手移动 ${count} 项至此`
        : '松手移动至此'
      : '松手上传至此'

    // 1. Update every tree row in-place (ZERO DOM detachment)
    const rows = rail.querySelectorAll?.('[data-drop-key]') || []
    for (const row of rows) {
      const nodeKey = row.dataset?.nodeKey || ''
      const dropKey = row.dataset?.dropKey || ''
      const isFolderRow = row.dataset?.dropTargetSelf === '1'
      const isSource = dragState.isDragging && isInternal && nodeKey && dragState.dragSourceKeys.has(nodeKey)
      const isTarget =
        dragState.isDragging && !dragState.dropHoverRefZone && isFolderRow && dragState.dropTargetKey === dropKey
      const isInvalid = isTarget && Boolean(dragState.dropInvalidReason)
      const isDropT1 = isTarget && !isInvalid
      const isDwelling = isDropT1 && dragState.dwellTargetKey === dropKey

      row.classList?.toggle?.('is-drag-source', Boolean(isSource))
      row.classList?.toggle?.('is-drop-t1', Boolean(isDropT1))
      row.classList?.toggle?.('is-drop-invalid', Boolean(isInvalid))
      row.classList?.toggle?.('is-dwell-expanding', Boolean(isDwelling))

      for (const stale of row.querySelectorAll?.('[data-drag-ephemeral]') || []) stale.remove?.()

      if (isTarget) {
        const tail = row.querySelector?.('.v5-tree-tail') || row
        if (isInvalid) {
          tail.appendChild?.(
            h(
              'span',
              {
                class: 'v5-tree-drop-pill is-invalid',
                dataset: { dragEphemeral: '1', testid: 'drop-invalid-pill' },
                text: dragState.dropInvalidReason,
              },
              [],
              d,
            ),
          )
        } else {
          tail.appendChild?.(
            h(
              'span',
              {
                class: `v5-tree-drop-pill${isDwelling ? ' is-dwell' : ''}`,
                dataset: { dragEphemeral: '1', testid: 'drop-valid-pill' },
                text: isDwelling ? '即将展开…' : dropLabel,
              },
              [],
              d,
            ),
          )
        }
        if (isDwelling) {
          row.appendChild?.(
            h(
              'span',
              { class: 'v5-tree-dwell-bar', dataset: { dragEphemeral: '1' } },
              [h('span', { class: 'v5-tree-dwell-fill' }, [], d)],
              d,
            ),
          )
        }
      }
    }

    // 2. Update read-only `外部引用` zone drop-blocked feedback
    const extSection = rail.querySelector?.('[data-ext-ref-zone="1"]')
    if (extSection) {
      const blocked = dragState.isDragging && dragState.dropHoverRefZone
      extSection.classList?.toggle?.('is-drop-invalid', blocked)
      for (const stale of extSection.querySelectorAll?.('[data-drag-ephemeral]') || []) stale.remove?.()
      const addBtn = extSection.querySelector?.('[data-testid="btn-mount-ref"]')
      addBtn?.classList?.toggle?.('v5-is-hidden', blocked)
      if (blocked) {
        const head = extSection.querySelector?.('.v5-ext-ref-head')
        head?.appendChild?.(
          h(
            'span',
            {
              class: 'v5-ext-ref-invalid-pill',
              dataset: { dragEphemeral: '1', testid: 'ext-ref-blocked-pill' },
              text: dragState.dropInvalidReason || '只读引用不可移入',
            },
            [],
            d,
          ),
        )
      }
    }

    // 3. Update floating Twilight Indigo stacked drag badge (0px layout shift)
    const stackSlot = rail.querySelector?.('[data-role="rail-drag-stack-slot"]')
    if (stackSlot) {
      if (dragState.isDragging && isInternal) {
        const baseText =
          count > 1 ? `正在拖拽 ${count} 项` : `正在拖拽「${dragState.dragSingleLabel || '文件'}」`
        const text = dragState.dropInvalidReason ? `${baseText} · ${dragState.dropInvalidReason}` : baseText
        stackSlot.replaceChildren?.(
          h(
            'div',
            {
              class: `v5-drag-stack-badge${count > 1 ? ' is-stacked' : ''}${dragState.dropInvalidReason ? ' is-invalid' : ''}`,
              dataset: { testid: 'drag-stack-badge' },
            },
            [
              createTreeActionSvg(dragState.dropInvalidReason ? 'alert' : 'move', 12, d),
              h('span', { class: 'v5-drag-stack-badge-text', text }, [], d),
            ],
            d,
          ),
        )
      } else {
        stackSlot.replaceChildren?.()
      }
    }
  }

  function startInternalDrag(nodeKey, label, e) {
    if (!nodeKey || state.treeEditingNodeKey === nodeKey) {
      e?.preventDefault?.()
      return
    }
    const sel = ensureSelectionSet()
    const inSelection = sel.has(nodeKey) && sel.size > 1
    const rawKeys = inSelection ? Array.from(sel) : [nodeKey]
    const nodeIndex = buildTreeNodeIndex(getBuckets())
    const topKeys = normalizeTopLevelSelectedKeys(rawKeys, nodeIndex)
    const count = inSelection ? sel.size : 1

    dragState.isDragging = true
    dragState.dragKind = 'internal'
    dragState.dragKeys = topKeys
    dragState.dragSourceKeys = new Set(rawKeys)
    dragState.dragCount = count
    dragState.dragSingleLabel = String(label || '')
    dragState.dropTargetKey = null
    dragState.dropHoverRefZone = false
    dragState.dropInvalidReason = null

    if (e?.dataTransfer) {
      try {
        e.dataTransfer.effectAllowed = 'move'
        e.dataTransfer.setData(INTERNAL_DRAG_MIME, JSON.stringify({ keys: topKeys, count }))
        e.dataTransfer.setData('text/plain', count > 1 ? `正在拖拽 ${count} 项` : String(label || ''))
      } catch {
        // ignore synthetic DataTransfer restrictions
      }
      setCustomDragImage(e.dataTransfer, count > 1 ? `正在拖拽 ${count} 项` : String(label || ''), count)
    }

    const raf = getWin()?.requestAnimationFrame
    if (typeof raf === 'function') raf(() => syncDragVisuals())
    else syncDragVisuals()
  }

  function handleTreeDragOver(e) {
    e?.preventDefault?.()
    e?.stopPropagation?.()
    const wasDragging = dragState.isDragging
    if (!dragState.isDragging) {
      const types = Array.from(e?.dataTransfer?.types || [])
      dragState.isDragging = true
      dragState.dragKind = types.includes(INTERNAL_DRAG_MIME) ? 'internal' : 'external'
    }

    const prevTarget = dragState.dropTargetKey
    const prevRef = dragState.dropHoverRefZone
    const prevInvalid = dragState.dropInvalidReason
    const prevDwell = dragState.dwellTargetKey

    const extZone = e?.target?.closest?.('[data-ext-ref-zone="1"]')
    if (extZone) {
      dragState.dropHoverRefZone = true
      dragState.dropTargetKey = null
      dragState.dropInvalidReason =
        dragState.dragKind === 'internal' ? '只读引用不可移入' : '只读引用不可上传'
      clearDwellTimer()
      if (e?.dataTransfer) e.dataTransfer.dropEffect = 'none'
    } else {
      const dropRow = e?.target?.closest?.('[data-drop-key]')
      const targetKey = dropRow?.dataset?.dropKey || makeBucketNodeKey('input')
      const parsed = parseTreeNodeKey(targetKey)
      const targetBucket = parsed?.bucket || 'input'
      const targetFolderPath = parsed?.folderPath || ''

      dragState.dropHoverRefZone = false
      dragState.dropTargetKey = targetKey

      if (dragState.dragKind === 'internal') {
        const nodeIndex = buildTreeNodeIndex(getBuckets())
        const check = validateInternalMoveDrop(dragState.dragKeys, targetBucket, targetFolderPath, nodeIndex)
        if (!check.valid) {
          dragState.dropInvalidReason = check.reason
          clearDwellTimer()
          if (e?.dataTransfer) e.dataTransfer.dropEffect = 'none'
        } else {
          dragState.dropInvalidReason = null
          if (e?.dataTransfer) e.dataTransfer.dropEffect = 'move'
          startDwellIfCollapsed(targetKey)
        }
      } else {
        dragState.dropInvalidReason = null
        if (e?.dataTransfer) e.dataTransfer.dropEffect = 'copy'
        startDwellIfCollapsed(targetKey)
      }
    }

    if (
      !wasDragging ||
      prevTarget !== dragState.dropTargetKey ||
      prevRef !== dragState.dropHoverRefZone ||
      prevInvalid !== dragState.dropInvalidReason ||
      prevDwell !== dragState.dwellTargetKey
    ) {
      syncDragVisuals()
    }
  }

  function handleTreeDragLeave(e) {
    const rail = getRailEl()
    if (!rail) return
    if (e?.relatedTarget && rail.contains?.(e.relatedTarget)) return
    clearDwellTimer()
    if (dragState.dragKind !== 'internal') {
      dragState.isDragging = false
      dragState.dragKind = null
    }
    dragState.dropTargetKey = null
    dragState.dropHoverRefZone = false
    dragState.dropInvalidReason = null
    syncDragVisuals()
  }

  async function handleTreeDrop(e) {
    e?.preventDefault?.()
    e?.stopPropagation?.()

    if (e?.target?.closest?.('[data-ext-ref-zone="1"]') || dragState.dropHoverRefZone) {
      resetDragState()
      return
    }

    const dropRow = e?.target?.closest?.('[data-drop-key]')
    const targetKey = dropRow?.dataset?.dropKey || dragState.dropTargetKey || makeBucketNodeKey('input')
    const parsed = parseTreeNodeKey(targetKey)
    const targetBucket = parsed?.bucket || 'input'
    const targetFolderPath = parsed?.folderPath || ''

    let internalPayload = null
    if (dragState.dragKind === 'internal' && dragState.dragKeys.length > 0) {
      internalPayload = { keys: [...dragState.dragKeys], count: dragState.dragCount || dragState.dragKeys.length }
    } else {
      try {
        const raw = e?.dataTransfer?.getData?.(INTERNAL_DRAG_MIME)
        if (raw) {
          const obj = JSON.parse(raw)
          if (Array.isArray(obj?.keys) && obj.keys.length > 0) {
            internalPayload = { keys: obj.keys, count: obj.count || obj.keys.length }
          }
        }
      } catch {
        // ignore malformed transfer payload
      }
    }

    if (internalPayload) {
      const nodeIndex = buildTreeNodeIndex(getBuckets())
      const check = validateInternalMoveDrop(internalPayload.keys, targetBucket, targetFolderPath, nodeIndex)
      resetDragState()
      if (!check.valid) return
      await onDropInternalNodes?.({
        keys: check.movableKeys,
        targetBucket,
        targetFolderPath,
        displayCount: internalPayload.count,
      })
      return
    }

    resetDragState()
    let files = []
    try {
      const extracted = await extractFilesFromDataTransfer(e?.dataTransfer)
      files = Array.isArray(extracted?.files) ? extracted.files : []
    } catch {
      files = []
    }
    if (files.length === 0 && e?.dataTransfer?.files?.length) {
      files = Array.from(e.dataTransfer.files)
    }
    if (files.length > 0) {
      await onDropExternalFiles?.({
        bucket: targetBucket,
        folderPath: targetFolderPath,
        files,
      })
    }
  }

  // ---- D1 Pure Desktop-Native Multi-Select ----

  function selectVisibleRange(targetKey, additive = false) {
    const visible = getVisibleSelectableKeys()
    const sel = ensureSelectionSet()
    const targetIdx = visible.indexOf(targetKey)
    if (targetIdx < 0) return

    let anchorKey = state.treeSelectionAnchorId
    if (!anchorKey || !visible.includes(anchorKey)) {
      anchorKey = sel.size > 0 ? Array.from(sel)[0] : targetKey
    }
    let anchorIdx = visible.indexOf(anchorKey)
    if (anchorIdx < 0) anchorIdx = targetIdx

    const lo = Math.min(anchorIdx, targetIdx)
    const hi = Math.max(anchorIdx, targetIdx)
    if (!additive) sel.clear()
    for (let i = lo; i <= hi; i += 1) {
      sel.add(visible[i])
    }
    state.treeSelectionAnchorId = anchorKey
  }

  function handleRowClick(nodeKey, e, onDefaultOpen) {
    if (!nodeKey || state.treeEditingNodeKey === nodeKey) return
    const sel = ensureSelectionSet()

    if (e?.shiftKey) {
      e.preventDefault?.()
      try {
        getWin()?.getSelection?.()?.removeAllRanges?.()
      } catch {
        // ignore
      }
      selectVisibleRange(nodeKey, Boolean(e.ctrlKey || e.metaKey))
      onSelectionChange?.()
      return
    }

    if (e?.ctrlKey || e?.metaKey) {
      e.preventDefault?.()
      if (sel.has(nodeKey)) sel.delete(nodeKey)
      else sel.add(nodeKey)
      state.treeSelectionAnchorId = nodeKey
      onSelectionChange?.()
      return
    }

    const hadSel = sel.size > 0
    if (hadSel) sel.clear()
    state.treeSelectionAnchorId = nodeKey
    if (hadSel) onSelectionChange?.()
    onDefaultOpen?.()
  }

  function toggleSelectKey(nodeKey) {
    if (!nodeKey) return
    const sel = ensureSelectionSet()
    if (sel.has(nodeKey)) sel.delete(nodeKey)
    else sel.add(nodeKey)
    state.treeSelectionAnchorId = nodeKey
    onSelectionChange?.()
  }

  function selectAllVisible() {
    const visible = getVisibleSelectableKeys()
    const sel = ensureSelectionSet()
    const allSelected = visible.length > 0 && visible.every((k) => sel.has(k))
    if (allSelected) sel.clear()
    else visible.forEach((k) => sel.add(k))
    onSelectionChange?.()
  }

  function clearSelection() {
    const sel = ensureSelectionSet()
    if (sel.size === 0) return false
    sel.clear()
    onSelectionChange?.()
    return true
  }

  function handleGlobalKeydown(e) {
    if (!e || state.activeSpace !== 'repo') return
    if (state.treeEditingNodeKey) return
    if (isEditableTarget(e.target)) return
    if (hasBlockingTreeModalOpen(getDoc())) return

    const sel = ensureSelectionSet()
    if (e.key === 'Escape') {
      if (sel.size > 0) {
        e.preventDefault?.()
        clearSelection()
      }
      return
    }

    if (e.key === 'Delete' || e.key === 'Backspace') {
      if (sel.size > 0) {
        e.preventDefault?.()
        onRequestSoftDelete?.(Array.from(sel))
      }
    }
  }

  function bind() {
    if (keyBound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    keyBound = true
    d.addEventListener('keydown', handleGlobalKeydown)
  }

  function destroy() {
    clearDwellTimer()
    const d = getDoc()
    if (keyBound && d?.removeEventListener) {
      d.removeEventListener('keydown', handleGlobalKeydown)
    }
    keyBound = false
  }

  return {
    bind,
    destroy,
    dragState,
    startInternalDrag,
    handleTreeDragOver,
    handleTreeDragLeave,
    handleTreeDrop,
    resetDragState,
    syncDragVisuals,
    handleRowClick,
    toggleSelectKey,
    selectAllVisible,
    clearSelection,
    makeFolderNodeKey,
  }
}
