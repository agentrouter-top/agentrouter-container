// Billing, pricing policy, project quota, monthly pass & revision fee derivation.

import { isManualReleaseProject } from './project-slice.js'
import { state } from './store.js'

export function deriveProjectQuotaSummary(projects = state.projects, projectQuota = state.projectQuota) {
  const list = Array.isArray(projects) ? projects.filter((p) => p && !p.purgedAt) : []
  const derivedActive = list.filter((p) => !p.archivedAt).length
  const derivedArchived = list.filter((p) => Boolean(p.archivedAt)).length
  const activeCount = Number.isFinite(Number(projectQuota?.activeCount))
    ? Math.max(0, Number(projectQuota.activeCount))
    : derivedActive
  const archivedCount = Number.isFinite(Number(projectQuota?.archivedCount))
    ? Math.max(0, Number(projectQuota.archivedCount))
    : derivedArchived
  const maxActiveProjects = Number.isFinite(Number(projectQuota?.maxActiveProjects))
    ? Math.max(0, Number(projectQuota.maxActiveProjects))
    : 0
  const exempt = Boolean(projectQuota?.exempt)
  const isLimitReached = !exempt && maxActiveProjects > 0 && activeCount >= maxActiveProjects
  const remainingSlots =
    exempt || maxActiveProjects <= 0 ? null : Math.max(0, maxActiveProjects - activeCount)
  return {
    activeCount,
    archivedCount,
    maxActiveProjects,
    exempt,
    isLimitReached,
    remainingSlots,
  }
}

export function getUsageSummary(project) {
  if (!project) return state.usageSummary || null
  return project.usageSummary || (project === state.activeProject ? state.usageSummary : null) || null
}

export function isPaygContainer(definition = state.definition) {
  return definition?.pricingPolicy?.billingMode === 'payg'
}

export function hasActiveMonthlyPass(billing = state.billing) {
  const sub = billing?.activeAccount?.activeSubscription
  return Boolean(sub && Number(sub.monthlyTokensRemaining || 0) > 0)
}

export function isProjectQuotaBlocked(project) {
  if (isManualReleaseProject(project)) return false
  const summary = getUsageSummary(project)
  if (!summary) return false
  return (
    summary.blocked === true ||
    summary.quotaStatus === 'blocked_insufficient_credits' ||
    summary.quotaStatus === 'blocked_member_limit' ||
    summary.quotaStatus === 'blocked_hard_cap'
  )
}

export function isFlatRevisionFeeWaived(project) {
  const summary = getUsageSummary(project)
  return Boolean(summary?.flatRevisionFeeWaived)
}

export function countPriorRevisionRequests(events = state.events) {
  let count = 0
  for (const evt of events) {
    if (
      evt.payload?.kind === 'card_response' &&
      evt.payload.cardType === 'deliverable_bundle' &&
      evt.payload.action === 'request_changes'
    ) {
      count += 1
    }
  }
  return count
}

export function getOutcomeFees(definition = state.definition) {
  return definition?.pricingPolicy?.outcomeFees || null
}

export function isBillingEnabled(definition = state.definition) {
  return definition?.primitives?.some((p) => p.id === 'billing_credits' && p.enabled) !== false
}

export function isZeroCostContainer(definition = state.definition) {
  if (!isBillingEnabled(definition)) return true
  const pp = definition?.pricingPolicy
  if (!pp) return false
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

export function computeNextRevisionInfo(
  card,
  definition = state.definition,
  events = state.events,
  project = state.activeProject,
) {
  const fees = getOutcomeFees(definition)
  const cpy = fees?.creditsPerYuan || definition?.pricingPolicy?.creditsPerYuan || 100
  const flatRevisionFeeWaived = isFlatRevisionFeeWaived(project)

  if (flatRevisionFeeWaived) {
    return {
      remainingFree: 0,
      nextFeeCredits: 0,
      creditsPerYuan: cpy,
      flatRevisionFeeWaived: true,
    }
  }

  let remainingFree = 0
  if (typeof card?.includedRevisionsRemaining === 'number') {
    remainingFree = Math.max(0, card.includedRevisionsRemaining)
  } else if (fees) {
    const prior = countPriorRevisionRequests(events)
    remainingFree = Math.max(0, (fees.includedFreeRevisions || 0) - prior)
  }

  let nextFeeCredits = 0
  if (typeof card?.nextRevisionFeeCredits === 'number') {
    nextFeeCredits = Math.max(0, card.nextRevisionFeeCredits)
  } else if (fees) {
    nextFeeCredits = remainingFree > 0 ? 0 : Math.max(0, fees.revisionRequestCredits || 0)
  }

  return { remainingFree, nextFeeCredits, creditsPerYuan: cpy, flatRevisionFeeWaived: false }
}
