// Pure safe DOM renderer for XuZhang Studio Evidence Ledger & Personal Vault Read-Only Links.
// Strictly uses createElement + textContent via `h()` — ZERO `.innerHTML` / XSS sinks.

import { formatRelativeTimeZh, h } from '../v5-shell/dom-utils.js'

const FACT_AUTHORITY_META = Object.freeze({
  official_issued: { text: '正式依据', cls: 'is-pass' },
  client_confirmed: { text: '客户确认', cls: 'is-indigo' },
  working_assumption: { text: '待核假设', cls: 'is-warn' },
})

const VAULT_AUTHORITY_META = Object.freeze({
  official_issued: { text: '正式发布', cls: 'is-pass', warnNote: '' },
  reference_only: { text: '仅供参考', cls: 'is-muted', warnNote: '' },
  internal_draft: {
    text: '内部草稿',
    cls: 'is-warn',
    warnNote: '内部草稿仅供过程参考，请勿直接作为正式发布依据',
  },
})

const VAULT_SCOPE_LABELS = Object.freeze({
  shared_customer: '个人空间',
  shared_studio: '团队标准库',
  vault_item: '个人知识条目',
  external_ref: '外部只读引用',
})

export function deriveEvidencePillModel(snapshot) {
  const summary = snapshot?.summary || null
  const factCount = Number(summary?.factCount || 0)
  const vaultCount = Number(summary?.vaultLinkCount || 0)
  const draftCount = Number(summary?.draftVaultLinkCount || 0)
  const missingSnapCount = Number(summary?.missingSnapshotCount || 0)

  if (!summary || (factCount === 0 && vaultCount === 0)) {
    return {
      tone: 'quiet',
      isEmpty: true,
      shortLabel: '事实与引用',
      label: '当前项目暂无已沉淀的事实出处或个人空间只读引用',
    }
  }

  const parts = []
  if (factCount > 0) parts.push(`事实 ${factCount}`)
  if (vaultCount > 0) parts.push(`引用 ${vaultCount}`)
  const hasAttention = draftCount > 0 || missingSnapCount > 0
  const detailParts = [`${factCount} 项核心事实`, `${vaultCount} 项只读引用`]
  if (draftCount > 0) detailParts.push(`含 ${draftCount} 项内部草稿`)
  if (missingSnapCount > 0) detailParts.push(`${missingSnapCount} 项本地快照缺失`)

  return {
    tone: hasAttention ? 'warn' : 'indigo',
    isEmpty: false,
    shortLabel: parts.join(' · '),
    label: detailParts.join('，'),
  }
}

function matchesSearch(needle, fields) {
  if (!needle) return true
  const q = needle.toLowerCase()
  return fields.some((val) => typeof val === 'string' && val.toLowerCase().includes(q))
}

