// Unified PR #7 Usage Quota Banner & Studio Drawer Usage Meter Renderer.
// Renders directly from PR #7's canonical ProjectUsageSummary schema
// (quotaStatus: 'normal' | 'warning' | 'metered_overage' | 'blocked_insufficient_credits' | 'blocked_hard_cap')
// using V1 Atelier CSS tokens while keeping deliverable downloads & acceptance enabled at all times.

import { formatYuan, isProjectClosed, isZeroCostContainer } from './state.js'

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
}

function formatCompactCount(value) {
  const n = Number(value || 0)
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`
  if (n >= 10_000) return `${Math.round(n / 1000)}k`
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`
  return n.toLocaleString('zh-CN')
}

function normalizeQuotaKind(usage) {
  if (!usage) return 'none'
  const raw = String(usage.quotaStatus ?? usage.state ?? usage.status ?? 'normal').toLowerCase()
  if (
    usage.blocked === true ||
    raw === 'blocked_insufficient_credits' ||
    raw === 'blocked_hard_cap' ||
    raw === 'blocked' ||
    raw === 'exhausted'
  ) {
    return 'blocked'
  }
  if (raw === 'metered_overage' || raw === 'metered' || raw === 'overage') {
    return 'metered'
  }
  if (raw === 'warning') {
    return 'warning'
  }
  return 'normal'
}

function resolveUsagePercent(usage) {
  const candidate = Number(usage?.usagePercent ?? usage?.percentUsed ?? usage?.usedPercent)
  if (!Number.isFinite(candidate)) return 0
  return Math.max(0, Math.min(100, Math.round(candidate)))
}

