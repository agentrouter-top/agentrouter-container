// Pluggable Operations Decision Canvas Viewer (`ops-canvas`).
// Renders signal evidence, coalesced occurrence timeline, empirical candidate vendor comparison,
// proposed route diff, rollback plan, and human approval gate controls.
// Strictly driven by declarative ContainerDefinition + project/event/artifact payloads.

import {
  APPROVAL_STATUS_LABELS,
  DELEGATION_LEVEL_LABELS,
  resolveOpsApprovalSummary,
} from '../cards.js'
import { formatBytes, formatFullTime, formatTime } from '../state.js'

export const PROBE_TYPE_META = {
  missing_message_stop: {
    code: 'missing_message_stop',
    label: '尾帧缺收尾',
    shortTag: 'STOP_MISSING',
    tone: 'critical',
    summaryLabel: '流式响应缺少 message_stop 收尾帧，导致下游客户端挂起或截断',
  },
  fake_streaming_ttft: {
    code: 'fake_streaming_ttft',
    label: '假流式高首字',
    shortTag: 'FAKE_STREAM',
    tone: 'warn',
    summaryLabel: '上游疑似全量缓冲后突发吐字，首字延迟 (TTFT) 异常偏高',
  },
  system_prompt_drop: {
    code: 'system_prompt_drop',
    label: '欺诈丢系统提示词',
    shortTag: 'PROMPT_DROP',
    tone: 'critical',
    summaryLabel: '上游渠道静默丢弃或改写 System Prompt 指令，破坏业务约束',
  },
  cache_drop: {
    code: 'cache_drop',
    label: '缓存骤降',
    shortTag: 'CACHE_DROP',
    tone: 'warn',
    summaryLabel: '两轮实测提示词真缓存命中率显著低于基线或归零',
  },
}

const SEVERITY_LABELS = {
  critical: '严重 · CRITICAL',
  warn: '告警 · WARN',
  info: '提示 · INFO',
}

export function detectProbeType(signalInfo = {}, artifact = null) {
  const candidates = [
    artifact?.signal?.probeType,
    artifact?.signal?.probe_type,
    artifact?.probeType,
    artifact?.probe_type,
    signalInfo?.probeType,
    signalInfo?.probe_type,
    signalInfo?.latestPayload?.probeType,
    signalInfo?.latestPayload?.probe_type,
  ]
  for (const c of candidates) {
    const norm = String(c || '').trim().toLowerCase()
    if (norm && PROBE_TYPE_META[norm]) return norm
  }
  const eventType = String(signalInfo?.latestEventType || signalInfo?.eventType || '').toLowerCase()
  if (eventType.includes('zero_cache') || eventType.includes('cache_drop')) {
    return 'cache_drop'
  }
  const dedupe = String(signalInfo?.dedupeKey || signalInfo?.subject || '').toLowerCase()
  for (const key of Object.keys(PROBE_TYPE_META)) {
    if (dedupe.includes(key)) return key
  }
  return 'missing_message_stop'
}

