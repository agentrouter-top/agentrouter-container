// Per-project scoped reverse Signal Bus (`platform.agent_reply` + mesh) SSE & poll fallback
// for least-privilege `BRIDGE_TOKEN` Watch daemons (preserves #184 container-wide 403 isolation).
import type { PlatformSignal, Project } from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { redactSecrets } from '../edge-filter.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { PLATFORM_REPLY_TOPIC } from './platform-reply-inbox.ts'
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
  if (ctx.rt.projectSignalSseSubscriptions.has(projectId)) return
  if (typeof ctx.client.streamSignals !== 'function') return

  const controller = new AbortController()
  const promise = runProjectScopedSignalSseLoop(ctx, projectId, controller, hooks).finally(() => {
    const entry = ctx.rt.projectSignalSseSubscriptions.get(projectId)
    if (entry?.controller === controller) {
      ctx.rt.projectSignalSseSubscriptions.delete(projectId)
    }
  })
  ctx.rt.projectSignalSseSubscriptions.set(projectId, { controller, promise })
}

export function stopProjectScopedSignalSse(ctx: WatchDaemonContext, projectId: string): void {
  const entry = ctx.rt.projectSignalSseSubscriptions.get(projectId)
  if (!entry) return
  ctx.rt.projectSignalSseSubscriptions.delete(projectId)
  entry.controller.abort()
}

export function stopAllProjectScopedSignalSse(ctx: WatchDaemonContext): void {
  for (const [projectId, entry] of [...ctx.rt.projectSignalSseSubscriptions.entries()]) {
    ctx.rt.projectSignalSseSubscriptions.delete(projectId)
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
  for (const subscribedId of [...ctx.rt.projectSignalSseSubscriptions.keys()]) {
    if (!activeIds.has(subscribedId)) {
      stopProjectScopedSignalSse(ctx, subscribedId)
    }
  }
}

async function seedScopedProjectCursor(
  ctx: WatchDaemonContext,
  projectId: string,
  topics: string[],
): Promise<number> {
  let cursor = ctx.rt.platformReplyCursor
  if (
    cursor > 0 ||
    !ctx.config.smartStartupSeed ||
    ctx.config.once ||
    typeof ctx.client.listSignals !== 'function'
  ) {
    return cursor
  }
  try {
    let pageCursor = 0
    for (let page = 0; page < 5; page += 1) {
      const res = await ctx.client.listSignals({
        projectId,
        afterSeq: pageCursor,
        topics,
        limit: 100,
      })
      if (res.lastSeq > cursor) cursor = res.lastSeq
      for (const sig of res.signals) {
        if (sig.seq > cursor) cursor = sig.seq
      }
      if (!res.hasMore || res.signals.length === 0) break
      pageCursor = cursor
    }
  } catch {
    // Non-fatal: fall back to current daemon cursor
  }
  return cursor
}

async function runProjectScopedSignalSseLoop(
  ctx: WatchDaemonContext,
  projectId: string,
  controller: AbortController,
  hooks: ScopedSignalDispatchHooks,
): Promise<void> {
  let cursor = await seedScopedProjectCursor(ctx, projectId, hooks.topics)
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
          if (sig.seq > cursor) cursor = sig.seq
          backoffMs = ctx.sseBaseReconnectMs
          if (sig.topic === PLATFORM_REPLY_TOPIC) {
            await hooks.onPlatformReply(ctx, sig)
          } else {
            await hooks.onMeshSignal(ctx, sig)
          }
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

  const sweepStartCursor = ctx.rt.platformReplyCursor
  const nowMs = Date.now()
  for (const project of ctx.knownProjects.values()) {
    if (ctx.rt.stopping || ctx.rt.draining) return
    if (!isProjectEligibleForScopedSignals(ctx, project, nowMs)) continue

    let pageCursor = sweepStartCursor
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
        if (sig.seq > pageCursor) pageCursor = sig.seq
        if (sig.topic === PLATFORM_REPLY_TOPIC) {
          await hooks.onPlatformReply(ctx, sig, { deferSchedule: true })
        } else {
          await hooks.onMeshSignal(ctx, sig, { deferSchedule: true })
        }
      }
      if (!res.hasMore || res.signals.length === 0) break
    }
  }
}
