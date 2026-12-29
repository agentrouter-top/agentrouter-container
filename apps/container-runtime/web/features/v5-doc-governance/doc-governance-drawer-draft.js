// Draft state helpers, save payload builder, shell/tabs/footer DOM renderers for Document Compliance Drawer.
// Pure DOM builders only, solid porcelain surface, plain Chinese user-facing copy.

import { clearEl, createCloseSvg, h } from '../v5-shell/dom-utils.js'
import { cloneRuleOptions } from './doc-governance-presets.js'

export const DOC_GOVERNANCE_TABS = Object.freeze([
  { id: 'persona', label: '目标受众洞悉卡' },
  { id: 'rules', label: '项目质检规则' },
  { id: 'report', label: '质检报告与引用' },
])

export function createEmptyPersonaDraft() {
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

export function hydratePersonaDraft(card) {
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

export function buildPersonaPayload(draft) {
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

export function buildGovernanceSavePayload({ draftPersona, draftPrePublishGate, draftTargets, draftRules }) {
  const activeRulesPayload = (draftRules || [])
    .filter((r) => r.enabled)
    .map((r) => ({
      id: r.id,
      type: r.type,
      severity: r.severity === 'warn' ? 'warn' : 'error',
      enabled: true,
      options: cloneRuleOptions(r.options),
    }))
  return {
    docCi: {
      version: 1,
      prePublishGate: Boolean(draftPrePublishGate),
      targets: Array.isArray(draftTargets) ? draftTargets : [],
      rules: activeRulesPayload,
    },
    audiencePersona: buildPersonaPayload(draftPersona),
  }
}

export function formatDocCheckRunToast(report) {
  if ((report?.errorCount || 0) > 0) {
    return { text: `文档合规质检发现 ${report.errorCount} 项阻断问题`, tone: 'warn' }
  }
  if ((report?.warnCount || 0) > 0) {
    return { text: `文档合规质检通过，存在 ${report.warnCount} 项告警提示`, tone: 'ok' }
  }
  return { text: '文档合规质检全部规则通过', tone: 'ok' }
}

export function buildDocGovernanceModalShell(d, { onClose, onOverlayMouseDown, onOverlayClick }) {
  const titleEl = h('div', { id: 'v5-docgov-title', class: 'v5-dg-title', text: '项目文档合规质检' }, [], d)
  const tabsHostEl = h('div', {
    id: 'v5-docgov-tabs',
    class: 'v5-dg-tabs',
    role: 'tablist',
    'aria-label': '文档合规质检分组',
  }, [], d)
  const bodyHostEl = h('div', {
    id: 'v5-docgov-body',
    class: 'v5-dg-body',
    role: 'tabpanel',
  }, [], d)
  const footHostEl = h('div', { id: 'v5-docgov-foot', class: 'v5-dg-foot' }, [], d)

  const closeBtn = h('button', {
    id: 'v5-docgov-close-btn',
    type: 'button',
    class: 'v5-dg-close',
    'aria-label': '关闭文档合规质检面板',
    title: '关闭 (Esc)',
    on: { click: onClose },
  }, [createCloseSvg('v5-dg-close-ico', d)], d)

  const headEl = h('header', { class: 'v5-dg-head' }, [
    h('div', { class: 'v5-dg-head-top' }, [
      h('div', { class: 'v5-dg-head-copy' }, [
        titleEl,
        h('div', {
          class: 'v5-dg-subtitle',
          text: '目标受众洞悉卡 · 项目质检规则 · 个人资料库只读引用',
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
    'aria-label': '项目文档合规质检',
  }, [headEl, bodyHostEl, footHostEl], d)

  const overlayEl = h('div', {
    id: 'v5-docgov-overlay',
    class: 'v5-dg-overlay',
    on: {
      mousedown: (e) => onOverlayMouseDown(e, overlayEl),
      click: (e) => onOverlayClick(e, overlayEl),
    },
  }, [modalEl], d)

  return { overlayEl, titleEl, tabsHostEl, bodyHostEl, footHostEl }
}

export function renderDocGovernanceTabsBar(d, tabsHostEl, { activeTab, lastCiRun, onSelectTab }) {
  if (!d || !tabsHostEl) return
  clearEl(tabsHostEl)
  const findingCount = Number(lastCiRun?.summary?.total || 0) || 0

  for (const t of DOC_GOVERNANCE_TABS) {
    const isActive = t.id === activeTab
    const badge =
      t.id === 'report' && findingCount > 0
        ? h('span', {
            class: `v5-dg-tab-badge${(lastCiRun?.errorCount || 0) > 0 ? ' is-error' : ' is-warn'}`,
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
        on: { click: () => onSelectTab(t.id) },
      }, [h('span', { text: t.label }, [], d), badge], d),
    )
  }
}

export function renderDocGovernanceFooter(d, footHostEl, { saving, runningCi, loading, dirty, onSave, onRunCheck }) {
  if (!d || !footHostEl) return
  clearEl(footHostEl)

  const statusText = saving
    ? '正在保存项目配置…'
    : runningCi
      ? '正在运行免费自动化规则核验…'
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
        on: { click: onSave },
      }, [], d),
      h('button', {
        id: 'v5-docgov-btn-save-run',
        type: 'button',
        class: 'v5-dg-btn v5-dg-btn-primary',
        disabled: saving || runningCi || loading,
        text: runningCi ? '质检中…' : dirty ? '保存并运行质检' : '立即运行合规质检',
        on: { click: onRunCheck },
      }, [], d),
    ], d),
  )
}
