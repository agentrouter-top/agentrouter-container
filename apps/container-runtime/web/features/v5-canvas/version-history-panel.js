// Non-Modal Version History, Calm Rose/Emerald Diff & Safe 1-Click Restore Panel (`supp-05-version-history.png`).
// Wired directly to real `getProjectVersions`, `getProjectVersionDiff`, and `restoreProjectVersion`.
// ZERO native confirm dialogs, ZERO blur surfaces, ZERO unsafe HTML string interpolation!

import {
  getProjectVersionDiff,
  getProjectVersions,
  restoreProjectVersion,
} from '../../modules/api.js'
import { el, formatRelativeTimeZh } from './dom-utils.js'

function computeNextForwardVersionLabel(currentVersion = 'v0.1') {
  const m = String(currentVersion || 'v0.1').trim().match(/^v?(\d+)\.(\d+)$/i)
  if (!m) return '新版本'
  return `v${Number(m[1])}.${Number(m[2]) + 1}`
}

function buildInlineWordSegments(oldText, newText) {
  const oldStr = String(oldText || '')
  const newStr = String(newText || '')
  if (oldStr === newStr) return [{ type: 'eq', text: newStr }]

  // Prefix / suffix commonality without splitting inside numbers or ASCII words
  let prefixLen = 0
  const maxPrefix = Math.min(oldStr.length, newStr.length)
  while (prefixLen < maxPrefix && oldStr[prefixLen] === newStr[prefixLen]) {
    prefixLen += 1
  }
  while (prefixLen > 0 && /[0-9A-Za-z._]/.test(oldStr[prefixLen - 1])) {
    prefixLen -= 1
  }
  let suffixLen = 0
  const maxSuffix = Math.min(oldStr.length - prefixLen, newStr.length - prefixLen)
  while (
    suffixLen < maxSuffix &&
    oldStr[oldStr.length - 1 - suffixLen] === newStr[newStr.length - 1 - suffixLen]
  ) {
    suffixLen += 1
  }
  while (suffixLen > 0 && /[0-9A-Za-z._]/.test(oldStr[oldStr.length - suffixLen])) {
    suffixLen -= 1
  }

  const out = []
  if (prefixLen > 0) out.push({ type: 'eq', text: oldStr.slice(0, prefixLen) })
  const delMid = oldStr.slice(prefixLen, oldStr.length - suffixLen)
  const addMid = newStr.slice(prefixLen, newStr.length - suffixLen)
  if (delMid) out.push({ type: 'del', text: delMid })
  if (addMid) out.push({ type: 'add', text: addMid })
  if (suffixLen > 0) out.push({ type: 'eq', text: oldStr.slice(oldStr.length - suffixLen) })
  return out
}

