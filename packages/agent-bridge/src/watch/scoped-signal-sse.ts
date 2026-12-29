// Per-project scoped reverse Signal Bus (`platform.agent_reply` + mesh) SSE & poll fallback
// for least-privilege `BRIDGE_TOKEN` Watch daemons (preserves #184 container-wide 403 isolation).
// Tracks independent per-project cursors hydrated from durable inbox state and advances strictly
// AFTER durable persistence resolves so sibling projects or transient faults never drop signals.
import type { PlatformSignal, Project } from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { redactSecrets } from '../edge-filter.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { readMeshInbox } from './mesh-inbox.ts'
import { PLATFORM_REPLY_TOPIC, readPlatformReplyInbox } from './platform-reply-inbox.ts'
import { isLeaseExpired, sleep } from './state.ts'
import { MAX_SSE_RECONNECT_MS, TERMINAL_PROJECT_STATUSES } from './types.ts'

export interface ScopedSignalDispatchHooks {
  readonly topics: string[]
  readonly onPlatformReply: (
    ctx: WatchDaemonContext,
    signal: PlatformSignal,
    options?: { deferSchedule?: boolean },
  ) => Promise<unknown>
  readonly onMeshSignal: (
    ctx: WatchDaemonContext,
    signal: PlatformSignal,
    options?: { deferSchedule?: boolean },
  ) => Promise<unknown>
}

function getScopedSseMap(ctx: WatchDaemonContext) {
  if (!ctx.rt.projectSignalSseSubscriptions) {
    ctx.rt.projectSignalSseSubscriptions = new Map()
  }
  return ctx.rt.projectSignalSseSubscriptions
}

function getProjectCursorMap(ctx: WatchDaemonContext): Map<string, number> {
  if (!ctx.rt.projectSignalCursors) {
    ctx.rt.projectSignalCursors = new Map()
  }
  return ctx.rt.projectSignalCursors
}

function advanceProjectSignalCursor(ctx: WatchDaemonContext, projectId: string, seq: number): number {
  const map = getProjectCursorMap(ctx)
  const prev = map.get(projectId) ?? 0
  const next = seq > prev ? seq : prev
  map.set(projectId, next)
  return next
}

export function isProjectEligibleForScopedSignals(
  ctx: WatchDaemonContext,
  project: Project,
  nowMs = Date.now(),
): boolean {
  if (TERMINAL_PROJECT_STATUSES.has(project.status)) return false
  const ownedByOther =
    project.claimedBy !== null &&
    (project.claimedBy !== ctx.client.agentId ||
      (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== ctx.executorId)) &&
    !isLeaseExpired(project.leaseExpiresAt, nowMs)
  return !ownedByOther
}

export async function resolveProjectSignalCursor(
  ctx: WatchDaemonContext,
  projectId: string,
  topics: string[],
): Promise<number> {
  const cursorMap = getProjectCursorMap(ctx)
  const existing = cursorMap.get(projectId)
  if (existing !== undefined) return existing

  let hydratedSeq = 0
  let hasPriorInbox = false
  try {
    const sandboxDir = ctx.resolveProjectSandboxDir(projectId)
    const [replyInbox, meshInbox] = await Promise.all([
      readPlatformReplyInbox(sandboxDir, projectId),
      readMeshInbox(sandboxDir, projectId),
    ])
    hydratedSeq = Math.max(replyInbox.lastSignalSeq, meshInbox.lastSignalSeq)
    hasPriorInbox =
      hydratedSeq > 0 ||
      replyInbox.pending.length > 0 ||
      replyInbox.processedKeys.length > 0 ||
      meshInbox.pending.length > 0 ||
      meshInbox.processedKeys.length > 0
  } catch {
    // Non-fatal: fall through to fresh cursor 0
  }

  if (hasPriorInbox) {
    cursorMap.set(projectId, hydratedSeq)
    return hydratedSeq
  }

  // Only smart-seed historical signals on initial boot for projects created BEFORE daemon boot,
  // never skipping early signals for brand-new post-boot projects!
  const project = ctx.knownProjects.get(projectId)
  const createdAtMs = project?.createdAt ? Date.parse(project.createdAt) : Number.NaN
  const existedBeforeBoot = !Number.isFinite(createdAtMs) || createdAtMs < ctx.rt.startedAtMs
  if (
    ctx.config.smartStartupSeed &&
    !ctx.config.once &&
    existedBeforeBoot &&
    typeof ctx.client.listSignals === 'function'
  ) {
    let seededSeq = 0
    try {
      let pageCursor = 0
      for (let page = 0; page < 5; page += 1) {
        const res = await ctx.client.listSignals({
          projectId,
          afterSeq: pageCursor,
          topics,
          limit: 100,
        })
        if (res.lastSeq > seededSeq) seededSeq = res.lastSeq
        for (const sig of res.signals) {
          if (sig.seq > seededSeq) seededSeq = sig.seq
        }
        if (!res.hasMore || res.signals.length === 0) break
        pageCursor = seededSeq
      }
      cursorMap.set(projectId, seededSeq)
      return seededSeq
    } catch {
      // Transient seed failure: do NOT poison cursorMap so next reconnect retries cleanly
      return 0
    }
  }

  cursorMap.set(projectId, 0)
  return 0
}

