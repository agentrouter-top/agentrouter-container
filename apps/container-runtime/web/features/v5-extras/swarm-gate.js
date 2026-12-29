// Calm Non-Modal Swarm Entitlement Gate (`未开通 Swarm 档位态`, Addendum C · supp-09).
// Renders inside Left 60% when a non-Swarm tier opens `专家白板`.
// ZERO modal walls, ZERO gold crowns, zero blur filters, pure DOM builders only.

import {
  clearEl,
  createLockGlyphSvg,
  createSwarmMotifSvg,
  dispatchWindowEvent,
  h,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'
import { DEFAULT_ENTITLEMENT_CONFIG, getActiveTier } from './plans-view.js'

export function isSwarmEntitled(config = null, stateSnapshot = null) {
  if (stateSnapshot?.me?.isExplicitOperator && !stateSnapshot?.me?.isGuest) {
    return true
  }
  const ent =
    stateSnapshot?.me?.entitlements?.values ||
    stateSnapshot?.me?.entitlements ||
    stateSnapshot?.billing?.entitlements?.values ||
    stateSnapshot?.billing?.entitlements ||
    null
  if (Array.isArray(ent?.collaborationModes)) {
    return ent.collaborationModes.includes('swarm')
  }
  if (typeof ent?.swarmEnabled === 'boolean') {
    return ent.swarmEnabled
  }
  if (config) {
    const activeTier = getActiveTier(config)
    return Boolean(activeTier?.swarmEnabled)
  }
  return false
}

/**
 * Adds or removes the subtle 11px hairline lock glyph on the `专家白板` subbar tab.
 */
export function decorateSwarmTabLock(tabEl, swarmEnabled, docOverride = null) {
  const d = resolveDoc(docOverride)
  if (!d || !tabEl) return
  const existing = tabEl.querySelector?.('.v5x-tab-lock-glyph') || null
  if (swarmEnabled) {
    existing?.remove?.()
    tabEl.dataset.swarmLocked = '0'
    return
  }
  tabEl.dataset.swarmLocked = '1'
  if (!existing) {
    const lockSvg = createLockGlyphSvg('v5x-tab-lock-glyph', d)
    tabEl.insertBefore(lockSvg, tabEl.firstChild)
  }
}

export function createSwarmGateController({
  getConfig = () => DEFAULT_ENTITLEMENT_CONFIG,
  doc = null,
  win = null,
  onContinueSingleAgent = null,
  onUpgradeToPro = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function resolveProTier(cfg) {
    const tiers = Array.isArray(cfg?.tiers) ? cfg.tiers : DEFAULT_ENTITLEMENT_CONFIG.tiers
    const swarmTarget =
      cfg?.billingSnapshot?.entitlements?.upgradeTargets?.collaborationModes?.byValue?.swarm ||
      cfg?.billingSnapshot?.entitlements?.upgradeTargets?.collaborationModes ||
      null
    const matched = swarmTarget?.planId ? tiers.find((t) => t.id === swarmTarget.planId) : null
    const base = matched || tiers.find((t) => t.swarmEnabled) || tiers[1] || tiers[0] || null
    if (!base) return null
    return swarmTarget?.planName ? { ...base, name: swarmTarget.planName } : base
  }

  function render(hostEl) {
    const d = getDoc()
    if (!d || !hostEl) return null
    clearEl(hostEl)

    const cfg = getConfig() || DEFAULT_ENTITLEMENT_CONFIG
    const activeTier = getActiveTier(cfg)
    const proTier = resolveProTier(cfg)
    const proPrice = proTier ? (cfg.billingCycle === 'annual' && Number.isFinite(proTier.annualPrice) ? proTier.annualPrice : proTier.monthlyPrice) : null
    const proQuota = proTier ? Number(proTier.monthlyQuota || 0).toLocaleString('en-US') : ''

    const caps = [
      {
        k: '并行分工推进',
        v: '多位专才同步核对原件、核价与修订主稿，显著缩短大型标书与研报交付周期。',
      },
      {
        k: '白板全程透明',
        v: '里程碑总览与帖子流合一，点击任意结论即可在左侧固定 A4 文档中精准定位。',
      },
      {
        k: '数据无损延续',
        v: '升级即时生效，工程仓库、版本快照与个人空间资料完整保留。',
      },
    ]

    const sheet = h('article', {
      id: 'v5x-swarm-gate-sheet',
      class: 'v5x-gate-sheet',
      'aria-label': '专家团权限静默引导',
    }, [
      h('div', { class: 'v5x-gate-top' }, [
        h('span', { text: 'SWARM COLLABORATION · PRO ENTITLEMENT' }, [], d),
        h('span', { class: 'v5x-gate-top-r', text: `当前方案：${activeTier.name}` }, [], d),
      ], d),
      createSwarmMotifSvg(d),
      h('h1', { class: 'v5x-gate-h1', text: '开启专家团多角色并行协同' }, [], d),
      h('p', {
        class: 'v5x-gate-lead',
        text: '升级至专业协同版即可解锁 Swarm 专家白板：将复杂长文书拆解给规范审查、原件核验与主稿撰写等最多 12 位专业 Agent 并行推进，里程碑与讨论全程透明。',
      }, [], d),
      h(
        'div',
        { class: 'v5x-gate-caps' },
        caps.map((row) =>
          h('div', { class: 'v5x-gate-cap-row' }, [
            h('span', { class: 'v5x-gate-cap-k', text: row.k }, [], d),
            h('span', { class: 'v5x-gate-cap-v', text: row.v }, [], d),
          ], d),
        ),
        d,
      ),
      h('div', { class: 'v5x-gate-actions' }, [
        h('span', { class: 'v5x-gate-price-whisper' }, proPrice !== null ? [
          h('strong', { text: `¥ ${proPrice} ${proTier?.cycleLabel || '/ 月'}` }, [], d),
          ...(proTier?.monthlyQuota > 0 ? [h('span', { text: ` · 含 ${proQuota} 额度` }, [], d)] : []),
        ] : [h('span', { text: '实时方案请前往商店查看' }, [], d)], d),
        h('div', { class: 'v5x-gate-btn-group' }, [
          h('button', {
            id: 'v5x-gate-btn-single',
            type: 'button',
            class: 'v5x-gate-btn-quiet',
            text: '继续使用单 Agent 模式',
            on: { click: () => onContinueSingleAgent?.() },
          }, [], d),
          h('button', {
            id: 'v5x-gate-btn-upgrade',
            type: 'button',
            class: 'v5x-gate-btn-upgrade',
            text: proTier ? `升级至${proTier.name.split(' · ')[0]} →` : '查看升级方案 →',
            on: {
              click: () => {
                const tid = proTier?.id || null
                const detail = { highlightTierId: tid, featureKey: 'collaborationModes' }
                if (typeof onUpgradeToPro === 'function') {
                  onUpgradeToPro(tid, detail)
                } else {
                  dispatchWindowEvent('xuzhang:open-plans', detail, getWin())
                }
              },
            },
          }, [], d),
        ], d),
      ], d),
    ], d)

    const desk = h('div', { class: 'v5x-gate-desk' }, [sheet], d)
    hostEl.appendChild(desk)
    return desk
  }

  return {
    render,
    isSwarmEntitled,
    decorateSwarmTabLock,
  }
}
