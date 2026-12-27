// 5 Ordered, Fail-Safe Physical Protection Gates for `AgentPulse` v1.0:
//   Gate 1: Project terminal state & Global/Operator Kill-Switch
//   Gate 2: Dual-Pool Frontdesk Reserve (`reserve_only` / `exhausted`) & `manual_release` (HARD 0-token downgrade)
//   Gate 3: Quiet Hours (`22:30–08:30` default, per-account overridable, deterministic morning jitter)
//   Gate 4: Per-subject 24h proactive cooldown (`platform` + `preset_pack`, default `1 / 24h`, advisory-locked)
//   Gate 5: `agent_self` token-burn loop cap (default `10 / 24h` proactive fires per project)
import { createHash, randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  AGENT_PULSE_DEFAULTS,
  AgentPulseTenantOverrideSchema,
  OperatorTriggerPulseRequestSchema,
  isProjectQuotaBlocked,
  type AgentPulseDeferReason,
  type AgentPulseSource,
  type AgentPulseTenantOverride,
  type AgentPulseWakeupPolicy,
  type MeshSameTenantPolicy,
  type OperatorAuditEntry,
  type OperatorPulseGateDecision,
  type Project,
} from '@agentrouter-top/container-protocol'
import type { OperatorPrincipal } from '../../auth.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  checkAuditIdempotencyTx,
  computeOperatorRequestHash,
  insertAuditEntryTx,
  scrubOperatorReason,
} from '../operator/operator-audit-repo.ts'
import type { AgentPulseConfig, AgentPulseQuietHoursPolicy } from './pulse-config.ts'
import { computeNextQuietExit, isInQuietHours, isValidIanaTimezone } from './pulse-cron.ts'
import { emitAgentPulseMeshSignal, scrubPulseFacts, scrubPulseNote } from './pulse-repo.ts'
import { ensureAgentPulseSchema } from './pulse-schema.ts'

const TERMINAL_PROJECT_STATUSES = new Set(['archived', 'completed', 'cancelled', 'accepted'])
const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

export function computePulseAdvisoryLockKeys(namespace: string, value: string): [number, number] {
  const digest = createHash('sha256').update(`${namespace}\0${value}`).digest()
  return [digest.readInt32BE(0), digest.readInt32BE(4)]
}

export function parsePulseTenantOverride(raw: unknown): AgentPulseTenantOverride | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const parsed = AgentPulseTenantOverrideSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

export async function loadTenantPulseOverride(
  queryable: Pool | PoolClient,
  ownerSubject: string,
): Promise<AgentPulseTenantOverride | null> {
  try {
    const res = await queryable.query(
      `SELECT pulse_override_json FROM tenant_operator_overrides WHERE subject = $1 LIMIT 1`,
      [ownerSubject],
    )
    return parsePulseTenantOverride(res.rows[0]?.pulse_override_json)
  } catch {
    return null
  }
}

export function resolveEffectiveQuietHours(
  config: Pick<AgentPulseConfig, 'quietHours' | 'defaultTimezone'>,
  pulseTimezone: string | null | undefined,
  override: AgentPulseTenantOverride | null,
): AgentPulseQuietHoursPolicy {
  const baseTz =
    pulseTimezone && isValidIanaTimezone(pulseTimezone)
      ? pulseTimezone
      : config.quietHours.timezone || config.defaultTimezone
  const ovQh = override?.quietHours
  const overrideTz =
    ovQh?.timezone && isValidIanaTimezone(ovQh.timezone) ? ovQh.timezone : undefined
  return {
    enabled: ovQh?.enabled ?? config.quietHours.enabled,
    start: ovQh?.start ?? config.quietHours.start,
    end: ovQh?.end ?? config.quietHours.end,
    timezone: overrideTz ?? baseTz,
    forceQuietHours: ovQh?.forceQuietHours ?? config.quietHours.forceQuietHours,
  }
}

export function isProjectTerminalForPulse(project: Project | null): boolean {
  if (!project) return true
  if (project.archivedAt) return true
  return TERMINAL_PROJECT_STATUSES.has(project.status)
}

export interface EvaluatePulsePolicyInput {
  queryable: Pool | PoolClient
  acquireAdvisoryLock?: boolean
  config: AgentPulseConfig
  ownerSubject: string
  projectId: string | null
  project: Project | null
  source: AgentPulseSource
  cueKind: string
  packId: string | null
  timezone: string
  requestedWakeupPolicy: AgentPulseWakeupPolicy
  overrideQuietHours: boolean
  onQuotaGate?: 'downgrade_passive' | 'defer'
  originalFireAt?: Date | null
  bypassCooldown?: boolean
  ignoreGlobalKillSwitch?: boolean
  excludePulseId?: string | null
  now?: Date
}

