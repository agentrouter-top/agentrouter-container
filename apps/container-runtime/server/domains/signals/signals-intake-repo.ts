import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import {
  matchesEventPattern,
  type DelegationLevel,
  type EventPayload,
  type PlatformSignal,
  type PlatformSignalSeverity,
  type ProjectEvent,
  type SignalEnvelope,
  type SingleRuleWhitelistEntry,
  type WorkflowMode,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { matchesSubjectPattern, type SignalIntakeResponse, type StoreDomainContext } from '../shared/types.ts'
import { ensureSignalBusSchema, insertPlatformSignalTx } from './platform-signals-repo.ts'
import { handleSignalRecoveryTx, updateSignalCaseIntakeData } from './signal-helpers.ts'

function mapIntakeSeverityToPlatformSignal(
  severity: SignalEnvelope['severity'],
): PlatformSignalSeverity {
  if (severity === 'critical') return 'critical'
  if (severity === 'warn') return 'high'
  return 'info'
}

function resolveIntakeSummary(envelope: SignalEnvelope): string {
  if (typeof envelope.payload?.summary === 'string' && envelope.payload.summary.trim()) {
    return envelope.payload.summary.trim()
  }
  if (typeof envelope.payload?.channelName === 'string' && envelope.payload.channelName.trim()) {
    return envelope.payload.channelName.trim()
  }
  return envelope.subject
}

export class SignalsIntakeDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async evaluateSingleRuleWhitelistTx(
    client: PoolClient,
    envelope: SignalEnvelope,
    nowIso: string,
  ): Promise<{
    effectiveDelegationLevel: DelegationLevel
    matchedRule: Record<string, unknown> | null
    reason: string
  }> {
    const configuredLevel = this.ctx.getEffectiveDelegationLevel()
    if (configuredLevel !== 'single_rule_whitelist') {
      return {
        effectiveDelegationLevel: configuredLevel,
        matchedRule: null,
        reason: 'delegation_level_not_whitelist',
      }
    }

    const rules: readonly SingleRuleWhitelistEntry[] =
      this.ctx.container.gatePolicy?.whitelistedRules ?? []
    if (rules.length === 0) {
      return {
        effectiveDelegationLevel: 'approval_always',
        matchedRule: null,
        reason: 'no_whitelisted_rules_configured_fallback_approval_always',
      }
    }

    const payloadObj = envelope.payload ?? {}
    const proposedObj =
      payloadObj.proposedAction &&
      typeof payloadObj.proposedAction === 'object' &&
      !Array.isArray(payloadObj.proposedAction)
        ? (payloadObj.proposedAction as Record<string, unknown>)
        : null
    const rawActionKind =
      typeof payloadObj.actionKind === 'string' && payloadObj.actionKind.trim()
        ? payloadObj.actionKind.trim()
        : proposedObj && typeof proposedObj.actionKind === 'string' && proposedObj.actionKind.trim()
          ? proposedObj.actionKind.trim()
          : null
    const rawBlastRadius =
      payloadObj.blastRadius ?? proposedObj?.blastRadius ?? payloadObj.affectedCount ?? 1
    const blastRadius = Number(rawBlastRadius)

    if (!rawActionKind || !Number.isInteger(blastRadius) || blastRadius < 1) {
      return {
        effectiveDelegationLevel: 'approval_always',
        matchedRule: null,
        reason: 'missing_or_invalid_action_bounds_fallback_approval_always',
      }
    }

    for (const rule of rules) {
      if (rule.eventType !== envelope.event_type) continue
      if (!matchesSubjectPattern(envelope.subject, rule.subjectPattern)) continue
      if (rule.actionKind !== rawActionKind) continue
      if (blastRadius > rule.maxBlastRadius) continue

      const cutoffIso = new Date(Date.now() - rule.cooldownSeconds * 1000).toISOString()
      const recentRes = await client.query(
        `SELECT id FROM projects
         WHERE container_id = $1
           AND intake_data->'signalCase'->'whitelistMatch'->>'ruleId' = $2
           AND created_at > $3::timestamptz
         LIMIT 1`,
        [this.ctx.container.id, rule.ruleId, cutoffIso],
      )
      if (recentRes.rows[0]) {
        return {
          effectiveDelegationLevel: 'approval_always',
          matchedRule: null,
          reason: `whitelist_rule_${rule.ruleId}_cooldown_active_fallback_approval_always`,
        }
      }

      return {
        effectiveDelegationLevel: 'single_rule_whitelist',
        matchedRule: {
          ruleId: rule.ruleId,
          eventType: rule.eventType,
          subjectPattern: rule.subjectPattern,
          actionKind: rule.actionKind,
          blastRadius,
          maxBlastRadius: rule.maxBlastRadius,
          cooldownSeconds: rule.cooldownSeconds,
          matchedAt: nowIso,
        },
        reason: 'matched',
      }
    }

    return {
      effectiveDelegationLevel: 'approval_always',
      matchedRule: null,
      reason: 'no_whitelist_rule_matched_fallback_approval_always',
    }
  }

  async ingestSignal(envelope: SignalEnvelope): Promise<SignalIntakeResponse> {
    const writtenStoragePaths: string[] = []
    let notifyPayload: { projectId: string; event: ProjectEvent } | null = null
    let emittedPlatformSignal: PlatformSignal | null = null

    await ensureSignalBusSchema(this.ctx.pool)

    const recordOpsPlatformSignalTx = async (
      client: PoolClient,
      meta: {
        projectId: string | null
        caseId: string | null
        outcome: string
        occurrenceCount?: number
      },
    ): Promise<void> => {
      const payloadSummary = resolveIntakeSummary(envelope)
      const sigTitle = `[${envelope.severity.toUpperCase()}] ${payloadSummary} · ${envelope.event_type}`.slice(
        0,
        200,
      )
      const sigSummary = `${envelope.source} ${envelope.event_type} (${envelope.subject}): ${payloadSummary}`.slice(
        0,
        1000,
      )
      const sigRes = await insertPlatformSignalTx(client, {
        topic: 'ops.supply_alert',
        severity: mapIntakeSeverityToPlatformSignal(envelope.severity),
        source: 'webhook_intake',
        projectId: meta.projectId,
        subject: envelope.subject,
        actorRole: 'system',
        actorId: envelope.source,
        title: sigTitle,
        summary: sigSummary,
        payload: {
          eventId: envelope.event_id,
          eventType: envelope.event_type,
          dedupeKey: envelope.dedupe_key,
          traceId: envelope.trace_id,
          occurredAt: envelope.occurred_at,
          outcome: meta.outcome,
          ...(meta.caseId ? { caseId: meta.caseId } : {}),
          ...(meta.occurrenceCount !== undefined ? { occurrenceCount: meta.occurrenceCount } : {}),
          ...(envelope.payload ?? {}),
        },
        idempotencyKey: `intake:${envelope.event_id}`,
      })
      if (!sigRes.deduplicated) {
        emittedPlatformSignal = sigRes.signal
      }
    }

    let txResult: SignalIntakeResponse
    try {
      txResult = await withTransaction(this.ctx.pool, async (client) => {
        const dupRes = await client.query(
          `SELECT * FROM signal_deliveries WHERE event_id = $1`,
          [envelope.event_id],
        )
        if (dupRes.rows[0]) {
          const prev = dupRes.rows[0]
          return {
            status: 200,
            body: {
              accepted: true,
              duplicate: true,
              eventId: String(prev.event_id),
              outcome: String(prev.outcome),
              caseId: prev.case_id ? String(prev.case_id) : null,
              projectId: prev.project_id ? String(prev.project_id) : null,
            },
          }
        }

        if (envelope.event_type === 'operator.webhook_test.v1') {
          const ins = await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, NULL, NULL, 'webhook_test', NOW()
             )
             ON CONFLICT (event_id) DO NOTHING
             RETURNING event_id`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
            ],
          )
          if ((ins.rowCount ?? ins.rows.length) === 0) {
            return {
              status: 200,
              body: {
                accepted: true,
                duplicate: true,
                eventId: envelope.event_id,
                outcome: 'webhook_test',
                caseId: null,
                projectId: null,
              },
            }
          }
          return {
            status: 200,
            body: {
              ok: true,
              accepted: true,
              test: true,
              eventId: envelope.event_id,
            },
          }
        }

        const eventCatalog = this.ctx.container.eventCatalog
        const isSubscribed =
          Boolean(eventCatalog?.intakeEnabled) &&
          matchesEventPattern(envelope.event_type, eventCatalog?.acceptedPatterns ?? [])

        if (!isSubscribed) {
          await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, NULL, NULL, 'ignored', NOW()
             )
             ON CONFLICT (event_id) DO NOTHING`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
            ],
          )
          return {
            status: 200,
            body: {
              accepted: false,
              ignored: true,
              reason: 'event_type_not_subscribed',
              eventId: envelope.event_id,
            },
          }
        }

        // Serialize concurrent arrivals with identical dedupe_key before querying/creating active cases
        await client.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          `${this.ctx.container.id}:${envelope.dedupe_key}`,
        ])

        // Re-check event_id idempotency after acquiring advisory lock
        const dupAfterLock = await client.query(
          `SELECT * FROM signal_deliveries WHERE event_id = $1`,
          [envelope.event_id],
        )
        if (dupAfterLock.rows[0]) {
          const prev = dupAfterLock.rows[0]
          return {
            status: 200,
            body: {
              accepted: true,
              duplicate: true,
              eventId: String(prev.event_id),
              outcome: String(prev.outcome),
              caseId: prev.case_id ? String(prev.case_id) : null,
              projectId: prev.project_id ? String(prev.project_id) : null,
            },
          }
        }

        const activeRes = await client.query(
          `SELECT sc.*, p.status AS project_status, p.purged_at AS project_purged_at, p.intake_data AS project_intake_data
           FROM signal_cases sc
           JOIN projects p ON p.id = sc.project_id
           WHERE sc.container_id = $1
             AND sc.dedupe_key = $2
             AND sc.status IN ('open', 'mitigated')
           FOR UPDATE OF sc, p`,
          [this.ctx.container.id, envelope.dedupe_key],
        )
        let activeCase = activeRes.rows[0] ?? null
        if (
          activeCase &&
          (activeCase.project_purged_at ||
            activeCase.project_status === 'completed' ||
            activeCase.project_status === 'cancelled')
        ) {
          const settledStatus =
            activeCase.project_purged_at || activeCase.project_status === 'cancelled'
              ? 'closed'
              : 'resolved'
          await client.query(
            `UPDATE signal_cases SET status = $2, updated_at = NOW() WHERE id = $1`,
            [String(activeCase.id), settledStatus],
          )
          activeCase = null
        }
        const nowIso = new Date().toISOString()
        const signalActor: ProjectEvent['actor'] = {
          role: 'system',
          id: 'signal_intake',
          name: '外部信号接入',
        }

        if (envelope.event_type === 'supply.channel.recovered.v1') {
          const recovered = await handleSignalRecoveryTx({
            ctx: this.ctx,
            client,
            envelope,
            activeCase,
            nowIso,
            signalActor,
          })
          if (recovered.notifyPayload) notifyPayload = recovered.notifyPayload
          await recordOpsPlatformSignalTx(client, {
            projectId: recovered.notifyPayload?.projectId ?? null,
            caseId:
              typeof recovered.response.body.caseId === 'string'
                ? recovered.response.body.caseId
                : null,
            outcome: recovered.response.body.noOpenCase ? 'recovery_noop' : 'recovered',
            occurrenceCount:
              typeof recovered.response.body.occurrenceCount === 'number'
                ? recovered.response.body.occurrenceCount
                : undefined,
          })
          return recovered.response
        }

        const cooldownSeconds = eventCatalog?.cooldownSeconds ?? 300
        const occurredMs = Date.parse(envelope.occurred_at)
        const cooldownUntil = new Date(
          (Number.isFinite(occurredMs) ? occurredMs : Date.now()) + cooldownSeconds * 1000,
        ).toISOString()
        const shouldCoalesce = eventCatalog?.coalesceByDedupeKey !== false

        if (
          shouldCoalesce &&
          activeCase &&
          activeCase.project_status !== 'completed' &&
          activeCase.project_status !== 'cancelled'
        ) {
          const caseId = String(activeCase.id)
          const projectId = String(activeCase.project_id)
          const nextCount = Number(activeCase.occurrence_count ?? 1) + 1
          const existingTimeline = Array.isArray(activeCase.timeline)
            ? (activeCase.timeline as Array<Record<string, unknown>>)
            : []
          const nextTimeline = [
            ...existingTimeline,
            {
              eventId: envelope.event_id,
              eventType: envelope.event_type,
              severity: envelope.severity,
              occurredAt: envelope.occurred_at,
              traceId: envelope.trace_id,
              summary: `第 ${nextCount} 次重复信号合单`,
              payload: envelope.payload,
            },
          ]

          await client.query(
            `UPDATE signal_cases
             SET occurrence_count = $2,
                 last_seen_at = NOW(),
                 cooldown_until = $3::timestamptz,
                 latest_event_type = $4,
                 severity = $5,
                 latest_event_id = $6,
                 latest_trace_id = $7,
                 latest_payload = $8::jsonb,
                 timeline = $9::jsonb,
                 updated_at = NOW()
             WHERE id = $1`,
            [
              caseId,
              nextCount,
              cooldownUntil,
              envelope.event_type,
              envelope.severity,
              envelope.event_id,
              envelope.trace_id,
              JSON.stringify(envelope.payload),
              JSON.stringify(nextTimeline),
            ],
          )

          const projRowRes = await client.query(`SELECT subject, intake_data FROM projects WHERE id = $1`, [
            projectId,
          ])
          const projSubject = String(projRowRes.rows[0]?.subject ?? this.ctx.signalIntakeConfig.defaultOwnerSubject)
          const updatedIntake = updateSignalCaseIntakeData(
            (projRowRes.rows[0]?.intake_data ?? {}) as Record<string, unknown>,
            {
              occurrenceCount: nextCount,
              lastSeenAt: nowIso,
              cooldownUntil,
              latestEventId: envelope.event_id,
              latestEventType: envelope.event_type,
              latestTraceId: envelope.trace_id,
              latestPayload: envelope.payload,
              timeline: nextTimeline,
            },
          )

          await client.query(
            `UPDATE projects SET intake_data = $2::jsonb, updated_at = NOW() WHERE id = $1`,
            [projectId, JSON.stringify(updatedIntake)],
          )

          const evidenceArea = this.ctx.container.spacePolicy?.probeEvidenceArea ?? 'inputs'
          const probeFilename = `probe-signal-${String(nextCount).padStart(3, '0')}.json`
          const probeFileId = `fil_${randomUUID().slice(0, 12)}`
          const probeBytes = Buffer.from(
            JSON.stringify(
              {
                eventId: envelope.event_id,
                eventType: envelope.event_type,
                schemaVersion: envelope.schema_version,
                occurredAt: envelope.occurred_at,
                source: envelope.source,
                severity: envelope.severity,
                subject: envelope.subject,
                dedupeKey: envelope.dedupe_key,
                traceId: envelope.trace_id,
                occurrenceCount: nextCount,
                payload: envelope.payload,
              },
              null,
              2,
            ),
            'utf8',
          )
          const storedProbe = await this.ctx.storage.writeProjectFile({
            subject: projSubject,
            projectId,
            area: evidenceArea,
            fileId: probeFileId,
            relativePath: probeFilename,
            data: probeBytes,
          })
          writtenStoragePaths.push(storedProbe.storageRelPath)

          await client.query(
            `INSERT INTO sandbox_files (
               id, project_id, subject, area, path, filename, mime_type,
               bytes, sha256, version, uploaded_by, storage_rel_path, created_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, 'application/json; charset=utf-8',
               $7, $8, $9, 'agent', $10, NOW()
             )`,
            [
              probeFileId,
              projectId,
              projSubject,
              evidenceArea,
              probeFilename,
              probeFilename,
              storedProbe.bytes,
              storedProbe.sha256,
              `v${nextCount}`,
              storedProbe.storageRelPath,
            ],
          )

          const { event } = await this.ctx.appendEventTx(client, projectId, signalActor, {
            kind: 'signal_received',
            eventId: envelope.event_id,
            eventType: envelope.event_type,
            source: envelope.source,
            severity: envelope.severity,
            subject: envelope.subject,
            dedupeKey: envelope.dedupe_key,
            traceId: envelope.trace_id,
            occurredAt: envelope.occurred_at,
            caseId,
            coalesced: true,
            occurrenceCount: nextCount,
            payload: envelope.payload,
          })

          await client.query(
            `INSERT INTO signal_deliveries (
               event_id, event_type, source, severity, subject, dedupe_key, trace_id,
               occurred_at, payload, case_id, project_id, outcome, received_at
             ) VALUES (
               $1, $2, $3, $4, $5, $6, $7,
               $8::timestamptz, $9::jsonb, $10, $11, 'coalesced', NOW()
             )`,
            [
              envelope.event_id,
              envelope.event_type,
              envelope.source,
              envelope.severity,
              envelope.subject,
              envelope.dedupe_key,
              envelope.trace_id,
              envelope.occurred_at,
              JSON.stringify(envelope.payload),
              caseId,
              projectId,
            ],
          )

          await recordOpsPlatformSignalTx(client, {
            projectId,
            caseId,
            outcome: 'coalesced',
            occurrenceCount: nextCount,
          })

          notifyPayload = { projectId, event }
          return {
            status: 200,
            body: {
              accepted: true,
              coalesced: true,
              caseId,
              projectId,
              occurrenceCount: nextCount,
              eventId: envelope.event_id,
            },
          }
        }

        // Open a brand new signal case + project
        const projectId = `prj_${randomUUID().slice(0, 12)}`
        const caseId = `cas_${randomUUID().slice(0, 12)}`
        const ownerSubject =
          this.ctx.signalIntakeConfig.defaultOwnerSubject ||
          eventCatalog?.defaultOwnerSubject ||
          'ops_operator'
        const workflowMode: WorkflowMode = eventCatalog?.defaultWorkflowMode ?? 'direct'
        const initialStage = this.ctx.container.stages[0]?.id ?? null
        const whitelistEval = await this.evaluateSingleRuleWhitelistTx(client, envelope, nowIso)

        const initialTimeline = [
          {
            eventId: envelope.event_id,
            eventType: envelope.event_type,
            severity: envelope.severity,
            occurredAt: envelope.occurred_at,
            traceId: envelope.trace_id,
            summary: '首次告警接入建单',
            payload: envelope.payload,
          },
        ]

        const signalCaseData: Record<string, unknown> = {
          caseId,
          dedupeKey: envelope.dedupe_key,
          source: envelope.source,
          subject: envelope.subject,
          severity: envelope.severity,
          status: 'open',
          occurrenceCount: 1,
          firstSeenAt: nowIso,
          lastSeenAt: nowIso,
          cooldownUntil,
          latestEventId: envelope.event_id,
          latestEventType: envelope.event_type,
          latestTraceId: envelope.trace_id,
          latestPayload: envelope.payload,
          timeline: initialTimeline,
          delegationLevel: whitelistEval.effectiveDelegationLevel,
          whitelistDecision: whitelistEval.reason,
          ...(whitelistEval.matchedRule ? { whitelistMatch: whitelistEval.matchedRule } : {}),
        }

        const payloadSummary =
          typeof envelope.payload?.summary === 'string' && envelope.payload.summary.trim()
            ? envelope.payload.summary.trim()
            : typeof envelope.payload?.channelName === 'string' &&
                envelope.payload.channelName.trim()
              ? envelope.payload.channelName.trim()
              : envelope.subject
        const title = `[${envelope.severity.toUpperCase()}] ${payloadSummary} · ${envelope.event_type}`.slice(
          0,
          200,
        )

        const activeBilling = await this.ctx.resolveActiveBillingAccountTx(client, ownerSubject, ownerSubject, {
          grantStarter: false,
        })

        await client.query(
          `INSERT INTO projects (
             id, container_id, subject, billing_account_id, title, status, workflow_mode,
             payment_status, upload_unlocked, studio_status, quota_status,
             usage_monthly_pass_tokens, current_stage_id, intake_data,
             mounted_vault_profile_id, last_event_seq, created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, 'open', $6,
             'waived', TRUE, NULL, 'normal',
             0, $7, $8::jsonb,
             NULL, 0, NOW(), NOW()
           )`,
          [
            projectId,
            this.ctx.container.id,
            ownerSubject,
            activeBilling.account.id,
            title,
            workflowMode,
            initialStage,
            JSON.stringify({ signalCase: signalCaseData }),
          ],
        )

        await client.query(
          `INSERT INTO signal_cases (
             id, container_id, dedupe_key, project_id, subject, source,
             latest_event_type, severity, status, occurrence_count,
             first_seen_at, last_seen_at, cooldown_until,
             latest_event_id, latest_trace_id, latest_payload, timeline,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6,
             $7, $8, 'open', 1,
             NOW(), NOW(), $9::timestamptz,
             $10, $11, $12::jsonb, $13::jsonb,
             NOW(), NOW()
           )`,
          [
            caseId,
            this.ctx.container.id,
            envelope.dedupe_key,
            projectId,
            envelope.subject,
            envelope.source,
            envelope.event_type,
            envelope.severity,
            cooldownUntil,
            envelope.event_id,
            envelope.trace_id,
            JSON.stringify(envelope.payload),
            JSON.stringify(initialTimeline),
          ],
        )

        const evidenceArea = this.ctx.container.spacePolicy?.probeEvidenceArea ?? 'inputs'
        const probeFilename = 'probe-signal-001.json'
        const probeFileId = `fil_${randomUUID().slice(0, 12)}`
        const probeBytes = Buffer.from(
          JSON.stringify(
            {
              eventId: envelope.event_id,
              eventType: envelope.event_type,
              schemaVersion: envelope.schema_version,
              occurredAt: envelope.occurred_at,
              source: envelope.source,
              severity: envelope.severity,
              subject: envelope.subject,
              dedupeKey: envelope.dedupe_key,
              traceId: envelope.trace_id,
              occurrenceCount: 1,
              payload: envelope.payload,
            },
            null,
            2,
          ),
          'utf8',
        )
        const storedProbe = await this.ctx.storage.writeProjectFile({
          subject: ownerSubject,
          projectId,
          area: evidenceArea,
          fileId: probeFileId,
          relativePath: probeFilename,
          data: probeBytes,
        })
        writtenStoragePaths.push(storedProbe.storageRelPath)

        await client.query(
          `INSERT INTO sandbox_files (
             id, project_id, subject, area, path, filename, mime_type,
             bytes, sha256, version, uploaded_by, storage_rel_path, created_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, 'application/json; charset=utf-8',
             $7, $8, 'v1', 'agent', $9, NOW()
           )`,
          [
            probeFileId,
            projectId,
            ownerSubject,
            evidenceArea,
            probeFilename,
            probeFilename,
            storedProbe.bytes,
            storedProbe.sha256,
            storedProbe.storageRelPath,
          ],
        )

        const { event } = await this.ctx.appendEventTx(client, projectId, signalActor, {
          kind: 'signal_received',
          eventId: envelope.event_id,
          eventType: envelope.event_type,
          source: envelope.source,
          severity: envelope.severity,
          subject: envelope.subject,
          dedupeKey: envelope.dedupe_key,
          traceId: envelope.trace_id,
          occurredAt: envelope.occurred_at,
          caseId,
          coalesced: false,
          occurrenceCount: 1,
          payload: envelope.payload,
        })

        await client.query(
          `INSERT INTO signal_deliveries (
             event_id, event_type, source, severity, subject, dedupe_key, trace_id,
             occurred_at, payload, case_id, project_id, outcome, received_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7,
             $8::timestamptz, $9::jsonb, $10, $11, 'opened', NOW()
           )`,
          [
            envelope.event_id,
            envelope.event_type,
            envelope.source,
            envelope.severity,
            envelope.subject,
            envelope.dedupe_key,
            envelope.trace_id,
            envelope.occurred_at,
            JSON.stringify(envelope.payload),
            caseId,
            projectId,
          ],
        )

        await recordOpsPlatformSignalTx(client, {
          projectId,
          caseId,
          outcome: 'opened',
          occurrenceCount: 1,
        })

        notifyPayload = { projectId, event }
        return {
          status: 201,
          body: {
            accepted: true,
            coalesced: false,
            caseId,
            projectId,
            occurrenceCount: 1,
            eventId: envelope.event_id,
            delegationLevel: whitelistEval.effectiveDelegationLevel,
            whitelistMatched: Boolean(whitelistEval.matchedRule),
          },
        }
      })
    } catch (err) {
      for (const relPath of writtenStoragePaths) {
        await this.ctx.storage.deleteStoredFile(relPath).catch(() => {})
      }
      throw err
    }

    const emitted = notifyPayload as { projectId: string; event: ProjectEvent } | null
    if (emitted) {
      this.ctx.notifyProject(emitted.projectId, emitted.event)
    }
    if (emittedPlatformSignal) {
      this.ctx.eventsBus.emit('platform_signal', emittedPlatformSignal)
    }
    return txResult
  }

}
