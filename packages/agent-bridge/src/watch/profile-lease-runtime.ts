// Agent profile & catalog sync, atomic watch-state updates, lease lifecycle, and store heartbeat snapshot.
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type {
  BridgeAgentProfileResponse,
  ContainerDefinition,
  Project,
} from '@agentrouter-top/container-protocol'
import { redactSecrets } from '../edge-filter.ts'
import { sanitizeSegment } from '../path-safety.ts'
import {
  STORE_HEARTBEAT_BRIDGE_VERSION,
  type StoreExecutorHeartbeatSnapshot,
} from '../store-heartbeat.ts'
import { BRIDGE_MCP_TOOL_COUNT } from '../tools.ts'
import { fetchVerifiedBundleInstructions } from './bundle-ssrf.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { isLegacyFrontdeskProfileModel } from './model-tier-routing.ts'
import { ensureRecipeSkillsSynced } from './recipe-skills-sync.ts'
import {
  hasLegacyPendingDispatchFile,
  hasPendingDispatchFile,
  listPendingQueuedDispatchFilenames,
  readWatchState,
  renameWithRetry,
  writeWatchStateAtomic,
  type WatchStateSaveOptions,
} from './state.ts'
import {
  DEFAULT_FRONTDESK_AGY_MODEL,
  DEFAULT_WORKER_AGY_MODEL,
  TERMINAL_PROJECT_STATUSES,
  type ProjectWatchState,
} from './types.ts'

export async function countQueuedWorkerJobs(ctx: WatchDaemonContext): Promise<number> {
  if (ctx.mode !== 'dual') return 0
  let total = 0
  for (const project of ctx.knownProjects.values()) {
    if (TERMINAL_PROJECT_STATUSES.has(project.status)) continue
    if (project.deliveryReleaseMode === 'manual_release') continue
    const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
    try {
      const queuedFiles = await listPendingQueuedDispatchFilenames(sandboxDir)
      total += queuedFiles.length
      if (await hasLegacyPendingDispatchFile(sandboxDir)) {
        total += 1
      }
    } catch {
      // Ignore transient sandbox read errors while counting queued jobs
    }
  }
  return total
}

export function getEffectiveExecutorError(ctx: WatchDaemonContext): string | null {
  if (ctx.rt.lastPollError) return ctx.rt.lastPollError
  if (ctx.rt.lastWorkerError) {
    const staleErrorWindowMs = 5 * 60_000
    if (
      ctx.workerRetryState.size === 0 &&
      Date.now() - ctx.rt.lastWorkerError.at > staleErrorWindowMs
    ) {
      ctx.rt.lastWorkerError = null
      return null
    }
    return ctx.rt.lastWorkerError.message
  }
  return null
}

export async function buildStoreHeartbeatSnapshot(
  ctx: WatchDaemonContext,
): Promise<StoreExecutorHeartbeatSnapshot> {
  const activeJobs =
    ctx.mode === 'dual' ? ctx.getTotalActiveWorkerJobs() : ctx.frontdeskActiveRuns.size
  const maxConcurrency =
    ctx.mode === 'dual'
      ? ctx.getMaxConcurrentWorkers()
      : Math.max(1, ctx.config.maxConcurrentRuns)
  const queuedJobs = await countQueuedWorkerJobs(ctx)
  const profileRecipe =
    ctx.rt.agentProfileCache?.recipe?.trim() || ctx.rt.containerCache?.id?.trim() || null
  const profileVersion =
    ctx.rt.agentProfileCache?.bundleVersion?.trim() ||
    ctx.rt.containerCache?.version?.trim() ||
    null
  const streamProfile = ctx.getEffectiveCliStreamProfile()
  const traffic = ctx.getClientTrafficStats()

  return {
    runner: ctx.config.runner,
    profileRecipe,
    profileVersion,
    mcpToolCount: BRIDGE_MCP_TOOL_COUNT,
    maxConcurrency,
    activeJobs,
    queuedJobs,
    lastLatencyMs: ctx.rt.lastBridgeLatencyMs,
    lastError: getEffectiveExecutorError(ctx),
    meta: {
      pid: ctx.processPid,
      bridgeVersion: STORE_HEARTBEAT_BRIDGE_VERSION,
      mode: ctx.mode,
      agentId: ctx.config.agentId,
      frontdeskModel: ctx.rt.effectiveFrontdeskModel ?? null,
      workerModel: ctx.rt.effectiveWorkerModel ?? null,
      maxSpecialistsPerProject: ctx.getMaxConcurrentSpecialistsPerProject(),
      activeFrontdeskRuns: ctx.frontdeskActiveRuns.size,
      draining: ctx.rt.draining,
      sseSubscriptions: ctx.sseSubscriptions.size,
      warmFrontdeskSessions: ctx.warmFrontdeskPool.getWarmProjectIds().length,
      cliStreamTier: streamProfile.tier,
      edgeFilteredBytesSaved: ctx.rt.cumulativeEdgeFilteredBytesSaved,
      trafficBytesIn: traffic.bytesIn,
      trafficBytesOut: traffic.bytesOut,
      subagentRunsCount: ctx.rt.lastSubagentRunsCount,
    },
  }
}