function renderInlineProseDiff(host, diffLines = []) {
  const frag = document.createDocumentFragment()
  const lines = Array.isArray(diffLines) ? diffLines : []
  if (lines.length === 0) {
    host.replaceChildren(el('p', { className: 'v5-diff-empty', text: '两个版本之间暂无文本差异。' }))
    return
  }

  for (let i = 0; i < lines.length; i += 1) {
    const cur = lines[i]
    const next = lines[i + 1]

    // Pair adjacent del + add lines into a single inline rose/emerald prose diff paragraph
    if (cur?.type === 'del' && next?.type === 'add') {
      const p = el('p', { className: 'v5-diff-p' })
      const segs = buildInlineWordSegments(cur.text, next.text)
      for (const seg of segs) {
        if (seg.type === 'del') {
          p.appendChild(el('span', { className: 'v5-d-del', text: seg.text }))
          p.appendChild(document.createTextNode(' '))
        } else if (seg.type === 'add') {
          p.appendChild(el('span', { className: 'v5-d-add', text: seg.text }))
        } else {
          p.appendChild(document.createTextNode(seg.text))
        }
      }
      frag.appendChild(p)
      i += 1
      continue
    }

    const txt = String(cur?.text || '')
    if (!txt.trim()) continue

    if (cur?.type === 'del') {
      frag.appendChild(el('p', { className: 'v5-diff-p' }, el('span', { className: 'v5-d-del', text: txt })))
    } else if (cur?.type === 'add') {
      frag.appendChild(el('p', { className: 'v5-diff-p' }, el('span', { className: 'v5-d-add', text: txt })))
    } else if (/^#{1,3}\s+/.test(txt)) {
      frag.appendChild(el('h3', { className: 'v5-diff-sec-h', text: txt.replace(/^#{1,3}\s+/, '') }))
    } else {
      frag.appendChild(el('p', { className: 'v5-diff-p is-ctx', text: txt }))
    }
  }

  host.replaceChildren(frag)
}

function renderLineByLineDiff(host, diffLines = []) {
  const list = el('div', { className: 'v5-diff-line-list' })
  const lines = Array.isArray(diffLines) ? diffLines : []
  if (lines.length === 0) {
    host.replaceChildren(el('p', { className: 'v5-diff-empty', text: '两个版本之间暂无逐行差异。' }))
    return
  }

  for (const row of lines) {
    const t = row?.type === 'del' ? 'del' : row?.type === 'add' ? 'add' : 'ctx'
    const sign = t === 'del' ? '−' : t === 'add' ? '+' : ' '
    list.appendChild(
      el(
        'div',
        { className: `v5-dl-row is-${t}` },
        el('span', { className: 'v5-dl-sign', text: sign }),
        el('span', { className: 'v5-dl-text', text: String(row?.text ?? '') || ' ' }),
      ),
    )
  }

  host.replaceChildren(list)
}

export function mountVersionHistoryPanel(
  container,
  {
    projectId,
    initialVersionCode = null,
    fetchVersions = getProjectVersions,
    fetchVersionDiff = getProjectVersionDiff,
    restoreVersion = restoreProjectVersion,
    onBack = null,
    onRestored = null,
    onShowToast = null,
  } = {},
) {
  let destroyed = false
  let abortCtrl = null
  let versions = []
  let currentVersion = 'v0.1'
  let selectedVersionId = null
  let diffMode = 'inline' // 'inline' | 'lines'
  let activeDiff = null
  let diffLoading = false
  let restoreArmed = false
  let restoring = false
  let loadError = ''

  const shell = el('div', { className: 'v5-ver-shell', dataset: { v5View: 'versions' } })

  // ---- Left 240px Timeline Rail ----
  const railTitleEl = el('span', { className: 'v5-ver-rail-title', text: '版本记录' })
  const backBtn = el('button', {
    type: 'button',
    className: 'v5-ver-back-btn',
    text: '← 返回',
    on: { click: () => onBack?.() },
  })
  const railHead = el('div', { className: 'v5-ver-rail-head' }, railTitleEl, backBtn)
  const timelineEl = el('div', { className: 'v5-ver-timeline', role: 'list', 'aria-label': '版本快照时间线' })
  const railEl = el('aside', { className: 'v5-ver-rail', 'aria-label': '版本记录时间线' }, railHead, timelineEl)

  // ---- Right Diff Stage ----
  const diffTitleEl = el('span', { className: 'v5-vdb-title', text: '版本对比' })
  const diffRangeEl = el('span', { className: 'v5-vdb-range', text: '—' })
  const btnInlineMode = el('button', {
    type: 'button',
    className: 'v5-diff-seg-btn is-active',
    text: '内联对比',
    dataset: { diffMode: 'inline' },
    on: {
      click: () => {
        diffMode = 'inline'
        renderDiffStage()
      },
    },
  })
  const btnLinesMode = el('button', {
    type: 'button',
    className: 'v5-diff-seg-btn',
    text: '逐行对比',
    dataset: { diffMode: 'lines' },
    on: {
      click: () => {
        diffMode = 'lines'
        renderDiffStage()
      },
    },
  })
  const restoreTriggerBtn = el('button', {
    type: 'button',
    className: 'v5-ver-restore-trigger is-hidden',
    text: '恢复此版本',
    on: {
      click: () => {
        restoreArmed = !restoreArmed
        renderDiffStage()
      },
    },
  })

  const diffBar = el(
    'div',
    { className: 'v5-ver-diff-bar' },
    el('div', { className: 'v5-vdb-l' }, diffTitleEl, diffRangeEl),
    el(
      'div',
      { className: 'v5-vdb-r' },
      el('div', { className: 'v5-diff-seg', role: 'tablist' }, btnInlineMode, btnLinesMode),
      restoreTriggerBtn,
    ),
  )

  const diffScrollEl = el('div', { className: 'v5-ver-diff-scroll', tabindex: '-1' })
  const diffPaneEl = el('div', { className: 'v5-ver-diff-pane' }, diffBar, diffScrollEl)

  shell.append(railEl, diffPaneEl)
  container.replaceChildren(shell)

  function getSelectedVersion() {
    return versions.find((v) => v.id === selectedVersionId) || versions[0] || null
  }

  function isVersionCurrent(v) {
    if (!v) return false
    if (versions[0] && v.id === versions[0].id && v.version === currentVersion) return true
    return v.isCurrent === true || v.version === currentVersion
  }

  function renderTimeline() {
    railTitleEl.textContent = versions.length > 0 ? `版本记录 · ${versions.length} 个快照` : '版本记录'
    if (loadError) {
      timelineEl.replaceChildren(
        el(
          'div',
          { className: 'v5-ver-empty' },
          el('p', { text: loadError }),
          el('button', {
            type: 'button',
            className: 'v5-whisper-btn',
            text: '重新加载',
            on: { click: () => void loadVersions() },
          }),
        ),
      )
      return
    }
    if (versions.length === 0) {
      timelineEl.replaceChildren(el('div', { className: 'v5-ver-empty', text: '暂无已记录的版本快照。' }))
      return
    }

    const frag = document.createDocumentFragment()
    for (const v of versions) {
      const current = isVersionCurrent(v)
      const selected = v.id === selectedVersionId
      const added = Number(v.stats?.added ?? v.added ?? 0)
      const removed = Number(v.stats?.removed ?? v.removed ?? 0)
      const statWrap =
        added > 0 || removed > 0
          ? el(
              'span',
              { className: 'v5-ver-stat' },
              el('span', { className: 'v5-st-add', text: `+${added}` }),
              el('span', { className: 'v5-st-del', text: `−${removed}` }),
            )
          : null

      const rowBtn = el(
        'button',
        {
          type: 'button',
          role: 'listitem',
          className: `v5-ver-item${current ? ' is-current' : ''}${selected ? ' is-selected' : ''}`,
          dataset: { versionId: v.id, versionCode: v.version },
          on: {
            click: () => {
              selectedVersionId = v.id
              restoreArmed = false
              renderTimeline()
              void loadDiffForSelected()
            },
          },
        },
        el('span', { className: 'v5-ver-dot', 'aria-hidden': 'true' }),
        el(
          'div',
          { className: 'v5-ver-row-top' },
          el(
            'span',
            { className: 'v5-ver-code-wrap' },
            el('span', { className: 'v5-ver-code', text: v.version || 'v0.1' }),
            current ? el('span', { className: 'v5-ver-cur-tag', text: '当前' }) : null,
          ),
          statWrap,
        ),
        el('div', { className: 'v5-ver-summary', text: v.summary || v.path || '版本快照' }),
        el('div', {
          className: 'v5-ver-meta',
          text: `${formatRelativeTimeZh(v.createdAt)}${v.createdBy ? ` · ${v.createdBy === 'agent' ? 'Agent 协同' : v.createdBy === 'customer' ? '用户操作' : '系统记录'}` : ''}`,
        }),
      )
      frag.appendChild(rowBtn)
    }
    timelineEl.replaceChildren(frag)
  }

  async function handleConfirmRestore(verObj) {
    if (!verObj || restoring) return
    restoring = true
    renderDiffStage()
    try {
      const res = await restoreVersion(projectId, verObj.id)
      if (destroyed) return
      restoreArmed = false
      const newVer = res?.newVersion || computeNextForwardVersionLabel(currentVersion)
      onShowToast?.(`已安全恢复 ${verObj.version} 并生成新版本 ${newVer}（原 ${currentVersion} 已完整留存）`, 'ok')
      onRestored?.(res)
      await loadVersions(res?.snapshot?.id || null)
    } catch (err) {
      if (!destroyed) {
        onShowToast?.(err?.message || '版本恢复失败，请重试', 'warn')
      }
    } finally {
      restoring = false
      if (!destroyed) renderDiffStage()
    }
  }

  function renderDiffStage() {
    btnInlineMode.classList.toggle('is-active', diffMode === 'inline')
    btnLinesMode.classList.toggle('is-active', diffMode === 'lines')

    const verObj = getSelectedVersion()
    const isCur = isVersionCurrent(verObj)

    if (!verObj) {
      diffTitleEl.textContent = '版本对比'
      diffRangeEl.textContent = '—'
      restoreTriggerBtn.classList.add('is-hidden')
      diffScrollEl.replaceChildren(
        el('div', { className: 'v5-diff-sheet' }, el('p', { className: 'v5-diff-empty', text: '请选择左侧版本快照查看改动对比。' })),
      )
      return
    }

    const canRestore = !isCur && !String(verObj.id || '').startsWith('synthetic_')
    restoreTriggerBtn.classList.toggle('is-hidden', !canRestore)
    restoreTriggerBtn.classList.toggle('is-armed', restoreArmed)
    restoreTriggerBtn.textContent = `恢复至 ${verObj.version}`

    const docLabel = activeDiff?.path || verObj.path || 'README.md'
    diffTitleEl.textContent = docLabel
    const fromLabel = activeDiff?.fromVersion || verObj.version
    const toLabel = activeDiff?.toVersion || currentVersion
    diffRangeEl.textContent = fromLabel === toLabel ? `${fromLabel} · 基准快照` : `${fromLabel} → ${toLabel}`

    const frag = document.createDocumentFragment()

    // Non-Modal Safe Inline 1-Click Restore Bar (zero native confirm dialogs!)
    if (canRestore && restoreArmed) {
      const nextVerLabel = computeNextForwardVersionLabel(currentVersion)
      const cancelBtn = el('button', {
        type: 'button',
        className: 'v5-rc-btn-cancel',
        text: '取消',
        disabled: restoring,
        on: {
          click: () => {
            restoreArmed = false
            renderDiffStage()
          },
        },
      })
      const confirmBtn = el('button', {
        type: 'button',
        className: 'v5-rc-btn-confirm',
        text: restoring ? '正在恢复…' : `确认恢复为 ${nextVerLabel}`,
        disabled: restoring,
        dataset: { confirmRestoreVersion: verObj.id },
        on: { click: () => void handleConfirmRestore(verObj) },
      })
      const restoreBar = el(
        'div',
        { className: 'v5-restore-confirm-bar', role: 'region', 'aria-label': '安全恢复历史版本确认' },
        el(
          'div',
          { className: 'v5-rc-copy' },
          el('span', { className: 'v5-rc-title', text: `将《${docLabel}》恢复至快照 ${verObj.version}？` }),
          el('span', {
            className: 'v5-rc-sub',
            text: `操作完全无损：系统会自动保留当前 ${currentVersion} 为历史节点，并以 ${verObj.version} 内容生成新版本 ${nextVerLabel}。`,
          }),
        ),
        el('div', { className: 'v5-rc-actions' }, cancelBtn, confirmBtn),
      )
      frag.appendChild(restoreBar)
    }

    const sheet = el('article', { className: 'v5-diff-sheet' })
    const stats = activeDiff?.stats || { added: 0, removed: 0 }
    const sheetMeta = el(
      'div',
      { className: 'v5-diff-sheet-meta' },
      el('span', { text: `${docLabel} · +${stats.added || 0} / −${stats.removed || 0}` }),
      el(
        'span',
        { className: 'v5-diff-legend' },
        el('span', { className: 'v5-dl-chip' }, el('span', { className: 'v5-dl-sw is-del' }), el('span', { text: '删改原文' })),
        el('span', { className: 'v5-dl-chip' }, el('span', { className: 'v5-dl-sw is-add' }), el('span', { text: '修订新增' })),
      ),
    )

    const diffBody = el('div', { className: 'v5-diff-body' })
    if (diffLoading) {
      diffBody.appendChild(el('p', { className: 'v5-diff-empty', text: '正在计算文本差异…' }))
    } else if (diffMode === 'lines') {
      renderLineByLineDiff(diffBody, activeDiff?.lines || [])
    } else {
      renderInlineProseDiff(diffBody, activeDiff?.lines || [])
    }

    sheet.append(sheetMeta, diffBody)
    frag.appendChild(sheet)
    diffScrollEl.replaceChildren(frag)
  }

  async function loadDiffForSelected() {
    const verObj = getSelectedVersion()
    if (!verObj || !projectId) {
      activeDiff = null
      renderDiffStage()
      return null
    }
    diffLoading = true
    renderDiffStage()
    try {
      const compareTarget = isVersionCurrent(verObj) && versions[1] ? versions[1].id : 'current'
      const res = await fetchVersionDiff(projectId, verObj.id, compareTarget)
      if (destroyed) return null
      activeDiff = res || { lines: [], stats: { added: 0, removed: 0 } }
      diffLoading = false
      renderDiffStage()
      return activeDiff
    } catch {
      if (destroyed) return null
      activeDiff = { lines: [], stats: { added: 0, removed: 0 } }
      diffLoading = false
      renderDiffStage()
      return null
    }
  }

  async function loadVersions(selectIdOverride = null) {
    if (!projectId) {
      versions = []
      renderTimeline()
      renderDiffStage()
      return null
    }
    if (abortCtrl) abortCtrl.abort()
    abortCtrl = typeof AbortController === 'function' ? new AbortController() : null
    loadError = ''
    timelineEl.replaceChildren(el('div', { className: 'v5-ver-empty', text: '正在加载版本记录…' }))

    try {
      const res = await fetchVersions(projectId, abortCtrl ? { signal: abortCtrl.signal } : {})
      if (destroyed) return null
      versions = Array.isArray(res?.versions) ? res.versions : []
      currentVersion = res?.currentVersion || versions[0]?.version || 'v0.1'

      if (selectIdOverride && versions.some((v) => v.id === selectIdOverride)) {
        selectedVersionId = selectIdOverride
      } else if (initialVersionCode) {
        const matchByCode = versions.find(
          (v) => String(v.version || '').toLowerCase() === String(initialVersionCode).toLowerCase(),
        )
        selectedVersionId = matchByCode?.id || versions[0]?.id || null
      } else {
        // Default to previous snapshot when available so diff comparison is immediately informative
        selectedVersionId = (versions[1] || versions[0])?.id || null
      }

      renderTimeline()
      await loadDiffForSelected()
      return res
    } catch (err) {
      if (destroyed || err?.name === 'AbortError') return null
      loadError = err?.message || '读取版本记录失败'
      renderTimeline()
      renderDiffStage()
      return null
    }
  }

  void loadVersions()

  return {
    el: shell,
    reload: loadVersions,
    getVersions: () => [...versions],
    getSelectedVersion,
    getDiffMode: () => diffMode,
    destroy() {
      destroyed = true
      if (abortCtrl) abortCtrl.abort()
    },
  }
}