export function ensureProjectScopedSignalSse(
  ctx: WatchDaemonContext,
  projectId: string,
  hooks: ScopedSignalDispatchHooks,
): void {
  if (
    !ctx.rt.sseEnabled ||
    !ctx.rt.platformReplyScopedMode ||
    ctx.config.once ||
    ctx.rt.stopping ||
    ctx.rt.draining
  ) {
    return
  }
  const map = getScopedSseMap(ctx)
  if (map.has(projectId)) return
  if (typeof ctx.client.streamSignals !== 'function') return

  const controller = new AbortController()
  const promise = runProjectScopedSignalSseLoop(ctx, projectId, controller, hooks).finally(() => {
    const entry = ctx.rt.projectSignalSseSubscriptions?.get(projectId)
    if (entry?.controller === controller) {
      ctx.rt.projectSignalSseSubscriptions.delete(projectId)
    }
  })
  map.set(projectId, { controller, promise })
}

export function stopProjectScopedSignalSse(ctx: WatchDaemonContext, projectId: string): void {
  const map = ctx.rt?.projectSignalSseSubscriptions
  const entry = map?.get(projectId)
  if (!entry) return
  map!.delete(projectId)
  entry.controller.abort()
}

export function stopAllProjectScopedSignalSse(ctx: WatchDaemonContext): void {
  const map = ctx.rt?.projectSignalSseSubscriptions
  if (!map) return
  for (const [projectId, entry] of [...map.entries()]) {
    map.delete(projectId)
    entry.controller.abort()
  }
}

export function syncProjectScopedSignalSubscriptions(
  ctx: WatchDaemonContext,
  hooks: ScopedSignalDispatchHooks,
): void {
  if (!ctx.rt.sseEnabled || !ctx.rt.platformReplyScopedMode || ctx.config.once) return
  if (ctx.rt.stopping || ctx.rt.draining) {
    stopAllProjectScopedSignalSse(ctx)
    return
  }
  const activeIds = new Set(ctx.sseSubscriptions.keys())
  for (const projectId of activeIds) {
    ensureProjectScopedSignalSse(ctx, projectId, hooks)
  }
  const map = ctx.rt.projectSignalSseSubscriptions
  if (map) {
    for (const subscribedId of [...map.keys()]) {
      if (!activeIds.has(subscribedId)) {
        stopProjectScopedSignalSse(ctx, subscribedId)
      }
    }
  }
}

