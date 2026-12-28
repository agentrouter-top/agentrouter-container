// Transactional Repository for `AgentPulse` v1.0 (`agent_pulses` CRUD, project/tenant isolation,
// secret + internal-XML scrubbing, cap counters, and Operator inspection / pause / resume / cancel).
import { randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  AGENT_PULSE_DEFAULTS,
  AGENT_PULSE_SYSTEM_FROM_URI,
  AGENT_PULSE_TOPIC,
  CreateBridgePulseRequestSchema,
  OperatorPatchPulseRequestSchema,
  formatEndpointUri,
  isForbiddenAgentPulseFactKey,
  stripInternalXmlTags,
  type AgentPulseDeferReason,
  type AgentPulseFacts,
  type AgentPulseFiredPayload,
  type AgentPulseRecord,
  type AgentPulseScheduleKind,
  type AgentPulseSource,
  type AgentPulseStatus,
  type AgentPulseTriggerKind,
  type AgentPulseWakeupPolicy,
  type BridgePulseLimits,
  type CancelBridgePulseResponse,
  type CreateBridgePulseResponse,
  type GetBridgePulseResponse,
  type ListBridgePulsesResponse,
  type MeshSameTenantPolicy,
  type OperatorAuditEntry,
  type OperatorUserPulseAgentPulsesSummary,
} from '@agentrouter-top/container-protocol'
import type { EventEmitter } from 'node:events'
import type { OperatorPrincipal } from '../../auth.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import {
  checkAuditIdempotencyTx,
  computeOperatorRequestHash,
  insertAuditEntryTx,
  scrubOperatorReason,
} from '../operator/operator-audit-repo.ts'
import { sendMeshMessage } from '../signals/agent-mesh-repo.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { AgentPulseConfig } from './pulse-config.ts'
import {
  assertMinRecurringInterval,
  assertValidIanaTimezone,
  computeNextCronFire,
  computeNextQuietExit,
  formatLocalTimeIso,
  isInQuietHours,
  normalizeScheduleToCron,
} from './pulse-cron.ts'
import {
  computePulseAdvisoryLockKeys,
  loadTenantPulseOverride,
  parsePulseTenantOverride,
  resolveEffectiveQuietHours,
} from './pulse-policy.ts'
import { ensureAgentPulseSchema } from './pulse-schema.ts'

const DAY_MS = 86_400_000
const PAST_GRACE_MS = 60_000

export function scrubPulseNote(raw: string): string {
  const xmlClean = stripInternalXmlTags(String(raw ?? ''))
  const { text } = sanitizeFeedbackText(xmlClean, {
    maxChars: AGENT_PULSE_DEFAULTS.MAX_NOTE_LENGTH,
    preserveNewlines: false,
  })
  return text.trim()
}

export function scrubPulseFacts(raw: unknown): AgentPulseFacts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out: AgentPulseFacts = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!k || k.length > 64) continue
    if (isForbiddenAgentPulseFactKey(k)) continue
    if (v === null || typeof v === 'boolean') {
      out[k] = v
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v
    } else if (typeof v === 'string') {
      const cleaned = sanitizeFeedbackText(stripInternalXmlTags(v), {
        maxChars: 500,
        preserveNewlines: false,
      }).text
      out[k] = cleaned
    }
  }
  const encodedBytes = Buffer.byteLength(JSON.stringify(out), 'utf8')
  if (encodedBytes > AGENT_PULSE_DEFAULTS.MAX_FACTS_BYTES) {
    throw new HttpError(
      400,
      'pulse_facts_too_large',
      `Pulse facts exceed ${AGENT_PULSE_DEFAULTS.MAX_FACTS_BYTES} bytes limit`,
    )
  }
  return out
}

