// 2-Phase QA challenge-rewrite barrier state machine and Wave Assembler enqueueing.
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
import { sanitizeSegment } from '../path-safety.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { sanitizeWatchCustomerSummary } from './prompt-safety.ts'
import {
  fetchAllEventsAfter,
  hasRemainingWaveDispatches,
  writeQueuedSpecialistDispatchAtomic,
} from './state.ts'
import {
  emitStructuredStudioStatus,
  getOrInitProjectTeamState,
  getSpecialistLabel,
  postTeamEventGuarded,
} from './team-status-runtime.ts'
import {
  DEFAULT_MAX_CHALLENGE_ROUNDS,
  findAssemblerSpecialistProfile,
  findQaSpecialistProfile,
  hasConfiguredAgentProfile,
  isQaLoopActive,
  resolveTeamSpecialists,
  type StudioDispatchRequest,
  type StudioWaveManifest,
} from './types.ts'
import {
  classifyWaveJobKind,
  countPendingWaveDispatches,
  discardPendingWaveReviseDispatches,
  hasQueuedWaveReviseDispatch,
  readAndConsumeQaVerdictFile,
  readWaveManifest,
  writeWaveManifestAtomic,
} from './wave-synthesis-runtime.ts'

export async function handleWavePhaseTransition(
  ctx: WatchDaemonContext,
  projectId: string,
  sandboxDir: string,
  waveId: string,
  finishedDispatch: StudioDispatchRequest,
  qaTurnStartSeq: number,
): Promise<void> {
  const safeWaveId = sanitizeSegment(waveId)
  const waveKey = `${projectId}:${safeWaveId}`
  const activePhaseMap = ctx.activeWaveJobs.get(waveKey)
  if (activePhaseMap && activePhaseMap.size > 0) {
    // Wait until all currently running jobs in this wave drain
    let anyWriterOrQaActive = false
    for (const kind of activePhaseMap.values()) {
      if (kind === 'writers' || kind === 'qa') {
        anyWriterOrQaActive = true
        break
      }
    }
    if (anyWriterOrQaActive) return
  }

  const pending = await countPendingWaveDispatches(ctx, sandboxDir, safeWaveId)
  const { wavePath, waveDoc } = await readWaveManifest(
    sandboxDir,
    projectId,
    safeWaveId,
    finishedDispatch,
  )
  if (waveDoc.assembleQueued) return

  const qaLoop = isQaLoopActive(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const finishedKind = classifyWaveJobKind(ctx, finishedDispatch)
  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const qaProfile = findQaSpecialistProfile(roster)
  const assemblerProfile = findAssemblerSpecialistProfile(roster)
  const teamState = getOrInitProjectTeamState(ctx, projectId)

  if (finishedKind === 'qa' && qaLoop) {
    // Phase 2 QA finished: inspect queued revise dispatches, .ar-qa-verdict-<waveId>.json, OR agent_challenge events
    const queuedRevise = await hasQueuedWaveReviseDispatch(sandboxDir, safeWaveId)
    const verdictFile = await readAndConsumeQaVerdictFile(sandboxDir, safeWaveId)

    let challengeEventFromQa: Extract<ProjectEvent['payload'], { kind: 'agent_challenge' }> | null =
      null
    if (typeof ctx.client.getEvents === 'function') {
      try {
        const postEvents = await fetchAllEventsAfter(ctx.client, projectId, qaTurnStartSeq)
        for (let i = postEvents.length - 1; i >= 0; i -= 1) {
          const evt = postEvents[i]!
          if (
            evt.payload.kind === 'agent_challenge' &&
            (!evt.payload.waveId || evt.payload.waveId === safeWaveId)
          ) {
            challengeEventFromQa = evt.payload
            break
          }
        }
      } catch {
        // non-fatal
      }
    }

    const isRejected =
      Boolean(queuedRevise) ||
      verdictFile?.outcome === 'rejected' ||
      verdictFile?.outcome === 'rewrite_requested' ||
      challengeEventFromQa?.outcome === 'rejected' ||
      challengeEventFromQa?.outcome === 'rewrite_requested'

    const currentRound = waveDoc.challengeRound ?? 0
    const maxRounds = waveDoc.maxChallengeRounds ?? DEFAULT_MAX_CHALLENGE_ROUNDS

    if (isRejected && currentRound < maxRounds) {
      const nextRound = currentRound + 1
      const defaultWriterRole =
        waveDoc.writerRoles?.[0] ??
        roster.find((s) => !s.canChallenge && s.id !== assemblerProfile.id)?.id ??
        'drafter'
      const targetRole =
        queuedRevise?.specialistRole ??
        verdictFile?.targetRole ??
        challengeEventFromQa?.targetRole ??
        defaultWriterRole
      const targetLabel = getSpecialistLabel(ctx, targetRole)
      const qaRole = finishedDispatch.specialistRole ?? qaProfile?.id ?? 'reviewer'
      const qaLabel = getSpecialistLabel(ctx, qaRole)
      const issueSummary =
        verdictFile?.issueSummary ??
        challengeEventFromQa?.issueSummary ??
        queuedRevise?.summary ??
        'QA review requested targeted revisions'
      const rewriteInstruction =
        verdictFile?.rewriteInstruction ??
        challengeEventFromQa?.rewriteInstruction ??
        queuedRevise?.summary ??
        issueSummary
      const targetSection = verdictFile?.targetSection ?? challengeEventFromQa?.targetSection
      const annIds = Array.from(
        new Set([
          ...(verdictFile?.annotationIds ?? []),
          ...(challengeEventFromQa?.annotationIds ?? []),
          ...(queuedRevise?.annotationIds ?? []),
          ...(waveDoc.annotationIds ?? []),
        ]),
      )

      teamState.phase = 'rewriting'
      teamState.rejectedCount += 1
      teamState.specialists.set(targetRole, {
        role: targetRole,
        label: targetLabel,
        state: 'rejected',
        waveId: safeWaveId,
        summary: issueSummary.slice(0, 300),
        round: nextRound,
        updatedAt: new Date().toISOString(),
      })

      if (!challengeEventFromQa) {
        await postTeamEventGuarded(ctx, projectId, {
          actor: {
            name: qaLabel,
            agentRole: qaRole,
            agentLabel: qaLabel,
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
          },
          payload: {
            kind: 'agent_challenge',
            challengerRole: qaRole,
            challengerLabel: qaLabel,
            targetRole,
            targetLabel,
            outcome: verdictFile?.outcome ?? 'rejected',
            severity: verdictFile?.severity ?? 'major',
            waveId: safeWaveId,
            dispatchId: finishedDispatch.dispatchId,
            ...(targetSection ? { targetSection } : {}),
            ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
            issueSummary,
            rewriteInstruction,
            round: nextRound,
            lane: 'worker',
          },
        })
      }

      await postTeamEventGuarded(ctx, projectId, {
        actor: {
          name: qaLabel,
          agentRole: qaRole,
          agentLabel: qaLabel,
          waveId: safeWaveId,
        },
        payload: {
          kind: 'agent_handoff',
          fromRole: qaRole,
          fromLabel: qaLabel,
          toRole: targetRole,
          toLabel: targetLabel,
          waveId: safeWaveId,
          reason: `第 ${nextRound} 轮复核退回修改：${sanitizeWatchCustomerSummary(rewriteInstruction).slice(0, 300)}`,
          ...(targetSection ? { targetSection } : {}),
          ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
          lane: 'worker',
        },
      })

      let reviseDispatchId = queuedRevise?.dispatchId
      if (!queuedRevise) {
        reviseDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
          dispatchId: `revise_${safeWaveId}_r${nextRound}`,
          waveId: safeWaveId,
          taskType: 'revise',
          specialistRole: targetRole,
          targetScope: `working/specialists/${targetRole}`,
          ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
          wavePhase: 'rewrite',
          challengeRound: nextRound,
          summary: `[QA Round ${nextRound} Rewrite] ${rewriteInstruction}`,
          requestedAt: new Date().toISOString(),
          source: 'coordinator',
        })
      }

      await writeWaveManifestAtomic(wavePath, {
        ...waveDoc,
        phase: 'rewriting',
        challengeRound: nextRound,
        qaQueued: false,
        dispatchIds: reviseDispatchId
          ? Array.from(new Set([...waveDoc.dispatchIds, reviseDispatchId]))
          : waveDoc.dispatchIds,
      })

      await postTeamEventGuarded(ctx, projectId, {
        actor: {
          name: targetLabel,
          agentRole: targetRole,
          agentLabel: targetLabel,
          waveId: safeWaveId,
          ...(reviseDispatchId ? { dispatchId: reviseDispatchId } : {}),
        },
        payload: {
          kind: 'team_activity',
          agentRole: targetRole,
          agentLabel: targetLabel,
          status: 'revising',
          waveId: safeWaveId,
          ...(reviseDispatchId ? { dispatchId: reviseDispatchId } : {}),
          taskType: 'revise',
          targetScope: `working/specialists/${targetRole}`,
          ...(targetSection ? { targetSection } : {}),
          ...(annIds.length > 0 ? { annotationIds: annIds } : {}),
          summary: `${targetLabel} 根据质检意见启动第 ${nextRound} 轮重写`,
          lane: 'worker',
        },
      })

      await emitStructuredStudioStatus(ctx, projectId, {
        state: 'running',
        taskType: 'revise',
        summary: `质检打回第 ${nextRound} 轮重写：${issueSummary.slice(0, 200)}`,
      })

      ctx.log('INFO', 'qa_challenge_rewrite_enqueued', {
        projectId,
        waveId: safeWaveId,
        round: nextRound,
        targetRole,
        reviseDispatchId: reviseDispatchId ?? 'queued',
      })
      return
    }

    // QA reached maxChallengeRounds while still rejecting, OR QA verified -> resolve/verify and handoff to assembler
    const qaRole = finishedDispatch.specialistRole ?? qaProfile?.id ?? 'reviewer'
    const qaLabel = getSpecialistLabel(ctx, qaRole)
    const targetWriterRole = waveDoc.writerRoles?.[0] ?? 'drafter'
    const targetWriterLabel = getSpecialistLabel(ctx, targetWriterRole)

    if (isRejected) {
      // Enforce strict cap: discard any pending rewrite dispatches queued by QA on this capped round
      await discardPendingWaveReviseDispatches(sandboxDir, safeWaveId)
      await postTeamEventGuarded(ctx, projectId, {
        actor: {
          name: qaLabel,
          agentRole: qaRole,
          agentLabel: qaLabel,
          waveId: safeWaveId,
          dispatchId: finishedDispatch.dispatchId,
        },
        payload: {
          kind: 'agent_challenge',
          challengerRole: qaRole,
          challengerLabel: qaLabel,
          targetRole: targetWriterRole,
          targetLabel: targetWriterLabel,
          outcome: 'resolved',
          severity: 'minor',
          waveId: safeWaveId,
          dispatchId: finishedDispatch.dispatchId,
          issueSummary: `已达最大质检打回轮次（${maxRounds} 轮），由${assemblerProfile.label}直接合稿收口`,
          round: Math.max(1, currentRound || 1),
          lane: 'worker',
        },
      })
    } else if (!challengeEventFromQa) {
      await postTeamEventGuarded(ctx, projectId, {
        actor: {
          name: qaLabel,
          agentRole: qaRole,
          agentLabel: qaLabel,
          waveId: safeWaveId,
          dispatchId: finishedDispatch.dispatchId,
        },
        payload: {
          kind: 'agent_challenge',
          challengerRole: qaRole,
          challengerLabel: qaLabel,
          targetRole: targetWriterRole,
          targetLabel: targetWriterLabel,
          outcome: 'verified',
          severity: 'minor',
          waveId: safeWaveId,
          dispatchId: finishedDispatch.dispatchId,
          issueSummary:
            sanitizeWatchCustomerSummary(verdictFile?.issueSummary) || '质量复核已通过',
          round: Math.max(1, currentRound || 1),
          lane: 'worker',
        },
      })
    }

    await postTeamEventGuarded(ctx, projectId, {
      actor: {
        name: qaLabel,
        agentRole: qaRole,
        agentLabel: qaLabel,
        waveId: safeWaveId,
      },
      payload: {
        kind: 'agent_handoff',
        fromRole: qaRole,
        fromLabel: qaLabel,
        toRole: assemblerProfile.id,
        toLabel: assemblerProfile.label,
        waveId: safeWaveId,
        reason: isRejected
          ? `已达最大质检轮次（${maxRounds} 轮），移交 ${assemblerProfile.label} 终稿合稿`
          : `质检通过，移交 ${assemblerProfile.label} 合稿发布`,
        lane: 'worker',
      },
    })

    await maybeEnqueueWaveAssemblerForWave(ctx, projectId, sandboxDir, safeWaveId, finishedDispatch)
    return
  }

  // Phase 1 writer/rewrite finished: wait if any other writers are still pending in queue
  if (pending.writers > 0) return

  // If QA loop is active and QA hasn't run for this round yet, transition to Phase 2 (QA)
  if (qaLoop && qaProfile && !waveDoc.qaQueued && finishedKind !== 'assemble') {
    const nextRound = (waveDoc.challengeRound ?? 0) + 1
    let qaDispatchId: string
    if (pending.qa > 0) {
      qaDispatchId = `qa_${safeWaveId}_r${nextRound}`
    } else {
      qaDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
        dispatchId: `qa_${safeWaveId}_r${nextRound}`,
        waveId: safeWaveId,
        taskType: 'analyze',
        specialistRole: qaProfile.id,
        targetScope: `working/specialists/${qaProfile.id}`,
        ...(waveDoc.annotationIds?.length ? { annotationIds: waveDoc.annotationIds } : {}),
        wavePhase: 'qa',
        challengeRound: nextRound,
        summary: `[${qaProfile.label}] 第 ${nextRound} 轮质检复核。`,
        requestedAt: new Date().toISOString(),
        source: 'coordinator',
      })
    }

    teamState.phase = 'qa_review'
    teamState.specialists.set(qaProfile.id, {
      role: qaProfile.id,
      label: qaProfile.label,
      state: 'queued',
      dispatchId: qaDispatchId,
      waveId: safeWaveId,
      taskType: 'analyze',
      summary: `第 ${nextRound} 轮合规与质量复核排队中`,
      round: nextRound,
      updatedAt: new Date().toISOString(),
    })

    await writeWaveManifestAtomic(wavePath, {
      ...waveDoc,
      phase: 'qa',
      qaQueued: true,
      qaRole: qaProfile.id,
      qaDispatchIds: Array.from(new Set([...(waveDoc.qaDispatchIds ?? []), qaDispatchId])),
    })

    const fromRole = finishedDispatch.specialistRole ?? waveDoc.writerRoles?.[0] ?? 'drafter'
    const fromLabel = getSpecialistLabel(ctx, fromRole)
    await postTeamEventGuarded(ctx, projectId, {
      actor: {
        name: fromLabel,
        agentRole: fromRole,
        agentLabel: fromLabel,
        waveId: safeWaveId,
      },
      payload: {
        kind: 'agent_handoff',
        fromRole,
        fromLabel,
        toRole: qaProfile.id,
        toLabel: qaProfile.label,
        waveId: safeWaveId,
        reason: `阶段一撰写完成，移交 ${qaProfile.label} 质检复核`,
        lane: 'worker',
      },
    })

    await emitStructuredStudioStatus(ctx, projectId, {
      state: 'running',
      taskType: 'analyze',
      summary: `${qaProfile.label} 正在进行第 ${nextRound} 轮质检复核`,
    })
    return
  }

  // If QA dispatch is still pending in queue (e.g. just unlocked after writers drained), don't assemble yet
  if (pending.qa > 0) return

  // Otherwise proceed to Phase 3 (assemble)
  await maybeEnqueueWaveAssemblerForWave(ctx, projectId, sandboxDir, safeWaveId, finishedDispatch)
}

