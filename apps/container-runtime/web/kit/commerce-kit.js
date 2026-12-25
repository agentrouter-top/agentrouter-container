// Reusable, Recipe-Agnostic Commerce & Entitlement Kit.
// Pure Headless Selectors + Reactive Controller + Mountable UI Adapters + Optional Custom Elements.
// Driven 100% by server/Store capabilities (`definition.primitives`, `pricingPolicy`, `spacePolicy`)
// and live billing/session payloads — zero vertical copy, zero hardcoded plan prices, zero framework lock-in.

import {
  formatCompactTokens,
  formatYuan,
  formatYuanShort,
} from '../modules/state.js'

const OPAQUE_ID_RE = /^[a-z]{2,6}_[a-f0-9]{10,}$/i

const registeredAdapters = {
  renderBillingModal: null,
  renderQuotaBanner: null,
  renderQuotaDrawerSection: null,
  renderAccountSection: null,
  renderProjectSwitcher: null,
  renderCreditsModalContent: null,
  renderVaultContent: null,
  deriveTeamState: null,
  renderLiveTeamBar: null,
  renderLiveOpsFeed: null,
  renderCoordinatorReceiptCard: null,
}

export function registerCommerceAdapters(adapters = {}) {
  if (!adapters || typeof adapters !== 'object') return getRegisteredCommerceAdapters()
  for (const key of Object.keys(registeredAdapters)) {
    if (typeof adapters[key] === 'function') {
      registeredAdapters[key] = adapters[key]
    }
  }
  return getRegisteredCommerceAdapters()
}

export function getRegisteredCommerceAdapters() {
  return { ...registeredAdapters }
}

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

function findPrimitive(definition, primitiveId) {
  const list = Array.isArray(definition?.primitives) ? definition.primitives : []
  return list.find((p) => p && p.id === primitiveId) || null
}

function isZeroCostPricing(definition, billingEnabled) {
  if (!billingEnabled) return true
  const pp = definition?.pricingPolicy
  if (!pp) return false
  if (pp.billingMode === 'payg') return false
  if (pp.holdOnApprovalGate) return false
  const fees = pp.outcomeFees
  if (fees) {
    if (
      Number(fees.initialDraftCredits || 0) > 0 ||
      Number(fees.revisionRequestCredits || 0) > 0 ||
      Number(fees.analysisCredits || 0) > 0 ||
      Number(fees.finalAcceptanceCredits || 0) > 0
    ) {
      return false
    }
  }
  const tiers = Array.isArray(pp.tiers) ? pp.tiers : []
  if (tiers.some((t) => Number(t?.credits || 0) > 0)) {
    return false
  }
  return Boolean(fees || tiers.length > 0)
}

export function isOpaqueAccountId(value) {
  return OPAQUE_ID_RE.test(String(value || ''))
}

export function formatFriendlyMemberName(member, fallbackLabel = '团队成员') {
  if (member?.displayName) return String(member.displayName)
  const id = String(member?.subject || '')
  if (!isOpaqueAccountId(id)) return id || fallbackLabel
  return id.startsWith('gst_') ? '体验成员' : fallbackLabel
}

export function formatDiscreetAccountHandle(id) {
  const raw = String(id || '')
  if (!raw) return ''
  return isOpaqueAccountId(raw) ? `账号尾号 ${raw.slice(-4)}` : raw
}

