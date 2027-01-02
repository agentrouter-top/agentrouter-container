// Thin HTTP server entrypoint composing domain route modules under `./routes/*`
// and hardened static Web UI serving (`./domains/shared/static-web.ts`).
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import { ZodError } from 'zod'
import { AiAccessGateService } from './access-gate.ts'
import { isAuthorizedOperator, type AuthService } from './auth.ts'
import { StoreBusinessSyncReporter } from './business-sync.ts'
import type { RuntimeConfig } from './config.ts'
import {
  createExternalIngestDomain,
  type ExternalIngestDomain,
  type ExternalIngestMeshEventInput,
} from './domains/external-ingest/index.ts'
import { sha256Hex24 } from './domains/shared/css-bundler.ts'
import { serveChangelogPage } from './domains/releases/changelog-page.ts'
import { resolveRuntimeBuildHash, serveStaticWeb } from './domains/shared/static-web.ts'
import { sendMeshMessage } from './domains/signals/agent-mesh-repo.ts'
import { registerSignalEventsBus } from './domains/signals/platform-signals-repo.ts'
import { HttpError } from './errors.ts'
import { tryRouteBridgeMesh, tryRouteCustomerMesh } from './routes/agent-mesh.ts'
import { tryRouteBridgePulses, tryRouteOperatorPulses } from './routes/agent-pulse.ts'
import { tryRouteBridgeIm, tryRouteCustomerIm } from './routes/im.ts'
import type { TtsSynthesizer } from './domains/im/tts-voice-service.ts'
import { tryRoutePublicArtifactShares } from './routes/artifacts.ts'
import { handleRedeemInvite, tryRoutePublicAuth } from './routes/auth.ts'
import { tryRouteCustomerBilling, tryRoutePreAuthBilling } from './routes/billing.ts'
import { routeBridge } from './routes/bridge.ts'
import { applyCorsHeaders } from './routes/cors.ts'
import { tryRouteExternalIngest } from './routes/external-ingest.ts'
import {
  tryRouteBridgeExternalChannelReply,
  tryRouteWechatIlink,
} from './routes/wechat-ilink.ts'
import { tryRouteFeedback } from './routes/feedback.ts'
import {
  computeIsGuest,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
  type SseCleanupFn,
} from './routes/helpers.ts'
import { tryRouteOperator } from './routes/operator.ts'
import { tryRouteBridgeOfficeVerify } from './routes/office-verify.ts'
import { tryRouteOperatorControlPlane } from './routes/operator-control-plane.ts'
import { tryRouteBridgePersonas } from './routes/personas.ts'
import { tryRouteBridgeAssets } from './routes/assets.ts'
import { tryRoutePersonalSpaceAndAliases } from './routes/personal-space.ts'
import { tryRouteCustomerProjects } from './routes/projects.ts'
import { tryRouteBridgeReleases, tryRouteChangelogApi } from './routes/releases.ts'
import { tryRouteCustomerShowcase, tryRoutePublicShowcase } from './routes/showcase.ts'
import { tryRouteBridgeSignals, tryRoutePlatformThreads } from './routes/signal-bus.ts'
import { tryRouteAdminTelemetry, tryRoutePublicSignals } from './routes/signals.ts'
import { tryRouteAdminSpaces, tryRouteCustomerSpacesAndVault } from './routes/spaces.ts'
import { attachVoiceLiveUpgradeHandler } from './routes/voice-live.ts'
import { VoiceLiveSessionStore } from './domains/voice/live/session-store.ts'
import type { VoiceLiveAdapterFactory } from './domains/voice/live/types.ts'
import type { AgentPulseWorker } from './domains/pulse/pulse-worker.ts'
import type { ContainerStore } from './store.ts'

export interface GracefulStopOptions {
  reason?: string
  preStopDelayMs?: number
  maxDrainMs?: number
}

export interface ContainerRuntimeServer {
  readonly server: Server
  readonly baseUrl: () => string
  readonly getBuildHash: () => string
  readonly isDraining: () => boolean
  beginDrain: () => void
  start: () => Promise<string>
  stop: (options?: GracefulStopOptions) => Promise<void>
}

