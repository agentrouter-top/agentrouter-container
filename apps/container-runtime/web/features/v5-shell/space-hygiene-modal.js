// Calm 1-Click Space Hygiene Modal (`空间整理建议`).
// Pre-protects canonical newest/best copies; supports reversible Archive (`archived/`) & 7-Day Trash.
// Pure DOM builders only: solid porcelain surface, zero raw HTML injection, zero blocking dialogs.
import { formatRelativeTimeZh, h, resolveDoc, resolveWin } from './dom-utils.js'
import { archiveHygieneFiles, getProjectSpaceHygiene, trashHygieneFiles } from './space-hygiene-api.js'

function formatBytes(bytes) {
  const n = Math.max(0, Number(bytes || 0))
  if (n < 1024) return `${n} B`
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`
  return `${(n / (1024 * 1024)).toFixed(2)} MB`
}

const BUCKET_LABELS = {
  input: '参考资料',
  process: '过程材料',
  output: '工作成果',
  final: '交付定稿',
}

const FLAG_REASON_LABELS = {
  archive: '压缩包',
  installer_or_executable: '安装包',
  oversized_binary: '超大体积',
  large_media: '大体积音视频',
}

export function createSpaceHygieneModalController({
  doc = null,
  win = null,
  fetchHygiene = getProjectSpaceHygiene,
  onTrashFiles = trashHygieneFiles,
  onArchiveFiles = archiveHygieneFiles,
  onChanged = null,
  onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let overlayEl = null
  let headEl = null
  let bodyEl = null
  let footEl = null
  let destroyed = false
  let projectId = ''
  let data = null
  let loading = false
  let busy = false
  let loadError = ''
  let activeTab = 'duplicates' // 'duplicates' | 'versions' | 'flagged'
  let selectedIds = new Set()
  let abortCtrl = null
  let loadSeq = 0

  function isOpen() {
    return Boolean(overlayEl && overlayEl.parentNode)
  }

  function handleKeyDown(e) {
    if (e?.key === 'Escape' && isOpen() && !busy) {
      e.preventDefault?.()
      close()
    }
  }

  function close() {
    if (abortCtrl) { try { abortCtrl.abort() } catch { /* ignore */ }; abortCtrl = null }
    getWin()?.removeEventListener?.('keydown', handleKeyDown)
    if (overlayEl) {
      overlayEl.remove?.()
      overlayEl = null
      headEl = null
      bodyEl = null
      footEl = null
    }
    selectedIds.clear()
  }

  function collectProtectedCanonicalIds() {
    const ids = new Set()
    for (const grp of data?.duplicateGroups || []) {
      for (const m of grp.members || []) if (m.isCanonical) ids.add(m.fileId)
    }
    for (const cl of data?.versionClusters || []) {
      for (const m of cl.members || []) if (m.isCanonical) ids.add(m.fileId)
    }
    return ids
  }

  function collectSelectableMembersMap() {
    const protectedIds = collectProtectedCanonicalIds()
    const map = new Map()
    for (const grp of data?.duplicateGroups || []) {
      for (const m of grp.members || []) {
        if (!m.isCanonical && !protectedIds.has(m.fileId)) map.set(m.fileId, m)
      }
    }
    for (const cl of data?.versionClusters || []) {
      for (const m of cl.members || []) {
        if (!m.isCanonical && !protectedIds.has(m.fileId) && !map.has(m.fileId)) map.set(m.fileId, m)
      }
    }
    return map
  }

  function collectCurrentTabSelectableIds() {
    const protectedIds = collectProtectedCanonicalIds()
    const list = activeTab === 'duplicates' ? (data?.duplicateGroups || []) : activeTab === 'versions' ? (data?.versionClusters || []) : []
    const ids = []
    for (const grp of list) {
      for (const m of grp.members || []) if (!m.isCanonical && !protectedIds.has(m.fileId)) ids.push(m.fileId)
    }
    return ids
  }

  function ensureShellMounted() {
    const d = getDoc()
    const w = getWin()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode) return true

    headEl = h('div', { class: 'v5-sh-head' }, [], d)
    bodyEl = h('div', { class: 'v5-sh-body', tabindex: '-1' }, [], d)
    footEl = h('div', { class: 'v5-sh-foot' }, [], d)
    const modal = h('section', {
      class: 'v5-sh-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '空间整理建议',
      dataset: { testid: 'space-hygiene-modal' },
    }, [headEl, bodyEl, footEl], d)

    overlayEl = h('div', {
      class: 'v5-sh-overlay',
      dataset: { testid: 'space-hygiene-overlay' },
      on: { click: (e) => { if (e.target === overlayEl && !busy) close() } },
    }, [modal], d)

    d.body.appendChild(overlayEl)
    w?.addEventListener?.('keydown', handleKeyDown)
    return true
  }

  async function runCleanupAction(kind) {
    if (busy || !projectId || selectedIds.size === 0) return
    const selectableMap = collectSelectableMembersMap()
    const chosen = Array.from(selectedIds).map((id) => selectableMap.get(id)).filter(Boolean)
    if (chosen.length === 0) return

    busy = true
    render()
    try {
      if (kind === 'archive') {
        const archivable = chosen.filter((m) => !m.inArchived)
        if (archivable.length === 0) {
          onShowToast?.('所选文件已在 archived/ 归档目录中', 'info', 2600)
          busy = false
          render()
          return
        }
        const res = await onArchiveFiles(projectId, archivable)
        if (destroyed) return
        const count = Number(res?.movedFiles ?? archivable.length)
        onShowToast?.(`已将 ${count} 份文件归档至 archived/（随时可移回）`, 'ok', 3200)
      } else {
        const res = await onTrashFiles(projectId, chosen.map((m) => m.fileId))
        if (destroyed) return
        const count = Number(res?.trashedCount ?? chosen.length)
        onShowToast?.(`已将 ${count} 份文件移入最近删除（7 天内可一键恢复）`, 'ok', 3200)
      }
      selectedIds.clear()
      await onChanged?.(projectId)
      await loadHygiene()
    } catch (err) {
      if (!destroyed) onShowToast?.(err?.message || '空间整理操作失败，请稍后重试', 'warn', 3400)
    } finally {
      busy = false
      if (!destroyed && isOpen()) render()
    }
  }

  function renderHeader(d) {
    const sum = data?.summary || null
    const titleRow = h('div', { class: 'v5-sh-title-row' }, [
      h('div', { class: 'v5-sh-title-group' }, [
        h('span', { class: 'v5-sh-title', text: '空间整理建议' }, [], d),
        sum && sum.reclaimableBytes > 0
          ? h('span', { class: 'v5-sh-reclaim-pill', text: `可整理约 ${formatBytes(sum.reclaimableBytes)}` }, [], d)
          : null,
      ], d),
      h('button', {
        type: 'button',
        class: 'v5-sh-close-btn',
        'aria-label': '关闭空间整理',
        dataset: { testid: 'space-hygiene-close' },
        text: '×',
        on: { click: () => { if (!busy) close() } },
      }, [], d),
    ], d)

    const subRow = h('div', {
      class: 'v5-sh-subtitle',
      text: '系统已自动锁定每组最新正本，防止误删；归档或移入最近删除均完全可恢复。',
    }, [], d)

    const tabs = [
      { id: 'duplicates', label: `完全重复文件 (${sum?.duplicateGroupCount ?? 0})` },
      { id: 'versions', label: `历史旧版本 (${sum?.versionClusterCount ?? 0})` },
    ]
    if ((sum?.flaggedCount ?? 0) > 0) {
      tabs.push({ id: 'flagged', label: `大体积与压缩包 (${sum.flaggedCount})` })
    }

    const tabBar = h('div', { class: 'v5-sh-tabs', role: 'tablist' }, tabs.map((t) => h('button', {
      type: 'button',
      role: 'tab',
      class: `v5-sh-tab${activeTab === t.id ? ' is-active' : ''}`,
      'aria-selected': String(activeTab === t.id),
      dataset: { testid: `hygiene-tab-${t.id}` },
      text: t.label,
      on: { click: () => { activeTab = t.id; render() } },
    }, [], d)), d)

    const tabSelectable = collectCurrentTabSelectableIds()
    const allTabSelected = tabSelectable.length > 0 && tabSelectable.every((id) => selectedIds.has(id))
    const quickBar = tabSelectable.length > 0
      ? h('div', { class: 'v5-sh-quick-row' }, [
          tabBar,
          h('button', {
            type: 'button',
            class: 'v5-sh-select-all-btn',
            dataset: { testid: 'hygiene-toggle-select-all' },
            text: allTabSelected ? '取消全选本页' : `勾选本页全部建议 (${tabSelectable.length})`,
            on: {
              click: () => {
                if (allTabSelected) tabSelectable.forEach((id) => selectedIds.delete(id))
                else tabSelectable.forEach((id) => selectedIds.add(id))
                render()
              },
            },
          }, [], d),
        ], d)
      : h('div', { class: 'v5-sh-quick-row' }, [tabBar], d)

    headEl.replaceChildren(titleRow, subRow, quickBar)
  }

  function renderMemberRow(d, m, protectedIds) {
    const locked = Boolean(m.isCanonical || protectedIds?.has(m.fileId))
    const checked = !locked && selectedIds.has(m.fileId)
    const metaText = [BUCKET_LABELS[m.bucket] || '项目资料', formatBytes(m.bytes), m.updatedAt ? formatRelativeTimeZh(m.updatedAt) : ''].filter(Boolean).join(' · ')

    if (locked) {
      return h('div', {
        class: 'v5-sh-member is-canonical',
        dataset: { testid: `hygiene-canonical-${m.fileId}` },
      }, [
        h('span', { class: 'v5-sh-lock-badge', text: m.protectReason || '保留正本' }, [], d),
        h('div', { class: 'v5-sh-member-info' }, [
          h('div', { class: 'v5-sh-member-name', text: m.filename }, [], d),
          h('div', { class: 'v5-sh-member-path', text: `${m.path} · ${metaText}` }, [], d),
        ], d),
      ], d)
    }

    const cb = h('input', {
      type: 'checkbox',
      class: 'v5-sh-checkbox',
      checked,
      disabled: busy,
      'aria-label': `选择 ${m.filename}`,
      dataset: { testid: `hygiene-check-${m.fileId}` },
      on: {
        change: () => {
          if (selectedIds.has(m.fileId)) selectedIds.delete(m.fileId)
          else selectedIds.add(m.fileId)
          render()
        },
      },
    }, [], d)
    cb.checked = checked

    return h('label', {
      class: `v5-sh-member is-candidate${checked ? ' is-selected' : ''}`,
      dataset: { testid: `hygiene-candidate-${m.fileId}` },
    }, [
      cb,
      h('div', { class: 'v5-sh-member-info' }, [
        h('div', { class: 'v5-sh-member-name-row' }, [
          h('span', { class: 'v5-sh-member-name', text: m.filename }, [], d),
          m.inArchived ? h('span', { class: 'v5-sh-arch-tag', text: '已在 archived/' }, [], d) : null,
        ], d),
        h('div', { class: 'v5-sh-member-path', text: `${m.path} · ${metaText}` }, [], d),
      ], d),
    ], d)
  }

  function renderBody(d) {
    if (loading) {
      bodyEl.replaceChildren(h('div', { class: 'v5-sh-empty', dataset: { testid: 'hygiene-loading' }, text: '正在扫描工程重复副本与历史版本…' }, [], d))
      return
    }
    if (loadError) {
      bodyEl.replaceChildren(h('div', { class: 'v5-sh-empty is-error' }, [
        h('p', { text: loadError }, [], d),
        h('button', { type: 'button', class: 'v5-sh-btn-secondary', text: '重新扫描', on: { click: () => void loadHygiene() } }, [], d),
      ], d))
      return
    }

    const protectedIds = collectProtectedCanonicalIds()
    if (activeTab === 'duplicates') {
      const groups = data?.duplicateGroups || []
      if (groups.length === 0) {
        bodyEl.replaceChildren(h('div', { class: 'v5-sh-empty', dataset: { testid: 'hygiene-empty-duplicates' }, text: '当前工程未发现内容完全一致的重复文件。' }, [], d))
        return
      }
      bodyEl.replaceChildren(...groups.map((grp) => h('article', { class: 'v5-sh-group-card', dataset: { testid: `hygiene-dup-${grp.id}` } }, [
        h('div', { class: 'v5-sh-group-head' }, [
          h('span', { class: 'v5-sh-group-title', text: `${grp.count} 份完全相同文件` }, [], d),
          h('span', { class: 'v5-sh-group-meta', text: `单份 ${formatBytes(grp.bytes)} · 可释放 ${formatBytes(grp.reclaimableBytes)}` }, [], d),
        ], d),
        ...grp.members.map((m) => renderMemberRow(d, m, protectedIds)),
      ], d)))
      return
    }

    if (activeTab === 'versions') {
      const clusters = data?.versionClusters || []
      if (clusters.length === 0) {
        bodyEl.replaceChildren(h('div', { class: 'v5-sh-empty', dataset: { testid: 'hygiene-empty-versions' }, text: '当前工程未发现并存的旧版本文件簇。' }, [], d))
        return
      }
      bodyEl.replaceChildren(...clusters.map((cl) => h('article', { class: 'v5-sh-group-card', dataset: { testid: `hygiene-ver-${cl.id}` } }, [
        h('div', { class: 'v5-sh-group-head' }, [
          h('span', { class: 'v5-sh-group-title', text: `${cl.stem}${cl.extension}（${cl.fileCount} 个历史版本并存）` }, [], d),
          h('span', { class: 'v5-sh-group-meta', text: `可归档/清理 ${cl.supersededCount} 份旧版` }, [], d),
        ], d),
        ...cl.members.map((m) => renderMemberRow(d, m, protectedIds)),
      ], d)))
      return
    }

    const flagged = data?.flaggedItems || []
    if (flagged.length === 0) {
      bodyEl.replaceChildren(h('div', { class: 'v5-sh-empty', text: '暂无大体积或压缩包提示项。' }, [], d))
      return
    }
    bodyEl.replaceChildren(...flagged.map((item) => h('div', { class: 'v5-sh-flag-row' }, [
      h('div', { class: 'v5-sh-member-info' }, [
        h('div', { class: 'v5-sh-member-name', text: item.filename }, [], d),
        h('div', { class: 'v5-sh-member-path', text: `${item.path} · ${formatBytes(item.bytes)}` }, [], d),
      ], d),
      h('span', { class: 'v5-sh-flag-badge', text: (item.reasons || []).map((r) => FLAG_REASON_LABELS[r] || r).join(' / ') }, [], d),
    ], d)))
  }

  function renderFooter(d) {
    const selectableMap = collectSelectableMembersMap()
    const chosen = Array.from(selectedIds).map((id) => selectableMap.get(id)).filter(Boolean)
    const chosenBytes = chosen.reduce((acc, m) => acc + Number(m.bytes || 0), 0)
    const archivableCount = chosen.filter((m) => !m.inArchived).length

    const statusText = chosen.length > 0
      ? `已选 ${chosen.length} 份可整理文件（约 ${formatBytes(chosenBytes)}）`
      : '请勾选需要归档或移入回收站的副本/旧版本'

    footEl.replaceChildren(
      h('span', { class: 'v5-sh-foot-meta', dataset: { testid: 'hygiene-selected-summary' }, text: statusText }, [], d),
      h('div', { class: 'v5-sh-foot-actions' }, [
        h('button', {
          type: 'button',
          class: 'v5-sh-btn-secondary',
          disabled: busy || archivableCount === 0,
          dataset: { testid: 'hygiene-archive-btn' },
          text: busy ? '处理中…' : `归档至 archived/${archivableCount > 0 ? ` (${archivableCount})` : ''}`,
          on: { click: () => void runCleanupAction('archive') },
        }, [], d),
        h('button', {
          type: 'button',
          class: 'v5-sh-btn-primary',
          disabled: busy || chosen.length === 0,
          dataset: { testid: 'hygiene-trash-btn' },
          text: busy ? '处理中…' : `移入回收站${chosen.length > 0 ? ` (${chosen.length})` : ''}`,
          on: { click: () => void runCleanupAction('trash') },
        }, [], d),
      ], d),
    )
  }

  function render() {
    const d = getDoc()
    if (!d || !isOpen()) return
    renderHeader(d)
    renderBody(d)
    renderFooter(d)
  }

  async function loadHygiene() {
    if (!projectId) return null
    if (abortCtrl) { try { abortCtrl.abort() } catch { /* ignore */ } }
    abortCtrl = typeof AbortController === 'function' ? new AbortController() : null
    const seq = ++loadSeq
    loading = true
    loadError = ''
    render()
    try {
      const res = await fetchHygiene(projectId, abortCtrl ? { signal: abortCtrl.signal } : {})
      if (destroyed || seq !== loadSeq || !isOpen()) return null
      data = res || null
      if (activeTab === 'duplicates' && !(data?.duplicateGroups?.length > 0) && (data?.versionClusters?.length > 0)) {
        activeTab = 'versions'
      }
      loading = false
      render()
      return data
    } catch (err) {
      if (destroyed || seq !== loadSeq || err?.name === 'AbortError') return null
      loading = false
      loadError = err?.message || '扫描空间整理建议失败，请重试'
      render()
      return null
    }
  }

  async function open(nextProjectId, { initialTab = null } = {}) {
    if (destroyed || !nextProjectId) return false
    if (!ensureShellMounted()) return false
    projectId = String(nextProjectId)
    selectedIds.clear()
    activeTab = initialTab || 'duplicates'
    await loadHygiene()
    return true
  }

  return {
    open,
    close,
    isOpen,
    getData: () => data,
    destroy() { destroyed = true; close() },
  }
}