export function mapAgentPulseRow(row: Record<string, unknown>): AgentPulseRecord {
  const rawFacts =
    row.facts_json && typeof row.facts_json === 'object' && !Array.isArray(row.facts_json)
      ? (row.facts_json as AgentPulseFacts)
      : {}
  return {
    id: String(row.id),
    ownerSubject: String(row.owner_subject),
    projectId: row.project_id ? String(row.project_id) : null,
    targetRole: String(row.target_role ?? 'frontdesk'),
    source: row.source as AgentPulseSource,
    triggerKind: row.trigger_kind as AgentPulseTriggerKind,
    cueKind: String(row.cue_kind),
    packId: row.pack_id ? String(row.pack_id) : null,
    ruleId: row.rule_id ? String(row.rule_id) : null,
    scheduleKind: row.schedule_kind as AgentPulseScheduleKind,
    cronExpr: row.cron_expr ? String(row.cron_expr) : null,
    timezone: String(row.timezone ?? AGENT_PULSE_DEFAULTS.DEFAULT_TIMEZONE),
    nextFireAt: toIsoOrNull(row.next_fire_at),
    originalFireAt: toIsoOrNull(row.original_fire_at),
    wakeupPolicy: row.wakeup_policy as AgentPulseWakeupPolicy,
    overrideQuietHours: Boolean(row.override_quiet_hours),
    note: String(row.note ?? ''),
    facts: rawFacts,
    status: row.status as AgentPulseStatus,
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    fireCount: Math.max(0, Number(row.fire_count ?? 0)),
    maxFires: row.max_fires !== null && row.max_fires !== undefined ? Number(row.max_fires) : null,
    lastFiredAt: toIsoOrNull(row.last_fired_at),
    lastSignalId: row.last_signal_id ? String(row.last_signal_id) : null,
    lastEffectiveWakeup: row.last_effective_wakeup
      ? (String(row.last_effective_wakeup) as AgentPulseWakeupPolicy)
      : null,
    lastDeferReason: row.last_defer_reason
      ? (String(row.last_defer_reason) as AgentPulseDeferReason)
      : null,
    createdBy: String(row.created_by ?? 'system'),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
    cancelledAt: toIsoOrNull(row.cancelled_at),
  }
}

async function computeProjectPulseLimits(
  queryable: Pool | PoolClient,
  ownerSubject: string,
  projectId: string,
  now: Date,
): Promise<BridgePulseLimits> {
  const override = await loadTenantPulseOverride(queryable, ownerSubject)
  const maxActiveAgentSelf =
    override?.maxAgentSelfActivePerProject ?? AGENT_PULSE_DEFAULTS.MAX_ACTIVE_AGENT_SELF_PER_PROJECT
  const maxProactiveFiresPer24h =
    override?.maxAgentSelfProactivePer24h ?? AGENT_PULSE_DEFAULTS.MAX_AGENT_SELF_PROACTIVE_PER_24H
  const activeRes = await queryable.query(
    `SELECT COUNT(*)::int AS cnt FROM agent_pulses
     WHERE project_id = $1 AND source = 'agent_self'
       AND status IN ('active', 'deferred_quiet', 'deferred_quota')`,
    [projectId],
  )
  const cutoffIso = new Date(now.getTime() - DAY_MS).toISOString()
  const firesRes = await queryable.query(
    `SELECT COUNT(*)::int AS cnt FROM platform_signals
     WHERE subject = $1 AND project_id = $2
       AND topic = 'agent.pulse.fired' AND wakeup_policy = 'when_idle'
       AND created_at >= $3::timestamptz
       AND payload_json->'pulse'->>'source' = 'agent_self'`,
    [ownerSubject, projectId, cutoffIso],
  )
  return {
    activeAgentSelfCount: Number(activeRes.rows[0]?.cnt ?? 0),
    maxActiveAgentSelf,
    proactiveFiresLast24h: Number(firesRes.rows[0]?.cnt ?? 0),
    maxProactiveFiresPer24h,
  }
}

