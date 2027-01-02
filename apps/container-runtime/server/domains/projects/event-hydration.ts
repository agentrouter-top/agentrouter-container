// Compacted tail hydration for GET /api/container/v1/projects/:id (and optional beforeSeq pagination).
// Preserves 100% of substantive conversation/deliverable/annotation/canvas/feedback events while
// collapsing superseded intermediate process snapshots (turn_trace, background_tasks, swarm snapshots,
// coordinator_receipt, subagent_tree, tool_activity) without touching raw ASC getEvents().
import type { Pool } from 'pg'
import type { Project, ProjectEvent } from '@agentrouter-top/container-protocol'
import { mapProjectEvent } from '../shared/mappers.ts'
import {
  MANUAL_RELEASE_HIDDEN_EVENT_KINDS,
  shouldHideWorkingArea,
  type ProjectAccessContext,
} from '../shared/types.ts'

export const DEFAULT_HYDRATION_LIMIT = 250
export const MAX_HYDRATION_LIMIT = 500
export const HYDRATION_SCAN_CHUNK_SIZE = 500
export const MAX_SWARM_POSTS_WITHOUT_SNAPSHOT = 40

const LIVE_TEAM_BOARD_TASK_TYPES = new Set([
  'swarm_board',
  'swarm_board_post',
  'swarm_board_snapshot',
  'swarm_post',
  'swarm_snapshot',
  'swarm_live',
])

export function isLiveTeamBoardSseEvent(evt: unknown): boolean {
  if (!evt || typeof evt !== 'object') return false
  const payload = (evt as { payload?: Record<string, unknown> }).payload
  if (!payload || typeof payload !== 'object') return false
  const kind = typeof payload.kind === 'string' ? payload.kind : ''
  if (LIVE_TEAM_BOARD_TASK_TYPES.has(kind)) return true
  if (kind === 'team_activity') {
    const tt = typeof payload.taskType === 'string' ? payload.taskType : ''
    return LIVE_TEAM_BOARD_TASK_TYPES.has(tt)
  }
  return false
}

export function shouldHideLiveTeamBoardEvents(
  project: Pick<Project, 'runtimeEntitlements'>,
  expectedSubject?: string | ProjectAccessContext,
): boolean {
  if (expectedSubject === undefined) return false
  if (typeof expectedSubject === 'object' && expectedSubject.isExplicitOperator) {
    return false
  }
  return project.runtimeEntitlements?.liveTeamBoard !== true
}

export async function buildManualReleaseEventFilter(
  pool: Pool,
  projectId: string,
): Promise<(evt: ProjectEvent) => boolean> {
  const workingFilesRes = await pool.query(
    `SELECT id FROM sandbox_files WHERE project_id = $1 AND area = 'working'`,
    [projectId],
  )
  const workingFileIds = new Set(workingFilesRes.rows.map((r) => String(r.id)))

  let workingAnnotationIds = new Set<string>()
  if (workingFileIds.size > 0) {
    const workingAnnRes = await pool.query(
      `SELECT id FROM project_annotations
       WHERE project_id = $1 AND target_kind = 'file' AND target_id = ANY($2::text[])`,
      [projectId, [...workingFileIds]],
    )
    workingAnnotationIds = new Set(workingAnnRes.rows.map((r) => String(r.id)))
  }

  return (evt: ProjectEvent): boolean => {
    const payload = evt.payload
    if (MANUAL_RELEASE_HIDDEN_EVENT_KINDS.has(payload.kind)) {
      return false
    }
    if (payload.kind === 'file_updated') {
      const payloadArea = (payload as Record<string, unknown>).area
      if (payloadArea === 'working' || workingFileIds.has(payload.fileId)) {
        return false
      }
    }
    if (payload.kind === 'annotation') {
      if (
        workingAnnotationIds.has(payload.annotationId) ||
        (payload.anchor.targetKind === 'file' && workingFileIds.has(payload.anchor.targetId))
      ) {
        return false
      }
    }
    if (payload.kind === 'annotation_batch' || payload.kind === 'annotation_resolution') {
      if (payload.annotationIds.some((id) => workingAnnotationIds.has(id))) {
        return false
      }
    }
    return true
  }
}