export async function maybeEnqueueWaveAssemblerForWave(
  ctx: WatchDaemonContext,
  projectId: string,
  sandboxDir: string,
  waveId: string,
  finishedDispatch?: StudioDispatchRequest,
): Promise<void> {
  const safeWaveId = sanitizeSegment(waveId)
  const waveKey = `${projectId}:${safeWaveId}`
  if ((ctx.activeWaveJobs.get(waveKey)?.size ?? 0) > 0) return
  if (await hasRemainingWaveDispatches(sandboxDir, safeWaveId)) return

  const { wavePath, waveDoc } = await readWaveManifest(
    sandboxDir,
    projectId,
    safeWaveId,
    finishedDispatch,
  )

  if (waveDoc.assembleQueued) return

  const projectActive = ctx.workerActiveJobs.get(projectId)
  if (projectActive && waveDoc.dispatchIds.some((id) => projectActive.has(id))) {
    return
  }

  const trackedWaveAnns = [...(ctx.activeWaveAnnotations.get(waveKey) ?? [])]
  const mergedAnnotationIds = Array.from(
    new Set([
      ...(waveDoc.annotationIds ?? []),
      ...trackedWaveAnns,
      ...(finishedDispatch?.annotationIds ?? []),
    ]),
  )
  ctx.activeWaveAnnotations.delete(waveKey)
  const updatedWave: StudioWaveManifest = {
    ...waveDoc,
    phase: 'assembling',
    assembleQueued: true,
    annotationIds: mergedAnnotationIds,
  }
  await writeWaveManifestAtomic(wavePath, updatedWave)

  const roster = resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const assemblerRole = hasConfiguredAgentProfile(ctx.rt.containerCache, ctx.rt.agentProfileCache)
    ? findAssemblerSpecialistProfile(roster)
    : { id: 'assembler', label: 'Delivery Lead' }

  const teamState = getOrInitProjectTeamState(ctx, projectId)
  teamState.phase = 'assembling'
  teamState.specialists.set(assemblerRole.id, {
    role: assemblerRole.id,
    label: assemblerRole.label,
    state: 'queued',
    dispatchId: `assemble_${safeWaveId}`,
    waveId: safeWaveId,
    taskType: 'assemble',
    summary: '合稿与版本发布准备中',
    updatedAt: new Date().toISOString(),
  })

  const assembleDispatchId = await writeQueuedSpecialistDispatchAtomic(sandboxDir, {
    dispatchId: `assemble_${safeWaveId}`,
    waveId: safeWaveId,
    taskType: 'assemble',
    specialistRole: assemblerRole.id,
    targetScope: 'deliverables',
    wavePhase: 'assemble',
    ...(mergedAnnotationIds.length > 0 ? { annotationIds: mergedAnnotationIds } : {}),
    summary: '各专才已完成协作，正在合并成果并生成交付版本。',
    requestedAt: new Date().toISOString(),
    source: 'coordinator',
  })

  ctx.log('INFO', 'wave_assembler_enqueued', {
    projectId,
    waveId: safeWaveId,
    assembleDispatchId,
    annotationCount: mergedAnnotationIds.length,
  })
}