export async function createBridgePulse(
  pool: Pool,
  projectId: string,
  rawBody: unknown,
  config: AgentPulseConfig,
  now: Date = new Date(),
): Promise<CreateBridgePulseResponse> {
  await ensureAgentPulseSchema(pool)
  const body = CreateBridgePulseRequestSchema.parse(rawBody)
  const timezone = assertValidIanaTimezone(body.timezone)
  const cleanNote = scrubPulseNote(body.note)
  if (!cleanNote) {
    throw new HttpError(400, 'validation_error', 'Pulse note must contain non-empty text after scrubbing')
  }
  const cleanFacts = scrubPulseFacts(body.facts ?? {})
  const idemKey = body.idempotencyKey?.trim() || null

  const scheduleKind: 'once' | 'daily' | 'weekly' | 'cron_5field' =
    body.scheduleKind ??
    (body.fireAt
      ? 'once'
      : body.cron
        ? 'cron_5field'
        : body.dayOfWeek !== undefined
          ? 'weekly'
          : 'daily')

  let cronExpr: string | null = null
  let nextFireAt: Date
  if (scheduleKind === 'once') {
    const parsedMs = Date.parse(body.fireAt!)
    if (!Number.isFinite(parsedMs)) {
      throw new HttpError(400, 'invalid_fire_at', 'fireAt must be a valid ISO-8601 timestamp')
    }
    const maxHorizonMs = AGENT_PULSE_DEFAULTS.MAX_ONCE_HORIZON_DAYS * DAY_MS
    if (parsedMs < now.getTime() - PAST_GRACE_MS || parsedMs > now.getTime() + maxHorizonMs) {
      throw new HttpError(
        400,
        'fire_at_out_of_range',
        `fireAt must be within [now - 60s, now + ${AGENT_PULSE_DEFAULTS.MAX_ONCE_HORIZON_DAYS}d]`,
      )
    }
    nextFireAt = new Date(parsedMs)
  } else {
    cronExpr = normalizeScheduleToCron({
      scheduleKind,
      timeOfDay: body.timeOfDay,
      dayOfWeek: body.dayOfWeek,
      cron: body.cron,
    })
    const occurrences = assertMinRecurringInterval(
      cronExpr,
      timezone,
      AGENT_PULSE_DEFAULTS.MIN_AGENT_SELF_INTERVAL_MINUTES * 60_000,
      now,
    )
    nextFireAt = occurrences[0]!
  }

  return withTransaction(pool, async (client) => {
    const projRes = await client.query(
      `SELECT id, subject, status, archived_at, purged_at FROM projects WHERE id = $1 LIMIT 1`,
      [projectId],
    )
    const projRow = projRes.rows[0]
    if (!projRow || projRow.purged_at) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    const ownerSubject = String(projRow.subject)

    const [k1, k2] = computePulseAdvisoryLockKeys('agent_pulse_project', projectId)
    await client.query(`SELECT pg_advisory_xact_lock($1::int, $2::int)`, [k1, k2])

    const override = await loadTenantPulseOverride(client, ownerSubject)
    const quietHours = resolveEffectiveQuietHours(config, timezone, override)

    const computeQuietPreview = (pulse: AgentPulseRecord) => {
      if (!pulse.nextFireAt || pulse.wakeupPolicy !== 'when_idle') {
        return { effectiveNextFireAt: pulse.nextFireAt, deferredByQuietHours: false }
      }
      const fireDate = new Date(pulse.nextFireAt)
      const inQuiet = isInQuietHours(fireDate, quietHours)
      const bypassed = pulse.overrideQuietHours && !quietHours.forceQuietHours
      if (inQuiet && !bypassed) {
        return {
          effectiveNextFireAt: computeNextQuietExit(fireDate, quietHours, ownerSubject).toISOString(),
          deferredByQuietHours: true,
        }
      }
      return { effectiveNextFireAt: pulse.nextFireAt, deferredByQuietHours: false }
    }

    if (idemKey) {
      const dupRes = await client.query(
        `SELECT * FROM agent_pulses WHERE project_id = $1 AND idempotency_key = $2 LIMIT 1`,
        [projectId, idemKey],
      )
      if (dupRes.rows[0]) {
        const pulse = mapAgentPulseRow(dupRes.rows[0])
        return { ok: true as const, pulse, deduplicated: true, ...computeQuietPreview(pulse) }
      }
    }

    const maxActive =
      override?.maxAgentSelfActivePerProject ?? AGENT_PULSE_DEFAULTS.MAX_ACTIVE_AGENT_SELF_PER_PROJECT
    const activeCntRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM agent_pulses
       WHERE project_id = $1 AND source = 'agent_self'
         AND status IN ('active', 'deferred_quiet', 'deferred_quota')`,
      [projectId],
    )
    const activeCnt = Number(activeCntRes.rows[0]?.cnt ?? 0)
    if (activeCnt >= maxActive) {
      throw new HttpError(
        429,
        'pulse_active_limit_exceeded',
        `Project ${projectId} already has ${activeCnt}/${maxActive} active agent_self pulses`,
        { activeCount: activeCnt, limit: maxActive },
      )
    }

    const pulseId = `pls_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const insRes = await client.query(
      `INSERT INTO agent_pulses (
         id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
         schedule_kind, cron_expr, timezone, next_fire_at, wakeup_policy, override_quiet_hours,
         note, facts_json, status, idempotency_key, max_fires, created_by, created_at, updated_at
       ) VALUES (
         $1, $2, $3, $4, 'agent_self', 'time_schedule', 'agent.self_reminder',
         $5, $6, $7, $8::timestamptz, $9, $10,
         $11, $12::jsonb, 'active', $13, $14, 'agent', NOW(), NOW()
       )
       RETURNING *`,
      [
        pulseId,
        ownerSubject,
        projectId,
        body.targetRole,
        scheduleKind,
        cronExpr,
        timezone,
        nextFireAt.toISOString(),
        body.wakeupPolicy,
        body.overrideQuietHours,
        cleanNote,
        JSON.stringify(cleanFacts),
        idemKey,
        scheduleKind === 'once' ? 1 : (body.maxFires ?? null),
      ],
    )
    const pulse = mapAgentPulseRow(insRes.rows[0]!)
    return { ok: true as const, pulse, deduplicated: false, ...computeQuietPreview(pulse) }
  })
}

