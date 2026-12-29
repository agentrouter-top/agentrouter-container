// Real-time project SSE streams, shared reverse Signal Bus (`platform.agent_reply` + mesh) & peer drain checks.
import {
  isProjectQuotaBlocked,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import { BridgeHttpError } from '../client.ts'
import { listBridgeImContacts } from '../client-im.ts'
import { redactSecrets } from '../edge-filter.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { listActiveDrainingProjects } from './drain.ts'
import { WATCH_MESH_TOPICS } from './mesh-inbox.ts'
import { processIncomingMeshSignal } from './mesh-runtime.ts'
import {
  PLATFORM_REPLY_TOPIC,
  enqueuePlatformReplyAtomic,
  parsePlatformReplySignalToInboxItem,
  platformReplyWantsIdleWakeup,
  readWatchPlatformReplyCursor,
  writeWatchPlatformReplyCursorAtomic,
} from './platform-reply-inbox.ts'
import {
  ensureProjectScopedSignalSse,
  pollScopedPlatformRepliesOnce,
  stopAllProjectScopedSignalSse,
  stopProjectScopedSignalSse,
  syncProjectScopedSignalSubscriptions,
  type ScopedSignalDispatchHooks,
} from './scoped-signal-sse.ts'
import { isLeaseExpired, readWatchState, sleep } from './state.ts'
import {
  MAX_SSE_RECONNECT_MS,
  TERMINAL_PROJECT_STATUSES,
  isActionableIntakeEvent,
} from './types.ts'

export const WATCH_REVERSE_SIGNAL_TOPICS: string[] = [PLATFORM_REPLY_TOPIC, ...WATCH_MESH_TOPICS]

const SCOPED_SIGNAL_HOOKS: ScopedSignalDispatchHooks = {
  topics: WATCH_REVERSE_SIGNAL_TOPICS,
  onPlatformReply: (ctx, sig, opts) => handleIncomingPlatformReplySignal(ctx, sig, opts),
  onMeshSignal: (ctx, sig, opts) => handleIncomingMeshSignal(ctx, sig, opts),
}

export function ensureSseSubscription(
  ctx: WatchDaemonContext,
  project: Project,
  initialCursor: number,
): void {
  if (!ctx.rt.sseEnabled || ctx.rt.stopping || ctx.rt.draining) return
  if (ctx.sseSubscriptions.has(project.id)) return

  const controller = new AbortController()
  const promise = runSseSubscriptionLoop(ctx, project.id, initialCursor, controller).finally(() => {
    const entry = ctx.sseSubscriptions.get(project.id)
    if (entry?.controller === controller) {
      ctx.sseSubscriptions.delete(project.id)
    }
  })
  ctx.sseSubscriptions.set(project.id, { controller, promise })
  if (ctx.rt.platformReplyScopedMode) {
    ensureProjectScopedSignalSse(ctx, project.id, SCOPED_SIGNAL_HOOKS)
  }
}

export function stopSseSubscription(ctx: WatchDaemonContext, projectId: string): void {
  ctx.clearAffinityWakeup(projectId)
  stopProjectScopedSignalSse(ctx, projectId)
  const entry = ctx.sseSubscriptions.get(projectId)
  if (!entry) return
  ctx.sseSubscriptions.delete(projectId)
  entry.controller.abort()
}

export function stopAllSseSubscriptions(ctx: WatchDaemonContext): void {
  ctx.clearAllAffinityWakeups()
  stopPlatformReplySseSubscription(ctx)
  for (const [projectId, entry] of [...ctx.sseSubscriptions.entries()]) {
    ctx.sseSubscriptions.delete(projectId)
    entry.controller.abort()
  }
}

export async function ensurePlatformReplyCursorLoaded(ctx: WatchDaemonContext): Promise<void> {
  if (ctx.rt.platformReplyCursorInitialized) return
  const saved = await readWatchPlatformReplyCursor(ctx.config.workDir)
  if (saved !== null) {
    ctx.rt.platformReplyCursor = saved.lastSeq
    ctx.rt.platformReplyCursorInitialized = true
    return
  }

  let seedSeq = 0
  if (
    ctx.config.smartStartupSeed &&
    !ctx.config.once &&
    typeof ctx.client.listSignals === 'function'
  ) {
    try {
      let cursor = 0
      for (let page = 0; page < 10; page += 1) {
        const res = await ctx.client.listSignals({
          afterSeq: cursor,
          topics: WATCH_REVERSE_SIGNAL_TOPICS,
          limit: 100,
        })
        if (res.lastSeq > seedSeq) {
          seedSeq = res.lastSeq
        }
        for (const sig of res.signals) {
          if (sig.seq > seedSeq) seedSeq = sig.seq
        }
        if (!res.hasMore || res.signals.length === 0) break
        cursor = seedSeq
      }
      await writeWatchPlatformReplyCursorAtomic(ctx.config.workDir, seedSeq)
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 403) {
        if (!ctx.rt.platformReplyScopedMode) {
          ctx.rt.platformReplyScopedMode = true
          ctx.log('INFO', 'platform_reply_sse_scoped_fallback', {
            reason: 'bridge_token_least_privilege',
            source: 'cursor_seed',
            activeProjects: ctx.sseSubscriptions.size,
          })
        }
      } else if (!(err instanceof BridgeHttpError && err.status === 404)) {
        const msg = err instanceof Error ? err.message : String(err)
        ctx.log('WARN', 'platform_reply_seed_failed', { error: msg.slice(0, 200) })
      }
    }
  }

  ctx.rt.platformReplyCursor = seedSeq
  ctx.rt.platformReplyCursorInitialized = true
}