async function runProjectScopedSignalSseLoop(
  ctx: WatchDaemonContext,
  projectId: string,
  controller: AbortController,
  hooks: ScopedSignalDispatchHooks,
): Promise<void> {
  let cursor = await resolveProjectSignalCursor(ctx, projectId, hooks.topics)
  let backoffMs = ctx.sseBaseReconnectMs
  const signal = ctx.rt.stopController
    ? AbortSignal.any([ctx.rt.stopController.signal, controller.signal])
    : controller.signal

  ctx.log('INFO', 'platform_reply_sse_project_subscribe', { projectId, cursor })

  while (!signal.aborted && !ctx.rt.stopping && !ctx.rt.draining) {
    const connectedAt = Date.now()
    let serverRestartRetryMs: number | null = null
    try {
      await ctx.client.streamSignals({
        projectId,
        afterSeq: cursor,
        topics: hooks.topics,
        signal,
        onSignal: async (sig) => {
          if (sig.topic === PLATFORM_REPLY_TOPIC) {
            await hooks.onPlatformReply(ctx, sig)
          } else {
            await hooks.onMeshSignal(ctx, sig)
          }
          // Advance per-project cursor STRICTLY AFTER durable persistence resolves
          cursor = advanceProjectSignalCursor(ctx, projectId, sig.seq)
          backoffMs = ctx.sseBaseReconnectMs
        },
        onServerRestarting: (info) => {
          serverRestartRetryMs =
            typeof info.retryMs === 'number' && info.retryMs > 0 ? info.retryMs : 300
          ctx.log('INFO', 'platform_reply_sse_server_restarting', {
            projectId,
            reason: info.reason,
            retryMs: serverRestartRetryMs,
          })
        },
      })
    } catch (err) {
      if (signal.aborted || ctx.rt.stopping || ctx.rt.draining) break
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        ctx.secretsToRedact,
      )
      if (err instanceof BridgeHttpError && (err.status === 404 || err.status === 403)) {
        ctx.log('WARN', 'platform_reply_sse_project_stop_fatal', {
          projectId,
          status: err.status,
          error: msg.slice(0, 200),
        })
        break
      }
      ctx.log('WARN', 'platform_reply_sse_project_reconnect', {
        projectId,
        backoffMs,
        error: msg.slice(0, 200),
      })
    }

    if (signal.aborted || ctx.rt.stopping || ctx.rt.draining) break
    if (Date.now() - connectedAt > 5_000) {
      backoffMs = ctx.sseBaseReconnectMs
    }
    if (serverRestartRetryMs !== null) {
      await sleep(serverRestartRetryMs, signal)
    } else {
      await sleep(backoffMs, signal)
      backoffMs = Math.min(MAX_SSE_RECONNECT_MS, backoffMs * 2)
    }
  }

  ctx.log('INFO', 'platform_reply_sse_project_unsubscribe', { projectId, cursor })
}

export async function pollScopedPlatformRepliesOnce(
  ctx: WatchDaemonContext,
  hooks: ScopedSignalDispatchHooks,
): Promise<void> {
  if (ctx.rt.stopping || ctx.rt.draining) return
  if (typeof ctx.client.listSignals !== 'function') return

  const nowMs = Date.now()
  for (const project of ctx.knownProjects.values()) {
    if (ctx.rt.stopping || ctx.rt.draining) return
    if (!isProjectEligibleForScopedSignals(ctx, project, nowMs)) continue

    let pageCursor = await resolveProjectSignalCursor(ctx, project.id, hooks.topics)
    for (let page = 0; page < 5; page += 1) {
      let res
      try {
        res = await ctx.client.listSignals({
          projectId: project.id,
          afterSeq: pageCursor,
          topics: hooks.topics,
          limit: 100,
        })
      } catch (err) {
        if (!(err instanceof BridgeHttpError && (err.status === 404 || err.status === 403))) {
          const msg = redactSecrets(
            err instanceof Error ? err.message : String(err),
            ctx.secretsToRedact,
          )
          ctx.log('WARN', 'platform_reply_poll_failed', {
            projectId: project.id,
            error: msg.slice(0, 200),
          })
        }
        break
      }

      for (const sig of res.signals) {
        if (sig.topic === PLATFORM_REPLY_TOPIC) {
          await hooks.onPlatformReply(ctx, sig, { deferSchedule: true })
        } else {
          await hooks.onMeshSignal(ctx, sig, { deferSchedule: true })
        }
        // Advance per-project cursor STRICTLY AFTER durable persistence resolves
        pageCursor = advanceProjectSignalCursor(ctx, project.id, sig.seq)
      }
      if (!res.hasMore || res.signals.length === 0) break
    }
  }
}