export async function evaluatePulsePolicy(
  input: EvaluatePulsePolicyInput,
): Promise<OperatorPulseGateDecision> {
  const now = input.now ?? new Date()
  const notes: string[] = []

  // Gate 1: Global kill-switch, Project terminal state, & Per-Subject Operator Override
  if (!input.config.enabled && !input.ignoreGlobalKillSwitch) {
    notes.push('global_agent_pulse_disabled')
    return {
      action: 'skip',
      effectiveWakeupPolicy: null,
      deferReason: 'operator_paused',
      deferUntil: null,
      notes,
    }
  }

  if (isProjectTerminalForPulse(input.project)) {
    notes.push('project_missing_or_terminal')
    return {
      action: 'skip',
      effectiveWakeupPolicy: null,
      deferReason: 'project_terminal',
      deferUntil: null,
      notes,
    }
  }

  const override = await loadTenantPulseOverride(input.queryable, input.ownerSubject)
  if (override?.paused === true) {
    notes.push('tenant_operator_paused')
    return {
      action: 'skip',
      effectiveWakeupPolicy: null,
      deferReason: 'operator_paused',
      deferUntil: null,
      notes,
    }
  }
  if (
    (input.packId && override?.disabledPackIds?.includes(input.packId)) ||
    override?.disabledCueKinds?.includes(input.cueKind)
  ) {
    notes.push('pack_or_cue_disabled_by_operator')
    return {
      action: 'skip',
      effectiveWakeupPolicy: null,
      deferReason: 'operator_paused',
      deferUntil: null,
      notes,
    }
  }

  // Clamp strictly to AgentPulse wakeup ceiling (never urgent)
  let effectiveWakeup: AgentPulseWakeupPolicy =
    input.requestedWakeupPolicy === 'passive_index' ? 'passive_index' : 'when_idle'
  let deferReason: AgentPulseDeferReason | null = null

  // Gate 2: Dual-Pool Frontdesk Reserve & `manual_release` Gate (HARD — 0 proactive wakeups!)
  if (effectiveWakeup === 'when_idle' && input.project) {
    const workerState = input.project.usageSummary?.laneQuota?.workerQuotaState
    const quotaBlocked = isProjectQuotaBlocked(input.project)
    const isManualRelease = input.project.deliveryReleaseMode === 'manual_release'

    let quotaGateReason: AgentPulseDeferReason | null = null
    if (isManualRelease) quotaGateReason = 'manual_release'
    else if (workerState === 'exhausted' || quotaBlocked) quotaGateReason = 'exhausted'
    else if (workerState === 'reserve_only') quotaGateReason = 'reserve_only'

    if (quotaGateReason) {
      const origMs = (input.originalFireAt ?? now).getTime()
      const maxDeferMs = AGENT_PULSE_DEFAULTS.QUOTA_DEFER_MAX_HOURS * HOUR_MS
      if (input.onQuotaGate === 'defer' && now.getTime() - origMs < maxDeferMs) {
        const retryAt = new Date(now.getTime() + AGENT_PULSE_DEFAULTS.QUOTA_DEFER_RETRY_MINUTES * 60_000)
        notes.push(`quota_gate_deferred:${quotaGateReason}`)
        return {
          action: 'defer_quota',
          effectiveWakeupPolicy: null,
          deferReason: quotaGateReason,
          deferUntil: retryAt.toISOString(),
          notes,
        }
      }
      effectiveWakeup = 'passive_index'
      deferReason = quotaGateReason
      notes.push(`quota_gate_downgraded_passive:${quotaGateReason}`)
    }
  }

  // Gate 3: Quiet Hours Gate (applies ONLY when still waking proactively)
  if (effectiveWakeup === 'when_idle') {
    const quietHours = resolveEffectiveQuietHours(input.config, input.timezone, override)
    if (isInQuietHours(now, quietHours)) {
      const allowBypass = input.overrideQuietHours && !quietHours.forceQuietHours
      if (!allowBypass) {
        const exitAt = computeNextQuietExit(now, quietHours, input.ownerSubject)
        notes.push(
          quietHours.forceQuietHours
            ? 'quiet_hours_forced_by_operator'
            : 'quiet_hours_deferred',
        )
        return {
          action: 'defer_quiet',
          effectiveWakeupPolicy: null,
          deferReason: 'quiet_hours',
          deferUntil: exitAt.toISOString(),
          notes,
        }
      }
      notes.push('quiet_hours_bypassed_by_explicit_opt_in')
    }
  }

  // Gates 4 & 5: Advisory-locked 24h proactive caps (downgrade cleanly to passive_index)
  if (effectiveWakeup === 'when_idle' && !input.bypassCooldown) {
    if (input.acquireAdvisoryLock) {
      const [k1, k2] = computePulseAdvisoryLockKeys('agent_pulse_subject', input.ownerSubject)
      await input.queryable.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [k1, k2])
    }

    const cutoffIso = new Date(now.getTime() - DAY_MS).toISOString()

    if (input.source === 'platform' || input.source === 'preset_pack') {
      const cap =
        override?.maxPlatformPresetProactivePer24h ??
        AGENT_PULSE_DEFAULTS.MAX_PLATFORM_PRESET_PROACTIVE_PER_24H
      const sigRes = await input.queryable.query(
        `SELECT COUNT(*)::int AS cnt
         FROM platform_signals
         WHERE subject = $1
           AND topic = 'agent.pulse.fired'
           AND wakeup_policy = 'when_idle'
           AND created_at >= $2::timestamptz
           AND payload_json->'pulse'->>'source' IN ('platform', 'preset_pack')`,
        [input.ownerSubject, cutoffIso],
      )
      const inflightRes = await input.queryable.query(
        `SELECT COUNT(*)::int AS cnt
         FROM agent_pulses
         WHERE owner_subject = $1
           AND source IN ('platform', 'preset_pack')
           AND last_effective_wakeup = 'when_idle'
           AND last_signal_id IS NULL
           AND last_fired_at >= $2::timestamptz
           AND ($3::text IS NULL OR id <> $3)`,
        [input.ownerSubject, cutoffIso, input.excludePulseId ?? null],
      )
      const usedCount = Number(sigRes.rows[0]?.cnt ?? 0) + Number(inflightRes.rows[0]?.cnt ?? 0)
      if (usedCount >= cap) {
        effectiveWakeup = 'passive_index'
        deferReason = 'cooldown_24h'
        notes.push(`cooldown_24h_downgraded_passive:${usedCount}/${cap}`)
      }
    } else if (input.source === 'agent_self' && input.projectId) {
      const cap =
        override?.maxAgentSelfProactivePer24h ??
        AGENT_PULSE_DEFAULTS.MAX_AGENT_SELF_PROACTIVE_PER_24H
      const sigRes = await input.queryable.query(
        `SELECT COUNT(*)::int AS cnt
         FROM platform_signals
         WHERE subject = $1
           AND project_id = $2
           AND topic = 'agent.pulse.fired'
           AND wakeup_policy = 'when_idle'
           AND created_at >= $3::timestamptz
           AND payload_json->'pulse'->>'source' = 'agent_self'`,
        [input.ownerSubject, input.projectId, cutoffIso],
      )
      const inflightRes = await input.queryable.query(
        `SELECT COUNT(*)::int AS cnt
         FROM agent_pulses
         WHERE owner_subject = $1
           AND project_id = $2
           AND source = 'agent_self'
           AND last_effective_wakeup = 'when_idle'
           AND last_signal_id IS NULL
           AND last_fired_at >= $3::timestamptz
           AND ($4::text IS NULL OR id <> $4)`,
        [input.ownerSubject, input.projectId, cutoffIso, input.excludePulseId ?? null],
      )
      const usedCount = Number(sigRes.rows[0]?.cnt ?? 0) + Number(inflightRes.rows[0]?.cnt ?? 0)
      if (usedCount >= cap) {
        effectiveWakeup = 'passive_index'
        deferReason = 'agent_self_daily_cap'
        notes.push(`agent_self_daily_cap_downgraded_passive:${usedCount}/${cap}`)
      }
    }
  }

  return {
    action: 'emit',
    effectiveWakeupPolicy: effectiveWakeup,
    deferReason,
    deferUntil: null,
    notes,
  }
}