export async function releaseIdleLeaseIfUnused(
  ctx: WatchDaemonContext,
  projectId: string,
  sandboxDir: string,
  options: { ignoreCurrentFrontdesk?: boolean; clearAffinity?: boolean } = {},
): Promise<void> {
  if (!options.ignoreCurrentFrontdesk && ctx.frontdeskActiveRuns.has(projectId)) return
  if (ctx.getProjectActiveWorkerCount(projectId) > 0) return
  if (
    !ctx.rt.stopping &&
    !ctx.rt.draining &&
    (await hasPendingDispatchFile(sandboxDir).catch(() => false))
  ) {
    return
  }

  ctx.heartbeats.stop(projectId)
  if (ctx.leaseManager.isLeaseFencedOut(projectId)) {
    ctx.heldLeaseProjectIds.delete(projectId)
    return
  }
  const wasHeld = ctx.heldLeaseProjectIds.has(projectId) || Boolean(ctx.leaseManager.getHeldLease(projectId))
  const known = ctx.knownProjects.get(projectId)
  const isOwnedByUs =
    wasHeld ||
    (known?.claimedBy === ctx.client.agentId &&
      (!known.preferredExecutorId || known.preferredExecutorId === ctx.executorId))
  if (!isOwnedByUs || typeof ctx.client.releaseProject !== 'function') return

  await ctx.leaseManager.releaseProjectLease(projectId, {
    clearAffinity: options.clearAffinity ?? false,
    silent: true,
  })
}

/**
 * Serialize state mutations per project so concurrent Lane 1 (Frontdesk) and Lane 2 (Worker)
 * updates never clobber each other's conversation IDs or cursors.
 */
export async function updateWatchStateAtomic(
  ctx: WatchDaemonContext,
  projectId: string,
  updater: (current: ProjectWatchState) => ProjectWatchState,
  fallbackBase?: ProjectWatchState,
  options?: WatchStateSaveOptions,
): Promise<ProjectWatchState> {
  const prev = ctx.stateMutexes.get(projectId) ?? Promise.resolve()
  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  const chained = prev.then(() => gate)
  ctx.stateMutexes.set(projectId, chained)

  const sandboxOpts = ctx.getSandboxOptions()
  await prev
  try {
    const existing =
      (await readWatchState(ctx.config.workDir, projectId, sandboxOpts)) ??
      fallbackBase ?? {
        version: 1,
        projectId,
        runner: ctx.config.runner,
        conversationId: null,
        frontdeskConversationId: null,
        workerConversationId: null,
        specialistConversations: {},
        lastHandledSeq: 0,
        initialized: false,
        lastRunAt: null,
        lastRunStatus: null,
        lastError: null,
        turnCount: 0,
        workerTurnCount: 0,
        lastWorkerRunAt: null,
        lastWorkerStatus: null,
        lastWorkerError: null,
        transcriptCursors: {},
      }
    const next = updater(existing)
    await writeWatchStateAtomic(ctx.config.workDir, next, sandboxOpts, options)
    return next
  } finally {
    release()
    if (ctx.stateMutexes.get(projectId) === chained) {
      ctx.stateMutexes.delete(projectId)
    }
  }
}

