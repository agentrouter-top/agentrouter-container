// Event-triggered PulseCueRouter handler: matches active pack rules, schedules delayed cues,
// or evaluates policy & emits immediate mesh signals with hard anti-recursion guard.
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  AGENT_PULSE_TOPIC,
  type AgentPulseDeferReason,
  type AgentPulseFacts,
  type AgentPulseStatus,
  type AgentPulseWakeupPolicy,
  type Project,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../../db.ts'
import type { AgentPulseConfig } from '../pulse-config.ts'
import {
  filterFactsByAllowlist,
  matchCueRules,
  renderFactualTemplate,
  type resolveActivePulsePacks,
} from '../pulse-packs.ts'
import { evaluatePulsePolicy } from '../pulse-policy.ts'
import { scrubPulseFacts, scrubPulseNote } from '../pulse-repo.ts'
import { ensureAgentPulseSchema } from '../pulse-schema.ts'
import { resolveMostRecentActiveProjectId } from './pulse-claim-and-reclaim.ts'
import type { PulseEmitSignalFn } from './pulse-executor.ts'

export interface AgentPulseCueEvent {
  topic: string
  ownerSubject: string
  projectId?: string | null
  facts?: Record<string, unknown>
  idempotencyKey?: string
}

export interface PulseCueHandlerDeps {
  pool: Pool
  pulseConfig: AgentPulseConfig
  activePacks: ReturnType<typeof resolveActivePulsePacks>
  nowFn: () => Date
  isStopped: () => boolean
  withSubjectLock: <T>(subject: string, fn: () => Promise<T>) => Promise<T>
  loadProjectSnapshotSafe: (projectId: string | null) => Promise<Project | null>
  emitPulseMeshSignal: PulseEmitSignalFn
}

async function insertEventCuePulseRow(
  pool: Pool,
  defaultTimezone: string,
  p: {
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
  },
): Promise<void> {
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
      defaultTimezone, p.nextFireAt, p.originalFireAt, p.wakeupPolicy,
      p.overrideQuietHours, p.note, JSON.stringify(p.facts), p.status,
      p.idempotencyKey.slice(0, 128), p.deferReason,
    ],
  )
}

export async function handlePulseCueEvent(
  deps: PulseCueHandlerDeps,
  event: AgentPulseCueEvent,
  nowOverride?: Date,
): Promise<{ matchedRules: number }> {
  const { pool, pulseConfig, activePacks, nowFn, isStopped, withSubjectLock, loadProjectSnapshotSafe, emitPulseMeshSignal } = deps
  if (isStopped() || !event || typeof event !== 'object') return { matchedRules: 0 }
  if (event.topic === AGENT_PULSE_TOPIC) return { matchedRules: 0 }

  const now = nowOverride ?? nowFn()
  const rawFacts = event.facts ?? {}
  const matched = matchCueRules([...activePacks], event.topic, rawFacts)
  if (matched.length === 0) return { matchedRules: 0 }

  await ensureAgentPulseSchema(pool)

  for (const { packId, source, rule } of matched) {
    const explicitProjectId =
      typeof event.projectId === 'string' && event.projectId.trim() ? event.projectId.trim() : null
    const targetProjectId =
      explicitProjectId ?? (await resolveMostRecentActiveProjectId(pool, event.ownerSubject))
    if (!targetProjectId) continue

    const filteredFacts = scrubPulseFacts(filterFactsByAllowlist(rawFacts, rule.factAllowlist))
    const renderedNote = scrubPulseNote(renderFactualTemplate(rule.note, filteredFacts))
    const eventKey =
      event.idempotencyKey?.trim() || `${event.topic}:${targetProjectId}:${Math.floor(now.getTime() / 1000)}`

    if (rule.delayMinutes > 0) {
      await insertEventCuePulseRow(pool, pulseConfig.defaultTimezone, {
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
      const emitIdemKey = `cue_emit:${packId}:${rule.ruleId}:${targetProjectId}:${eventKey}`.slice(0, 128)
      const txOutcome = await withTransaction(pool, async (client) => {
        const decision = await evaluatePulsePolicy({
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
        })
        let reservationId: string | null = null
        let duplicateReserved = false
        if (decision.action === 'emit' && decision.effectiveWakeupPolicy === 'when_idle') {
          const res = await client.query(
            `INSERT INTO agent_pulses (
               id, owner_subject, project_id, target_role, source, trigger_kind, cue_kind,
               pack_id, rule_id, schedule_kind, timezone, next_fire_at, wakeup_policy,
               override_quiet_hours, note, facts_json, status, idempotency_key, fire_count,
               max_fires, last_fired_at, last_effective_wakeup, last_signal_id, created_by
             ) VALUES (
               $1, $2, $3, 'frontdesk', $4, 'event_cue', $5,
               $6, $7, 'event_driven', $8, NULL, $9,
               $10, $11, $12::jsonb, 'fired', $13, 1,
               1, $14::timestamptz, 'when_idle', NULL, 'preset_pack'
             ) ON CONFLICT DO NOTHING RETURNING id`,
            [
              `pls_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
              event.ownerSubject, targetProjectId, source, rule.cueKind, packId, rule.ruleId,
              pulseConfig.defaultTimezone, rule.wakeupPolicy, !rule.respectQuietHours,
              renderedNote, JSON.stringify(filteredFacts), emitIdemKey, now.toISOString(),
            ],
          )
          if (res.rows[0]?.id) reservationId = String(res.rows[0].id)
          else duplicateReserved = true
        }
        return { decision, reservationId, duplicateReserved }
      })

      const { decision, reservationId, duplicateReserved } = txOutcome
      if (decision.action === 'skip' || duplicateReserved) return
      if (decision.action === 'defer_quiet' || decision.action === 'defer_quota') {
        await insertEventCuePulseRow(pool, pulseConfig.defaultTimezone, {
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
        let sent: Awaited<ReturnType<PulseEmitSignalFn>>
        try {
          sent = await emitPulseMeshSignal({
            pulseId: reservationId,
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
            idempotencyKey: emitIdemKey,
            now,
          })
        } catch (err) {
          if (reservationId) {
            await pool
              .query(`DELETE FROM agent_pulses WHERE id = $1 AND last_signal_id IS NULL`, [reservationId])
              .catch(() => {})
          }
          throw err
        }
        if (reservationId) {
          await pool.query(
            `UPDATE agent_pulses SET last_signal_id = $2, updated_at = NOW() WHERE id = $1`,
            [reservationId, sent.signalId],
          )
        }
      }
    })
  }
  return { matchedRules: matched.length }
}
