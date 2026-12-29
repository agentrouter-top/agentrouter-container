// Tab 3 Pure-DOM Renderer: 质检报告与个人资料库只读引用 (One-Click Compliance Check + Clickable Findings).

import { clearEl, h } from '../v5-shell/dom-utils.js'
import { DOC_CI_RULE_CATALOG } from './doc-governance-presets.js'

const AUTHORITY_LABELS = {
  official_issued: { text: '正式发布', cls: 'is-pass' },
  reference_only: { text: '仅供参考', cls: 'is-info' },
  internal_draft: { text: '内部草稿', cls: 'is-warn' },
}

const RULE_TITLE_LOOKUP = new Map()
for (const meta of DOC_CI_RULE_CATALOG) {
  RULE_TITLE_LOOKUP.set(meta.type, meta.title)
  RULE_TITLE_LOOKUP.set(meta.defaultId, meta.title)
}

function formatFindingRuleLabel(finding) {
  return (
    RULE_TITLE_LOOKUP.get(finding?.rule) ||
    RULE_TITLE_LOOKUP.get(finding?.ruleId) ||
    finding?.ruleId ||
    finding?.rule ||
    '质检规则'
  )
}

function formatVaultRefMeta(link) {
  const parts = [`个人资料库只读引用 · 编号 ${link.id}`]
  if (link.version) parts.push(link.version)
  if (link.localSnapshotPath) parts.push(link.localSnapshotPath)
  return parts.join(' · ')
}

