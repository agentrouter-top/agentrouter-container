// Pure headless selectors for account summary, team billing seats, and team telemetry policy.

import { formatYuan, formatYuanShort } from '../../modules/state.js'
import {
  formatDiscreetAccountHandle,
  formatFriendlyMemberName,
  resolveCommerceCapabilities,
} from './capabilities.js'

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
