import { randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import type { AgentBridgeClient } from '../client.ts'
import { resolveSafeSandboxPath, sanitizeSegment } from '../path-safety.ts'
import { sanitizeDispatchFocus } from './progressive-alignment.ts'
import { getProjectSandboxDir, type SandboxDirOptions } from '../sandbox.ts'
import {
  MAX_EVENT_PAGES,
  STUDIO_DISPATCHES_DIR,
  STUDIO_DISPATCHES_INFLIGHT_DIR,
  STUDIO_DISPATCH_FILENAME,
  STUDIO_DISPATCH_INFLIGHT_FILENAME,
  STUDIO_NOTES_FILENAME,
  STUDIO_STATUS_FILENAME,
  STUDIO_WAVES_DIR,
  VALID_DISPATCH_TASK_TYPES,
  WATCH_STATE_FILENAME,
  isWatchRunnerKind,
  type ActiveSessionMetrics,
  type ArchivedSessionRecord,
  type ProjectWatchState,
  type StudioDispatchModelTier,
  type StudioDispatchRequest,
  type StudioDispatchTaskType,
  type StudioStatusFile,
  type UploadSoftHintState,
  type WatchLane,
  type WatchRunnerKind,
} from './types.ts'

const MAX_PERSISTED_SEEN_INPUT_IDS = 500
const MAX_PERSISTED_ARCHIVED_SESSIONS = 20

function parseActiveSessionMetrics(raw: unknown): ActiveSessionMetrics | null | undefined {
  if (raw === null) return null
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  const conversationId = typeof rec.conversationId === 'string' ? rec.conversationId.trim() : ''
  if (!conversationId) return undefined
  const startedAt =
    typeof rec.startedAt === 'string' && rec.startedAt.trim()
      ? rec.startedAt.trim()
      : new Date(0).toISOString()
  const updatedAt =
    typeof rec.updatedAt === 'string' && rec.updatedAt.trim() ? rec.updatedAt.trim() : undefined
  const turnCount =
    typeof rec.turnCount === 'number' && Number.isFinite(rec.turnCount) && rec.turnCount >= 0
      ? Math.floor(rec.turnCount)
      : 0
  const promptBytesIn =
    typeof rec.promptBytesIn === 'number' &&
    Number.isFinite(rec.promptBytesIn) &&
    rec.promptBytesIn >= 0
      ? Math.floor(rec.promptBytesIn)
      : 0
  const trafficBaselineBytesIn =
    typeof rec.trafficBaselineBytesIn === 'number' &&
    Number.isFinite(rec.trafficBaselineBytesIn) &&
    rec.trafficBaselineBytesIn >= 0
      ? Math.floor(rec.trafficBaselineBytesIn)
      : 0
  return {
    conversationId,
    startedAt,
    ...(updatedAt ? { updatedAt } : {}),
    turnCount,
    promptBytesIn,
    trafficBaselineBytesIn,
  }
}

function parseArchivedSessionRecords(raw: unknown): ArchivedSessionRecord[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const parsed: ArchivedSessionRecord[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const conversationId = typeof rec.conversationId === 'string' ? rec.conversationId.trim() : ''
    const rotatedAt = typeof rec.rotatedAt === 'string' ? rec.rotatedAt.trim() : ''
    const reason = typeof rec.reason === 'string' ? rec.reason.trim() : ''
    if (!conversationId || !rotatedAt || !reason) continue
    const lane: WatchLane =
      rec.lane === 'frontdesk' || rec.lane === 'worker' || rec.lane === 'single'
        ? rec.lane
        : 'frontdesk'
    const trigger: 'proactive' | 'reactive' =
      rec.trigger === 'reactive' ? 'reactive' : 'proactive'
    const replacedByConversationId =
      typeof rec.replacedByConversationId === 'string' && rec.replacedByConversationId.trim()
        ? rec.replacedByConversationId.trim()
        : null
    parsed.push({
      conversationId,
      replacedByConversationId,
      lane,
      trigger,
      reason,
      rotatedAt,
      sessionTurnCount:
        typeof rec.sessionTurnCount === 'number' &&
        Number.isFinite(rec.sessionTurnCount) &&
        rec.sessionTurnCount >= 0
          ? Math.floor(rec.sessionTurnCount)
          : 0,
      sessionBytesIn:
        typeof rec.sessionBytesIn === 'number' &&
        Number.isFinite(rec.sessionBytesIn) &&
        rec.sessionBytesIn >= 0
          ? Math.floor(rec.sessionBytesIn)
          : 0,
      transcriptBytes:
        typeof rec.transcriptBytes === 'number' &&
        Number.isFinite(rec.transcriptBytes) &&
        rec.transcriptBytes >= 0
          ? Math.floor(rec.transcriptBytes)
          : 0,
      ...(typeof rec.lastContextTokens === 'number' &&
      Number.isFinite(rec.lastContextTokens) &&
      rec.lastContextTokens >= 0
        ? { lastContextTokens: Math.floor(rec.lastContextTokens) }
        : {}),
      ...(typeof rec.idleMs === 'number' && Number.isFinite(rec.idleMs) && rec.idleMs >= 0
        ? { idleMs: Math.floor(rec.idleMs) }
        : {}),
    })
  }
  if (parsed.length === 0) return undefined
  return parsed.length > MAX_PERSISTED_ARCHIVED_SESSIONS
    ? parsed.slice(parsed.length - MAX_PERSISTED_ARCHIVED_SESSIONS)
    : parsed
}

function mergeArchivedSessions(
  existing: readonly ArchivedSessionRecord[] | undefined,
  incoming: readonly ArchivedSessionRecord[] | undefined,
): ArchivedSessionRecord[] | undefined {
  if ((!existing || existing.length === 0) && (!incoming || incoming.length === 0)) {
    return undefined
  }
  const byKey = new Map<string, ArchivedSessionRecord>()
  for (const item of [...(existing ?? []), ...(incoming ?? [])]) {
    const key = `${item.conversationId}|${item.rotatedAt}`
    const prev = byKey.get(key)
    byKey.set(key, {
      ...(prev ?? item),
      ...item,
      replacedByConversationId:
        item.replacedByConversationId ?? prev?.replacedByConversationId ?? null,
    })
  }
  const sorted = [...byKey.values()].sort((a, b) => a.rotatedAt.localeCompare(b.rotatedAt))
  return sorted.length > MAX_PERSISTED_ARCHIVED_SESSIONS
    ? sorted.slice(sorted.length - MAX_PERSISTED_ARCHIVED_SESSIONS)
    : sorted
}

function mergeActiveSessions(
  existing: ActiveSessionMetrics | null | undefined,
  incoming: ActiveSessionMetrics | null | undefined,
  options: { resetConv: boolean; keepExistingRun: boolean },
): ActiveSessionMetrics | null | undefined {
  if (options.resetConv) {
    return incoming ?? null
  }
  if (!existing && !incoming) return undefined
  if (!existing) return incoming ?? null
  if (!incoming) return existing
  if (existing.conversationId === incoming.conversationId) {
    const existingUpdatedMs = parseIsoTimestampMs(existing.updatedAt)
    const incomingUpdatedMs = parseIsoTimestampMs(incoming.updatedAt)
    const mergedUpdatedAt =
      existingUpdatedMs > incomingUpdatedMs
        ? existing.updatedAt
        : (incoming.updatedAt ?? existing.updatedAt)
    return {
      conversationId: incoming.conversationId,
      startedAt:
        parseIsoTimestampMs(existing.startedAt) > 0 &&
        parseIsoTimestampMs(existing.startedAt) <= parseIsoTimestampMs(incoming.startedAt)
          ? existing.startedAt
          : incoming.startedAt,
      ...(mergedUpdatedAt ? { updatedAt: mergedUpdatedAt } : {}),
      turnCount: Math.max(existing.turnCount, incoming.turnCount),
      promptBytesIn: Math.max(existing.promptBytesIn, incoming.promptBytesIn),
      trafficBaselineBytesIn: Math.min(
        existing.trafficBaselineBytesIn,
        incoming.trafficBaselineBytesIn,
      ),
    }
  }
  return options.keepExistingRun ? existing : incoming
}

function parseUploadHintState(raw: unknown): UploadSoftHintState | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (!Array.isArray(rec.seenInputFileIds)) return undefined
  const seenInputFileIds: string[] = []
  const seenSet = new Set<string>()
  for (const item of rec.seenInputFileIds) {
    if (typeof item === 'string' && item.trim().length > 0 && !seenSet.has(item.trim())) {
      const id = item.trim()
      seenSet.add(id)
      seenInputFileIds.push(id)
    }
  }
  const boundedSeen =
    seenInputFileIds.length > MAX_PERSISTED_SEEN_INPUT_IDS
      ? seenInputFileIds.slice(seenInputFileIds.length - MAX_PERSISTED_SEEN_INPUT_IDS)
      : seenInputFileIds
  const lastHintedSeq =
    typeof rec.lastHintedSeq === 'number' && Number.isInteger(rec.lastHintedSeq) && rec.lastHintedSeq >= 0
      ? rec.lastHintedSeq
      : 0
  const lastHintedAt = typeof rec.lastHintedAt === 'string' && rec.lastHintedAt.trim() ? rec.lastHintedAt.trim() : null
  const lastHintFingerprint = typeof rec.lastHintFingerprint === 'string' && rec.lastHintFingerprint.trim() ? rec.lastHintFingerprint.trim() : null
  const seenWatermarkAt = typeof rec.seenWatermarkAt === 'string' && rec.seenWatermarkAt.trim() ? rec.seenWatermarkAt.trim() : null
  const seenOverflowed = rec.seenOverflowed === true
  return {
    seenInputFileIds: boundedSeen,
    ...(seenWatermarkAt !== null ? { seenWatermarkAt } : {}),
    ...(seenOverflowed ? { seenOverflowed: true } : {}),
    lastHintedSeq,
    lastHintedAt,
    lastHintFingerprint,
  }
}

