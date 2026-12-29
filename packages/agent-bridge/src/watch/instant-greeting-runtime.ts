// Zero-LLM instant first-turn greeting runtime handler (cloud input verification -> direct postEvent -> atomic state).
import type { Project } from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import type { SyncStateFileEntry } from '../sandbox.ts'
import type { FrontdeskTurnParams, WatchDaemonContext } from './daemon-context.ts'
import {
  buildInstantGreetingReply,
  canTryInstantFirstTurnGreeting,
} from './greeting-fastpath.ts'
import { readPendingMeshItems } from './mesh-inbox.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import type {
  analyzeCustomerBatchSlashIsolation,
  WatchDirectiveSlashCommand,
} from './slash-isolation.ts'
import {
  findAssemblerSpecialistProfile,
  hasNonVoiceInputFiles,
  resolveCoordinatorLabel,
  resolveTeamSpecialists,
  type WatchLane,
} from './types.ts'

function toCheckList(
  files: ReadonlyArray<{ id: string; area: string; path: string; sha256: string; bytes: number }>,
): { downloaded: SyncStateFileEntry[]; skipped: SyncStateFileEntry[] } {
  return {
    downloaded: [],
    skipped: files.map((f) => ({
      fileId: f.id,
      area: f.area as 'inputs' | 'working' | 'deliverables',
      remotePath: f.path,
      localPath: '',
      sha256: f.sha256,
      bytes: f.bytes,
    })),
  }
}

async function hasCloudInputsOrExternalRefs(
  ctx: WatchDaemonContext,
  projectId: string,
): Promise<{ ok: boolean; hasInputsOrRefs: boolean }> {
  if (typeof ctx.client.getProjectSpaces === 'function') {
    try {
      const spaces = await ctx.client.getProjectSpaces(projectId)
      const hasInputs = hasNonVoiceInputFiles(toCheckList(spaces.projectFiles))
      const hasRefs = (spaces.externalRefs?.length ?? 0) > 0
      return { ok: true, hasInputsOrRefs: hasInputs || hasRefs }
    } catch (err) {
      if (!(err instanceof BridgeHttpError && err.status === 404)) {
        ctx.log('WARN', 'instant_greeting_space_check_failed', {
          projectId,
          error: err instanceof Error ? err.message : String(err),
        })
        return { ok: false, hasInputsOrRefs: false }
      }
    }
  }

  if (typeof ctx.client.getSandbox === 'function') {
    try {
      const manifest = await ctx.client.getSandbox(projectId)
      const hasInputs = hasNonVoiceInputFiles(toCheckList(manifest.files))
      const hasRefs = (manifest.externalRefs?.length ?? 0) > 0
      return { ok: true, hasInputsOrRefs: hasInputs || hasRefs }
    } catch (err) {
      ctx.log('WARN', 'instant_greeting_sandbox_check_failed', {
        projectId,
        error: err instanceof Error ? err.message : String(err),
      })
      return { ok: false, hasInputsOrRefs: false }
    }
  }

  return { ok: false, hasInputsOrRefs: false }
}

/**
 * Attempt to answer a brand-new project's pure first-turn greeting ("你好" / "hi") directly via Bridge API
 * in ~1-2s with 0 LLM tokens and 0 starter-file reads. Falls through (`false`) whenever anything requires the LLM.
 */
export async function tryHandleInstantFirstTurnGreeting(
  ctx: WatchDaemonContext,
  args: {
    params: FrontdeskTurnParams
    claimedProject: Project
    lane: WatchLane
    currentConversationId: string | null
    compactSeedPromptText: string | null
    slashBatch: ReturnType<typeof analyzeCustomerBatchSlashIsolation>
    effectiveSlashDirective: { command: WatchDirectiveSlashCommand; focusText?: string } | null
    preTurnReplies: readonly unknown[]
    turnSandboxDir: string
    startedAt: number
  },
): Promise<boolean> {
  const { params, claimedProject, lane } = args
  const { project, state, reason, newCustomerEvents, targetSeq } = params

  const preTurnMeshItems = await readPendingMeshItems(args.turnSandboxDir)
  const eligible = canTryInstantFirstTurnGreeting({
    disableEnv: process.env.AR_WATCH_DISABLE_INSTANT_GREETING,
    lane,
    currentConversationId: args.currentConversationId,
    turnCount: state.turnCount,
    compactSeedPromptText: args.compactSeedPromptText,
    slashBatch: args.slashBatch,
    effectiveSlashDirective: args.effectiveSlashDirective,
    claimedProject,
    activeWorkerCount: ctx.getProjectActiveWorkerCount(project.id),
    hasPostEvent: typeof ctx.client.postEvent === 'function',
    reason,
    newCustomerEvents,
    preTurnReplies: args.preTurnReplies,
    preTurnMeshItems,
  })
  if (!eligible) return false

  const cloudCheck = await hasCloudInputsOrExternalRefs(ctx, project.id)
  if (!cloudCheck.ok || cloudCheck.hasInputsOrRefs) return false

  const replyBody = buildInstantGreetingReply({
    container: ctx.rt.containerCache,
    agentProfile: ctx.rt.agentProfileCache,
    newCustomerEvents,
  })
  const coordinatorLabel = resolveCoordinatorLabel(ctx.rt.containerCache, ctx.rt.agentProfileCache)
  const assemblerProfile = findAssemblerSpecialistProfile(
    resolveTeamSpecialists(ctx.rt.containerCache, ctx.rt.agentProfileCache),
  )

  try {
    await ctx.client.postEvent(project.id, {
      idempotencyKey: `fast_greeting_${project.id}_${targetSeq}`.slice(0, 128),
      actor: {
        name: coordinatorLabel,
        agentRole: assemblerProfile.id,
        agentLabel: coordinatorLabel,
      },
      payload: {
        kind: 'text',
        body: replyBody,
        format: 'plain',
        attachments: [],
        meta: { kind: 'instant_greeting_fastpath' },
      },
    })
  } catch (err) {
    if (ctx.leaseManager.isLeaseFencedOut(project.id)) {
      ctx.log('WARN', 'instant_greeting_stepped_down_lease_fenced', {
        projectId: project.id,
        lane,
        workerId: ctx.executorId,
      })
      return true
    }
    ctx.log('WARN', 'instant_greeting_post_failed', {
      projectId: project.id,
      lane,
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }

  if (ctx.leaseManager.isLeaseFencedOut(project.id)) {
    ctx.log('WARN', 'instant_greeting_stepped_down_lease_fenced', {
      projectId: project.id,
      lane,
      workerId: ctx.executorId,
    })
    return true
  }

  await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => ({
      ...cur,
      lastHandledSeq: Math.max(cur.lastHandledSeq, targetSeq),
      initialized: true,
      turnCount: cur.turnCount + 1,
      lastRunAt: new Date().toISOString(),
      lastRunStatus: 'ok',
      lastError: null,
    }),
    state,
  )

  ctx.log('INFO', 'instant_greeting_replied', {
    projectId: project.id,
    lane,
    targetSeq,
    durationMs: Date.now() - args.startedAt,
    replyChars: replyBody.length,
  })
  return true
}
