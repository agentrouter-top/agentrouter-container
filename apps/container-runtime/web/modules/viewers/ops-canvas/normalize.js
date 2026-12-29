// Normalizes project, event timeline, and artifact payloads into the ops-canvas view model.

import {
  APPROVAL_STATUS_LABELS,
  DELEGATION_LEVEL_LABELS,
  resolveOpsApprovalSummary,
} from '../../cards.js'
import { isMiniprogramDevopsMode, normalizeMiniprogramOpsData } from './miniprogram-ops-normalize.js'
import {
  PROBE_TYPE_META,
  buildEvidenceEntries,
  detectProbeType,
  normalizeVendorRow,
  toFiniteNumber,
} from './probes-and-vendors.js'

export function normalizeOpsCanvasData(ctx = {}, rawArtifact = null) {
  const artifact = rawArtifact && typeof rawArtifact === 'object' ? rawArtifact : {}
  const project = ctx.project || {}
  const definition = ctx.definition || {}
  const events = Array.isArray(ctx.events) ? ctx.events : []
  const files = Array.isArray(ctx.files) ? ctx.files : []
  const signalCase = project.intakeData?.signalCase || {}

  // Collect signal_received events from project timeline for live SSE updates
  const signalEvents = events.filter((e) => e?.payload?.kind === 'signal_received')
  const latestSignalEvent = signalEvents[signalEvents.length - 1] || null
  const latestSigPayload = latestSignalEvent?.payload || {}

  // Find latest approval_gate card + matching response + callback system events
  const cardEvents = events.filter(
    (e) => e?.payload?.kind === 'card' && e.payload.card?.type === 'approval_gate',
  )
  const latestGateEvent = cardEvents[cardEvents.length - 1] || null
  const gateCardId = latestGateEvent?.payload?.cardId || artifact.cardId || null
  const gateCard = latestGateEvent?.payload?.card || null
  const opsCardOverlay =
    gateCard?.opsDecision && typeof gateCard.opsDecision === 'object' ? gateCard.opsDecision : {}
  const mergedArtifact = { ...opsCardOverlay, ...artifact }
  const isMiniprogramDevops = isMiniprogramDevopsMode(definition, mergedArtifact)

  const cardResponses = events.filter(
    (e) => e?.payload?.kind === 'card_response' && (!gateCardId || e.payload.cardId === gateCardId),
  )
  const latestResponseEvent = cardResponses[cardResponses.length - 1] || null

  const callbackEvents = events.filter(
    (e) =>
      e?.actor?.role === 'system' && e?.payload?.kind === 'text' && e?.payload?.meta?.callbackStatus,
  )
  const latestCallbackEvent = callbackEvents[callbackEvents.length - 1] || null

  const mergedSignalSource = {
    ...signalCase,
    ...(mergedArtifact.signal || {}),
    latestEventType:
      latestSigPayload.eventType ||
      signalCase.latestEventType ||
      mergedArtifact.signal?.eventType ||
      'supply.channel.degraded.v1',
    severity:
      latestSigPayload.severity ||
      signalCase.severity ||
      mergedArtifact.signal?.severity ||
      'critical',
    subject:
      latestSigPayload.subject ||
      signalCase.subject ||
      mergedArtifact.signal?.subject ||
      project.title ||
      'channel:unknown',
    dedupeKey:
      latestSigPayload.dedupeKey ||
      signalCase.dedupeKey ||
      mergedArtifact.signal?.dedupeKey ||
      '-',
    traceId:
      latestSigPayload.traceId ||
      signalCase.latestTraceId ||
      mergedArtifact.signal?.traceId ||
      '-',
    source:
      latestSigPayload.source ||
      signalCase.source ||
      mergedArtifact.signal?.source ||
      'store_detector',
    latestPayload: {
      ...(signalCase.latestPayload || {}),
      ...(latestSigPayload.payload || {}),
      ...(mergedArtifact.signal?.latestPayload || {}),
    },
  }

  const probeType = detectProbeType(mergedSignalSource, mergedArtifact)
  const probeMeta = PROBE_TYPE_META[probeType] || PROBE_TYPE_META.missing_message_stop

  // Build deduplicated coalesced occurrence timeline
  const timelineMap = new Map()
  const addTimelineEntry = (entry) => {
    if (!entry) return
    const key =
      entry.eventId || `${entry.occurredAt || ''}:${entry.traceId || ''}:${entry.occurrenceCount || ''}`
    const prev = timelineMap.get(key)
    if (!prev) {
      timelineMap.set(key, entry)
    } else {
      timelineMap.set(key, {
        ...prev,
        ...entry,
        coalesced: Boolean(prev.coalesced || entry.coalesced),
        occurrenceCount: entry.occurrenceCount || prev.occurrenceCount,
        summary: entry.summary || prev.summary,
      })
    }
  }
  for (const item of Array.isArray(signalCase.timeline) ? signalCase.timeline : []) {
    addTimelineEntry({
      eventId: item.eventId || item.event_id || null,
      eventType: item.eventType || item.event_type || mergedSignalSource.latestEventType,
      severity: item.severity || mergedSignalSource.severity,
      traceId: item.traceId || item.trace_id || '-',
      occurredAt: item.occurredAt || item.occurred_at || item.receivedAt || '',
      occurrenceCount: item.occurrenceCount || null,
      coalesced: Boolean(item.coalesced),
      summary: item.summary || '',
    })
  }
  for (const evt of signalEvents) {
    const p = evt.payload
    addTimelineEntry({
      eventId: p.eventId,
      eventType: p.eventType,
      severity: p.severity,
      traceId: p.traceId,
      occurredAt: p.occurredAt || evt.createdAt,
      occurrenceCount: p.occurrenceCount,
      coalesced: Boolean(p.coalesced),
      summary: p.payload?.message || p.payload?.summary || '',
    })
  }
  for (const item of Array.isArray(mergedArtifact.signal?.timeline)
    ? mergedArtifact.signal.timeline
    : []) {
    addTimelineEntry({
      eventId: item.eventId || null,
      eventType: item.eventType || mergedSignalSource.latestEventType,
      severity: item.severity || mergedSignalSource.severity,
      traceId: item.traceId || '-',
      occurredAt: item.occurredAt || '',
      occurrenceCount: item.occurrenceCount || null,
      coalesced: Boolean(item.coalesced),
      summary: item.summary || '',
    })
  }

  const timeline = Array.from(timelineMap.values()).map((item, idx) => ({
    ...item,
    coalesced: idx === 0 ? Boolean(item.coalesced) : true,
  }))
  const occurrenceCount = Math.max(
    1,
    Number(latestSigPayload.occurrenceCount || 0),
    Number(signalCase.occurrenceCount || 0),
    Number(mergedArtifact.signal?.occurrenceCount || 0),
    timeline.length,
  )

  const rawVendors =
    mergedArtifact.candidateVendors || mergedArtifact.vendors || mergedArtifact.candidates || []
  const vendors = (Array.isArray(rawVendors) ? rawVendors : [])
    .map(normalizeVendorRow)
    .filter(Boolean)

  const rawDiff = mergedArtifact.routeDiff || mergedArtifact.proposedDiff || mergedArtifact.changeDiff || mergedArtifact.changePlan || {}
  const diffLines = Array.isArray(rawDiff.diffLines) ? rawDiff.diffLines.map((l) => String(l)) : []
  if (diffLines.length === 0 && (rawDiff.before || rawDiff.after)) {
    if (rawDiff.before) {
      diffLines.push(
        `- ${typeof rawDiff.before === 'string' ? rawDiff.before : JSON.stringify(rawDiff.before)}`,
      )
    }
    if (rawDiff.after) {
      diffLines.push(
        `+ ${typeof rawDiff.after === 'string' ? rawDiff.after : JSON.stringify(rawDiff.after)}`,
      )
    }
  }

  const rawRollback = mergedArtifact.rollbackPlan || {}
  const rollbackSteps = Array.isArray(rawRollback.steps) ? rawRollback.steps.map((s) => String(s)) : []

  const delegationLevel =
    gateCard?.delegationLevel ||
    mergedArtifact.delegationLevel ||
    definition?.gatePolicy?.delegationLevel ||
    'approval_always'
  const zeroSecretIsolated =
    typeof gateCard?.zeroSecretIsolated === 'boolean'
      ? gateCard.zeroSecretIsolated
      : typeof mergedArtifact.zeroSecretIsolated === 'boolean'
        ? mergedArtifact.zeroSecretIsolated
        : definition?.gatePolicy?.zeroSecretIsolation !== false

  const isRecoveredUpstream =
    signalCase.status === 'recovered_upstream' ||
    gateCard?.approvalStatus === 'recovered_upstream' ||
    latestGateEvent?.payload?.status === 'superseded'

  let approvalStatus = 'pending'
  if (isRecoveredUpstream) {
    approvalStatus = 'recovered_upstream'
  } else if (latestCallbackEvent?.payload?.meta?.callbackStatus === 'sent') {
    approvalStatus = 'callback_sent'
  } else if (latestCallbackEvent?.payload?.meta?.callbackStatus === 'failed') {
    approvalStatus = 'callback_failed'
  } else if (latestResponseEvent) {
    approvalStatus = latestResponseEvent.payload.action === 'reject' ? 'rejected' : 'approved'
  } else if (gateCard?.approvalStatus && APPROVAL_STATUS_LABELS[gateCard.approvalStatus]) {
    approvalStatus = gateCard.approvalStatus
  } else if (
    mergedArtifact.approvalStatus &&
    APPROVAL_STATUS_LABELS[mergedArtifact.approvalStatus]
  ) {
    approvalStatus = mergedArtifact.approvalStatus
  } else if (project.status === 'cancelled') {
    approvalStatus = 'rejected'
  } else if (signalCase.status === 'resolved' && project.status === 'completed') {
    approvalStatus = 'callback_sent'
  } else if (signalCase.status === 'mitigated') {
    approvalStatus = 'approved'
  }

  const isOpenGate = Boolean(
    gateCardId &&
      latestGateEvent?.payload?.status === 'open' &&
      !latestResponseEvent &&
      !isRecoveredUpstream &&
      project.status !== 'cancelled' &&
      project.status !== 'completed',
  )

  const rawProbeFiles = files.filter(
    (f) =>
      f &&
      f.area === (definition?.spacePolicy?.probeEvidenceArea || 'inputs') &&
      /\.(json|log|txt)$/i.test(String(f.filename || '')),
  )

  const miniprogramOps = isMiniprogramDevops
    ? normalizeMiniprogramOpsData({ artifact: mergedArtifact, files, events, definition })
    : null

  return {
    isMiniprogramDevops,
    miniprogramOps,
    signal: {
      caseId: signalCase.caseId || signalCase.id || latestSigPayload.caseId || '-',
      eventType: mergedSignalSource.latestEventType,
      severity: mergedSignalSource.severity,
      source: mergedSignalSource.source,
      subject: mergedSignalSource.subject,
      dedupeKey: mergedSignalSource.dedupeKey,
      traceId: mergedSignalSource.traceId,
      probeType,
      probeMeta,
      occurrenceCount,
      firstSeenAt: signalCase.firstSeenAt || timeline[0]?.occurredAt || '',
      lastSeenAt: signalCase.lastSeenAt || timeline[timeline.length - 1]?.occurredAt || '',
      evidence: buildEvidenceEntries(mergedSignalSource, mergedArtifact, probeType),
      timeline,
    },
    vendors,
    routeDiff: {
      summary: String(rawDiff.summary || (isMiniprogramDevops ? '待生成变更清单（涉及网页 / 小程序 / 小游戏 / 目标服务版本）' : '待运维团队生成拟变更路由 Diff')),
      before: rawDiff.before || null,
      after: rawDiff.after || null,
      diffLines,
      targetService: String(rawDiff.targetService || mergedArtifact.targetService || ''),
      targetVersion: String(rawDiff.targetVersion || mergedArtifact.targetVersion || ''),
      affectedModels: Array.isArray(rawDiff.affectedModels) ? rawDiff.affectedModels : [],
    },
    rollbackPlan: {
      summary: String(rawRollback.summary || (isMiniprogramDevops ? '执行前必须明确可验证的回滚命令与回滚说明' : '审批驳回或异常回退时保持原渠道权重不变')),
      rollbackCommand: String(rawRollback.command || rawRollback.rollbackCommand || mergedArtifact.rollbackCommand || gateCard?.rollbackCommand || ''),
      steps: rollbackSteps,
      targetChannelId: rawRollback.targetChannelId ?? null,
      restoreStatus: rawRollback.restoreStatus ?? null,
      estimatedRtoSeconds: toFiniteNumber(rawRollback.estimatedRtoSeconds, null),
    },
    security: {
      delegationLevel,
      delegationLabel: DELEGATION_LEVEL_LABELS[delegationLevel] || delegationLevel,
      zeroSecretIsolated,
      requireReasonOnReject: Boolean(definition?.gatePolicy?.requireReasonOnReject),
    },
    approval: {
      cardId: gateCardId,
      title: gateCard?.title || (isMiniprogramDevops ? '小工坊发布与服务器变更审批门禁' : '供给路由变更审批门禁'),
      summary: resolveOpsApprovalSummary({
        approvalStatus,
        rawSummary: gateCard?.summary || '',
      }),
      status: approvalStatus,
      statusLabel: APPROVAL_STATUS_LABELS[approvalStatus] || approvalStatus,
      isOpenGate,
      isRecoveredUpstream,
      shadowBlocked: delegationLevel === 'shadow',
      reason: latestResponseEvent?.payload?.comment || mergedArtifact.operatorAudit?.reason || '',
      operatorName:
        latestResponseEvent?.actor?.name || mergedArtifact.operatorAudit?.operatorName || '',
      decidedAt: latestResponseEvent?.createdAt || mergedArtifact.operatorAudit?.decidedAt || '',
      callbackSummary: latestCallbackEvent?.payload?.body || '',
    },
    rawProbeFiles,
  }
}
