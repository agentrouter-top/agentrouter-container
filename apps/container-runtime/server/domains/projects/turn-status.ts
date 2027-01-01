// Server-driven `turn_status` event lifecycle helpers.
// Emits first-class `running` / `done` turn status events into `project_events`
// so v2 clients remain pure event projections with zero client-side guessing.
import type { PoolClient } from 'pg'
import type { EventLane, Project, ProjectEvent } from '@agentrouter-top/container-protocol'
import type { StoreDomainContext } from '../shared/types.ts'

export const TURN_STATUS_RUNNING_LABEL = '正在思考…'
export const TURN_STATUS_DONE_LABEL = '已完成'

const TURN_STATUS_ACTOR: ProjectEvent['actor'] = {
  role: 'system',
  id: 'turn-status',
  name: '主助理',
}

export async function emitTurnStatusRunningTx(
  client: PoolClient,
  ctx: StoreDomainContext,
  project: Pick<Project, 'id' | 'deliveryReleaseMode'>,
  customerEvent: ProjectEvent,
  lane?: EventLane,
): Promise<ProjectEvent | null> {
  if (project.deliveryReleaseMode === 'manual_release') return null
  const turnId = `turn:${customerEvent.seq}`
  const appended = await ctx.appendEventTx(
    client,
    project.id,
    TURN_STATUS_ACTOR,
    {
      kind: 'turn_status',
      turnId,
      status: 'running',
      label: TURN_STATUS_RUNNING_LABEL,
      replyToSeq: customerEvent.seq,
      ...(lane ? { lane } : {}),
    },
    `turn-status:running:${customerEvent.seq}`,
  )
  return appended.deduplicated ? null : appended.event
}

export async function emitTurnStatusDoneTx(
  client: PoolClient,
  ctx: StoreDomainContext,
  project: Pick<Project, 'id'>,
  agentEvent: ProjectEvent,
): Promise<ProjectEvent | null> {
  if (agentEvent.actor.role !== 'agent') return null
  const payload = agentEvent.payload
  if (payload.kind !== 'text' && payload.kind !== 'ui_component' && payload.kind !== 'card') {
    return null
  }
  if (
    payload.kind === 'text' &&
    payload.meta &&
    (payload.meta.internal === true ||
      payload.meta.whisper === true ||
      payload.meta.visibility === 'internal')
  ) {
    return null
  }

  let targetRow: Record<string, unknown> | undefined
  if (payload.kind === 'text' && typeof payload.replyToSeq === 'number' && payload.replyToSeq > 0) {
    const specificTurnId = `turn:${payload.replyToSeq}`
    const specificRes = await client.query(
      `SELECT payload
       FROM project_events
       WHERE project_id = $1
         AND payload->>'kind' = 'turn_status'
         AND payload->>'turnId' = $2
       ORDER BY seq DESC
       LIMIT 1`,
      [project.id, specificTurnId],
    )
    targetRow = specificRes.rows[0]
  }

  if (!targetRow) {
    const latestRes = await client.query(
      `SELECT payload
       FROM project_events
       WHERE project_id = $1
         AND payload->>'kind' = 'turn_status'
       ORDER BY seq DESC
       LIMIT 1`,
      [project.id],
    )
    targetRow = latestRes.rows[0]
  }

  const latestPayload = targetRow?.payload as Record<string, unknown> | undefined
  if (!latestPayload || latestPayload.status !== 'running') {
    return null
  }

  const turnId = typeof latestPayload.turnId === 'string' && latestPayload.turnId.trim()
    ? latestPayload.turnId.trim()
    : null
  if (!turnId) return null

  const replyToSeq =
    typeof latestPayload.replyToSeq === 'number' &&
    Number.isInteger(latestPayload.replyToSeq) &&
    latestPayload.replyToSeq > 0
      ? latestPayload.replyToSeq
      : undefined
  const lane =
    latestPayload.lane === 'frontdesk' ||
    latestPayload.lane === 'worker' ||
    latestPayload.lane === 'system'
      ? (latestPayload.lane as EventLane)
      : undefined

  const appended = await ctx.appendEventTx(
    client,
    project.id,
    TURN_STATUS_ACTOR,
    {
      kind: 'turn_status',
      turnId,
      status: 'done',
      label: TURN_STATUS_DONE_LABEL,
      ...(replyToSeq !== undefined ? { replyToSeq } : {}),
      ...(lane ? { lane } : {}),
    },
    `turn-status:done:${turnId}`,
  )
  return appended.deduplicated ? null : appended.event
}
