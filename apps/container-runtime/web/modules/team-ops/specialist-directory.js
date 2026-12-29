// Specialist directory resolution, studioStatus overlay, and L1 ephemeral receipt derivation.

import { INLINE_TASK_KINDS, resolveCalmTone } from './constants.js'
import { sanitizeCustomerText, sanitizeSpecialistLabel } from './sanitizer.js'

export function resolveSpecialistDirectory(definition, studioStatus, events = []) {
  const configured = Array.isArray(definition?.agentProfile?.specialists)
    ? definition.agentProfile.specialists
    : []
  const byId = new Map()

  for (const spec of configured) {
    if (!spec?.id) continue
    const cleanLabel = sanitizeSpecialistLabel(spec.label || spec.shortRole || spec.id, spec.id)
    const cleanShort = sanitizeSpecialistLabel(spec.shortRole || spec.label || spec.id, cleanLabel)
    byId.set(spec.id, {
      id: spec.id,
      role: spec.id,
      label: cleanLabel,
      shortRole: cleanShort,
      description: spec.description || '',
      tone: resolveCalmTone(spec.tone || 'neutral', 'idle', spec.canChallenge),
      baseTone: spec.tone || 'neutral',
      canChallenge: Boolean(spec.canChallenge),
    })
  }

  const ensureEntry = (role, fallbackLabel) => {
    if (!role) return null
    const cleanFallback = sanitizeSpecialistLabel(fallbackLabel, '')
    if (byId.has(role)) {
      const existing = byId.get(role)
      if (!existing.label && cleanFallback) existing.label = cleanFallback
      return existing
    }
    const label = cleanFallback || '协作专员'
    const created = {
      id: role,
      role,
      label,
      shortRole: label,
      description: '',
      tone: 'neutral',
      baseTone: 'neutral',
      canChallenge: false,
    }
    byId.set(role, created)
    return created
  }

  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      ensureEntry(s?.role, s?.label)
    }
  }

  for (const evt of events || []) {
    const p = evt?.payload
    if (!p) continue
    if (INLINE_TASK_KINDS.has(p.kind === 'team_activity' ? p.taskType : p.kind)) continue
    if (evt.actor?.agentRole) {
      ensureEntry(evt.actor.agentRole, evt.actor.agentLabel)
    }
    if (p.kind === 'team_activity' || p.kind === 'canvas_activity' || p.kind === 'file_updated') {
      ensureEntry(p.agentRole, p.agentLabel)
    } else if (p.kind === 'agent_handoff') {
      ensureEntry(p.fromRole, p.fromLabel)
      ensureEntry(p.toRole, p.toLabel)
    } else if (p.kind === 'agent_challenge') {
      ensureEntry(p.challengerRole, p.challengerLabel)
      ensureEntry(p.targetRole, p.targetLabel)
    }
  }

  return byId
}

export function overlayStudioSpecialists({
  runtimeByRole,
  canvasActivityByAgent,
  studioStatus,
  definition,
}) {
  if (Array.isArray(studioStatus?.specialists)) {
    for (const s of studioStatus.specialists) {
      if (!s?.role) continue
      const cleanStatusLabel = sanitizeSpecialistLabel(s.label, '')
      const base = runtimeByRole.get(s.role) || {
        id: s.role,
        role: s.role,
        label: cleanStatusLabel || '协作专员',
        shortRole: cleanStatusLabel || '协作专员',
        tone: 'neutral',
        baseTone: 'neutral',
        canChallenge: false,
      }
      const nextState = s.state || base.state || 'idle'
      const nextTone = resolveCalmTone(base.baseTone, nextState, base.canChallenge)
      const cleanSection = sanitizeCustomerText(s.targetSection ?? base.targetSection ?? '', {
        definition,
      })
      const cleanSummary = sanitizeCustomerText(s.summary ?? base.summary ?? '', { definition })
      const resolvedLabel = cleanStatusLabel || base.label
      runtimeByRole.set(s.role, {
        ...base,
        label: resolvedLabel,
        state: nextState,
        tone: nextTone,
        targetFileId: s.targetFileId ?? base.targetFileId ?? null,
        targetSection: cleanSection,
        annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : base.annotationIds || [],
        summary: cleanSummary,
        round: s.round ?? base.round ?? null,
        updatedAt: s.updatedAt || base.updatedAt || null,
      })

      if (nextState === 'idle' || nextState === 'done' || nextState === 'error') {
        canvasActivityByAgent.delete(s.role)
      } else if (
        s.targetFileId &&
        (nextState === 'working' || nextState === 'reviewing' || nextState === 'revising')
      ) {
        if (!canvasActivityByAgent.has(s.role)) {
          canvasActivityByAgent.set(s.role, {
            agentRole: s.role,
            agentLabel: resolvedLabel,
            tone: nextTone,
            action: nextState === 'reviewing' ? 'reviewing' : 'editing',
            targetKind: 'file',
            targetId: s.targetFileId,
            filename: '',
            sectionTitle: cleanSection,
            annotationIds: Array.isArray(s.annotationIds) ? s.annotationIds : [],
            summary: cleanSummary,
            updatedAt: s.updatedAt || null,
          })
        }
      }
    }
  }

  if (studioStatus?.state === 'idle') {
    canvasActivityByAgent.clear()
  }
}