function renderFactCard(doc, fact, { expandedHistoryKeys, onToggleHistory, onJumpToSource }) {
  const auth = FACT_AUTHORITY_META[fact.authority] || FACT_AUTHORITY_META.working_assumption
  const valueText = fact.unit ? `${fact.value} ${fact.unit}` : fact.value
  const src = fact.source || {}
  const historyOpen = expandedHistoryKeys.has(fact.key)
  const relTime = fact.updatedAt ? formatRelativeTimeZh(fact.updatedAt) : ''

  const topRow = h('div', { class: 'v5-el-card-top' }, [
    h('div', { class: 'v5-el-card-heading' }, [
      h('span', { class: 'v5-el-card-title', text: fact.label || fact.key }, [], doc),
      fact.label && fact.label !== fact.key ? h('span', { class: 'v5-el-key-tag', text: fact.key }, [], doc) : null,
    ], doc),
    h('span', { class: `v5-el-pill ${auth.cls}`, text: auth.text }, [], doc),
  ], doc)

  const valueRow = h('div', { class: 'v5-el-value-row' }, [
    h('span', { class: 'v5-el-value-main', text: valueText }, [], doc),
    fact.category ? h('span', { class: 'v5-el-meta-chip', text: fact.category }, [], doc) : null,
    fact.origin === 'flat_facts' ? h('span', { class: 'v5-el-meta-chip is-subtle', text: '平铺口径' }, [], doc) : null,
    relTime ? h('span', { class: 'v5-el-time', text: relTime }, [], doc) : null,
  ], doc)

  const provNodes = []
  if (src.path || src.fileId) {
    const fileLabel = src.path || '查看出处文件'
    provNodes.push(
      typeof onJumpToSource === 'function'
        ? h('button', {
            type: 'button',
            class: 'v5-el-source-link',
            title: `定位到出处文件：${fileLabel}`,
            dataset: { testid: 'el-fact-source-btn', factKey: fact.key },
            on: { click: () => onJumpToSource(src, fact) },
          }, [h('span', { class: 'v5-el-source-file', text: fileLabel }, [], doc)], doc)
        : h('span', { class: 'v5-el-source-file', text: fileLabel }, [], doc),
    )
  }
  if (src.locator) provNodes.push(h('span', { class: 'v5-el-locator-pill', text: src.locator }, [], doc))

  const provenanceRow = provNodes.length > 0
    ? h('div', { class: 'v5-el-provenance' }, [h('span', { class: 'v5-el-provenance-label', text: '出处' }, [], doc), ...provNodes], doc)
    : null

  const quoteEl = src.quote ? h('div', { class: 'v5-el-quote', text: `“${src.quote}”` }, [], doc) : null
  const notesEl = fact.notes ? h('p', { class: 'v5-el-notes', text: fact.notes }, [], doc) : null

  const historyEl = Array.isArray(fact.history) && fact.history.length > 0
    ? h('div', { class: 'v5-el-history-box' }, [
        h('button', {
          type: 'button',
          class: 'v5-el-history-toggle',
          'aria-expanded': String(historyOpen),
          text: historyOpen ? `收起修订记录 (${fact.history.length})` : `修订记录 (${fact.history.length})`,
          on: { click: () => onToggleHistory?.(fact.key) },
        }, [], doc),
        historyOpen
          ? h('ul', { class: 'v5-el-history-list' }, fact.history.map((e) =>
              h('li', { class: 'v5-el-history-item' }, [
                h('span', { class: 'v5-el-history-val', text: `原值：${e.previousValue}` }, [], doc),
                h('span', { class: 'v5-el-history-meta', text: formatRelativeTimeZh(e.changedAt) || e.changedAt }, [], doc),
              ], doc),
            ), doc)
          : null,
      ], doc)
    : null

  return h('article', { class: 'v5-el-card', dataset: { testid: 'el-fact-card', factKey: fact.key } }, [
    topRow, valueRow, provenanceRow, quoteEl, notesEl, historyEl,
  ], doc)
}

function renderVaultLinkCard(doc, link, { onJumpToSnapshot }) {
  const auth = VAULT_AUTHORITY_META[link.authority] || VAULT_AUTHORITY_META.reference_only
  const scopeLabel = VAULT_SCOPE_LABELS[link.vaultScope] || '个人空间'

  let snapPill = null
  if (link.localSnapshotPath) {
    if (!link.snapshotExists) snapPill = h('span', { class: 'v5-el-pill is-warn', text: '快照缺失' }, [], doc)
    else if (link.snapshotShaMatches === false) snapPill = h('span', { class: 'v5-el-pill is-warn', text: '快照已变更' }, [], doc)
    else if (link.snapshotShaMatches === true) snapPill = h('span', { class: 'v5-el-pill is-pass', text: '快照已校验' }, [], doc)
    else snapPill = h('span', { class: 'v5-el-pill is-muted', text: '已有本地快照' }, [], doc)
  }

  const topRow = h('div', { class: 'v5-el-card-top' }, [
    h('div', { class: 'v5-el-card-heading' }, [
      h('span', { class: 'v5-el-card-title', text: link.title }, [], doc),
      link.version ? h('span', { class: 'v5-el-version-tag', text: link.version }, [], doc) : null,
    ], doc),
    h('div', { class: 'v5-el-badge-group' }, [
      link.readOnly !== false ? h('span', { class: 'v5-el-pill is-muted', text: '只读' }, [], doc) : null,
      h('span', { class: `v5-el-pill ${auth.cls}`, dataset: { testid: 'el-vault-authority' }, text: auth.text }, [], doc),
    ], doc),
  ], doc)

  const warnBar = auth.warnNote
    ? h('div', { class: 'v5-el-draft-warn', dataset: { testid: 'el-vault-draft-warn' }, text: auth.warnNote }, [], doc)
    : null

  const metaRow = h('div', { class: 'v5-el-meta-row' }, [
    h('span', { class: 'v5-el-meta-chip', text: scopeLabel }, [], doc),
    link.vaultPath ? h('span', { class: 'v5-el-path-text', text: link.vaultPath }, [], doc) : null,
    snapPill,
  ], doc)

  const snapshotBtn = link.localSnapshotPath && link.snapshotExists && typeof onJumpToSnapshot === 'function'
    ? h('div', { class: 'v5-el-provenance' }, [
        h('span', { class: 'v5-el-provenance-label', text: '快照' }, [], doc),
        h('button', {
          type: 'button',
          class: 'v5-el-source-link',
          dataset: { testid: 'el-vault-snapshot-btn', linkId: link.id },
          text: link.localSnapshotPath,
          on: { click: () => onJumpToSnapshot(link) },
        }, [], doc),
      ], doc)
    : null

  return h('article', {
    class: `v5-el-card${link.authority === 'internal_draft' ? ' is-draft-card' : ''}`,
    dataset: { testid: 'el-vault-card', linkId: link.id },
  }, [
    topRow,
    warnBar,
    metaRow,
    snapshotBtn,
    link.excerpt ? h('div', { class: 'v5-el-quote', text: link.excerpt }, [], doc) : null,
    link.notes ? h('p', { class: 'v5-el-notes', text: link.notes }, [], doc) : null,
  ], doc)
}

