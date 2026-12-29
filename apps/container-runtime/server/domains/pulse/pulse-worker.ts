// `AgentPulse` v1.0 Single-Active Worker + Event-Triggered `PulseCueRouter`:
// - Atomic `FOR UPDATE SKIP LOCKED` due-pulse execution + bounded stale-lock reclaim + clean `SIGTERM` drain
// - Per-pulse error isolation (immediate unlock + reservation rollback) & secret-safe stderr logging
// - Subscribes to `store.eventsBus` (`agent_pulse_cue` & `platform_signal`) with hard anti-recursion guard
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  AGENT_PULSE_SYSTEM_FROM_URI,
  AGENT_PULSE_TOPIC,
  type OperatorAuditEntry,
  type OperatorPulseGateDecision,
  type PlatformSignal,
  type Project,
} from '@agentrouter-top/container-protocol'
import type { OperatorPrincipal } from '../../auth.ts'
import type { RuntimeConfig } from '../../config.ts'
import type { ContainerStore } from '../../store.ts'
import { loadAgentPulseConfig, type AgentPulseConfig } from './pulse-config.ts'
import {
  enqueueScheduledPackPulses,
  resolveActiveCalendarFeed,
  resolveActivePulsePacks,
} from './pulse-packs.ts'
import { executeOperatorTriggerPulse } from './pulse-policy.ts'
import { emitAgentPulseMeshSignal } from './pulse-repo.ts'
import { ensureAgentPulseSchema } from './pulse-schema.ts'
import { handlePulseCueEvent, type AgentPulseCueEvent } from './worker/cue-handler.ts'
import {
  MAX_SKIP_DRAIN_ROUNDS,
  SCHEDULED_EVAL_COOLDOWN_MS,
  STALE_LOCK_RECLAIM_LIMIT,
  claimDuePulses,
  createSubjectLock,
  reclaimStalePulseLocks,
  resolveMostRecentActiveProjectId,
  sanitizePulseWorkerError,
  type AgentPulseWorkerStatus,
  type AgentPulseWorkerTickResult,
} from './worker/pulse-claim-and-reclaim.ts'
import { drainDuePulseBatches, type PulseEmitSignalFn } from './worker/pulse-executor.ts'

export { STALE_LOCK_RECLAIM_LIMIT, reclaimStalePulseLocks, sanitizePulseWorkerError }
export type { AgentPulseCueEvent, AgentPulseWorkerStatus, AgentPulseWorkerTickResult }

export interface AgentPulseWorker {
  readonly pulseConfig: AgentPulseConfig
  getStatus: () => AgentPulseWorkerStatus
  nudge: () => void
  runOnce: (nowOverride?: Date) => Promise<AgentPulseWorkerTickResult>
  handleCueEvent: (event: AgentPulseCueEvent, nowOverride?: Date) => Promise<{ matchedRules: number }>
  triggerOperatorPulse: (params: {
    principal: OperatorPrincipal
    rawBody: unknown
    containerId: string
    now?: Date
  }) => Promise<{
    dryRun: boolean
    deduplicated: boolean
    gateDecision: OperatorPulseGateDecision
    signalId: string | null
    auditEntry: OperatorAuditEntry | null
  }>
  stop: () => Promise<void>
}

