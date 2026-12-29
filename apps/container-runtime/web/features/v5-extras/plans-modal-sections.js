// Pure modal layout sections (header, quota alert, usage ribbon, ledger toolbar/list, footer)
// for XuZhang V5 Plans & Transparent Usage Modal (`plans-view.js`).
// Pure DOM builders via `h()` — pure createElement/textContent only.

import { h } from './dom-utils.js'
import { buildProjectLedgerRowNode, computeCacheHitPct, formatTokensCompact } from './dual-pool-meter.js'
import {
  MONTHLY_PASS_EXHAUSTED_COPY,
  buildExternalCheckoutLink,
  isMonthlyPassOnlyConfig,
  sanitizeExternalCheckoutUrl,
  shouldUseStoreCheckout,
} from './plans-store-checkout.js'

export function buildPlansHeadNode(d, { isAnnual, cycleTag, onSetCycle, onClose }) {
  return h('header', { class: 'v5x-bm-head' }, [
    h('div', { class: 'v5x-bm-head-l' }, [
      h('span', { class: 'v5x-bm-kicker', text: 'PLANS & TRANSPARENT USAGE LEDGER · AGENTROUTER' }, [], d),
      h('div', { class: 'v5x-bm-title-row' }, [
        h('h1', { id: 'v5x-bm-dialog-title', class: 'v5x-bm-h1', text: '套餐与透明用量' }, [], d),
        h('span', { class: 'v5x-bm-cycle-tag', text: cycleTag }, [], d),
      ], d),
    ], d),
    h('div', { class: 'v5x-bm-head-r' }, [
      h('div', { class: 'v5x-cycle-seg', role: 'tablist', 'aria-label': '计费周期' }, [
        h('button', {
          id: 'v5x-cycle-monthly', type: 'button', role: 'tab', 'aria-selected': String(!isAnnual),
          class: `v5x-cycle-btn${!isAnnual ? ' is-active' : ''}`, dataset: { cycle: 'monthly' }, text: '按月订阅',
          on: { click: () => onSetCycle('monthly') },
        }, [], d),
        h('button', {
          id: 'v5x-cycle-annual', type: 'button', role: 'tab', 'aria-selected': String(isAnnual),
          class: `v5x-cycle-btn${isAnnual ? ' is-active' : ''}`, dataset: { cycle: 'annual' },
          on: { click: () => onSetCycle('annual') },
        }, [h('span', { text: '按年订阅' }, [], d), h('span', { class: 'v5x-cycle-save', text: '省 17%' }, [], d)], d),
      ], d),
      h('button', {
        id: 'v5x-plans-back', type: 'button', class: 'v5x-bm-close',
        'aria-label': '关闭套餐与用量弹窗', title: '关闭 (Esc)', text: '×', on: { click: onClose },
      }, [], d),
    ], d),
  ], d)
}