export async function listBridgePulses(
  pool: Pool,
  projectId: string,
  query: { statuses?: AgentPulseStatus[]; sources?: AgentPulseSource[]; limit?: number } = {},
  now: Date = new Date(),
): Promise<ListBridgePulsesResponse> {
  await ensureAgentPulseSchema(pool)
  const projRes = await pool.query(
    `SELECT subject, purged_at FROM projects WHERE id = $1 LIMIT 1`,
    [projectId],
  )
  if (!projRes.rows[0] || projRes.rows[0].purged_at) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  const ownerSubject = String(projRes.rows[0].subject)
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 30)))

  const params: unknown[] = [projectId]
  const clauses = ['project_id = $1']
  if (query.statuses && query.statuses.length > 0) {
    params.push(query.statuses)
    clauses.push(`status = ANY($${params.length}::text[])`)
  }
  if (query.sources && query.sources.length > 0) {
    params.push(query.sources)
    clauses.push(`source = ANY($${params.length}::text[])`)
  }
  params.push(limit)

  const res = await pool.query(
    `SELECT * FROM agent_pulses
     WHERE ${clauses.join(' AND ')}
     ORDER BY next_fire_at ASC NULLS LAST, updated_at DESC
     LIMIT $${params.length}`,
    params,
  )
  const limits = await computeProjectPulseLimits(pool, ownerSubject, projectId, now)
  return { ok: true, projectId, pulses: res.rows.map(mapAgentPulseRow), limits }
}

export async function getBridgePulse(
  pool: Pool,
  projectId: string,
  pulseId: string,
): Promise<GetBridgePulseResponse> {
  await ensureAgentPulseSchema(pool)
  const res = await pool.query(
    `SELECT * FROM agent_pulses WHERE id = $1 AND project_id = $2 LIMIT 1`,
    [pulseId, projectId],
  )
  if (!res.rows[0]) {
    throw new HttpError(404, 'pulse_not_found', `Pulse not found: ${pulseId}`)
  }
  return { ok: true, pulse: mapAgentPulseRow(res.rows[0]) }
}