export function normalizeQuotaKind(usage) {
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

export function resolveUsagePercent(usage) {
  const candidate = Number(usage?.usagePercent ?? usage?.percentUsed ?? usage?.usedPercent)
  if (!Number.isFinite(candidate)) return 0
  return Math.max(0, Math.min(100, Math.round(candidate)))
}

export function getMonthlyPassRemainingPercent(usage) {
  const total = Number(usage?.monthlyPassTokensTotal || 0)
  const used = Number(usage?.monthlyPassTokensUsed || 0)
  if (total <= 0) return 0
  const rem = Math.max(0, total - used)
  return Math.max(0, Math.min(100, Math.round((rem / total) * 100)))
}

/**
 * Pure capability resolver driven 100% by server/Store manifest & live billing payloads.
 * Cleanly disables billing/compute chrome when `billing_credits` / `model_compute` are disabled.
 */
export function resolveCommerceCapabilities(definition = null, { billing = null, me = null } = {}) {
  const billingPrim = findPrimitive(definition, 'billing_credits')
  const computePrim = findPrimitive(definition, 'model_compute')
  const frontdoorPrim = findPrimitive(definition, 'frontdoor')
  const storagePrim = findPrimitive(definition, 'sandbox_storage')

  const billingEnabled = billingPrim ? billingPrim.enabled !== false : true
  const modelComputeEnabled = computePrim ? computePrim.enabled === true : false
  const frontdoorEnabled = frontdoorPrim ? frontdoorPrim.enabled !== false : true
  const allowSelfSignup = frontdoorPrim?.config?.allowSelfSignup !== false
  const vaultEnabled = Boolean(
    storagePrim?.config?.vaultEnabled ||
      definition?.vaultSchema ||
      definition?.intake?.vaultMount?.enabled,
  )
  const sharedSpaceEnabled = definition?.spacePolicy?.sharedSpaceEnabled !== false
  const storefrontEnabled = definition?.canvasPolicy?.storefrontEnabled !== false
  const intakeSignalsEnabled = Boolean(definition?.eventCatalog?.intakeEnabled)
  const isOperatorShared = definition?.spacePolicy?.workspaceAccess === 'operator_shared'

  const rawBillingMode = billing?.billingMode || definition?.pricingPolicy?.billingMode || null
  const isPayg = billingEnabled && rawBillingMode === 'payg'
  const isZeroCost = !billingEnabled || (isZeroCostPricing(definition, billingEnabled) && !isPayg)
  const billingMode = !billingEnabled
    ? 'disabled'
    : isPayg
      ? 'payg'
      : isZeroCost
        ? 'zero_cost'
        : rawBillingMode || 'outcome_hybrid'

  const creditsPerYuan = Number(
    billing?.creditsPerYuan || definition?.pricingPolicy?.creditsPerYuan || 100,
  ) || 100
  const currency = String(definition?.pricingPolicy?.currency || 'CNY')

  const plans = Array.isArray(billing?.monthlyPlans)
    ? billing.monthlyPlans
    : Array.isArray(definition?.pricingPolicy?.monthlyPlans)
      ? definition.pricingPolicy.monthlyPlans
      : []
  const allowOrganizationBilling =
    billingEnabled && definition?.pricingPolicy?.allowOrganizationBilling !== false
  const topupCfg = billing?.topupConfig || {}
  const allowSimulatedTopUp = Boolean(
    billingEnabled && (topupCfg.allowDevSimulatedPayment || topupCfg.allowDevSelfTopup),
  )
  const epayEnabled = Boolean(billingEnabled && topupCfg.epayEnabled)

  return {
    billingEnabled,
    modelComputeEnabled,
    frontdoorEnabled,
    allowSelfSignup,
    vaultEnabled,
    sharedSpaceEnabled,
    storefrontEnabled,
    intakeSignalsEnabled,
    isOperatorShared,
    billingMode,
    isZeroCost,
    isPayg,
    creditsPerYuan,
    currency,
    hasMonthlyPlans: billingEnabled && plans.length > 0,
    allowOrganizationBilling,
    allowSimulatedTopUp,
    epayEnabled,
    authMode: me?.authMode || 'local_account',
    showBillingChrome: billingEnabled,
    showPlansTab: billingEnabled,
    showTeamBillingTab: allowOrganizationBilling,
    showPricingTab: billingEnabled,
    showQuotaBanner: billingEnabled,
    showQuotaMeter: billingEnabled,
    showAccountWalletRow: billingEnabled,
    showTopUpActions: allowSimulatedTopUp || epayEnabled,
    showComputeTelemetry: billingEnabled || modelComputeEnabled,
  }
}

export function selectBillingTabs(capabilities) {
  const caps = capabilities || resolveCommerceCapabilities()
  if (!caps.billingEnabled) return []
  const tabs = [{ id: 'wallet', label: '余额与月卡' }]
  if (caps.showTeamBillingTab) {
    tabs.push({ id: 'team', label: '企业团队与限额' })
  }
  if (caps.showPricingTab) {
    tabs.push({ id: 'pricing', label: '透明计费说明' })
  }
  return tabs
}

/**
 * Pure headless formatter for monthly / recurring plan cards from server catalog.
 */
export function formatPlanCards({
  plans = [],
  activeSubscription = null,
  creditsPerYuan = 100,
  canManageActive = true,
  allowSimulated = false,
  currency = 'CNY',
  periodLabel = '月',
} = {}) {
  if (!Array.isArray(plans) || plans.length === 0) return []
  const cpy = Number(creditsPerYuan || 100) || 100

  return plans
    .filter((p) => p && p.id)
    .map((plan) => {
      const isCurrent = Boolean(activeSubscription && activeSubscription.planId === plan.id)
      const priceCredits = Number(plan.priceCredits || 0)
      const monthlyTokens = Number(plan.monthlyTokens || 0)
      const priceShort = formatYuanShort(priceCredits, cpy)
      const priceFormatted = `${priceShort} / ${periodLabel}`
      const quotaLabel = `含 ${formatCompactTokens(monthlyTokens)} 计费算力`
      const ctaLabel = !canManageActive
        ? '仅企业管理员可开通'
        : isCurrent
          ? allowSimulated
            ? '一键续费叠加（模拟支付）'
            : '余额续费叠加'
          : allowSimulated
            ? '一键开通（体验模拟）'
            : '余额立即开通'

      return {
        id: String(plan.id),
        label: String(plan.label || plan.id),
        summary: String(plan.summary || ''),
        currency,
        priceCredits,
        priceShort,
        priceFormatted,
        billingPeriodLabel: periodLabel,
        monthlyTokens,
        quotaLabel,
        waiveOutcomeFee: Boolean(plan.waiveOutcomeFee),
        allowImmediateUpload: Boolean(plan.allowImmediateUpload),
        isCurrent,
        disabled: !canManageActive,
        ctaLabel,
        ctaVariant: isCurrent ? 'secondary' : 'primary',
      }
    })
}

/**
 * Pure headless entitlement & access gate selector across paid external apps,
 * free internal apps, operator-shared spaces, and invited pilot guests.
 */
export function selectEntitlementGateState({
  definition = null,
  me = null,
  project = null,
  billing = null,
  usageSummary = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing, me })
  const authenticated = Boolean(me?.authenticated)
  const isGuest = Boolean(me?.isGuest)
  const isOperator = Boolean(me?.isOperator)
  const isExplicitOperator = Boolean(me?.isExplicitOperator)
  const isManualRelease = Boolean(
    project?.deliveryReleaseMode === 'manual_release' ||
      (!project && me?.deliveryReleaseMode === 'manual_release'),
  )
  const isClosedProject = Boolean(
    project && (project.purgedAt || project.status === 'completed' || project.status === 'cancelled'),
  )
  const uploadLocked = Boolean(project && project.workflowMode === 'consult' && !project.uploadUnlocked)
  const effectiveUsage = usageSummary || project?.usageSummary || null
  const quotaKind = caps.billingEnabled && !isManualRelease ? normalizeQuotaKind(effectiveUsage) : 'none'
  const quotaStatus =
    caps.billingEnabled && !isManualRelease
      ? String(effectiveUsage?.quotaStatus || 'normal')
      : 'disabled'
  const usagePercent = caps.billingEnabled && effectiveUsage ? resolveUsagePercent(effectiveUsage) : 0

  const aiAccess = me?.aiAccess || null
  const aiAccessAllowed = aiAccess ? aiAccess.allowed !== false : true
  const isInvitedGuest = Boolean(
    authenticated &&
      isGuest &&
      aiAccessAllowed &&
      (aiAccess?.source === 'invite' || isManualRelease || Boolean(aiAccess?.inviteCode)),
  )
  const canBindAccount = Boolean(
    !caps.isOperatorShared && caps.authMode === 'local_account' && (!authenticated || isGuest),
  )

  const base = {
    capabilities: caps,
    authenticated,
    isGuest,
    isOperator,
    isExplicitOperator,
    isInvitedGuest,
    isManualRelease,
    isClosedProject,
    canDownloadAssets: !project?.purgedAt,
    canOpenBilling: caps.billingEnabled,
    canBindAccount,
    showBillingChrome: caps.showBillingChrome,
    showQuotaBanner: false,
    showQuotaMeter: Boolean(caps.showQuotaMeter && project && effectiveUsage),
    quotaStatus,
    quotaKind,
    quotaBlocked: false,
    usagePercent,
    requiresInvite: false,
    ctaAction: null,
    ctaTab: null,
    tone: 'normal',
    reasonCode: null,
    title: '',
    message: '',
    ctaLabel: '',
  }

  // 1. Operator-shared workspace access gate
  if (caps.isOperatorShared && (!authenticated || isGuest || !isOperator)) {
    const reasonCode = isGuest
      ? 'operator_guest_forbidden'
      : authenticated
        ? 'operator_unauthorized'
        : 'operator_login_required'
    return {
      ...base,
      gateKind: 'operator_auth_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaMeter: false,
      ctaAction: 'operator_login',
      tone: 'warn',
      reasonCode,
      title: authenticated && !isGuest ? '当前账号未授权访问' : '请登录已授权账号',
      message: isGuest
        ? '访客会话无权访问共享工作空间，请切换已授权账号登录。'
        : authenticated
          ? '当前账号不在授权名单中，请退出并切换已授权账号。'
          : '请使用已授权账号登录后继续查看与操作。',
      ctaLabel: '登录授权账号',
    }
  }

  // 2. OIDC sign-in gate
  if (!authenticated && caps.authMode === 'oidc') {
    return {
      ...base,
      gateKind: 'oidc_auth_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaMeter: false,
      ctaAction: 'oidc_login',
      tone: 'warn',
      reasonCode: 'oidc_required',
      title: '请先完成统一身份认证',
      message: '当前空间启用了统一身份认证，登录后即可继续使用。',
      ctaLabel: '前往统一登录',
    }
  }

  // 3. Invite / AI access gate (e.g., pilot guest before redeeming invite code)
  if (!aiAccessAllowed) {
    return {
      ...base,
      gateKind: 'invite_required',
      allowed: false,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      requiresInvite: true,
      ctaAction: 'redeem_invite',
      tone: 'warn',
      reasonCode: aiAccess?.reason || 'AI_ACCESS_REQUIRES_INVITE',
      title: '需要授权或邀请码解锁',
      message: isGuest
        ? '当前工作空间仅向已登录授权账号或受邀用户开放协作，请先登录账号或输入邀请码。'
        : '当前账号尚未开通协作权限，请输入邀请码或完成账户充值后继续使用。',
      ctaLabel: '输入邀请码解锁',
    }
  }

  // 4. Closed project state
  if (isClosedProject) {
    return {
      ...base,
      gateKind: 'project_closed',
      allowed: true,
      canSendMessage: false,
      canUploadFiles: false,
      canRunAi: false,
      showQuotaBanner: false,
      tone: 'normal',
      reasonCode: project?.purgedAt ? 'project_purged' : `project_${project?.status || 'closed'}`,
    }
  }

  // 5. Billing / Quota gates (ONLY when billing_credits is enabled and NOT manual_release)
  if (caps.billingEnabled && !isManualRelease && effectiveUsage) {
    if (quotaKind === 'blocked') {
      if (quotaStatus === 'blocked_member_limit') {
        return {
          ...base,
          gateKind: 'quota_blocked_member_limit',
          allowed: false,
          canSendMessage: false,
          canUploadFiles: !uploadLocked,
          canRunAi: false,
          quotaBlocked: true,
          showQuotaBanner: true,
          ctaAction: 'open_billing_team',
          ctaTab: 'team',
          tone: 'blocked',
          reasonCode: 'member_monthly_limit_reached',
          title: '个人月限额已达上限',
          message:
            effectiveUsage.blockReason ||
            '您本月的个人可用算力已达企业管理员设置的上限，已暂停自动处理（不影响团队其他成员）。成稿下载、预览与导出始终畅通。',
          ctaLabel: '查看团队限额',
        }
      }
      if (quotaStatus === 'blocked_insufficient_credits') {
        return {
          ...base,
          gateKind: 'quota_blocked_insufficient_credits',
          allowed: false,
          canSendMessage: false,
          canUploadFiles: !uploadLocked,
          canRunAi: false,
          quotaBlocked: true,
          showQuotaBanner: true,
          ctaAction: 'open_billing_wallet',
          ctaTab: 'wallet',
          tone: 'blocked',
          reasonCode: 'insufficient_credits',
          title: '余额不足请充值',
          message:
            effectiveUsage.blockReason ||
            '当前账户余额不足已暂停自动处理，充值或开通月卡后立即自动恢复；成稿下载、预览与验收不受影响。',
          ctaLabel: '前往充值 / 开月卡',
        }
      }
      return {
        ...base,
        gateKind: 'quota_blocked_hard_cap',
        allowed: false,
        canSendMessage: false,
        canUploadFiles: !uploadLocked,
        canRunAi: false,
        quotaBlocked: true,
        showQuotaBanner: true,
        ctaAction: 'open_usage_details',
        tone: 'blocked',
        reasonCode: 'project_quota_hard_cap',
        title: '本项目算力额度已用完',
        message:
          effectiveUsage.blockReason ||
          '已暂停自动处理，您仍可随时查看历史记录并下载已生成的成果文件。',
        ctaLabel: '查看用量明细',
      }
    }

    if (quotaKind === 'warning') {
      const payerPrefix =
        effectiveUsage.payerType === 'organization' && effectiveUsage.payerName
          ? `企业统一账户 · ${effectiveUsage.payerName} · `
          : ''
      const modeHint =
        effectiveUsage.overageMode === 'metered_overage'
          ? `${payerPrefix}超出后将自动切换按量计费（每 ${formatCompactTokens(effectiveUsage.overageUnitTokens)} 算力 ${formatYuan(effectiveUsage.overageCreditsPerUnit, caps.creditsPerYuan)}）；成稿下载与验收始终畅通。`
          : '用完后将暂停自动处理，已生成成稿下载与验收始终畅通。'
      return {
        ...base,
        gateKind: 'quota_warning',
        allowed: true,
        canSendMessage: true,
        canUploadFiles: !uploadLocked,
        canRunAi: true,
        showQuotaBanner: true,
        ctaAction: 'open_usage_details',
        tone: 'warning',
        reasonCode: 'quota_warning',
        title: `项目包含算力已用 ${usagePercent}%`,
        message: modeHint,
        ctaLabel: '查看用量明细',
      }
    }
  }

  return {
    ...base,
    gateKind: 'open',
    allowed: true,
    canSendMessage: true,
    canUploadFiles: !uploadLocked,
    canRunAi: true,
  }
}

