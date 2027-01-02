// WeChat <-> Web Space Timeline Sync Helper (`meta.channel = 'wechat'`, v2 allowlist compatible).
// Appends idempotent customer/agent `text` events into `project_events` and pushes live SSE
// on `eventsBus` so Web users and L2 handoff memory stay in sync with WeChat exchanges.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import type { EventAttachment, EventPayload, ProjectEvent } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { mapProjectEvent } from '../shared/mappers.ts'

export interface AppendWechatTimelineEventInput {
  pool: Pool
  eventsBus?: EventEmitter
  projectId: string
  actor: ProjectEvent['actor']
  body: string
  attachments?: EventAttachment[]
  meta: {
    channel: 'wechat'
    direction: 'inbound' | 'outbound'
    endpointId: string
    batchId?: string
    archivedFolder?: string
    itemCount?: number
    sharedLinkCount?: number
    attachmentCount?: number
    noAutoWake?: boolean
  }
  idempotencyKey: string
}

export async function appendWechatTimelineEvent(
  input: AppendWechatTimelineEventInput,
): Promise<{ event: ProjectEvent; deduplicated: boolean } | null> {
  const cleanBody = sanitizeFeedbackText(input.body, {
    maxChars: 3_600,
    preserveNewlines: true,
  }).text
  if (!cleanBody) return null

  const payload: Extract<EventPayload, { kind: 'text' }> = {
    kind: 'text',
    body: cleanBody,
    format: 'plain',
    attachments: (input.attachments ?? []).slice(0, 12),
    meta: { ...input.meta },
  }

  const result = await withTransaction(input.pool, async (client) => {
    const existingRes = await client.query(
      `SELECT * FROM project_events
       WHERE project_id = $1 AND idempotency_key = $2
       LIMIT 1`,
      [input.projectId, input.idempotencyKey],
    )
    if (existingRes.rows[0]) {
      return { event: mapProjectEvent(existingRes.rows[0]), deduplicated: true }
    }

    const projRes = await client.query(
      `SELECT id FROM projects WHERE id = $1 AND purged_at IS NULL LIMIT 1`,
      [input.projectId],
    )
    if (!projRes.rows[0]) return null

    const eventId = `evt_${randomUUID().slice(0, 12)}`
    const { rows } = await client.query(
      `INSERT INTO project_events (
         id, project_id, actor_role, actor_id, actor_name, actor_meta,
         payload, card_id, card_status, idempotency_key, created_at
       ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, $6::jsonb, NULL, NULL, $7, NOW())
       RETURNING *`,
      [
        eventId,
        input.projectId,
        input.actor.role,
        input.actor.id,
        input.actor.name ?? null,
        JSON.stringify(payload),
        input.idempotencyKey,
      ],
    )
    const event = mapProjectEvent(rows[0]!)
    await client.query(
      `UPDATE projects SET last_event_seq = GREATEST(COALESCE(last_event_seq, 0), $2), updated_at = NOW() WHERE id = $1`,
      [input.projectId, event.seq],
    )
    return { event, deduplicated: false }
  })

  if (result && !result.deduplicated) {
    input.eventsBus?.emit(`project:${input.projectId}`, result.event)
  }
  return result
}
