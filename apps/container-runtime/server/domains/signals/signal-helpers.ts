import type { PoolClient } from 'pg'
import type { EventPayload, ProjectEvent, SignalEnvelope } from '@agentrouter-top/container-protocol'
import type { SignalIntakeResponse, StoreDomainContext } from '../shared/types.ts'

export function updateSignalCaseIntakeData(
  intakeData: Record<string, unknown>,
  patch: Record<string, unknown>,
): Record<string, unknown> {
  const existing =
    intakeData.signalCase &&
    typeof intakeData.signalCase === 'object' &&
    !Array.isArray(intakeData.signalCase)
      ? (intakeData.signalCase as Record<string, unknown>)
      : {}
  return {
    ...intakeData,
    signalCase: {
      ...existing,
      ...patch,
    },
  }
}

export async function handleSignalRecoveryTx(params: {
  ctx: StoreDomainContext
  client: PoolClient
  envelope: SignalEnvelope
  activeCase: Record<string, unknown> | null
  nowIso: string
  signalActor: ProjectEvent['actor']
}): Promise<{
  response: SignalIntakeResponse
  notifyPayload: { projectId: string; event: ProjectEvent } | null
}> {
  const { ctx, client, envelope, activeCase, nowIso, signalActor } = params
  if (
    !activeCase ||
    activeCase.project_status === 'completed' ||
    activeCase.project_status === 'cancelled'
  ) {
    await client.query(
      `INSERT INTO signal_deliveries (
         event_id, event_type, source, severity, subject, dedupe_key, trace_id,
         occurred_at, payload, case_id, project_id, outcome, received_at
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8::timestamptz, $9::jsonb, NULL, NULL, 'recovery_noop', NOW()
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
      response: {
        status: 200,
        body: {
          accepted: true,
          recovered: true,
          noOpenCase: true,
          eventId: envelope.event_id,
        },
      },
      notifyPayload: null,
    }
  }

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
      summary: '上游信号已恢复',
      payload: envelope.payload,
    },
  ]

  await client.query(
    `UPDATE signal_cases
     SET status = 'recovered_upstream',
         occurrence_count = $2,
         last_seen_at = NOW(),
         latest_event_type = $3,
         severity = $4,
         latest_event_id = $5,
         latest_trace_id = $6,
         latest_payload = $7::jsonb,
         timeline = $8::jsonb,
         updated_at = NOW()
     WHERE id = $1`,
    [
      caseId,
      nextCount,
      envelope.event_type,
      envelope.severity,
      envelope.event_id,
      envelope.trace_id,
      JSON.stringify(envelope.payload),
      JSON.stringify(nextTimeline),
    ],
  )

  const openCardsRes = await client.query(
    `SELECT seq, payload
     FROM project_events
     WHERE project_id = $1 AND card_id IS NOT NULL AND card_status = 'open'
     FOR UPDATE`,
    [projectId],
  )
  for (const cardRow of openCardsRes.rows) {
    const p = cardRow.payload as Extract<EventPayload, { kind: 'card' }>
    if (p.kind === 'card' && p.card.type === 'approval_gate') {
      const supersededPayload: EventPayload = {
        ...p,
        status: 'superseded',
        card: {
          ...p.card,
          approvalStatus: 'recovered_upstream',
        },
      }
      await client.query(
        `UPDATE project_events
         SET card_status = 'superseded', payload = $2::jsonb
         WHERE seq = $1`,
        [cardRow.seq, JSON.stringify(supersededPayload)],
      )
    }
  }

  const updatedIntake = updateSignalCaseIntakeData(
    (activeCase.project_intake_data ?? {}) as Record<string, unknown>,
    {
      status: 'recovered_upstream',
      occurrenceCount: nextCount,
      lastSeenAt: nowIso,
      latestEventId: envelope.event_id,
      latestEventType: envelope.event_type,
      latestTraceId: envelope.trace_id,
      latestPayload: envelope.payload,
      timeline: nextTimeline,
    },
  )

  await client.query(
    `UPDATE projects
     SET status = 'completed', intake_data = $2::jsonb, updated_at = NOW()
     WHERE id = $1`,
    [projectId, JSON.stringify(updatedIntake)],
  )

  const { event } = await ctx.appendEventTx(client, projectId, signalActor, {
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
       $8::timestamptz, $9::jsonb, $10, $11, 'recovered', NOW()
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

  return {
    response: {
      status: 200,
      body: {
        accepted: true,
        recovered: true,
        caseId,
        projectId,
        occurrenceCount: nextCount,
        eventId: envelope.event_id,
      },
    },
    notifyPayload: { projectId, event },
  }
}