export function startAgentPulseWorker(options: {
  pool: Pool
  store: ContainerStore
  config: RuntimeConfig
  env?: Record<string, string | undefined>
  pulseConfig?: AgentPulseConfig
  now?: () => Date
  emitSignalImpl?: PulseEmitSignalFn
}): AgentPulseWorker {
  const { pool, store, config } = options
  const pulseConfig = options.pulseConfig ?? loadAgentPulseConfig(options.env ?? process.env)
  const nowFn = options.now ?? (() => new Date())
  const activePacks = resolveActivePulsePacks(config.container, pulseConfig)
  const calendarFeed = resolveActiveCalendarFeed(pulseConfig)
  const workerId = `apw_${process.pid}_${randomUUID().slice(0, 8)}`
  const autoNudge = pulseConfig.pollIntervalMs > 0
  const withSubjectLock = createSubjectLock()

  let stopped = false, tickRunning = false, nudgePending = false
  let lastTickAt: string | null = null
  let lastScheduledEvalMs = 0
  let inFlightTick: Promise<AgentPulseWorkerTickResult> | null = null
  const activeCuePromises = new Set<Promise<unknown>>()
  const pendingCueQueue: AgentPulseCueEvent[] = []

  const loadProjectSnapshotSafe = async (projectId: string | null): Promise<Project | null> => {
    if (!projectId) return null
    try { return await store.getProjectOrThrow(projectId) } catch { return null }
  }

  const emitPulseMeshSignal: PulseEmitSignalFn =
    options.emitSignalImpl ??
    ((params) =>
      emitAgentPulseMeshSignal({
        ...params, pool, eventsBus: store.eventsBus,
        sameTenantPolicy: config.meshSameTenantPolicy, pairRateLimitPerMin: config.meshRateLimitPairPerMin,
      }))

  const executorDeps = { pool, pulseConfig, withSubjectLock, loadProjectSnapshotSafe, emitPulseMeshSignal }
  const cueDeps = { ...executorDeps, activePacks, nowFn, isStopped: () => stopped }
  const handleCueEvent = (event: AgentPulseCueEvent, nowOverride?: Date) =>
    handlePulseCueEvent(cueDeps, event, nowOverride)

  async function runOnce(nowOverride?: Date): Promise<AgentPulseWorkerTickResult> {
    if (stopped) {
      return { reclaimedStale: 0, claimedPulses: 0, emittedPulses: 0, deferredPulses: 0, skippedPulses: 0, scheduledEnqueued: 0 }
    }
    if (tickRunning && inFlightTick) { nudgePending = true; return inFlightTick }
    tickRunning = true
    const promise = (async (): Promise<AgentPulseWorkerTickResult> => {
      try {
        const now = nowOverride ?? nowFn()
        lastTickAt = now.toISOString()
        await ensureAgentPulseSchema(pool)
        while (pendingCueQueue.length > 0 && !stopped) {
          await handleCueEvent(pendingCueQueue.shift()!, now).catch(() => {})
        }
        const reclaimedStale = await reclaimStalePulseLocks(pool, now)
        if (!pulseConfig.enabled) {
          return { reclaimedStale, claimedPulses: 0, emittedPulses: 0, deferredPulses: 0, skippedPulses: 0, scheduledEnqueued: 0 }
        }
        let scheduledEnqueued = 0
        if (now.getTime() - lastScheduledEvalMs >= SCHEDULED_EVAL_COOLDOWN_MS) {
          lastScheduledEvalMs = now.getTime()
          scheduledEnqueued = await enqueueScheduledPackPulses({
            pool, activePacks, calendarFeed, pulseConfig,
            resolveMostRecentActiveProjectId: (s) => resolveMostRecentActiveProjectId(pool, s),
            now,
          })
        }
        const batch = await drainDuePulseBatches(executorDeps, {
          workerId, now, batchLimit: pulseConfig.batchLimit, maxRounds: MAX_SKIP_DRAIN_ROUNDS,
          isStopped: () => stopped,
          claimDue: (wid, ts, lim) => claimDuePulses(pool, wid, ts, lim),
          sanitizeError: sanitizePulseWorkerError,
        })
        return { reclaimedStale, ...batch, scheduledEnqueued }
      } finally {
        tickRunning = false
        inFlightTick = null
        if (nudgePending && autoNudge && !stopped) {
          nudgePending = false
          queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
        }
      }
    })()
    inFlightTick = promise
    return promise
  }

  const dispatchIncomingCue = (evt: AgentPulseCueEvent) => {
    if (stopped) return
    if (!autoNudge) { if (pendingCueQueue.length < 500) pendingCueQueue.push(evt); return }
    const p = handleCueEvent(evt).catch(() => {})
    activeCuePromises.add(p)
    void p.finally(() => activeCuePromises.delete(p))
  }

  const onAgentPulseCue = (rawEvent: AgentPulseCueEvent) => dispatchIncomingCue(rawEvent)
  const onPlatformSignal = (signal: PlatformSignal) => {
    if (stopped || !signal || signal.topic === AGENT_PULSE_TOPIC || signal.fromUri === AGENT_PULSE_SYSTEM_FROM_URI) return
    const trustedSource = signal.source === 'system' || signal.source === 'webhook_intake'
    const trustedActor = signal.actorRole === 'system' || signal.actorRole === 'operator'
    if (!trustedSource || !trustedActor || !signal.subject) return
    dispatchIncomingCue({
      topic: signal.topic, ownerSubject: signal.subject, projectId: signal.projectId,
      facts: signal.payload, idempotencyKey: `sig:${signal.id}`,
    })
  }

  store.eventsBus.on('agent_pulse_cue', onAgentPulseCue)
  store.eventsBus.on('platform_signal', onPlatformSignal)

  let pollTimer: ReturnType<typeof setInterval> | null = null
  if (pulseConfig.pollIntervalMs > 0) {
    pollTimer = setInterval(() => {
      if (!stopped) {
        void runOnce().catch((err) => {
          process.stderr.write(`[container-runtime] agent-pulse worker tick error: ${sanitizePulseWorkerError(err)}\n`)
        })
      }
    }, pulseConfig.pollIntervalMs)
    pollTimer.unref?.()
  }

  return {
    pulseConfig,
    getStatus: () => ({ enabled: pulseConfig.enabled, pollIntervalMs: pulseConfig.pollIntervalMs, lastTickAt, activePackIds: activePacks.map((p) => p.packId) }),
    nudge: () => {
      if (stopped || !autoNudge) return
      if (tickRunning) { nudgePending = true; return }
      queueMicrotask(() => { if (!stopped) void runOnce().catch(() => {}) })
    },
    runOnce,
    handleCueEvent,
    triggerOperatorPulse: ({ principal, rawBody, containerId, now: nowArg }) =>
      executeOperatorTriggerPulse({
        pool, eventsBus: store.eventsBus, pulseConfig,
        sameTenantPolicy: config.meshSameTenantPolicy, pairRateLimitPerMin: config.meshRateLimitPairPerMin,
        loadProject: loadProjectSnapshotSafe, principal, rawBody, containerId, now: nowArg ?? nowFn(),
      }),
    stop: async () => {
      stopped = true
      nudgePending = false
      pendingCueQueue.length = 0
      store.eventsBus.off('agent_pulse_cue', onAgentPulseCue)
      store.eventsBus.off('platform_signal', onPlatformSignal)
      if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
      if (inFlightTick) await inFlightTick.catch(() => {})
      if (activeCuePromises.size > 0) await Promise.allSettled([...activeCuePromises])
    },
  }
}