export function deriveCoordinatorReceipt({
  coordinatorLabel,
  activeSpecialists,
  awaitingFrontdesk,
  coordinatorReceiptState,
  studioStatus,
  latestCustomerTurnSeq,
  latestCustomerTurnAt,
  latestSubstantiveAgentSeq,
  latestSubstantiveAgentAt,
  latestReceiptEvent,
}) {
  // L1 Ephemeral Turn Status:
  // MUST return null whenever latestSubstantiveAgentSeq >= latestCustomerTurnSeq
  // (unless explicitly awaitingFrontdesk === true with no reply after it, i.e. an active in-flight send).
  const hasUnansweredCustomerTurn =
    latestCustomerTurnSeq > 0 && latestCustomerTurnSeq > latestSubstantiveAgentSeq
  const hasReplyCoveringTurn =
    latestSubstantiveAgentSeq > 0 && latestSubstantiveAgentSeq >= latestCustomerTurnSeq
  const receiptStartedAfterLastReply =
    Boolean(coordinatorReceiptState?.startedAt) &&
    (!latestSubstantiveAgentAt ||
      Date.parse(coordinatorReceiptState.startedAt) > Date.parse(latestSubstantiveAgentAt))
  const awaitingWithoutReply =
    Boolean(awaitingFrontdesk) &&
    (!hasReplyCoveringTurn ||
      Boolean(coordinatorReceiptState?.inFlight) ||
      receiptStartedAfterLastReply)

  const showReceiptCard = hasUnansweredCustomerTurn || awaitingWithoutReply

  const receiptEventIsFresh =
    latestReceiptEvent &&
    latestReceiptEvent.seq > latestSubstantiveAgentSeq &&
    (!latestReceiptEvent.payload?.replyToSeq ||
      latestReceiptEvent.payload.replyToSeq >= latestCustomerTurnSeq)

  const liveStage = showReceiptCard
    ? coordinatorReceiptState?.stage ||
      (receiptEventIsFresh ? latestReceiptEvent.payload.stage : null) ||
      studioStatus?.coordinatorStage ||
      'received'
    : null

  if (!showReceiptCard || !liveStage) return null

  return {
    stage: liveStage,
    coordinatorLabel,
    summary: sanitizeCustomerText(
      coordinatorReceiptState?.summary ||
        (receiptEventIsFresh ? latestReceiptEvent.payload.summary : '') ||
        '',
    ),
    specialistCount:
      coordinatorReceiptState?.specialistCount ??
      (receiptEventIsFresh ? latestReceiptEvent.payload.specialistCount : undefined) ??
      activeSpecialists.length,
    startedAt:
      coordinatorReceiptState?.startedAt ||
      latestCustomerTurnAt ||
      (receiptEventIsFresh ? latestReceiptEvent.createdAt : null) ||
      new Date().toISOString(),
    activeSpecialists,
  }
}
