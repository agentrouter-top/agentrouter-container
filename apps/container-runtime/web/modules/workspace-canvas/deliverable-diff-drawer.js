// Calm Solid-Porcelain Deliverable Version Diff & Numeric-Change Highlight Drawer.
// Pure DOM composition ONLY: ZERO `.innerHTML`, ZERO `backdrop-filter`, ZERO `window.confirm`.
import { getFileVersionDiff, rollbackFileVersion } from '../api-tree-crud.js'
import {
  mk,
  renderDiffLinesSheet,
  renderNonReadyStateCard,
  renderNumericSpotlight,
  renderSectionJumps,
} from './deliverable-diff-renderers.js'

function formatShortTimeZh(isoStr) {
  if (!isoStr) return ''
  const ts = Date.parse(isoStr)
  if (!Number.isFinite(ts)) return ''
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000))
  if (diffSec < 60) return '刚刚'
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`
  return `${Math.floor(diffSec / 86400)} 天前`
}

function versionOptionLabel(v) {
  const lbl = v.versionLabel || `v${v.versionNum}`
  const tag = v.isCurrent ? '（当前版）' : v.note ? ` · ${String(v.note).slice(0, 14)}` : ''
  return `${lbl}${tag}`
}

export function createDeliverableDiffDrawer({
  doc: docOverride = null,
  win: winOverride = null,
  fetchDiff = getFileVersionDiff,
  rollbackVersion = rollbackFileVersion,
  onRolledBack = null,
  onShowToast = null,
  onCloseChange = null,
} = {}) {
  const getDoc = () => docOverride || (typeof document !== 'undefined' ? document : null)
  const getWin = () => winOverride || (typeof window !== 'undefined' ? window : null)

  let overlayEl = null
  let modalEl = null
  let headerEl = null
  let bodyEl = null
  let footerEl = null
  let destroyed = false
  let abortCtrl = null
  let loadSeq = 0
  let pulseTimer = null

  let currentCtx = { projectId: '', file: null, fromVersionId: null, toVersionId: null }
  let activeData = null
  let loading = false
  let loadError = ''
  let viewMode = 'changes'
  let expandedRanges = new Set()
  let rollbackArmed = false
  let rollingBack = false

  function isOpen() {
    return Boolean(overlayEl && overlayEl.parentNode)
  }

  function handleKeyDown(evt) {
    if (!evt || evt.key !== 'Escape' || !isOpen()) return
    evt.preventDefault?.()
    close()
  }

  function close() {
    if (abortCtrl) { try { abortCtrl.abort() } catch { /* ignore */ }; abortCtrl = null }
    if (pulseTimer) { clearTimeout(pulseTimer); pulseTimer = null }
    getWin()?.removeEventListener?.('keydown', handleKeyDown)
    if (overlayEl) {
      overlayEl.remove?.()
      overlayEl = null
      modalEl = null
      headerEl = null
      bodyEl = null
      footerEl = null
    }
    rollbackArmed = false
    onCloseChange?.(false)
  }

  function ensureShellMounted() {
    const d = getDoc()
    const w = getWin()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode) return true

    headerEl = mk(d, 'div', { className: 'v5-dd-head' })
    bodyEl = mk(d, 'div', { className: 'v5-dd-body', tabindex: '-1' })
    footerEl = mk(d, 'div', { className: 'v5-dd-foot' })
    modalEl = mk(d, 'section', {
      className: 'v5-dd-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '交付物版本改动对比',
      dataset: { testid: 'deliverable-diff-modal' },
    }, [headerEl, bodyEl, footerEl])

    overlayEl = mk(d, 'div', {
      className: 'v5-dd-overlay',
      dataset: { testid: 'deliverable-diff-overlay' },
      on: { click: (e) => { if (e.target === overlayEl) close() } },
    }, [modalEl])

    d.body.appendChild(overlayEl)
    w?.addEventListener?.('keydown', handleKeyDown)
    onCloseChange?.(true)
    return true
  }

  function jumpToDiffLine(diffLineIndex) {
    if (!bodyEl || diffLineIndex === null || diffLineIndex === undefined) return
    if (viewMode === 'numeric' && !bodyEl.querySelector?.(`[data-diff-line-idx="${diffLineIndex}"]`)) {
      viewMode = 'changes'
      render()
    }
    if (!bodyEl.querySelector?.(`[data-diff-line-idx="${diffLineIndex}"]`)) {
      viewMode = 'all'
      render()
    }
    const target = bodyEl.querySelector?.(`[data-diff-line-idx="${diffLineIndex}"]`)
    if (!target) return
    target.scrollIntoView?.({ block: 'center', behavior: 'smooth' })
    for (const prev of bodyEl.querySelectorAll?.('.v5-dd-row.is-pulse') || []) {
      prev.classList?.remove?.('is-pulse')
    }
    target.classList?.add?.('is-pulse')
    if (pulseTimer) clearTimeout(pulseTimer)
    pulseTimer = setTimeout(() => { target.classList?.remove?.('is-pulse'); pulseTimer = null }, 1500)
  }

  async function handleConfirmRollback() {
    const fromVer = activeData?.fromVersion
    if (!fromVer || fromVer.isCurrent || rollingBack || typeof rollbackVersion !== 'function') return
    rollingBack = true
    render()
    try {
      const res = await rollbackVersion(currentCtx.projectId, currentCtx.file.id, fromVer.id)
      if (destroyed) return
      rollbackArmed = false
      const nextVer = Number(res?.newVersionNum || res?.file?.versionNum || (activeData.toVersion?.versionNum || 1) + 1)
      onShowToast?.(`已恢复至 ${fromVer.versionLabel}（生成新版本 v${nextVer}，原版本已保留）`, 'ok', 3400)
      onRolledBack?.({
        projectId: currentCtx.projectId,
        fileId: currentCtx.file.id,
        filename: activeData.filename || currentCtx.file.filename,
        versionNum: nextVer,
        file: res?.file || null,
      })
      await loadDiff({ fromVersionId: 'previous', toVersionId: 'current' })
    } catch (err) {
      if (!destroyed) onShowToast?.(err?.message || '恢复版本失败，请重试', 'warn', 3400)
    } finally {
      rollingBack = false
      if (!destroyed && isOpen()) render()
    }
  }

  function renderHeader(d) {
    const filename = activeData?.filename || currentCtx.file?.filename || '交付文档'
    const versions = Array.isArray(activeData?.versions) ? activeData.versions : []
    const fromId = activeData?.fromVersion?.id || ''
    const toId = activeData?.toVersion?.id || 'current'
    const earliest = versions.length >= 3 ? versions[versions.length - 1] : null

    const titleWrap = mk(d, 'div', { className: 'v5-dd-title-row' }, [
      mk(d, 'div', { className: 'v5-dd-title-group' }, [
        mk(d, 'span', { className: 'v5-dd-title', text: filename }),
        mk(d, 'span', { className: 'v5-dd-badge', text: activeData?.format === 'docx' ? 'Word 正文对比' : '版本改动对比' }),
      ]),
      mk(d, 'button', {
        type: 'button',
        className: 'v5-dd-close-btn',
        'aria-label': '关闭版本对比',
        dataset: { testid: 'deliverable-diff-close' },
        text: '×',
        on: { click: close },
      }),
    ])

    const controls = []
    if (versions.length >= 2) {
      const fromSelect = mk(d, 'select', {
        className: 'v5-dd-select',
        'aria-label': '选择基准版本',
        dataset: { testid: 'diff-from-select' },
        on: { change: (e) => { rollbackArmed = false; void loadDiff({ fromVersionId: e.target.value, toVersionId: toId }) } },
      }, versions.map((v) => mk(d, 'option', { value: v.id, selected: v.id === fromId, text: versionOptionLabel(v) })))

      const toSelect = mk(d, 'select', {
        className: 'v5-dd-select',
        'aria-label': '选择目标版本',
        dataset: { testid: 'diff-to-select' },
        on: { change: (e) => { rollbackArmed = false; void loadDiff({ fromVersionId: fromId || 'previous', toVersionId: e.target.value }) } },
      }, versions.map((v) => mk(d, 'option', { value: v.id, selected: v.id === toId, text: versionOptionLabel(v) })))

      const pairGroup = mk(d, 'div', { className: 'v5-dd-pair-bar' }, [
        mk(d, 'span', { className: 'v5-dd-pair-lbl', text: '基准' }),
        fromSelect,
        mk(d, 'span', { className: 'v5-dd-arrow', text: '→' }),
        mk(d, 'span', { className: 'v5-dd-pair-lbl', text: '目标' }),
        toSelect,
      ])
      if (earliest && earliest.id !== fromId) {
        pairGroup.appendChild(mk(d, 'button', {
          type: 'button',
          className: 'v5-dd-quick-btn',
          dataset: { testid: 'diff-compare-first-btn' },
          text: `对比初版 ${earliest.versionLabel}`,
          on: { click: () => { rollbackArmed = false; void loadDiff({ fromVersionId: earliest.id, toVersionId: toId }) } },
        }))
      }
      controls.push(pairGroup)
    }

    if (activeData?.status === 'ready') {
      const stats = activeData.stats || { added: 0, removed: 0, numericChanges: 0, changedSections: 0 }
      const segBtns = [
        mk(d, 'button', { type: 'button', className: `v5-dd-seg-btn${viewMode === 'changes' ? ' is-active' : ''}`, dataset: { testid: 'diff-mode-changes' }, text: '仅看改动', on: { click: () => { viewMode = 'changes'; render() } } }),
        mk(d, 'button', { type: 'button', className: `v5-dd-seg-btn${viewMode === 'all' ? ' is-active' : ''}`, dataset: { testid: 'diff-mode-all' }, text: '完整上下文', on: { click: () => { viewMode = 'all'; render() } } }),
      ]
      if (stats.numericChanges > 0) {
        segBtns.push(mk(d, 'button', { type: 'button', className: `v5-dd-seg-btn${viewMode === 'numeric' ? ' is-active' : ''}`, dataset: { testid: 'diff-mode-numeric' }, text: `仅看数值 (${stats.numericChanges})`, on: { click: () => { viewMode = 'numeric'; render() } } }))
      }
      const kpis = [
        mk(d, 'span', { className: 'v5-dd-kpi is-add', text: `+${stats.added} 新增` }),
        mk(d, 'span', { className: 'v5-dd-kpi is-del', text: `−${stats.removed} 删改` }),
      ]
      if (stats.numericChanges > 0) kpis.push(mk(d, 'span', { className: 'v5-dd-kpi is-num', text: `${stats.numericChanges} 处数值变动` }))
      if (stats.changedSections > 0) kpis.push(mk(d, 'span', { className: 'v5-dd-kpi is-sec', text: `${stats.changedSections} 个章节` }))

      controls.push(mk(d, 'div', { className: 'v5-dd-toolbar' }, [
        mk(d, 'div', { className: 'v5-dd-kpi-row' }, kpis),
        mk(d, 'div', { className: 'v5-dd-seg', role: 'tablist' }, segBtns),
      ]))
    }

    headerEl.replaceChildren(titleWrap, ...controls)
  }

  function renderBody(d) {
    if (loading) {
      bodyEl.replaceChildren(mk(d, 'div', { className: 'v5-dd-state-card', dataset: { testid: 'diff-loading' } }, [
        mk(d, 'p', { className: 'v5-dd-state-title', text: '正在比对版本改动与关键数值…' }),
      ]))
      return
    }
    if (loadError) {
      bodyEl.replaceChildren(mk(d, 'div', { className: 'v5-dd-state-card is-error', dataset: { testid: 'diff-error' } }, [
        mk(d, 'p', { className: 'v5-dd-state-title', text: '无法加载版本对比' }),
        mk(d, 'p', { className: 'v5-dd-state-sub', text: loadError }),
        mk(d, 'button', { type: 'button', className: 'v5-dd-primary-btn', text: '重新加载', on: { click: () => void loadDiff({ fromVersionId: currentCtx.fromVersionId, toVersionId: currentCtx.toVersionId }) } }),
      ]))
      return
    }
    if (!activeData) {
      bodyEl.replaceChildren(mk(d, 'div', { className: 'v5-dd-state-card' }, [
        mk(d, 'p', { className: 'v5-dd-state-title', text: '暂无可对比的交付文档' }),
      ]))
      return
    }
    if (activeData.status !== 'ready') {
      bodyEl.replaceChildren(renderNonReadyStateCard(d, activeData, (fromId, toId) => {
        void loadDiff({ fromVersionId: fromId, toVersionId: toId })
      }))
      return
    }

    const parts = [
      renderNumericSpotlight(d, activeData.numericChanges, jumpToDiffLine),
      renderSectionJumps(d, activeData.sections, jumpToDiffLine),
      renderDiffLinesSheet(d, activeData, {
        viewMode,
        expandedRanges,
        onExpandRange: (key) => { expandedRanges.add(key); render() },
      }),
    ].filter(Boolean)
    bodyEl.replaceChildren(...parts)
  }

  function renderFooter(d) {
    const fromVer = activeData?.fromVersion
    const toVer = activeData?.toVersion
    const canRollback = Boolean(fromVer && !fromVer.isCurrent && typeof rollbackVersion === 'function' && currentCtx.file?.id)
    const leftCopy = fromVer
      ? `${fromVer.versionLabel}（${formatShortTimeZh(fromVer.createdAt) || '历史快照'}） → ${toVer?.versionLabel || '当前版'} · 共 ${activeData?.versions?.length || 1} 个版本`
      : `${toVer?.versionLabel || 'v1'} · 首发版本`

    const rightNodes = []
    if (canRollback && rollbackArmed) {
      rightNodes.push(
        mk(d, 'span', { className: 'v5-dd-confirm-hint', text: `无损恢复至 ${fromVer.versionLabel}（保留当前版）？` }),
        mk(d, 'button', { type: 'button', className: 'v5-dd-secondary-btn', disabled: rollingBack, text: '取消', on: { click: () => { rollbackArmed = false; render() } } }),
        mk(d, 'button', { type: 'button', className: 'v5-dd-primary-btn', disabled: rollingBack, dataset: { testid: 'diff-confirm-rollback-btn' }, text: rollingBack ? '正在恢复…' : '确认恢复', on: { click: () => void handleConfirmRollback() } }),
      )
    } else {
      if (canRollback) {
        rightNodes.push(mk(d, 'button', { type: 'button', className: 'v5-dd-secondary-btn', dataset: { testid: 'diff-arm-rollback-btn' }, text: `恢复基准版 ${fromVer.versionLabel}`, on: { click: () => { rollbackArmed = true; render() } } }))
      }
      rightNodes.push(mk(d, 'button', { type: 'button', className: 'v5-dd-secondary-btn', text: '关闭', on: { click: close } }))
    }

    footerEl.replaceChildren(
      mk(d, 'span', { className: 'v5-dd-foot-meta', text: leftCopy }),
      mk(d, 'div', { className: 'v5-dd-foot-actions' }, rightNodes),
    )
  }

  function render() {
    const d = getDoc()
    if (!d || !isOpen()) return
    renderHeader(d)
    renderBody(d)
    renderFooter(d)
  }

  async function loadDiff({ fromVersionId = null, toVersionId = null } = {}) {
    if (!currentCtx.projectId || !currentCtx.file?.id) return null
    if (abortCtrl) { try { abortCtrl.abort() } catch { /* ignore */ } }
    abortCtrl = typeof AbortController === 'function' ? new AbortController() : null
    const seq = ++loadSeq
    currentCtx.fromVersionId = fromVersionId
    currentCtx.toVersionId = toVersionId
    loading = true
    loadError = ''
    expandedRanges = new Set()
    render()

    try {
      const res = await fetchDiff(
        currentCtx.projectId,
        currentCtx.file.id,
        { from: fromVersionId, to: toVersionId },
        abortCtrl ? { signal: abortCtrl.signal } : {},
      )
      if (destroyed || seq !== loadSeq || !isOpen()) return null
      activeData = res || null
      if (viewMode === 'numeric' && !(activeData?.numericChanges?.length > 0)) viewMode = 'changes'
      loading = false
      render()
      return activeData
    } catch (err) {
      if (destroyed || seq !== loadSeq || err?.name === 'AbortError') return null
      loading = false
      loadError = err?.message || '请求失败，请稍后重试'
      render()
      return null
    }
  }

  async function open({ projectId, file, fromVersionId = null, toVersionId = null } = {}) {
    if (destroyed || !projectId || !file?.id) return false
    if (!ensureShellMounted()) return false
    currentCtx = { projectId: String(projectId), file, fromVersionId, toVersionId }
    activeData = null
    viewMode = 'changes'
    rollbackArmed = false
    await loadDiff({ fromVersionId, toVersionId })
    return true
  }

  return {
    open,
    close,
    isOpen,
    getActiveData: () => activeData,
    destroy() { destroyed = true; close() },
  }
}