export function renderEvidenceLedgerBody({
  doc, snapshot, loading, error, activeTab, searchQuery, expandedHistoryKeys,
  onToggleHistory, onJumpToSource, onJumpToSnapshot,
}) {
  const facts = Array.isArray(snapshot?.facts) ? snapshot.facts : []
  const vaultLinks = Array.isArray(snapshot?.vaultLinks) ? snapshot.vaultLinks : []
  const summary = snapshot?.summary || {
    factCount: facts.length,
    vaultLinkCount: vaultLinks.length,
    draftVaultLinkCount: 0,
    hasEvidence: facts.length > 0 || vaultLinks.length > 0,
  }
  const query = String(searchQuery || '').trim()

  const filteredFacts = facts.filter((f) =>
    matchesSearch(query, [f.key, f.label, f.value, f.unit, f.category, f.source?.path, f.source?.locator, f.source?.quote]),
  )
  const filteredLinks = vaultLinks.filter((l) =>
    matchesSearch(query, [l.title, l.id, l.version, l.vaultPath, l.localSnapshotPath, l.excerpt, l.notes]),
  )

  const notices = []
  if (error) notices.push(h('div', { class: 'v5-el-banner is-error', role: 'alert', text: error }, [], doc))
  if (summary.draftVaultLinkCount > 0) {
    notices.push(
      h('div', { class: 'v5-el-banner is-warn', dataset: { testid: 'el-draft-summary-banner' } }, [
        h('span', { text: `包含 ${summary.draftVaultLinkCount} 项「内部草稿」引用，定稿前请核对是否替换为正式发布版本。` }, [], doc),
      ], doc),
    )
  }
  for (const warn of snapshot?.warnings || []) {
    notices.push(h('div', { class: 'v5-el-banner is-subtle', text: warn }, [], doc))
  }

  let bodyContent = null
  if (loading && !snapshot) {
    bodyContent = h('div', { class: 'v5-el-empty', text: '正在读取项目事实账本与只读引用…' }, [], doc)
  } else if (activeTab === 'facts') {
    if (facts.length === 0) {
      bodyContent = h('div', { class: 'v5-el-empty', dataset: { testid: 'el-facts-empty' } }, [
        h('p', { class: 'v5-el-empty-title', text: '当前项目尚未沉淀核心事实账本' }, [], doc),
        h('p', { class: 'v5-el-empty-desc', text: '随着文档梳理与核验推进，关键数值、口径与原文件页码出处将自动汇聚于此，方便随时溯源核对。' }, [], doc),
      ], doc)
    } else if (filteredFacts.length === 0) {
      bodyContent = h('div', { class: 'v5-el-empty', text: `未找到与“${query}”匹配的事实条目` }, [], doc)
    } else {
      bodyContent = h('div', { class: 'v5-el-card-list' }, filteredFacts.map((f) =>
        renderFactCard(doc, f, { expandedHistoryKeys, onToggleHistory, onJumpToSource }),
      ), doc)
    }
  } else if (vaultLinks.length === 0) {
    bodyContent = h('div', { class: 'v5-el-empty', dataset: { testid: 'el-vault-empty' } }, [
      h('p', { class: 'v5-el-empty-title', text: '当前项目暂未关联个人空间只读引用' }, [], doc),
      h('p', { class: 'v5-el-empty-desc', text: '关联个人资料库中的标准文档或参考档案后，这里会清晰展示版本号、只读状态与「正式发布 / 内部草稿」级别。' }, [], doc),
    ], doc)
  } else if (filteredLinks.length === 0) {
    bodyContent = h('div', { class: 'v5-el-empty', text: `未找到与“${query}”匹配的只读引用` }, [], doc)
  } else {
    bodyContent = h('div', { class: 'v5-el-card-list' }, filteredLinks.map((l) =>
      renderVaultLinkCard(doc, l, { onJumpToSnapshot }),
    ), doc)
  }

  return h('div', { class: 'v5-el-body' }, [...notices, bodyContent], doc)
}