export function buildQuotaAlertBannerNode(d, config, { isZero, isLow, remainPct, periodCopy, onOpenBillingPortal }) {
  const isReserveOnly = Boolean(config.laneQuota?.enabled && config.laneQuota.workerQuotaState === 'reserve_only')
  const showZeroBanner = isZero && !isReserveOnly
  if (!showZeroBanner && !isReserveOnly && !isLow) return null

  const passOnly = isMonthlyPassOnlyConfig(config)
  const reserveMsg = config.laneQuota?.policyMeta?.messages?.workerReserveProtected
  const checkoutHref = sanitizeExternalCheckoutUrl(config.storeCheckout?.checkoutUrl)
  const storeTopUp = !passOnly && shouldUseStoreCheckout(config)
    ? sanitizeExternalCheckoutUrl(config.storeCheckout?.topUpUrl || config.storeCheckout?.checkoutUrl)
    : ''
  const alertAction = passOnly
    ? (checkoutHref
        ? buildExternalCheckoutLink(d, {
            href: checkoutHref,
            className: `v5x-alert-btn${showZeroBanner ? ' is-primary' : ' is-amber'}`,
            testId: 'v5x-alert-store-pass',
            text: '开通或升级月卡 ↗',
          })
        : null)
    : storeTopUp
      ? buildExternalCheckoutLink(d, {
          href: storeTopUp,
          className: `v5x-alert-btn${showZeroBanner ? ' is-primary' : ' is-amber'}`,
          testId: 'v5x-alert-store-topup',
          text: '前往充值 ↗',
        })
      : h('button', {
          type: 'button', class: `v5x-alert-btn${showZeroBanner ? ' is-primary' : ' is-amber'}`,
          text: '账单与充值', on: { click: () => onOpenBillingPortal?.({ tab: 'wallet' }) },
        }, [], d)

  return h('div', { id: 'v5x-bm-quota-alert', class: `v5x-bm-alert${showZeroBanner ? ' is-zero' : ' is-low'}`, role: 'status' }, [
    h('span', {}, [
      h('strong', { text: showZeroBanner ? periodCopy.zeroBannerTitle : isReserveOnly ? '主顾问保底保护生效' : `剩余额度偏低（${remainPct}%）` }, [], d),
      passOnly
        ? (showZeroBanner
            ? `：${MONTHLY_PASS_EXHAUSTED_COPY}。`
            : isReserveOnly
              ? `：${reserveMsg}`
              : '：免费体验或月卡余量偏低，可按需开通或升级月卡 · 绝不扣除按量钱包。')
        : showZeroBanner
          ? '：历史文件与导出不受影响，可开启余额续接或前往充值。'
          : isReserveOnly
            ? `：${reserveMsg}`
            : `：当前共享余额 ¥${config.usage.sharedBalanceCny}，建议对长对话使用 /compact 压缩上下文。`,
    ], d),
    alertAction,
  ].filter(Boolean), d)
}

