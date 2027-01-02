import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { formatEndpointUri } from '@agentrouter-top/container-protocol'
import { AiAccessGateService } from './access-gate.ts'
import { AuthService } from './auth.ts'
import { StoreBusinessSyncReporter } from './business-sync.ts'
import { loadRuntimeConfig, type RuntimeConfig } from './config.ts'
import { bootstrapSchema, createDatabasePool } from './db.ts'
import {
  createContainerRuntimeServer,
  type ContainerRuntimeServer,
  type GracefulStopOptions,
} from './http.ts'
import { createSandboxStorage } from './storage.ts'
import { ContainerStore } from './store.ts'
import { startApprovalCallbackWorker } from './signals.ts'
import { startTelemetryWorker } from './telemetry.ts'
import {
  createExternalIngestDomain,
  type ExternalIngestDomain,
  type ExternalIngestMeshEventInput,
} from './domains/external-ingest/index.ts'
import { sendMeshMessage } from './domains/signals/agent-mesh-repo.ts'
import { startMeetingWorker, type MeetingWorker } from './domains/meetings/meeting-worker.ts'
import {
  startOfficeVerifyWorker,
  type OfficeVerifyWorker,
} from './domains/office-verify/office-verify-worker.ts'
import {
  startAgentPulseWorker,
  type AgentPulseWorker,
} from './domains/pulse/pulse-worker.ts'
import { startTrashReaperWorker, type TrashReaperWorker } from './domains/spaces/trash-reaper.ts'
import { createRetentionPruner, type RetentionPruner } from './domains/ops/retention-pruner.ts'
import { TurnSlaWatchdog } from './domains/signals/turn-sla-watchdog.ts'

export interface RunningContainerRuntime {
  config: RuntimeConfig
  store: ContainerStore
  accessGate: AiAccessGateService
  businessSyncReporter: StoreBusinessSyncReporter
  trashReaper: TrashReaperWorker
  retentionPruner: RetentionPruner
  meetingWorker: MeetingWorker
  officeVerifyWorker: OfficeVerifyWorker
  agentPulseWorker: AgentPulseWorker
  externalIngest: ExternalIngestDomain
  server: ContainerRuntimeServer
  baseUrl: string
  close: (options?: GracefulStopOptions) => Promise<void>
}

export interface DbRetryOptions {
  maxAttempts?: number
  initialDelayMs?: number
  maxDelayMs?: number
}

const TRANSIENT_DB_CODES = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENOTFOUND',
  'EPIPE',
  'EAI_AGAIN',
  '40P01',
  '55P03',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08001',
  '08003',
  '08004',
  '08006',
  '08007',
])

export function isTransientDbError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const candidate = err as { code?: unknown; message?: unknown; cause?: unknown }
  if (typeof candidate.code === 'string' && TRANSIENT_DB_CODES.has(candidate.code)) {
    return true
  }
  if (typeof candidate.message === 'string') {
    const msg = candidate.message.toLowerCase()
    if (
      msg.includes('econnrefused') ||
      msg.includes('econnreset') ||
      msg.includes('etimedout') ||
      msg.includes('connection terminated') ||
      msg.includes('timeout exceeded when trying to connect') ||
      msg.includes('database system is starting up') ||
      msg.includes('the database system is shutting down')
    ) {
      return true
    }
  }
  if (candidate.cause) {
    return isTransientDbError(candidate.cause)
  }
  return false
}

export async function runWithDbRetry<T>(
  operation: () => Promise<T>,
  options: DbRetryOptions = {},
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxAttempts ?? 10)
  const initialDelayMs = Math.max(10, options.initialDelayMs ?? 500)
  const maxDelayMs = Math.max(initialDelayMs, options.maxDelayMs ?? 5000)

  let lastError: unknown
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      return await operation()
    } catch (err) {
      lastError = err
      if (attempt >= maxAttempts || !isTransientDbError(err)) {
        throw err
      }
      const backoffMs = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, attempt - 1))
      const code = (err as { code?: unknown })?.code
      process.stderr.write(
        `[container-runtime] transient database connection error on attempt ${attempt}/${maxAttempts}${typeof code === 'string' ? ` (${code})` : ''}; retrying in ${backoffMs}ms\n`,
      )
      await delay(backoffMs)
    }
  }
  throw lastError
}