/**
 * Pure headless selector driving Quota Banner & Studio Drawer Quota Meter.
 */
export function selectQuotaSurfaceState({
  project = null,
  usageSummary = null,
  definition = null,
  billing = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing })
  const isClosed = Boolean(
    project && (project.purgedAt || project.status === 'completed' || project.status === 'cancelled'),
  )
  const isManualRelease = Boolean(project && project.deliveryReleaseMode === 'manual_release')

  if (!caps.billingEnabled || !project || !usageSummary) {
    return {
      capabilities: caps,
      banner: { visible: false, kind: 'normal', title: '', message: '', ctaLabel: '', ctaAction: null, ctaTab: null },
      meter: { visible: false },
    }
  }

  const gate = selectEntitlementGateState({
    definition,
    project,
    billing,
    usageSummary,
    capabilities: caps,
  })

  const bannerVisible =
    !isClosed && !isManualRelease && gate.showQuotaBanner && (gate.tone === 'warning' || gate.tone === 'blocked')

  const hasPass = Number(usageSummary.monthlyPassTokensTotal || 0) > 0
  const hasMetrics =
    Number(usageSummary.effectiveIncludedTokens || 0) > 0 ||
    Number(usageSummary.billableTokens || 0) > 0 ||
    hasPass ||
    usageSummary.billingMode === 'payg' ||
    usageSummary.quotaStatus !== 'normal'

  return {
    capabilities: caps,
    banner: {
      visible: bannerVisible,
      kind: bannerVisible ? gate.tone : 'normal',
      quotaStatus: usageSummary.quotaStatus || 'normal',
      title: gate.title,
      message: gate.message,
      ctaLabel: gate.ctaLabel,
      ctaAction: gate.ctaAction,
      ctaTab: gate.ctaTab,
    },
    meter: {
      visible: Boolean(hasMetrics),
      kind: normalizeQuotaKind(usageSummary),
      usagePercent: resolveUsagePercent(usageSummary),
      passRemainingPercent: getMonthlyPassRemainingPercent(usageSummary),
      creditsPerYuan: caps.creditsPerYuan,
      isZeroCost: caps.isZeroCost,
    },
  }
}