export function renderReportAndVaultTab(container, {
  doc: d,
  lastCiRun,
  vaultLinks,
  runningCi,
  onRunCi,
  onJumpToFinding,
}) {
  clearEl(container)

  const run = lastCiRun
  const errors = Number(run?.errorCount ?? run?.summary?.errors ?? 0) || 0
  const warnings = Number(run?.warnCount ?? run?.summary?.warnings ?? 0) || 0
  const statusTone = !run ? 'neutral' : errors > 0 ? 'error' : warnings > 0 ? 'warn' : 'pass'
  const statusHeadline = !run
    ? '尚未运行项目文档合规质检'
    : errors > 0
      ? `发现 ${errors} 项阻断问题，${warnings} 项告警提示`
      : warnings > 0
        ? `无阻断错误 · 发现 ${warnings} 项告警提示`
        : `质检通过 · 已检 ${run.filesChecked?.length || 0} 份文档`

  const hero = h('div', { class: `v5-dg-report-hero is-${statusTone}` }, [
    h('div', { class: 'v5-dg-report-hero-copy' }, [
      h('div', { id: 'v5-dg-report-headline', class: 'v5-dg-report-headline', text: statusHeadline }, [], d),
      h('div', {
        class: 'v5-dg-report-meta',
        text: run
          ? `执行规则 ${run.rulesExecuted?.length || 0} 项 · 耗时 ${run.durationMs ?? 0} ms · 最近运行 ${String(run.ranAt || '').slice(0, 19).replace('T', ' ')}`
          : '点击右侧按钮，对项目文档执行免费自动化规则核验（不消耗额度）。',
      }, [], d),
    ], d),
    h('button', {
      id: 'v5-dg-btn-run-ci-main',
      type: 'button',
      class: 'v5-dg-btn v5-dg-btn-primary',
      disabled: runningCi,
      text: runningCi ? '质检运行中…' : '立即运行合规质检',
      on: { click: () => onRunCi() },
    }, [], d),
  ], d)
  container.appendChild(hero)

  const findingsWrap = h('div', { class: 'v5-dg-section' }, [
    h('div', { class: 'v5-dg-section-label', text: `质检结果明细（${run?.findings?.length || 0}）` }, [], d),
  ], d)

  if (!run) {
    findingsWrap.appendChild(
      h('div', { class: 'v5-dg-empty-inline', text: '运行质检后，所有命中行都将支持一键点击跳转至对应文档预览。' }, [], d),
    )
  } else if (!run.findings || run.findings.length === 0) {
    findingsWrap.appendChild(
      h('div', { class: 'v5-dg-pass-box', text: '全部启用规则均已通过，未发现占位符、重复段落、数值矛盾或受众规范冲突。' }, [], d),
    )
  } else {
    const list = h('div', { class: 'v5-dg-finding-list' }, [], d)
    for (let i = 0; i < run.findings.length; i += 1) {
      const f = run.findings[i]
      const isErr = f.severity === 'error'
      list.appendChild(
        h('button', {
          type: 'button',
          class: `v5-dg-finding-row is-${isErr ? 'error' : 'warn'}`,
          dataset: {
            findingIndex: String(i),
            findingFile: f.file || '',
            ...(f.fileId ? { findingFileId: f.fileId } : {}),
            findingLine: String(f.line || 1),
          },
          on: { click: () => onJumpToFinding(f) },
        }, [
          h('div', { class: 'v5-dg-finding-top' }, [
            h('span', { class: `v5-dg-sev-pill is-${isErr ? 'error' : 'warn'}`, text: isErr ? '阻断' : '告警' }, [], d),
            h('span', { class: 'v5-dg-finding-rule', text: formatFindingRuleLabel(f) }, [], d),
            h('span', { class: 'v5-dg-finding-loc', text: `${f.file}:${f.line}` }, [], d),
          ], d),
          h('div', { class: 'v5-dg-finding-msg', text: f.message }, [], d),
          f.suggestion ? h('div', { class: 'v5-dg-finding-sug', text: `建议：${f.suggestion}` }, [], d) : null,
          f.snippet ? h('div', { class: 'v5-dg-finding-snip', text: f.snippet }, [], d) : null,
        ], d),
      )
    }
    findingsWrap.appendChild(list)
  }
  container.appendChild(findingsWrap)

  const links = Array.isArray(vaultLinks?.links) ? vaultLinks.links : []
  const vaultSec = h('div', { class: 'v5-dg-section' }, [
    h('div', { class: 'v5-dg-section-label', text: `个人资料库只读引用清单（${links.length}）` }, [], d),
  ], d)

  if (links.length === 0) {
    vaultSec.appendChild(
      h('div', {
        class: 'v5-dg-empty-inline',
        text: '当前项目尚未登记个人资料库只读引用。登记后将在此展示权威级别与快照校验状态。',
      }, [], d),
    )
  } else {
    const vList = h('div', { class: 'v5-dg-vault-list' }, [], d)
    for (const link of links) {
      const auth = AUTHORITY_LABELS[link.authority] || AUTHORITY_LABELS.reference_only
      const snapLabel = !link.localSnapshotPath
        ? '元数据引用'
        : !link.snapshotExists
          ? '快照缺失'
          : link.snapshotShaMatches === false
            ? '校验和不匹配'
            : '快照已核验'
      const snapCls = !link.snapshotExists || link.snapshotShaMatches === false ? 'is-error' : 'is-pass'
      vList.appendChild(
        h('div', { class: 'v5-dg-vault-card', dataset: { vaultLinkId: link.id } }, [
          h('div', { class: 'v5-dg-vault-card-head' }, [
            h('span', { class: 'v5-dg-vault-title', text: link.title }, [], d),
            h('div', { class: 'v5-dg-vault-badges' }, [
              h('span', { class: `v5-dg-mini-pill ${auth.cls}`, text: auth.text }, [], d),
              h('span', { class: 'v5-dg-mini-pill is-neutral', text: link.readOnly !== false ? '只读锁定' : '非只读' }, [], d),
              h('span', { class: `v5-dg-mini-pill ${snapCls}`, text: snapLabel }, [], d),
            ], d),
          ], d),
          h('div', {
            class: 'v5-dg-vault-meta',
            text: formatVaultRefMeta(link),
          }, [], d),
          link.excerpt ? h('div', { class: 'v5-dg-vault-excerpt', text: link.excerpt }, [], d) : null,
        ], d),
      )
    }
    vaultSec.appendChild(vList)
  }
  container.appendChild(vaultSec)
}
