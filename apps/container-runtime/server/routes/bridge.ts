import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ABP_PROTOCOL_VERSION,
  EmitUiComponentRequestSchema,
  ProjectKindSchema,
  type ProjectKind,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import {
  tryRouteBridgeProjectFeedback,
  tryRouteBridgeTopFeedback,
} from './bridge-feedback.ts'
import type { BridgeAuthContext } from '../auth.ts'
import { evaluateAndRefreshDocCiForPublish } from '../domains/projects/doc-governance-publish-hook.ts'
import { createSpaceFromBridge } from '../domains/projects/repo/bridge-create-space.ts'
import { HttpError } from '../errors.ts'
import { getTelemetrySummary } from '../telemetry.ts'
import { tryRouteBridgeArtifacts } from './artifacts.ts'
import {
  tryRouteBridgeProjectFiles,
  tryRouteBridgeSpaceFileDownload,
} from './bridge-files.ts'
import {
  decodePathParam,
  extractExecutorHeaders,
  extractLeaseEpochHeader,
  headerStr,
  openSseStream,
  parseAnnotationQuery,
  parseCursor,
  parseTrafficQuery,
  readJsonBody,
  readJsonBodyWithBytes,
  sendJson,
  sendJsonAndMeter,
  type RouteContext,
} from './helpers.ts'
import { tryRouteBridgeDevopsTargets } from './projects/devops-targets.ts'

const MIN_LEASE_TOKEN_TTL_SEC = 120
const MAX_LEASE_TOKEN_TTL_SEC = 3600

function computeLeaseTokenTtlSec(leaseTtlSeconds: number): number {
  const base = Number.isFinite(leaseTtlSeconds) && leaseTtlSeconds > 0 ? Math.floor(leaseTtlSeconds) : 300
  return Math.min(MAX_LEASE_TOKEN_TTL_SEC, Math.max(base + 60, MIN_LEASE_TOKEN_TTL_SEC))
}

async function resolveProjectOwnerSubject(
  store: RouteContext['store'],
  projectId: string,
): Promise<string> {
  if (typeof store.pool?.query === 'function') {
    const { rows } = await store.pool.query<{ subject: string }>(
      `SELECT subject FROM projects WHERE id = $1 LIMIT 1`,
      [projectId],
    )
    if (rows[0]?.subject) return String(rows[0].subject)
  }
  const project = await store.getProjectOrThrow(projectId)
  return project.subject
}