/**
 * Pure headless selector for Account Pill & Account Identity Summary.
 */
export function selectAccountSummary({
  me = null,
  definition = null,
  billing = null,
  credits = null,
  projects = [],
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition, { billing, me })
  const authenticated = Boolean(me?.authenticated)
  const isGuest = Boolean(me?.isGuest)
  const isUnauthorizedOperator = Boolean(caps.isOperatorShared && authenticated && !isGuest && !me?.isOperator)
  const hasGuestProjects = Boolean(!caps.isOperatorShared && isGuest && (projects?.length || 0) > 0)
  const activeAccount = billing?.activeAccount || null
  const cpy = Number(billing?.creditsPerYuan || credits?.account?.creditsPerYuan || caps.creditsPerYuan) || 100
  const balanceCredits = activeAccount
    ? Number(activeAccount.balanceCredits || 0)
    : Number(credits?.account?.balanceCredits || 0)
  const activeSub = activeAccount?.activeSubscription || null
  const hasActivePass = Boolean(activeSub && Number(activeSub.monthlyTokensRemaining || 0) > 0)

  let pillPrefix = ''
  let pillSuffix = ''
  let pillText = ''

  if (!authenticated) {
    pillText = caps.isOperatorShared ? '操作员登录' : '登录 / 账户'
  } else if (!caps.billingEnabled) {
    pillText = isGuest
      ? caps.isOperatorShared
        ? '受限访客'
        : '体验账户'
      : me?.name || me?.subject || '已登录账号'
  } else if (activeAccount) {
    const yuan = formatYuanShort(activeAccount.balanceCredits, cpy)
    if (activeAccount.type === 'organization') {
      const name = String(activeAccount.name || '')
      const shortOrg = name.length > 6 ? `${name.slice(0, 6)}…` : name
      pillPrefix = `企业·${shortOrg}`
      pillSuffix = hasActivePass ? '月卡' : yuan
    } else {
      pillPrefix = isGuest ? '体验账户' : me?.name || '账户'
      pillSuffix = hasActivePass ? '月卡' : yuan
    }
    pillText = `${pillPrefix} · ${pillSuffix}`
  } else if (caps.isZeroCost) {
    pillText = isGuest ? '体验账户' : me?.name || '我的账户'
  } else if (credits?.account) {
    pillPrefix = isGuest ? '体验账户' : me?.name || '账户'
    pillSuffix = formatYuanShort(credits.account.balanceCredits, cpy)
    pillText = `${pillPrefix} · ${pillSuffix}`
  } else {
    pillText = isGuest ? '体验账户' : me?.name || '我的账户'
  }

  return {
    capabilities: caps,
    authenticated,
    isGuest,
    isUnauthorizedOperator,
    hasGuestProjects,
    authMode: caps.authMode,
    showWalletRow: Boolean(caps.showAccountWalletRow && authenticated && (activeAccount || credits?.account)),
    balanceCredits,
    balanceFormatted: formatYuan(balanceCredits, cpy),
    creditsPerYuan: cpy,
    activeAccount,
    hasActivePass,
    activePassLabel: hasActivePass ? activeSub.planLabel : null,
    pillPrefix,
    pillSuffix,
    pillText,
  }
}

