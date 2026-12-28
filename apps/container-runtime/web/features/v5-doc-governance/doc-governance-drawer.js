// XuZhang Studio Document Governance 3-Tab Solid-Porcelain Drawer/Modal (`#v5-docgov-overlay`).
// Tabs:
//   1. persona — 目标受众洞悉卡 (Audience Persona + Personal Space Template Import / Save)
//   2. rules   — 项目 CI 规则 (.docci.json Visual 8-Rule Composer + 3 Starter Packs)
//   3. report  — 质检报告 & 个人空间引用 (One-Click Run CI + Clickable Findings + Read-Only Vault Links)
// Pure safe DOM builders only, solid porcelain surface, zero blur filters, Esc closes cleanly.

import { clearEl, createCloseSvg, h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import {
  deleteVaultAudiencePersona,
  fetchProjectDocGovernance,
  listVaultAudiencePersonas,
  runProjectDocCi,
  saveProjectDocGovernance,
  saveVaultAudiencePersona,
} from './api-doc-governance.js'
import { cloneRuleOptions, normalizeRulesStateFromDocCi } from './doc-governance-presets.js'
import {
  renderAudiencePersonaTab,
  renderCiRulesTab,
  renderReportAndVaultTab,
} from './doc-governance-tabs.js'

const TABS = Object.freeze([
  { id: 'persona', label: '目标受众洞悉卡' },
  { id: 'rules', label: '项目 CI 规则' },
  { id: 'report', label: '质检报告与引用' },
])

function createEmptyPersonaDraft() {
  return {
    name: '',
    targetAudience: '',
    evaluators: [],
    tone: '',
    structurePreferences: [],
    decisionCriteria: [],
    redLines: [],
    forbiddenTerms: [],
    allowedTerms: [],
    requiredFocusKeywords: [],
  }
}

function hydratePersonaDraft(card) {
  if (!card || typeof card !== 'object') return createEmptyPersonaDraft()
  return {
    name: String(card.name || ''),
    targetAudience: String(card.targetAudience || ''),
    evaluators: Array.isArray(card.evaluators) ? [...card.evaluators] : [],
    tone: String(card.tone || ''),
    structurePreferences: Array.isArray(card.structurePreferences) ? [...card.structurePreferences] : [],
    decisionCriteria: Array.isArray(card.decisionCriteria) ? [...card.decisionCriteria] : [],
    redLines: Array.isArray(card.redLines) ? [...card.redLines] : [],
    forbiddenTerms: Array.isArray(card.forbiddenTerms) ? [...card.forbiddenTerms] : [],
    allowedTerms: Array.isArray(card.allowedTerms) ? [...card.allowedTerms] : [],
    requiredFocusKeywords: Array.isArray(card.requiredFocusKeywords) ? [...card.requiredFocusKeywords] : [],
  }
}

function buildPersonaPayload(draft) {
  const targetAudience = String(draft.targetAudience || '').trim()
  if (!targetAudience) return null
  return {
    ...(String(draft.name || '').trim() ? { name: String(draft.name).trim() } : {}),
    targetAudience,
    evaluators: draft.evaluators || [],
    ...(String(draft.tone || '').trim() ? { tone: String(draft.tone).trim() } : {}),
    structurePreferences: draft.structurePreferences || [],
    decisionCriteria: draft.decisionCriteria || [],
    redLines: draft.redLines || [],
    forbiddenTerms: draft.forbiddenTerms || [],
    allowedTerms: draft.allowedTerms || [],
    requiredFocusKeywords: draft.requiredFocusKeywords || [],
  }
}

export function createDocGovernanceDrawerController({
  doc = null,
  win = null,
  fetchImpl = null,
  onSnapshotUpdated = null,
  onJumpToFinding = null,
  onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let openState = false
  let activeTab = 'persona'
  let activeProjectId = ''
  let activeProjectTitle = ''
  let snapshot = null
  let loading = false
  let saving = false
  let runningCi = false
  let dirty = false
  let vaultPickerOpen = false
  let vaultBusy = false
  let vaultTemplates = []
  let draftPersona = createEmptyPersonaDraft()
  let draftPrePublishGate = false
  let draftTargets = []
  let draftRules = normalizeRulesStateFromDocCi(null)

  let overlayEl = null
  let titleEl = null
  let tabsHostEl = null
  let bodyHostEl = null
  let footHostEl = null
  let mousedownOnOverlay = false

  function syncDraftFromSnapshot(snap) {
    snapshot = snap || null
    draftPersona = hydratePersonaDraft(snap?.audiencePersona)
    draftPrePublishGate = Boolean(snap?.docCi?.prePublishGate)
    draftTargets = Array.isArray(snap?.docCi?.targets) ? [...snap.docCi.targets] : []
    draftRules = normalizeRulesStateFromDocCi(snap?.docCi)
    dirty = false
  }

  function handleKeydownCapture(e) {
    if (!openState || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.()
    e.stopPropagation?.()
    e.stopImmediatePropagation?.()
    close()
  }

  function ensureMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode === d.body) return true

    titleEl = h('div', { id: 'v5-docgov-title', class: 'v5-dg-title', text: '项目文档治理与质检' }, [], d)
    tabsHostEl = h('div', {
      id: 'v5-docgov-tabs',
      class: 'v5-dg-tabs',
      role: 'tablist',
      'aria-label': '文档治理分组',
    }, [], d)
    bodyHostEl = h('div', {
      id: 'v5-docgov-body',
      class: 'v5-dg-body',
      role: 'tabpanel',
    }, [], d)
    footHostEl = h('div', { id: 'v5-docgov-foot', class: 'v5-dg-foot' }, [], d)

    const closeBtn = h('button', {
      id: 'v5-docgov-close-btn',
      type: 'button',
      class: 'v5-dg-close',
      'aria-label': '关闭文档治理面板',
      title: '关闭 (Esc)',
      on: { click: () => close() },
    }, [createCloseSvg('v5-dg-close-ico', d)], d)

    const headEl = h('header', { class: 'v5-dg-head' }, [
      h('div', { class: 'v5-dg-head-top' }, [
        h('div', { class: 'v5-dg-head-copy' }, [
          titleEl,
          h('div', {
            class: 'v5-dg-subtitle',
            text: '目标群体洞悉卡 · 声明式项目 CI 规则 (.docci.json) · 个人空间只读引用',
          }, [], d),
        ], d),
        closeBtn,
      ], d),
      tabsHostEl,
    ], d)

    const modalEl = h('section', {
      id: 'v5-docgov-modal',
      class: 'v5-dg-modal',
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': '项目文档治理与质检',
    }, [headEl, bodyHostEl, footHostEl], d)

    overlayEl = h('div', {
      id: 'v5-docgov-overlay',
      class: 'v5-dg-overlay',
      on: {
        mousedown: (e) => { mousedownOnOverlay = e.target === overlayEl },
        click: (e) => {
          if (mousedownOnOverlay && e.target === overlayEl) close()
          mousedownOnOverlay = false
        },
      },
    }, [modalEl], d)

    d.body.appendChild(overlayEl)
    return true
  }

  function renderTabsBar() {
    const d = getDoc()
    if (!d || !tabsHostEl) return
    clearEl(tabsHostEl)
    const run = snapshot?.lastCiRun
    const findingCount = Number(run?.summary?.total || 0) || 0

    for (const t of TABS) {
      const isActive = t.id === activeTab
      const badge =
        t.id === 'report' && findingCount > 0
          ? h('span', {
              class: `v5-dg-tab-badge${(run?.errorCount || 0) > 0 ? ' is-error' : ' is-warn'}`,
              text: String(findingCount),
            }, [], d)
          : null

      tabsHostEl.appendChild(
        h('button', {
          id: `v5-docgov-tab-${t.id}`,
          type: 'button',
          role: 'tab',
          'aria-selected': String(isActive),
          class: `v5-dg-tab${isActive ? ' is-active' : ''}`,
          dataset: { dgTab: t.id },
          on: {
            click: () => {
              activeTab = t.id
              render()
            },
          },
        }, [h('span', { text: t.label }, [], d), badge], d),
      )
    }
  }

  function renderFooter() {
    const d = getDoc()
    if (!d || !footHostEl) return
    clearEl(footHostEl)

    const statusText = saving
      ? '正在保存项目配置…'
      : runningCi
        ? '正在运行确定性文档 CI 质检…'
        : dirty
          ? '有未保存的规则或洞悉卡修改'
          : '配置已与当前工程同步'

    footHostEl.appendChild(
      h('span', {
        id: 'v5-docgov-dirty-status',
        class: `v5-dg-foot-status${dirty ? ' is-dirty' : ''}`,
        text: statusText,
      }, [], d),
    )

    footHostEl.appendChild(
      h('div', { class: 'v5-dg-foot-actions' }, [
        h('button', {
          id: 'v5-docgov-btn-save',
          type: 'button',
          class: 'v5-dg-btn v5-dg-btn-secondary',
          disabled: saving || loading,
          text: saving ? '保存中…' : '保存配置',
          on: { click: () => void handleSave() },
        }, [], d),
        h('button', {
          id: 'v5-docgov-btn-save-run',
          type: 'button',
          class: 'v5-dg-btn v5-dg-btn-primary',
          disabled: saving || runningCi || loading,
          text: runningCi ? '质检中…' : dirty ? '保存并运行 CI' : '立即运行文档 CI',
          on: { click: () => void handleRunCi({ saveFirstIfDirty: true }) },
        }, [], d),
      ], d),
    )
  }

  function renderBody() {
    const d = getDoc()
    if (!d || !bodyHostEl) return

    if (loading && !snapshot) {
      clearEl(bodyHostEl)
      bodyHostEl.appendChild(h('div', { class: 'v5-dg-loading', text: '正在读取当前工程的文档治理配置…' }, [], d))
      return
    }

    if (activeTab === 'persona') {
      renderAudiencePersonaTab(bodyHostEl, {
        doc: d,
        draftPersona,
        vaultTemplates,
        vaultPickerOpen,
        vaultBusy,
        onToggleVaultPicker: () => void handleToggleVaultPicker(),
        onApplyVaultTemplate: (tpl) => {
          draftPersona = hydratePersonaDraft(tpl.persona)
          dirty = true
          vaultPickerOpen = false
          onShowToast?.(`已套用模板「${tpl.title}」，点击保存即可生效`, 'ok', 2800)
          render()
        },
        onDeleteVaultTemplate: (tpl) => void handleDeleteVaultTemplate(tpl),
        onSaveToVault: () => void handleSaveToVault(),
        onChangePersona: (patch) => {
          draftPersona = { ...draftPersona, ...patch }
          dirty = true
          renderFooter()
        },
        onClearPersona: () => {
          draftPersona = createEmptyPersonaDraft()
          dirty = true
          render()
        },
      })
      return
    }

    if (activeTab === 'rules') {
      renderCiRulesTab(bodyHostEl, {
        doc: d,
        prePublishGate: draftPrePublishGate,
        targets: draftTargets,
        availableDocuments: snapshot?.availableDocuments || [],
        rules: draftRules,
        onTogglePrePublishGate: (val) => {
          draftPrePublishGate = Boolean(val)
          dirty = true
          renderFooter()
        },
        onChangeTargets: (list) => {
          draftTargets = list
          dirty = true
          renderFooter()
        },
        onApplyStarterPack: (pack) => {
          draftPrePublishGate = Boolean(pack.prePublishGate)
          draftRules = normalizeRulesStateFromDocCi({ version: 1, rules: pack.rules })
          dirty = true
          onShowToast?.(`已载入「${pack.name}」规则包，点击保存即可写入 .docci.json`, 'ok', 2800)
          render()
        },
        onToggleRule: (type, enabled) => {
          draftRules = draftRules.map((r) => (r.type === type ? { ...r, enabled } : r))
          dirty = true
          render()
        },
        onChangeRuleSeverity: (type, severity) => {
          draftRules = draftRules.map((r) => (r.type === type ? { ...r, severity } : r))
          dirty = true
          renderFooter()
        },
        onUpdateRuleOptions: (type, patch) => {
          draftRules = draftRules.map((r) =>
            r.type === type ? { ...r, options: { ...cloneRuleOptions(r.options), ...patch } } : r,
          )
          dirty = true
          renderFooter()
        },
      })
      return
    }

    renderReportAndVaultTab(bodyHostEl, {
      doc: d,
      lastCiRun: snapshot?.lastCiRun || null,
      vaultLinks: snapshot?.vaultLinks || { version: 1, links: [] },
      runningCi,
      onRunCi: () => void handleRunCi({ saveFirstIfDirty: true }),
      onJumpToFinding: (finding) => {
        close()
        onJumpToFinding?.(finding, activeProjectId)
      },
    })
  }

  function render() {
    if (!openState) return
    ensureMounted()
    if (titleEl) {
      titleEl.textContent = activeProjectTitle ? `文档治理与质检 · ${activeProjectTitle}` : '项目文档治理与质检'
    }
    renderTabsBar()
    renderBody()
    renderFooter()
  }

  async function handleToggleVaultPicker() {
    vaultPickerOpen = !vaultPickerOpen
    if (vaultPickerOpen) {
      vaultBusy = true
      render()
      try {
        vaultTemplates = await listVaultAudiencePersonas({ fetchImpl })
      } catch (err) {
        onShowToast?.(err?.message || '读取个人空间模板失败', 'warn', 3200)
      } finally {
        vaultBusy = false
      }
    }
    render()
  }

  async function handleSaveToVault() {
    const persona = buildPersonaPayload(draftPersona)
    if (!persona) {
      onShowToast?.('请先填写「目标受众 / 核心阅读者」后再保存到个人空间', 'warn', 3200)
      return
    }
    vaultBusy = true
    render()
    try {
      const saved = await saveVaultAudiencePersona(
        {
          title: persona.name || persona.targetAudience.slice(0, 48),
          persona,
        },
        { fetchImpl },
      )
      if (saved) {
        vaultTemplates = [saved, ...vaultTemplates.filter((x) => x.id !== saved.id)]
      }
      onShowToast?.(`已保存到个人空间模板库「${saved?.title || persona.name || '洞悉卡'}」`, 'ok', 3000)
    } catch (err) {
      onShowToast?.(err?.message || '保存个人空间模板失败', 'warn', 3400)
    } finally {
      vaultBusy = false
      render()
    }
  }

  async function handleDeleteVaultTemplate(tpl) {
    if (!tpl?.id) return
    vaultBusy = true
    render()
    try {
      await deleteVaultAudiencePersona(tpl.id, { fetchImpl })
      vaultTemplates = vaultTemplates.filter((x) => x.id !== tpl.id)
      onShowToast?.(`已删除模板「${tpl.title}」`, 'info', 2400)
    } catch (err) {
      onShowToast?.(err?.message || '删除模板失败', 'warn', 3200)
    } finally {
      vaultBusy = false
      render()
    }
  }

  async function handleSave() {
    if (!activeProjectId || saving) return false
    saving = true
    renderFooter()
    try {
      const personaPayload = buildPersonaPayload(draftPersona)
      const activeRulesPayload = draftRules
        .filter((r) => r.enabled)
        .map((r) => ({
          id: r.id,
          type: r.type,
          severity: r.severity === 'warn' ? 'warn' : 'error',
          enabled: true,
          options: cloneRuleOptions(r.options),
        }))

      const payload = {
        docCi: {
          version: 1,
          prePublishGate: draftPrePublishGate,
          targets: draftTargets,
          rules: activeRulesPayload,
        },
        audiencePersona: personaPayload,
      }
      const res = await saveProjectDocGovernance(activeProjectId, payload, { fetchImpl })
      if (res?.snapshot) {
        syncDraftFromSnapshot(res.snapshot)
        onSnapshotUpdated?.(res.snapshot)
      } else {
        dirty = false
      }
      onShowToast?.('文档治理与 CI 规则已保存', 'ok', 2600)
      render()
      return true
    } catch (err) {
      onShowToast?.(err?.message || '保存配置失败，请检查表单输入', 'warn', 3600)
      return false
    } finally {
      saving = false
      if (openState) renderFooter()
    }
  }

  async function handleRunCi({ saveFirstIfDirty = false } = {}) {
    if (!activeProjectId || runningCi) return null
    if (saveFirstIfDirty && dirty) {
      const ok = await handleSave()
      if (!ok) return null
    }
    runningCi = true
    activeTab = 'report'
    render()
    try {
      const report = await runProjectDocCi(activeProjectId, {}, { fetchImpl })
      if (snapshot) {
        snapshot = { ...snapshot, lastCiRun: report }
        onSnapshotUpdated?.(snapshot)
      }
      const msg =
        report.errorCount > 0
          ? `文档 CI 发现 ${report.errorCount} 项阻断问题`
          : report.warnCount > 0
            ? `文档 CI 通过，存在 ${report.warnCount} 项告警提示`
            : '文档 CI 全部规则质检通过'
      onShowToast?.(msg, report.errorCount > 0 ? 'warn' : 'ok', 3200)
      return report
    } catch (err) {
      onShowToast?.(err?.message || '运行文档 CI 失败', 'warn', 3600)
      return null
    } finally {
      runningCi = false
      if (openState) render()
    }
  }

  async function open({ projectId, projectTitle = '', tab = null, initialSnapshot = null } = {}) {
    const pid = String(projectId || '').trim()
    if (!pid) return false
    activeProjectId = pid
    activeProjectTitle = String(projectTitle || '')
    if (tab && TABS.some((t) => t.id === tab)) activeTab = tab
    if (initialSnapshot && initialSnapshot.projectId === pid) {
      syncDraftFromSnapshot(initialSnapshot)
    } else {
      snapshot = null
    }
    openState = true
    ensureMounted()
    const w = getWin()
    w?.addEventListener?.('keydown', handleKeydownCapture, true)
    render()

    loading = true
    render()
    try {
      const fresh = await fetchProjectDocGovernance(pid, { fetchImpl })
      if (openState && activeProjectId === pid) {
        syncDraftFromSnapshot(fresh)
        onSnapshotUpdated?.(fresh)
      }
    } catch (err) {
      onShowToast?.(err?.message || '加载文档治理配置失败', 'warn', 3400)
    } finally {
      loading = false
      if (openState && activeProjectId === pid) render()
    }
    return true
  }

  function close() {
    if (!openState) return
    openState = false
    vaultPickerOpen = false
    const w = getWin()
    w?.removeEventListener?.('keydown', handleKeydownCapture, true)
    if (overlayEl) {
      overlayEl.remove?.()
      overlayEl = null
      titleEl = null
      tabsHostEl = null
      bodyHostEl = null
      footHostEl = null
    }
  }

  return {
    open,
    close,
    isOpen: () => openState,
    getActiveTab: () => activeTab,
    switchTab: (tabId) => {
      if (TABS.some((t) => t.id === tabId)) {
        activeTab = tabId
        if (openState) render()
      }
    },
    runCiNow: () => handleRunCi({ saveFirstIfDirty: true }),
    saveNow: () => handleSave(),
    destroy: () => close(),
  }
}