function mergeUploadHintStates(
  existing: UploadSoftHintState | undefined,
  incoming: UploadSoftHintState | undefined,
): UploadSoftHintState | undefined {
  if (!existing && !incoming) return undefined
  if (!existing) return incoming
  if (!incoming) return existing
  const seen: string[] = []
  const seenSet = new Set<string>()
  for (const id of [...existing.seenInputFileIds, ...incoming.seenInputFileIds]) {
    if (id && !seenSet.has(id)) {
      seenSet.add(id)
      seen.push(id)
    }
  }
  const overflowed =
    Boolean(existing.seenOverflowed) ||
    Boolean(incoming.seenOverflowed) ||
    seen.length > MAX_PERSISTED_SEEN_INPUT_IDS
  const boundedSeen =
    seen.length > MAX_PERSISTED_SEEN_INPUT_IDS
      ? seen.slice(seen.length - MAX_PERSISTED_SEEN_INPUT_IDS)
      : seen
  const existingWmMs = parseIsoTimestampMs(existing.seenWatermarkAt)
  const incomingWmMs = parseIsoTimestampMs(incoming.seenWatermarkAt)
  const mergedWatermarkAt =
    existingWmMs >= incomingWmMs
      ? (existing.seenWatermarkAt ?? incoming.seenWatermarkAt ?? null)
      : (incoming.seenWatermarkAt ?? existing.seenWatermarkAt ?? null)
  const existingHintMs = parseIsoTimestampMs(existing.lastHintedAt)
  const incomingHintMs = parseIsoTimestampMs(incoming.lastHintedAt)
  const keepExistingHint = existingHintMs > incomingHintMs
  return {
    seenInputFileIds: boundedSeen,
    ...(mergedWatermarkAt !== null ? { seenWatermarkAt: mergedWatermarkAt } : {}),
    ...(overflowed ? { seenOverflowed: true } : {}),
    lastHintedSeq: Math.max(existing.lastHintedSeq, incoming.lastHintedSeq),
    lastHintedAt: keepExistingHint ? existing.lastHintedAt : incoming.lastHintedAt,
    lastHintFingerprint: keepExistingHint
      ? existing.lastHintFingerprint
      : incoming.lastHintFingerprint,
  }
}

