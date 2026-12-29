// Minimal single-line breathing ticker and entitlement-driven collaboration mode pill renderers.

import * as DefaultCommerceKit from '../commerce-kit.js'
import {
  MAX_TICKER_PREVIEW_CHARS,
  makeEl,
  makeSvgIcon,
  truncateChars,
} from './constants-and-labels.js'

function buildTickerPreviewText(model) {
  if (model.latestPost) {
    const p = model.latestPost
    const toPart = p.toLabels.length > 0 ? ` → @${p.toLabels[0]}` : ''
    const raw = `${p.fromLabel}${toPart}：${p.summary}`
    return truncateChars(raw, MAX_TICKER_PREVIEW_CHARS)
  }
  if (model.nonWarnActivitySteps && model.nonWarnActivitySteps.length > 0) {
    const latestAct = model.nonWarnActivitySteps[model.nonWarnActivitySteps.length - 1]
    if (latestAct?.label) {
      return truncateChars(latestAct.label, MAX_TICKER_PREVIEW_CHARS)
    }
  }
  return truncateChars(model.goalTitle, MAX_TICKER_PREVIEW_CHARS)
}

export function renderTeamBoardTicker(
  containerEl,
  model,
  { isDrawerOpen = false, onToggleDrawer } = {},
) {
  if (!containerEl) return false
  if (!model || !model.isVisible) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return false
  }

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const pill = makeEl(
    'button',
    `tb-ticker-pill${model.active ? ' is-active' : ' is-settled'}${
      model.mode === 'swarm' ? ' is-swarm' : ' is-teamwork'
    }${isDrawerOpen ? ' is-open' : ''}`,
  )
  pill.type = 'button'
  pill.id = 'btn-team-board-ticker'
  pill.setAttribute('aria-expanded', String(Boolean(isDrawerOpen)))
  pill.setAttribute('aria-controls', 'team-board-drawer')
  pill.title = isDrawerOpen ? '收起实时协同看板' : '展开实时协同看板，查看专才之间的完整交流动态'

  const dot = makeEl('span', `tb-pulse-dot${model.active ? ' is-pulsing' : ' is-done'}`)
  dot.setAttribute('aria-hidden', 'true')

  const statusHead =
    model.mode === 'swarm'
      ? model.active
        ? '专家团作战中'
        : '专家团已同步'
      : model.active
        ? '协同推进中'
        : '协同动态'

  const onlineSuffix =
    model.onlineCount > 0 && model.active
      ? ` · ${model.onlineCount} 位在线`
      : model.totalCount > 0 && !model.active
        ? ` · ${model.doneCount || model.totalCount} 位已参与`
        : ''

  const leadEl = makeEl('span', 'tb-ticker-lead', `${statusHead}${onlineSuffix}`)
  const sepEl = makeEl('span', 'tb-ticker-sep', '·')
  sepEl.setAttribute('aria-hidden', 'true')
  const previewEl = makeEl('span', 'tb-ticker-preview', buildTickerPreviewText(model))

  const countText = model.posts.length > 0 ? `看板 (${model.posts.length})` : '看板'
  const ctaEl = makeEl('span', 'tb-ticker-cta', isDrawerOpen ? '收起' : countText)
  ctaEl.appendChild(
    makeSvgIcon(isDrawerOpen ? 'M6 12l4-4 4 4' : 'M8 5l5 5-5 5', 'tb-ticker-chevron'),
  )

  pill.append(dot, leadEl, sepEl, previewEl, ctaEl)
  pill.addEventListener('click', () => {
    onToggleDrawer?.()
  })

  containerEl.appendChild(pill)
  return true
}

function resolveSwarmEntitlementDecision(state, commerceKit) {
  const kit = commerceKit || DefaultCommerceKit
  const isKitInstance = Boolean(kit && typeof kit.getState === 'function')
  if (kit && typeof kit.getEntitlementDecision === 'function') {
    const decision = isKitInstance
      ? kit.getEntitlementDecision('collaborationModes', { requestedValue: 'swarm' })
      : kit.getEntitlementDecision(state, 'collaborationModes', { requestedValue: 'swarm' })
    if (decision && typeof decision === 'object') {
      return decision
    }
  }
  if (kit && typeof kit.hasEntitlement === 'function') {
    const allowed = Boolean(
      isKitInstance
        ? kit.hasEntitlement('collaborationModes', 'swarm')
        : kit.hasEntitlement(state, 'collaborationModes', 'swarm'),
    )
    return {
      allowed,
      key: 'collaborationModes',
      requestedValue: 'swarm',
      requiredPlanId: null,
      requiredPlanName: null,
    }
  }
  // Fail-closed when entitlements engine is unavailable or hasn't hydrated yet
  const values = state?.entitlements?.values || state?.me?.entitlements?.values
  const modes = values?.collaborationModes
  const allowed = Array.isArray(modes) && modes.includes('swarm')
  const upgradeTarget =
    state?.entitlements?.upgradePathByFeature?.collaborationModes ||
    state?.me?.entitlements?.upgradePathByFeature?.collaborationModes ||
    null
  return {
    allowed,
    key: 'collaborationModes',
    requestedValue: 'swarm',
    requiredPlanId: upgradeTarget?.planId || null,
    requiredPlanName: upgradeTarget?.planName || null,
  }
}

