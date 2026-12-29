// Event query limit clamping, server-side quote dedup (incl. `【讨论章节】`),
// and swarm/collaboration-mode entitlement evaluation for customer message routes.

import type { ServerResponse } from 'node:http'
import { sendJson, type CustomerRouteIdentity, type RouteContext } from '../helpers.ts'
import type { ServerSlashCommand } from './slash-and-intake.ts'

export interface DowngradedSwarmInfo {
  from: 'swarm'
  to: string
  reason: 'entitlement_required'
  featureKey: 'collaborationModes'
  currentPlanId: string | null
  currentPlanName: string | null
  requiredPlanId: string | null
  requiredPlanName: string | null
  upgradeSuggested: boolean
  message: string
}

export function clampEventsQueryLimit(rawLimit: string | null | undefined): number {
  const trimmed = rawLimit?.trim() ?? ''
  if (!trimmed) return 100
  const parsed = Number(trimmed)
  if (!Number.isFinite(parsed) || parsed <= 0) return 100
  return Math.max(1, Math.min(500, Math.floor(parsed)))
}

export function applyServerQuotePrefix(
  body: string,
  format: 'plain' | 'markdown',
  quote: { filename: string; sectionTitle?: string; selectedText: string; spaceScope?: string } | undefined,
): { finalBody: string; finalFormat: 'plain' | 'markdown' } {
  let finalBody = body
  let finalFormat = format
  if (
    quote &&
    !finalBody.includes('【引用修订】') &&
    !finalBody.includes('【引用共享空间】') &&
    !finalBody.includes('【讨论章节】')
  ) {
    const cleanSnippet = quote.selectedText.replace(/\s+/g, ' ').trim()
    const headerParts = [`文件：${quote.filename}`]
    if (quote.sectionTitle) {
      headerParts.push(`章节：${quote.sectionTitle}`)
    }
    const quoteTag =
      quote.spaceScope === 'shared_customer' || quote.spaceScope === 'shared_studio'
        ? '【引用共享空间】'
        : '【引用修订】'
    const quotePrefix = `> ${quoteTag}${headerParts.join('｜')}\n> 原文片段：“${cleanSnippet}”`
    finalBody = finalBody.trim()
      ? `${quotePrefix}\n\n用户修改意见：${finalBody.trim()}`
      : quotePrefix
    finalFormat = 'markdown'
  }
  return { finalBody, finalFormat }
}

export async function evaluateMessageCollaborationEntitlement(input: {
  ctx: RouteContext
  customer: CustomerRouteIdentity
  projectId: string
  res: ServerResponse
  requestedCollaborationMode: string | undefined
  slashCommand: ServerSlashCommand | null
  existingWorkerQuotaState: string | null
}): Promise<
  | { blocked: true }
  | {
      blocked: false
      swarmRequested: boolean
      effectiveCollaborationMode: string | undefined
      effectiveSlashCommand: ServerSlashCommand | null
      downgradedSwarmInfo: DowngradedSwarmInfo | null
    }
> {
  const { ctx, customer, projectId, res, requestedCollaborationMode, slashCommand, existingWorkerQuotaState } = input
  const { config, store, accessGate } = ctx
  const { subject, isGuest, isExplicitOperator } = customer

  const swarmRequested = requestedCollaborationMode === 'swarm' || slashCommand === 'swarm'
  const modeToCheck = swarmRequested ? 'swarm' : requestedCollaborationMode
  let downgradedSwarmInfo: DowngradedSwarmInfo | null = null
  let effectiveCollaborationMode = requestedCollaborationMode
  let effectiveSlashCommand = slashCommand

  if (modeToCheck) {
    const { resolved, decision } = await store.evaluateAccountEntitlement({
      subject, isGuest, isExplicitOperator, key: 'collaborationModes', requestedValue: modeToCheck,
    })
    const allowFallbackTeamwork =
      modeToCheck === 'teamwork' && decision.reason === 'entitlement_missing'
    const isLiteralSlashSwarm = slashCommand === 'swarm'
    const hasConfiguredPlanOrRestriction =
      resolved.planId !== null ||
      resolved.sources.collaborationModes !== 'default' ||
      store.getEntitlementPlans().length > 0 ||
      store.getPlanCatalog().length > 0
    const allowUnconfiguredLiteralSlashSwarm =
      isLiteralSlashSwarm && requestedCollaborationMode === undefined && !hasConfiguredPlanOrRestriction
    if (!decision.allowed && !allowFallbackTeamwork && !allowUnconfiguredLiteralSlashSwarm) {
      const dgMode = config.swarmEntitlementDowngradeMode
      const shouldGracefullyDowngrade =
        swarmRequested &&
        (dgMode === 'graceful_downgrade' || (dgMode === 'slash_graceful' && isLiteralSlashSwarm))
      if (shouldGracefullyDowngrade) {
        const allowedModes = Array.isArray(resolved.values.collaborationModes)
          ? resolved.values.collaborationModes.map(String)
          : ['teamwork']
        const fallbackMode =
          existingWorkerQuotaState === 'reserve_only'
            ? 'single'
            : allowedModes.includes('teamwork')
              ? 'teamwork'
              : 'single'
        effectiveCollaborationMode = fallbackMode
        effectiveSlashCommand = null
        downgradedSwarmInfo = {
          from: 'swarm', to: fallbackMode, reason: 'entitlement_required',
          featureKey: 'collaborationModes',
          currentPlanId: resolved.planId, currentPlanName: resolved.planName,
          requiredPlanId: decision.requiredPlanId, requiredPlanName: decision.requiredPlanName,
          upgradeSuggested: decision.upgradeSuggested,
          message: store.formatEntitlementBlockedMessage(decision),
        }
        await accessGate.recordExternalGateBlock({
          code: 'entitlement_downgraded_swarm', status: 403, subjectId: subject,
          projectId, scope: 'entitlement', reason: decision.reason,
        })
      } else {
        await accessGate.recordExternalGateBlock({
          code: 'entitlement_required', status: 403, subjectId: subject,
          projectId, scope: 'entitlement', reason: decision.reason,
        })
        sendJson(res, 403, {
          error: 'entitlement_required', code: 'entitlement_required',
          featureKey: 'collaborationModes', requestedValue: modeToCheck,
          currentPlanId: resolved.planId, currentPlanName: resolved.planName,
          requiredPlanId: decision.requiredPlanId, requiredPlanName: decision.requiredPlanName,
          upgradeSuggested: decision.upgradeSuggested,
          message: store.formatEntitlementBlockedMessage(decision),
        })
        return { blocked: true }
      }
    }
  }

  return {
    blocked: false,
    swarmRequested,
    effectiveCollaborationMode,
    effectiveSlashCommand,
    downgradedSwarmInfo,
  }
}