/**
 * Pure headless selector for Team / Organization Billing Seats & Member Caps.
 */
export function selectTeamSeatsSummary({
  billing = null,
  orgUsage = null,
  selectedOrgId = null,
  capabilities = null,
} = {}) {
  const caps = capabilities || resolveCommerceCapabilities(null, { billing })
  const accounts = Array.isArray(billing?.accounts) ? billing.accounts : []
  const organizations = accounts.filter((a) => a && a.type === 'organization')
  const activeAccountId = billing?.activeAccount?.id || null

  if (!caps.billingEnabled || organizations.length === 0) {
    return {
      enabled: caps.showTeamBillingTab,
      organizations: [],
      currentOrg: null,
      isAdmin: false,
      isCurrentActive: false,
      members: [],
      canCreateOrg: caps.showTeamBillingTab,
    }
  }

  const currentOrg =
    organizations.find((o) => o.id === selectedOrgId) ||
    organizations.find((o) => o.id === activeAccountId) ||
    organizations[0]
  const isAdmin = currentOrg.role === 'owner' || currentOrg.role === 'admin'
  const isCurrentActive = currentOrg.id === activeAccountId
  const rawMembers = Array.isArray(orgUsage?.members) ? orgUsage.members : []

  const members = rawMembers.map((m) => {
    const hasCap = m.monthlyTokenLimit !== null && m.monthlyTokenLimit !== undefined
    const used = Number(m.monthlyTokensUsed || 0)
    const cap = hasCap ? Number(m.monthlyTokenLimit) : null
    const capReached = Boolean(hasCap && cap !== null && used >= cap)
    const percentUsed = hasCap && cap && cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0
    return {
      ...m,
      friendlyName: formatFriendlyMemberName(m),
      discreetHandle: formatDiscreetAccountHandle(m.subject),
      hasCap,
      usedTokens: used,
      limitTokens: cap,
      capReached,
      percentUsed,
      mode: hasCap ? 'capped' : 'shared',
    }
  })

  return {
    enabled: caps.showTeamBillingTab,
    organizations,
    currentOrg,
    isAdmin,
    isCurrentActive,
    members,
    canCreateOrg: caps.showTeamBillingTab,
  }
}

/**
 * Pure headless selector for Team Ops telemetry & subagent stream tier policy.
 */
export function selectTeamTelemetryPolicy({ definition = null, capabilities = null } = {}) {
  const caps = capabilities || resolveCommerceCapabilities(definition)
  const cliStreamProfile = definition?.agentProfile?.cliStreamProfile || null
  const tier = cliStreamProfile?.tier ?? 'L1'
  const allowSubagentTree =
    (tier === 'L2' || tier === 'L3') && cliStreamProfile?.includeSubagentTree !== false
  const showNodeTokenMetrics = cliStreamProfile?.showTokens !== false
  return {
    tier,
    allowSubagentTree,
    showNodeTokenMetrics,
    showComputeTelemetry: caps.showComputeTelemetry,
    coordinatorLabel: definition?.agentProfile?.coordinatorLabel || '专属顾问',
    qaLoopEnabled: Boolean(definition?.agentProfile?.qaLoopEnabled),
  }
}

/**
 * Built-in safe DOM renderer for a standalone plan card grid (no innerHTML).
 */