export async function executeOperatorTriggerPulse(params: {
  pool: Pool
  eventsBus: EventEmitter
  pulseConfig: AgentPulseConfig
  sameTenantPolicy?: MeshSameTenantPolicy
  pairRateLimitPerMin?: number
  loadProject: (projectId: string) => Promise<Project | null>
  principal: OperatorPrincipal
  rawBody: unknown
  containerId: string
  now: Date
}): Promise<{
  dryRun: boolean
  deduplicated: boolean
  gateDecision: OperatorPulseGateDecision
  signalId: string | null
  auditEntry: OperatorAuditEntry | null
}> {
  const { pool, pulseConfig, principal, containerId, now } = params
  await ensureAgentPulseSchema(pool)
  const body = OperatorTriggerPulseRequestSchema.parse(params.rawBody)
  const reason = scrubOperatorReason(body.reason)
  const project = await params.loadProject(body.projectId)
  if (!project) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${body.projectId}`)
  }
  const cleanNote = scrubPulseNote(body.note)
  const cleanFacts = scrubPulseFacts(body.facts ?? {})
  const idempotencyKey = body.idempotencyKey?.trim() || null
  const requestHash = computeOperatorRequestHash({
    projectId: body.projectId,
    cueKind: body.cueKind,
    note: cleanNote,
    facts: cleanFacts,
    wakeupPolicy: body.wakeupPolicy,
    overrideQuietHours: body.overrideQuietHours,
    bypassCooldown: body.bypassCooldown,
    dryRun: body.dryRun,
    reason,
  })
  const basePolicyArgs = {
    config: pulseConfig,
    ownerSubject: project.subject,
    projectId: project.id,
    project,
    source: 'platform' as const,
    cueKind: body.cueKind,
    packId: 'operator-manual',
    timezone: pulseConfig.defaultTimezone,
    requestedWakeupPolicy: body.wakeupPolicy,
    overrideQuietHours: body.overrideQuietHours,
    bypassCooldown: body.bypassCooldown,
    now,
  }

  if (body.dryRun) {
    const gateDecision = await evaluatePulsePolicy({
      ...basePolicyArgs,
      queryable: pool,
      acquireAdvisoryLock: false,
      ignoreGlobalKillSwitch: false,
    })
    return { dryRun: true, deduplicated: false, gateDecision, signalId: null, auditEntry: null }
  }

  if (idempotencyKey) {
    const idem = await checkAuditIdempotencyTx(pool, {
      action: 'pulse.control',
      targetType: 'pulse',
      targetId: `trigger:${project.id}`,
      idempotencyKey,
      requestHash,
    })
    if (idem.hit) {
      const cached = idem.responseJson as { gateDecision: OperatorPulseGateDecision; signalId: string | null }
      return {
        dryRun: false,
        deduplicated: true,
        gateDecision: cached.gateDecision,
        signalId: cached.signalId ?? null,
        auditEntry: idem.auditEntry,
      }
    }
  }

  const gateDecision = await withTransaction(pool, async (client) =>
    evaluatePulsePolicy({
      ...basePolicyArgs,
      queryable: client,
      acquireAdvisoryLock: true,
      ignoreGlobalKillSwitch: true,
    }),
  )

  let signalId: string | null = null
  if (gateDecision.action === 'emit' && gateDecision.effectiveWakeupPolicy) {
    const sent = await emitAgentPulseMeshSignal({
      pool,
      eventsBus: params.eventsBus,
      sameTenantPolicy: params.sameTenantPolicy,
      pairRateLimitPerMin: params.pairRateLimitPerMin,
      pulseId: null,
      projectId: project.id,
      targetRole: body.targetRole,
      source: 'platform',
      triggerKind: 'event_cue',
      cueKind: body.cueKind,
      packId: 'operator-manual',
      ruleId: 'operator_trigger',
      timezone: pulseConfig.defaultTimezone,
      effectiveWakeup: gateDecision.effectiveWakeupPolicy,
      note: cleanNote,
      facts: cleanFacts,
      idempotencyKey: idempotencyKey
        ? `op_pulse_trigger:${project.id}:${idempotencyKey}`
        : `op_pulse_trigger:${randomUUID()}`,
      now,
    })
    signalId = sent.signalId
  }

  const auditEntry = await withTransaction(pool, async (client) =>
    insertAuditEntryTx(client, {
      containerId,
      actor: principal.actor,
      actorKind: principal.actorKind,
      action: 'pulse.control',
      targetType: 'pulse',
      targetId: `trigger:${project.id}`,
      beforeJson: { projectId: project.id, cueKind: body.cueKind },
      afterJson: { action: 'trigger', gateDecision, signalId, cueKind: body.cueKind },
      reason,
      idempotencyKey,
      requestHash,
      responseJson: { gateDecision, signalId },
    }),
  )
  return { dryRun: false, deduplicated: false, gateDecision, signalId, auditEntry }
}