export async function cancelBridgePulse(
  pool: Pool,
  projectId: string,
  pulseId: string,
): Promise<CancelBridgePulseResponse> {
  await ensureAgentPulseSchema(pool)
  return withTransaction(pool, async (client) => {
    const existing = await client.query(
      `SELECT * FROM agent_pulses WHERE id = $1 AND project_id = $2 FOR UPDATE`,
      [pulseId, projectId],
    )
    if (!existing.rows[0]) {
      throw new HttpError(404, 'pulse_not_found', `Pulse not found: ${pulseId}`)
    }
    const prev = mapAgentPulseRow(existing.rows[0])
    if (prev.source !== 'agent_self') {
      throw new HttpError(
        403,
        'pulse_cancel_forbidden',
        `Bridge callers may only cancel agent_self pulses (got source="${prev.source}")`,
      )
    }
    if (prev.status === 'fired') {
      throw new HttpError(
        409,
        'pulse_terminal',
        `Cannot cancel pulse ${pulseId} because it has already fired`,
      )
    }
    if (prev.status === 'cancelled') {
      return { ok: true as const, pulse: prev, changed: false }
    }
    const upd = await client.query(
      `UPDATE agent_pulses
       SET status = 'cancelled', next_fire_at = NULL, locked_by = NULL, locked_at = NULL,
           cancelled_at = COALESCE(cancelled_at, NOW()), updated_at = NOW()
       WHERE id = $1 AND project_id = $2
       RETURNING *`,
      [pulseId, projectId],
    )
    return { ok: true as const, pulse: mapAgentPulseRow(upd.rows[0]!), changed: true }
  })
}

export async function listOperatorPulses(
  pool: Pool,
  query: {
    subject?: string
    projectId?: string
    source?: AgentPulseSource
    status?: AgentPulseStatus
    cueKind?: string
    limit?: number
  },
  now: Date = new Date(),
): Promise<{
  pulses: AgentPulseRecord[]
  stats: {
    activeCount: number
    deferredQuietCount: number
    deferredQuotaCount: number
    firedLast24hBySource: Record<AgentPulseSource, number>
  }
}> {
  await ensureAgentPulseSchema(pool)
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
  const params: unknown[] = []
  const clauses: string[] = []
  const addEq = (col: string, val: string | undefined) => {
    if (!val) return
    params.push(val)
    clauses.push(`${col} = $${params.length}`)
  }
  addEq('owner_subject', query.subject)
  addEq('project_id', query.projectId)
  addEq('source', query.source)
  addEq('status', query.status)
  addEq('cue_kind', query.cueKind)
  const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
  const listParams = [...params, limit]
  const res = await pool.query(
    `SELECT * FROM agent_pulses ${whereSql}
     ORDER BY next_fire_at ASC NULLS LAST, updated_at DESC
     LIMIT $${listParams.length}`,
    listParams,
  )

  const aggRes = await pool.query(
    `SELECT
       COUNT(*) FILTER (WHERE status = 'active')::int AS active_cnt,
       COUNT(*) FILTER (WHERE status = 'deferred_quiet')::int AS quiet_cnt,
       COUNT(*) FILTER (WHERE status = 'deferred_quota')::int AS quota_cnt
     FROM agent_pulses ${whereSql}`,
    params,
  )
  const cutoffIso = new Date(now.getTime() - DAY_MS).toISOString()
  const sigParams: unknown[] = [cutoffIso]
  const sigClauses = [`topic = 'agent.pulse.fired'`, `created_at >= $1::timestamptz`]
  if (query.subject) {
    sigParams.push(query.subject)
    sigClauses.push(`subject = $${sigParams.length}`)
  }
  if (query.projectId) {
    sigParams.push(query.projectId)
    sigClauses.push(`project_id = $${sigParams.length}`)
  }
  const sigRes = await pool.query(
    `SELECT payload_json->'pulse'->>'source' AS src, COUNT(*)::int AS cnt
     FROM platform_signals WHERE ${sigClauses.join(' AND ')}
     GROUP BY 1`,
    sigParams,
  )
  const firedLast24hBySource: Record<AgentPulseSource, number> = {
    platform: 0,
    preset_pack: 0,
    agent_self: 0,
  }
  for (const r of sigRes.rows) {
    const src = String(r.src ?? '')
    if (src === 'platform' || src === 'preset_pack' || src === 'agent_self') {
      firedLast24hBySource[src] = Number(r.cnt ?? 0)
    }
  }
  return {
    pulses: res.rows.map(mapAgentPulseRow),
    stats: {
      activeCount: Number(aggRes.rows[0]?.active_cnt ?? 0),
      deferredQuietCount: Number(aggRes.rows[0]?.quiet_cnt ?? 0),
      deferredQuotaCount: Number(aggRes.rows[0]?.quota_cnt ?? 0),
      firedLast24hBySource,
    },
  }
}