export function ensurePlatformReplySseSubscription(ctx: WatchDaemonContext): void {
  if (!ctx.rt.sseEnabled || ctx.config.once || ctx.rt.stopping || ctx.rt.draining) return
  if (typeof ctx.client.streamSignals !== 'function') return
  if (ctx.rt.platformReplyScopedMode) {
    syncProjectScopedSignalSubscriptions(ctx, SCOPED_SIGNAL_HOOKS)
    return
  }
  if (ctx.rt.platformReplySseSubscription) return

  const controller = new AbortController()
  const promise = runPlatformReplySseLoop(ctx, controller).finally(() => {
    if (ctx.rt.platformReplySseSubscription?.controller === controller) {
      ctx.rt.platformReplySseSubscription = null
    }
  })
  ctx.rt.platformReplySseSubscription = { controller, promise }
}

export function stopPlatformReplySseSubscription(ctx: WatchDaemonContext): void {
  stopAllProjectScopedSignalSse(ctx)
  const entry = ctx.rt.platformReplySseSubscription
  if (!entry) return
  ctx.rt.platformReplySseSubscription = null
  entry.controller.abort()
}

async function runPlatformReplySseLoop(
  ctx: WatchDaemonContext,
  controller: AbortController,
): Promise<void> {
  await ensurePlatformReplyCursorLoaded(ctx)
  let backoffMs = ctx.sseBaseReconnectMs
  const signal = ctx.rt.stopController
    ? AbortSignal.any([ctx.rt.stopController.signal, controller.signal])
    : controller.signal

  ctx.log('INFO', 'platform_reply_sse_subscribe', { cursor: ctx.rt.platformReplyCursor })

  while (!signal.aborted && !ctx.rt.stopping && !ctx.rt.draining) {
    const connectedAt = Date.now()
    let serverRestartRetryMs: number | null = null
    try {
      await ctx.client.streamSignals({
        afterSeq: ctx.rt.platformReplyCursor,
        topics: WATCH_REVERSE_SIGNAL_TOPICS,
        signal,
        onSignal: async (sig) => {
          backoffMs = ctx.sseBaseReconnectMs
          if (sig.topic === PLATFORM_REPLY_TOPIC) {
            await handleIncomingPlatformReplySignal(ctx, sig)
          } else {
            await handleIncomingMeshSignal(ctx, sig)
          }
        },
        onServerRestarting: (info) => {
          serverRestartRetryMs =
            typeof info.retryMs === 'number' && info.retryMs > 0 ? info.retryMs : 300
          ctx.log('INFO', 'platform_reply_sse_server_restarting', {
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
      if (err instanceof BridgeHttpError && err.status === 403) {
        ctx.rt.platformReplyScopedMode = true
        ctx.log('INFO', 'platform_reply_sse_scoped_fallback', {
          reason: 'bridge_token_least_privilege',
          activeProjects: ctx.sseSubscriptions.size,
        })
        syncProjectScopedSignalSubscriptions(ctx, SCOPED_SIGNAL_HOOKS)
        break
      }
      if (err instanceof BridgeHttpError && err.status === 404) {
        ctx.log('WARN', 'platform_reply_sse_stop_fatal', {
          status: err.status,
          error: msg.slice(0, 200),
        })
        break
      }
      ctx.log('WARN', 'platform_reply_sse_reconnect', {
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

  ctx.log('INFO', 'platform_reply_sse_unsubscribe', { cursor: ctx.rt.platformReplyCursor })
}

export async function pollPlatformRepliesOnce(ctx: WatchDaemonContext): Promise<void> {
  if (ctx.rt.stopping || ctx.rt.draining) return
  if (typeof ctx.client.listSignals !== 'function') return
  await ensurePlatformReplyCursorLoaded(ctx)
  if (ctx.rt.platformReplyScopedMode) {
    await pollScopedPlatformRepliesOnce(ctx, SCOPED_SIGNAL_HOOKS)
    return
  }

  for (let page = 0; page < 10; page += 1) {
    let res
    try {
      res = await ctx.client.listSignals({
        afterSeq: ctx.rt.platformReplyCursor,
        topics: WATCH_REVERSE_SIGNAL_TOPICS,
        limit: 100,
      })
    } catch (err) {
      if (err instanceof BridgeHttpError && err.status === 403) {
        ctx.rt.platformReplyScopedMode = true
        await pollScopedPlatformRepliesOnce(ctx, SCOPED_SIGNAL_HOOKS)
        return
      }
      if (!(err instanceof BridgeHttpError && err.status === 404)) {
        const msg = redactSecrets(
          err instanceof Error ? err.message : String(err),
          ctx.secretsToRedact,
        )
        ctx.log('WARN', 'platform_reply_poll_failed', { error: msg.slice(0, 200) })
      }
      return
    }

    for (const sig of res.signals) {
      if (sig.topic === PLATFORM_REPLY_TOPIC) {
        await handleIncomingPlatformReplySignal(ctx, sig, { deferSchedule: true })
      } else {
        await handleIncomingMeshSignal(ctx, sig, { deferSchedule: true })
      }
    }
    if (!res.hasMore || res.signals.length === 0) {
      break
    }
  }
}

export async function advancePlatformReplyCursor(
  ctx: WatchDaemonContext,
  seq: number,
): Promise<void> {
  if (seq > ctx.rt.platformReplyCursor) {
    ctx.rt.platformReplyCursor = seq
    await writeWatchPlatformReplyCursorAtomic(ctx.config.workDir, ctx.rt.platformReplyCursor)
  }
}

export async function isProjectDrainingOnPeer(
  ctx: WatchDaemonContext,
  projectId: string,
): Promise<boolean> {
  const now = Date.now()
  if (!ctx.rt.peerDrainingCache || now - ctx.rt.peerDrainingCache.fetchedAt > 250) {
    const projectIds = await listActiveDrainingProjects(
      ctx.config.workDir,
      ctx.processPid,
      ctx.isProcessAliveFn,
      now,
    )
    ctx.rt.peerDrainingCache = { fetchedAt: now, projectIds }
  }
  return ctx.rt.peerDrainingCache.projectIds.has(projectId)
}

/**
 * Non-interrupting ingestion state machine for incoming `platform.agent_reply` signals.
 * Enqueues durably into `<sandboxDir>/.ar-platform-reply-inbox.json` (deduped by `reply_sig:<msgId>`),
 * enforces Watch-side `maxAutoHops <= 3` clamping, and NEVER aborts an active in-flight Frontdesk turn.
 */
export async function handleIncomingPlatformReplySignal(
  ctx: WatchDaemonContext,
  signal: PlatformSignal,
  options: { deferSchedule?: boolean } = {},
): Promise<{ status: string; dedupeKey?: string }> {
  if (ctx.rt.stopping || ctx.rt.draining) {
    return { status: 'stopping' }
  }

  if (
    signal.actorRole === 'agent' ||
    signal.actorRole === 'customer' ||
    signal.source === 'agent_mcp'
  ) {
    await advancePlatformReplyCursor(ctx, signal.seq)
    return { status: 'ignored_untrusted_actor' }
  }

  const parsed = parsePlatformReplySignalToInboxItem(signal, {
    secrets: ctx.secretsToRedact,
  })
  if (!parsed) {
    await advancePlatformReplyCursor(ctx, signal.seq)
    return { status: 'ignored' }
  }

  const { item } = parsed
  let project = ctx.knownProjects.get(item.projectId)
  if (!project && typeof ctx.client.getProject === 'function') {
    try {
      const fetched = await ctx.client.getProject(item.projectId)
      if (fetched?.project) {
        ctx.knownProjects.set(fetched.project.id, fetched.project)
        project = fetched.project
      }
    } catch {
      // Non-fatal: fall through to listProjects fallback
    }
  }
  if (!project && typeof ctx.client.listProjects === 'function') {
    try {
      const refreshed = await ctx.client.listProjects({ limit: 100 })
      for (const p of refreshed.projects) {
        ctx.knownProjects.set(p.id, p)
      }
      project = ctx.knownProjects.get(item.projectId)
    } catch {
      // Non-fatal: fall through to unknown project check
    }
  }

  if (!project) {
    await advancePlatformReplyCursor(ctx, signal.seq)
    return { status: 'ignored_unknown_project', dedupeKey: item.dedupeKey }
  }

  if (TERMINAL_PROJECT_STATUSES.has(project.status)) {
    await advancePlatformReplyCursor(ctx, signal.seq)
    return { status: 'ignored_terminal', dedupeKey: item.dedupeKey }
  }

  const nowMs = Date.now()
  const ownedByOther =
    project.claimedBy !== null &&
    (project.claimedBy !== ctx.client.agentId ||
      (Boolean(project.preferredExecutorId) && project.preferredExecutorId !== ctx.executorId)) &&
    !isLeaseExpired(project.leaseExpiresAt, nowMs)
  if (ownedByOther) {
    await advancePlatformReplyCursor(ctx, signal.seq)
    return { status: 'ignored_other_agent', dedupeKey: item.dedupeKey }
  }

  if (parsed.hopClamped) {
    ctx.log('WARN', 'platform_reply_hop_clamped', {
      projectId: item.projectId,
      signalId: item.signalId,
      threadId: item.threadId,
      hopCount: parsed.rawHopCount,
      maxAutoHops: item.deliveryPolicy.maxAutoHops,
    })
  }

  const sandboxDir = ctx.resolveProjectSandboxDir(item.projectId)
  const enqueueRes = await enqueuePlatformReplyAtomic(sandboxDir, item)

  // Persist daemon cursor ONLY after durable per-project inbox write completes
  await advancePlatformReplyCursor(ctx, signal.seq)

  if (!enqueueRes.enqueued) {
    ctx.log('INFO', 'platform_reply_duplicate_skipped', {
      projectId: item.projectId,
      signalId: item.signalId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'duplicate', dedupeKey: item.dedupeKey }
  }

  const wantsIdleWakeup = platformReplyWantsIdleWakeup(item)
  if (!wantsIdleWakeup) {
    ctx.log('INFO', 'platform_reply_deferred_next_turn', {
      projectId: item.projectId,
      signalId: item.signalId,
      threadId: item.threadId,
      notifyCustomer: item.deliveryPolicy.notifyCustomer,
      expectAgentReply: item.deliveryPolicy.expectAgentReply,
    })
    return { status: 'enqueued_deferred', dedupeKey: item.dedupeKey }
  }

  if (project.deliveryReleaseMode === 'manual_release' || isProjectQuotaBlocked(project)) {
    ctx.log('INFO', 'platform_reply_wakeup_deferred', {
      projectId: item.projectId,
      signalId: item.signalId,
      reason:
        project.deliveryReleaseMode === 'manual_release' ? 'manual_release' : 'quota_blocked',
    })
    return { status: 'enqueued_deferred', dedupeKey: item.dedupeKey }
  }

  if (options.deferSchedule) {
    return { status: 'enqueued_wakeup', dedupeKey: item.dedupeKey }
  }

  if (ctx.rt.stopping || ctx.rt.draining) {
    return { status: 'stopping', dedupeKey: item.dedupeKey }
  }

  if (await isProjectDrainingOnPeer(ctx, item.projectId)) {
    ctx.log('INFO', 'platform_reply_deferred_draining_peer', {
      projectId: item.projectId,
      signalId: item.signalId,
      threadId: item.threadId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'deferred_draining_peer', dedupeKey: item.dedupeKey }
  }

  if (
    ctx.frontdeskActiveRuns.has(item.projectId) ||
    ctx.frontdeskEvaluating.has(item.projectId)
  ) {
    ctx.frontdeskPendingRecheck.add(item.projectId)
    ctx.log('INFO', 'platform_reply_queued_busy', {
      projectId: item.projectId,
      signalId: item.signalId,
      threadId: item.threadId,
      dedupeKey: item.dedupeKey,
    })
    return { status: 'queued_busy', dedupeKey: item.dedupeKey }
  }

  ctx.log('INFO', 'platform_reply_wakeup_scheduled', {
    projectId: item.projectId,
    signalId: item.signalId,
    threadId: item.threadId,
    notifyCustomer: item.deliveryPolicy.notifyCustomer,
    expectAgentReply: item.deliveryPolicy.expectAgentReply,
  })
  void ctx.triggerSseWakeup(item.projectId)
  return { status: 'wakeup_scheduled', dedupeKey: item.dedupeKey }
}

/**
 * Non-interrupting ingestion state machine for AgentEvents mesh & external-ingest signals.
 * Persists durably into `<sandboxDir>/.ar-mesh-inbox.json`, honors `passive_index` (0 tokens)
 * and PR #94 `reserve_only` quota deferral (`deferred_quota`), and NEVER aborts an active turn.
 */
export async function handleIncomingMeshSignal(
  ctx: WatchDaemonContext,
  signal: PlatformSignal,
  options: { deferSchedule?: boolean } = {},
): Promise<{ status: string; dedupeKey?: string }> {
  return processIncomingMeshSignal(
    {
      stopping: ctx.rt.stopping,
      draining: ctx.rt.draining,
      agentId: ctx.client.agentId,
      executorId: ctx.executorId,
      workDir: ctx.config.workDir,
      secretsToRedact: ctx.secretsToRedact,
      maxConcurrentFrontdesk: ctx.getMaxConcurrentFrontdesk(),
      frontdeskActiveRuns: ctx.frontdeskActiveRuns,
      frontdeskEvaluating: ctx.frontdeskEvaluating,
      frontdeskPendingRecheck: ctx.frontdeskPendingRecheck,
      knownProjects: ctx.knownProjects,
      client: ctx.client,
      log: (level, event, fields) => ctx.log(level, event, fields),
      resolveProjectSandboxDir: (projectId) => ctx.resolveProjectSandboxDir(projectId),
      advancePlatformReplyCursor: (seq) => advancePlatformReplyCursor(ctx, seq),
      isProjectDrainingOnPeer: (projectId) => isProjectDrainingOnPeer(ctx, projectId),
      scheduleWakeup: (projectId) => {
        void ctx.triggerSseWakeup(projectId)
      },
      isTerminalProjectStatus: (status) => TERMINAL_PROJECT_STATUSES.has(status),
      isLeaseExpired: (leaseExpiresAt, nowMs) => isLeaseExpired(leaseExpiresAt, nowMs),
      isContactMuted: async (projectId, senderUri) => {
        try {
          const res = await listBridgeImContacts(ctx.client, projectId, {
            contactUri: senderUri,
            includeBlocked: true,
            limit: 1,
          })
          return Boolean(res.contacts[0]?.muted || res.contacts[0]?.blocked)
        } catch {
          return false
        }
      },
    },
    signal,
    options,
  )
}

async function runSseSubscriptionLoop(
  ctx: WatchDaemonContext,
  projectId: string,
  initialCursor: number,
  controller: AbortController,
): Promise<void> {
  let cursor = Math.max(0, initialCursor)
  let backoffMs = ctx.sseBaseReconnectMs
  const signal = ctx.rt.stopController
    ? AbortSignal.any([ctx.rt.stopController.signal, controller.signal])
    : controller.signal

  ctx.log('INFO', 'sse_subscribe', { projectId, cursor })

  while (!signal.aborted && !ctx.rt.stopping && !ctx.rt.draining) {
    const connectedAt = Date.now()
    try {
      await ctx.client.streamEvents(projectId, {
        afterSeq: cursor,
        signal,
        onEvent: (evt) => {
          if (evt.seq > cursor) {
            cursor = evt.seq
          }
          backoffMs = ctx.sseBaseReconnectMs
          const cached = ctx.knownProjects.get(projectId)
          if (cached && evt.seq > cached.lastEventSeq) {
            cached.lastEventSeq = evt.seq
          }
          if (isActionableIntakeEvent(evt) && !ctx.rt.stopping && !ctx.rt.draining) {
            ctx.log('INFO', 'sse_customer_event', {
              projectId,
              seq: evt.seq,
              actorRole: evt.actor.role,
              kind: evt.payload.kind,
            })
            void ctx.triggerSseWakeup(projectId)
          }
        },
      })
    } catch (err) {
      if (signal.aborted || ctx.rt.stopping || ctx.rt.draining) break
      const msg = redactSecrets(
        err instanceof Error ? err.message : String(err),
        ctx.secretsToRedact,
      )
      if (err instanceof BridgeHttpError && (err.status === 404 || err.status === 403)) {
        ctx.log('WARN', 'sse_stop_fatal', {
          projectId,
          status: err.status,
          error: msg.slice(0, 200),
        })
        break
      }
      ctx.log('WARN', 'sse_reconnect', {
        projectId,
        backoffMs,
        error: msg.slice(0, 200),
      })
    }

    if (signal.aborted || ctx.rt.stopping || ctx.rt.draining) break

    if (Date.now() - connectedAt > 5_000) {
      backoffMs = ctx.sseBaseReconnectMs
    }
    await sleep(backoffMs, signal)
    backoffMs = Math.min(MAX_SSE_RECONNECT_MS, backoffMs * 2)

    // Refresh cursor from durable disk state before reconnecting so we never miss or replay events
    const state = await readWatchState(ctx.config.workDir, projectId, ctx.getSandboxOptions())
    if (state && state.lastHandledSeq > cursor) {
      cursor = state.lastHandledSeq
    }
  }

  ctx.log('INFO', 'sse_unsubscribe', { projectId })
}