export function renderCommercePlanGrid(
  containerEl,
  planCards = [],
  { onSelectPlan = null } = {},
) {
  if (!containerEl) return
  containerEl.replaceChildren()
  if (!Array.isArray(planCards) || planCards.length === 0) return

  const grid = makeEl('div', 'billing-plan-grid')
  for (const plan of planCards) {
    const card = makeEl('article', `billing-plan-card${plan.isCurrent ? ' is-current' : ''}`)
    const top = makeEl('div', 'billing-plan-top')
    const titleEl = makeEl('div', 'billing-plan-title', plan.label)
    if (plan.isCurrent) {
      titleEl.appendChild(makeEl('span', 'billing-plan-current', '使用中'))
    }
    top.append(titleEl, makeEl('div', 'billing-plan-price', plan.priceFormatted))

    const quota = makeEl('div', 'billing-plan-quota', plan.quotaLabel)
    const desc = makeEl('p', 'billing-plan-summary', plan.summary)

    const btn = makeEl(
      'button',
      `btn ${plan.ctaVariant === 'secondary' ? 'btn-secondary' : 'btn-primary'} btn-touch full-width`,
      plan.ctaLabel,
    )
    btn.type = 'button'
    btn.disabled = Boolean(plan.disabled)
    btn.dataset.planId = plan.id
    btn.addEventListener('click', async () => {
      if (btn.disabled) return
      btn.disabled = true
      try {
        await onSelectPlan?.(plan)
      } finally {
        btn.disabled = Boolean(plan.disabled)
      }
    })

    card.append(top, quota, desc, btn)
    grid.appendChild(card)
  }
  containerEl.appendChild(grid)
}

/**
 * Built-in safe DOM renderer for the topbar account / wallet summary pill.
 */
export function renderCommerceTopbarPill(labelEl, summary) {
  if (!labelEl || !summary) return
  labelEl.textContent = ''
  if (summary.pillPrefix && summary.pillSuffix) {
    const preEl = makeEl('span', 'account-pill-prefix', `${summary.pillPrefix} · `)
    const balEl = makeEl('span', 'account-pill-balance', summary.pillSuffix)
    labelEl.append(preEl, balEl)
    return
  }
  labelEl.textContent = summary.pillText || '账户'
}