export function buildQuotaRibbonNode(d, config, { activeTier, used, limit, pct, remainPct, quotaToneClass, renewText, periodCopy, allProjects, totals, onOpenBillingPortal }) {
  const totalRawTokens = totals.input + totals.cache + totals.output
  const totalCacheHitPct = computeCacheHitPct(totals.input, totals.cache)
  const passOnly = isMonthlyPassOnlyConfig(config)
  const useStore = shouldUseStoreCheckout(config)
  const checkoutHref = sanitizeExternalCheckoutUrl(config?.storeCheckout?.checkoutUrl)
  const topUpHref = passOnly ? '' : sanitizeExternalCheckoutUrl(config?.storeCheckout?.topUpUrl || config?.storeCheckout?.checkoutUrl)
  const balanceAction = passOnly
    ? (checkoutHref ? buildExternalCheckoutLink(d, { href: checkoutHref, className: 'v5x-qr-link', testId: 'v5x-ribbon-store-pass', text: '选购月卡 ↗' }) : null)
    : useStore && topUpHref
      ? buildExternalCheckoutLink(d, { href: topUpHref, className: 'v5x-qr-link', testId: 'v5x-ribbon-store-topup', text: '前往充值 ↗' })
      : h('button', { type: 'button', class: 'v5x-qr-link', text: '账单与充值 ↗', on: { click: () => onOpenBillingPortal?.({ tab: 'wallet' }) } }, [], d)
  const swarmUnlocked = Boolean(config.billingSnapshot?.entitlements?.values?.collaborationModes?.includes?.('swarm') || config.billingSnapshot?.entitlements?.isOperator || activeTier.swarmEnabled)

  return h('section', { class: 'v5x-bm-ribbon', 'aria-label': '当前套餐、统一余额与缓存效率' }, [
    h('div', { class: 'v5x-qr-col' }, [
      h('div', { class: 'v5x-qr-top' }, [
        h('span', { class: 'v5x-qr-label' }, [
          h('span', { text: config.billingSnapshot?.activePlan?.planLabel || config.billingSnapshot?.entitlements?.planName || activeTier.name }, [], d),
          h('span', { class: `v5x-qr-tier-tag${swarmUnlocked ? '' : ' is-basic'}`, text: swarmUnlocked ? '专家团已解锁' : '标准协同' }, [], d),
        ], d),
        h('span', { id: 'v5x-qr-usage-num', class: `v5x-qr-num${quotaToneClass}`, text: `${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')}` }, [], d),
      ], d),
      h('div', { class: 'v5x-qr-bar-bg' }, [h('div', { id: 'v5x-qr-bar-fill', class: `v5x-qr-bar-fill${quotaToneClass}`, style: { width: `${pct}%` } }, [], d)], d),
      h('div', { class: 'v5x-qr-foot' }, [
        h('span', { class: 'v5x-mono', text: renewText }, [], d),
        h('span', { class: `v5x-mono v5x-qr-rem${quotaToneClass}`, text: `剩余 ${remainPct}%` }, [], d),
      ], d),
      periodCopy.windowInfo
        ? h('div', {
            id: 'v5x-qr-window-pill',
            class: `v5x-qr-window-pill v5x-mono${periodCopy.windowInfo.state === 'capped' ? ' is-capped' : periodCopy.windowInfo.state === 'low' ? ' is-low' : ''}`,
            dataset: { windowState: periodCopy.windowInfo.state },
            text: periodCopy.windowInfo.text,
          }, [], d)
        : null,
    ], d),
    h('div', { class: 'v5x-qr-vsep', 'aria-hidden': 'true' }, [], d),
    h('div', { class: 'v5x-qr-col' }, passOnly ? [
      h('div', { class: 'v5x-qr-top' }, [
        h('span', { class: 'v5x-qr-label', text: '月卡专享模式' }, [], d),
        h('span', { id: 'v5x-qr-pass-only-badge', class: 'v5x-qr-tier-tag', text: '绝不扣按量钱包' }, [], d),
      ], d),
      h('div', { class: 'v5x-qr-foot' }, [
        h('span', { class: 'v5x-mono', text: `${allProjects.length} 项目 · ${totals.turns} 轮 · ${formatTokensCompact(totalRawTokens)} 算力` }, [], d),
        balanceAction,
      ].filter(Boolean), d),
    ] : [
      h('div', { class: 'v5x-qr-top' }, [
        h('span', { class: 'v5x-qr-label', text: `${config.billingHost} 统一余额` }, [], d),
        h('span', { id: 'v5x-qr-shared-balance', class: 'v5x-qr-bal-val', text: `¥ ${config.usage.sharedBalanceCny}` }, [], d),
      ], d),
      h('div', { class: 'v5x-qr-foot' }, [
        h('span', { class: 'v5x-mono', text: `${allProjects.length} 项目 · ${totals.turns} 轮 · ${formatTokensCompact(totalRawTokens)} 算力` }, [], d),
        balanceAction,
      ], d),
    ], d),
    h('div', { class: 'v5x-qr-vsep', 'aria-hidden': 'true' }, [], d),
    h('div', { class: 'v5x-qr-col' }, [
      h('div', { class: 'v5x-qr-top' }, [
        h('span', { class: 'v5x-qr-label', text: '上下文缓存命中' }, [], d),
        h('span', { id: 'v5x-qr-cache-rate', class: 'v5x-qr-cache-pct v5x-mono', text: `${totalCacheHitPct}%` }, [], d),
      ], d),
      h('div', { class: 'v5x-qr-cache-val' }, [
        h('span', { class: 'v5x-mono v5x-qr-cache-big', text: formatTokensCompact(totals.cache) }, [], d),
        h('span', { class: 'v5x-qr-cache-unit', text: '缓存复用算力' }, [], d),
      ], d),
      h('div', { class: 'v5x-qr-foot' }, [
        h('span', { class: 'v5x-mono', text: `输入 ${formatTokensCompact(totals.input)} · 输出 ${formatTokensCompact(totals.output)}` }, [], d),
      ], d),
    ], d),
  ], d)
}