export async function patchOperatorPulse(
  pool: Pool,
  params: {
    principal: OperatorPrincipal
    pulseId: string
    rawBody: unknown
    containerId: string
    now?: Date
  },
): Promise<{ pulse: AgentPulseRecord; deduplicated: boolean; auditEntry: OperatorAuditEntry }> {
  await ensureAgentPulseSchema(pool)
  const body = OperatorPatchPulseRequestSchema.parse(params.rawBody)
  const reason = scrubOperatorReason(body.reason)
  const idempotencyKey = body.idempotencyKey?.trim() || null
  const now = params.now ?? new Date()
  const requestHash = computeOperatorRequestHash({
    pulseId: params.pulseId,
    action: body.action,
    reason,
  })

  return withTransaction(pool, async (client) => {
    const idem = await checkAuditIdempotencyTx(client, {
      action: 'pulse.control',
      targetType: 'pulse',
      targetId: params.pulseId,
      idempotencyKey,
      requestHash,
    })
    if (idem.hit) {
      return {
        pulse: (idem.responseJson as { pulse: AgentPulseRecord }).pulse,
        deduplicated: true,
        auditEntry: idem.auditEntry,
      }
    }

    const existingRes = await client.query(
      `SELECT * FROM agent_pulses WHERE id = $1 FOR UPDATE`,
      [params.pulseId],
    )
    if (!existingRes.rows[0]) {
      throw new HttpError(404, 'pulse_not_found', `Pulse not found: ${params.pulseId}`)
    }
    const prev = mapAgentPulseRow(existingRes.rows[0])
    let nextStatus: AgentPulseStatus = prev.status
    let nextFireAt: string | null = prev.nextFireAt
    let nextCancelledAt: string | null = prev.cancelledAt
    let nextDeferReason: AgentPulseDeferReason | null = prev.lastDeferReason

    if (body.action === 'pause') {
      if (prev.status === 'cancelled' || prev.status === 'fired') {
        throw new HttpError(409, 'pulse_terminal', `Cannot pause terminal pulse (${prev.status})`)
      }
      nextStatus = 'paused'
      nextDeferReason = 'operator_paused'
    } else if (body.action === 'resume') {
      if (prev.status === 'cancelled' || prev.status === 'fired') {
        throw new HttpError(409, 'pulse_terminal', `Cannot resume terminal pulse (${prev.status})`)
      }
      nextStatus = 'active'
      nextDeferReason = null
      if (prev.cronExpr && (!nextFireAt || Date.parse(nextFireAt) <= now.getTime())) {
        nextFireAt = computeNextCronFire(prev.cronExpr, now, prev.timezone)?.toISOString() ?? null
      }
    } else {
      nextStatus = 'cancelled'
      nextFireAt = null
      nextCancelledAt = prev.cancelledAt ?? now.toISOString()
    }

    const upd = await client.query(
      `UPDATE agent_pulses
       SET status = $2, next_fire_at = $3::timestamptz, cancelled_at = $4::timestamptz,
           last_defer_reason = $5, locked_by = NULL, locked_at = NULL, updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [params.pulseId, nextStatus, nextFireAt, nextCancelledAt, nextDeferReason],
    )
    const next = mapAgentPulseRow(upd.rows[0]!)
    const auditEntry = await insertAuditEntryTx(client, {
      containerId: params.containerId,
      actor: params.principal.actor,
      actorKind: params.principal.actorKind,
      action: 'pulse.control',
      targetType: 'pulse',
      targetId: params.pulseId,
      beforeJson: { status: prev.status, nextFireAt: prev.nextFireAt },
      afterJson: { status: next.status, nextFireAt: next.nextFireAt, action: body.action },
      reason,
      idempotencyKey,
      requestHash,
      responseJson: { pulse: next },
    })
    return { pulse: next, deduplicated: false, auditEntry }
  })
}

export async function getUserAgentPulsesSummary(
  pool: Pool,
  subject: string,
  config: AgentPulseConfig,
  rawOverride: unknown,
  now: Date = new Date(),
): Promise<OperatorUserPulseAgentPulsesSummary> {
  const override = parsePulseTenantOverride(rawOverride)
  const quietHours = resolveEffectiveQuietHours(config, null, override)
  try {
    const activeRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt, MIN(next_fire_at) AS next_due
       FROM agent_pulses
       WHERE owner_subject = $1 AND status IN ('active', 'deferred_quiet', 'deferred_quota')`,
      [subject],
    )
    const cutoffIso = new Date(now.getTime() - DAY_MS).toISOString()
    const firesRes = await pool.query(
      `SELECT COUNT(*)::int AS cnt
       FROM platform_signals
       WHERE subject = $1 AND topic = 'agent.pulse.fired'
         AND wakeup_policy = 'when_idle' AND created_at >= $2::timestamptz`,
      [subject, cutoffIso],
    )
    return {
      activeCount: Number(activeRes.rows[0]?.cnt ?? 0),
      paused: override?.paused === true,
      quietHours,
      proactiveFiresLast24h: Number(firesRes.rows[0]?.cnt ?? 0),
      nextDueAt: toIsoOrNull(activeRes.rows[0]?.next_due),
    }
  } catch {
    return {
      activeCount: 0,
      paused: override?.paused === true,
      quietHours,
      proactiveFiresLast24h: 0,
      nextDueAt: null,
    }
  }
}

export async function emitAgentPulseMeshSignal(params: {
  pool: Pool
  eventsBus: EventEmitter
  sameTenantPolicy?: MeshSameTenantPolicy
  pairRateLimitPerMin?: number
  pulseId: string | null
  projectId: string
  targetRole: string
  source: AgentPulseSource
  triggerKind: AgentPulseTriggerKind
  cueKind: string
  packId: string | null
  ruleId: string | null
  timezone: string
  effectiveWakeup: AgentPulseWakeupPolicy
  note: string
  facts: AgentPulseFacts
  deferredFromQuietHours?: boolean
  scheduledFor?: string | null
  idempotencyKey: string
  now: Date
}): Promise<{ signalId: string; deduplicated: boolean }> {
  const toUri = formatEndpointUri({
    kind: 'project_agent',
    projectId: params.projectId,
    role: params.targetRole || 'frontdesk',
  })
  const localTimeIso = formatLocalTimeIso(params.now, params.timezone)
  const payload: AgentPulseFiredPayload = {
    pulse: {
      pulseId: params.pulseId,
      source: params.source,
      triggerKind: params.triggerKind,
      cueKind: params.cueKind,
      packId: params.packId,
      ruleId: params.ruleId,
      localTimeIso,
      timezone: params.timezone,
      wakeupPolicy: params.effectiveWakeup,
      allowSilentNoOp: true,
      note: params.note,
      facts: params.facts,
      ...(params.deferredFromQuietHours ? { deferredFromQuietHours: true } : {}),
      ...(params.scheduledFor ? { scheduledFor: params.scheduledFor } : {}),
    },
  }
  const sent = await sendMeshMessage(
    params.pool,
    {
      fromUri: AGENT_PULSE_SYSTEM_FROM_URI,
      toUri,
      topic: AGENT_PULSE_TOPIC,
      severity: 'info',
      title: `AgentPulse: ${params.cueKind}`,
      summary: params.note || `Objective situational cue: ${params.cueKind}`,
      payload: payload as unknown as Record<string, unknown>,
      expectReply: false,
      wakeupPolicy: params.effectiveWakeup,
      idempotencyKey: params.idempotencyKey,
    },
    {
      caller: { kind: 'internal', actorId: AGENT_PULSE_SYSTEM_FROM_URI },
      eventsBus: params.eventsBus,
      sameTenantPolicy: params.sameTenantPolicy,
      pairRateLimitPerMin: params.pairRateLimitPerMin,
      bypassRateLimit: true,
    },
  )
  return { signalId: sent.signal.id, deduplicated: sent.deduplicated }
}
