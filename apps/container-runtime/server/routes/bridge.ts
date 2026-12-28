import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  ABP_PROTOCOL_VERSION,
  SandboxAreaSchema,
  type ProjectStatus,
} from '@agentrouter-top/container-protocol'
import {
  dispatchCanvasFocus,
  emitFeedbackTraceEvent,
} from '../domains/feedback/canvas-focus-service.ts'
import { createBridgeFeedback } from '../domains/feedback/feedback-repo.ts'
import {
  normalizeSafeUploadRelativePath,
  validateSafeNodeName,
} from '../domains/spaces/tree-crud-schemas.ts'
import { HttpError } from '../errors.ts'
import { getTelemetrySummary } from '../telemetry.ts'
import { tryRouteBridgeArtifacts } from './artifacts.ts'
import {
  contentDisposition,
  decodeHeaderValue,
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
  readRawBody,
  sendJson,
  sendJsonAndMeter,
  type RouteContext,
} from './helpers.ts'

export async function routeBridge(
  ctx: RouteContext,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const { config, store, accessGate, businessSyncReporter } = ctx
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
      const summary = await getTelemetrySummary(store.pool, config)
      sendJson(res, 200, summary)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/telemetry/traffic') {
      const trafficSummary = await store.getProjectTrafficSummary(parseTrafficQuery(url))
      sendJson(res, 200, trafficSummary)
      return
    }

    if (method === 'POST' && pathname === '/api/bridge/v1/executors/heartbeat') {
      const result = await store.recordExecutorHeartbeat(await readJsonBody(req))
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && pathname === '/api/bridge/v1/workers/heartbeat') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const result = await store.recordWorkerHeartbeat(await readJsonBody(req), agentId)
      sendJson(res, 200, result)
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/workers') {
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

    if (method === 'POST' && pathname === '/api/bridge/v1/feedback') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const bodyObj =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null
      const candidateProjectId =
        typeof bodyObj?.projectId === 'string' && bodyObj.projectId.trim()
          ? bodyObj.projectId.trim()
          : null
      const resolvedProject = candidateProjectId
        ? await store.getProjectOrThrow(candidateProjectId).catch(() => null)
        : null
      const result = await createBridgeFeedback(store.pool, {
        rawBody,
        agentId,
        subject: resolvedProject?.subject ?? null,
      })
      const event =
        !result.deduplicated && !result.silent && resolvedProject
          ? await emitFeedbackTraceEvent(store, {
              projectId: resolvedProject.id,
              feedbackId: result.feedback.id,
              agentId,
            })
          : null
      if (resolvedProject) {
        await store.recordProjectTrafficAsync(resolvedProject.id, {
          bridgeEventsBytesIn: reqBytes,
        })
      }
      sendJson(res, result.deduplicated ? 200 : 201, {
        ok: true,
        feedback: result.feedback,
        event,
        deduplicated: result.deduplicated,
      })
      return
    }

    if (method === 'GET' && pathname === '/api/bridge/v1/projects') {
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
      const limit = Number(url.searchParams.get('limit') ?? '50')
      const projects = await store.listProjectsForBridge(statuses, Number.isFinite(limit) ? limit : 50)
      sendJson(res, 200, { projects })
      return
    }

    const bridgeSpaceFileMatch = pathname.match(/^\/api\/bridge\/v1\/spaces\/files\/([^/]+)\/content$/)
    if (method === 'GET' && bridgeSpaceFileMatch) {
      const fileId = decodePathParam(bridgeSpaceFileMatch[1]!)
      const { meta, bytes } = await store.getSpaceFileForBridge(fileId)
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
      return
    }

    const match = pathname.match(/^\/api\/bridge\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!match) {
      throw new HttpError(404, 'not_found', `Bridge route not found: ${method} ${pathname}`)
    }
    const projectId = decodePathParam(match[1]!)
    const rest = match[2] ?? ''
    const headerLeaseEpoch = extractLeaseEpochHeader(req)

    if (method === 'POST' && rest === '/claim') {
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
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/heartbeat') {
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
      sendJson(res, 200, result)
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
      await store.assertLeaseEpochForMutation(projectId, headerLeaseEpoch)
      const execMeta = extractExecutorHeaders(req)
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.updateHandoffSummary(projectId, execMeta.executorId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/release') {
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

    // Mutating project bridge endpoints enforce monotonic X-Lease-Epoch fencing (409 stale_lease_epoch).
    // Backwards-compatible when X-Lease-Epoch is omitted and AR_STRICT_LEASE_FENCING=false (default).
    // Accounting (`/usage`) and worker-lease release are exempt from strict-missing header rejections
    // so handover never drops already-consumed usage telemetry, while still rejecting explicitly stale epochs.
    if (method !== 'GET' && method !== 'HEAD') {
      const isAccountingOrCleanup =
        rest === '/usage' || rest.startsWith('/worker-leases/')
      await store.assertLeaseEpochForMutation(
        projectId,
        headerLeaseEpoch,
        isAccountingOrCleanup ? { strictOverride: false } : undefined,
      )
    }

    if (method === 'GET' && rest === '/sandbox') {
      const manifest = await store.getSandboxManifest(projectId)
      await sendJsonAndMeter(res, 200, manifest, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'GET' && rest === '/spaces') {
      const spaces = await store.getProjectSpacesForBridge(projectId)
      await sendJsonAndMeter(res, 200, spaces, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'POST' && rest === '/spaces/promote') {
      const result = await store.promoteProjectFileFromBridge(
        projectId,
        await readJsonBody(req),
        config.maxUploadBytes,
      )
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return
    }

    const spaceTextReadMatch = rest.match(/^\/space\/files\/([^/]+)\/text$/)
    if (method === 'GET' && spaceTextReadMatch) {
      const fileId = decodePathParam(spaceTextReadMatch[1]!)
      const startLineRaw = url.searchParams.get('startLine')
      const endLineRaw = url.searchParams.get('endLine')
      const startLine = startLineRaw ? Number(startLineRaw) : undefined
      const endLine = endLineRaw ? Number(endLineRaw) : undefined
      const result = await store.readCloudSpaceTextFile(projectId, fileId, {
        ...(startLine !== undefined && Number.isFinite(startLine) ? { startLine } : {}),
        ...(endLine !== undefined && Number.isFinite(endLine) ? { endLine } : {}),
      })
      await sendJsonAndMeter(res, 200, result, (outBytes) =>
        store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }),
      )
      return
    }

    if (method === 'PUT' && rest === '/space/files') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const agentLane = headerStr(req, 'x-agent-lane')?.trim() || undefined
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.writeCloudSpaceTextFile(
        projectId,
        agentId,
        rawBody,
        config.maxUploadBytes,
        agentLane,
        config.maxProjectStorageBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, result.created ? 201 : 200, result)
      return
    }

    if (method === 'POST' && rest === '/space/organize') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.organizeProjectFiles(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const spaceTextPatchMatch = rest.match(/^\/space\/files\/([^/]+)$/)
    if (method === 'PATCH' && spaceTextPatchMatch) {
      const fileId = decodePathParam(spaceTextPatchMatch[1]!)
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const agentLane = headerStr(req, 'x-agent-lane')?.trim() || undefined
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.patchCloudSpaceTextFile(
        projectId,
        fileId,
        agentId,
        rawBody,
        config.maxUploadBytes,
        agentLane,
        config.maxProjectStorageBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    const extRefContentMatch = rest.match(/^\/external-refs\/([^/]+)\/files\/([^/]+)\/content$/)
    if (method === 'GET' && extRefContentMatch) {
      const refId = decodePathParam(extRefContentMatch[1]!)
      const fileId = decodePathParam(extRefContentMatch[2]!)
      const { meta, bytes } = await store.externalRefs.getExternalRefDownload(
        projectId,
        refId,
        fileId,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesOut: bytes.byteLength })
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'X-External-Ref-ReadOnly': '1',
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
      return
    }

    const fileContentMatch =
      rest.match(/^\/sandbox\/files\/([^/]+)\/content$/) ??
      rest.match(/^\/files\/([^/]+)\/(?:content|download)$/)
    if (method === 'GET' && fileContentMatch) {
      const fileId = decodePathParam(fileContentMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId)
      await store.recordProjectTrafficAsync(projectId, { fileBytesOut: bytes.byteLength })
      res.writeHead(200, {
        'Content-Type': meta.mimeType,
        'Content-Length': String(bytes.byteLength),
        'X-Content-Sha256': meta.sha256,
        'Content-Disposition': contentDisposition(meta.filename),
      })
      res.end(Buffer.from(bytes))
      return
    }

    if (method === 'POST' && (rest === '/sandbox/files' || rest === '/files')) {
      const bytes = await readRawBody(req, config.maxUploadBytes)
      const area = SandboxAreaSchema.parse(headerStr(req, 'x-sandbox-area') ?? 'deliverables')
      const rawPathHeader = decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? '')
      const rawFilenameHeader = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()
      const validatedFilenameHeader = rawFilenameHeader
        ? validateSafeNodeName(rawFilenameHeader, 256)
        : undefined
      const relPath = normalizeSafeUploadRelativePath(rawPathHeader, validatedFilenameHeader)
      const filename =
        validatedFilenameHeader ?? validateSafeNodeName(relPath.split('/').pop() || 'file', 256)
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const versionHeader = headerStr(req, 'x-sandbox-version')
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const meta = await store.uploadFile({
        projectId,
        area,
        relativePath: relPath,
        filename,
        mimeType,
        version: versionHeader ? decodeHeaderValue(versionHeader) : undefined,
        uploadedBy: 'agent',
        agentId,
        data: bytes,
        expectedSha256,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
      })

      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
      const { unchanged, created, ...fileMeta } = meta
      sendJson(res, unchanged || created === false ? 200 : 201, {
        file: {
          ...fileMeta,
          downloadPath: `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files/${encodeURIComponent(fileMeta.id)}/content`,
        },
        ...(unchanged ? { unchanged: true } : {}),
      })
      return
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const limit = Number(url.searchParams.get('limit') ?? '100')
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
      })
      await sendJsonAndMeter(res, 200, page, (outBytes) =>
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

    if (method === 'POST' && rest === '/canvas-focus') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await dispatchCanvasFocus(store, {
        projectId,
        agentId,
        rawBody,
      })
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, 200, result)
      return
    }

    if (method === 'POST' && rest === '/feedback') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const project = await store.getProjectOrThrow(projectId)
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await createBridgeFeedback(store.pool, {
        rawBody,
        urlProjectId: projectId,
        agentId,
        subject: project.subject,
      })
      const event =
        !result.deduplicated && !result.silent
          ? await emitFeedbackTraceEvent(store, {
              projectId: project.id,
              feedbackId: result.feedback.id,
              agentId,
            })
          : null
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      sendJson(res, result.deduplicated ? 200 : 201, {
        ok: true,
        feedback: result.feedback,
        event,
        deduplicated: result.deduplicated,
      })
      return
    }

    if (method === 'POST' && rest === '/events') {
      const agentId = headerStr(req, 'x-agent-id')?.trim() || undefined
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req)
      const result = await store.postAgentEvent(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      const k = result.event.payload.kind
      if (k === 'text' || k === 'card' || k === 'annotation_resolution') {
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
      const result = await store.publishDeliverables(projectId, agentId, rawBody)
      await store.recordProjectTrafficAsync(projectId, { bridgeEventsBytesIn: reqBytes })
      accessGate.clearTurnInFlight(projectId)
      businessSyncReporter.notifyMutation()
      sendJson(res, 201, result)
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