export function buildLedgerSectionNode(d, {
  allProjects, activeProjects, visibleProjects, ledgerFilter, showTokenSplit,
  expandedProjects, cpy, onSetFilter, onToggleTokenSplit, onExpandAll, onCollapseAll, onToggleProject, onExportCsv,
}) {
  const toolbar = h('div', { class: 'v5x-ledger-toolbar' }, [
    h('div', { class: 'v5x-ledger-title-wrap' }, [
      h('h2', { class: 'v5x-ledger-h2', text: '按项目透明账单' }, [], d),
      h('span', { class: 'v5x-ledger-meta', text: '点击项目行展开算力、缓存与费用明细' }, [], d),
    ], d),
    h('div', { class: 'v5x-ledger-filters' }, [
      h('button', { type: 'button', class: `v5x-ledger-chip${ledgerFilter === 'all' ? ' is-active' : ''}`, dataset: { ledgerFilter: 'all' }, text: `全部项目 (${allProjects.length})`, on: { click: () => onSetFilter('all') } }, [], d),
      h('button', { type: 'button', class: `v5x-ledger-chip${ledgerFilter === 'active' ? ' is-active' : ''}`, dataset: { ledgerFilter: 'active' }, text: `含消耗 (${activeProjects.length})`, on: { click: () => onSetFilter('active') } }, [], d),
      h('button', { id: 'v5x-btn-token-split', type: 'button', class: `v5x-ledger-chip${showTokenSplit ? ' is-active' : ''}`, text: '输入/缓存拆分', on: { click: onToggleTokenSplit } }, [], d),
      h('button', { id: 'v5x-btn-expand-all', type: 'button', class: 'v5x-ledger-chip', text: '全部展开', on: { click: onExpandAll } }, [], d),
      h('button', { id: 'v5x-btn-collapse-all', type: 'button', class: 'v5x-ledger-chip', text: '全部收起', on: { click: onCollapseAll } }, [], d),
    ], d),
  ], d)

  const listNode = visibleProjects.length > 0
    ? h('div', { id: 'v5x-ledger-list', class: 'v5x-ledger-list' }, visibleProjects.map((p) =>
        buildProjectLedgerRowNode(d, p, {
          cpy, isOpen: expandedProjects.has(p.projectId), showTokenSplit,
          onToggle: onToggleProject, onExportCsv,
        }),
      ), d)
    : h('div', { id: 'v5x-ledger-empty', class: 'v5x-ledger-empty' }, [
        h('span', { text: '当前计费周期暂无项目消耗记录。开始任意工程协作后，每轮输入、缓存命中与计费明细将在此透明展示。' }, [], d),
      ], d)

  return h('section', { class: 'v5x-ledger-section', 'aria-label': '按项目透明用量账单' }, [toolbar, listNode], d)
}

export function buildPlansFootNode(d, config, { onToggleFallback, onOpenUsageDetails, onClose }) {
  const passOnly = isMonthlyPassOnlyConfig(config)
  return h('footer', { class: 'v5x-bm-foot' }, [
    h('div', { class: 'v5x-bm-foot-l' }, passOnly ? [
      h('span', { class: 'v5x-bm-foot-copy', text: '仅消耗免费体验额度与月卡池 · 绝不扣除按量钱包' }, [], d),
    ] : [
      h('button', {
        id: 'v5x-btn-toggle-fallback', type: 'button', role: 'switch',
        'aria-checked': String(config.autoBalanceFallback), 'aria-label': '开启余额自动续接',
        class: `v5x-calm-switch${config.autoBalanceFallback ? ' is-on' : ''}`,
        on: { click: () => void onToggleFallback() },
      }, [], d),
      h('span', { class: 'v5x-bm-foot-copy', text: `额度用尽时自动使用 ${config.billingHost} 余额续接` }, [], d),
    ], d),
    h('div', { class: 'v5x-bm-foot-r' }, [
      h('button', { type: 'button', class: 'v5x-qr-link', text: '消耗明细 ↗', on: { click: () => onOpenUsageDetails?.(config) } }, [], d),
      h('button', { id: 'v5x-plans-done', type: 'button', class: 'v5x-bm-done-btn', text: '完成并返回工作台', on: { click: onClose } }, [], d),
    ], d),
  ], d)
}
