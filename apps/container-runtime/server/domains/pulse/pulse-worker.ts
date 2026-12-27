// `AgentPulse` v1.0 Single-Active Worker + Event-Triggered `PulseCueRouter`:
// - `FOR UPDATE SKIP LOCKED` due-pulse execution + stale-lock reclaim + clean `SIGTERM` drain
// - Subscribes to `store.eventsBus` (`agent_pulse_cue` & `platform_signal`) with hard anti-recursion guard
// - Emits strictly through existing `sendMeshMessage` (`system://agent_pulse`, `agent.pulse.fired`, `allowSilentNoOp: true`)
// - Hosts Operator manual trigger & `dryRun` gate simulator with immutable `operator_audit_logs`
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  AGENT_PULSE_SYSTEM_FROM_URI,
  AGENT_PULSE_TOPIC,
  OperatorTriggerPulseRequestSchema,
  type AgentPulseDeferReason,
  type AgentPulseFacts,
  type AgentPulseRecord,
  type AgentPulseSource,
  type AgentPulseStatus,
  type AgentPulseTriggerKind,
  type AgentPulseWakeupPolicy,
  type OperatorAuditEntry,
  type OperatorPulseGateDecision,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import type { OperatorPrincipal } from '../../auth.ts'
import type { RuntimeConfig } from '../../config.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import {
  checkAuditIdempotencyTx,
  computeOperatorRequestHash,
  insertAuditEntryTx,
  scrubOperatorReason,
} from '../operator/operator-audit-repo.ts'
import { loadAgentPulseConfig, type AgentPulseConfig } from './pulse-config.ts'
import { computeNextCronFire, formatLocalTimeIso } from './pulse-cron.ts'
import {
  enqueueScheduledPackPulses,
  filterFactsByAllowlist,
  matchCueRules,
  renderFactualTemplate,
  resolveActiveCalendarFeed,
  resolveActivePulsePacks,
} from './pulse-packs.ts'
import { evaluatePulsePolicy } from './pulse-policy.ts'
import {
  emitAgentPulseMeshSignal,
  mapAgentPulseRow,
  scrubPulseFacts,
  scrubPulseNote,
} from './pulse-repo.ts'
import { ensureAgentPulseSchema } from './pulse-schema.ts'

const STALE_LOCK_SECONDS = 120
const SCHEDULED_EVAL_COOLDOWN_MS = 60_000

export interface AgentPulseCueEvent {
  topic: string
  ownerSubject: string
  projectId?: string | null
  facts?: Record<string, unknown>
  idempotencyKey?: string
}

export interface AgentPulseWorkerTickResult {
  reclaimedStale: number
  claimedPulses: number
  emittedPulses: number
  deferredPulses: number
  skippedPulses: number
  scheduledEnqueued: number
}

export interface AgentPulseWorkerStatus {
  enabled: boolean
  pollIntervalMs: number
  lastTickAt: string | null
  activePackIds: string[]
}

export interface AgentPulseWorker {
  readonly pulseConfig: AgentPulseConfig
  getStatus: () => AgentPulseWorkerStatus
  nudge: () => void
  runOnce: (nowOverride?: Date) => Promise<AgentPulseWorkerTickResult>
  handleCueEvent: (event: AgentPulseCueEvent, nowOverride?: Date) => Promise<{ matchedRules: number }>
  triggerOperatorPulse: (params: {
    principal: OperatorPrincipal
    rawBody: unknown
    containerId: string
    now?: Date
  }) => Promise<{
    dryRun: boolean
    deduplicated: boolean
    gateDecision: OperatorPulseGateDecision
    signalId: string | null
    auditEntry: OperatorAuditEntry | null
  }>
  stop: () => Promise<void>
}

