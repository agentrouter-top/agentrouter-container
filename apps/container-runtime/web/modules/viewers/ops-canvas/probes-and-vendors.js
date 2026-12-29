// Probe metadata, vendor row normalization/filtering, evidence builder, and pure DOM helpers.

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

export const SEVERITY_LABELS = {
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

export function toFiniteNumber(val, fallback = null) {
  if (val === null || val === undefined || val === '') return fallback
  const n = Number(val)
  return Number.isFinite(n) ? n : fallback
}

export function normalizeVendorRow(raw, idx) {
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
    channelLabel: String(
      raw.channelLabel || raw.channelCode || (raw.channelId ? `渠道 #${raw.channelId}` : ''),
    ),
    inputPrice,
    inputPriceUnit: String(raw.inputPriceUnit || '元/1M tokens'),
    peakMarginPct,
    offPeakMarginPct,
    realCacheHitPct,
    ttftMs,
    tps,
    promptIntegrity: String(raw.promptIntegrity || (promptIntegrityOk ? '100% 完整' : '提示词丢失')),
    promptIntegrityOk,
    tailFrameCompatibility: String(
      raw.tailFrameCompatibility || (stopFrameOk ? '尾帧完整' : '缺 message_stop'),
    ),
    stopFrameOk,
    passedAllProbes,
    recommended: Boolean(raw.recommended),
    notes: String(raw.notes || raw.probeSummary || ''),
  }
}

export function buildEvidenceEntries(signalInfo, artifact, probeType) {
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
  if (p.channelId !== undefined) {
    entries.push({ label: '受影响渠道', value: `#${p.channelId}`, tone: 'neutral' })
  }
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
  return [...filtered].sort((a, b) => {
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
}

export function makeEl(tag, className, text) {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined && text !== null) node.textContent = String(text)
  return node
}

export function formatPct(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—'
  return `${Number(val).toFixed(1)}%`
}

export function formatPrice(val) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return '—'
  return `¥${Number(val).toFixed(1)}`
}