const SUBSTANTIVE_KINDS = new Set<string>([
  'text',
  'card',
  'card_response',
  'ui_component',
  'ui_interaction',
  'materials_landed',
  'system_notice',
  'milestone',
  'annotation',
  'annotation_batch',
  'annotation_resolution',
  'file_updated',
  'signal_received',
  'deliverable',
])

const SUBSTANTIVE_EFFECTIVE_KINDS = new Set<string>(['canvas_focus', 'feedback', 'deliverable'])

const LEGACY_PROCESS_ROW_KINDS = new Set<string>(['cli_thought', 'cli_action', 'process_event'])

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function isSubstantiveAgentReplyEvent(evt: ProjectEvent): boolean {
  if (evt.actor.role !== 'agent') return false
  const kind = evt.payload.kind
  return kind === 'text' || kind === 'card' || kind === 'ui_component' || kind === 'annotation_resolution'
}

export interface HydrationCompactor {
  /** Feed one visible event in strictly DESCENDING `seq` order. Returns true when kept. */
  considerDesc(evt: ProjectEvent): boolean
  /** Kept events count so far (may reach limit + 1 to detect `hasOlderEvents`). */
  keptCount(): number
  /** Finalize kept events re-sorted `seq ASC`, sliced to `limit`. */
  finalize(limit: number): {
    events: ProjectEvent[]
    hasMoreKept: boolean
  }
}