export function startAgentPulseWorker(options: {
  pool: Pool
  store: ContainerStore
  config: RuntimeConfig
  env?: Record<string, string | undefined>
  pulseConfig?: AgentPulseConfig
  now?: () => Date
}): AgentPulseWorker {
  const { pool, store, config } = options
  const pulseConfig = options.pulseConfig ?? loadAgentPulseConfig(options.env ?? process.env)
  const nowFn = options.now ?? (() => new Date())
  const activePacks = resolveActivePulsePacks(config.container, pulseConfig)
  const calendarFeed = resolveActiveCalendarFeed(pulseConfig)
  const workerId = `apw_${process.pid}_${randomUUID().slice(0, 8)}`
  const autoNudge = pulseConfig.pollIntervalMs > 0

  let stopped = false
  let tickRunning = false
  let nudgePending = false
  let lastTickAt: string | null = null
  let lastScheduledEvalMs = 0
  let inFlightTick: Promise<AgentPulseWorkerTickResult> | null = null
  const activeCuePromises = new Set<Promise<unknown>>()
  const pendingCueQueue: AgentPulseCueEvent[] = []
  const subjectMutexes = new Map<string, Promise<void>>()

  async function withSubjectLock<T>(subject: string, fn: () => Promise<T>): Promise<T> {
    const prev = subjectMutexes.get(subject) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const chained = prev.then(() => gate)
    subjectMutexes.set(subject, chained)
    await prev
    try {
      return await fn()
    } finally {
      release()
      if (subjectMutexes.get(subject) === chained) subjectMutexes.delete(subject)
    }
  }

  async function loadProjectSnapshotSafe(projectId: string | null): Promise<Project | null> {
    if (!projectId) return null
    try {
      return await store.getProjectOrThrow(projectId)
    } catch {
      return null
    }
  }

  async function resolveMostRecentActiveProjectId(ownerSubject: string): Promise<string | null> {
    const res = await pool.query(
      `SELECT id FROM projects
       WHERE subject = $1 AND purged_at IS NULL AND archived_at IS NULL
         AND status NOT IN ('archived', 'completed', 'cancelled', 'accepted')
       ORDER BY updated_at DESC, created_at DESC
       LIMIT 1`,
      [ownerSubject],
    )
    return res.rows[0]?.id ? String(res.rows[0].id) : null
  }

  const emitPulseMeshSignal = (
    params: Omit<
      Parameters<typeof emitAgentPulseMeshSignal>[0],
      'pool' | 'eventsBus' | 'sameTenantPolicy' | 'pairRateLimitPerMin'
    >,
  ) =>
    emitAgentPulseMeshSignal({
      ...params,
      pool,
      eventsBus: store.eventsBus,
      sameTenantPolicy: config.meshSameTenantPolicy,
      pairRateLimitPerMin: config.meshRateLimitPairPerMin,
    })

  async function processClaimedPulse(
    pulse: AgentPulseRecord,
    now: Date,
  ): Promise<'emitted' | 'deferred' | 'skipped'> {
    return withSubjectLock(pulse.ownerSubject, async () => {
      const targetProjectId =
        pulse.projectId ?? (await resolveMostRecentActiveProjectId(pulse.ownerSubject))
      const project = await loadProjectSnapshotSafe(targetProjectId)

      const decision = await withTransaction(pool, async (client) => {
        const res = await evaluatePulsePolicy({
          queryable: client,
          acquireAdvisoryLock: true,
          config: pulseConfig,
          ownerSubject: pulse.ownerSubject,
          projectId: targetProjectId,
          project,
          source: pulse.source,
          cueKind: pulse.cueKind,
          packId: pulse.packId,
          timezone: pulse.timezone,
          requestedWakeupPolicy: pulse.wakeupPolicy,
          overrideQuietHours: pulse.overrideQuietHours,
          originalFireAt: pulse.originalFireAt ? new Date(pulse.originalFireAt) : now,
          excludePulseId: pulse.id,
          now,
        })
        if (res.action === 'emit' && res.effectiveWakeupPolicy) {
          await client.query(
            `UPDATE agent_pulses
             SET last_fired_at = $2::timestamptz, last_effective_wakeup = $3, last_signal_id = NULL
             WHERE id = $1`,
            [pulse.id, now.toISOString(), res.effectiveWakeupPolicy],
          )
        }
        return res
      })

      if (decision.action === 'skip') {
        if (decision.deferReason === 'project_terminal') {
          await pool.query(
            `UPDATE agent_pulses
             SET status = 'cancelled', next_fire_at = NULL, last_defer_reason = 'project_terminal',
                 locked_by = NULL, locked_at = NULL, cancelled_at = COALESCE(cancelled_at, NOW()), updated_at = NOW()
             WHERE id = $1`,
            [pulse.id],
          )
        } else {
          await pool.query(
            `UPDATE agent_pulses
             SET last_defer_reason = $2, locked_by = NULL, locked_at = NULL, updated_at = NOW()
             WHERE id = $1`,
            [pulse.id, decision.deferReason ?? 'operator_paused'],
          )
        }
        return 'skipped'
      }

      if (decision.action === 'defer_quiet' || decision.action === 'defer_quota') {
        const nextStatus = decision.action === 'defer_quiet' ? 'deferred_quiet' : 'deferred_quota'
        await pool.query(
          `UPDATE agent_pulses
           SET status = $2, original_fire_at = COALESCE(original_fire_at, next_fire_at),
               next_fire_at = $3::timestamptz, last_defer_reason = $4,
               locked_by = NULL, locked_at = NULL, updated_at = NOW()
           WHERE id = $1`,
          [pulse.id, nextStatus, decision.deferUntil, decision.deferReason],
        )
        return 'deferred'
      }

      if (!targetProjectId || !decision.effectiveWakeupPolicy) {
        await pool.query(
          `UPDATE agent_pulses SET locked_by = NULL, locked_at = NULL, updated_at = NOW() WHERE id = $1`,
          [pulse.id],
        )
        return 'skipped'
      }

      const nextFireCount = pulse.fireCount + 1
      const sent = await emitPulseMeshSignal({
        pulseId: pulse.id,
        projectId: targetProjectId,
        targetRole: pulse.targetRole,
        source: pulse.source,
        triggerKind: pulse.triggerKind,
        cueKind: pulse.cueKind,
        packId: pulse.packId,
        ruleId: pulse.ruleId,
        timezone: pulse.timezone,
        effectiveWakeup: decision.effectiveWakeupPolicy,
        note: pulse.note,
        facts: pulse.facts,
        deferredFromQuietHours: pulse.status === 'deferred_quiet',
        scheduledFor: pulse.originalFireAt ? formatLocalTimeIso(new Date(pulse.originalFireAt), pulse.timezone) : null,
        idempotencyKey: `pulse_fire:${pulse.id}:${nextFireCount}`,
        now,
      })

      const hasMoreRecurring =
        Boolean(pulse.cronExpr) && (pulse.maxFires === null || nextFireCount < pulse.maxFires)
      const nextOccurrence = hasMoreRecurring
        ? computeNextCronFire(pulse.cronExpr!, now, pulse.timezone)
        : null

      await pool.query(
        `UPDATE agent_pulses
         SET status = $2, fire_count = $3, next_fire_at = $4::timestamptz, original_fire_at = NULL,
             last_fired_at = $5::timestamptz, last_signal_id = $6, last_effective_wakeup = $7,
             last_defer_reason = $8, locked_by = NULL, locked_at = NULL, updated_at = NOW()
         WHERE id = $1`,
        [
          pulse.id,
          nextOccurrence ? 'active' : 'fired',
          nextFireCount,
          nextOccurrence ? nextOccurrence.toISOString() : null,
          now.toISOString(),
          sent.signalId,
          decision.effectiveWakeupPolicy,
          decision.deferReason,
        ],
      )
      return 'emitted'
    })
  }

  async function evaluateScheduledPacksOnce(now: Date): Promise<number> {
    if (now.getTime() - lastScheduledEvalMs < SCHEDULED_EVAL_COOLDOWN_MS) return 0
    lastScheduledEvalMs = now.getTime()
    return enqueueScheduledPackPulses({
      pool,
      activePacks,
      calendarFeed,
      pulseConfig,
      resolveMostRecentActiveProjectId,
      now,
    })
  }

  async function insertEventCuePulseRow(p: {
    ownerSubject: string
    projectId: string
    source: 'platform' | 'preset_pack'
    cueKind: string
    packId: string
    ruleId: string
    nextFireAt: string | null
    originalFireAt: string | null
    wakeupPolicy: AgentPulseWakeupPolicy
    overrideQuietHours: boolean
    note: string
    facts: AgentPulseFacts
    status: AgentPulseStatus
    idempotencyKey: string
    deferReason: AgentPulseDeferReason | null
  }): Promise<void> {
    await pool.query(
      `INSERT INTO agent_pulses (
         id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
         pack_id, rule_id, schedule_kind, timezone, next_fire_at, original_fire_at,
         wakeup_policy, override_quiet_hours, note, facts_json, status, idempotency_key,
         max_fires, last_defer_reason, created_by
       ) VALUES (
         $1, $2, $3, 'frontdesk', $4, 'event_cue', $5,
         $6, $7, 'event_driven', $8, $9::timestamptz, $10::timestamptz,
         $11, $12, $13, $14::jsonb, $15, $16, 1, $17, 'preset_pack'
       ) ON CONFLICT DO NOTHING`,
      [
        `pls_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
        p.ownerSubject, p.projectId, p.source, p.cueKind, p.packId, p.ruleId,
        pulseConfig.defaultTimezone, p.nextFireAt, p.originalFireAt, p.wakeupPolicy,
        p.overrideQuietHours, p.note, JSON.stringify(p.facts), p.status,
        p.idempotencyKey.slice(0, 128), p.deferReason,
      ],
    )
  }

  async function handleCueEvent(
    event: AgentPulseCueEvent,
    nowOverride?: Date,
  ): Promise<{ matchedRules: number }> {
    if (stopped || !event || typeof event !== 'object') return { matchedRules: 0 }
    if (event.topic === AGENT_PULSE_TOPIC) return { matchedRules: 0 }

    const now = nowOverride ?? nowFn()
    const rawFacts = event.facts ?? {}
    const matched = matchCueRules(activePacks, event.topic, rawFacts)
    if (matched.length === 0) return { matchedRules: 0 }

    await ensureAgentPulseSchema(pool)

    for (const { packId, source, rule } of matched) {
      const targetProjectId =
        event.projectId?.trim() || (await resolveMostRecentActiveProjectId(event.ownerSubject))
      if (!targetProjectId) continue

      const filteredFacts = scrubPulseFacts(filterFactsByAllowlist(rawFacts, rule.factAllowlist))
      const renderedNote = scrubPulseNote(renderFactualTemplate(rule.note, filteredFacts))
      const eventKey =
        event.idempotencyKey?.trim() || `${event.topic}:${targetProjectId}:${Math.floor(now.getTime() / 1000)}`

      if (rule.delayMinutes > 0) {
        await insertEventCuePulseRow({
          ownerSubject: event.ownerSubject,
          projectId: targetProjectId,
          source,
          cueKind: rule.cueKind,
          packId,
          ruleId: rule.ruleId,
          nextFireAt: new Date(now.getTime() + rule.delayMinutes * 60_000).toISOString(),
          originalFireAt: null,
          wakeupPolicy: rule.wakeupPolicy,
          overrideQuietHours: !rule.respectQuietHours,
          note: renderedNote,
          facts: filteredFacts,
          status: 'active',
          idempotencyKey: `cue:${packId}:${rule.ruleId}:${targetProjectId}:${eventKey}`,
          deferReason: null,
        })
        continue
      }

      await withSubjectLock(event.ownerSubject, async () => {
        const project = await loadProjectSnapshotSafe(targetProjectId)
        const decision = await withTransaction(pool, async (client) =>
          evaluatePulsePolicy({
            queryable: client,
            acquireAdvisoryLock: true,
            config: pulseConfig,
            ownerSubject: event.ownerSubject,
            projectId: targetProjectId,
            project,
            source,
            cueKind: rule.cueKind,
            packId,
            timezone: pulseConfig.defaultTimezone,
            requestedWakeupPolicy: rule.wakeupPolicy,
            overrideQuietHours: !rule.respectQuietHours,
            onQuotaGate: rule.onQuotaGate,
            originalFireAt: now,
            now,
          }),
        )

        if (decision.action === 'skip') return
        if (decision.action === 'defer_quiet' || decision.action === 'defer_quota') {
          await insertEventCuePulseRow({
            ownerSubject: event.ownerSubject,
            projectId: targetProjectId,
            source,
            cueKind: rule.cueKind,
            packId,
            ruleId: rule.ruleId,
            nextFireAt: decision.deferUntil,
            originalFireAt: now.toISOString(),
            wakeupPolicy: rule.wakeupPolicy,
            overrideQuietHours: !rule.respectQuietHours,
            note: renderedNote,
            facts: filteredFacts,
            status: decision.action === 'defer_quiet' ? 'deferred_quiet' : 'deferred_quota',
            idempotencyKey: `cue_def:${packId}:${rule.ruleId}:${targetProjectId}:${eventKey}`,
            deferReason: decision.deferReason,
          })
          return
        }

        if (decision.effectiveWakeupPolicy) {
          await emitPulseMeshSignal({
            pulseId: null,
            projectId: targetProjectId,
            targetRole: 'frontdesk',
            source,
            triggerKind: 'event_cue',
            cueKind: rule.cueKind,
            packId,
            ruleId: rule.ruleId,
            timezone: pulseConfig.defaultTimezone,
            effectiveWakeup: decision.effectiveWakeupPolicy,
            note: renderedNote,
            facts: filteredFacts,
            idempotencyKey: `cue_emit:${packId}:${rule.ruleId}:${targetProjectId}:${eventKey}`.slice(0, 128),
            now,
          })
        }
      })
    }
    return { matchedRules: matched.length }
  }

  async function runOnce(nowOverride?: Date): Promise<AgentPulseWorkerTickResult> {
    if (stopped) {
      return { reclaimedStale: 0, claimedPulses: 0, emittedPulses: 0, deferredPulses: 0, skippedPulses: 0, scheduledEnqueued: 0 }
    }
    if (tickRunning && inFlightTick) {
      nudgePending = true
      return inFlightTick
    }
    tickRunning = true
    const promise = (async (): Promise<AgentPulseWorkerTickResult> => {
      try {
        const now = nowOverride ?? nowFn()
        lastTickAt = now.toISOString()
        await ensureAgentPulseSchema(pool)

        while (pendingCueQueue.length > 0 && !stopped) {
          const queued = pendingCueQueue.shift()!
          await handleCueEvent(queued, now).catch(() => {})
        }

        const cutoffIso = new Date(now.getTime() - STALE_LOCK_SECONDS * 1000).toISOString()
        const staleRes = await pool.query(
          `UPDATE agent_pulses
           SET locked_by = NULL, locked_at = NULL, updated_at = NOW()
           WHERE locked_at IS NOT NULL AND locked_at < $1::timestamptz
           RETURNING id`,
          [cutoffIso],
        )

        const scheduledEnqueued = pulseConfig.enabled ? await evaluateScheduledPacksOnce(now) : 0

        const claimedRows = await withTransaction(pool, async (client) => {
          const due = await client.query(
            `SELECT id FROM agent_pulses
             WHERE status IN ('active', 'deferred_quiet', 'deferred_quota')
               AND next_fire_at IS NOT NULL AND next_fire_at <= $1::timestamptz
               AND locked_at IS NULL
             ORDER BY next_fire_at ASC, id ASC
             LIMIT $2
             FOR UPDATE SKIP LOCKED`,
            [now.toISOString(), pulseConfig.batchLimit],
          )
          if (due.rows.length === 0) return []
          const ids = due.rows.map((r) => String(r.id))
          const upd = await client.query(
            `UPDATE agent_pulses
             SET locked_by = $2, locked_at = $3::timestamptz, updated_at = NOW()
             WHERE id = ANY($1::text[])
             RETURNING *`,
            [ids, workerId, now.toISOString()],
          )
          return upd.rows.map(mapAgentPulseRow)
        })

        let emittedPulses = 0
        let deferredPulses = 0
        let skippedPulses = 0
        for (const pulse of claimedRows) {
          const outcome = await processClaimedPulse(pulse, now)
          if (outcome === 'emitted') emittedPulses += 1
          else if (outcome === 'deferred') deferredPulses += 1
          else skippedPulses += 1
        }
        return {
          reclaimedStale: staleRes.rows.length,
          claimedPulses: claimedRows.length,
          emittedPulses,
          deferredPulses,
          skippedPulses,
          scheduledEnqueued,
        }
      } finally {
        tickRunning = false
        inFlightTick = null
        if (nudgePending && autoNudge && !stopped) {
          nudgePending = false
          queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
        }
      }
    })()
    inFlightTick = promise
    return promise
  }

  const trackCuePromise = (p: Promise<unknown>) => {
    activeCuePromises.add(p)
    void p.finally(() => activeCuePromises.delete(p))
  }

  const dispatchIncomingCue = (evt: AgentPulseCueEvent) => {
    if (stopped) return
    if (!autoNudge) {
      if (pendingCueQueue.length < 500) pendingCueQueue.push(evt)
      return
    }
    trackCuePromise(handleCueEvent(evt).catch(() => {}))
  }

  const onAgentPulseCue = (rawEvent: AgentPulseCueEvent) => {
    dispatchIncomingCue(rawEvent)
  }

  const onPlatformSignal = (signal: PlatformSignal) => {
    if (stopped || !signal || signal.topic === AGENT_PULSE_TOPIC || signal.fromUri === AGENT_PULSE_SYSTEM_FROM_URI) {
      return
    }
    if (!signal.subject) return
    dispatchIncomingCue({
      topic: signal.topic,
      ownerSubject: signal.subject,
      projectId: signal.projectId,
      facts: signal.payload,
      idempotencyKey: `sig:${signal.id}`,
    })
  }

  store.eventsBus.on('agent_pulse_cue', onAgentPulseCue)
  store.eventsBus.on('platform_signal', onPlatformSignal)

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pulseConfig.pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (!stopped) {
        void runOnce().catch((err) => {
          process.stderr.write(
            `[container-runtime] agent-pulse worker tick error: ${err instanceof Error ? err.message : String(err)}\n`,
          )
        })
      }
    }, pulseConfig.pollIntervalMs)
    pollTimer.unref?.()
  }

  return {
    pulseConfig,
    getStatus: () => ({
      enabled: pulseConfig.enabled,
      pollIntervalMs: pulseConfig.pollIntervalMs,
      lastTickAt,
      activePackIds: activePacks.map((p) => p.packId),
    }),
    nudge: () => {
      if (stopped || !autoNudge) return
      if (tickRunning) { nudgePending = true; return }
      queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
    },
    runOnce,
    handleCueEvent,
    triggerOperatorPulse: async ({ principal, rawBody, containerId, now: nowArg }) => {
      await ensureAgentPulseSchema(pool)
      const body = OperatorTriggerPulseRequestSchema.parse(rawBody)
      const reason = scrubOperatorReason(body.reason)
      const now = nowArg ?? nowFn()
      const project = await loadProjectSnapshotSafe(body.projectId)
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
        const sent = await emitPulseMeshSignal({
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
          afterJson: {
            action: 'trigger',
            gateDecision,
            signalId,
            cueKind: body.cueKind,
          },
          reason,
          idempotencyKey,
          requestHash,
          responseJson: { gateDecision, signalId },
        }),
      )
      return { dryRun: false, deduplicated: false, gateDecision, signalId, auditEntry }
    },
    stop: async () => {
      stopped = true
      nudgePending = false
      pendingCueQueue.length = 0
      store.eventsBus.off('agent_pulse_cue', onAgentPulseCue)
      store.eventsBus.off('platform_signal', onPlatformSignal)
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      if (inFlightTick) await inFlightTick.catch(() => {})
      if (activeCuePromises.size > 0) await Promise.allSettled([...activeCuePromises])
    },
  }
}