export async function startContainerRuntime(
  env: Record<string, string | undefined> = process.env,
  options: { dbRetry?: DbRetryOptions } = {},
): Promise<RunningContainerRuntime> {
  const config = loadRuntimeConfig(env)
  const pool = createDatabasePool(config.databaseUrl)
  const storage = createSandboxStorage(config.storage)

  try {
    await storage.ensureWritable()

    const store = new ContainerStore({
      pool,
      storage,
      container: config.container,
      autoGrantStarterCredits: config.autoGrantStarterCredits,
      aiAccessGateMode: config.aiAccessGate.mode,
      executionMode: config.executionMode,
      signalIntake: config.signalIntake,
      approvalCallback: config.approvalCallback,
      delegationLevelOverride: config.delegationLevelOverride,
      deliveryReleaseMode: config.deliveryReleaseMode,
      autoReleaseSubjects: config.autoReleaseSubjects,
      maxActiveProjectsPerAccount: config.maxActiveProjectsPerAccount,
      billingAuthorityMode: config.billingAuthorityMode,
      authMode: config.authMode,
      storeBilling: {
        ...config.storeBilling,
        outboxPollIntervalMs:
          process.env.VITEST === 'true' && env.BILLING_DEBIT_OUTBOX_POLL_MS === undefined
            ? 0
            : config.storeBilling.outboxPollIntervalMs,
      },
      containerAppId: config.containerAppId,
      trialFingerprintSalt: config.trialFingerprintSalt,
      env,
      laneQuotaEnvOverride: config.laneQuotaEnvOverride,
      operatorSubjects: config.operatorSubjects,
      executorAffinityGraceMs: config.executorAffinityGraceMs,
      executorOnlineTtlMs: config.executorOnlineTtlMs,
      strictLeaseFencing: config.strictLeaseFencing,
      minClaimHeadroomPct: config.minClaimHeadroomPct,
      quotaYieldDeltaPct: config.quotaYieldDeltaPct,
      affinityMinHeadroomPct: config.affinityMinHeadroomPct,
      watchWorkerRoutingTtlMs: config.watchWorkerRoutingTtlMs,
    })

    const accessGate = new AiAccessGateService(
      pool,
      config.aiAccessGate,
      {
        container: config.container,
        executionMode: config.executionMode,
        containerAppId: config.containerAppId,
      },
      {
        retentionDays: config.accessGateEventsRetentionDays,
        maxRows: config.accessGateEventsMaxRows,
        coalesceMs: config.accessGateEventCoalesceMs,
      },
    )

    const businessSyncReporter = new StoreBusinessSyncReporter(pool, config)
    store.setBusinessMutationHook(() => businessSyncReporter.notifyMutation())

    await runWithDbRetry(async () => {
      await bootstrapSchema(pool)
      await store.syncContainerConfig()
      await accessGate.syncConfiguredInviteCodes()
    }, options.dbRetry)

    const auth = new AuthService({
      authMode: config.authMode,
      bridgeToken: config.bridgeToken,
      operatorToken: config.operatorToken,
      adminToken: config.adminToken,
      sessionSecret: config.sessionSecret,
      cookieSecure: config.cookieSecure,
      oidc: config.oidc,
    })

    const isVitestDefaultPoll =
      process.env.VITEST === 'true' && env.EXTERNAL_INGEST_BATCH_POLL_MS === undefined
    const externalIngest = createExternalIngestDomain({
      pool,
      store,
      storage,
      config: {
        ...config.externalIngest,
        ...(isVitestDefaultPoll ? { batchPollIntervalMs: 0 } : {}),
        authMode: config.authMode,
        sessionSecret: config.sessionSecret,
        maxUploadBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
      },
      env,
      asrConfig: {
        enabled: config.asrEnabled,
        provider: config.asrProvider,
        baseUrl: config.asrBaseUrl,
        apiKey: config.asrApiKey,
        model: config.asrModel,
        timeoutMs: config.asrTimeoutMs,
        maxDurationSec: config.asrMaxDurationSec,
      },
      replyExtraSecrets: [
        config.bridgeToken,
        config.sessionSecret,
        ...(config.operatorToken ? [config.operatorToken] : []),
        ...(config.adminToken ? [config.adminToken] : []),
      ],
      emitMeshEvent: async (evt: ExternalIngestMeshEventInput) => {
        const res = await sendMeshMessage(
          pool,
          {
            fromUri: evt.fromUri,
            toUri: evt.toUri,
            topic: evt.topic,
            severity: evt.severity,
            title: evt.title,
            summary: evt.summary,
            payload: evt.payload as Record<string, unknown>,
            attachments: evt.attachments,
            wakeupPolicy: evt.wakeupPolicy,
            idempotencyKey: evt.idempotencyKey,
          },
          {
            caller: { kind: 'internal', actorId: evt.fromUri },
            eventsBus: store.eventsBus,
            sameTenantPolicy: config.meshSameTenantPolicy,
            pairRateLimitPerMin: config.meshRateLimitPairPerMin,
            allowUrgentFromExternal: evt.allowUrgentWakeup === true,
          },
        )
        return { signalId: res.signal.id, deduplicated: res.deduplicated }
      },
    })

    let officeVerifyNudgeRef: (() => void) | null = null
    const agentPulseWorker = startAgentPulseWorker({
      pool,
      store,
      config,
      env,
    })
    const server = createContainerRuntimeServer({
      config,
      store,
      auth,
      accessGate,
      businessSyncReporter,
      externalIngest,
      onOfficeVerifyQueued: () => officeVerifyNudgeRef?.(),
      agentPulseWorker,
    })
    const baseUrl = await server.start()
    const telemetryWorker = startTelemetryWorker(pool, config)
    if (config.billingAuthorityMode !== 'standalone') {
      store.billingDebitOutbox.start()
    }
    businessSyncReporter.start()
    const approvalCallbackWorker = startApprovalCallbackWorker(pool, config, store)
    const trashReaper = startTrashReaperWorker(pool, storage, env)
    const isVitestDefaultRetention =
      process.env.VITEST === 'true' &&
      env.RETENTION_PRUNER_ENABLED === undefined &&
      env.RETENTION_PRUNE_INTERVAL_MS === undefined
    const retentionPruner = createRetentionPruner(
      pool,
      isVitestDefaultRetention ? { ...env, RETENTION_PRUNE_INTERVAL_MS: '0' } : env,
    )
    retentionPruner.start()
    const turnSlaPollEnv = Number(env.TURN_SLA_WATCHDOG_INTERVAL_MS ?? '')
    const turnSlaStalledEnv = Number(env.TURN_SLA_STALLED_MS ?? '')
    const turnSlaWatchdog = new TurnSlaWatchdog({
      pool,
      eventsBus: store.eventsBus,
      executorOnlineTtlMs: config.executorOnlineTtlMs,
      ...(Number.isFinite(turnSlaPollEnv) && turnSlaPollEnv > 0 ? { pollIntervalMs: turnSlaPollEnv } : {}),
      ...(Number.isFinite(turnSlaStalledEnv) && turnSlaStalledEnv > 0 ? { stalledThresholdMs: turnSlaStalledEnv } : {}),
    })
    if (!(process.env.VITEST === 'true' && env.TURN_SLA_WATCHDOG_INTERVAL_MS === undefined)) {
      turnSlaWatchdog.start()
    }
    const isVitestDefaultMeetingPoll =
      process.env.VITEST === 'true' && env.MEETING_WORKER_POLL_MS === undefined
    const meetingWorker = startMeetingWorker({
      pool,
      storage,
      store,
      config,
      pollIntervalMs: isVitestDefaultMeetingPoll ? 0 : config.meetingWorkerPollMs,
    })
    const rawOfficeVerifyPollMs = env.OFFICE_VERIFY_WORKER_POLL_MS?.trim()
    const parsedOfficeVerifyPollMs =
      rawOfficeVerifyPollMs !== undefined && rawOfficeVerifyPollMs !== ''
        ? Number(rawOfficeVerifyPollMs)
        : undefined
    const rawOfficeVerifyConcurrency = env.OFFICE_VERIFY_WORKER_CONCURRENCY?.trim()
    const parsedOfficeVerifyConcurrency =
      rawOfficeVerifyConcurrency !== undefined && rawOfficeVerifyConcurrency !== ''
        ? Number(rawOfficeVerifyConcurrency)
        : undefined
    const isVitestDefaultOfficeVerifyPoll =
      process.env.VITEST === 'true' && rawOfficeVerifyPollMs === undefined
    const officeVerifyWorker = startOfficeVerifyWorker({
      pool,
      storage,
      store,
      config,
      pollIntervalMs: isVitestDefaultOfficeVerifyPoll
        ? 0
        : Number.isInteger(parsedOfficeVerifyPollMs) && parsedOfficeVerifyPollMs! >= 0
          ? parsedOfficeVerifyPollMs!
          : 1_000,
      concurrency:
        Number.isInteger(parsedOfficeVerifyConcurrency) && parsedOfficeVerifyConcurrency! >= 1
          ? parsedOfficeVerifyConcurrency!
          : 2,
    })
    officeVerifyNudgeRef = () => officeVerifyWorker.nudge()
    store.meetings.setMeshHandoffEmitter(async (evt) => {
      const fromUri = formatEndpointUri({
        kind: 'external_source',
        tenantSubject: evt.subject,
        sourceKind: 'meeting_asr',
        endpointId: evt.sessionId,
      })
      const toUri = formatEndpointUri({
        kind: 'project_agent',
        projectId: evt.projectId,
        role: 'frontdesk',
      })
      await sendMeshMessage(
        pool,
        {
          fromUri,
          toUri,
          topic: 'meeting.handoff',
          severity: 'info',
          title: 'Meeting transcript archived for change triage',
          summary: `Meeting session ${evt.sessionId} archived (${evt.durationSeconds}s, ${evt.speakerCount} speakers, ${evt.bookmarkCount} bookmarks).`,
          payload: {
            meetingSessionId: evt.sessionId,
            transcriptFileId: evt.transcriptFileId,
            transcriptPath: evt.transcriptPath,
            audioFileId: evt.audioFileId,
            durationSeconds: evt.durationSeconds,
            speakerCount: evt.speakerCount,
            bookmarkCount: evt.bookmarkCount,
            targetDeliverableFileId: evt.targetDeliverableFileId,
            handoffEventSeq: evt.handoffEventSeq,
          },
          wakeupPolicy: 'passive_index',
          idempotencyKey: `meeting_mesh_handoff:${evt.sessionId}`,
        },
        {
          caller: { kind: 'internal', actorId: fromUri },
          eventsBus: store.eventsBus,
          sameTenantPolicy: config.meshSameTenantPolicy,
          pairRateLimitPerMin: config.meshRateLimitPairPerMin,
        },
      )
    })
    let externalIngestStarted = false
    if (!isVitestDefaultPoll) {
      externalIngest.start()
      externalIngestStarted = true
    }

    let closed = false
    return {
      config,
      store,
      accessGate,
      businessSyncReporter,
      trashReaper,
      retentionPruner,
      meetingWorker,
      officeVerifyWorker,
      agentPulseWorker,
      externalIngest,
      server,
      baseUrl,
      close: async (stopOptions?: GracefulStopOptions) => {
        if (closed) return
        closed = true
        server.beginDrain()
        officeVerifyNudgeRef = null
        accessGate.stop()
        trashReaper.stop()
        await turnSlaWatchdog.stop().catch(() => {})
        await retentionPruner.stop().catch(() => {})
        await agentPulseWorker.stop().catch(() => {})
        await officeVerifyWorker.stop().catch(() => {})
        await meetingWorker.stop().catch(() => {})
        if (externalIngestStarted) {
          await externalIngest.stop().catch(() => {})
        }
        approvalCallbackWorker.stop()
        await store.billingDebitOutbox.stop().catch(() => {})
        businessSyncReporter.stop()
        telemetryWorker.stop()
        await server.stop(stopOptions)
        await store.flushTrafficWrites()
        await pool.end()
      },
    }
  } catch (err) {
    await pool.end().catch(() => {})
    throw err
  }
}

