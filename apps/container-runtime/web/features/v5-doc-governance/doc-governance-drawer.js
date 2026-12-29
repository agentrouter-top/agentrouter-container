// XuZhang Studio Document Compliance 3-Tab Solid-Porcelain Drawer/Modal (`#v5-docgov-overlay`).
// Pure safe DOM builders only, solid porcelain surface, zero blur filters, Esc closes cleanly.

import { clearEl, h, resolveDoc, resolveWin } from '../v5-shell/dom-utils.js'
import { deleteVaultAudiencePersona, fetchProjectDocGovernance, listVaultAudiencePersonas, runProjectDocCi, saveProjectDocGovernance, saveVaultAudiencePersona } from './api-doc-governance.js'
import {
  buildDocGovernanceModalShell,
  buildGovernanceSavePayload,
  buildPersonaPayload,
  createEmptyPersonaDraft,
  DOC_GOVERNANCE_TABS,
  formatDocCheckRunToast,
  hydratePersonaDraft,
  renderDocGovernanceFooter,
  renderDocGovernanceTabsBar,
} from './doc-governance-drawer-draft.js'
import { cloneRuleOptions, normalizeRulesStateFromDocCi } from './doc-governance-presets.js'
import { renderAudiencePersonaTab, renderCiRulesTab, renderReportAndVaultTab } from './doc-governance-tabs.js'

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

  let overlayEl = null, titleEl = null, tabsHostEl = null, bodyHostEl = null, footHostEl = null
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

    const refs = buildDocGovernanceModalShell(d, {
      onClose: () => close(),
      onOverlayMouseDown: (e, ov) => { mousedownOnOverlay = e.target === ov },
      onOverlayClick: (e, ov) => {
        if (mousedownOnOverlay && e.target === ov) close()
        mousedownOnOverlay = false
      },
    })
    ;({ overlayEl, titleEl, tabsHostEl, bodyHostEl, footHostEl } = refs)
    d.body.appendChild(overlayEl)
    return true
  }

  function renderFooter() {
    renderDocGovernanceFooter(getDoc(), footHostEl, { saving, runningCi, loading, dirty, onSave: () => void handleSave(), onRunCheck: () => void handleRunCi({ saveFirstIfDirty: true }) })
  }

  function renderBody() {
    const d = getDoc()
    if (!d || !bodyHostEl) return

    if (loading && !snapshot) {
      clearEl(bodyHostEl)
      bodyHostEl.appendChild(h('div', { class: 'v5-dg-loading', text: '正在读取项目文档合规质检配置…' }, [], d))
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
          draftPersona = hydratePersonaDraft(tpl?.persona)
          if (!draftPersona.name && tpl?.title) draftPersona.name = tpl.title
          dirty = true
          vaultPickerOpen = false
          onShowToast?.(`已套用个人空间模板「${tpl?.title || '洞悉卡'}」`, 'ok', 2600)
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
        onTogglePrePublishGate: (val) => { draftPrePublishGate = Boolean(val); dirty = true; renderFooter() },
        onChangeTargets: (list) => { draftTargets = list; dirty = true; renderFooter() },
        onApplyStarterPack: (pack) => {
          draftPrePublishGate = Boolean(pack.prePublishGate)
          draftRules = normalizeRulesStateFromDocCi({ version: 1, rules: pack.rules })
          dirty = true
          onShowToast?.(`已载入「${pack.name}」规则包，点击保存即可写入项目质检规则`, 'ok', 2800)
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
      titleEl.textContent = activeProjectTitle ? `文档合规质检 · ${activeProjectTitle}` : '项目文档合规质检'
    }
    renderDocGovernanceTabsBar(getDoc(), tabsHostEl, {
      activeTab,
      lastCiRun: snapshot?.lastCiRun || null,
      onSelectTab: (tabId) => { activeTab = tabId; render() },
    })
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
        { title: persona.name || persona.targetAudience.slice(0, 48), persona },
        { fetchImpl },
      )
      if (saved) vaultTemplates = [saved, ...vaultTemplates.filter((x) => x.id !== saved.id)]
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
      const payload = buildGovernanceSavePayload({ draftPersona, draftPrePublishGate, draftTargets, draftRules })
      const res = await saveProjectDocGovernance(activeProjectId, payload, { fetchImpl })
      if (res?.snapshot) {
        syncDraftFromSnapshot(res.snapshot)
        onSnapshotUpdated?.(res.snapshot)
      } else {
        dirty = false
      }
      onShowToast?.('项目质检规则与洞悉卡已保存', 'ok', 2600)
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
      const feedback = formatDocCheckRunToast(report)
      onShowToast?.(feedback.text, feedback.tone, 3200)
      return report
    } catch (err) {
      onShowToast?.(err?.message || '运行文档合规质检失败', 'warn', 3600)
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
    if (tab && DOC_GOVERNANCE_TABS.some((t) => t.id === tab)) activeTab = tab
    if (initialSnapshot && initialSnapshot.projectId === pid) syncDraftFromSnapshot(initialSnapshot)
    else snapshot = null
    openState = true
    ensureMounted()
    getWin()?.addEventListener?.('keydown', handleKeydownCapture, true)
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
      onShowToast?.(err?.message || '加载文档合规质检配置失败', 'warn', 3400)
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
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    if (overlayEl) {
      overlayEl.remove?.()
      overlayEl = titleEl = tabsHostEl = bodyHostEl = footHostEl = null
    }
  }

  return {
    open,
    close,
    isOpen: () => openState,
    getActiveTab: () => activeTab,
    switchTab: (tabId) => {
      if (DOC_GOVERNANCE_TABS.some((t) => t.id === tabId)) {
        activeTab = tabId
        if (openState) render()
      }
    },
    runCiNow: () => handleRunCi({ saveFirstIfDirty: true }),
    saveNow: () => handleSave(),
    destroy: () => close(),
  }
}
