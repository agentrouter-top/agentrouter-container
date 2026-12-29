// Pure multi-agent team state derivation from events, definition, and studioStatus.

import { selectTeamTelemetryPolicy } from '../../kit/commerce-kit.js'
import { INLINE_TASK_KINDS, isTeamRun, resolveCalmTone } from './constants.js'
import {
  sanitizeCustomerText,
  sanitizeSpecialistLabel,
  sanitizeSubagentEdgeText,
  sanitizeSubagentToolChip,
} from './sanitizer.js'
import {
  deriveCoordinatorReceipt,
  overlayStudioSpecialists,
  resolveSpecialistDirectory,
} from './specialist-directory.js'

function parseSubagentTreePayload(evt, payload, cliStreamTier, definition) {
  const rawNodes = Array.isArray(payload.nodes) ? payload.nodes : []
  return {
    id: evt.id || `seq_${evt.seq}`,
    seq: evt.seq,
    createdAt: evt.createdAt || null,
    rootConversationId: String(payload.rootConversationId || ''),
    tier: payload.tier || cliStreamTier,
    totalNodes: Number.isFinite(Number(payload.totalNodes))
      ? Math.max(0, Number(payload.totalNodes))
      : rawNodes.length,
    truncated: Boolean(payload.truncated),
    summary: sanitizeSubagentEdgeText(payload.summary || '', { definition }),
    nodes: rawNodes.map((node) => {
      const cleanRole =
        sanitizeSubagentEdgeText(node?.role || '', { definition }) || '协作节点'
      const cleanModel = node?.model
        ? sanitizeSubagentEdgeText(node.model, { definition })
        : ''
      const status =
        node?.status === 'done' || node?.status === 'error' ? node.status : 'running'
      const rawTools = Array.isArray(node?.toolNames) ? node.toolNames : []
      return {
        conversationId: String(node?.conversationId || ''),
        parentConversationId: node?.parentConversationId
          ? String(node.parentConversationId)
          : null,
        role: cleanRole,
        typeName: node?.typeName
          ? sanitizeSubagentEdgeText(node.typeName, { definition })
          : '',
        model: cleanModel,
        depth: Math.max(0, Math.min(Number(node?.depth || 0) || 0, 16)),
        status,
        stepCount: Math.max(0, Number(node?.stepCount || 0) || 0),
        inputTokens: Math.max(0, Number(node?.inputTokens || 0) || 0),
        cacheReadTokens: Math.max(0, Number(node?.cacheReadTokens || 0) || 0),
        outputTokens: Math.max(0, Number(node?.outputTokens || 0) || 0),
        toolNames: rawTools.map((t) => sanitizeSubagentToolChip(t)).filter(Boolean).slice(0, 12),
      }
    }),
  }
}

