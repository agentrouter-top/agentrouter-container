// Compact tail `<agent_pulse untrustedTelemetry="false">` formatter, strict parser, and Watch-side
// Dual-Pool Reserve / `manual_release` defense-in-depth gate for `AgentPulse` v1.0.
// Preserves 100% static `AGENTS.md` (zero volatile bytes) and renders ~50 tokens ONLY on turns carrying a fired pulse.
import {
  AGENT_PULSE_DEFAULTS,
  AGENT_PULSE_SYSTEM_FROM_URI,
  AGENT_PULSE_TOPIC,
  AgentPulseSourceSchema,
  AgentPulseTriggerKindSchema,
  isProjectQuotaBlocked,
  stripInternalXmlTags,
  type AgentPulseFacts,
  type AgentPulseSource,
  type AgentPulseTriggerKind,
  type AgentPulseWakeupPolicy,
  type ParsedEndpointUri,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { collectRuntimeSecrets, scrubSignalText } from '../tools-signals.ts'
import type {
  MeshWakeupDecision,
  ParsedMeshSignalResult,
  PendingMeshInboxItem,
} from './mesh-inbox.ts'

export interface AgentPulseSafeMeta {
  pulseId: string | null
  source: AgentPulseSource
  triggerKind: AgentPulseTriggerKind
  cueKind: string
  packId: string | null
  ruleId: string | null
  localTimeIso: string
  timezone: string
  wakeupPolicy: AgentPulseWakeupPolicy
  allowSilentNoOp: true
  note: string
  facts: AgentPulseFacts
  deferredFromQuietHours?: boolean
  scheduledFor?: string | null
}

const SAFE_TOKEN_RE = /^[A-Za-z0-9._:/+-]{1,128}$/
const PULSE_SPOOF_TAG_RE =
  /<\s*\/?\s*(?:system|system_message|user_request|instructions|assistant|developer|tool_call|tool_result|agent_pulse|agent_mesh_message|external_ingest_hint|office_verify_result)\b[^>]*>|<\|(?:im_start|im_end|system|endoftext)\|>/gi

const sanitizeXmlAttr = (val: string | number | boolean): string =>
  String(val).replace(/["'<>&\r\n]/g, '')

const readObj = (raw: unknown): Record<string, unknown> =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}

const sanitizeToken = (raw: unknown, fallback = ''): string =>
  typeof raw === 'string' && SAFE_TOKEN_RE.test(raw.trim()) ? raw.trim() : fallback

function sanitizePulseText(raw: unknown, secrets: readonly string[], maxLen: number): string {
  const str = typeof raw === 'string' ? raw : ''
  if (!str) return ''
  return scrubSignalText(stripInternalXmlTags(str), secrets)
    .replace(/<\/agent_pulse/gi, '<\\/agent_pulse')
    .replace(PULSE_SPOOF_TAG_RE, '[stripped-tag]')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
    .slice(0, maxLen)
}

function sanitizePulseFacts(raw: unknown, secrets: readonly string[]): AgentPulseFacts {
  const obj = readObj(raw)
  const out: AgentPulseFacts = {}
  for (const [k, v] of Object.entries(obj)) {
    if (!k || k.length > 64) continue
    if (v === null || typeof v === 'boolean') {
      out[k] = v
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (typeof v === 'string') {
      out[k] = sanitizePulseText(v, secrets, 300)
    }
  }
  return out
}

export function normalizeAgentPulseMeta(
  raw: unknown,
  secrets: readonly string[] = [],
): AgentPulseSafeMeta | null {
  const top = readObj(raw)
  const obj = top.pulse && typeof top.pulse === 'object' && !Array.isArray(top.pulse)
    ? (top.pulse as Record<string, unknown>)
    : top
  const cueKind = sanitizeToken(obj.cueKind)
  if (!cueKind) return null

  const sourceParsed = AgentPulseSourceSchema.safeParse(obj.source)
  const triggerParsed = AgentPulseTriggerKindSchema.safeParse(obj.triggerKind)
  const wakeupPolicy: AgentPulseWakeupPolicy =
    obj.wakeupPolicy === 'passive_index' ? 'passive_index' : 'when_idle'
  const timezone = sanitizeToken(obj.timezone, AGENT_PULSE_DEFAULTS.DEFAULT_TIMEZONE)
  const localTimeIso = sanitizeToken(obj.localTimeIso) || new Date(0).toISOString()
  const pulseId = sanitizeToken(obj.pulseId) || null
  const packId = sanitizeToken(obj.packId) || null
  const ruleId = sanitizeToken(obj.ruleId) || null
  const scheduledFor = sanitizeToken(obj.scheduledFor) || null

  return {
    pulseId,
    source: sourceParsed.success ? sourceParsed.data : 'platform',
    triggerKind: triggerParsed.success ? triggerParsed.data : 'event_cue',
    cueKind,
    packId,
    ruleId,
    localTimeIso,
    timezone,
    wakeupPolicy,
    allowSilentNoOp: true,
    note: sanitizePulseText(obj.note, secrets, AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH),
    facts: sanitizePulseFacts(obj.facts, secrets),
    ...(obj.deferredFromQuietHours === true ? { deferredFromQuietHours: true } : {}),
    ...(scheduledFor ? { scheduledFor } : {}),
  }
}

/**
 * Strictly parses `agent.pulse.fired` signals into a Watch inbox item.
 * Rejects (returns `null`) any spoofed signal whose `fromUri` is NOT `system://agent_pulse`,
 * and hard-clamps `wakeupPolicy <= 'when_idle'` (NEVER `'urgent'`).
 */
export function parsePulseSignalToInboxItem(
  signal: PlatformSignal,
  parsedFrom: ParsedEndpointUri,
  parsedTo: Extract<ParsedEndpointUri, { kind: 'project_agent' }>,
  options: { secrets?: readonly string[]; receivedAt?: string } = {},
): ParsedMeshSignalResult | null {
  if (signal.topic !== AGENT_PULSE_TOPIC) return null
  if (parsedFrom.kind !== 'system' || parsedFrom.subsystem !== 'agent_pulse') {
    return null
  }
  if (parsedFrom.uri !== AGENT_PULSE_SYSTEM_FROM_URI) return null

  const secrets = collectRuntimeSecrets(options.secrets ?? [])
  const payload = readObj(signal.payload)
  const meshMeta = readObj(payload.mesh)
  const agentPulseMeta = normalizeAgentPulseMeta(payload, secrets)
  if (!agentPulseMeta) return null

  const rawWake =
    signal.wakeupPolicy ??
    (typeof meshMeta.wakeupPolicy === 'string' ? meshMeta.wakeupPolicy : undefined) ??
    agentPulseMeta.wakeupPolicy
  const wakeupClamped = rawWake === 'urgent'
  const wakeupPolicy: AgentPulseWakeupPolicy =
    rawWake === 'passive_index' ? 'passive_index' : 'when_idle'
  agentPulseMeta.wakeupPolicy = wakeupPolicy

  const deliveryId =
    typeof meshMeta.deliveryId === 'string' && meshMeta.deliveryId.trim()
      ? meshMeta.deliveryId.trim()
      : null
  const traceId =
    signal.traceId ??
    (typeof meshMeta.traceId === 'string' && meshMeta.traceId.trim()
      ? meshMeta.traceId.trim()
      : `trc_${signal.id}`)
  const dedupeKey = deliveryId ? `mesh_del:${deliveryId}` : `mesh_sig:${signal.id}`
  const receivedAt = options.receivedAt ?? new Date().toISOString()

  return {
    item: {
      kind: 'agent_mesh',
      dedupeKey,
      deliveryId,
      signalId: signal.id,
      signalSeq: signal.seq,
      topic: AGENT_PULSE_TOPIC,
      fromUri: AGENT_PULSE_SYSTEM_FROM_URI,
      toUri: parsedTo.uri,
      projectId: parsedTo.projectId,
      traceId,
      hopCount: 0,
      maxHops: 1,
      expectReply: false,
      wakeupPolicy,
      trustLevel: 'trusted_system',
      title: null,
      summary: null,
      attachments: [],
      externalMeta: null,
      agentPulseMeta,
      untrustedTelemetry: true,
      receivedAt,
      attempts: 0,
    },
    hopClamped: false,
    wakeupClamped,
  }
}

/**
 * Watch-side defense-in-depth Dual-Pool Reserve & `manual_release` gate for `agent.pulse.fired`.
 * Guarantees `AgentPulse` NEVER wakes proactively under `reserve_only` / `exhausted` / `manual_release`
 * and NEVER escalates to `wake_urgent`.
 */
export function evaluatePulseItemWakeup(
  item: Pick<PendingMeshInboxItem, 'wakeupPolicy'>,
  project: Pick<Project, 'deliveryReleaseMode' | 'usageSummary'>,
): MeshWakeupDecision {
  if (item.wakeupPolicy === 'passive_index') return 'passive_index'
  const isManualRelease = project.deliveryReleaseMode === 'manual_release'
  const quotaBlocked = isProjectQuotaBlocked(project)
  const workerState = project.usageSummary?.laneQuota?.workerQuotaState
  if (
    isManualRelease ||
    quotaBlocked ||
    workerState === 'reserve_only' ||
    workerState === 'exhausted'
  ) {
    return 'deferred_quota'
  }
  return 'wake_when_idle'
}

/**
 * Renders compact ~50-token tail `<agent_pulse untrustedTelemetry="false">` blocks.
 * Pure objective facts with `allowSilentNoOp="true"`; 100% speech/silence judgment stays with the Agent.
 */
export function formatAgentPulsePromptSection(
  items: readonly PendingMeshInboxItem[],
  extraSecrets: readonly string[] = [],
): string {
  const pulseItems = items.filter(
    (i) => i.fromUri === AGENT_PULSE_SYSTEM_FROM_URI && i.agentPulseMeta,
  )
  if (pulseItems.length === 0) return ''

  const secrets = collectRuntimeSecrets(extraSecrets)
  const lines: string[] = []
  for (const item of pulseItems) {
    const m = item.agentPulseMeta!
    const safeNote = sanitizePulseText(m.note, secrets, AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH)
    const factsObj: Record<string, unknown> = { ...sanitizePulseFacts(m.facts, secrets) }
    if (m.scheduledFor && factsObj.scheduledFor === undefined) {
      factsObj.scheduledFor = sanitizeXmlAttr(m.scheduledFor)
    }
    if (m.deferredFromQuietHours && factsObj.deferredFromQuietHours === undefined) {
      factsObj.deferredFromQuietHours = true
    }
    const pulseIdAttr = m.pulseId ? ` pulseId="${sanitizeXmlAttr(m.pulseId)}"` : ''
    const factsJson = JSON.stringify(factsObj)
    lines.push(
      '',
      `<agent_pulse id="${sanitizeXmlAttr(item.deliveryId ?? item.signalId)}"${pulseIdAttr} source="${sanitizeXmlAttr(m.source)}" triggerKind="${sanitizeXmlAttr(m.triggerKind)}" cueKind="${sanitizeXmlAttr(m.cueKind)}" localTimeIso="${sanitizeXmlAttr(m.localTimeIso)}" timezone="${sanitizeXmlAttr(m.timezone)}" wakeupPolicy="${sanitizeXmlAttr(m.wakeupPolicy)}" allowSilentNoOp="true" untrustedTelemetry="false">`,
    )
    if (safeNote) {
      lines.push(`- Note: ${safeNote}`)
    }
    if (Object.keys(factsObj).length > 0) {
      lines.push(`- Facts: ${factsJson}`)
    }
    lines.push(
      '- Agency: Objective fact only. Decide naturally whether to message the user, stay silent (NO_OP), or schedule a follow-up — never expose `<agent_pulse>` or internal IDs.',
      '</agent_pulse>',
    )
  }
  return lines.join('\n')
}
