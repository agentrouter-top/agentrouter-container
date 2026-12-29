// Solid-Porcelain Context Menus, Inline Rename, CRUD Modals & 5-Second Undo Toast (`v5-shell`).
// Pure DOM builders only: zero raw HTML injection, zero blur filters, zero native blocking dialogs.

import { formatBytes } from '../../modules/state.js'
import { clearEl, createTreeActionSvg, formatRelativeTimeZh, h, resolveDoc, resolveWin } from './dom-utils.js'

function splitFileStem(name) {
  const s = String(name || '')
  const idx = s.lastIndexOf('.')
  return idx <= 0 || idx === s.length - 1 ? s.length : idx
}

function makeChoiceCard(d, { primary = false, testId = '', icon = 'copy', title = '', desc = '', onClick = null }) {
  return h('button', {
    type: 'button',
    class: `v5-choice-btn${primary ? ' is-primary' : ''}`,
    dataset: testId ? { testid: testId } : undefined,
    on: { click: () => onClick?.() },
  }, [
    h('span', { class: 'v5-choice-ico' }, [createTreeActionSvg(icon, 14, d)], d),
    h('div', null, [
      h('div', { class: 'v5-choice-title', text: title }, [], d),
      h('div', { class: 'v5-choice-desc', text: desc }, [], d),
    ], d),
  ], d)
}

export function createInlineRenameInput({
  doc = null, initialValue = '', isFile = false, testId = 'tree-rename-input', onCommit = null, onCancel = null,
} = {}) {
  const d = resolveDoc(doc)
  if (!d) return null
  let settled = false
  let submitting = false
  let errorEl = null

  const wrap = h('span', { class: 'v5-tree-rename-wrap' }, [], d)
  const showInlineError = (msg) => {
    if (!errorEl) {
      errorEl = h('span', { class: 'v5-tree-rename-err', role: 'alert', dataset: { testid: 'rename-inline-error' } }, [], d)
      wrap.appendChild(errorEl)
    }
    errorEl.textContent = String(msg || '名称无效或与同级重名')
  }

  async function tryCommit() {
    if (settled || submitting) return
    const nextVal = String(input.value || '').trim()
    if (!nextVal) { showInlineError('名称不能为空'); input.focus?.(); return }
    if (nextVal === String(initialValue || '').trim()) { settled = true; onCancel?.(); return }
    submitting = true
    try {
      const res = await onCommit?.(nextVal)
      if (res && res.error) { submitting = false; showInlineError(res.error); input.focus?.(); return }
      settled = true
    } catch (err) {
      submitting = false
      showInlineError(err?.message || '重命名失败，可能存在同名项')
      input.focus?.()
    }
  }

  const input = h('input', {
    type: 'text', class: 'v5-tree-rename-input', value: String(initialValue || ''),
    'aria-label': '重命名输入框', dataset: { testid: testId },
    on: {
      click: (e) => e.stopPropagation?.(),
      dblclick: (e) => e.stopPropagation?.(),
      mousedown: (e) => e.stopPropagation?.(),
      keydown: (e) => {
        e.stopPropagation?.()
        if (e.key === 'Enter') { e.preventDefault?.(); void tryCommit() }
        else if (e.key === 'Escape') { e.preventDefault?.(); settled = true; onCancel?.() }
      },
      blur: () => { if (!settled && !submitting && input.isConnected !== false) void tryCommit() },
    },
  }, [], d)

  wrap.appendChild(input)
  setTimeout(() => {
    if (settled || !input.parentNode) return
    input.focus?.()
    if (typeof input.setSelectionRange === 'function') {
      input.setSelectionRange(0, isFile ? splitFileStem(initialValue) : String(initialValue || '').length)
    } else input.select?.()
  }, 0)
  return wrap
}