export function createHydrationCompactor(options: { historicalPage?: boolean } = {}): HydrationCompactor {
  const keptDesc: ProjectEvent[] = []
  const seenTurnTraceKeys = new Set<string>()
  const seenSubagentTreeKeys = new Set<string>()
  const seenToolActivityKeys = new Set<string>()
  const seenLegacyProcessKeys = new Set<string>()
  const seenTeamActivityDispatchKeys = new Set<string>()
  const seenCanvasActivityRoles = new Set<string>()
  const seenSwarmPostKeys = new Set<string>()
  const seenTurnStatusIds = new Set<string>()

  let seenBackgroundTasks = false
  let seenSwarmSnapshot = false
  let seenCoordinatorReceipt = false
  let keptSwarmPosts = 0
  let sawSubstantiveAgentReply = Boolean(options.historicalPage)

  function considerDesc(evt: ProjectEvent): boolean {
    const payload = evt.payload as Record<string, unknown>
    const kind = String(payload.kind ?? '')
    const taskType = kind === 'team_activity' ? String(payload.taskType ?? '').trim() : ''
    const effectiveKind = kind === 'team_activity' && taskType ? taskType : kind

    // 1. Substantive conversation, card, milestone, annotation, file, signal, canvas_focus & feedback events:
    //    NEVER dropped during compaction.
    if (SUBSTANTIVE_KINDS.has(kind) || SUBSTANTIVE_EFFECTIVE_KINDS.has(effectiveKind)) {
      if (isSubstantiveAgentReplyEvent(evt)) {
        sawSubstantiveAgentReply = true
      }
      keptDesc.push(evt)
      return true
    }

    // 2. `turn_trace` (team_activity taskType='turn_trace' or direct kind='turn_trace'):
    //    Keep ONLY the latest cumulative snapshot per dispatchId / traceId.
    if (effectiveKind === 'turn_trace') {
      const dispatchOrTraceId =
        asNonEmptyString(payload.dispatchId) ??
        asNonEmptyString(payload.traceId) ??
        asNonEmptyString(evt.actor.dispatchId)
      const waveId = asNonEmptyString(payload.waveId) ?? asNonEmptyString(evt.actor.waveId)
      const agentRole = asNonEmptyString(payload.agentRole) ?? asNonEmptyString(evt.actor.agentRole)
      const key =
        dispatchOrTraceId ?? (waveId ? `wave:${waveId}:${agentRole ?? ''}` : `evt:${evt.id}`)
      if (seenTurnTraceKeys.has(key)) {
        return false
      }
      seenTurnTraceKeys.add(key)
      keptDesc.push(evt)
      return true
    }

    // 3. `background_tasks`: keep ONLY the latest snapshot.
    if (effectiveKind === 'background_tasks') {
      if (seenBackgroundTasks) return false
      seenBackgroundTasks = true
      keptDesc.push(evt)
      return true
    }

    // 4. `swarm_snapshot` / `swarm_board_snapshot`: keep ONLY the latest snapshot.
    if (effectiveKind === 'swarm_snapshot' || effectiveKind === 'swarm_board_snapshot') {
      if (seenSwarmSnapshot) return false
      seenSwarmSnapshot = true
      keptDesc.push(evt)
      return true
    }

    // 5. `swarm_post` / `swarm_board_post`:
    //    Skip posts older than an already-seen newer swarm snapshot; otherwise keep recent unique posts.
    if (effectiveKind === 'swarm_post' || effectiveKind === 'swarm_board_post') {
      if (seenSwarmSnapshot || keptSwarmPosts >= MAX_SWARM_POSTS_WITHOUT_SNAPSHOT) {
        return false
      }
      const key = asNonEmptyString(payload.dispatchId) ?? `evt:${evt.id}`
      if (seenSwarmPostKeys.has(key)) return false
      seenSwarmPostKeys.add(key)
      keptSwarmPosts += 1
      keptDesc.push(evt)
      return true
    }

    // 6. Superseded ephemeral telemetry: `turn_status`, `coordinator_receipt`, `subagent_tree`, `tool_activity`, `canvas_activity`.
    //    For `turn_status`: keep ONLY the latest row per `turnId`, and drop any row that is `'done'`
    //    or superseded by a later substantive agent reply so reloads never show historical/stale progress bars.
    if (kind === 'turn_status') {
      const turnId = asNonEmptyString(payload.turnId) ?? `evt:${evt.id}`
      if (seenTurnStatusIds.has(turnId)) return false
      seenTurnStatusIds.add(turnId)
      if (payload.status === 'done' || sawSubstantiveAgentReply) return false
      keptDesc.push(evt)
      return true
    }

    if (kind === 'coordinator_receipt') {
      if (sawSubstantiveAgentReply || seenCoordinatorReceipt) return false
      seenCoordinatorReceipt = true
      keptDesc.push(evt)
      return true
    }

    if (kind === 'subagent_tree') {
      if (sawSubstantiveAgentReply) return false
      const key =
        asNonEmptyString(payload.rootConversationId) ??
        asNonEmptyString(payload.waveId) ??
        'default'
      if (seenSubagentTreeKeys.has(key)) return false
      seenSubagentTreeKeys.add(key)
      keptDesc.push(evt)
      return true
    }

    if (effectiveKind === 'tool_activity') {
      if (sawSubstantiveAgentReply) return false
      const key =
        asNonEmptyString(payload.dispatchId) ??
        asNonEmptyString(payload.agentRole) ??
        asNonEmptyString(evt.actor.agentRole) ??
        'default'
      if (seenToolActivityKeys.has(key)) return false
      seenToolActivityKeys.add(key)
      keptDesc.push(evt)
      return true
    }

    if (kind === 'canvas_activity') {
      if (sawSubstantiveAgentReply) return false
      const key = asNonEmptyString(payload.agentRole) ?? asNonEmptyString(evt.actor.agentRole) ?? 'default'
      if (seenCanvasActivityRoles.has(key)) return false
      seenCanvasActivityRoles.add(key)
      keptDesc.push(evt)
      return true
    }

    // 7. Legacy per-action process events (`cli_thought`, `cli_action`, `process_event`):
    //    Keep ONLY the latest lifecycle state per dispatchId/eventId.
    if (LEGACY_PROCESS_ROW_KINDS.has(effectiveKind)) {
      const key =
        asNonEmptyString(payload.dispatchId) ??
        asNonEmptyString(payload.eventId) ??
        asNonEmptyString(payload.thoughtId) ??
        asNonEmptyString(payload.actionId) ??
        asNonEmptyString(evt.actor.dispatchId) ??
        `evt:${evt.id}`
      if (seenLegacyProcessKeys.has(key)) return false
      seenLegacyProcessKeys.add(key)
      keptDesc.push(evt)
      return true
    }

    // 8. Plain `team_activity` (specialist milestone/status updates): dedupe by dispatchId when present.
    if (kind === 'team_activity') {
      const dispatchId = asNonEmptyString(payload.dispatchId) ?? asNonEmptyString(evt.actor.dispatchId)
      if (dispatchId) {
        const key = `${taskType || 'team_activity'}:${dispatchId}`
        if (seenTeamActivityDispatchKeys.has(key)) return false
        seenTeamActivityDispatchKeys.add(key)
      }
      keptDesc.push(evt)
      return true
    }

    // 9. Low-frequency team audit events (`agent_handoff`, `agent_challenge`, etc.): preserve.
    keptDesc.push(evt)
    return true
  }

  return {
    considerDesc,
    keptCount: () => keptDesc.length,
    finalize(limit: number) {
      const hasMoreKept = keptDesc.length > limit
      const sliced = hasMoreKept ? keptDesc.slice(0, limit) : keptDesc.slice()
      sliced.reverse()
      return { events: sliced, hasMoreKept }
    },
  }
}

