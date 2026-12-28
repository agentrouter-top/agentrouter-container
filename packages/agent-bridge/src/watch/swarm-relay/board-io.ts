// Filesystem I/O helpers and outbound event dispatch for SwarmBoardRelay.
import { open, readFile } from 'node:fs/promises'
import path from 'node:path'
import type { CliStreamProfile } from '@agentrouter-top/container-protocol'
import {
  type TurnEdgeBudget,
  filterOutboundTurnEvent,
  filterStudioStatusUpdate,
  utf8JsonBytes,
} from '../../edge-filter.ts'
import {
  buildSwarmBoardLivePostItem,
  mapBackgroundTasksToAgentEvent,
  mapSwarmLivePostToAgentEvent,
  mapSwarmLiveSnapshotToAgentEvent,
} from '../live-process-telemetry.ts'
import { mapSwarmPostToAgentEvent, mapSwarmSnapshotToStudioStatus } from './board-parser.ts'
import { sleepMs } from './post-sanitizer.ts'
import {
  FS_RETRY_DELAYS_MS,
  MAX_BOARD_READ_CHUNK_BYTES,
  RETRYABLE_FS_CODES,
  type RawBoardEntry,
  type SwarmBoardRelayEvent,
  type SwarmBoardTeamEventSink,
  type SwarmRelayLogger,
} from './types.ts'

export interface IncrementalBoardCursor {
  byteOffset: number
  partialLineBuffer: string
}

export interface SwarmBoardEventEmitContext {
  projectId: string
  client: SwarmBoardTeamEventSink
  cliStreamProfile: CliStreamProfile
  turnBudget: TurnEdgeBudget
  emitProtocolEvents: boolean
  secrets: readonly string[]
  knownFileNames?: ReadonlyMap<string, string>
  stallPostSeqs: ReadonlySet<number>
  latestGoalTitle?: string
  now: () => number
  nextProtocolSnapshotSeq: () => number
  onLog?: SwarmRelayLogger
}

export async function readJsonFileSoft<T>(filePath: string): Promise<T | null> {
  for (let i = 0; i < FS_RETRY_DELAYS_MS.length; i += 1) {
    const delay = FS_RETRY_DELAYS_MS[i] ?? 0
    if (delay > 0) await sleepMs(delay)
    try {
      const raw = await readFile(filePath, 'utf8')
      if (!raw.trim()) return null
      return JSON.parse(raw) as T
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (code === 'ENOENT') return null
      if (!RETRYABLE_FS_CODES.has(code) || i === FS_RETRY_DELAYS_MS.length - 1) {
        return null
      }
    }
  }
  return null
}

export function tryParseBoardLine(rawLine: string): RawBoardEntry | null {
  const trimmed = rawLine.trim()
  if (!trimmed || !trimmed.startsWith('{')) return null
  try {
    const val = JSON.parse(trimmed)
    if (!val || typeof val !== 'object' || Array.isArray(val)) return null
    return val as RawBoardEntry
  } catch {
    return null
  }
}

export async function readIncrementalBoardLines(
  swarmDir: string,
  cursor: IncrementalBoardCursor,
  includeTrailingCompleteLine: boolean,
): Promise<{ foundFile: boolean; entries: RawBoardEntry[] }> {
  const boardPath = path.join(swarmDir, 'board.jsonl')
  let chunkText = ''
  let foundFile = false

  for (let i = 0; i < FS_RETRY_DELAYS_MS.length; i += 1) {
    const delay = FS_RETRY_DELAYS_MS[i] ?? 0
    if (delay > 0) await sleepMs(delay)
    let handle: Awaited<ReturnType<typeof open>> | null = null
    try {
      handle = await open(boardPath, 'r')
      foundFile = true
      const st = await handle.stat()
      // File truncated or rotated -> reset offset safely (lastSeq still prevents duplicates!)
      if (st.size < cursor.byteOffset) {
        cursor.byteOffset = 0
        cursor.partialLineBuffer = ''
      }
      const remaining = st.size - cursor.byteOffset
      if (remaining > 0) {
        const toRead = Math.min(remaining, MAX_BOARD_READ_CHUNK_BYTES)
        const buf = Buffer.allocUnsafe(toRead)
        const { bytesRead } = await handle.read(buf, 0, toRead, cursor.byteOffset)
        if (bytesRead > 0) {
          cursor.byteOffset += bytesRead
          chunkText = buf.subarray(0, bytesRead).toString('utf8')
        }
      }
      break
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code ?? ''
      if (code === 'ENOENT') {
        return { foundFile: false, entries: [] }
      }
      if (!RETRYABLE_FS_CODES.has(code) || i === FS_RETRY_DELAYS_MS.length - 1) {
        return { foundFile, entries: [] }
      }
    } finally {
      await handle?.close().catch(() => {})
    }
  }

  if (!chunkText && !cursor.partialLineBuffer) {
    return { foundFile, entries: [] }
  }

  const combined = cursor.partialLineBuffer + chunkText
  const lines = combined.split(/\r?\n/)
  const trailing = lines.pop() ?? ''
  cursor.partialLineBuffer = trailing

  const entries: RawBoardEntry[] = []
  for (const rawLine of lines) {
    const parsed = tryParseBoardLine(rawLine)
    if (parsed) entries.push(parsed)
  }

  if (includeTrailingCompleteLine && cursor.partialLineBuffer.trim().startsWith('{')) {
    const parsedTrailing = tryParseBoardLine(cursor.partialLineBuffer)
    if (parsedTrailing) {
      entries.push(parsedTrailing)
      cursor.partialLineBuffer = ''
    }
  }

  return { foundFile, entries }
}

