// Project collection, metadata, README/versions, evidence-ledger, latest bundle ZIP,
// archive/unarchive, master-doc, usage, and purge routes.

import type { IncomingMessage, ServerResponse } from 'node:http'
import { resolveSpacePreviewSurface } from '../../domains/artifacts/space-preview-surface.ts'
import { resolveShowcasePreviewPolicy } from '../../domains/showcase/showcase-repo.ts'
import { streamZipPackToHttpResponse } from '../../domains/artifacts/zip-pack.ts'
import {
  diffProjectRepoVersion,
  getProjectReadme,
  listProjectRepoVersions,
  restoreProjectRepoVersion,
  withPreviewKind,
  writeProjectReadme,
} from '../../domains/personal-space/index.ts'
import { parseEventsFormatParam, projectEventsForV2Stream } from '../../domains/projects/event-normalizer.ts'
import { getProjectEvidenceLedger } from '../../domains/projects/evidence-ledger-service.ts'
import { resolveLatestDeliverablesBundleForCustomer } from '../../domains/projects/latest-deliverables-bundle.ts'
import { shouldHideWorkingArea } from '../../domains/shared/types.ts'
import { getProjectFreshnessSnapshot } from '../../domains/signals/turn-sla-watchdog.ts'
import { resolveTrashRetentionDays } from '../../domains/spaces/trash-reaper.ts'
import { HttpError } from '../../errors.ts'
import {
  contentDisposition,
  decodePathParam,
  readJsonBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'
import { sendActiveProjectLimitError } from './slash-and-intake.ts'

export { tryRouteProjectCollection } from './project-collection.ts'

export async function tryRouteProjectEarlyEndpoints(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store } = ctx
  const { access } = customer

  if (method === 'GET' && rest === '') {
    const project = await store.getProjectOrThrow(projectId, access)
    const hideWorking = shouldHideWorkingArea(project, access)
    const [
      rawFiles,
      folders,
      externalRefs,
      { trashCount },
      hydration,
      { annotations },
      artifactListing,
    ] = await Promise.all([
      store.treeCrud.listProjectFilesWithTreeMeta(projectId, access, project),
      store.treeCrud.listProjectFolders(projectId, access, project),
      store.externalRefs.listExternalRefs(projectId, access, project),
      store.treeTrash.getTrashSummaryCounts(
        projectId,
        hideWorking,
        resolveTrashRetentionDays(process.env),
      ),
      store.getHydrationEvents(projectId, { limit: 250, expectedSubject: access, project }),
      store.listAnnotations(projectId, {}, access, project),
      store.artifacts.listArtifacts(projectId, {}, access, project),
    ])
    const files = rawFiles.map(withPreviewKind)
    const [freshness, previewSurface] = await Promise.all([
      getProjectFreshnessSnapshot(store.pool, project, {
        onlineTtlMs: config.executorOnlineTtlMs,
        hideWorking,
        visibleEvents: hydration.events,
      }),
      resolveSpacePreviewSurface({
        pool: store.pool,
        storage: store.storage,
        projectId: project.id,
        files,
        artifacts: artifactListing.artifacts,
        hideWorking,
        intakeData: project.intakeData,
        projectUpdatedAt: project.updatedAt,
        previewPolicy: resolveShowcasePreviewPolicy(config),
      }),
    ])
    sendJson(res, 200, {
      project,
      executorOnlineCount: freshness.executorOnlineCount,
      executorOnline: freshness.executorOnline,
      lastExecutorHeartbeatAt: freshness.lastExecutorHeartbeatAt,
      lastTurnProgressAt: freshness.lastTurnProgressAt,
      collaborationMode: project.collaborationMode ?? 'autonomous',
      files, folders, externalRefs, trashCount,
      artifacts: artifactListing.artifacts,
      artifactCounts: artifactListing.counts,
      artifactConfig: artifactListing.config,
      webPreviews: previewSurface.webPreviews,
      latestHtmlPreview: previewSurface.latestHtmlPreview,
      htmlPreviewCandidates: previewSurface.htmlPreviewCandidates,
      previewFeedbackSummary: previewSurface.previewFeedbackSummary,
      events: parseEventsFormatParam(url) === 'v2'
        ? projectEventsForV2Stream(hydration.events)
        : hydration.events.filter((evt) => evt.payload.kind !== 'turn_status'),
      annotations,
      lastEventSeq: hydration.lastEventSeq,
      hasOlderEvents: hydration.hasOlderEvents,
      oldestLoadedSeq: hydration.oldestLoadedSeq,
    })
    return true
  }

  if (method === 'GET' && rest === '/readme') {
    sendJson(res, 200, await getProjectReadme(store, projectId, access))
    return true
  }

  if (method === 'PUT' && rest === '/readme') {
    const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 4 * 1024 * 1024))
    const rawBody = await readJsonBody(req, jsonLimit)
    sendJson(res, 200, await writeProjectReadme(store, {
      projectId, expectedAccess: access, rawBody, createdBy: 'customer',
    }))
    return true
  }

  if (method === 'GET' && rest === '/versions') {
    sendJson(res, 200, await listProjectRepoVersions(store, projectId, access))
    return true
  }

  if (method === 'GET' && rest === '/evidence-ledger') {
    sendJson(res, 200, await getProjectEvidenceLedger(store, projectId, access))
    return true
  }

  if ((method === 'GET' || method === 'HEAD') && rest === '/deliverables/latest-bundle.zip') {
    const bundle = await resolveLatestDeliverablesBundleForCustomer(store, projectId, access)
    await streamZipPackToHttpResponse({
      res, method,
      downloadFilename: bundle.downloadFilename,
      entries: bundle.entries,
      limits: bundle.limits,
      extraHeaders: { 'X-Latest-Bundle-Excluded-Count': String(bundle.excludedCount) },
      onBeforeEnd: (outBytes) =>
        outBytes > 0 ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes }) : Promise.resolve(),
    })
    return true
  }

  return false
}