export async function readWatchState(
  workDir: string,
  projectId: string,
  sandboxOptions?: SandboxDirOptions,
): Promise<ProjectWatchState | null> {
  const projectDir = getProjectSandboxDir(workDir, projectId, sandboxOptions)
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  try {
    const raw = await readFile(statePath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (typeof parsed.lastHandledSeq !== 'number') return null
    const runner: WatchRunnerKind =
      typeof parsed.runner === 'string' && isWatchRunnerKind(parsed.runner)
        ? parsed.runner
        : 'agy'
    const legacyConversationId =
      typeof parsed.conversationId === 'string' && parsed.conversationId.length > 0
        ? parsed.conversationId
        : null
    const hasDualFields =
      'frontdeskConversationId' in parsed || 'workerConversationId' in parsed

    const frontdeskConversationId = hasDualFields
      ? typeof parsed.frontdeskConversationId === 'string' && parsed.frontdeskConversationId.length > 0
        ? parsed.frontdeskConversationId
        : null
      : null

    // Upgrading an older single-lane state file to dual-lane preserves the heavy conversation in workerConversationId
    // while giving Frontdesk a fresh, fast lightweight conversation.
    const workerConversationId = hasDualFields
      ? typeof parsed.workerConversationId === 'string' && parsed.workerConversationId.length > 0
        ? parsed.workerConversationId
        : null
      : legacyConversationId

    const lastWorkerStatus =
      parsed.lastWorkerStatus === 'idle' ||
      parsed.lastWorkerStatus === 'running' ||
      parsed.lastWorkerStatus === 'ok' ||
      parsed.lastWorkerStatus === 'error'
        ? parsed.lastWorkerStatus
        : null

    const rawCursors = parsed.transcriptCursors
    const transcriptCursors: Record<string, number> = {}
    if (rawCursors && typeof rawCursors === 'object' && !Array.isArray(rawCursors)) {
      for (const [k, v] of Object.entries(rawCursors as Record<string, unknown>)) {
        if (typeof v === 'number' && Number.isInteger(v) && v >= -1) {
          transcriptCursors[k] = v
        }
      }
    }

    const rawSpecialist = parsed.specialistConversations
    const specialistConversations: Record<string, string> = {}
    if (rawSpecialist && typeof rawSpecialist === 'object' && !Array.isArray(rawSpecialist)) {
      for (const [k, v] of Object.entries(rawSpecialist as Record<string, unknown>)) {
        if (typeof v === 'string' && v.trim().length > 0) {
          specialistConversations[k] = v.trim()
        }
      }
    }
    if (workerConversationId && !specialistConversations.default) {
      specialistConversations.default = workerConversationId
    }

    const uploadHintState = parseUploadHintState(parsed.uploadHintState)
    const lastIndexedFilesSignature =
      typeof parsed.lastIndexedFilesSignature === 'string' && parsed.lastIndexedFilesSignature.trim()
        ? parsed.lastIndexedFilesSignature.trim()
        : null
    const lastInjectedUserMemorySha256 =
      typeof parsed.lastInjectedUserMemorySha256 === 'string' && parsed.lastInjectedUserMemorySha256.trim()
        ? parsed.lastInjectedUserMemorySha256.trim()
        : null
    const lastInjectedSpacesIndexVersion =
      typeof parsed.lastInjectedSpacesIndexVersion === 'string' && parsed.lastInjectedSpacesIndexVersion.trim()
        ? parsed.lastInjectedSpacesIndexVersion.trim()
        : null
    const activeSession = parseActiveSessionMetrics(parsed.activeSession)
    const archivedSessions = parseArchivedSessionRecords(parsed.archivedSessions)

    return {
      version: 1,
      projectId,
      runner,
      conversationId: legacyConversationId,
      frontdeskConversationId,
      workerConversationId,
      specialistConversations,
      lastHandledSeq: parsed.lastHandledSeq,
      initialized: typeof parsed.initialized === 'boolean' ? parsed.initialized : true,
      lastRunAt: typeof parsed.lastRunAt === 'string' ? parsed.lastRunAt : null,
      lastRunStatus:
        parsed.lastRunStatus === 'ok' || parsed.lastRunStatus === 'error'
          ? parsed.lastRunStatus
          : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      turnCount: typeof parsed.turnCount === 'number' ? parsed.turnCount : 0,
      workerTurnCount: typeof parsed.workerTurnCount === 'number' ? parsed.workerTurnCount : 0,
      lastWorkerRunAt: typeof parsed.lastWorkerRunAt === 'string' ? parsed.lastWorkerRunAt : null,
      lastWorkerStatus,
      lastWorkerError: typeof parsed.lastWorkerError === 'string' ? parsed.lastWorkerError : null,
      transcriptCursors,
      ...(uploadHintState ? { uploadHintState } : {}),
      ...(lastIndexedFilesSignature ? { lastIndexedFilesSignature } : {}),
      ...(lastInjectedUserMemorySha256 ? { lastInjectedUserMemorySha256 } : {}),
      ...(lastInjectedSpacesIndexVersion ? { lastInjectedSpacesIndexVersion } : {}),
      ...(activeSession !== undefined ? { activeSession } : {}),
      ...(archivedSessions ? { archivedSessions } : {}),
    }
  } catch {
    return null
  }
}

export async function renameWithRetry(tmpPath: string, targetPath: string): Promise<void> {
  const delays = [2, 5, 10, 20, 40, 80, 160]
  for (let i = 0; ; i += 1) {
    try {
      await rename(tmpPath, targetPath)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      if ((code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') && i < delays.length) {
        await sleep(delays[i]!)
        continue
      }
      await rm(tmpPath, { force: true }).catch(() => {})
      throw err
    }
  }
}

const watchStateMutexes = new Map<string, Promise<void>>()

async function withWatchStateLock<T>(statePath: string, fn: () => Promise<T>): Promise<T> {
  const prev = watchStateMutexes.get(statePath) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  watchStateMutexes.set(statePath, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (watchStateMutexes.get(statePath) === chained) {
      watchStateMutexes.delete(statePath)
    }
  }
}

function parseIsoTimestampMs(value: string | null | undefined): number {
  if (!value) return -1
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : -1
}

/**
 * Monotonically merge two watch-state snapshots for the same project so overlapping Watch
 * daemons (old draining Watch + new Watch) never regress cursors, sequence numbers, or
 * specialist conversation IDs during brief overlap windows.
 */
export interface WatchStateSaveOptions {
  resetConversation?: boolean
  resetWorkerRoles?: readonly string[]
}

export function mergeProjectWatchStates(
  existing: ProjectWatchState,
  incoming: ProjectWatchState,
  options?: WatchStateSaveOptions,
): ProjectWatchState {
  const mergedCursors: Record<string, number> = { ...existing.transcriptCursors }
  for (const [convId, cursor] of Object.entries(incoming.transcriptCursors ?? {})) {
    const prev = mergedCursors[convId]
    mergedCursors[convId] = prev === undefined ? cursor : Math.max(prev, cursor)
  }

  const resetWorkerRoleSet = new Set(options?.resetWorkerRoles ?? [])
  const mergedSpecialists: Record<string, string> = {
    ...(existing.specialistConversations ?? {}),
    ...(incoming.specialistConversations ?? {}),
  }
  for (const role of resetWorkerRoleSet) {
    if (!incoming.specialistConversations?.[role]) {
      delete mergedSpecialists[role]
    }
  }

  const existingRunMs = parseIsoTimestampMs(existing.lastRunAt)
  const incomingRunMs = parseIsoTimestampMs(incoming.lastRunAt)
  const keepExistingRun = existingRunMs > incomingRunMs

  const existingWorkerMs = parseIsoTimestampMs(existing.lastWorkerRunAt)
  const incomingWorkerMs = parseIsoTimestampMs(incoming.lastWorkerRunAt)
  const keepExistingWorker = existingWorkerMs > incomingWorkerMs

  const resetConv = Boolean(options?.resetConversation)
  const mergedUploadHint = mergeUploadHintStates(existing.uploadHintState, incoming.uploadHintState)
  const mergedIndexedSig = resetConv
    ? (incoming.lastIndexedFilesSignature ?? null)
    : (keepExistingRun ? existing.lastIndexedFilesSignature : incoming.lastIndexedFilesSignature) ??
      (keepExistingRun ? incoming.lastIndexedFilesSignature : existing.lastIndexedFilesSignature) ??
      null
  const mergedUserMemorySha = resetConv
    ? (incoming.lastInjectedUserMemorySha256 ?? null)
    : (keepExistingRun ? existing.lastInjectedUserMemorySha256 : incoming.lastInjectedUserMemorySha256) ??
      (keepExistingRun ? incoming.lastInjectedUserMemorySha256 : existing.lastInjectedUserMemorySha256) ??
      null
  const mergedSpacesIndexVer = resetConv
    ? (incoming.lastInjectedSpacesIndexVersion ?? null)
    : (keepExistingRun ? existing.lastInjectedSpacesIndexVersion : incoming.lastInjectedSpacesIndexVersion) ??
      (keepExistingRun ? incoming.lastInjectedSpacesIndexVersion : existing.lastInjectedSpacesIndexVersion) ??
      null
  const mergedActiveSession = mergeActiveSessions(existing.activeSession, incoming.activeSession, {
    resetConv,
    keepExistingRun,
  })
  const mergedArchivedSessions = mergeArchivedSessions(
    existing.archivedSessions,
    incoming.archivedSessions,
  )
  // Tombstone guard: once a session ID is archived, stale concurrent writers can NEVER resurrect it!
  const archivedFrontdeskIds = new Set<string>()
  const archivedWorkerIds = new Set<string>()
  for (const rec of mergedArchivedSessions ?? []) {
    if (rec.lane === 'worker') {
      archivedWorkerIds.add(rec.conversationId)
    } else {
      archivedFrontdeskIds.add(rec.conversationId)
    }
  }
  const pickLiveFrontdeskId = (
    primary: string | null,
    fallback: string | null,
  ): string | null => {
    if (primary && !archivedFrontdeskIds.has(primary)) return primary
    if (fallback && !archivedFrontdeskIds.has(fallback)) return fallback
    return null
  }
  const mergedConversationId = resetConv
    ? pickLiveFrontdeskId(incoming.conversationId, null)
    : pickLiveFrontdeskId(incoming.conversationId, existing.conversationId)
  const mergedFrontdeskConversationId = resetConv
    ? pickLiveFrontdeskId(incoming.frontdeskConversationId, null)
    : pickLiveFrontdeskId(incoming.frontdeskConversationId, existing.frontdeskConversationId)
  const rawMergedWorkerId = resetWorkerRoleSet.has('default')
    ? incoming.workerConversationId
    : (incoming.workerConversationId ?? existing.workerConversationId)
  const mergedWorkerConversationId =
    rawMergedWorkerId && !archivedWorkerIds.has(rawMergedWorkerId) ? rawMergedWorkerId : null
  for (const [role, convId] of Object.entries(mergedSpecialists)) {
    if (archivedWorkerIds.has(convId)) {
      delete mergedSpecialists[role]
    }
  }
  const sanitizedActiveSession =
    mergedActiveSession && archivedFrontdeskIds.has(mergedActiveSession.conversationId)
      ? null
      : mergedActiveSession

  return {
    version: 1,
    projectId: incoming.projectId,
    runner: incoming.runner,
    conversationId: mergedConversationId,
    frontdeskConversationId: mergedFrontdeskConversationId,
    workerConversationId: mergedWorkerConversationId,
    specialistConversations: mergedSpecialists,
    lastHandledSeq: Math.max(existing.lastHandledSeq, incoming.lastHandledSeq),
    initialized: existing.initialized || incoming.initialized,
    lastRunAt: keepExistingRun ? existing.lastRunAt : incoming.lastRunAt,
    lastRunStatus: keepExistingRun ? existing.lastRunStatus : incoming.lastRunStatus,
    lastError: keepExistingRun ? existing.lastError : incoming.lastError,
    turnCount: Math.max(existing.turnCount, incoming.turnCount),
    workerTurnCount: Math.max(existing.workerTurnCount, incoming.workerTurnCount),
    lastWorkerRunAt: keepExistingWorker ? existing.lastWorkerRunAt : incoming.lastWorkerRunAt,
    lastWorkerStatus: keepExistingWorker ? existing.lastWorkerStatus : incoming.lastWorkerStatus,
    lastWorkerError: keepExistingWorker ? existing.lastWorkerError : incoming.lastWorkerError,
    transcriptCursors: mergedCursors,
    ...(mergedUploadHint ? { uploadHintState: mergedUploadHint } : {}),
    ...(mergedIndexedSig ? { lastIndexedFilesSignature: mergedIndexedSig } : {}),
    ...(mergedUserMemorySha ? { lastInjectedUserMemorySha256: mergedUserMemorySha } : {}),
    ...(mergedSpacesIndexVer ? { lastInjectedSpacesIndexVersion: mergedSpacesIndexVer } : {}),
    ...(sanitizedActiveSession !== undefined ? { activeSession: sanitizedActiveSession } : {}),
    ...(mergedArchivedSessions ? { archivedSessions: mergedArchivedSessions } : {}),
  }
}

export async function writeWatchStateAtomic(
  workDir: string,
  state: ProjectWatchState,
  sandboxOptions?: SandboxDirOptions,
  options?: WatchStateSaveOptions,
): Promise<void> {
  await saveWatchState(workDir, state, sandboxOptions, options)
}

/**
 * Overlap-safe atomic state persistence with read-modify-write merge and unique PID+UUID temp
 * filenames so concurrent draining and replacement Watch processes never clobber project state
 * or collide on atomic rename.
 */
export async function saveWatchState(
  workDir: string,
  state: ProjectWatchState,
  sandboxOptions?: SandboxDirOptions,
  options?: WatchStateSaveOptions,
): Promise<ProjectWatchState> {
  const projectDir = getProjectSandboxDir(workDir, state.projectId, sandboxOptions)
  const statePath = path.join(projectDir, WATCH_STATE_FILENAME)
  return withWatchStateLock(statePath, async () => {
    await mkdir(projectDir, { recursive: true })
    const existing = await readWatchState(workDir, state.projectId, sandboxOptions)
    const merged = existing ? mergeProjectWatchStates(existing, state, options) : state
    const tmpPath = `${statePath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
    await writeFile(tmpPath, `${JSON.stringify(merged, null, 2)}\n`, 'utf8')
    await renameWithRetry(tmpPath, statePath)
    return merged
  })
}

export function makeDefaultStudioStatus(): StudioStatusFile {
  return {
    state: 'idle',
    currentTaskType: null,
    currentTaskSummary: null,
    startedAt: null,
    lastCompletedSummary: null,
    lastCompletedAt: null,
    lastStatus: null,
    lastError: null,
    workerTurnCount: 0,
    queuedDispatch: false,
    updatedAt: new Date(0).toISOString(),
  }
}

export async function readStudioStatus(sandboxDir: string): Promise<StudioStatusFile> {
  const statusPath = path.join(sandboxDir, STUDIO_STATUS_FILENAME)
  try {
    const raw = await readFile(statusPath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<StudioStatusFile>
    const base = makeDefaultStudioStatus()
    return {
      state: parsed.state === 'running' ? 'running' : 'idle',
      currentTaskType:
        typeof parsed.currentTaskType === 'string' &&
        VALID_DISPATCH_TASK_TYPES.has(parsed.currentTaskType as StudioDispatchTaskType)
          ? (parsed.currentTaskType as StudioDispatchTaskType)
          : null,
      currentTaskSummary: typeof parsed.currentTaskSummary === 'string' ? parsed.currentTaskSummary : null,
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : null,
      lastCompletedSummary:
        typeof parsed.lastCompletedSummary === 'string' ? parsed.lastCompletedSummary : null,
      lastCompletedAt: typeof parsed.lastCompletedAt === 'string' ? parsed.lastCompletedAt : null,
      lastStatus: parsed.lastStatus === 'ok' || parsed.lastStatus === 'error' ? parsed.lastStatus : null,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : null,
      workerTurnCount: typeof parsed.workerTurnCount === 'number' ? parsed.workerTurnCount : base.workerTurnCount,
      queuedDispatch: Boolean(parsed.queuedDispatch),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : base.updatedAt,
    }
  } catch {
    return makeDefaultStudioStatus()
  }
}

const studioStatusMutexes = new Map<string, Promise<void>>()

export async function withStudioStatusLock<T>(sandboxDir: string, fn: () => Promise<T>): Promise<T> {
  const prev = studioStatusMutexes.get(sandboxDir) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  studioStatusMutexes.set(sandboxDir, chained)
  await prev
  try {
    return await fn()
  } finally {
    release()
    if (studioStatusMutexes.get(sandboxDir) === chained) {
      studioStatusMutexes.delete(sandboxDir)
    }
  }
}

export async function writeStudioStatusAtomic(
  sandboxDir: string,
  status: StudioStatusFile,
): Promise<void> {
  await withStudioStatusLock(sandboxDir, async () => {
    await mkdir(sandboxDir, { recursive: true })
    const statusPath = path.join(sandboxDir, STUDIO_STATUS_FILENAME)
    const tmpPath = `${statusPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
    await writeFile(tmpPath, `${JSON.stringify(status, null, 2)}\n`, 'utf8')
    await renameWithRetry(tmpPath, statusPath)
  })
}

export async function readStudioNotes(sandboxDir: string): Promise<string> {
  const notesPath = path.join(sandboxDir, STUDIO_NOTES_FILENAME)
  try {
    return await readFile(notesPath, 'utf8')
  } catch {
    return ''
  }
}

export function parseStudioDispatchContent(raw: string): StudioDispatchRequest | null {
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const rawType = typeof parsed.taskType === 'string' ? parsed.taskType.trim() : 'custom'
    const taskType: StudioDispatchTaskType = VALID_DISPATCH_TASK_TYPES.has(
      rawType as StudioDispatchTaskType,
    )
      ? (rawType as StudioDispatchTaskType)
      : 'custom'
    const summary = typeof parsed.summary === 'string' ? parsed.summary.trim() : ''
    if (!summary) return null
    const requestedAt =
      typeof parsed.requestedAt === 'string' && parsed.requestedAt.trim()
        ? parsed.requestedAt.trim()
        : new Date().toISOString()
    const triggerEventSeqs = Array.isArray(parsed.triggerEventSeqs)
      ? parsed.triggerEventSeqs.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      : undefined
    const source =
      parsed.source === 'safety_net' ||
      parsed.source === 'frontdesk' ||
      parsed.source === 'coordinator'
        ? parsed.source
        : 'frontdesk'
    const dispatchId =
      typeof parsed.dispatchId === 'string' && parsed.dispatchId.trim()
        ? parsed.dispatchId.trim()
        : undefined
    const waveId =
      typeof parsed.waveId === 'string' && parsed.waveId.trim() ? parsed.waveId.trim() : undefined
    const specialistRole =
      typeof parsed.specialistRole === 'string' && parsed.specialistRole.trim()
        ? parsed.specialistRole.trim()
        : undefined
    const workItemId =
      typeof parsed.workItemId === 'string' && parsed.workItemId.trim()
        ? parsed.workItemId.trim()
        : undefined
    const targetScope =
      typeof parsed.targetScope === 'string' && parsed.targetScope.trim()
        ? parsed.targetScope.trim()
        : undefined
    const focus = sanitizeDispatchFocus(parsed.focus)
    const previewProjectId =
      typeof parsed.previewProjectId === 'string' && parsed.previewProjectId.trim()
        ? parsed.previewProjectId.trim()
        : undefined
    const moduleId =
      typeof parsed.moduleId === 'string' && parsed.moduleId.trim()
        ? parsed.moduleId.trim()
        : undefined
    const sectionTitle =
      typeof parsed.sectionTitle === 'string' && parsed.sectionTitle.trim()
        ? parsed.sectionTitle.trim()
        : undefined
    const annotationIds = Array.isArray(parsed.annotationIds)
      ? parsed.annotationIds.filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
      : undefined
    const wavePhase =
      parsed.wavePhase === 'writers' ||
      parsed.wavePhase === 'qa' ||
      parsed.wavePhase === 'rewrite' ||
      parsed.wavePhase === 'assemble'
        ? parsed.wavePhase
        : undefined
    const challengeRound =
      typeof parsed.challengeRound === 'number' &&
      Number.isInteger(parsed.challengeRound) &&
      parsed.challengeRound > 0
        ? parsed.challengeRound
        : undefined
    const rawModelTier =
      typeof parsed.modelTier === 'string' ? parsed.modelTier.trim().toLowerCase() : ''
    const modelTier: StudioDispatchModelTier | undefined =
      rawModelTier === 'fast' || rawModelTier === 'heavy' ? rawModelTier : undefined
    return {
      ...(dispatchId ? { dispatchId } : {}),
      ...(waveId ? { waveId } : {}),
      taskType,
      ...(specialistRole ? { specialistRole } : {}),
      ...(workItemId ? { workItemId } : {}),
      ...(targetScope ? { targetScope } : {}),
      ...(focus ? { focus } : {}),
      ...(previewProjectId ? { previewProjectId } : {}),
      ...(moduleId ? { moduleId } : {}),
      ...(sectionTitle ? { sectionTitle } : {}),
      ...(annotationIds && annotationIds.length > 0 ? { annotationIds } : {}),
      ...(modelTier ? { modelTier } : {}),
      ...(wavePhase ? { wavePhase } : {}),
      ...(challengeRound !== undefined ? { challengeRound } : {}),
      summary,
      requestedAt,
      triggerEventSeqs,
      source,
    }
  } catch {
    return null
  }
}

export async function listPendingQueuedDispatchFilenames(sandboxDir: string): Promise<string[]> {
  const dir = path.join(sandboxDir, STUDIO_DISPATCHES_DIR)
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.includes('.tmp.'))
      .map((e) => e.name)
      .sort()
  } catch {
    return []
  }
}

