// Unified 3-Layer Waterfall Quota Banner & Studio Drawer Usage Meter Renderer.
// Supports Monthly Pass Pool -> Project Included Allowance -> Unified Wallet PAYG,
// plus Enterprise Organization per-member cap isolation (`blocked_member_limit`).
// Keeps deliverable downloads, Canvas preview, DOCX export, Shared Space & acceptance open at all times.

import { formatCompactTokens, formatYuan, isProjectClosed, isZeroCostContainer } from './state.js'
import {
  getMonthlyPassRemainingPercent,
  normalizeQuotaKind,
  registerCommerceAdapters,
  resolveUsagePercent,
  selectQuotaSurfaceState,
} from '../kit/commerce-kit.js'

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined) el.textContent = String(text)
  return el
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

  const surface = selectQuotaSurfaceState({
    project: project && !isProjectClosed(project) ? project : null,
    usageSummary,
    definition,
    billing,
  })

  // Hide #quota-banner completely when billing is disabled, project is closed/manual_release,
  // or during healthy normal / PAYG / Monthly Pass / metered states;
  // surface ONLY when quotaStatus is 'warning' (>= 80%) or 'blocked_*'.
  if (!surface.banner.visible) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const { kind, title: bannerTitle, message: bannerMessage, ctaLabel, ctaAction, ctaTab } = surface.banner
  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  const action = makeEl('button', 'quota-banner-action', ctaLabel || '查看用量明细')
  action.type = 'button'

  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  const title = makeEl('span', 'quota-banner-title', bannerTitle)
  text.append(title, document.createTextNode(bannerMessage))
  action.addEventListener('click', () => {
    if (ctaAction === 'open_billing_team' || ctaAction === 'open_billing_wallet') {
      onOpenCredits?.(ctaTab || 'wallet')
    } else {
      onOpenUsageDetails?.()
    }
  })
  inner.append(text, action)

  bannerEl.replaceChildren(inner)
}

export function renderQuotaDrawerSection(
  containerEl,
  { project, usageSummary, definition, billing, onOpenCredits } = {},
) {
  if (!containerEl) return

  containerEl.classList.remove('is-normal', 'is-warning', 'is-metered', 'is-blocked', 'is-payg')

  const surface = selectQuotaSurfaceState({ project, usageSummary, definition, billing })
  if (!surface.capabilities.billingEnabled || !project || !surface.meter.visible) {
    containerEl.replaceChildren()
    return
  }

  const kind = normalizeQuotaKind(usageSummary)
  const cpy = surface.meter.creditsPerYuan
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

registerCommerceAdapters({
  renderQuotaBanner,
  renderQuotaDrawerSection,
})