export function createContainerRuntimeServer(options: {
  config: RuntimeConfig
  store: ContainerStore
  auth: AuthService
  accessGate?: AiAccessGateService
  businessSyncReporter?: StoreBusinessSyncReporter
  externalIngest?: ExternalIngestDomain
  ttsSynthesizer?: TtsSynthesizer | null
  voiceLiveAdapterFactory?: VoiceLiveAdapterFactory
  onOfficeVerifyQueued?: () => void
  agentPulseWorker?: AgentPulseWorker
}): ContainerRuntimeServer {
  const { config, store, auth } = options
  registerSignalEventsBus(store.pool, store.eventsBus)
  let externalIngestInstance: ExternalIngestDomain | undefined = options.externalIngest
  let ownsExternalIngestInstance = false
  const getOrCreateExternalIngest = (): ExternalIngestDomain | undefined => {
    if (externalIngestInstance) return externalIngestInstance
    if (!store?.pool || !store?.storage) return undefined
    ownsExternalIngestInstance = true
    externalIngestInstance = createExternalIngestDomain({
      pool: store.pool,
      store,
      storage: store.storage,
      config: {
        ...(config.externalIngest ?? {}),
        authMode: config.authMode,
        sessionSecret: config.sessionSecret,
        maxUploadBytes: config.maxUploadBytes ?? 104_857_600,
        maxProjectStorageBytes: config.maxProjectStorageBytes ?? 0,
      },
      asrConfig: {
        enabled: Boolean(config.asrEnabled),
        provider: config.asrProvider,
        baseUrl: config.asrBaseUrl ?? '',
        apiKey: config.asrApiKey ?? '',
        model: config.asrModel ?? '',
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
          store.pool,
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
            ...(evt.conversationId ? { conversationId: evt.conversationId } : {}),
            ...(evt.senderUri ? { senderUri: evt.senderUri } : {}),
          },
        )
        return { signalId: res.signal.id, deduplicated: res.deduplicated }
      },
    })
    return externalIngestInstance
  }
  const accessGate =
    options.accessGate ??
    new AiAccessGateService(
      store.pool,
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
  if (
    typeof accessGate?.setExternalFundingResolver === 'function' &&
    store?.billingAuthority &&
    store.billingAuthority.mode !== 'standalone' &&
    typeof store.billingAuthority.getBillingSnapshot === 'function'
  ) {
    accessGate.setExternalFundingResolver(async ({ subject, projectId, isGuest }) => {
      if (!subject || isGuest) return null
      let billingAccountId: string | null = null
      if (projectId && typeof store.pool?.query === 'function') {
        const pRes = await store.pool
          .query(`SELECT billing_account_id FROM projects WHERE id = $1 LIMIT 1`, [projectId])
          .catch(() => null)
        billingAccountId = pRes?.rows?.[0]?.billing_account_id
          ? String(pRes.rows[0].billing_account_id)
          : null
      }
      const snap = await store.billingAuthority.getBillingSnapshot(subject, {
        isGuest: Boolean(isGuest),
        billingAccountId,
      })
      const nowMs = Date.now()
      const hasActivePool = (snap.pools ?? []).some((p) => {
        if (Number(p.remainingAmount ?? 0) <= 0) return false
        if (p.expiresAt) {
          const expMs = Date.parse(p.expiresAt)
          if (Number.isFinite(expMs) && expMs <= nowMs) return false
        }
        return true
      })
      return {
        hasCreditBalance: Number(snap.wallet?.effectiveTotalBalancePoints ?? 0) > 0,
        hasActiveSubscription: Boolean(snap.activePlan) || hasActivePool,
      }
    })
  }
  const businessSyncReporter =
    options.businessSyncReporter ?? new StoreBusinessSyncReporter(store.pool, config)
  const activeSseCleanups = new Set<SseCleanupFn>()
  const voiceLiveSessionStore = new VoiceLiveSessionStore()
  const startedAtMs = Date.now()
  let boundUrl: string | null = null
  let draining = false
  let stopPromise: Promise<void> | null = null
  const fallbackVersion = config.container?.version ?? '0.0.0'
  let buildHash = sha256Hex24(Buffer.from(`||${fallbackVersion}`, 'utf8')).slice(0, 16)

  const ctx: RouteContext = {
    config,
    store,
    auth,
    accessGate,
    businessSyncReporter,
    activeSseCleanups,
    getBuildHash: () => buildHash,
    isDraining: () => draining,
    getUptimeSeconds: () => Math.max(0, Math.floor((Date.now() - startedAtMs) / 1000)),
    isWechatVaultConfigured: () => {
      if (externalIngestInstance) return externalIngestInstance.vault.isConfigured()
      const extCfg = config.externalIngest
      if (extCfg?.masterKey?.trim()) return true
      const isProd = extCfg?.isProduction ?? process.env.NODE_ENV === 'production'
      return !isProd && config.authMode !== 'oidc'
    },
    getCredentialVault: () => getOrCreateExternalIngest()?.vault,
    onOfficeVerifyQueued: options.onOfficeVerifyQueued,
    agentPulseWorker: options.agentPulseWorker,
    voiceLiveSessionStore,
  }

  const server = createServer((req, res) => {
    void handleRequest(req, res)
  })
  attachVoiceLiveUpgradeHandler(server, ctx, {
    sessionStore: voiceLiveSessionStore,
    adapterFactory: options.voiceLiveAdapterFactory,
  })

  async function handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const method = (req.method ?? 'GET').toUpperCase()
      const pathname = url.pathname
      if (applyCorsHeaders(req, res, pathname, config.corsAllowedOrigins)) return

      if (method === 'GET' && pathname === '/api/live') {
        sendJson(res, 200, {
          ok: true,
          live: true,
          buildHash,
          timestamp: new Date().toISOString(),
        })
        return
      }

      if (method === 'GET' && pathname === '/api/ready') {
        if (draining) {
          sendJson(res, 503, {
            ok: false,
            ready: false,
            draining: true,
            buildHash,
            timestamp: new Date().toISOString(),
          })
          return
        }
        try {
          if (typeof store.checkHealth === 'function') {
            await store.checkHealth()
          }
          if (draining) {
            sendJson(res, 503, {
              ok: false,
              ready: false,
              draining: true,
              buildHash,
              timestamp: new Date().toISOString(),
            })
            return
          }
          sendJson(res, 200, {
            ok: true,
            ready: true,
            buildHash,
            timestamp: new Date().toISOString(),
          })
        } catch (err) {
          sendJson(res, 503, {
            ok: false,
            ready: false,
            draining,
            buildHash,
            error: err instanceof Error ? err.message : String(err),
            timestamp: new Date().toISOString(),
          })
        }
        return
      }

      if (method === 'GET' && pathname === '/api/health') {
        try {
          await store.checkHealth()
          sendJson(res, 200, {
            ok: true,
            recipe: config.container.id,
            version: config.container.version,
            authMode: config.authMode,
            buildHash,
            draining,
            timestamp: new Date().toISOString(),
          })
        } catch (err) {
          sendJson(res, 503, {
            ok: false,
            recipe: config.container.id,
            buildHash,
            draining,
            error: err instanceof Error ? err.message : String(err),
          })
        }
        return
      }

      if (method === 'POST' && pathname === '/api/auth/redeem-invite') {
        await handleRedeemInvite(ctx, req, res)
        return
      }

      if (await tryRouteChangelogApi(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteFeedback(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgeSignals(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgeMesh(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgeReleases(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgeOfficeVerify(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgePulses(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgePersonas(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteBridgeAssets(ctx, method, pathname, url, req, res)) {
        return
      }

      if (
        pathname.startsWith('/api/bridge/v1/projects/') &&
        pathname.includes('/im/') &&
        (await tryRouteBridgeIm(ctx, method, pathname, url, req, res, {
          externalIngest: getOrCreateExternalIngest(),
          ...(options.ttsSynthesizer !== undefined ? { ttsSynthesizer: options.ttsSynthesizer } : {}),
        }))
      ) {
        return
      }

      if (
        pathname.startsWith('/api/bridge/v1/external-endpoints/') &&
        (await tryRouteBridgeExternalChannelReply(ctx, method, pathname, req, res, {
          domain: getOrCreateExternalIngest(),
        }))
      ) {
        return
      }

      if (pathname.startsWith('/api/bridge/v1')) {
        const bridgeAuth = auth.requireBridgeAuth(req)
        await routeBridge(ctx, method, pathname, url, req, res, bridgeAuth)
        return
      }

      if (await tryRoutePublicArtifactShares(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRoutePersonalSpaceAndAliases(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRoutePlatformThreads(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteOperatorPulses(ctx, method, pathname, url, req, res)) {
        return
      }

      if (await tryRouteOperatorControlPlane(ctx, method, pathname, url, req, res)) {
        return
      }

      if (
        (pathname.startsWith('/api/external-endpoints/wechat/') ||
          pathname.startsWith('/api/container/v1/external-endpoints/wechat/')) &&
        (await tryRouteWechatIlink(ctx, method, pathname, url, req, res, {
          domain: getOrCreateExternalIngest(),
        }))
      ) {
        return
      }

      if (
        (pathname === '/api/ingest/url' ||
          pathname === '/api/container/v1/ingest/url' ||
          pathname === '/api/external-endpoints' ||
          pathname.startsWith('/api/external-endpoints/') ||
          pathname === '/api/container/v1/external-endpoints' ||
          pathname.startsWith('/api/container/v1/external-endpoints/') ||
          pathname === '/api/container/v1/external-ingest/batches') &&
        (await tryRouteExternalIngest(ctx, method, pathname, url, req, res, {
          domain: getOrCreateExternalIngest(),
        }))
      ) {
        return
      }

      if (pathname.startsWith('/api/container/v1')) {
        await routeCustomer(method, pathname, url, req, res)
        return
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, {
          error: { code: 'not_found', message: `Route not found: ${method} ${pathname}` },
        })
        return
      }

      if (pathname === '/changelog' || pathname === '/changelog/') {
        if (method === 'GET' || method === 'HEAD') {
          await serveChangelogPage(config.webDir, method === 'HEAD', req, res)
          return
        }
        sendJson(res, 405, {
          error: { code: 'method_not_allowed', message: `Method not allowed: ${method} ${pathname}` },
        })
        return
      }

      if (method === 'GET' || method === 'HEAD') {
        const rawReqPath = (req.url ?? '/').split('?')[0] ?? '/'
        await serveStaticWeb(
          config.webDir,
          pathname,
          rawReqPath,
          url.searchParams.get('v'),
          method === 'HEAD',
          req,
          res,
          config.container.branding?.title || config.container.name,
        )
        return
      }

      sendJson(res, 405, {
        error: { code: 'method_not_allowed', message: `Method not allowed: ${method} ${pathname}` },
      })
    } catch (err) {
      if (res.headersSent) {
        try {
          res.end()
        } catch {
          // ignore
        }
        return
      }
      if (err instanceof HttpError) {
        if (err.status >= 500) {
          accessGate.recordHttp5xx?.()
        }
        const extraHeaders: Record<string, string> = {}
        const retryAfter = err.details?.retryAfterSeconds
        if (typeof retryAfter === 'number' && Number.isFinite(retryAfter) && retryAfter > 0) {
          extraHeaders['Retry-After'] = String(Math.ceil(retryAfter))
        }
        sendJson(
          res,
          err.status,
          {
            error: { code: err.code, message: err.message, details: err.details },
          },
          Object.keys(extraHeaders).length > 0 ? extraHeaders : undefined,
        )
        return
      }
      if (err instanceof ZodError) {
        sendJson(res, 400, {
          error: {
            code: 'validation_error',
            message: err.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
          },
        })
        return
      }
      const message = err instanceof Error ? err.message : String(err)
      accessGate.recordHttp5xx?.()
      sendJson(res, 500, {
        error: { code: 'internal_error', message },
      })
    }
  }

  async function routeCustomer(
    method: string,
    pathname: string,
    url: URL,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (await tryRoutePublicSignals(ctx, method, pathname, req, res)) return
    if (await tryRoutePublicShowcase(ctx, method, pathname, url, res)) return
    if (await tryRoutePublicAuth(ctx, method, pathname, url, req, res)) return
    if (await tryRoutePreAuthBilling(ctx, method, pathname, url, req, res)) return
    if (await tryRouteAdminSpaces(ctx, method, pathname, req, res)) return
    if (await tryRouteAdminTelemetry(ctx, method, pathname, url, req, res)) return

    // All remaining customer endpoints require an authenticated subject
    const identity = await auth.requireCustomerIdentity(req)
    const subject = identity.subject
    const isGuest = await computeIsGuest(ctx, identity)
    const isOperator = isAuthorizedOperator(identity, isGuest, config.operatorSubjects, {
      workspaceAccess: store.getWorkspaceAccess(),
      authMode: auth.authMode,
    })
    const isExplicitOperator = Boolean(
      !isGuest && !subject.startsWith('gst_') && config.operatorSubjects.includes(subject),
    )
    const customer: CustomerRouteIdentity = {
      identity,
      subject,
      isGuest,
      isOperator,
      isExplicitOperator,
      access: { subject, isOperator, isGuest, isExplicitOperator },
    }

    if (await tryRouteOperator(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerBilling(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerMesh(ctx, customer, method, pathname, req, res)) return
    if (
      pathname.startsWith('/api/container/v1/im/') &&
      (await tryRouteCustomerIm(ctx, customer, method, pathname, url, req, res, {
        externalIngest: getOrCreateExternalIngest(),
      }))
    ) {
      return
    }
    if (await tryRouteCustomerSpacesAndVault(ctx, customer, method, pathname, url, req, res)) return
    if (await tryRouteCustomerShowcase(ctx, customer, method, pathname, req, res)) return
    if (await tryRouteCustomerProjects(ctx, customer, method, pathname, url, req, res)) return

    throw new HttpError(404, 'not_found', `Route not found: ${method} ${pathname}`)
  }

  return {
    server,
    baseUrl: () => {
      if (!boundUrl) throw new Error('Server is not started yet')
      return boundUrl
    },
    getBuildHash: () => buildHash,
    isDraining: () => draining,
    beginDrain: () => {
      draining = true
    },
    start: async () => {
      if (boundUrl) return boundUrl
      draining = false
      stopPromise = null
      buildHash = await resolveRuntimeBuildHash(config.webDir ?? '', fallbackVersion)
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject)
        server.listen(config.port, config.host, () => resolve())
      })
      const addr = server.address() as AddressInfo
      const displayHost =
        addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address
      boundUrl = `http://${displayHost}:${addr.port}`
      return boundUrl
    },
    stop: async (stopOptions?: GracefulStopOptions) => {
      draining = true
      if (stopPromise) return stopPromise

      const reason =
        typeof stopOptions?.reason === 'string' && stopOptions.reason.trim()
          ? stopOptions.reason.trim()
          : 'rolling_update'
      const rawPreStop = stopOptions?.preStopDelayMs ?? config.shutdownPrestopDelayMs ?? 0
      const preStopDelayMs =
        typeof rawPreStop === 'number' && Number.isFinite(rawPreStop) && rawPreStop > 0
          ? Math.floor(rawPreStop)
          : 0
      const rawMaxDrain = stopOptions?.maxDrainMs ?? config.shutdownMaxDrainMs ?? 15_000
      const maxDrainMs =
        typeof rawMaxDrain === 'number' && Number.isFinite(rawMaxDrain) && rawMaxDrain >= 0
          ? Math.floor(rawMaxDrain)
          : 15_000

      stopPromise = (async () => {
        if (boundUrl && preStopDelayMs > 0) {
          await delay(preStopDelayMs)
        }

        for (const cleanup of [...activeSseCleanups]) {
          cleanup({ immediate: true, restarting: true, retryMs: 300, reason })
        }
        activeSseCleanups.clear()
        voiceLiveSessionStore.closeAll(reason)

        if (ownsExternalIngestInstance && externalIngestInstance) {
          await externalIngestInstance.stop().catch(() => {})
        }

        if (!boundUrl) return
        boundUrl = null

        await new Promise<void>((resolve) => {
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            if (drainTimer) clearTimeout(drainTimer)
            resolve()
          }
          const drainTimer =
            maxDrainMs > 0
              ? setTimeout(() => {
                  server.closeAllConnections?.()
                  finish()
                }, maxDrainMs)
              : null
          drainTimer?.unref?.()

          server.close(() => finish())
          server.closeIdleConnections?.()
          if (maxDrainMs === 0) {
            server.closeAllConnections?.()
          }
        })
      })()

      return stopPromise
    },
  }
}