export async function hasLegacyPendingDispatchFile(sandboxDir: string): Promise<boolean> {
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  try {
    const raw = await readFile(dispatchPath, 'utf8')
    return raw.trim().length > 0
  } catch {
    return false
  }
}

export async function hasPendingDispatchFile(sandboxDir: string): Promise<boolean> {
  if (await hasLegacyPendingDispatchFile(sandboxDir)) return true
  const queued = await listPendingQueuedDispatchFilenames(sandboxDir)
  return queued.length > 0
}

export async function hasRemainingWaveDispatches(sandboxDir: string, waveId: string): Promise<boolean> {
  const safeWaveId = sanitizeSegment(waveId)
  const legacyPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  try {
    const raw = await readFile(legacyPath, 'utf8')
    const parsed = parseStudioDispatchContent(raw)
    if (parsed?.waveId && sanitizeSegment(parsed.waveId) === safeWaveId) return true
  } catch {
    // no legacy dispatch
  }
  const files = await listPendingQueuedDispatchFilenames(sandboxDir)
  for (const name of files) {
    try {
      const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (parsed?.waveId && sanitizeSegment(parsed.waveId) === safeWaveId) return true
    } catch {
      // ignore transient read race
    }
  }
  return false
}

export async function listWaveManifestIds(sandboxDir: string): Promise<string[]> {
  const dir = path.join(sandboxDir, STUDIO_WAVES_DIR)
  try {
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
      .filter((e) => e.isFile() && e.name.endsWith('.json') && !e.name.includes('.tmp.'))
      .map((e) => e.name.replace(/\.json$/i, ''))
      .sort()
  } catch {
    return []
  }
}