const isDirectMain =
  typeof process.argv[1] === 'string' &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isDirectMain) {
  startContainerRuntime()
    .then((runtime) => {
      const storageLabel =
        runtime.config.storage.provider === 's3'
          ? `s3://${runtime.config.storage.s3?.bucket ?? 'unknown'}`
          : runtime.config.storageDir
      process.stdout.write(
        `[container-runtime] listening on ${runtime.baseUrl} (recipe=${runtime.config.container.id}, auth=${runtime.config.authMode}, storage=${storageLabel})\n`,
      )
      const shutdown = async (signal: string) => {
        process.stdout.write(
          `[container-runtime] received ${signal}, draining (prestop=${runtime.config.shutdownPrestopDelayMs}ms, maxDrain=${runtime.config.shutdownMaxDrainMs}ms)...\n`,
        )
        try {
          await runtime.close({
            reason: signal === 'SIGTERM' ? 'rolling_update' : signal.toLowerCase(),
          })
        } finally {
          process.exit(0)
        }
      }
      process.once('SIGINT', () => void shutdown('SIGINT'))
      process.once('SIGTERM', () => void shutdown('SIGTERM'))
    })
    .catch((err) => {
      process.stderr.write(
        `[container-runtime] fatal startup error: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`,
      )
      process.exit(1)
    })
}