function renderBuiltInQuotaBanner(bannerEl, surface, { onOpenUsageDetails, onOpenCredits } = {}) {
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

  if (!surface?.banner?.visible) {
    bannerEl.classList.add('hidden')
    bannerEl.dataset.state = 'normal'
    bannerEl.setAttribute('aria-hidden', 'true')
    bannerEl.replaceChildren()
    return
  }

  const { kind, title, message, ctaLabel, ctaAction, ctaTab } = surface.banner
  bannerEl.classList.remove('hidden')
  bannerEl.classList.add(`is-${kind}`)
  bannerEl.dataset.state = kind
  bannerEl.setAttribute('aria-hidden', 'false')

  const inner = makeEl('div', 'quota-banner-inner')
  const text = makeEl('p', 'quota-banner-text')
  text.append(makeEl('span', 'quota-banner-title', title), document.createTextNode(message))
  const action = makeEl('button', 'quota-banner-action', ctaLabel || '查看详情')
  action.type = 'button'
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

/**
 * Create a reusable, framework-free Headless Commerce Kit controller with mountable DOM adapters.
 * Ready for extraction to an external `packages/app-kit` package (Vue/React/Nuxt embeddable).
 */
export function createCommerceKit({
  initialState = {},
  getState: externalGetState = null,
  adapters = {},
  transport = {},
} = {}) {
  let internalState = {
    definition: null,
    me: null,
    billing: null,
    credits: null,
    project: null,
    usageSummary: null,
    orgUsage: null,
    selectedOrgId: null,
    billingModalTab: 'wallet',
    projects: [],
    ...initialState,
  }
  const listeners = new Set()

  function readState() {
    if (typeof externalGetState === 'function') {
      return { ...internalState, ...(externalGetState() || {}) }
    }
    return { ...internalState }
  }

  function notify() {
    const snap = readState()
    const derived = {
      state: snap,
      capabilities: getCapabilities(snap),
      entitlement: getEntitlementState(snap),
    }
    for (const fn of listeners) {
      try {
        fn(derived)
      } catch {
        // isolate subscriber errors
      }
    }
  }

  function setState(patch = {}) {
    if (!patch || typeof patch !== 'object') return readState()
    internalState = { ...internalState, ...patch }
    notify()
    return readState()
  }

  function subscribe(listener) {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
    }
  }

  function getCapabilities(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return resolveCommerceCapabilities(s.definition, { billing: s.billing, me: s.me })
  }

  function getEntitlementState(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectEntitlementGateState({
      definition: s.definition,
      me: s.me,
      project: s.project,
      billing: s.billing,
      usageSummary: s.usageSummary,
      capabilities: overrides.capabilities,
    })
  }

  function getBillingTabs(overrides = {}) {
    return selectBillingTabs(getCapabilities(overrides))
  }

  function getPlanCards(overrides = {}) {
    const s = { ...readState(), ...overrides }
    const caps = getCapabilities(s)
    if (!caps.billingEnabled) return []
    const activeAccount = s.billing?.activeAccount || null
    const isOrg = activeAccount?.type === 'organization'
    const canManageActive =
      overrides.canManageActive !== undefined
        ? Boolean(overrides.canManageActive)
        : !isOrg || activeAccount?.role === 'owner' || activeAccount?.role === 'admin'
    const plans = Array.isArray(overrides.plans)
      ? overrides.plans
      : Array.isArray(s.billing?.monthlyPlans)
        ? s.billing.monthlyPlans
        : Array.isArray(s.definition?.pricingPolicy?.monthlyPlans)
          ? s.definition.pricingPolicy.monthlyPlans
          : []
    return formatPlanCards({
      plans,
      activeSubscription: overrides.activeSubscription ?? activeAccount?.activeSubscription ?? null,
      creditsPerYuan: overrides.creditsPerYuan ?? caps.creditsPerYuan,
      canManageActive,
      allowSimulated: overrides.allowSimulated ?? caps.allowSimulatedTopUp,
      currency: caps.currency,
    })
  }

  function getQuotaState(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectQuotaSurfaceState({
      project: s.project,
      usageSummary: s.usageSummary,
      definition: s.definition,
      billing: s.billing,
    })
  }

  function getAccountSummary(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectAccountSummary({
      me: s.me,
      definition: s.definition,
      billing: s.billing,
      credits: s.credits,
      projects: s.projects,
    })
  }

  function getTeamSummary(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectTeamSeatsSummary({
      billing: s.billing,
      orgUsage: s.orgUsage,
      selectedOrgId: s.selectedOrgId,
      capabilities: getCapabilities(s),
    })
  }

  function getTeamTelemetryPolicy(overrides = {}) {
    const s = { ...readState(), ...overrides }
    return selectTeamTelemetryPolicy({
      definition: s.definition,
      capabilities: getCapabilities(s),
    })
  }

  function resolveAdapter(name) {
    return adapters[name] || registeredAdapters[name] || null
  }

  const actions = {
    selectBillingTab(tabId) {
      const tabs = getBillingTabs()
      const valid = tabs.some((t) => t.id === tabId) ? tabId : tabs[0]?.id || 'wallet'
      setState({ billingModalTab: valid })
      return valid
    },
    async switchPayer(billingAccountId) {
      if (!getCapabilities().billingEnabled) return null
      return transport.switchBillingContext?.(billingAccountId) ?? null
    },
    async subscribePlan(payload) {
      if (!getCapabilities().billingEnabled) return null
      return transport.subscribeMonthlyPlan?.(payload) ?? null
    },
    async topUp(payload) {
      if (!getCapabilities().billingEnabled) return null
      return transport.topUp?.(payload) ?? null
    },
    async createOrganization(payload) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.createOrganization?.(payload) ?? null
    },
    selectOrganization(orgId) {
      setState({ selectedOrgId: orgId || null })
      return orgId || null
    },
    async addMember(orgId, payload) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.addOrganizationMember?.(orgId, payload) ?? null
    },
    async updateMemberLimit(orgId, subject, monthlyTokenLimit) {
      if (!getCapabilities().showTeamBillingTab) return null
      return transport.updateOrganizationMember?.(orgId, subject, { monthlyTokenLimit }) ?? null
    },
    async redeemInvite(code) {
      const res = (await transport.redeemInviteCode?.(code)) ?? null
      if (res?.aiAccess) {
        const cur = readState()
        setState({ me: cur.me ? { ...cur.me, aiAccess: res.aiAccess } : cur.me })
      }
      return res
    },
  }

  const mount = {
    billingModal(opts = {}) {
      const s = readState()
      const caps = getCapabilities(s)
      const tabsEl = opts.tabsEl || null
      const bodyEl = opts.bodyEl || null
      if (!caps.billingEnabled) {
        tabsEl?.replaceChildren()
        bodyEl?.replaceChildren()
        return { visible: false, capabilities: caps }
      }
      const fn = resolveAdapter('renderBillingModal')
      if (fn) {
        fn({
          activeTab: s.billingModalTab || 'wallet',
          billing: s.billing,
          credits: s.credits,
          definition: s.definition,
          selectedOrgId: s.selectedOrgId,
          orgUsage: s.orgUsage,
          ...opts,
        })
      } else if (bodyEl) {
        renderCommercePlanGrid(bodyEl, getPlanCards(s), {
          onSelectPlan: (plan) => opts.onSubscribePlan?.({ planId: plan.id }),
        })
      }
      return { visible: true, capabilities: caps }
    },
    planGrid(containerEl, opts = {}) {
      const cards = getPlanCards(opts)
      renderCommercePlanGrid(containerEl, cards, opts)
      return cards
    },
    quotaBanner(bannerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderQuotaBanner')
      if (fn) {
        fn(bannerEl, {
          project: s.project,
          usageSummary: s.usageSummary,
          definition: s.definition,
          billing: s.billing,
          ...opts,
        })
      } else {
        renderBuiltInQuotaBanner(bannerEl, getQuotaState(s), opts)
      }
      return getQuotaState(s)
    },
    quotaMeter(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderQuotaDrawerSection')
      if (fn) {
        fn(containerEl, {
          project: s.project,
          usageSummary: s.usageSummary,
          definition: s.definition,
          billing: s.billing,
          ...opts,
        })
      } else if (containerEl && !getCapabilities(s).billingEnabled) {
        containerEl.replaceChildren()
      }
      return getQuotaState(s)
    },
    accountDrawer(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderAccountSection')
      if (fn) {
        fn(containerEl, {
          me: s.me,
          definition: s.definition,
          projects: s.projects,
          credits: s.credits,
          billing: s.billing,
          ...opts,
        })
      }
      return getAccountSummary(s)
    },
    projectSwitcher(containerEl, opts = {}) {
      const s = readState()
      const fn = resolveAdapter('renderProjectSwitcher')
      if (fn) {
        fn(containerEl, {
          projects: s.projects,
          me: s.me,
          definition: s.definition,
          ...opts,
        })
      }
    },
    topbarAccountPill(labelEl, overrides = {}) {
      const summary = getAccountSummary(overrides)
      renderCommerceTopbarPill(labelEl, summary)
      return summary
    },
    teamBar(barEl, opts = {}) {
      const fn = resolveAdapter('renderLiveTeamBar')
      return fn ? fn(barEl, opts) : { shouldHide: true }
    },
    teamOpsFeed(feedEl, opts = {}) {
      const fn = resolveAdapter('renderLiveOpsFeed')
      if (fn) fn(feedEl, opts)
    },
  }

  return {
    getState: readState,
    setState,
    subscribe,
    getCapabilities,
    getEntitlementState,
    getBillingTabs,
    getPlanCards,
    getQuotaState,
    getAccountSummary,
    getTeamSummary,
    getTeamTelemetryPolicy,
    actions,
    mount,
    destroy() {
      listeners.clear()
    },
  }
}