export function deriveTeamState({
  definition = null,
  studioStatus = null,
  events = [],
  awaitingFrontdesk = false,
  coordinatorReceiptState = null,
} = {}) {
  const directory = resolveSpecialistDirectory(definition, studioStatus, events)
  const runtimeByRole = new Map()

  for (const [role, spec] of directory.entries()) {
    runtimeByRole.set(role, {
      ...spec,
      state: 'idle',
      targetFileId: null,
      targetSection: '',
      annotationIds: [],
      summary: '',
      round: null,
      updatedAt: null,
    })
  }

  const telemetryPolicy = selectTeamTelemetryPolicy({ definition })
  const cliStreamTier = telemetryPolicy.tier
  const allowSubagentTree = telemetryPolicy.allowSubagentTree

  const opsFeed = []
  const canvasActivityByAgent = new Map()
  let subagentTree = null
  let latestCustomerTurnSeq = 0
  let latestCustomerTurnAt = null
  let latestSubstantiveAgentSeq = 0
  let latestSubstantiveAgentAt = null
  let latestReceiptEvent = null

  for (const evt of events || []) {
    if (!evt) continue
    const p = evt.payload
    if (!p) continue

    // Free row/doc stagings (`annotation`) are not conversation turns, but a submitted
    // `annotation_batch` is a billable customer turn and must keep the receipt card alive.
    if (evt.actor?.role === 'customer' && p.kind !== 'annotation') {
      latestCustomerTurnSeq = evt.seq
      latestCustomerTurnAt = evt.createdAt
    }

    if (
      evt.actor?.role === 'agent' &&
      (p.kind === 'text' || p.kind === 'card' || p.kind === 'annotation_resolution')
    ) {
      latestSubstantiveAgentSeq = evt.seq
      latestSubstantiveAgentAt = evt.createdAt
    }

    if (p.kind === 'coordinator_receipt') {
      latestReceiptEvent = evt
    } else if (p.kind === 'team_activity') {
      if (INLINE_TASK_KINDS.has(p.taskType)) continue
      const cleanAgentLabel = sanitizeSpecialistLabel(p.agentLabel, '')
      const entry = runtimeByRole.get(p.agentRole) || {
        id: p.agentRole,
        role: p.agentRole,
        label: cleanAgentLabel || '协作专员',
        shortRole: cleanAgentLabel || '协作专员',
        tone: 'neutral',
        baseTone: 'neutral',
        canChallenge: false,
      }
      const nextState = p.status || 'working'
      const cleanSummary = sanitizeCustomerText(p.summary || entry.summary || '', { definition })
      const cleanSection = sanitizeCustomerText(
        p.targetSection || p.targetScope || entry.targetSection || '',
        { definition },
      )
      const resolvedLabel = cleanAgentLabel || entry.label
      runtimeByRole.set(p.agentRole, {
        ...entry,
        label: resolvedLabel,
        state: nextState,
        tone: resolveCalmTone(entry.baseTone, nextState, entry.canChallenge),
        targetFileId: p.targetFileId || entry.targetFileId || null,
        targetSection: cleanSection,
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : entry.annotationIds || [],
        summary: cleanSummary,
        updatedAt: evt.createdAt,
      })
      if (nextState === 'done' || nextState === 'error') {
        canvasActivityByAgent.delete(p.agentRole)
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'team_activity',
        createdAt: evt.createdAt,
        agentRole: p.agentRole,
        agentLabel: resolvedLabel,
        tone: resolveCalmTone(entry.baseTone, nextState, entry.canChallenge),
        status: nextState,
        targetFileId: p.targetFileId || null,
        targetSection: cleanSection,
        annotationIds: p.annotationIds || [],
        summary: cleanSummary,
      })
    } else if (p.kind === 'agent_handoff') {
      const fromSpec = directory.get(p.fromRole)
      const toSpec = directory.get(p.toRole)
      const cleanSection = sanitizeCustomerText(p.targetSection || '', { definition })
      const cleanReason = sanitizeCustomerText(p.reason || '', { definition })
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_handoff',
        createdAt: evt.createdAt,
        fromRole: p.fromRole,
        fromLabel: sanitizeSpecialistLabel(p.fromLabel || fromSpec?.label || p.fromRole, ''),
        toRole: p.toRole,
        toLabel: sanitizeSpecialistLabel(p.toLabel || toSpec?.label || p.toRole, ''),
        targetSection: cleanSection,
        targetFileId:
          Array.isArray(p.artifactIds) && p.artifactIds.length > 0 ? p.artifactIds[0] : null,
        reason: cleanReason,
      })
    } else if (p.kind === 'agent_challenge') {
      const challengerSpec = directory.get(p.challengerRole)
      const targetSpec = directory.get(p.targetRole)
      const targetEntry = runtimeByRole.get(p.targetRole)
      const cleanIssue = sanitizeCustomerText(p.issueSummary || '', { definition })
      const cleanRewrite = sanitizeCustomerText(p.rewriteInstruction || '', { definition })
      const cleanSection = sanitizeCustomerText(p.targetSection || '', { definition })
      if (targetEntry) {
        const nextState =
          p.outcome === 'rejected' || p.outcome === 'rewrite_requested'
            ? 'revising'
            : p.outcome === 'verified' || p.outcome === 'resolved'
              ? 'done'
              : targetEntry.state
        runtimeByRole.set(p.targetRole, {
          ...targetEntry,
          state: nextState,
          tone: resolveCalmTone(targetEntry.baseTone, nextState, targetEntry.canChallenge),
          targetFileId: p.targetFileId || targetEntry.targetFileId || null,
          targetSection: cleanSection || targetEntry.targetSection || '',
          summary: cleanRewrite || cleanIssue || targetEntry.summary,
          round: p.round || targetEntry.round,
          updatedAt: evt.createdAt,
        })
      }
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'agent_challenge',
        createdAt: evt.createdAt,
        challengerRole: p.challengerRole,
        challengerLabel: sanitizeSpecialistLabel(
          p.challengerLabel || challengerSpec?.label || p.challengerRole,
          '',
        ),
        targetRole: p.targetRole,
        targetLabel: sanitizeSpecialistLabel(
          p.targetLabel || targetSpec?.label || p.targetRole,
          '',
        ),
        outcome: p.outcome,
        severity: p.severity || 'major',
        round: p.round || 1,
        targetFileId: p.targetFileId || null,
        targetSection: cleanSection,
        issueSummary: cleanIssue,
        rewriteInstruction: cleanRewrite,
      })
    } else if (p.kind === 'canvas_activity') {
      const spec = directory.get(p.agentRole)
      const cleanFilename = sanitizeCustomerText(p.filename || '', { definition })
      const cleanSection = sanitizeCustomerText(p.sectionTitle || '', { definition })
      const cleanSummary = sanitizeCustomerText(p.summary || '', { definition })
      const item = {
        agentRole: p.agentRole,
        agentLabel: sanitizeSpecialistLabel(p.agentLabel || spec?.label || p.agentRole, ''),
        tone: resolveCalmTone(
          spec?.baseTone,
          p.action === 'reviewing' ? 'reviewing' : 'working',
          spec?.canChallenge,
        ),
        action: p.action,
        targetKind: p.targetKind || 'file',
        targetId: p.targetId || null,
        filename: cleanFilename,
        sectionTitle: cleanSection,
        annotationIds: Array.isArray(p.annotationIds) ? p.annotationIds : [],
        summary: cleanSummary,
        updatedAt: evt.createdAt,
      }
      if (p.action === 'idle') {
        canvasActivityByAgent.delete(p.agentRole)
      } else {
        canvasActivityByAgent.set(p.agentRole, item)
      }
      const rt = runtimeByRole.get(p.agentRole)
      if (rt) {
        runtimeByRole.set(p.agentRole, {
          ...rt,
          targetFileId: p.targetId || rt.targetFileId || null,
          targetSection: cleanSection || rt.targetSection || '',
          updatedAt: evt.createdAt,
        })
      }
      if (p.action !== 'idle') {
        opsFeed.push({
          id: evt.id || `seq_${evt.seq}`,
          seq: evt.seq,
          kind: 'canvas_activity',
          createdAt: evt.createdAt,
          ...item,
        })
      }
    } else if (p.kind === 'file_updated') {
      const spec = p.agentRole ? directory.get(p.agentRole) : null
      opsFeed.push({
        id: evt.id || `seq_${evt.seq}`,
        seq: evt.seq,
        kind: 'file_updated',
        createdAt: evt.createdAt,
        fileId: p.fileId,
        filename: sanitizeCustomerText(p.filename || ''),
        area: p.area || 'deliverables',
        version: p.version || '',
        previousFileId: p.previousFileId || null,
        previousVersion: p.previousVersion || '',
        agentRole: p.agentRole || null,
        agentLabel: sanitizeSpecialistLabel(p.agentLabel || spec?.label || '', ''),
        summary: sanitizeCustomerText(p.summary || ''),
      })
    } else if (p.kind === 'subagent_tree' && allowSubagentTree) {
      subagentTree = parseSubagentTreePayload(evt, p, cliStreamTier, definition)
    }
  }

  overlayStudioSpecialists({ runtimeByRole, canvasActivityByAgent, studioStatus, definition })

  const specialists = Array.from(runtimeByRole.values())
  const activeSpecialists = specialists.filter((s) =>
    ['queued', 'working', 'reviewing', 'rejected', 'revising'].includes(s.state),
  )

  const coordinatorLabel = telemetryPolicy.coordinatorLabel
  const coordinatorReceipt = deriveCoordinatorReceipt({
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
  })

  const isRunning = isTeamRun(studioStatus) || activeSpecialists.length > 0
  const hasHistory =
    opsFeed.length > 0 ||
    specialists.some((s) => s.state === 'done') ||
    Boolean(subagentTree && subagentTree.nodes.length > 0)
  const teamworkPhase = isRunning ? 'active' : hasHistory ? 'completed' : 'idle'

  return {
    coordinatorLabel,
    specialists,
    activeSpecialists,
    coordinatorReceipt,
    opsFeed,
    subagentTree,
    canvasActivities: Array.from(canvasActivityByAgent.values()),
    teamworkPhase,
  }
}
