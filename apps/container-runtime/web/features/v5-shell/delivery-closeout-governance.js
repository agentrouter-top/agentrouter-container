// Calm, non-blocking Doc-CI & Governance Pre-Flight helper for XuZhang V5 Delivery Close-Out Sheet.
// Lazily fetches cached `GET /doc-governance`, supports 1-click `POST /doc-governance/run-ci`,
// and degrades silently when offline/unconfigured so delivery export is NEVER blocked.

import { fetchProjectDocGovernance, runProjectDocCi } from '../v5-doc-governance/api-doc-governance.js'
import { h } from './dom-utils.js'

export function deriveGovernanceChecklistRows(snapshot, { loading = false, runningCi = false } = {}) {
  const rows = []

  if (runningCi) {
    rows.push({
      id: 'doc-ci',
      ok: true,
      label: '正在运行文档质检（Doc-CI）…',
      meta: '快速体检中',
      actions: [],
    })
  } else if (snapshot?.lastCiRun) {
    const run = snapshot.lastCiRun
    const errorCount = Number(run.errorCount ?? run.summary?.errors ?? 0)
    const warnCount = Number(run.warnCount ?? run.summary?.warnings ?? 0)
    const total = errorCount + warnCount

    if (run.passed && total === 0) {
      rows.push({
        id: 'doc-ci',
        ok: true,
        label: '文档质检（Doc-CI）已通过',
        meta: '已通过 · 零异常',
        actions: [
          { kind: 'inspect', tab: 'report', text: '查看详情' },
          { kind: 'run-ci', text: '重新体检' },
        ],
      })
    } else {
      const detail =
        errorCount > 0
          ? `发现 ${total} 项待核（含 ${errorCount} 项错误）· 仍可导出审校版`
          : `发现 ${warnCount} 项待核提示 · 仍可导出审校版`
      rows.push({
        id: 'doc-ci',
        ok: false,
        label: `文档质检（Doc-CI）：${detail}`,
        meta: errorCount > 0 ? `${errorCount} 项错误 · ${warnCount} 项提示` : `${warnCount} 项提示`,
        actions: [
          { kind: 'inspect', tab: 'report', text: '查看详情' },
          { kind: 'run-ci', text: '快速体检' },
        ],
      })
    }
  } else if (loading) {
    rows.push({
      id: 'doc-ci',
      ok: true,
      label: '文档质检（Doc-CI）状态核验中…',
      meta: '检查中',
      actions: [],
    })
  } else if (snapshot) {
    rows.push({
      id: 'doc-ci',
      ok: true,
      label: '文档质检（Doc-CI）尚未运行，可随时一键快速体检',
      meta: '尚未运行质检',
      actions: [
        { kind: 'run-ci', text: '快速体检' },
        { kind: 'inspect', tab: 'report', text: '查看详情' },
      ],
    })
  }

  if (snapshot) {
    const hasPersona = Boolean(snapshot.configured?.audiencePersona || snapshot.audiencePersona)
    const links = Array.isArray(snapshot.vaultLinks?.links) ? snapshot.vaultLinks.links : []
    if (hasPersona || links.length > 0) {
      const draftCount = links.filter((l) => l?.authority === 'internal_draft').length
      const missingSnapCount = links.filter((l) => l?.localSnapshotPath && l?.snapshotExists === false).length
      const tamperedSnapCount = links.filter((l) => l?.localSnapshotPath && l?.snapshotShaMatches === false).length
      const hasVaultIssue = draftCount > 0 || missingSnapCount > 0 || tamperedSnapCount > 0

      const labelParts = []
      if (hasPersona) labelParts.push('目标受众洞悉已配置')
      if (links.length > 0) labelParts.push(`已登记 ${links.length} 项个人空间只读引用`)

      const warnBits = []
      if (draftCount > 0) warnBits.push(`含 ${draftCount} 项内部草稿`)
      if (missingSnapCount > 0) warnBits.push(`${missingSnapCount} 项快照缺失`)
      if (tamperedSnapCount > 0) warnBits.push(`${tamperedSnapCount} 项快照已变更`)

      rows.push({
        id: 'persona-vault',
        ok: !hasVaultIssue,
        label: hasVaultIssue ? `${labelParts.join(' · ')}（${warnBits.join('，')}）` : labelParts.join(' · '),
        meta: hasVaultIssue ? '温和提醒 · 仍可导出' : '已对齐 · 只读可靠',
        actions: [
          {
            kind: 'inspect',
            tab: hasVaultIssue ? 'report' : hasPersona ? 'persona' : 'report',
            text: '查看详情',
          },
        ],
      })
    }
  }

  return rows
}