export async function writeStudioDispatchAtomic(
  sandboxDir: string,
  dispatch: StudioDispatchRequest,
): Promise<void> {
  await mkdir(sandboxDir, { recursive: true })
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  const tmpPath = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(dispatch, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, dispatchPath)
}

export async function writeQueuedSpecialistDispatchAtomic(
  sandboxDir: string,
  dispatch: StudioDispatchRequest,
): Promise<string> {
  const dispatchId = sanitizeSegment(
    dispatch.dispatchId ?? `dsp_${Date.now()}_${randomUUID().slice(0, 8)}`,
  )
  const dispatchPath = resolveSafeSandboxPath(
    sandboxDir,
    STUDIO_DISPATCHES_DIR,
    `${dispatchId}.json`,
  )
  await mkdir(path.dirname(dispatchPath), { recursive: true })
  const payload: StudioDispatchRequest = { ...dispatch, dispatchId }
  const tmpPath = `${dispatchPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, dispatchPath)
  return dispatchId
}

export interface ClaimedStudioDispatch {
  dispatch: StudioDispatchRequest
  dispatchId: string
  inflightPath: string
  requeuePath: string
}

/**
 * Atomically claim `<sandboxDir>/.ar-studio-dispatch.json` by renaming it to an inflight file,
 * ensuring any new dispatch written while the worker runs never collides with the active job.
 */
export async function claimStudioDispatchAtomic(
  sandboxDir: string,
): Promise<ClaimedStudioDispatch | null> {
  const dispatchPath = path.join(sandboxDir, STUDIO_DISPATCH_FILENAME)
  const inflightPath = path.join(sandboxDir, STUDIO_DISPATCH_INFLIGHT_FILENAME)
  try {
    await rename(dispatchPath, inflightPath)
  } catch {
    return null
  }

  try {
    const raw = await readFile(inflightPath, 'utf8')
    const dispatch = parseStudioDispatchContent(raw)
    if (!dispatch) {
      await rm(inflightPath, { force: true }).catch(() => {})
      return null
    }
    const dispatchId = sanitizeSegment(dispatch.dispatchId ?? 'default')
    return {
      dispatch: { ...dispatch, dispatchId },
      dispatchId,
      inflightPath,
      requeuePath: dispatchPath,
    }
  } catch {
    await rm(inflightPath, { force: true }).catch(() => {})
    return null
  }
}

export async function claimQueuedStudioDispatches(
  sandboxDir: string,
  options: {
    maxToClaim: number
    activeJobIds: ReadonlySet<string>
    canClaim?: (
      dispatch: StudioDispatchRequest,
      alreadyClaimed: readonly ClaimedStudioDispatch[],
    ) => boolean | Promise<boolean>
  },
): Promise<ClaimedStudioDispatch[]> {
  const claimed: ClaimedStudioDispatch[] = []
  if (options.maxToClaim <= 0) return claimed

  // 1. Legacy single-dispatch file (uses dispatchId 'default' unless overridden)
  if (!options.activeJobIds.has('default')) {
    const legacy = await claimStudioDispatchAtomic(sandboxDir)
    if (legacy) {
      if (options.canClaim && !(await options.canClaim(legacy.dispatch, claimed))) {
        await rename(legacy.inflightPath, legacy.requeuePath).catch(() => {})
      } else {
        claimed.push(legacy)
      }
    }
  }

  if (claimed.length >= options.maxToClaim) {
    return claimed
  }

  // 2. Parallel specialist queue under `.ar-studio-dispatches/*.json`
  const filenames = await listPendingQueuedDispatchFilenames(sandboxDir)
  if (filenames.length === 0) return claimed

  const inflightDir = path.join(sandboxDir, STUDIO_DISPATCHES_INFLIGHT_DIR)
  await mkdir(inflightDir, { recursive: true })

  for (const name of filenames) {
    if (claimed.length >= options.maxToClaim) break
    const srcPath = path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name)
    const inflightPath = path.join(inflightDir, name)
    try {
      await rename(srcPath, inflightPath)
    } catch {
      continue
    }

    try {
      const raw = await readFile(inflightPath, 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (!parsed) {
        await rm(inflightPath, { force: true }).catch(() => {})
        continue
      }
      const stem = name.replace(/\.json$/i, '')
      const dispatchId = sanitizeSegment(parsed.dispatchId ?? stem)
      if (options.activeJobIds.has(dispatchId) || claimed.some(c => c.dispatchId === dispatchId)) {
        // Already running with the same dispatchId; return to queue cleanly
        await rename(inflightPath, srcPath).catch(() => {})
        continue
      }
      const dispatchWithId = { ...parsed, dispatchId }
      if (options.canClaim && !(await options.canClaim(dispatchWithId, claimed))) {
        await rename(inflightPath, srcPath).catch(() => {})
        continue
      }
      claimed.push({
        dispatch: dispatchWithId,
        dispatchId,
        inflightPath,
        requeuePath: srcPath,
      })
    } catch {
      await rm(inflightPath, { force: true }).catch(() => {})
    }
  }

  return claimed
}


export function isLeaseExpired(leaseExpiresAt: string | null, nowMs: number): boolean {
  if (!leaseExpiresAt) return true
  const parsed = Date.parse(leaseExpiresAt)
  if (!Number.isFinite(parsed)) return true
  return parsed <= nowMs
}

export async function fetchAllEventsAfter(
  client: AgentBridgeClient,
  projectId: string,
  afterSeq: number,
): Promise<ProjectEvent[]> {
  const collected: ProjectEvent[] = []
  let cursor = afterSeq
  for (let page = 0; page < MAX_EVENT_PAGES; page += 1) {
    const res = await client.getEvents(projectId, { afterSeq: cursor, limit: 200 })
    for (const evt of res.events) {
      if (evt.seq > cursor) {
        cursor = evt.seq
        collected.push(evt)
      }
    }
    if (!res.hasMore || res.events.length === 0) break
  }
  return collected
}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      resolve()
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

