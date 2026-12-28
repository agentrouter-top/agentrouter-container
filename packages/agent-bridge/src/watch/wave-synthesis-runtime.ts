// Wave manifest persistence, pending wave dispatch counting, QA verdict parsing & coordinator wave synthesis.
import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Project } from '@agentrouter-top/container-protocol'
import { resolveSafeSandboxPath, sanitizeSegment } from '../path-safety.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import {
  listPendingQueuedDispatchFilenames,
  parseStudioDispatchContent,
  renameWithRetry,
  writeQueuedSpecialistDispatchAtomic,
} from './state.ts'
import {
  emitStructuredStudioStatus,
  getOrInitProjectTeamState,
  isQaRole,
  postTeamEventGuarded,
} from './team-status-runtime.ts'
import {
  DEFAULT_MAX_CHALLENGE_ROUNDS,
  QA_VERDICT_FILE_PREFIX,
  STUDIO_DISPATCHES_DIR,
  STUDIO_WAVES_DIR,
  findAssemblerSpecialistProfile,
  findQaSpecialistProfile,
  isQaLoopActive,
  resolveTeamSpecialists,
  type StudioDispatchRequest,
  type StudioQaVerdictFile,
  type StudioWaveManifest,
} from './types.ts'

export async function countPendingWaveDispatches(
  ctx: WatchDaemonContext,
  sandboxDir: string,
  waveId: string,
): Promise<{
  total: number
  writers: number
  qa: number
  assemble: number
}> {
  const safeWaveId = sanitizeSegment(waveId)
  const files = await listPendingQueuedDispatchFilenames(sandboxDir)
  let writers = 0
  let qa = 0
  let assemble = 0
  const qaLoop = isQaLoopActive(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  for (const name of files) {
    try {
      const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
      if (parsed.taskType === 'assemble' || parsed.wavePhase === 'assemble') {
        assemble += 1
      } else if (
        parsed.wavePhase === 'qa' ||
        (qaLoop && parsed.taskType !== 'revise' && isQaRole(ctx, parsed.specialistRole))
      ) {
        qa += 1
      } else {
        writers += 1
      }
    } catch {
      // ignore transient read race
    }
  }
  return { total: writers + qa + assemble, writers, qa, assemble }
}

export async function hasQueuedWaveReviseDispatch(
  sandboxDir: string,
  waveId: string,
): Promise<StudioDispatchRequest | null> {
  const safeWaveId = sanitizeSegment(waveId)
  const files = await listPendingQueuedDispatchFilenames(sandboxDir)
  for (const name of files) {
    try {
      const raw = await readFile(path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name), 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
      if (parsed.taskType === 'revise' || parsed.wavePhase === 'rewrite') {
        return parsed
      }
    } catch {
      // ignore
    }
  }
  return null
}

export async function discardPendingWaveReviseDispatches(
  sandboxDir: string,
  waveId: string,
): Promise<void> {
  const safeWaveId = sanitizeSegment(waveId)
  const files = await listPendingQueuedDispatchFilenames(sandboxDir)
  for (const name of files) {
    const fullPath = path.join(sandboxDir, STUDIO_DISPATCHES_DIR, name)
    try {
      const raw = await readFile(fullPath, 'utf8')
      const parsed = parseStudioDispatchContent(raw)
      if (!parsed?.waveId || sanitizeSegment(parsed.waveId) !== safeWaveId) continue
      if (parsed.taskType === 'revise' || parsed.wavePhase === 'rewrite') {
        await rm(fullPath, { force: true }).catch(() => {})
      }
    } catch {
      // ignore
    }
  }
}

export async function readAndConsumeQaVerdictFile(
  sandboxDir: string,
  safeWaveId: string,
): Promise<StudioQaVerdictFile | null> {
  const verdictPath = path.join(sandboxDir, `${QA_VERDICT_FILE_PREFIX}${safeWaveId}.json`)
  try {
    const raw = await readFile(verdictPath, 'utf8')
    await rm(verdictPath, { force: true }).catch(() => {})
    const parsed = JSON.parse(raw) as Partial<StudioQaVerdictFile>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.outcome !== 'string') return null
    if (
      parsed.outcome !== 'rejected' &&
      parsed.outcome !== 'rewrite_requested' &&
      parsed.outcome !== 'verified' &&
      parsed.outcome !== 'resolved'
    ) {
      return null
    }
    return {
      outcome: parsed.outcome,
      severity:
        parsed.severity === 'minor' || parsed.severity === 'major' || parsed.severity === 'blocking'
          ? parsed.severity
          : 'major',
      targetRole: typeof parsed.targetRole === 'string' ? parsed.targetRole : undefined,
      targetSection: typeof parsed.targetSection === 'string' ? parsed.targetSection : undefined,
      annotationIds: Array.isArray(parsed.annotationIds)
        ? parsed.annotationIds.filter((s): s is string => typeof s === 'string')
        : undefined,
      issueSummary:
        typeof parsed.issueSummary === 'string' && parsed.issueSummary.trim()
          ? parsed.issueSummary.trim()
          : 'QA review check result',
      rewriteInstruction:
        typeof parsed.rewriteInstruction === 'string'
          ? parsed.rewriteInstruction.trim()
          : undefined,
      round: typeof parsed.round === 'number' ? parsed.round : undefined,
    }
  } catch {
    return null
  }
}