export function renderGovernanceChecklistRow(doc, row, { runningCi = false, onRunQuickCi, onOpenGovernance } = {}) {
  const actionButtons = (row.actions || []).map((act) =>
    h('button', {
      type: 'button',
      class: 'v5-del-dl-btn',
      disabled: act.kind === 'run-ci' && runningCi,
      dataset: {
        testid: act.kind === 'run-ci' ? 'v5-del-quick-ci-btn' : `v5-del-open-gov-${row.id}`,
        govAction: act.kind,
      },
      text: act.text,
      on: {
        click: () => {
          if (act.kind === 'run-ci') onRunQuickCi?.()
          else onOpenGovernance?.(act.tab || 'report')
        },
      },
    }, [], doc),
  )

  return h('div', { class: 'v5-del-chk-row', dataset: { testid: `v5-del-gov-row-${row.id}` } }, [
    h('span', { class: 'v5-del-chk-l' }, [
      row.ok
        ? h('span', { class: 'v5-chk-ok', 'aria-hidden': 'true', text: '✓' }, [], doc)
        : h('span', { class: 'v5-chk-warn', 'aria-hidden': 'true', text: '!' }, [], doc),
      h('span', { text: row.label }, [], doc),
    ], doc),
    h('span', { class: 'v5-del-file-actions' }, [
      h('span', { class: `v5-del-chk-r${row.ok ? '' : ' is-warn'}`, text: row.meta }, [], doc),
      ...actionButtons,
    ], doc),
  ], doc)
}

export function dispatchOpenDocGovernance(win, projectId, tab = 'report') {
  if (!win) return false
  const gov = win.__v5DocGovernance
  if (typeof gov?.openDrawer === 'function') {
    void gov.openDrawer({ projectId, tab })
    return true
  }
  if (typeof win.dispatchEvent === 'function') {
    const detail = { projectId: projectId || null, tab: tab || 'report' }
    const evt = typeof CustomEvent === 'function'
      ? new CustomEvent('xuzhang:open-doc-governance', { detail })
      : { type: 'xuzhang:open-doc-governance', detail }
    win.dispatchEvent(evt)
    return true
  }
  return false
}

export function createDeliveryGovernanceHelper({ getWin, fetchImpl = null, onUpdated, onShowToast } = {}) {
  const cache = new Map()
  const inflight = new Map()
  const runningByProject = new Set()
  const failedProjects = new Set()

  function getCachedSnapshot(projectId) {
    if (!projectId) return null
    if (cache.has(projectId)) return cache.get(projectId)
    const shared = getWin?.()?.__v5DocGovernance?.getSnapshot?.(projectId) || null
    if (shared) {
      cache.set(projectId, shared)
      return shared
    }
    return null
  }

  function getState(projectId) {
    return {
      snapshot: getCachedSnapshot(projectId),
      loading: Boolean(projectId && inflight.has(projectId)),
      runningCi: Boolean(projectId && runningByProject.has(projectId)),
    }
  }

  async function ensureLoaded(projectId, { force = false } = {}) {
    const pid = String(projectId || '').trim()
    if (!pid) return null
    if (!force && (getCachedSnapshot(pid) || failedProjects.has(pid))) {
      return cache.get(pid) || null
    }
    if (inflight.has(pid)) return inflight.get(pid)

    failedProjects.delete(pid)
    const p = Promise.resolve()
      .then(() => fetchProjectDocGovernance(pid, { fetchImpl }))
      .then((snap) => {
        if (snap) cache.set(pid, snap)
        return snap || null
      })
      .catch(() => {
        failedProjects.add(pid)
        return null
      })
      .finally(() => {
        inflight.delete(pid)
        onUpdated?.(pid)
      })
    inflight.set(pid, p)
    return p
  }

  async function runQuickCheck(projectId) {
    const pid = String(projectId || '').trim()
    if (!pid || runningByProject.has(pid)) return null
    runningByProject.add(pid)
    onUpdated?.(pid)
    try {
      const report = await runProjectDocCi(pid, {}, { fetchImpl })
      const prev = getCachedSnapshot(pid) || { projectId: pid, configured: {}, vaultLinks: { links: [] } }
      cache.set(pid, { ...prev, lastCiRun: report })
      failedProjects.delete(pid)
      const errors = Number(report?.errorCount ?? report?.summary?.errors ?? 0)
      const warns = Number(report?.warnCount ?? report?.summary?.warnings ?? 0)
      if (report?.passed && errors === 0 && warns === 0) {
        onShowToast?.('文档质检已通过，无待核项', 'ok', 2600)
      } else {
        onShowToast?.(`快速体检完成：发现 ${errors + warns} 项待核（仍可导出审校版）`, 'info', 3000)
      }
      void getWin?.()?.__v5DocGovernance?.refreshGovernance?.(pid, { force: true })
      return report
    } catch (err) {
      onShowToast?.(err?.message || '快速体检暂不可用，不影响正常导出与归档', 'info', 3000)
      return null
    } finally {
      runningByProject.delete(pid)
      onUpdated?.(pid)
    }
  }

  return { getState, ensureLoaded, runQuickCheck }
}