export function renderEvidenceLedgerPanel({
  doc, snapshot, loading, error, activeTab, searchQuery, expandedHistoryKeys,
  onSelectTab, onSearchChange, onRefresh, onClose, onToggleHistory, onJumpToSource, onJumpToSnapshot,
}) {
  const facts = Array.isArray(snapshot?.facts) ? snapshot.facts : []
  const vaultLinks = Array.isArray(snapshot?.vaultLinks) ? snapshot.vaultLinks : []
  const summary = snapshot?.summary || {
    factCount: facts.length,
    vaultLinkCount: vaultLinks.length,
    draftVaultLinkCount: 0,
    hasEvidence: facts.length > 0 || vaultLinks.length > 0,
  }

  const header = h('header', { class: 'v5-el-head' }, [
    h('div', { class: 'v5-el-head-copy' }, [
      h('h3', { class: 'v5-el-title', text: '事实出处与只读引用' }, [], doc),
      h('p', { class: 'v5-el-subtitle', text: '随时溯源核心口径出处，核对个人空间只读参考级别' }, [], doc),
    ], doc),
    h('div', { class: 'v5-el-head-actions' }, [
      h('button', {
        type: 'button',
        class: 'v5-el-icon-btn',
        disabled: Boolean(loading),
        text: loading ? '刷新中' : '刷新',
        dataset: { testid: 'el-refresh-btn' },
        on: { click: () => onRefresh?.() },
      }, [], doc),
      h('button', {
        type: 'button',
        class: 'v5-el-icon-btn',
        'aria-label': '收起事实出处面板',
        text: '收起',
        dataset: { testid: 'el-close-btn' },
        on: { click: () => onClose?.() },
      }, [], doc),
    ], doc),
  ], doc)

  const tabsRow = h('div', { class: 'v5-el-tabs', role: 'tablist' }, [
    h('button', {
      type: 'button',
      role: 'tab',
      class: `v5-el-tab${activeTab === 'facts' ? ' is-active' : ''}`,
      'aria-selected': String(activeTab === 'facts'),
      dataset: { testid: 'el-tab-facts' },
      text: `核心事实与出处 (${summary.factCount})`,
      on: { click: () => onSelectTab?.('facts') },
    }, [], doc),
    h('button', {
      type: 'button',
      role: 'tab',
      class: `v5-el-tab${activeTab === 'vault' ? ' is-active' : ''}`,
      'aria-selected': String(activeTab === 'vault'),
      dataset: { testid: 'el-tab-vault' },
      text: `个人空间只读引用 (${summary.vaultLinkCount})`,
      on: { click: () => onSelectTab?.('vault') },
    }, [], doc),
  ], doc)

  const searchBar = summary.hasEvidence
    ? h('div', { class: 'v5-el-search-wrap' }, [
        h('input', {
          type: 'search',
          class: 'v5-el-search-input',
          value: searchQuery || '',
          placeholder: activeTab === 'facts' ? '搜索数值、口径名称或出处页码…' : '搜索参考资料标题、版本或路径…',
          'aria-label': '筛选事实与只读引用',
          dataset: { testid: 'el-search-input' },
          on: { input: (e) => onSearchChange?.(e?.target?.value ?? '') },
        }, [], doc),
      ], doc)
    : null

  const bodyEl = renderEvidenceLedgerBody({
    doc, snapshot, loading, error, activeTab, searchQuery, expandedHistoryKeys,
    onToggleHistory, onJumpToSource, onJumpToSnapshot,
  })

  return h('aside', {
    id: 'v5-evidence-ledger-panel',
    class: 'v5-el-panel',
    role: 'region',
    'aria-label': '事实出处与只读引用',
    dataset: { testid: 'evidence-ledger-panel' },
  }, [header, tabsRow, searchBar, bodyEl], doc)
}