export async function ensureAgentProfileSynced(
  ctx: WatchDaemonContext,
): Promise<BridgeAgentProfileResponse | null> {
  if (ctx.rt.agentProfileAttempted) {
    return ctx.rt.agentProfileCache
  }
  ctx.rt.agentProfileAttempted = true
  try {
    const profile = await ctx.client.getAgentProfile()
    ctx.rt.agentProfileCache = profile
    if (!profile) return null

    const overrides = ctx.config.explicitOverrides
    if (
      !overrides?.isolationProfileId &&
      !ctx.config.isolationProfileId &&
      profile.isolationProfileId
    ) {
      ctx.rt.effectiveIsolationProfileId = profile.isolationProfileId
    }
    const frontdeskWasExplicit =
      overrides?.frontdeskModel ??
      (ctx.config.frontdeskModel !== undefined &&
        ctx.config.frontdeskModel !== DEFAULT_FRONTDESK_AGY_MODEL &&
        !isLegacyFrontdeskProfileModel(ctx.config.frontdeskModel, ctx.config.runner))
    if (
      !frontdeskWasExplicit &&
      profile.frontdeskModel &&
      !isLegacyFrontdeskProfileModel(profile.frontdeskModel, ctx.config.runner)
    ) {
      ctx.rt.effectiveFrontdeskModel = profile.frontdeskModel
    }
    const workerWasExplicit =
      overrides?.workerModel ??
      (ctx.config.workerModel !== undefined &&
        ctx.config.workerModel !== DEFAULT_WORKER_AGY_MODEL)
    if (!workerWasExplicit && profile.workerModel) {
      ctx.rt.effectiveWorkerModel = profile.workerModel
    }
    const maxSpecWasExplicit =
      overrides?.maxConcurrentSpecialists ??
      ctx.config.maxConcurrentSpecialistsPerProject !== undefined
    if (!maxSpecWasExplicit && profile.maxConcurrentSpecialists) {
      ctx.rt.effectiveMaxSpecialistsPerProject = Math.max(1, profile.maxConcurrentSpecialists)
    }

    const instructionsWasExplicit =
      overrides?.instructionsFile ?? Boolean(ctx.config.instructionsFile)
    if (!instructionsWasExplicit && (profile.instructionsMarkdown || profile.bundleRef)) {
      try {
        const verified = await fetchVerifiedBundleInstructions({
          bundleRef: profile.bundleRef,
          instructionsMarkdown: profile.instructionsMarkdown,
          checksum: profile.checksum,
          fetchImpl: ctx.fetchImpl,
          lookupFn: ctx.bundleLookupFn,
        })
        if (verified) {
          const safeProfileKey = sanitizeSegment(ctx.rt.effectiveIsolationProfileId || 'default')
          const targetPath = path.resolve(
            ctx.config.workDir,
            'profiles',
            safeProfileKey,
            'instructions.md',
          )
          await mkdir(path.dirname(targetPath), { recursive: true })
          const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}`
          await writeFile(tmpPath, verified.markdown, 'utf8')
          await renameWithRetry(tmpPath, targetPath)
          ctx.rt.profileInstructionsFile = targetPath
          ctx.rt.profileInstructionsText = verified.markdown
          ctx.log('INFO', 'agent_profile_bundle_synced', {
            isolationProfileId: ctx.rt.effectiveIsolationProfileId ?? 'default',
            source: verified.source,
            sha256: verified.sha256,
            bytes: Buffer.byteLength(verified.markdown, 'utf8'),
          })
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        ctx.log('WARN', 'agent_profile_bundle_rejected', {
          error: redactSecrets(msg, ctx.secretsToRedact).slice(0, 300),
        })
      }
    }

    ctx.log('INFO', 'agent_profile_loaded', {
      recipe: profile.recipe ?? 'none',
      executionMode: profile.executionMode ?? 'local_bridge',
      isolationProfileId: ctx.rt.effectiveIsolationProfileId ?? 'default',
      maxConcurrentSpecialists: ctx.rt.effectiveMaxSpecialistsPerProject,
    })
    ctx.storeHeartbeat?.notifyTransition('profile_loaded')
  } catch (err) {
    ctx.rt.agentProfileAttempted = false
    const msg = err instanceof Error ? err.message : String(err)
    ctx.log('WARN', 'agent_profile_fetch_failed', { error: msg })
  }
  return ctx.rt.agentProfileCache
}

export async function ensureCatalogLoaded(
  ctx: WatchDaemonContext,
): Promise<ContainerDefinition | null> {
  if (ctx.rt.containerCache || ctx.rt.catalogAttempted) {
    return ctx.rt.containerCache
  }
  ctx.rt.catalogAttempted = true
  try {
    const res = await ctx.client.getCatalog()
    ctx.rt.containerCache = res.container
    ctx.log('INFO', 'connected', {
      url: ctx.config.url,
      agentId: ctx.config.agentId,
      containerId: res.container.id,
      mode: ctx.mode,
      runner: ctx.config.runner,
      frontdeskModel:
        ctx.mode === 'dual'
          ? (ctx.config.frontdeskModel ??
            (ctx.config.runner === 'agy'
              ? DEFAULT_FRONTDESK_AGY_MODEL
              : ctx.config.model ?? 'default'))
          : 'n/a',
      workerModel:
        ctx.mode === 'dual'
          ? (ctx.config.workerModel ??
            ctx.config.model ??
            (ctx.config.runner === 'agy' ? DEFAULT_WORKER_AGY_MODEL : 'default'))
          : (ctx.config.model ?? 'default'),
      pollMs: ctx.config.pollIntervalMs,
      sse: ctx.config.useSse ?? true,
    })
    ctx.storeHeartbeat?.notifyTransition('catalog_loaded')
  } catch (err) {
    ctx.rt.catalogAttempted = false
    const msg = err instanceof Error ? err.message : String(err)
    ctx.log('WARN', 'catalog_fetch_failed', { error: msg })
  }
  await ensureRecipeSkillsSynced(ctx)
  return ctx.rt.containerCache
}

export async function ensureOwnedLeaseFresh(
  ctx: WatchDaemonContext,
  project: Project,
): Promise<void> {
  if (ctx.rt.stopping || ctx.rt.draining) return
  const isOwnedByUs =
    project.claimedBy === ctx.client.agentId &&
    (!project.preferredExecutorId || project.preferredExecutorId === ctx.executorId)
  if (!isOwnedByUs) return
  if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
    ctx.heartbeats.stop(project.id)
    ctx.heldLeaseProjectIds.delete(project.id)
    return
  }
  const sandboxDir = ctx.resolveProjectSandboxDir(project.id)
  const hasLocalActiveWork =
    ctx.frontdeskActiveRuns.has(project.id) ||
    ctx.getProjectActiveWorkerCount(project.id) > 0 ||
    (await hasPendingDispatchFile(sandboxDir).catch(() => false))
  if (ctx.rt.stopping || ctx.rt.draining) return
  if (!hasLocalActiveWork) {
    // Idle between turns: never hold an exclusive hard lease forever; release silently while
    // preserving soft executor affinity (`preferred_executor_id`) so failover works immediately.
    await releaseIdleLeaseIfUnused(ctx, project.id, sandboxDir, { clearAffinity: false })
    return
  }
  ctx.heldLeaseProjectIds.add(project.id)
  const existing = ctx.heartbeats.list().find((l) => l.projectId === project.id)
  if (existing) return

  try {
    await ctx.leaseManager.renewProjectLease(project.id, ctx.config.leaseTtlSeconds)
    const renewed = ctx.leaseManager.getHeldLease(project.id)
    if (renewed) {
      ctx.log('INFO', 'lease_refreshed', {
        projectId: project.id,
        leaseExpiresAt: renewed.leaseExpiresAt,
        leaseEpoch: renewed.leaseEpoch,
      })
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    ctx.log('WARN', 'lease_refresh_failed', { projectId: project.id, error: msg })
  }
}

export async function loadCustomInstructions(ctx: WatchDaemonContext): Promise<string | null> {
  const file = ctx.config.instructionsFile ?? ctx.rt.profileInstructionsFile
  if (!file) return ctx.rt.profileInstructionsText
  try {
    return await readFile(file, 'utf8')
  } catch (err) {
    if (!ctx.config.instructionsFile && ctx.rt.profileInstructionsText) {
      return ctx.rt.profileInstructionsText
    }
    const msg = err instanceof Error ? err.message : String(err)
    ctx.log('WARN', 'instructions_file_unreadable', { file, error: msg })
    return null
  }
}