function toFiniteNumber(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

function normalizeVendorRow(raw, idx) {
  if (!raw || typeof raw !== 'object') return null
  const inputPrice = toFiniteNumber(raw.inputPrice ?? raw.costPer1k ?? raw.purchasePrice, null)
  const peakMarginPct = toFiniteNumber(raw.peakMarginPct ?? raw.peakGrossMargin, null)
  const offPeakMarginPct = toFiniteNumber(raw.offPeakMarginPct ?? raw.offPeakGrossMargin, null)
  const realCacheHitPct = toFiniteNumber(
    raw.realCacheHitPct ?? raw.twoRoundCachePct ?? raw.cacheHitPct,
    null,
  )
  const ttftMs = toFiniteNumber(raw.ttftMs ?? raw.firstTokenMs, null)
  const tps = toFiniteNumber(raw.tps ?? raw.tokensPerSec, null)

  const promptIntegrityOk =
    typeof raw.promptIntegrityOk === 'boolean'
      ? raw.promptIntegrityOk
      : typeof raw.systemPromptOk === 'boolean'
        ? raw.systemPromptOk
        : !/fail|drop|missing|异常|丢失/i.test(String(raw.promptIntegrity || ''))

  const stopFrameOk =
    typeof raw.stopFrameOk === 'boolean'
      ? raw.stopFrameOk
      : typeof raw.messageStopOk === 'boolean'
        ? raw.messageStopOk
        : !/fail|missing|异常|缺失/i.test(String(raw.tailFrameCompatibility || ''))

  const passedAllProbes =
    typeof raw.passedAllProbes === 'boolean'
      ? raw.passedAllProbes
      : Boolean(promptIntegrityOk && stopFrameOk && (realCacheHitPct === null || realCacheHitPct >= 40))

  return {
    id: String(raw.id || raw.vendorId || raw.channelId || `vendor_${idx + 1}`),
    vendorName: String(raw.vendorName || raw.name || raw.channelName || `候选渠道 #${idx + 1}`),
    channelLabel: String(raw.channelLabel || raw.channelCode || (raw.channelId ? `渠道 #${raw.channelId}` : '')),
    inputPrice,
    inputPriceUnit: String(raw.inputPriceUnit || '元/1M tokens'),
    peakMarginPct,
    offPeakMarginPct,
    realCacheHitPct,
    ttftMs,
    tps,
    promptIntegrity: String(raw.promptIntegrity || (promptIntegrityOk ? '100% 完整' : '提示词丢失')),
    promptIntegrityOk,
    tailFrameCompatibility: String(raw.tailFrameCompatibility || (stopFrameOk ? '尾帧完整' : '缺 message_stop')),
    stopFrameOk,
    passedAllProbes,
    recommended: Boolean(raw.recommended),
    notes: String(raw.notes || raw.probeSummary || ''),
  }
}

function buildEvidenceEntries(signalInfo, artifact, probeType) {
  const explicit = Array.isArray(artifact?.signal?.evidence)
    ? artifact.signal.evidence
    : Array.isArray(artifact?.evidence)
      ? artifact.evidence
      : null

  if (explicit && explicit.length > 0) {
    return explicit.map((item) => ({
      label: String(item.label || item.key || '指标'),
      value: String(item.value ?? '-'),
      tone: String(item.tone || 'neutral'),
    }))
  }

  const p = {
    ...(signalInfo?.latestPayload || {}),
    ...(artifact?.signal?.metrics || {}),
  }
  const entries = []
  if (p.channelId !== undefined) entries.push({ label: '受影响渠道', value: `#${p.channelId}`, tone: 'neutral' })
  if (p.model) entries.push({ label: '受影响模型', value: String(p.model), tone: 'neutral' })
  if (p.ttftMs !== undefined) {
    entries.push({
      label: '实测首字 (TTFT)',
      value: `${p.ttftMs} ms`,
      tone: Number(p.ttftMs) > 2500 ? 'critical' : 'neutral',
    })
  }
  if (p.tps !== undefined) entries.push({ label: '平均吐字', value: `${p.tps} tok/s`, tone: 'neutral' })
  if (p.cacheHitPct !== undefined || p.observedCachePct !== undefined) {
    const val = p.observedCachePct ?? p.cacheHitPct
    entries.push({
      label: '实测真缓存率',
      value: `${val}%`,
      tone: Number(val) < 20 ? 'critical' : 'warn',
    })
  }
  if (p.baselineCachePct !== undefined) {
    entries.push({ label: '基线缓存率', value: `${p.baselineCachePct}%`, tone: 'neutral' })
  }
  if (p.missingStopCount !== undefined) {
    entries.push({
      label: '缺尾帧次数',
      value: String(p.missingStopCount),
      tone: Number(p.missingStopCount) > 0 ? 'critical' : 'neutral',
    })
  }
  if (p.dropRatePct !== undefined) {
    entries.push({
      label: '系统提示词丢失率',
      value: `${p.dropRatePct}%`,
      tone: Number(p.dropRatePct) > 0 ? 'critical' : 'neutral',
    })
  }
  if (p.errorRatePct !== undefined) {
    entries.push({ label: '异常比例', value: `${p.errorRatePct}%`, tone: 'warn' })
  }
  if (p.message || p.summary) {
    entries.push({ label: '探针摘要', value: String(p.message || p.summary), tone: 'neutral' })
  }
  if (entries.length === 0) {
    const meta = PROBE_TYPE_META[probeType] || PROBE_TYPE_META.missing_message_stop
    entries.push({ label: '异常特征', value: meta.summaryLabel, tone: meta.tone })
  }
  return entries
}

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
  const opsCardOverlay = gateCard?.opsDecision && typeof gateCard.opsDecision === 'object'
    ? gateCard.opsDecision
    : {}
  const mergedArtifact = { ...opsCardOverlay, ...artifact }

  const cardResponses = events.filter(
    (e) =>
      e?.payload?.kind === 'card_response' &&
      (!gateCardId || e.payload.cardId === gateCardId),
  )
  const latestResponseEvent = cardResponses[cardResponses.length - 1] || null

  const callbackEvents = events.filter(
    (e) =>
      e?.actor?.role === 'system' &&
      e?.payload?.kind === 'text' &&
      e?.payload?.meta?.callbackStatus,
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
    const key = entry.eventId || `${entry.occurredAt || ''}:${entry.traceId || ''}:${entry.occurrenceCount || ''}`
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
  for (const item of Array.isArray(mergedArtifact.signal?.timeline) ? mergedArtifact.signal.timeline : []) {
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
    mergedArtifact.candidateVendors ||
    mergedArtifact.vendors ||
    mergedArtifact.candidates ||
    []
  const vendors = (Array.isArray(rawVendors) ? rawVendors : [])
    .map(normalizeVendorRow)
    .filter(Boolean)

  const rawDiff = mergedArtifact.routeDiff || mergedArtifact.proposedDiff || {}
  const diffLines = Array.isArray(rawDiff.diffLines)
    ? rawDiff.diffLines.map((line) => String(line))
    : []
  if (diffLines.length === 0 && (rawDiff.before || rawDiff.after)) {
    if (rawDiff.before) diffLines.push(`- ${typeof rawDiff.before === 'string' ? rawDiff.before : JSON.stringify(rawDiff.before)}`)
    if (rawDiff.after) diffLines.push(`+ ${typeof rawDiff.after === 'string' ? rawDiff.after : JSON.stringify(rawDiff.after)}`)
  }

  const rawRollback = mergedArtifact.rollbackPlan || {}
  const rollbackSteps = Array.isArray(rawRollback.steps)
    ? rawRollback.steps.map((s) => String(s))
    : []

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
  } else if (mergedArtifact.approvalStatus && APPROVAL_STATUS_LABELS[mergedArtifact.approvalStatus]) {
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

  return {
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
      summary: String(rawDiff.summary || '待运维团队生成拟变更路由 Diff'),
      before: rawDiff.before || null,
      after: rawDiff.after || null,
      diffLines,
      affectedModels: Array.isArray(rawDiff.affectedModels) ? rawDiff.affectedModels : [],
    },
    rollbackPlan: {
      summary: String(rawRollback.summary || '审批驳回或异常回退时保持原渠道权重不变'),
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
      title: gateCard?.title || '供给路由变更审批门禁',
      summary: resolveOpsApprovalSummary({
        approvalStatus,
        rawSummary: gateCard?.summary || '',
      }),
      status: approvalStatus,
      statusLabel: APPROVAL_STATUS_LABELS[approvalStatus] || approvalStatus,
      isOpenGate,
      isRecoveredUpstream,
      shadowBlocked: delegationLevel === 'shadow',
      reason:
        latestResponseEvent?.payload?.comment ||
        mergedArtifact.operatorAudit?.reason ||
        '',
      operatorName:
        latestResponseEvent?.actor?.name ||
        mergedArtifact.operatorAudit?.operatorName ||
        '',
      decidedAt:
        latestResponseEvent?.createdAt ||
        mergedArtifact.operatorAudit?.decidedAt ||
        '',
      callbackSummary: latestCallbackEvent?.payload?.body || '',
    },
    rawProbeFiles,
  }
}

export function filterAndSortVendors(
  vendors = [],
  {
    searchQuery = '',
    onlyPassed = false,
    onlyRecommended = false,
    sortKey = 'realCacheHitPct',
    sortDir = 'desc',
  } = {},
) {
  const q = String(searchQuery || '').trim().toLowerCase()
  const filtered = (Array.isArray(vendors) ? vendors : []).filter((v) => {
    if (onlyPassed && !v.passedAllProbes) return false
    if (onlyRecommended && !v.recommended) return false
    if (q) {
      const hay = `${v.vendorName} ${v.channelLabel} ${v.notes}`.toLowerCase()
      if (!hay.includes(q)) return false
    }
    return true
  })

  const dir = sortDir === 'asc' ? 1 : -1
  const sorted = [...filtered].sort((a, b) => {
    const av = a[sortKey]
    const bv = b[sortKey]
    if (av === bv) return a.vendorName.localeCompare(b.vendorName, 'zh-CN')
    if (av === null || av === undefined) return 1
    if (bv === null || bv === undefined) return -1
    if (typeof av === 'boolean' && typeof bv === 'boolean') {
      return (Number(av) - Number(bv)) * dir
    }
    if (typeof av === 'number' && typeof bv === 'number') {
      return (av - bv) * dir
    }
    return String(av).localeCompare(String(bv), 'zh-CN') * dir
  })

  return sorted
}

function makeEl(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

function formatPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—'
  return `${Number(val).toFixed(1)}%`
}

function formatPrice(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—'
  return `¥${Number(val).toFixed(1)}`
}

export const opsCanvasViewer = {
  id: 'ops-canvas',
  pluginId: 'ops-canvas',
  label: '供给运维决策画布',
  priority: 120,
  match(file, ctx) {
    if (ctx?.definition?.canvasPluginId !== 'ops-canvas') return false
    if (!file) return false
    if (file.isVirtualOpsCanvas) return true
    const name = String(file.filename || '').toLowerCase()
    if (name.endsWith('.ops.json') || name === 'ops-decision.json') return true
    if (file.area === 'deliverables' && name.endsWith('.json')) return true
    return false
  },
  async mount(container, initialCtx) {
    let currentCtx = initialCtx
    let parsedArtifact = null

    async function loadArtifactIfRealFile(ctx) {
      if (!ctx?.file || ctx.file.isVirtualOpsCanvas) {
        parsedArtifact = null
        return
      }
      try {
        const rawText = await ctx.fetchFileText(ctx.file.id)
        const parsed = JSON.parse(rawText)
        if (parsed && typeof parsed === 'object') {
          parsedArtifact = parsed
        }
      } catch {
        parsedArtifact = null
      }
    }

    await loadArtifactIfRealFile(currentCtx)

    const viewState = {
      searchQuery: '',
      onlyPassed: false,
      onlyRecommended: false,
      sortKey: 'realCacheHitPct',
      sortDir: 'desc',
      reasonDraft: '',
      submittingAction: null,
      errorMessage: '',
    }

    const root = makeEl('div', 'ops-canvas-root')
    container.replaceChildren(root)

    function syncToolbarActions() {
      const actionsEl = currentCtx?.toolbarActionsEl
      if (!actionsEl) return
      actionsEl.replaceChildren()
      if (currentCtx?.file && !currentCtx.file.isVirtualOpsCanvas) {
        const dlLink = makeEl('a', 'canvas-tool-btn ops-download-json-btn', '下载决策 JSON')
        dlLink.id = 'btn-canvas-download'
        dlLink.href = currentCtx.getDownloadUrl(currentCtx.file.id)
        dlLink.target = '_blank'
        dlLink.rel = 'noopener'
        dlLink.setAttribute('download', '')
        actionsEl.appendChild(dlLink)
      }
    }

    function renderAll() {
      const data = normalizeOpsCanvasData(currentCtx, parsedArtifact)
      syncToolbarActions()

      const frag = document.createDocumentFragment()

      // 1. Security & Delegation Header Bar
      const secBar = makeEl('section', 'ops-security-bar')
      secBar.setAttribute('aria-label', '安全边界与放权级别')

      const secLeft = makeEl('div', 'ops-security-badges')
      const delBadge = makeEl(
        'span',
        `ops-badge ops-badge-delegation level-${data.security.delegationLevel}`,
        data.security.delegationLabel,
      )
      secLeft.appendChild(delBadge)

      if (data.security.zeroSecretIsolated) {
        secLeft.appendChild(makeEl('span', 'ops-badge ops-badge-secret', '零生产密钥隔离'))
      }

      function buildStateFlowEl() {
        const flow = makeEl('div', 'ops-state-flow')
        const steps = data.approval.isRecoveredUpstream
          ? [
              { id: 'pending', label: '待审批' },
              { id: 'recovered_upstream', label: '已上游恢复' },
            ]
          : [
              { id: 'pending', label: '待审批' },
              {
                id: data.approval.status === 'rejected' ? 'rejected' : 'approved',
                label: data.approval.status === 'rejected' ? '已驳回' : '已批准',
              },
              { id: 'callback_sent', label: '已回执' },
            ]

        steps.forEach((step, idx) => {
          if (idx > 0) {
            flow.appendChild(makeEl('span', 'ops-flow-sep', '→'))
          }
          const isActive =
            data.approval.status === step.id ||
            (data.approval.status === 'callback_failed' && step.id === 'approved')
          const pill = makeEl(
            'span',
            `ops-flow-step${isActive ? ` is-active status-${data.approval.status}` : ''}`,
            step.label,
          )
          flow.appendChild(pill)
        })
        return flow
      }

      const secFlow = buildStateFlowEl()

      secBar.append(secLeft, secFlow)
      frag.appendChild(secBar)

      // 2. Failure Signal Evidence Card (#ops-signal-card)
      const sigCard = makeEl('section', 'ops-panel ops-signal-card')
      sigCard.id = 'ops-signal-card'

      const sigHead = makeEl('div', 'ops-panel-head is-wrap')
      const sigTitleGroup = makeEl('div', 'ops-signal-title-group')
      const sevPill = makeEl(
        'span',
        `ops-severity-pill severity-${data.signal.severity}`,
        SEVERITY_LABELS[data.signal.severity] || data.signal.severity,
      )
      const probePill = makeEl(
        'span',
        `ops-probe-pill tone-${data.signal.probeMeta.tone}`,
        `${data.signal.probeMeta.label} (${data.signal.probeMeta.code})`,
      )
      const occBadge = makeEl(
        'span',
        'ops-occurrence-pill',
        `共 ${data.signal.occurrenceCount} 次告警`,
      )
      occBadge.id = 'ops-occurrence-count'
      occBadge.dataset.count = String(data.signal.occurrenceCount)
      sigTitleGroup.append(sevPill, probePill, occBadge)

      const rawProbeBtn = makeEl('button', 'ops-btn-subtle', '查看原始探针日志')
      rawProbeBtn.type = 'button'
      rawProbeBtn.id = 'btn-ops-raw-probe'
      rawProbeBtn.addEventListener('click', () => {
        if (data.rawProbeFiles.length > 0 && currentCtx?.openFile) {
          void currentCtx.openFile(data.rawProbeFiles[0].id)
        } else {
          currentCtx?.openSpaceDrawer?.('project')
        }
      })
      sigHead.append(sigTitleGroup, rawProbeBtn)
      sigCard.appendChild(sigHead)

      const sigSummary = makeEl('p', 'ops-signal-summary', data.signal.probeMeta.summaryLabel)
      sigCard.appendChild(sigSummary)

      const sigMetaGrid = makeEl('div', 'ops-meta-strip')
      const metaFields = [
        { label: '事件类型', value: data.signal.eventType, wide: false },
        { label: '告警对象', value: data.signal.subject, wide: false },
        { label: '合单键', value: data.signal.dedupeKey, wide: true },
        { label: 'Trace ID', value: data.signal.traceId, wide: true },
      ]
      for (const field of metaFields) {
        const cell = makeEl('div', `ops-meta-cell${field.wide ? ' is-wide' : ''}`)
        const valEl = makeEl('code', 'ops-meta-val', String(field.value || '-'))
        valEl.title = String(field.value || '-')
        cell.append(
          makeEl('span', 'ops-meta-label', field.label),
          valEl,
        )
        sigMetaGrid.appendChild(cell)
      }
      sigCard.appendChild(sigMetaGrid)

      const evGrid = makeEl('div', 'ops-evidence-grid')
      for (const ev of data.signal.evidence) {
        const tile = makeEl('div', `ops-evidence-tile tone-${ev.tone}`)
        tile.append(
          makeEl('div', 'ops-evidence-label', ev.label),
          makeEl('div', 'ops-evidence-value', ev.value),
        )
        evGrid.appendChild(tile)
      }
      sigCard.appendChild(evGrid)

      const tlHead = makeEl(
        'div',
        'ops-subhead',
        `合单发生时间线（共 ${data.signal.occurrenceCount} 次）`,
      )
      const tlList = makeEl('div', 'ops-occurrence-timeline')
      tlList.id = 'ops-occurrence-timeline'
      if (data.signal.timeline.length === 0) {
        tlList.appendChild(makeEl('div', 'ops-empty-muted', '暂无合单时间线明细'))
      } else {
        for (const item of data.signal.timeline) {
          const row = makeEl('div', 'ops-tl-row')
          const badge = makeEl(
            'span',
            `ops-tl-tag${item.coalesced ? ' is-coalesced' : ''}`,
            item.coalesced ? '合单追加' : '首次建单',
          )
          const evTypeEl = makeEl('code', 'ops-tl-code', item.eventType)
          const traceEl = makeEl('code', 'ops-tl-trace', item.traceId)
          const timeEl = makeEl(
            'span',
            'ops-tl-time',
            formatFullTime(item.occurredAt) || formatTime(item.occurredAt) || '-',
          )
          row.append(badge, evTypeEl, traceEl, timeEl)
          if (item.summary) {
            row.appendChild(makeEl('span', 'ops-tl-summary', item.summary))
          }
          tlList.appendChild(row)
        }
      }
      sigCard.append(tlHead, tlList)
      frag.appendChild(sigCard)

      // 3. Candidate Vendor Empirical Comparison Table (#ops-vendor-table)
      const vendorSection = makeEl('section', 'ops-panel ops-vendor-section')
      const vendorHead = makeEl('div', 'ops-panel-head is-wrap')
      vendorHead.appendChild(makeEl('h3', 'ops-panel-title', '候选商家实测对比表'))

      const controls = makeEl('div', 'ops-table-controls')
      const searchInput = makeEl('input', 'ops-search-input')
      searchInput.id = 'ops-vendor-search'
      searchInput.type = 'text'
      searchInput.placeholder = '筛选商家或渠道…'
      searchInput.value = viewState.searchQuery
      searchInput.addEventListener('input', (e) => {
        viewState.searchQuery = e.target.value || ''
        renderVendorTableBody(data.vendors)
      })

      const passedLabel = makeEl('label', 'ops-toggle-chip')
      const passedCb = document.createElement('input')
      passedCb.type = 'checkbox'
      passedCb.id = 'ops-filter-passed'
      passedCb.checked = viewState.onlyPassed
      passedCb.addEventListener('change', (e) => {
        viewState.onlyPassed = Boolean(e.target.checked)
        renderVendorTableBody(data.vendors)
      })
      passedLabel.append(passedCb, makeEl('span', '', '仅看通过全部探针'))

      const recLabel = makeEl('label', 'ops-toggle-chip')
      const recCb = document.createElement('input')
      recCb.type = 'checkbox'
      recCb.id = 'ops-filter-recommended'
      recCb.checked = viewState.onlyRecommended
      recCb.addEventListener('change', (e) => {
        viewState.onlyRecommended = Boolean(e.target.checked)
        renderVendorTableBody(data.vendors)
      })
      recLabel.append(recCb, makeEl('span', '', '仅看推荐'))

      controls.append(searchInput, passedLabel, recLabel)
      vendorHead.appendChild(controls)
      vendorSection.appendChild(vendorHead)

      const columns = [
        { key: 'vendorName', label: '商家 / 渠道', numeric: false },
        { key: 'inputPrice', label: '进价', numeric: true },
        { key: 'peakMarginPct', label: '高峰毛利', numeric: true },
        { key: 'offPeakMarginPct', label: '闲时毛利', numeric: true },
        { key: 'realCacheHitPct', label: '2轮实测真缓存%', numeric: true },
        { key: 'ttftMs', label: '首字/吐字', numeric: true },
        { key: 'promptIntegrityOk', label: '提示词完整性', numeric: false },
        { key: 'stopFrameOk', label: '尾帧兼容性', numeric: false },
      ]

      const mobileSortBar = makeEl('div', 'ops-mobile-sortbar')
      const mobileSortChips = makeEl('div', 'ops-mobile-sort-chips')
      const mobileSortKeys = [
        { key: 'realCacheHitPct', label: '2轮实测真缓存%' },
        { key: 'inputPrice', label: '进价' },
        { key: 'peakMarginPct', label: '高峰毛利' },
        { key: 'offPeakMarginPct', label: '闲时毛利' },
        { key: 'ttftMs', label: '首字/吐字' },
        { key: 'promptIntegrityOk', label: '提示词完整性' },
        { key: 'stopFrameOk', label: '尾帧兼容性' },
      ]
      for (const item of mobileSortKeys) {
        const isCurrent = viewState.sortKey === item.key
        const chipBtn = makeEl(
          'button',
          `ops-mobile-sort-chip${isCurrent ? ' is-active' : ''}`,
          `${item.label} ${isCurrent ? (viewState.sortDir === 'asc' ? '↑' : '↓') : '↕'}`,
        )
        chipBtn.type = 'button'
        chipBtn.dataset.sortKey = item.key
        chipBtn.addEventListener('click', () => {
          if (viewState.sortKey === item.key) {
            viewState.sortDir = viewState.sortDir === 'desc' ? 'asc' : 'desc'
          } else {
            viewState.sortKey = item.key
            viewState.sortDir = item.key === 'inputPrice' || item.key === 'ttftMs' ? 'asc' : 'desc'
          }
          renderAll()
        })
        mobileSortChips.appendChild(chipBtn)
      }
      mobileSortBar.appendChild(mobileSortChips)
      vendorSection.appendChild(mobileSortBar)

      const tableScroll = makeEl('div', 'ops-table-wrap ops-table-scroll')
      const table = makeEl('table', 'ops-vendor-table')
      table.id = 'ops-vendor-table'

      const thead = document.createElement('thead')
      const headTr = document.createElement('tr')
      for (const col of columns) {
        const th = makeEl(
          'th',
          `${col.numeric ? 'ops-num-col is-num' : ''}${col.key === 'realCacheHitPct' ? ' is-cache-col' : ''}`.trim(),
        )
        const sortBtn = makeEl('button', 'ops-sort-btn ops-th-btn')
        sortBtn.type = 'button'
        sortBtn.dataset.sortKey = col.key
        const isCurrent = viewState.sortKey === col.key
        sortBtn.classList.toggle('is-sorted', isCurrent)
        const labelSpan = makeEl('span', '', col.label)
        const arrowSpan = makeEl(
          'span',
          `ops-sort-icon${isCurrent ? ' is-active' : ''}`,
          isCurrent ? (viewState.sortDir === 'asc' ? '↑' : '↓') : '↕',
        )
        sortBtn.append(labelSpan, arrowSpan)
        sortBtn.addEventListener('click', () => {
          if (viewState.sortKey === col.key) {
            viewState.sortDir = viewState.sortDir === 'desc' ? 'asc' : 'desc'
          } else {
            viewState.sortKey = col.key
            viewState.sortDir = col.key === 'inputPrice' || col.key === 'ttftMs' ? 'asc' : 'desc'
          }
          renderAll()
        })
        th.appendChild(sortBtn)
        headTr.appendChild(th)
      }
      thead.appendChild(headTr)
      table.appendChild(thead)

      const tbody = document.createElement('tbody')
      table.appendChild(tbody)

      function renderVendorTableBody(vendors) {
        tbody.replaceChildren()
        if (vendors.length === 0) {
          const emptyTr = document.createElement('tr')
          const td = document.createElement('td')
          td.setAttribute('colspan', String(columns.length))
          td.className = 'ops-table-empty'
          td.textContent = '等待商家探针验真员写入候选对比矩阵…'
          emptyTr.appendChild(td)
          tbody.appendChild(emptyTr)
          return
        }
        const rows = filterAndSortVendors(vendors, viewState)
        if (rows.length === 0) {
          const emptyTr = document.createElement('tr')
          const td = document.createElement('td')
          td.setAttribute('colspan', String(columns.length))
          td.className = 'ops-table-empty'
          td.textContent = '当前筛选条件下无匹配候选商家'
          emptyTr.appendChild(td)
          tbody.appendChild(emptyTr)
          return
        }
        for (const v of rows) {
          const tr = makeEl('tr', `ops-vendor-row${v.recommended ? ' is-recommended' : ''}`)
          tr.dataset.vendorId = v.id

          const tdName = makeEl('td', 'ops-td-vendor')
          tdName.setAttribute('data-label', '商家 / 渠道')
          const nameMain = makeEl('div', 'ops-vendor-name', v.vendorName)
          tdName.appendChild(nameMain)
          const subLine = makeEl('div', 'ops-vendor-sub')
          const cleanChanLabel = v.recommended
            ? v.channelLabel.replace(/\s*[·|]\s*主力推荐/g, '').trim()
            : v.channelLabel
          if (cleanChanLabel) subLine.appendChild(makeEl('span', '', cleanChanLabel))
          if (v.recommended) subLine.appendChild(makeEl('span', 'ops-rec-pill', '推荐'))
          if (v.passedAllProbes) {
            subLine.appendChild(makeEl('span', 'ops-pass-pill', '全探针通过'))
          } else {
            subLine.appendChild(makeEl('span', 'ops-fail-pill', '探针未通过'))
          }
          tdName.appendChild(subLine)

          const tdPrice = makeEl('td', 'ops-num', formatPrice(v.inputPrice))
          tdPrice.setAttribute('data-label', '进价')
          const tdPeak = makeEl('td', 'ops-num', formatPct(v.peakMarginPct))
          tdPeak.setAttribute('data-label', '高峰毛利')
          const tdOffPeak = makeEl('td', 'ops-num', formatPct(v.offPeakMarginPct))
          tdOffPeak.setAttribute('data-label', '闲时毛利')
          const cacheToneClass =
            v.realCacheHitPct === null
              ? ''
              : v.realCacheHitPct >= 60
                ? 'is-good'
                : v.realCacheHitPct < 30
                  ? 'is-bad'
                  : 'is-warn'
          const tdCache = makeEl('td', `ops-num ${cacheToneClass}`, formatPct(v.realCacheHitPct))
          tdCache.setAttribute('data-label', '2轮实测真缓存%')
          const latencyText =
            v.ttftMs !== null || v.tps !== null
              ? `${v.ttftMs !== null ? `${v.ttftMs}ms` : '—'} / ${v.tps !== null ? `${v.tps} t/s` : '—'}`
              : '—'
          const tdLatency = makeEl('td', 'ops-num', latencyText)
          tdLatency.setAttribute('data-label', '首字/吐字')

          const tdPrompt = makeEl('td')
          tdPrompt.setAttribute('data-label', '提示词完整性')
          tdPrompt.appendChild(
            makeEl(
              'span',
              `ops-bool-pill ${v.promptIntegrityOk ? 'is-ok' : 'is-bad'}`,
              v.promptIntegrity,
            ),
          )

          const tdStop = makeEl('td')
          tdStop.setAttribute('data-label', '尾帧兼容性')
          tdStop.appendChild(
            makeEl(
              'span',
              `ops-bool-pill ${v.stopFrameOk ? 'is-ok' : 'is-bad'}`,
              v.tailFrameCompatibility,
            ),
          )

          tr.append(tdName, tdPrice, tdPeak, tdOffPeak, tdCache, tdLatency, tdPrompt, tdStop)
          tbody.appendChild(tr)
        }
      }

      renderVendorTableBody(data.vendors)
      tableScroll.appendChild(table)
      vendorSection.appendChild(tableScroll)
      frag.appendChild(vendorSection)

      // 4. Proposed Route Diff & One-Click Rollback Plan Preview
      const planGrid = makeEl('div', 'ops-plan-grid')

      const diffPanel = makeEl('section', 'ops-panel ops-diff-panel')
      diffPanel.id = 'ops-route-diff'
      diffPanel.appendChild(makeEl('h3', 'ops-panel-title', '拟变更路由 Diff 预览'))
      diffPanel.appendChild(makeEl('p', 'ops-panel-sub', data.routeDiff.summary))
      if (data.routeDiff.diffLines.length > 0) {
        const pre = makeEl('div', 'ops-diff-lines')
        for (const line of data.routeDiff.diffLines) {
          const cls = line.startsWith('+')
            ? 'ops-diff-line is-add'
            : line.startsWith('-')
              ? 'ops-diff-line is-del'
              : 'ops-diff-line'
          pre.appendChild(makeEl('div', cls, line))
        }
        diffPanel.appendChild(pre)
      } else {
        diffPanel.appendChild(makeEl('div', 'ops-empty-muted', '暂无路由 Diff 条目'))
      }

      const rollbackPanel = makeEl('section', 'ops-panel ops-rollback-panel')
      rollbackPanel.id = 'ops-rollback-plan'
      rollbackPanel.appendChild(makeEl('h3', 'ops-panel-title', '一键回滚预案'))
      rollbackPanel.appendChild(makeEl('p', 'ops-panel-sub', data.rollbackPlan.summary))
      if (data.rollbackPlan.estimatedRtoSeconds !== null || data.rollbackPlan.targetChannelId !== null) {
        const rMeta = makeEl('div', 'ops-rollback-meta')
        if (data.rollbackPlan.targetChannelId !== null) {
          rMeta.appendChild(makeEl('span', 'ops-meta-pill', `回滚目标渠道 #${data.rollbackPlan.targetChannelId}`))
        }
        if (data.rollbackPlan.estimatedRtoSeconds !== null) {
          rMeta.appendChild(makeEl('span', 'ops-meta-pill', `预计恢复时间 ${data.rollbackPlan.estimatedRtoSeconds}s`))
        }
        rollbackPanel.appendChild(rMeta)
      }
      if (data.rollbackPlan.steps.length > 0) {
        const ol = makeEl('ol', 'ops-rollback-steps')
        for (const s of data.rollbackPlan.steps) {
          ol.appendChild(makeEl('li', '', s))
        }
        rollbackPanel.appendChild(ol)
      }

      planGrid.append(diffPanel, rollbackPanel)
      frag.appendChild(planGrid)

      // 5. Human Approval Gate Panel (#ops-approval-panel)
      const approvalPanel = makeEl('section', 'ops-panel ops-approval-panel')
      approvalPanel.id = 'ops-approval-panel'

      const isDecided =
        data.approval.status !== 'pending' || data.approval.isRecoveredUpstream

      const appHead = makeEl('div', 'ops-panel-head')
      appHead.appendChild(makeEl('h3', 'ops-panel-title', data.approval.title))
      if (!isDecided) {
        const appBadge = makeEl(
          'span',
          `ops-badge ops-badge-status status-${data.approval.status}`,
          data.approval.statusLabel,
        )
        appHead.appendChild(appBadge)
      }
      approvalPanel.appendChild(appHead)
      if (data.approval.status !== 'pending') {
        const panelFlow = buildStateFlowEl()
        panelFlow.classList.add('ops-approval-flow')
        approvalPanel.appendChild(panelFlow)
      }
      approvalPanel.appendChild(
        makeEl(
          'p',
          'ops-panel-sub',
          isDecided
            ? data.approval.isRecoveredUpstream
              ? '上游探针已恢复正常，原待审批处置方案已自动归档失效。'
              : '以下为本次受审计执行与留痕摘要：'
            : '请核对候选商家对比矩阵、路由 Diff 与回滚预案，填写审批意见后决定是否放行。',
        ),
      )

      if (isDecided) {
        const receipt = makeEl('div', 'ops-approval-receipt')
        receipt.setAttribute('role', 'region')
        receipt.setAttribute('aria-label', '审批审计回执')

        const actionDecision = data.approval.isRecoveredUpstream
          ? { value: '上游恢复自动失效', tone: 'recovered_upstream' }
          : data.approval.status === 'rejected'
            ? { value: '驳回/维持现状', tone: 'rejected' }
            : { value: '批准执行', tone: 'approved' }
        const receiptRows = [
          { label: '审批结果', value: actionDecision.value, tone: actionDecision.tone },
        ]
        if (data.approval.operatorName) {
          receiptRows.push({ label: '操作员', value: data.approval.operatorName })
        }
        if (data.approval.decidedAt) {
          receiptRows.push({ label: '处置时间', value: formatFullTime(data.approval.decidedAt) })
        }
        if (data.approval.reason) {
          const formattedReason = String(data.approval.reason).replace(/([渠道至])\s+#(\d+)/g, '$1\u00A0#$2')
          receiptRows.push({ label: '审批理由', value: formattedReason })
        }
        if (data.approval.status === 'callback_sent') {
          receiptRows.push({ label: '回执状态', value: 'HTTP 200 · Webhook 签名回调已签收', tone: 'callback_sent' })
        } else if (data.approval.status === 'callback_failed') {
          receiptRows.push({ label: '回执状态', value: data.approval.callbackSummary || '回调投递失败', tone: 'callback_failed' })
        } else if (data.approval.isRecoveredUpstream) {
          receiptRows.push({ label: '归档说明', value: '探针自愈触发门禁自动失效', tone: 'recovered_upstream' })
        }

        for (const rowData of receiptRows) {
          const rowEl = makeEl('div', 'ops-receipt-row')
          rowEl.append(
            makeEl('span', 'ops-receipt-label', rowData.label),
            makeEl(
              'span',
              `ops-receipt-val${rowData.tone ? ` tone-${rowData.tone}` : ''}`,
              rowData.value,
            ),
          )
          receipt.appendChild(rowEl)
        }
        approvalPanel.appendChild(receipt)
      } else {
        if (!data.approval.cardId) {
          approvalPanel.appendChild(
            makeEl('div', 'ops-waiting-notice', '等待协作专才完成取证并提交审批门禁卡后即可执行审批。'),
          )
        }

        const reasonInput = makeEl('textarea', 'ops-approval-reason')
        reasonInput.id = 'ops-approval-reason'
        reasonInput.rows = 2
        reasonInput.placeholder = '输入审批理由或操作备注（审计留痕）…'
        reasonInput.value = viewState.reasonDraft || data.approval.reason || ''
        const controlsDisabled =
          !data.approval.isOpenGate || Boolean(viewState.submittingAction)
        reasonInput.disabled = controlsDisabled
        reasonInput.addEventListener('input', (e) => {
          viewState.reasonDraft = e.target.value || ''
        })
        approvalPanel.appendChild(reasonInput)

        const errEl = makeEl(
          'p',
          `error-text${viewState.errorMessage ? '' : ' hidden'}`,
          viewState.errorMessage || '',
        )
        errEl.id = 'ops-approval-error'
        approvalPanel.appendChild(errEl)

        const btnRow = makeEl('div', 'ops-approval-actions')
        const approveBtn = makeEl(
          'button',
          'btn btn-primary btn-touch',
          viewState.submittingAction === 'approve' ? '正在批准…' : '批准执行',
        )
        approveBtn.type = 'button'
        approveBtn.id = 'btn-ops-approve'
        approveBtn.disabled = controlsDisabled || data.approval.shadowBlocked
        if (data.approval.shadowBlocked) {
          approveBtn.title = 'Shadow 模式（只查不动）下禁止批准执行'
        }
        approveBtn.addEventListener('click', async () => {
          if (!data.approval.cardId || !currentCtx?.respondToCard) return
          viewState.errorMessage = ''
          viewState.submittingAction = 'approve'
          renderAll()
          try {
            await currentCtx.respondToCard(data.approval.cardId, {
              action: 'approve',
              comment: viewState.reasonDraft.trim() || undefined,
            })
          } catch (err) {
            viewState.errorMessage = err?.message || '批准执行失败'
          } finally {
            viewState.submittingAction = null
            renderAll()
          }
        })

        const rejectBtn = makeEl(
          'button',
          'btn btn-soft-danger btn-touch',
          viewState.submittingAction === 'reject' ? '正在驳回…' : '驳回/维持现状',
        )
        rejectBtn.type = 'button'
        rejectBtn.id = 'btn-ops-reject'
        rejectBtn.disabled = controlsDisabled
        rejectBtn.addEventListener('click', async () => {
          if (!data.approval.cardId || !currentCtx?.respondToCard) return
          const reason = viewState.reasonDraft.trim()
          if (data.security.requireReasonOnReject && !reason) {
            viewState.errorMessage = '请先填写驳回理由。'
            renderAll()
            return
          }
          viewState.errorMessage = ''
          viewState.submittingAction = 'reject'
          renderAll()
          try {
            await currentCtx.respondToCard(data.approval.cardId, {
              action: 'reject',
              comment: reason || undefined,
            })
          } catch (err) {
            viewState.errorMessage = err?.message || '驳回操作失败'
          } finally {
            viewState.submittingAction = null
            renderAll()
          }
        })

        btnRow.append(approveBtn, rejectBtn)
        approvalPanel.appendChild(btnRow)
      }
      frag.appendChild(approvalPanel)

      root.replaceChildren(frag)
    }

    renderAll()

    return {
      updateContext(nextCtx) {
        currentCtx = { ...currentCtx, ...nextCtx }
        renderAll()
      },
      destroy() {
        root.replaceChildren()
      },
    }
  },
}

export function registerOpsViewers(registerFn) {
  if (typeof registerFn !== 'function') return
  registerFn(opsCanvasViewer)
}