export async function dispatchSwarmBoardEvent(
  event: SwarmBoardRelayEvent,
  ctx: SwarmBoardEventEmitContext,
): Promise<boolean> {
  // L0 drops all intermediate team telemetry cleanly at the edge
  if (ctx.cliStreamProfile.tier === 'L0') {
    ctx.turnBudget.recordSaved(utf8JsonBytes(event))
    return false
  }

  let delivered = false

  if (typeof ctx.client.postTeamEvent === 'function') {
    if (!ctx.turnBudget.tryConsume(event)) {
      return false
    }
    try {
      await ctx.client.postTeamEvent(ctx.projectId, event)
      delivered = true
    } catch (err) {
      ctx.onLog?.('WARN', 'swarm_board_post_team_event_failed', {
        projectId: ctx.projectId,
        kind: event.kind,
        error: err instanceof Error ? err.message.slice(0, 160) : String(err),
      })
    }
  }

  if (ctx.emitProtocolEvents) {
    if (event.kind === 'swarm_board_post' && typeof ctx.client.postEvent === 'function') {
      const mapped = mapSwarmPostToAgentEvent(event.post, {
        swarmId: event.swarmId,
        collaborationMode: event.collaborationMode,
        goalTitle: ctx.latestGoalTitle,
      })
      const filtered = filterOutboundTurnEvent(mapped, ctx.cliStreamProfile, ctx.turnBudget, {
        secrets: ctx.secrets,
      })
      if (filtered) {
        try {
          await ctx.client.postEvent(ctx.projectId, filtered)
          delivered = true
        } catch (err) {
          ctx.onLog?.('WARN', 'swarm_board_post_event_failed', {
            projectId: ctx.projectId,
            seq: event.post.seq,
            error: err instanceof Error ? err.message.slice(0, 160) : String(err),
          })
        }
      }
      const livePost = buildSwarmBoardLivePostItem(
        {
          ...event.post,
          isStall: ctx.stallPostSeqs.has(event.post.seq),
        },
        { knownFileNames: ctx.knownFileNames, nowMs: ctx.now() },
      )
      const mappedLivePost = mapSwarmLivePostToAgentEvent(event.swarmId, livePost, {
        projectId: ctx.projectId,
      })
      const filteredLivePost = filterOutboundTurnEvent(
        mappedLivePost,
        ctx.cliStreamProfile,
        ctx.turnBudget,
        { secrets: ctx.secrets },
      )
      if (filteredLivePost) {
        try {
          await ctx.client.postEvent(ctx.projectId, filteredLivePost)
          delivered = true
        } catch (err) {
          ctx.onLog?.('WARN', 'swarm_live_post_event_failed', {
            projectId: ctx.projectId,
            seq: event.post.seq,
            error: err instanceof Error ? err.message.slice(0, 160) : String(err),
          })
        }
      }
    } else if (event.kind === 'swarm_board_snapshot') {
      if (event.snapshot.livePayload && typeof ctx.client.postEvent === 'function') {
        const mappedLiveSnap = mapSwarmLiveSnapshotToAgentEvent(event.snapshot.livePayload, {
          projectId: ctx.projectId,
          emitSeq: ctx.nextProtocolSnapshotSeq(),
        })
        const filteredSnap = filterOutboundTurnEvent(
          mappedLiveSnap,
          ctx.cliStreamProfile,
          ctx.turnBudget,
          { secrets: ctx.secrets },
        )
        if (filteredSnap) {
          await ctx.client.postEvent(ctx.projectId, filteredSnap).catch(() => {})
          delivered = true
        }
      }
      if (typeof ctx.client.updateStudioStatus === 'function') {
        const mappedStatus = mapSwarmSnapshotToStudioStatus(event.snapshot)
        const filtered = filterStudioStatusUpdate(
          mappedStatus,
          ctx.cliStreamProfile,
          ctx.turnBudget,
          { secrets: ctx.secrets },
        )
        if (filtered) {
          try {
            await ctx.client.updateStudioStatus(ctx.projectId, filtered)
            delivered = true
          } catch (err) {
            ctx.onLog?.('WARN', 'swarm_board_studio_status_failed', {
              projectId: ctx.projectId,
              error: err instanceof Error ? err.message.slice(0, 160) : String(err),
            })
          }
        }
      }
    } else if (event.kind === 'background_tasks') {
      if (typeof ctx.client.postEvent === 'function') {
        const mappedBg = mapBackgroundTasksToAgentEvent(event, {
          agentRole: 'coordinator',
          agentLabel: 'coordinator',
          lane: 'worker',
        })
        const filteredBg = filterOutboundTurnEvent(mappedBg, ctx.cliStreamProfile, ctx.turnBudget, {
          secrets: ctx.secrets,
        })
        if (filteredBg) {
          await ctx.client.postEvent(ctx.projectId, filteredBg).catch(() => {})
          delivered = true
        }
      }
    }
  }

  return delivered
}