export function renderQuotaBanner(
  bannerEl,
  { project, usageSummary, definition, onOpenUsageDetails, onOpenCredits } = {},
) {
  if (!bannerEl) return

  bannerEl.classList.remove(
    'is-normal',
    'is-warning',
    'is-metered',
    'is-metered_overage',
    'is-blocked',
  )

  if (!project || isProjectClosed(project) || !usageSummary) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const kind = normalizeQuotaKind(usageSummary)
  if (kind === 'none' || kind === 'normal') {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const cpy = definition?.pricingPolicy?.creditsPerYuan || 100
  const pct = resolveUsagePercent(usageSummary)

  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  const action = makeEl('button', 'quota-banner-action')
  action.type = 'button'

  if (kind === 'warning') {
    const title = makeEl('span', 'quota-banner-title', `项目包含额度已用 ${pct}%`)
    const modeHint =
      usageSummary.overageMode === 'metered_overage'
        ? `超出后将自动按量计费（每 ${Number(usageSummary.overageUnitTokens || 0).toLocaleString('zh-CN')} 计量单位 ${formatYuan(usageSummary.overageCreditsPerUnit, cpy)}），并免收固定修改费；已生成成稿下载与验收始终畅通。`
        : '用完后将暂停自动处理，已生成成稿下载与验收始终畅通。'
    text.append(title, document.createTextNode(modeHint))
    action.textContent = '查看用量明细'
    action.addEventListener('click', () => onOpenUsageDetails?.())
    inner.append(text, action)
  } else if (kind === 'metered') {
    const title = makeEl('span', 'quota-banner-title', '按量超额计费中')
    const parts = [
      `每 ${Number(usageSummary.overageUnitTokens || 0).toLocaleString('zh-CN')} 计量单位 ${formatYuan(usageSummary.overageCreditsPerUnit, cpy)}`,
    ]
    if (usageSummary.flatRevisionFeeWaived) parts.push('免收固定修改费')
    if (Number(usageSummary.overageCreditsCharged || 0) > 0) {
      parts.push(`已计费 ${formatYuan(usageSummary.overageCreditsCharged, cpy)}`)
    }
    if (Number(usageSummary.unpaidOverageCredits || 0) > 0) {
      parts.push(`待结算 ${formatYuan(usageSummary.unpaidOverageCredits, cpy)}`)
    }
    parts.push('成稿下载与验收不受影响')
    text.append(title, document.createTextNode(parts.join(' · ')))
    action.textContent = '查看用量与账本'
    action.addEventListener('click', () => onOpenUsageDetails?.())
    inner.append(text, action)
  } else if (usageSummary.quotaStatus === 'blocked_insufficient_credits') {
    const title = makeEl('span', 'quota-banner-title', '余额不足已暂停')
    const detail =
      usageSummary.blockReason ||
      '项目已进入按量超额阶段，账户余额不足已暂停自动处理，充值后自动恢复；历史与成稿下载不受影响。'
    text.append(title, document.createTextNode(detail))
    action.textContent = '前往充值并恢复'
    action.addEventListener('click', () => onOpenCredits?.())
    inner.append(text, action)
  } else {
    const title = makeEl('span', 'quota-banner-title', '本项目额度已用完')
    const detail =
      usageSummary.blockReason ||
      '已暂停自动处理，您仍可随时查看历史记录并下载已生成的成果文件。'
    text.append(title, document.createTextNode(detail))
    action.textContent = '查看用量明细'
    action.addEventListener('click', () => onOpenUsageDetails?.())
    inner.append(text, action)
  }

  bannerEl.replaceChildren(inner)
}

export function renderQuotaDrawerSection(
  containerEl,
  { project, usageSummary, definition, onOpenCredits } = {},
) {
  if (!containerEl) return

  containerEl.classList.remove('is-normal', 'is-warning', 'is-metered', 'is-blocked')

  const hasMetrics =
    usageSummary &&
    (Number(usageSummary.effectiveIncludedTokens || 0) > 0 ||
      Number(usageSummary.billableTokens || 0) > 0)

  if (!project || !hasMetrics) {
    containerEl.replaceChildren()
    return
  }

  const kind = normalizeQuotaKind(usageSummary)
  const cpy = definition?.pricingPolicy?.creditsPerYuan || 100
  const zeroCost = isZeroCostContainer(definition)
  const pct = resolveUsagePercent(usageSummary)
  const usedNum = Number(usageSummary.billableTokens || 0)
  const incNum = Number(usageSummary.effectiveIncludedTokens || usageSummary.includedTokens || 0)

  containerEl.classList.add(`is-${kind}`)

  const valueText =
    incNum > 0
      ? `${formatCompactCount(usedNum)} / ${formatCompactCount(incNum)} · ${pct}%`
      : `${formatCompactCount(usedNum)} 单位`

  const meter = makeEl('div', `quota-meter is-${kind}`)

  const head = makeEl('div', 'quota-meter-head')
  const titleLabel =
    usageSummary.quotaStatus === 'metered_overage'
      ? '项目处理额度 · 按量超额'
      : usageSummary.quotaStatus === 'blocked_insufficient_credits'
        ? '项目处理额度 · 余额不足暂停'
        : usageSummary.quotaStatus === 'blocked_hard_cap'
          ? '项目处理额度 · 已达上限'
          : '项目处理额度'
  const valEl = makeEl('span', 'quota-meter-value', valueText)
  valEl.title =
    incNum > 0
      ? `已用 ${usedNum.toLocaleString('zh-CN')} / ${incNum.toLocaleString('zh-CN')} 计量单位 (${pct}%)`
      : `已用 ${usedNum.toLocaleString('zh-CN')} 计量单位`
  head.append(makeEl('span', 'quota-meter-title', titleLabel), valEl)

  meter.append(head)

  if (incNum > 0) {
    const track = makeEl('div', 'quota-meter-track')
    track.setAttribute('role', 'progressbar')
    track.setAttribute('aria-label', '项目处理额度')
    track.setAttribute('aria-valuemin', '0')
    track.setAttribute('aria-valuemax', '100')
    track.setAttribute('aria-valuenow', String(pct))
    const fill = makeEl('span', 'quota-meter-fill')
    fill.style.width = `${Math.max(usedNum > 0 ? 2 : 0, Math.min(100, pct))}%`
    track.append(fill)
    meter.append(track)
  }

  const captionParts = []
  if (usageSummary.quotaStatus === 'blocked_insufficient_credits') {
    captionParts.push(
      usageSummary.blockReason || '账户余额不足已暂停自动处理，充值后自动恢复；成稿下载与验收不受影响。',
    )
  } else if (usageSummary.quotaStatus === 'blocked_hard_cap') {
    captionParts.push(
      usageSummary.blockReason || '本项目额度已用完，已暂停自动处理；历史与成稿下载不受影响。',
    )
  } else if (usageSummary.quotaStatus === 'metered_overage') {
    captionParts.push('已进入按量超额计费')
    if (Number(usageSummary.overageCreditsCharged || 0) > 0) {
      captionParts.push(`超额已扣 ${formatYuan(usageSummary.overageCreditsCharged, cpy)}`)
    }
    if (Number(usageSummary.unpaidOverageCredits || 0) > 0) {
      captionParts.push(`待结算 ${formatYuan(usageSummary.unpaidOverageCredits, cpy)}`)
    }
    if (usageSummary.flatRevisionFeeWaived) {
      captionParts.push('已免固定修改费')
    }
  } else if (usageSummary.quotaStatus === 'warning') {
    const rem = Math.max(0, 100 - pct)
    if (usageSummary.overageMode === 'metered_overage') {
      captionParts.push(
        `剩余含内额度 ${rem}%，超额将按量续跑（${formatYuan(usageSummary.overageCreditsPerUnit, cpy)}/${formatCompactCount(usageSummary.overageUnitTokens)} 单位），免固定修改费。`,
      )
    } else {
      captionParts.push(`剩余含内额度 ${rem}%，用完后暂停自动处理，成稿下载与验收始终畅通。`)
    }
  } else {
    captionParts.push(
      zeroCost
        ? `当前为体验期额度，已用 ${usedNum.toLocaleString('zh-CN')} 计量单位。`
        : `含内协作额度充裕，已用 ${usedNum.toLocaleString('zh-CN')} 计量单位。`,
    )
  }

  meter.append(makeEl('p', 'quota-meter-caption', captionParts.join(' · ')))

  const showCreditsBtn =
    typeof onOpenCredits === 'function' &&
    (usageSummary.quotaStatus === 'blocked_insufficient_credits' ||
      (!zeroCost && kind !== 'normal'))

  if (showCreditsBtn) {
    const btn = makeEl(
      'button',
      'quota-meter-action link-btn',
      usageSummary.quotaStatus === 'blocked_insufficient_credits'
        ? '前往充值并恢复 ›'
        : '查看账本与配额说明 ›',
    )
    btn.type = 'button'
    btn.addEventListener('click', () => onOpenCredits())
    meter.append(btn)
  }

  containerEl.replaceChildren(meter)
}