export async function routeBridge(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  bridgeAuthArg?: BridgeAuthContext,
): Promise<void> {
  const { config, store, accessGate, businessSyncReporter } = ctx
  const bridgeAuth = bridgeAuthArg ?? ctx.auth.requireBridgeAuth(req)
  if (bridgeAuth.kind === 'project_lease') {
    ctx.auth.resolveScopedProjectId(bridgeAuth, req, 'bridge route')
  }

    if (method === 'GET' && pathname === '/api/bridge/v1/catalog') {
      sendJson(res, 200, {
        protocolVersion: ABP_PROTOCOL_VERSION,
        catalog: config.catalog,
        container: config.container,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/agent-profile') {
      sendJson(res, 200, config.agentProfile)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/telemetry') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const summary = await getTelemetrySummary(store.pool, config)
      sendJson(res, 200, summary)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/telemetry/traffic') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const trafficSummary = await store.getProjectTrafficSummary(parseTrafficQuery(url))
      sendJson(res, 200, trafficSummary)
      return
    }

    if (method === 'POST' && pathname === '/api/bridge/v1/executors/heartbeat') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const result = await store.recordExecutorHeartbeat(await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && pathname === '/api/bridge/v1/workers/heartbeat') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.recordWorkerHeartbeat(await readJsonBody(req), agentId)
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/workers') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const includeAll = url.searchParams.get('all') === '1' || url.searchParams.get('all') === 'true'
      const workers = await store.listWatchWorkers({ includeCoolingOrDraining: includeAll })
      const preferredWorker = workers.find(
        (w) =>
          w.status === 'online' &&
          !w.draining &&
          w.activeRuns < w.maxConcurrent &&
          (!w.cooldownUntil || Date.parse(w.cooldownUntil) <= Date.now()),
      ) ?? null
      sendJson(res, 200, { workers, preferredWorker })
      return
    }

    if (pathname === '/api/bridge/v1/feedback') {
      ctx.auth.requireDaemonBridgeAuth(req)
      if (await tryRouteBridgeTopFeedback(ctx, method, pathname, req, res)) return
      throw new HttpError(405, 'method_not_allowed', `Method not allowed: ${method} ${pathname}`)
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const execMeta = extractExecutorHeaders(req)
      if (execMeta.executorId) {
        await store.recordPassiveExecutorPresence({
          executorId: execMeta.executorId,
          activeRuns: execMeta.activeRuns,
          maxConcurrent: execMeta.maxConcurrent,
          pid: execMeta.pid,
        })
      }
      const statusParam = url.searchParams.get('status')
      const statuses = statusParam
        ? (statusParam.split(',').filter(Boolean) as ProjectStatus[])
        : null
      const kindParam = url.searchParams.get('kind')
      const kinds = kindParam
        ? kindParam
            .split(',')
            .map((k) => k.trim())
            .filter(Boolean)
            .map((k) => ProjectKindSchema.parse(k) as ProjectKind)
        : null
      const hasPendingWorkRaw = url.searchParams.get('hasPendingWork')
      const hasPendingWork = hasPendingWorkRaw === '1' || hasPendingWorkRaw === 'true'
      const limit = Number(url.searchParams.get('limit') ?? '50')
      const projects = await store.listProjectsForBridge(
        statuses,
        Number.isFinite(limit) ? limit : 50,
        {
          ...(kinds && kinds.length > 0 ? { kinds } : {}),
          ...(hasPendingWork ? { hasPendingWork: true } : {}),
        },
      )
      sendJson(res, 200, { projects })
      return
    }

    if (await tryRouteBridgeSpaceFileDownload(ctx, method, pathname, res, bridgeAuth)) return

    const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!match) {
      throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(match[1]!)
    const rest = match[2] ?? ''
    const headerLeaseEpoch = extractLeaseEpochHeader(req)

    if (method === 'POST' && rest === '/claim') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const execMeta = extractExecutorHeaders(req)
      const payload =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? {
              ...(execMeta.workerId && !('workerId' in rawBody) ? { workerId: execMeta.workerId } : {}),
              ...(execMeta.executorId && !('executorId' in rawBody) ? { executorId: execMeta.executorId } : {}),
              ...(execMeta.activeRuns !== undefined && !('activeRuns' in rawBody) ? { activeRuns: execMeta.activeRuns } : {}),
              ...(execMeta.maxConcurrent !== undefined && !('maxConcurrent' in rawBody) ? { maxConcurrent: execMeta.maxConcurrent } : {}),
              ...rawBody,
            }
          : rawBody
      const result = await store.claimProject(projectId, payload)
      const minted = ctx.auth.createBridgeProjectLeaseToken({
        projectId: result.project.id,
        ownerSubject: result.project.subject,
        leaseEpoch: result.leaseEpoch,
        workerId: result.workerId,
        ttlSec: computeLeaseTokenTtlSec(result.leaseTtlSeconds),
      })
      sendJson(res, 200, {
        ...result,
        leaseToken: minted.token,
        leaseTokenExpiresAt: minted.expiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/heartbeat') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const execMeta = extractExecutorHeaders(req)
      const payload =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? {
              ...(execMeta.workerId && !('workerId' in rawBody) ? { workerId: execMeta.workerId } : {}),
              ...(execMeta.executorId && !('executorId' in rawBody) ? { executorId: execMeta.executorId } : {}),
              ...(headerLeaseEpoch !== undefined && !('leaseEpoch' in rawBody) ? { leaseEpoch: headerLeaseEpoch } : {}),
              ...(execMeta.activeRuns !== undefined && !('activeRuns' in rawBody) ? { activeRuns: execMeta.activeRuns } : {}),
              ...(execMeta.maxConcurrent !== undefined && !('maxConcurrent' in rawBody) ? { maxConcurrent: execMeta.maxConcurrent } : {}),
              ...rawBody,
            }
          : rawBody
      const result = await store.heartbeatProject(projectId, payload)
      const ownerSubject = await resolveProjectOwnerSubject(store, projectId)
      const rawPayloadTtl =
        payload && typeof payload === 'object' && !Array.isArray(payload)
          ? Number((payload as Record<string, unknown>).leaseTtlSeconds)
          : NaN
      const leaseTtlSeconds =
        Number.isFinite(rawPayloadTtl) && rawPayloadTtl > 0
          ? rawPayloadTtl
          : Math.max(15, Math.round((Date.parse(result.leaseExpiresAt) - Date.now()) / 1000))
      const minted = ctx.auth.createBridgeProjectLeaseToken({
        projectId: result.projectId,
        ownerSubject,
        leaseEpoch: result.leaseEpoch,
        workerId: result.workerId,
        ttlSec: computeLeaseTokenTtlSec(leaseTtlSeconds),
      })
      sendJson(res, 200, {
        ...result,
        leaseToken: minted.token,
        leaseTokenExpiresAt: minted.expiresAt,
      })
      return
    }

    if (method === 'POST' && rest === '/release') {
      ctx.auth.requireDaemonBridgeAuth(req)
      const rawBody = (await readJsonBody(req)) as Record<string, unknown>
      const agentIdHeader = headerStr(req, 'x-agent-id')?.trim()
      const execMeta = extractExecutorHeaders(req)
      const payload =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? {
              ...(agentIdHeader && !('agentId' in rawBody) ? { agentId: agentIdHeader } : {}),
              ...(execMeta.workerId && !('workerId' in rawBody) ? { workerId: execMeta.workerId } : {}),
              ...(execMeta.executorId && !('executorId' in rawBody)
                ? { executorId: execMeta.executorId }
                : {}),
              ...(headerLeaseEpoch !== undefined && !('leaseEpoch' in rawBody)
                ? { leaseEpoch: headerLeaseEpoch }
                : {}),
              ...rawBody,
            }
          : rawBody
      const result = await store.releaseProject(projectId, payload)
      sendJson(res, 200, result)
      return
    }

    // All remaining /api/bridge/v1/projects/:id/* routes strictly enforce cryptographic project scope.
    ctx.auth.assertBridgeProjectScope(bridgeAuth, projectId, 'project bridge endpoint')

    // For project-scoped lease tokens, ALWAYS enforce the cryptographically signed leaseEpoch
    // (cannot spoof a newer X-Lease-Epoch header).
    const effectiveLeaseEpoch =
      bridgeAuth.kind === 'project_lease' ? bridgeAuth.leaseEpoch : headerLeaseEpoch

    if (method === 'GET' && rest === '') {
      const project = await store.getProjectOrThrow(projectId)
      sendJson(res, 200, { project })
      return
    }

    if (await tryRouteBridgeDevopsTargets(ctx, projectId, rest, method, url, req, res)) {
      return
    }

    if (method === 'GET' && rest === '/handoff-context') {
      const handoffContext = await store.getHandoffContext(projectId)
      await sendJsonAndMeter(res, 200, handoffContext, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesOut: outBytes }),
      )
      return
    }

    if (method === 'POST' && rest === '/handoff-summary') {
      await store.assertLeaseEpochForMutation(projectId, effectiveLeaseEpoch)
      const execMeta = extractExecutorHeaders(req)
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.updateHandoffSummary(projectId, execMeta.executorId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    // Mutating project bridge endpoints enforce monotonic lease-epoch fencing (409 stale_lease_epoch).
    // For project-scoped lease tokens, effectiveLeaseEpoch is derived cryptographically from the token.
    // Accounting (`/usage`) and worker-lease release are exempt from strict-missing header rejections
    // so handover never drops already-consumed usage telemetry, while still rejecting explicitly stale epochs.
    if (method !== 'GET' && method !== 'HEAD') {
      const isAccountingOrCleanup =
        rest === '/usage' || rest.startsWith('/worker-leases/')
      await store.assertLeaseEpochForMutation(
        projectId,
        effectiveLeaseEpoch,
        isAccountingOrCleanup ? { strictOverride: false } : undefined,
      )
    }

    // Security boundary: project-scoped lease tokens may promote project files to their owner's
    // `shared_customer` space, NEVER to container-wide `shared_studio` (prevents cross-tenant poisoning).
    if (bridgeAuth.kind === 'project_lease' && method === 'POST' && rest === '/spaces/promote') {
      const rawBody = await readJsonBody(req)
      if (
        rawBody &&
        typeof rawBody === 'object' &&
        !Array.isArray(rawBody) &&
        (rawBody as Record<string, unknown>).scope === 'shared_studio'
      ) {
        throw new HttpError(
          403,
          'bridge_daemon_token_required',
          'Project-scoped lease token cannot promote files into container-wide shared_studio space',
        )
      }
      const result = await store.promoteProjectFileFromBridge(
        projectId,
        rawBody,
        config.maxUploadBytes,
      )
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (await tryRouteBridgeProjectFiles(ctx, projectId, method, rest, url, req, res)) return

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      const bridgePage = {
        ...page,
        events: page.events.filter((evt) => evt.payload.kind !== 'turn_status'),
      }
      await sendJsonAndMeter(res, 200, bridgePage, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesOut: outBytes }),
      )
      return
    }

    if (method === 'GET' && rest === '/events/stream') {
      await store.getProjectOrThrow(projectId)
      const afterSeq = parseCursor(url, req)
      openSseStream(ctx, projectId, afterSeq, req, res)
      return
    }

    if (await tryRouteBridgeProjectFeedback(ctx, projectId, method, rest, req, res)) return

    if (method === 'POST' && rest === '/spaces') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await createSpaceFromBridge(store, accessGate, projectId, agentId, await readJsonBody(req))
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'POST' && (rest === '/events' || rest === '/ui-components')) {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      let input = rawBody
      if (rest === '/ui-components') {
        const { idempotencyKey, ...component } = EmitUiComponentRequestSchema.parse(rawBody)
        const interactive = component.interactive ??
          !['report', 'artifact', 'space_entry'].includes(component.componentType)
        input = { idempotencyKey, payload: { kind: 'ui_component', ...component, interactive } }
      }
      const result = await store.postAgentEvent(projectId, agentId, input)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      const k = result.event.payload.kind
      if (
        !result.deduplicated &&
        (k === 'text' || k === 'card' || k === 'annotation_resolution' || k === 'ui_component')
      ) {
        accessGate.clearTurnInFlight(projectId)
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (await tryRouteBridgeArtifacts(ctx, projectId, rest, method, url, req, res)) {
      return
    }

    if (method === 'POST' && rest === '/deliverables') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const docCiSummary = await evaluateAndRefreshDocCiForPublish(store, { projectId, rawBody })
      const result = await store.publishDeliverables(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      accessGate.clearTurnInFlight(projectId)
      businessSyncReporter.notifyMutation()
      sendJson(res, 201, docCiSummary ? { ...result, docCiSummary } : result)
      return
    }

    if (method === 'POST' && rest === '/vault-proposals') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.proposeVault(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'POST' && rest === '/unlock-upload') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.unlockUpload(projectId, agentId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/studio-status') {
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.updateStudioStatus(projectId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      if (
        result.studioStatus.state === 'idle' ||
        result.studioStatus.coordinatorStage === null ||
        result.studioStatus.coordinatorStage === 'replying' ||
        result.studioStatus.coordinatorStage === 'dispatching'
      ) {
        accessGate.clearTurnInFlight(projectId)
      }
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/approval-receipt') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.recordApprovalReceipt(projectId, agentId, await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/worker-leases/acquire') {
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.acquireWorkerDispatchLease(projectId, rawBody, {
        dailyCapEvaluator: (subj, pid, client) =>
          accessGate.evaluateDailyCapForLane(
            subj,
            pid,
            subj.startsWith('gst_'),
            config.operatorSubjects.includes(subj),
            client,
          ),
      })
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const workerLeaseReleaseMatch = rest.match(/^\/worker-leases\/([^/]+)\/release$/)
    if (method === 'POST' && workerLeaseReleaseMatch) {
      const dispatchId = decodePathParam(workerLeaseReleaseMatch[1]!)
      const rawBody = await readJsonBody(req).catch(() => ({}))
      const result = await store.releaseWorkerDispatchLease(projectId, dispatchId, rawBody)
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/usage') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.reportProjectUsage(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      businessSyncReporter.notifyMutation()
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    if (method === 'GET' && rest === '/annotations') {
      const result = await store.listAnnotations(projectId, parseAnnotationQuery(url))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/annotations/resolve') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.resolveAnnotationsAsBridge(
        projectId,
        agentId,
        rawBody,
      )
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const bridgeAnnotationPatchMatch = rest.match(/^\/annotations\/([^/]+)$/)
    if (method === 'PATCH' && bridgeAnnotationPatchMatch) {
      const annotationId = decodePathParam(bridgeAnnotationPatchMatch[1]!)
      const result = await store.updateAnnotationAsBridge(
        projectId,
        annotationId,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return
    }

    throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
}