/**
 * Optional Custom Element wrappers (`<ar-quota-banner>`, `<ar-billing-modal>`,
 * `<ar-account-panel>`, `<ar-plan-grid>`) for embedding inside external Vue/React/Nuxt/HTML apps.
 * Safe no-op in SSR or Node environments without CustomElementRegistry.
 */
export function defineCommerceElements({
  registry = typeof globalThis !== 'undefined' ? globalThis.customElements : null,
  BaseElement = typeof globalThis !== 'undefined' ? globalThis.HTMLElement : null,
  prefix = 'ar',
} = {}) {
  const cleanPrefix = String(prefix || 'ar').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'ar'
  const tags = {
    quotaBanner: `${cleanPrefix}-quota-banner`,
    billingModal: `${cleanPrefix}-billing-modal`,
    accountPanel: `${cleanPrefix}-account-panel`,
    planGrid: `${cleanPrefix}-plan-grid`,
  }

  if (!registry || typeof registry.define !== 'function' || typeof BaseElement !== 'function') {
    return { supported: false, defined: [], tags }
  }

  const defined = []
  const defineIfMissing = (tagName, ctor) => {
    if (typeof registry.get === 'function' && registry.get(tagName)) {
      return
    }
    registry.define(tagName, ctor)
    defined.push(tagName)
  }

  const emitCustomEvent = (host, name, detail) => {
    if (typeof host.dispatchEvent !== 'function') return
    const EvtCtor = typeof globalThis.CustomEvent === 'function' ? globalThis.CustomEvent : null
    if (EvtCtor) {
      host.dispatchEvent(new EvtCtor(name, { detail, bubbles: true, composed: true }))
    } else {
      host.dispatchEvent({ type: name, detail })
    }
  }

  class ArQuotaBannerElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.quotaBanner(this, {
        onOpenUsageDetails: () => emitCustomEvent(this, 'ar-open-usage', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArBillingModalElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
      this._tabsEl = null
      this._bodyEl = null
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      if (!this._tabsEl && typeof document !== 'undefined') {
        this._tabsEl = makeEl('div', 'segmented-tabs segmented-tabs-3')
        this._bodyEl = makeEl('div', 'studio-modal-body stack')
        this.replaceChildren?.(this._tabsEl, this._bodyEl)
      }
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.billingModal({
        tabsEl: this._tabsEl,
        bodyEl: this._bodyEl,
        onSelectTab: (tab) => {
          this._props = { ...this._props, billingModalTab: tab }
          emitCustomEvent(this, 'ar-select-tab', { tab })
          this.render()
        },
        onSwitchContext: (billingAccountId) =>
          emitCustomEvent(this, 'ar-switch-payer', { billingAccountId }),
        onSubscribePlan: (payload) => emitCustomEvent(this, 'ar-subscribe-plan', payload),
        onQuickTopUp: (payload) => emitCustomEvent(this, 'ar-quick-topup', payload),
        onEpayTopUp: (payload) => emitCustomEvent(this, 'ar-epay-topup', payload),
        onCreateOrg: (payload) => emitCustomEvent(this, 'ar-create-org', payload),
        onSelectOrg: (orgId) => emitCustomEvent(this, 'ar-select-org', { orgId }),
        onAddMember: (orgId, payload) => emitCustomEvent(this, 'ar-add-member', { orgId, payload }),
        onUpdateMemberLimit: (orgId, subject, monthlyTokenLimit) =>
          emitCustomEvent(this, 'ar-update-member-limit', { orgId, subject, monthlyTokenLimit }),
        onTopUpOrg: (orgId, amountCredits) =>
          emitCustomEvent(this, 'ar-topup-org', { orgId, amountCredits }),
      })
    }
  }

  class ArAccountPanelElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.accountDrawer(this, {
        onBindRegister: (payload) => emitCustomEvent(this, 'ar-bind-register', payload),
        onLogin: (payload) => emitCustomEvent(this, 'ar-login', payload),
        onDevSession: (payload) => emitCustomEvent(this, 'ar-dev-session', payload),
        onLogout: () => emitCustomEvent(this, 'ar-logout', {}),
        onOpenCredits: (tab) => emitCustomEvent(this, 'ar-open-credits', { tab }),
      })
    }
  }

  class ArPlanGridElement extends BaseElement {
    constructor() {
      super()
      this._props = {}
    }
    set data(val) {
      this._props = val && typeof val === 'object' ? { ...val } : {}
      this.render()
    }
    get data() {
      return this._props
    }
    connectedCallback() {
      this.render()
    }
    render() {
      const kit = createCommerceKit({ initialState: this._props })
      kit.mount.planGrid(this, {
        plans: this._props.plans,
        activeSubscription: this._props.activeSubscription,
        creditsPerYuan: this._props.creditsPerYuan,
        canManageActive: this._props.canManageActive,
        allowSimulated: this._props.allowSimulated,
        onSelectPlan: (plan) => emitCustomEvent(this, 'ar-select-plan', { plan }),
      })
    }
  }

  defineIfMissing(tags.quotaBanner, ArQuotaBannerElement)
  defineIfMissing(tags.billingModal, ArBillingModalElement)
  defineIfMissing(tags.accountPanel, ArAccountPanelElement)
  defineIfMissing(tags.planGrid, ArPlanGridElement)

  return { supported: true, defined, tags }
}