export function createTreeContextModalsController({ doc = null, win = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  let ctxMenuEl = null
  let modalScrimEl = null
  let undoToastEl = null
  let undoInterval = null
  let globalListenersBound = false

  const closeContextMenu = () => { if (ctxMenuEl) { ctxMenuEl.remove?.(); ctxMenuEl = null } }
  const closeModal = () => { if (modalScrimEl) { modalScrimEl.remove?.(); modalScrimEl = null } }
  const clearUndoToast = () => {
    if (undoInterval) { clearInterval(undoInterval); undoInterval = null }
    if (undoToastEl) { undoToastEl.remove?.(); undoToastEl = null }
  }

  const handleDocClick = (e) => { if (ctxMenuEl && !ctxMenuEl.contains?.(e?.target)) closeContextMenu() }
  const handleDocKeydown = (e) => {
    if (e?.key !== 'Escape') return
    if (ctxMenuEl) { e.preventDefault?.(); closeContextMenu() }
    else if (modalScrimEl) { e.preventDefault?.(); closeModal() }
  }

  function ensureGlobalListeners() {
    if (globalListenersBound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    globalListenersBound = true
    d.addEventListener('click', handleDocClick)
    d.addEventListener('keydown', handleDocKeydown)
  }

  function openContextMenu({ x = 120, y = 120, items = [], width = 206 } = {}) {
    const d = getDoc()
    const w = getWin()
    if (!d?.body) return null
    ensureGlobalListeners(); closeContextMenu()
    const vw = Number(w?.innerWidth || 1440)
    const vh = Number(w?.innerHeight || 900)
    const left = Math.max(8, Math.min(vw - width - 8, Math.round(x)))
    const top = Math.max(8, Math.min(vh - Math.min(340, Math.max(72, items.length * 32 + 16)) - 8, Math.round(y)))

    ctxMenuEl = h('div', {
      class: 'v5-ctx-menu', role: 'menu', dataset: { testid: 'context-menu' },
      style: { left: `${left}px`, top: `${top}px`, width: `${width}px` },
      on: { click: (e) => e.stopPropagation?.() },
    }, items.map((item) => {
      if (!item || item.separator) return h('div', { class: 'v5-ctx-sep' }, [], d)
      return h('button', {
        type: 'button', class: `v5-ctx-item${item.danger ? ' is-danger' : ''}`, disabled: Boolean(item.disabled),
        dataset: item.testId ? { testid: item.testId } : undefined,
        on: { click: (e) => { e.stopPropagation?.(); closeContextMenu(); item.onClick?.() } },
      }, [item.icon ? createTreeActionSvg(item.icon, 13, d) : null, h('span', { text: item.label }, [], d)], d)
    }), d)
    d.body.appendChild(ctxMenuEl)
    return ctxMenuEl
  }

  function mountModal({ testId, title, iconKind = null, titleDanger = false, width = 440, bodyNodes = [], footNodes = [] }) {
    const d = getDoc()
    if (!d?.body) return null
    ensureGlobalListeners(); closeContextMenu(); closeModal()

    const card = h('div', {
      class: 'v5-modal-card', role: 'dialog', 'aria-modal': 'true', 'aria-label': title,
      style: { width: `${width}px` }, on: { click: (e) => e.stopPropagation?.() },
    }, [
      h('div', { class: 'v5-modal-head' }, [
        h('div', { class: `v5-modal-title${titleDanger ? ' is-danger' : ''}` }, [
          iconKind ? createTreeActionSvg(iconKind, 15, d) : null, h('span', { text: title }, [], d),
        ], d),
        h('button', { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭弹窗', on: { click: closeModal } }, [createTreeActionSvg('x', 14, d)], d),
      ], d),
      h('div', { class: 'v5-modal-body' }, bodyNodes, d),
      footNodes.length > 0 ? h('div', { class: 'v5-modal-foot' }, footNodes, d) : null,
    ], d)

    modalScrimEl = h('div', { class: 'v5-modal-scrim', dataset: { testid: testId }, on: { click: closeModal } }, [card], d)
    d.body.appendChild(modalScrimEl)
    return modalScrimEl
  }

  function openNewFolderModal({ parentLabel = '输入材料', onSubmit = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const errEl = h('div', { class: 'v5-modal-err v5-is-hidden', role: 'alert' }, [], d)
    const input = h('input', { type: 'text', class: 'v5-modal-input', placeholder: '输入文件夹名称，例如：补充澄清材料', dataset: { testid: 'new-folder-name-input' } }, [], d)
    let busy = false
    const submit = async () => {
      if (busy) return
      const name = String(input.value || '').trim()
      if (!name) { errEl.textContent = '请输入文件夹名称'; errEl.classList?.remove?.('v5-is-hidden'); input.focus?.(); return }
      busy = true
      try { await onSubmit?.(name); closeModal() }
      catch (err) { busy = false; errEl.textContent = err?.message || '新建文件夹失败，请检查名称是否重复'; errEl.classList?.remove?.('v5-is-hidden'); input.focus?.() }
    }
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault?.(); void submit() } })
    const modal = mountModal({
      testId: 'new-folder-modal', title: `新建文件夹 · ${parentLabel}`, iconKind: 'folder-plus',
      bodyNodes: [h('div', { class: 'v5-modal-field-lbl', text: '文件夹名称' }, [], d), input, errEl],
      footNodes: [
        h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消', on: { click: closeModal } }, [], d),
        h('button', { type: 'button', class: 'v5-btn-indigo', dataset: { testid: 'new-folder-submit-btn' }, text: '创建', on: { click: () => void submit() } }, [], d),
      ],
    })
    setTimeout(() => input.focus?.(), 0)
    return modal
  }

  function openCollisionModal({ folderLabel = '输入材料', existingFile = null, incomingFile = null, onChoose = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const verNum = Number(existingFile?.versionNum || 1) || 1
    const existingName = existingFile?.filename || incomingFile?.name || '文件'
    const existingSize = existingFile?.bytes ? formatBytes(existingFile.bytes) : ''
    const incomingSize = incomingFile?.size ? formatBytes(incomingFile.size) : ''

    return mountModal({
      testId: 'collision-modal', title: '检测到同名文件，请选择处理方式', iconKind: 'alert', width: 456,
      bodyNodes: [
        h('div', { class: 'v5-collision-box' }, [
          h('div', { class: 'v5-collision-path', text: `${folderLabel} / ${existingName}` }, [], d),
          h('div', { class: 'v5-collision-diff', text: `现有：v${verNum}${existingSize ? ` · ${existingSize}` : ''}  →  新文件${incomingSize ? `：${incomingSize}` : ''}` }, [], d),
        ], d),
        h('div', { class: 'v5-choice-list' }, [
          makeChoiceCard(d, {
            primary: true, testId: 'collision-overwrite', icon: 'replace',
            title: `覆盖并保留 v${verNum} 历史版本（推荐）`,
            desc: `文件原地升级为 v${verNum + 1}，原 v${verNum} 自动归档可随时回滚，引用与批注保持不变。`,
            onClick: () => { closeModal(); onChoose?.('replace') },
          }),
          makeChoiceCard(d, {
            testId: 'collision-copy', icon: 'copy', title: '另存为副本',
            desc: '保留原文件不动，自动追加 (1) 序号并行存入该目录。',
            onClick: () => { closeModal(); onChoose?.('copy') },
          }),
        ], d),
      ],
      footNodes: [h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消上传', on: { click: () => { closeModal(); onChoose?.('cancel') } } }, [], d)],
    })
  }

  function openFileVersionsModal({ projectId, file, apiClient, onRollback = null, onTriggerReplace = null } = {}) {
    const d = getDoc()
    if (!d || !file?.id) return null
    const listWrap = h('div', { class: 'v5-ver-list', dataset: { testid: 'file-versions-list' } }, [
      h('div', { class: 'v5-modal-loading', text: '正在加载版本历史…' }, [], d),
    ], d)

    const modal = mountModal({
      testId: 'history-modal', title: `版本历史 · ${file.filename || file.id}`, iconKind: 'history', width: 460,
      bodyNodes: [listWrap],
      footNodes: [
        typeof onTriggerReplace === 'function' ? h('button', {
          type: 'button', class: 'v5-btn-indigo', dataset: { testid: 'history-replace-now-btn' }, text: '立即就地替换新版本',
          on: { click: () => { closeModal(); onTriggerReplace(file) } },
        }, [], d) : null,
        h('button', { type: 'button', class: 'v5-btn-secondary', text: '关闭', on: { click: closeModal } }, [], d),
      ].filter(Boolean),
    })

    Promise.resolve().then(() => apiClient.listFileVersions(projectId, file.id)).then((res) => {
      if (!listWrap.parentNode) return
      const versions = Array.isArray(res?.versions) ? res.versions : []
      clearEl(listWrap)
      if (versions.length === 0) {
        listWrap.appendChild(h('div', { class: 'v5-modal-empty', text: '尚无历史替换记录。执行「替换此文件」后将自动留存 v1 快照。' }, [], d))
        return
      }
      for (const v of versions) {
        const isCur = Boolean(v.isCurrent)
        const metaText = [v.bytes ? formatBytes(v.bytes) : '', v.createdAt ? formatRelativeTimeZh(v.createdAt) : ''].filter(Boolean).join(' · ')
        listWrap.appendChild(h('div', { class: `v5-ver-row${isCur ? ' is-current' : ''}`, dataset: { versionId: v.id } }, [
          h('div', { class: 'v5-ver-info' }, [
            h('div', { class: 'v5-ver-title', text: isCur ? `${v.versionLabel || `v${v.versionNum}`}（当前生效版本）` : `${v.versionLabel || `v${v.versionNum}`}${v.note ? ` · ${v.note}` : ''}` }, [], d),
            h('div', { class: 'v5-ver-meta', text: metaText || '已归档快照' }, [], d),
          ], d),
          isCur
            ? h('span', { class: 'v5-tree-ver-badge', text: '当前' }, [], d)
            : h('div', { class: 'v5-ver-row-actions' }, [
                h('button', {
                  type: 'button', class: 'v5-trash-restore-btn', dataset: { testid: `diff-version-${v.id}` }, text: '对比改动',
                  on: {
                    click: () => {
                      closeModal()
                      const w = getWin()
                      if (w && typeof w.dispatchEvent === 'function') {
                        const detail = { projectId, file, fromVersionId: v.id, toVersionId: 'current' }
                        w.dispatchEvent(typeof CustomEvent === 'function' ? new CustomEvent('xuzhang:open-file-diff', { detail }) : { type: 'xuzhang:open-file-diff', detail })
                      }
                    },
                  },
                }, [], d),
                h('button', { type: 'button', class: 'v5-trash-restore-btn', dataset: { testid: `rollback-version-${v.id}` }, text: '恢复此版', on: { click: async () => { await onRollback?.(file, v); closeModal() } } }, [], d),
              ], d),
        ], d))
      }
    }).catch((err) => {
      if (!listWrap.parentNode) return
      clearEl(listWrap)
      listWrap.appendChild(h('div', { class: 'v5-modal-err', text: err?.message || '加载版本历史失败' }, [], d))
    })
    return modal
  }

  function openMoveModal({ count = 1, buckets = [], excludeKeys = new Set(), onConfirm = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const items = []
    function walk(node, depth, labelPrefix) {
      const fullLabel = labelPrefix ? `${labelPrefix} / ${node.name}` : node.name
      if (!excludeKeys.has(node.nodeKey)) {
        items.push(h('button', {
          type: 'button', class: 'v5-folder-pick-item', style: { paddingLeft: `${10 + depth * 14}px` },
          dataset: { moveTargetBucket: node.bucket, moveTargetPath: node.rawPath || '' },
          on: { click: () => { closeModal(); onConfirm?.(node.bucket, node.rawPath || '') } },
        }, [createTreeActionSvg('folder-plus', 13, d), h('span', { text: fullLabel }, [], d)], d))
      }
      for (const sub of node.folders || []) walk(sub, depth + 1, fullLabel)
    }
    for (const b of buckets) walk(b, 0, '')
    return mountModal({
      testId: 'move-modal', title: `将 ${count} 项移动至目标目录`, iconKind: 'move',
      bodyNodes: [h('div', { class: 'v5-folder-pick-list' }, items, d)],
      footNodes: [h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消', on: { click: closeModal } }, [], d)],
    })
  }

  function openFolderDeleteConfirmModal({ summaries = [], totalAffected = 1, onConfirm = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const boxes = summaries.map((s) => h('div', { class: 'v5-collision-box' }, [
      h('div', { class: 'v5-collision-path', text: `此目录「${s.name}」内含 ${s.count} 项内容，将一并移入最近删除（保留 7 天）` }, [], d),
      s.fileNames?.length ? h('div', { class: 'v5-collision-diff', text: s.fileNames.slice(0, 3).join('、') + (s.fileNames.length > 3 ? ` 等 ${s.fileNames.length} 份文件` : '') }, [], d) : null,
    ], d))
    return mountModal({
      testId: 'folder-delete-modal', title: '确认将非空文件夹移至最近删除？', iconKind: 'alert', titleDanger: true,
      bodyNodes: [h('div', { text: `本次操作共影响 ${totalAffected} 个项目。移入「最近删除」后将完整保留 7 天并支持一键原路恢复，不会静默永久删除。` }, [], d), ...boxes],
      footNodes: [
        h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消', on: { click: closeModal } }, [], d),
        h('button', { type: 'button', class: 'v5-btn-crimson', dataset: { testid: 'confirm-folder-delete' }, on: { click: () => { closeModal(); onConfirm?.() } } }, [
          createTreeActionSvg('trash', 13, d), h('span', { text: `移至最近删除 (共 ${totalAffected} 项)` }, [], d),
        ], d),
      ],
    })
  }

  function openExtractProjectModal({ folderName = '', fileCount = 0, defaultTitle = '', onConfirm = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const input = h('input', { type: 'text', class: 'v5-modal-input', value: defaultTitle || `${folderName}专项`, dataset: { testid: 'extract-name-input' } }, [], d)
    const submitMode = (mode) => { const title = String(input.value || '').trim() || defaultTitle || `${folderName}专项`; closeModal(); onConfirm?.({ newProjectTitle: title, mode }) }
    return mountModal({
      testId: 'extract-project-modal', title: '基于此目录拆分为新工程', iconKind: 'split-proj', width: 468,
      bodyNodes: [
        h('div', { class: 'v5-collision-box is-indigo' }, [
          h('div', { class: 'v5-collision-path', text: `源目录：${folderName}（含 ${fileCount} 份文件）` }, [], d),
          h('div', { class: 'v5-collision-diff is-indigo', text: '服务端零重传复制：安全拆出独立工程空间，避免仓库污染' }, [], d),
        ], d),
        h('div', { class: 'v5-modal-field-lbl', text: '新工程名称' }, [], d), input,
        h('div', { class: 'v5-choice-list' }, [
          makeChoiceCard(d, { primary: true, testId: 'extract-copy-btn', icon: 'copy', title: '复制创建独立工程（保留原目录，推荐）', desc: '原工程内目录与历史对话引用完全不受影响。', onClick: () => submitMode('copy') }),
          makeChoiceCard(d, { testId: 'extract-move-btn', icon: 'split-proj', title: '迁移并归档原目录', desc: '创建新工程后将当前目录安全移入最近删除（7 天内可还原）。', onClick: () => submitMode('migrate') }),
        ], d),
      ],
      footNodes: [h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消', on: { click: closeModal } }, [], d)],
    })
  }

  function openPromotePersonalModal({ folderName = '', fileCount = 0, onConfirm = null } = {}) {
    const d = getDoc()
    if (!d) return null
    const input = h('input', { type: 'text', class: 'v5-modal-input', value: folderName, dataset: { testid: 'promote-folder-input' } }, [], d)
    const submitPromote = (convertToMount) => { const targetPersonalFolder = String(input.value || '').trim() || folderName; closeModal(); onConfirm?.({ targetPersonalFolder, convertToMount }) }
    return mountModal({
      testId: 'promote-personal-modal', title: '沉淀至个人空间（公共资产库）', iconKind: 'promote-lib', width: 468,
      bodyNodes: [
        h('div', { class: 'v5-collision-box is-indigo' }, [
          h('div', { class: 'v5-collision-path', text: `「${folderName}」（含 ${fileCount} 份文件）→ 个人空间` }, [], d),
          h('div', { class: 'v5-collision-diff is-indigo', text: '沉淀后可被任意工程只读引用挂载，零重复上传' }, [], d),
        ], d),
        h('div', { class: 'v5-modal-field-lbl', text: '个人空间目标目录名' }, [], d), input,
        h('div', { class: 'v5-choice-list' }, [
          makeChoiceCard(d, { primary: true, testId: 'promote-keep-btn', icon: 'promote-lib', title: '沉淀为公共资产（保留当前目录）', desc: '复制发布至个人空间，本工程内目录继续独立演进。', onClick: () => submitPromote(false) }),
          makeChoiceCard(d, { testId: 'promote-convert-btn', icon: 'link-ref', title: '沉淀并转为只读引用挂载（零重复副本）', desc: '托管到个人空间并在当前工程替换为只读引用，原目录移入 7 天回收站。', onClick: () => submitPromote(true) }),
        ], d),
      ],
      footNodes: [h('button', { type: 'button', class: 'v5-btn-secondary', text: '取消', on: { click: closeModal } }, [], d)],
    })
  }

  function showUndoToast({ message = '', iconKind = 'trash', durationMs = 5000, onUndo = null } = {}) {
    const d = getDoc()
    if (!d?.body) return null
    clearUndoToast()
    const expiresAt = Date.now() + durationMs
    const secSpan = h('span', { class: 'v5-undo-sec', text: `${Math.ceil(durationMs / 1000)}s` }, [], d)
    const fillBar = h('div', { class: 'v5-undo-bar-fill', style: { width: '100%' } }, [], d)

    undoToastEl = h('div', { class: 'v5-undo-toast', role: 'status', dataset: { testid: 'undo-toast' } }, [
      h('div', { class: 'v5-undo-toast-row' }, [
        h('span', { class: 'v5-undo-toast-msg' }, [createTreeActionSvg(iconKind, 14, d), h('span', { text: message }, [], d)], d),
        h('div', { class: 'v5-undo-toast-actions' }, [
          typeof onUndo === 'function' ? h('button', {
            type: 'button', class: 'v5-undo-btn', dataset: { testid: 'undo-toast-btn' },
            on: { click: async () => { clearUndoToast(); await onUndo() } },
          }, [h('span', { text: '撤销' }, [], d), secSpan], d) : null,
          h('button', { type: 'button', class: 'v5-modal-close-btn', 'aria-label': '关闭提示', on: { click: clearUndoToast } }, [createTreeActionSvg('x', 12, d)], d),
        ], d),
      ], d),
      h('div', { class: 'v5-undo-bar-track' }, [fillBar], d),
    ], d)
    d.body.appendChild(undoToastEl)

    undoInterval = setInterval(() => {
      const rem = expiresAt - Date.now()
      if (rem <= 0) { clearUndoToast(); return }
      secSpan.textContent = `${Math.max(1, Math.ceil(rem / 1000))}s`
      fillBar.style.width = `${Math.max(0, Math.min(100, (rem / durationMs) * 100))}%`
    }, 100)
    return undoToastEl
  }

  function destroy() {
    closeContextMenu(); closeModal(); clearUndoToast()
    const d = getDoc()
    if (globalListenersBound && d?.removeEventListener) {
      d.removeEventListener('click', handleDocClick)
      d.removeEventListener('keydown', handleDocKeydown)
    }
    globalListenersBound = false
  }

  return {
    openContextMenu, closeContextMenu, openNewFolderModal, openCollisionModal, openFileVersionsModal,
    openMoveModal, openFolderDeleteConfirmModal, openExtractProjectModal, openPromotePersonalModal,
    showUndoToast, clearUndoToast, closeModal,
    closeAll: () => { closeContextMenu(); closeModal() },
    hasOpenModal: () => Boolean(modalScrimEl),
    destroy,
  }
}
