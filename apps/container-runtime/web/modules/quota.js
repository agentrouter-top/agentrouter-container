// Unified 3-Layer Waterfall Quota Banner & Studio Drawer Usage Meter Renderer.
// Supports Monthly Pass Pool -> Project Included Allowance -> Unified Wallet PAYG,
// plus Enterprise Organization per-member cap isolation (`blocked_member_limit`).
// Keeps deliverable downloads, Canvas preview, DOCX export, Shared Space & acceptance open at all times.

import { formatCompactTokens, formatYuan, formatYuanShort, isProjectClosed, isZeroCostContainer } from './state.js'

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
}

function normalizeQuotaKind(usage) {
  if (!usage) return 'none'
  const raw = String(usage.quotaStatus ?? usage.state ?? usage.status ?? 'normal').toLowerCase()
  if (
    usage.blocked === true ||
    raw === 'blocked_insufficient_credits' ||
    raw === 'blocked_member_limit' ||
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

function getMonthlyPassRemainingPercent(usage) {
  const total = Number(usage?.monthlyPassTokensTotal || 0)
  const used = Number(usage?.monthlyPassTokensUsed || 0)
  if (total <= 0) return 0
  const rem = Math.max(0, total - used)
  return Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
}

export function renderQuotaBanner(
  bannerEl,
  { project, usageSummary, definition, billing, onOpenUsageDetails, onOpenCredits } = {},
) {
  if (!bannerEl) return

  bannerEl.classList.remove(
    'is-normal',
    'is-warning',
    'is-metered',
    'is-metered_overage',
    'is-blocked',
    'is-pass',
    'is-payg',
  )
  delete bannerEl.dataset.tone

  if (!project || isProjectClosed(project) || !usageSummary) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const kind = normalizeQuotaKind(usageSummary)
  const cpy = definition?.pricingPolicy?.creditsPerYuan || 100

  // Hide #quota-banner completely during healthy normal / PAYG / Monthly Pass / metered states;
  // surface ONLY when quotaStatus is 'warning' (>= 80%) or 'blocked_*'.
  if (kind !== 'warning' && kind !== 'blocked') {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const pct = resolveUsagePercent(usageSummary)
  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  const action = makeEl('button', 'quota-banner-action')
  action.type = 'button'

  const payerPrefix =
    usageSummary.payerType === 'organization' && usageSummary.payerName
      ? `企业统一账户 · ${usageSummary.payerName} · `
      : ''

  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  if (kind === 'warning') {
    const title = makeEl('span', 'quota-banner-title', `项目包含算力已用 ${pct}%`)
    const modeHint =
      usageSummary.overageMode === 'metered_overage'
        ? `${payerPrefix}超出后将自动切换按量计费（每 ${formatCompactTokens(usageSummary.overageUnitTokens)} 算力 ${formatYuan(usageSummary.overageCreditsPerUnit, cpy)}）；成稿下载与验收始终畅通。`
        : '用完后将暂停自动处理，已生成成稿下载与验收始终畅通。'
    text.append(title, document.createTextNode(modeHint))
    action.textContent = '查看用量明细'
    action.addEventListener('click', () => onOpenUsageDetails?.())
    inner.append(text, action)
  } else if (usageSummary.quotaStatus === 'blocked_member_limit') {
    const title = makeEl('span', 'quota-banner-title', '个人月限额已达上限')
    const detail =
      usageSummary.blockReason ||
      '您本月的个人可用算力已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。成稿下载、预览与导出始终畅通。'
    text.append(title, document.createTextNode(detail))
    action.textContent = '查看团队限额'
    action.addEventListener('click', () => onOpenCredits?.('team'))
    inner.append(text, action)
  } else if (usageSummary.quotaStatus === 'blocked_insufficient_credits') {
    const title = makeEl('span', 'quota-banner-title', '余额不足请充值')
    const detail =
      usageSummary.blockReason ||
      '当前账户余额不足已暂停自动处理，充值或开通月卡后立即自动恢复；成稿下载、预览与验收不受影响。'
    text.append(title, document.createTextNode(detail))
    action.textContent = '前往充值 / 开月卡'
    action.addEventListener('click', () => onOpenCredits?.('wallet'))
    inner.append(text, action)
  } else {
    const title = makeEl('span', 'quota-banner-title', '本项目算力额度已用完')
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

  containerEl.classList.remove('is-normal', 'is-warning', 'is-metered', 'is-blocked', 'is-payg')

  const hasPass = Number(usageSummary?.monthlyPassTokensTotal || 0) > 0
  const hasMetrics =
    usageSummary &&
    (Number(usageSummary.effectiveIncludedTokens || 0) > 0 ||
      Number(usageSummary.billableTokens || 0) > 0 ||
      hasPass ||
      usageSummary.billingMode === 'payg' ||
      usageSummary.quotaStatus !== 'normal')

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

  const isPurePaygMeter =
    usageSummary.billingMode === 'payg' && incNum === 0 && (kind === 'normal' || kind === 'metered')
  containerEl.classList.add(`is-${kind}`)
  if (isPurePaygMeter) containerEl.classList.add('is-payg')

  const meter = makeEl('div', `quota-meter is-${kind}${isPurePaygMeter ? ' is-payg' : ''}`)

  // Payer badge header
  if (usageSummary.payerName || usageSummary.payerType) {
    const payerTag = makeEl(
      'div',
      'quota-payer-tag',
      usageSummary.payerType === 'organization'
        ? `付费账户：企业统一账户 · ${usageSummary.payerName || '团队'}`
        : '付费账户：个人账户',
    )
    meter.append(payerTag)
  }

  const head = makeEl('div', 'quota-meter-head')
  const passTotal = Number(usageSummary.monthlyPassTokensTotal || 0)
  const passUsed = Number(usageSummary.monthlyPassTokensUsed || 0)
  const passRem = Math.max(0, passTotal - passUsed)

  let titleLabel = '项目算力用量'
  let valueText = `${formatCompactTokens(usedNum)} 算力`
  let barPct = pct
  let showBar = incNum > 0

  if (usageSummary.quotaStatus === 'blocked_member_limit') {
    titleLabel = '个人月限额 · 已达上限'
    valueText = `${formatCompactTokens(usageSummary.memberMonthlyTokensUsed)} / ${formatCompactTokens(usageSummary.memberMonthlyTokenLimit)}`
    barPct = 100
    showBar = true
  } else if (usageSummary.quotaStatus === 'blocked_insufficient_credits') {
    titleLabel = '账户余额不足 · 已暂停'
    valueText = `已用 ${formatCompactTokens(usedNum)}`
    showBar = incNum > 0
  } else if (usageSummary.quotaStatus === 'blocked_hard_cap') {
    titleLabel = '项目算力 · 已达上限'
    valueText = `${formatCompactTokens(usedNum)} / ${formatCompactTokens(usageSummary.hardCapTokens || incNum)}`
    barPct = 100
    showBar = true
  } else if (passTotal > 0 && passRem > 0) {
    const remPct = getMonthlyPassRemainingPercent(usageSummary)
    titleLabel = `${usageSummary.monthlyPassPlanLabel || '月卡算力池'} · 剩余 ${remPct}%`
    valueText = `已用 ${formatCompactTokens(passUsed)} / ${formatCompactTokens(passTotal)} 算力`
    barPct = Math.max(passUsed > 0 ? 2 : 0, Math.min(100, Math.round((passUsed / passTotal) * 100)))
    showBar = true
  } else if (usageSummary.billingMode === 'payg' && incNum === 0) {
    titleLabel = '按量计费中'
    valueText =
      Number(usageSummary.overageCreditsCharged || 0) > 0
        ? `本项目 ${formatYuan(usageSummary.overageCreditsCharged, cpy)} · ${formatCompactTokens(usedNum)} 算力`
        : `本项目 ${formatCompactTokens(usedNum)} 算力`
    showBar = false
  } else if (usageSummary.quotaStatus === 'metered_overage') {
    titleLabel = '项目算力 · 按量计费'
    valueText = incNum > 0 ? `${formatCompactTokens(usedNum)} / ${formatCompactTokens(incNum)} 算力 · ${pct}%` : `${formatCompactTokens(usedNum)} 算力`
    showBar = incNum > 0
  } else if (incNum > 0) {
    valueText = `${formatCompactTokens(usedNum)} / ${formatCompactTokens(incNum)} 算力 · ${pct}%`
    showBar = true
  }

  head.append(makeEl('span', 'quota-meter-title', titleLabel), makeEl('span', 'quota-meter-value', valueText))
  meter.append(head)

  if (showBar) {
    const track = makeEl('div', 'quota-meter-track')
    track.setAttribute('role', 'progressbar')
    track.setAttribute('aria-label', titleLabel)
    track.setAttribute('aria-valuemin', '0')
    track.setAttribute('aria-valuemax', '100')
    track.setAttribute('aria-valuenow', String(barPct))
    const fill = makeEl('span', 'quota-meter-fill')
    fill.style.width = `${Math.max(usedNum > 0 || passUsed > 0 ? 2 : 0, Math.min(100, barPct))}%`
    track.append(fill)
    meter.append(track)
  }

  const captionParts = []
  if (usageSummary.quotaStatus === 'blocked_member_limit') {
    captionParts.push('个人月度算力限额已满，仅暂停本人新任务，不影响同事；历史与成稿下载始终畅通。')
  } else if (usageSummary.quotaStatus === 'blocked_insufficient_credits') {
    captionParts.push('余额不足已暂停自动处理，充值或开通月卡后立即恢复；成稿下载与导出不受影响。')
  } else if (usageSummary.quotaStatus === 'blocked_hard_cap') {
    captionParts.push('已达安全算力上限，历史记录与成稿下载始终畅通。')
  } else if (passTotal > 0 && passRem > 0) {
    captionParts.push(
      `本项目已消耗 ${formatCompactTokens(usedNum)} 算力（优先抵扣月卡算力 ${formatCompactTokens(usageSummary.monthlyTokensCharged)}，不另扣账户余额）。`,
    )
  } else if (usageSummary.billingMode === 'payg' && incNum === 0) {
    captionParts.push(
      `当前采用按量计费（每 ${formatCompactTokens(usageSummary.overageUnitTokens || 10_000)} 算力 ${formatYuan(usageSummary.overageCreditsPerUnit || 100, cpy)}），按实际处理算力结算。`,
    )
  } else if (usageSummary.quotaStatus === 'metered_overage') {
    captionParts.push(`已进入按量计费 · 已计费 ${formatYuan(usageSummary.overageCreditsCharged, cpy)}`)
  } else if (zeroCost && usageSummary.billingMode !== 'payg') {
    captionParts.push(`当前为体验算力额度，已用 ${usedNum.toLocaleString('zh-CN')} 算力。`)
  } else {
    captionParts.push(`包含算力充裕，已用 ${usedNum.toLocaleString('zh-CN')} 算力。`)
  }

  if (
    usageSummary.payerType === 'organization' &&
    usageSummary.memberMonthlyTokenLimit !== null &&
    usageSummary.memberMonthlyTokenLimit !== undefined &&
    usageSummary.quotaStatus !== 'blocked_member_limit'
  ) {
    captionParts.push(
      `本月个人限额：${formatCompactTokens(usageSummary.memberMonthlyTokensUsed)} / ${formatCompactTokens(usageSummary.memberMonthlyTokenLimit)}`,
    )
  }

  meter.append(makeEl('p', 'quota-meter-caption', captionParts.join(' · ')))

  if (typeof onOpenCredits === 'function') {
    const btn = makeEl(
      'button',
      'quota-meter-action link-btn',
      usageSummary.quotaStatus === 'blocked_member_limit'
        ? '查看企业团队与限额 ›'
        : usageSummary.quotaStatus === 'blocked_insufficient_credits'
          ? '前往充值或开通月卡 ›'
          : '管理计费、月卡与企业额度 ›',
    )
    btn.type = 'button'
    btn.addEventListener('click', () =>
      onOpenCredits(usageSummary.quotaStatus === 'blocked_member_limit' ? 'team' : 'wallet'),
    )
    meter.append(btn)
  }

  containerEl.replaceChildren(meter)
}