export function renderCollaborationModePill(
  containerEl,
  {
    state = null,
    commerceKit = null,
    selectedMode = 'teamwork',
    disabled = false,
    visible = true,
    openBillingModal = null,
    onChangeMode,
    onEntitlementBlocked,
  } = {},
) {
  if (!containerEl) return { selectedMode: 'teamwork', swarmAllowed: false, decision: null }

  if (!visible) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return { selectedMode: 'teamwork', swarmAllowed: false, decision: null }
  }

  const decision = resolveSwarmEntitlementDecision(state, commerceKit)
  const swarmAllowed = Boolean(decision?.allowed)
  const effectiveMode = selectedMode === 'swarm' && swarmAllowed ? 'swarm' : 'teamwork'

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const group = makeEl('div', 'tb-mode-pill')
  group.id = 'composer-collab-mode-pill'
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', '协作模式选择')

  const teamworkBtn = makeEl(
    'button',
    `tb-mode-option${effectiveMode === 'teamwork' ? ' is-selected' : ''}`,
    '标准协同',
  )
  teamworkBtn.type = 'button'
  teamworkBtn.id = 'btn-collab-mode-teamwork'
  teamworkBtn.dataset.mode = 'teamwork'
  teamworkBtn.setAttribute('role', 'radio')
  teamworkBtn.setAttribute('aria-checked', String(effectiveMode === 'teamwork'))
  teamworkBtn.disabled = Boolean(disabled)
  teamworkBtn.title = '标准协同：快速响应 + 轻量化子专才并行'
  teamworkBtn.addEventListener('click', () => {
    if (disabled) return
    onChangeMode?.('teamwork')
  })

  const swarmBtn = makeEl(
    'button',
    `tb-mode-option is-swarm-opt${effectiveMode === 'swarm' ? ' is-selected' : ''}${
      !swarmAllowed ? ' is-locked' : ''
    }`,
  )
  swarmBtn.type = 'button'
  swarmBtn.id = 'btn-collab-mode-swarm'
  swarmBtn.dataset.mode = 'swarm'
  swarmBtn.dataset.locked = String(!swarmAllowed)
  swarmBtn.setAttribute('role', 'radio')
  swarmBtn.setAttribute('aria-checked', String(effectiveMode === 'swarm'))
  swarmBtn.disabled = Boolean(disabled)

  const swarmLabel = makeEl('span', 'tb-mode-option-label', '专家团作战')
  swarmBtn.appendChild(swarmLabel)
  if (!swarmAllowed) {
    const lockBadge = makeEl('span', 'tb-mode-lock', '🔒')
    lockBadge.setAttribute('aria-hidden', 'true')
    swarmBtn.appendChild(lockBadge)
    swarmBtn.title = decision?.requiredPlanName
      ? `升级至「${decision.requiredPlanName}」即可解锁专家团作战与实时交流看板`
      : '当前套餐暂未解锁专家团作战，点击查看升级方案'
  } else {
    swarmBtn.title = '专家团作战：多专才实时对话、交叉复核与看板直播'
  }

  swarmBtn.addEventListener('click', () => {
    if (disabled) return
    const kit = commerceKit || DefaultCommerceKit
    if (kit && typeof kit.requireEntitlement === 'function') {
      const handlers = {
        onAllowed: () => {
          onChangeMode?.('swarm')
        },
        onBlocked: (blockedDecision, unlockContext) => {
          onEntitlementBlocked?.(blockedDecision || decision, unlockContext || null)
        },
        ...(typeof openBillingModal === 'function' ? { openBillingModal } : {}),
      }
      if (typeof kit.getState === 'function') {
        kit.requireEntitlement('collaborationModes', { requestedValue: 'swarm' }, handlers)
      } else {
        kit.requireEntitlement(state, 'collaborationModes', { requestedValue: 'swarm' }, handlers)
      }
      return
    }
    if (swarmAllowed) {
      onChangeMode?.('swarm')
    } else {
      onEntitlementBlocked?.(decision, null)
    }
  })

  group.append(teamworkBtn, swarmBtn)
  containerEl.appendChild(group)
  return { selectedMode: effectiveMode, swarmAllowed, decision }
}
