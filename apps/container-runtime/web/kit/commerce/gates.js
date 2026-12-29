// Pure headless entitlement access-gate and quota surface selectors.

import { formatCompactTokens, formatYuan } from '../../modules/state.js'
import {
  getMonthlyPassRemainingPercent,
  normalizeQuotaKind,
  resolveCommerceCapabilities,
  resolveUsagePercent,
} from './capabilities.js'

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