export async function queryCompactedHydrationEvents(
  pool: Pool,
  project: Pick<Project, 'id' | 'deliveryReleaseMode' | 'lastEventSeq'> & {
    runtimeEntitlements?: Project['runtimeEntitlements']
  },
  options: {
    limit?: number
    beforeSeq?: number
    expectedSubject?: string | ProjectAccessContext
    hideLiveTeamBoard?: boolean
  } = {},
): Promise<{
  projectId: string
  events: ProjectEvent[]
  lastEventSeq: number
  hasOlderEvents: boolean
  oldestLoadedSeq: number | null
}> {
  const projectId = project.id
  const limit = Math.max(
    1,
    Math.min(MAX_HYDRATION_LIMIT, Math.floor(options.limit ?? DEFAULT_HYDRATION_LIMIT)),
  )
  const beforeSeq =
    typeof options.beforeSeq === 'number' &&
    Number.isFinite(options.beforeSeq) &&
    options.beforeSeq > 0
      ? Math.floor(options.beforeSeq)
      : null
  const hideWorking = shouldHideWorkingArea(project, options.expectedSubject)
  const hideLiveTeamBoard =
    options.hideLiveTeamBoard !== undefined
      ? options.hideLiveTeamBoard
      : shouldHideLiveTeamBoardEvents(project, options.expectedSubject)
  const isVisible = hideWorking ? await buildManualReleaseEventFilter(pool, projectId) : null

  const compactor = createHydrationCompactor({ historicalPage: beforeSeq !== null })
  const maxScanRows = Math.max(limit * 40, 10_000)
  let cursorBeforeSeq = beforeSeq
  let scannedRows = 0
  let highestScannedSeq = 0
  let exhaustedHistory = false

  while (compactor.keptCount() <= limit && scannedRows < maxScanRows) {
    const remainingBudget = maxScanRows - scannedRows
    const chunkSize = Math.min(HYDRATION_SCAN_CHUNK_SIZE, remainingBudget)
    const { rows } =
      cursorBeforeSeq !== null
        ? await pool.query(
            `SELECT * FROM project_events
             WHERE project_id = $1 AND seq < $2
             ORDER BY seq DESC
             LIMIT $3`,
            [projectId, cursorBeforeSeq, chunkSize + 1],
          )
        : await pool.query(
            `SELECT * FROM project_events
             WHERE project_id = $1
             ORDER BY seq DESC
             LIMIT $2`,
            [projectId, chunkSize + 1],
          )

    const chunkHasMore = rows.length > chunkSize
    const pageRows = chunkHasMore ? rows.slice(0, chunkSize) : rows
    if (pageRows.length === 0) {
      exhaustedHistory = true
      break
    }

    for (const row of pageRows) {
      scannedRows += 1
      const evt = mapProjectEvent(row)
      if (evt.seq > highestScannedSeq) highestScannedSeq = evt.seq
      cursorBeforeSeq = evt.seq
      if (isVisible && !isVisible(evt)) continue
      if (hideLiveTeamBoard && isLiveTeamBoardSseEvent(evt)) continue
      compactor.considerDesc(evt)
      if (compactor.keptCount() > limit) {
        break
      }
    }

    if (compactor.keptCount() > limit) {
      break
    }
    if (!chunkHasMore) {
      exhaustedHistory = true
      break
    }
  }

  const { events, hasMoreKept } = compactor.finalize(limit)
  const lastEventSeq = Math.max(project.lastEventSeq, highestScannedSeq)
  const hasOlderEvents = hasMoreKept || !exhaustedHistory
  const oldestLoadedSeq = events.length > 0 ? events[0]!.seq : null

  return {
    projectId,
    events,
    lastEventSeq,
    hasOlderEvents,
    oldestLoadedSeq,
  }
}