export async function tryRouteProjectLifecycleTail(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, accessGate } = ctx
  const { subject, access } = customer

  const versionDiffMatch = rest.match(/^\/versions\/([^/]+)\/diff$/)
  if (method === 'GET' && versionDiffMatch) {
    const versionId = decodePathParam(versionDiffMatch[1]!)
    sendJson(res, 200, await diffProjectRepoVersion(store, projectId, versionId, url.searchParams.get('compareTo'), access))
    return true
  }

  const versionRestoreMatch = rest.match(/^\/versions\/([^/]+)\/restore$/)
  if (method === 'POST' && versionRestoreMatch) {
    const versionId = decodePathParam(versionRestoreMatch[1]!)
    const result = await restoreProjectRepoVersion(store, projectId, versionId, access, {
      writeReadme: async (opts) => {
        const written = await writeProjectReadme(store, {
          projectId: opts.projectId,
          expectedAccess: opts.expectedAccess,
          rawBody: { markdown: opts.markdown, summary: opts.summary, createSnapshot: true },
          createdBy: opts.createdBy,
        })
        return { fileId: written.fileId, version: written.version, snapshot: written.snapshot }
      },
    })
    sendJson(res, 201, result)
    return true
  }

  if (method === 'PATCH' && rest === '') {
    sendJson(res, 200, await store.updateProjectTitle(projectId, access, await readJsonBody(req)))
    return true
  }

  if (method === 'PATCH' && rest === '/collaboration-mode') {
    sendJson(res, 200, await store.updateProjectCollaborationMode(projectId, access, await readJsonBody(req)))
    return true
  }

  if (method === 'POST' && rest === '/promote') {
    try {
      const rawBody = await readJsonBody(req).catch(() => ({}))
      sendJson(res, 200, await store.promoteProjectToSpace(projectId, access, rawBody))
    } catch (err) {
      if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
        await accessGate.recordExternalGateBlock({
          code: 'active_project_limit_reached', status: 403, subjectId: subject, projectId,
          scope: 'active_projects',
          current: Number(err.details?.activeCount ?? 0),
          limit: Number(err.details?.maxActiveProjects ?? 0),
          reason: 'promote_project_limit',
        })
        sendActiveProjectLimitError(res, err)
        return true
      }
      throw err
    }
    return true
  }

  if (method === 'POST' && rest === '/archive') {
    sendJson(res, 200, await store.archiveProject(projectId, access))
    return true
  }

  if (method === 'POST' && rest === '/unarchive') {
    try {
      sendJson(res, 200, await store.unarchiveProject(projectId, access))
    } catch (err) {
      if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
        await accessGate.recordExternalGateBlock({
          code: 'active_project_limit_reached', status: 403, subjectId: subject, projectId,
          scope: 'active_projects',
          current: Number(err.details?.activeCount ?? 0),
          limit: Number(err.details?.maxActiveProjects ?? 0),
          reason: 'unarchive_project_limit',
        })
        sendActiveProjectLimitError(res, err)
        return true
      }
      throw err
    }
    return true
  }

  if (method === 'GET' && rest === '/master-doc') {
    const manifestPath = url.searchParams.get('manifestPath')?.trim() || undefined
    sendJson(res, 200, await store.resolveProjectMasterDoc(projectId, access, {
      ...(manifestPath ? { manifestPath } : {}),
    }))
    return true
  }

  if (method === 'POST' && rest === '/master-doc/compile') {
    const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
    if (format !== 'docx' && format !== 'json') {
      throw new HttpError(400, 'invalid_compile_format', `Unsupported compile format: ${format}`)
    }
    const compiled = await store.compileProjectMasterDoc(projectId, access, await readJsonBody(req), {
      saveForJson: format === 'json', maxProjectStorageBytes: config.maxProjectStorageBytes,
    })
    if (format === 'json') {
      sendJson(res, 200, {
        file: compiled.file, downloadUrl: compiled.downloadUrl,
        manifestPath: compiled.manifestPath, title: compiled.title, version: compiled.version,
      })
      return true
    }
    await store.recordProjectTrafficAsync(projectId, { fileBytesOut: compiled.docxBuffer.byteLength })
    res.writeHead(200, {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Length': String(compiled.docxBuffer.byteLength),
      'X-Content-Type-Options': 'nosniff',
      'Content-Disposition': contentDisposition(compiled.filename),
      'Cache-Control': 'no-store',
      ...(compiled.file ? { 'X-Compiled-File-Id': compiled.file.id } : {}),
    })
    res.end(compiled.docxBuffer)
    return true
  }

  if (method === 'GET' && rest === '/usage') {
    sendJson(res, 200, await store.getProjectUsage(projectId, access))
    return true
  }

  if (method === 'DELETE' && rest === '/purge') {
    sendJson(res, 200, await store.purgeProject(projectId, access))
    return true
  }

  return false
}