export async function synthesizeCoordinatorWave(
  ctx: WatchDaemonContext,
  params: {
    project: Project
    sandboxDir: string
    safetyDispatch: StudioDispatchRequest
  },
): Promise<{ waveId: string; specialistCount: number }> {
  const { project, sandboxDir, safetyDispatch } = params
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const qaLoop = isQaLoopActive(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const qaProfile = findQaSpecialistProfile(roster)
  const assemblerProfile = findAssemblerSpecialistProfile(roster)

  const writerProfiles = roster.filter(
    (s) => !s.canChallenge && s.id !== assemblerProfile.id,
  )
  const chosenWriters =
    writerProfiles.length > 0
      ? writerProfiles.slice(
          0,
          Math.max(1, Math.min(2, ctx.rt.effectiveMaxSpecialistsPerProject)),
        )
      : [
          {
            id: 'drafter',
            label: 'Drafting Specialist',
            tone: 'writing' as const,
            responsibilities: ['Draft and revise deliverables'],
            canChallenge: false,
          },
        ]

  const waveId = sanitizeSegment(`wave_${Date.now()}_${randomUUID().slice(0, 6)}`)
  const now = new Date().toISOString()
  const dispatchIds: string[] = []
  const qaDispatchIds: string[] = []

  const cleanSafetySummary =
    sanitizeWatchCustomerSummary(safetyDispatch.summary, undefined, roster) ||
    '已启动多专才协同处理'
  const teamState = getOrInitProjectTeamState(ctx, project.id)
  teamState.waveId = waveId
  teamState.phase = 'dispatching'
  teamState.summary = cleanSafetySummary.slice(0, 400)
  teamState.startedAt = now
  teamState.totalJobs = chosenWriters.length + (qaLoop && qaProfile ? 1 : 0) + 1
  teamState.completedJobs = 0
  teamState.rejectedCount = 0

  for (const writer of chosenWriters) {
    const dispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
      waveId,
      taskType: safetyDispatch.taskType,
      specialistRole: writer.id,
      targetScope: `working/specialists/${writer.id}`,
      ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
      ...(safetyDispatch.triggerEventSeqs
        ? { triggerEventSeqs: safetyDispatch.triggerEventSeqs }
        : {}),
      wavePhase: 'writers',
      summary: `[${writer.label}] ${safetyDispatch.summary}`,
      requestedAt: now,
      source: 'coordinator',
    })
    dispatchIds.push(dispatchId)
    teamState.specialists.set(writer.id, {
      role: writer.id,
      label: writer.label,
      state: 'queued',
      dispatchId,
      waveId,
      taskType: safetyDispatch.taskType,
      ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
      summary: cleanSafetySummary.slice(0, 300),
      updatedAt: now,
    })

    await postTeamEventGuarded(ctx, project.id, {
      actor: {
        name: writer.label,
        agentRole: writer.id,
        agentLabel: writer.label,
        waveId,
        dispatchId,
      },
      payload: {
        kind: 'team_activity',
        agentRole: writer.id,
        agentLabel: writer.label,
        status: 'queued',
        waveId,
        dispatchId,
        taskType: safetyDispatch.taskType,
        targetScope: `working/specialists/${writer.id}`,
        ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
        summary: `${writer.label} 已领取协同子任务`,
        lane: 'worker',
      },
    })
  }

  if (qaLoop && qaProfile) {
    const qaDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
      dispatchId: `qa_${waveId}_r1`,
      waveId,
      taskType: 'analyze',
      specialistRole: qaProfile.id,
      targetScope: `working/specialists/${qaProfile.id}`,
      ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
      wavePhase: 'qa',
      challengeRound: 1,
      summary: `[${qaProfile.label}] 复核阶段一各专才产出质量与约束一致性（第 1 轮）。`,
      requestedAt: now,
      source: 'coordinator',
    })
    dispatchIds.push(qaDispatchId)
    qaDispatchIds.push(qaDispatchId)
    teamState.specialists.set(qaProfile.id, {
      role: qaProfile.id,
      label: qaProfile.label,
      state: 'queued',
      dispatchId: qaDispatchId,
      waveId,
      taskType: 'analyze',
      summary: `等待阶段一专才完成后开展质检复核`,
      round: 1,
      updatedAt: now,
    })
  }

  const wavePath = resolveSafeSandboxPath(sandboxDir, STUDIO_WAVES_DIR, `${waveId}.json`)
  await mkdir(path.dirname(wavePath), { recursive: true })
  const waveManifest: StudioWaveManifest = {
    waveId,
    projectId: project.id,
    createdAt: now,
    assembleQueued: false,
    dispatchIds,
    ...(safetyDispatch.annotationIds ? { annotationIds: safetyDispatch.annotationIds } : {}),
    phase: 'writers',
    challengeRound: 0,
    maxChallengeRounds: DEFAULT_MAX_CHALLENGE_ROUNDS,
    qaDispatchIds,
    qaQueued: qaDispatchIds.length > 0,
    writerRoles: chosenWriters.map((w) => w.id),
    ...(qaProfile ? { qaRole: qaProfile.id } : {}),
  }
  const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpWave, `${JSON.stringify(waveManifest, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpWave, wavePath)

  await emitStructuredStudioStatus(ctx, project.id, {
    state: 'running',
    taskType: safetyDispatch.taskType,
    summary: safetyDispatch.summary.slice(0, 400),
    startedAt: now,
  })

  return {
    waveId,
    specialistCount: chosenWriters.length + (qaLoop && qaProfile ? 1 : 0),
  }
}

export function classifyWaveJobKind(
  ctx: WatchDaemonContext,
  dispatch: StudioDispatchRequest,
): 'writers' | 'qa' | 'assemble' {
  if (dispatch.taskType === 'assemble' || dispatch.wavePhase === 'assemble') {
    return 'assemble'
  }
  if (
    dispatch.wavePhase === 'qa' ||
    (isQaLoopActive(ctx.rt.containerCache, ctx.rt.agentProfileCache) &&
      dispatch.taskType !== 'revise' &&
      isQaRole(ctx, dispatch.specialistRole))
  ) {
    return 'qa'
  }
  return 'writers'
}

export function addActiveWaveJob(
  ctx: WatchDaemonContext,
  projectId: string,
  safeWaveId: string,
  dispatchId: string,
  kind: 'writers' | 'qa' | 'assemble',
): void {
  const waveKey = `${projectId}:${safeWaveId}`
  let map = ctx.activeWaveJobs.get(waveKey)
  if (!map) {
    map = new Map()
    ctx.activeWaveJobs.set(waveKey, map)
  }
  map.set(dispatchId, kind)
}

export function removeActiveWaveJob(
  ctx: WatchDaemonContext,
  projectId: string,
  safeWaveId: string,
  dispatchId: string,
): void {
  const waveKey = `${projectId}:${safeWaveId}`
  const map = ctx.activeWaveJobs.get(waveKey)
  if (!map) return
  map.delete(dispatchId)
  if (map.size === 0) {
    ctx.activeWaveJobs.delete(waveKey)
  }
}

export async function readWaveManifest(
  sandboxDir: string,
  projectId: string,
  safeWaveId: string,
  finishedDispatch?: StudioDispatchRequest,
): Promise<{ wavePath: string; waveDoc: StudioWaveManifest }> {
  const wavePath = resolveSafeSandboxPath(sandboxDir, STUDIO_WAVES_DIR, `${safeWaveId}.json`)
  let waveDoc: StudioWaveManifest = {
    waveId: safeWaveId,
    projectId,
    createdAt: new Date().toISOString(),
    assembleQueued: false,
    dispatchIds: finishedDispatch?.dispatchId ? [finishedDispatch.dispatchId] : [],
    annotationIds: finishedDispatch?.annotationIds ?? [],
    phase: 'writers',
    challengeRound: 0,
    maxChallengeRounds: DEFAULT_MAX_CHALLENGE_ROUNDS,
    qaQueued: false,
  }
  try {
    const raw = await readFile(wavePath, 'utf8')
    const parsed = JSON.parse(raw) as Partial<StudioWaveManifest>
    if (parsed && typeof parsed === 'object') {
      waveDoc = {
        waveId: parsed.waveId ?? safeWaveId,
        projectId: parsed.projectId ?? projectId,
        createdAt: parsed.createdAt ?? waveDoc.createdAt,
        assembleQueued: Boolean(parsed.assembleQueued),
        dispatchIds: Array.isArray(parsed.dispatchIds) ? parsed.dispatchIds : waveDoc.dispatchIds,
        annotationIds: Array.isArray(parsed.annotationIds)
          ? parsed.annotationIds
          : waveDoc.annotationIds,
        phase: parsed.phase ?? 'writers',
        challengeRound: typeof parsed.challengeRound === 'number' ? parsed.challengeRound : 0,
        maxChallengeRounds:
          typeof parsed.maxChallengeRounds === 'number'
            ? parsed.maxChallengeRounds
            : DEFAULT_MAX_CHALLENGE_ROUNDS,
        qaDispatchIds: Array.isArray(parsed.qaDispatchIds) ? parsed.qaDispatchIds : undefined,
        qaQueued: Boolean(parsed.qaQueued),
        writerRoles: Array.isArray(parsed.writerRoles) ? parsed.writerRoles : undefined,
        qaRole: typeof parsed.qaRole === 'string' ? parsed.qaRole : undefined,
      }
    }
  } catch {
    // Wave manifest optional if coordinator wrote dispatch files directly
  }
  return { wavePath, waveDoc }
}

export async function writeWaveManifestAtomic(
  wavePath: string,
  waveDoc: StudioWaveManifest,
): Promise<void> {
  await mkdir(path.dirname(wavePath), { recursive: true })
  const tmpWave = `${wavePath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2, 8)}`
  await writeFile(tmpWave, `${JSON.stringify(waveDoc, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpWave, wavePath)
}
