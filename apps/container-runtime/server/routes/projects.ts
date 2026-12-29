import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { z } from 'zod'
import { SafeRelativePathSchema, SandboxAreaSchema } from '@agentrouter-top/container-protocol'
import {
  buildStarterReadmeMarkdown,
  countOwnerPersonalSpaceFiles,
  diffProjectRepoVersion,
  enrichProjectsForList,
  getProjectReadme,
  hasOwnerPreferences,
  listProjectRepoVersions,
  restoreProjectRepoVersion,
  withPreviewKind,
  writeProjectReadme,
} from '../domains/personal-space/index.ts'
import { HttpError } from '../errors.ts'
import { shouldHideWorkingArea } from '../domains/shared/types.ts'
import { resolveTrashRetentionDays } from '../domains/spaces/trash-reaper.ts'
import {
  LifecycleBucketSchema,
  bucketToDefaultArea,
  normalizeSafeUploadRelativePath,
  validateSafeNodeName,
} from '../domains/spaces/tree-crud-schemas.ts'
import { isPinnedReadmeFile } from '../domains/spaces/tree-taxonomy.ts'
import { isActiveOrScriptableDownload } from '../domains/artifacts/html-sandbox.ts'
import { streamZipPackToHttpResponse } from '../domains/artifacts/zip-pack.ts'
import { resolveLatestDeliverablesBundleForCustomer } from '../domains/projects/latest-deliverables-bundle.ts'
import { tryRouteDocGovernance } from '../domains/projects/doc-governance-routes.ts'
import { getProjectEvidenceLedger } from '../domains/projects/evidence-ledger-service.ts'
import { tryRouteProjectArtifacts } from './artifacts.ts'
import { tryRouteProjectMeetings } from './meetings.ts'
import { tryRouteProjectShares } from './shares.ts'
import { tryRouteProjectTreeCrud } from './tree-crud.ts'
import { tryRouteProjectVoiceTranscribe } from './voice-transcribe.ts'
import { emitIntakeSubmittedTelemetry } from '../telemetry.ts'
import {
  MAX_VOICE_BYTES,
  PostCustomerMessageBodySchema,
  VOICE_MIME_EXT,
  contentDisposition,
  decodeHeaderValue,
  decodePathParam,
  headerStr,
  openSseStream,
  parseAnnotationQuery,
  parseCursor,
  readJsonBody,
  readJsonBodyWithBytes,
  readRawBody,
  resolveClientIp,
  sendJson,
  serveByteStreamWithRange,
  serveDocxExportResponse,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const CollaborationModeParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, 'collaborationMode must be a safe identifier')

export const SERVER_ALLOWED_SLASH_COMMANDS = Object.freeze([
  'swarm',
  'plan',
  'review',
  'brief',
  'compact',
  'clear',
] as const)

export type ServerSlashCommand = (typeof SERVER_ALLOWED_SLASH_COMMANDS)[number]

const SERVER_ALLOWED_SLASH_SET = new Set<string>(SERVER_ALLOWED_SLASH_COMMANDS)
const LEADING_SLASH_CMD_RE = /^(\s*)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,31})(?=$|\s)([\s\S]*)$/

export const SLASH_COMMAND_BLOCKED_MESSAGE =
  '该系统指令由平台统一托管，已安全拦截，不会发送至底层执行器'

export function parseServerLeadingSlashCommand(body: string): {
  kind: 'allowed' | 'blocked'
  command: string
  rawToken: string
  rest: string
} | null {
  const match = String(body ?? '').match(LEADING_SLASH_CMD_RE)
  if (!match) return null
  const rawToken = match[2] ?? ''
  const command = rawToken.slice(1).toLowerCase()
  const rest = (match[3] ?? '').trim()
  return {
    kind: SERVER_ALLOWED_SLASH_SET.has(command) ? 'allowed' : 'blocked',
    command,
    rawToken,
    rest,
  }
}

export function validateCustomerMessageSlashCommand(
  body: string,
  rawSlashCommand?: unknown,
):
  | { ok: true; slashCommand: ServerSlashCommand | null }
  | { ok: false; command: string; message: string } {
  const normalizedRaw =
    typeof rawSlashCommand === 'string' && rawSlashCommand.trim()
      ? rawSlashCommand.trim().replace(/^\/+/, '').toLowerCase()
      : null

  if (normalizedRaw !== null && !SERVER_ALLOWED_SLASH_SET.has(normalizedRaw)) {
    return {
      ok: false,
      command: `/${normalizedRaw}`,
      message: SLASH_COMMAND_BLOCKED_MESSAGE,
    }
  }

  const parsed = parseServerLeadingSlashCommand(body)
  if (parsed?.kind === 'blocked') {
    return {
      ok: false,
      command: parsed.rawToken.toLowerCase(),
      message: SLASH_COMMAND_BLOCKED_MESSAGE,
    }
  }
  if (parsed?.kind === 'allowed') {
    if (normalizedRaw && normalizedRaw !== parsed.command) {
      return {
        ok: false,
        command: `/${normalizedRaw}`,
        message: SLASH_COMMAND_BLOCKED_MESSAGE,
      }
    }
    return { ok: true, slashCommand: parsed.command as ServerSlashCommand }
  }
  if (normalizedRaw) {
    return { ok: true, slashCommand: normalizedRaw as ServerSlashCommand }
  }
  return { ok: true, slashCommand: null }
}

const LowRatingFollowupBodySchema = z.object({
  rating: z.number().int().min(1).max(3),
  ratingEventId: z.string().trim().min(1).max(128).optional(),
})

export function buildLowRatingFollowupText(rating: number): string {
  const clamped = Math.max(1, Math.min(3, Math.round(rating)))
  return `看到你刚给了 ${clamped}/5 分，方便直接告诉我哪里不够顺手吗？截个图丢给我也行，我帮你整理反馈给平台团队。`
}

const IntakeNotifyBodySchema = z.object({
  batchId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'batchId must be a safe ASCII identifier'),
  fileCount: z.number().int().min(0).max(100_000).optional().default(0),
  totalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().default(0),
  entry: z.enum(['concierge_drop', 'drop', 'workspace']).optional().default('concierge_drop'),
})

const INTAKE_NOTIFY_WINDOW_MS = 60_000
const INTAKE_NOTIFY_MAX_PER_WINDOW = 5
const INTAKE_NOTIFY_MAX_KEYS = 2_000
const intakeNotifyTimestamps = new Map<string, number[]>()

function consumeIntakeNotifyRateLimit(key: string, nowMs = Date.now()): boolean {
  const cutoff = nowMs - INTAKE_NOTIFY_WINDOW_MS
  const existing = intakeNotifyTimestamps.get(key)
  const recent = existing ? existing.filter((ts) => ts > cutoff) : []
  if (recent.length >= INTAKE_NOTIFY_MAX_PER_WINDOW) {
    intakeNotifyTimestamps.set(key, recent)
    return false
  }
  if (!existing && intakeNotifyTimestamps.size >= INTAKE_NOTIFY_MAX_KEYS) {
    for (const [k, list] of intakeNotifyTimestamps) {
      if (list.every((ts) => ts <= cutoff)) {
        intakeNotifyTimestamps.delete(k)
      }
      if (intakeNotifyTimestamps.size < INTAKE_NOTIFY_MAX_KEYS) break
    }
    if (intakeNotifyTimestamps.size >= INTAKE_NOTIFY_MAX_KEYS) {
      const oldestKey = intakeNotifyTimestamps.keys().next().value
      if (oldestKey !== undefined) intakeNotifyTimestamps.delete(oldestKey)
    }
  }
  recent.push(nowMs)
  intakeNotifyTimestamps.set(key, recent)
  return true
}

function sendActiveProjectLimitError(res: ServerResponse, err: HttpError): void {
  sendJson(res, 403, {
    error: 'active_project_limit_reached',
    code: 'active_project_limit_reached',
    message: err.message,
    activeCount: Number(err.details?.activeCount ?? 0),
    archivedCount: Number(err.details?.archivedCount ?? 0),
    maxActiveProjects: Number(err.details?.maxActiveProjects ?? 0),
    ...(err.details?.featureKey ? { featureKey: String(err.details.featureKey) } : {}),
    ...(err.details?.currentPlanId !== undefined
      ? { currentPlanId: err.details.currentPlanId }
      : {}),
    ...(err.details?.currentPlanName !== undefined
      ? { currentPlanName: err.details.currentPlanName }
      : {}),
    ...(err.details?.requiredPlanId !== undefined
      ? { requiredPlanId: err.details.requiredPlanId }
      : {}),
    ...(err.details?.requiredPlanName !== undefined
      ? { requiredPlanName: err.details.requiredPlanName }
      : {}),
    ...(err.details?.upgradeSuggested !== undefined
      ? { upgradeSuggested: Boolean(err.details.upgradeSuggested) }
      : {}),
  })
}

export async function tryRouteCustomerProjects(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  method: string,
  pathname: string,
  url: URL,
  req: IncomingMessage,
  res: ServerResponse,
  routeOptions: { isV5AliasRoute?: boolean } = {},
): Promise<boolean> {
  const { config, store, accessGate } = ctx
  const { identity, subject, isGuest, isOperator, isExplicitOperator, access } = customer
    if (await tryRouteDocGovernance(ctx, customer, method, pathname, req, res)) {
      return true
    }
    if (method === 'GET' && pathname === '/api/container/v1/projects') {
      const rawProjects = await store.listProjectsForAccess(access)
      const projectQuota = await store.getProjectQuotaForAccess(access)
      const projects = await enrichProjectsForList(store, rawProjects, access)
      sendJson(res, 200, { projects, projectQuota })
      return true
    }

    if (method === 'POST' && pathname === '/api/container/v1/projects') {
      try {
        const rawBody = await readJsonBody(req)
        const rawObj =
          rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
            ? (rawBody as Record<string, unknown>)
            : null

        const description =
          typeof rawObj?.description === 'string' && rawObj.description.trim()
            ? rawObj.description.trim().slice(0, 4000)
            : undefined
        const initialPrompt =
          typeof rawObj?.initialPrompt === 'string' && rawObj.initialPrompt.trim()
            ? rawObj.initialPrompt.trim().slice(0, 4000)
            : undefined
        const zeroFile = rawObj?.zeroFile === true
        const explicitInitReadme =
          typeof rawObj?.initReadme === 'boolean' ? rawObj.initReadme : undefined

        let createPayload: unknown = rawBody
        if (rawObj && (description !== undefined || initialPrompt !== undefined || zeroFile)) {
          const baseIntake =
            rawObj.intakeData &&
            typeof rawObj.intakeData === 'object' &&
            !Array.isArray(rawObj.intakeData)
              ? (rawObj.intakeData as Record<string, unknown>)
              : {}
          createPayload = {
            ...rawObj,
            intakeData: {
              ...baseIntake,
              ...(description !== undefined && baseIntake.description === undefined
                ? { description }
                : {}),
              ...(initialPrompt !== undefined && baseIntake.initialPrompt === undefined
                ? { initialPrompt }
                : {}),
              ...(zeroFile && baseIntake.zeroFile === undefined ? { zeroFile: true } : {}),
            },
          }
        }

        const created = await store.createProject(access, createPayload, identity.name)

        const hasStarterTemplate = Boolean(rawObj?.starterTemplate)
        const intakeEntry =
          created.project.intakeData && typeof created.project.intakeData.entry === 'string'
            ? created.project.intakeData.entry
            : undefined
        const isLegacyBlankOrFinance =
          intakeEntry === 'finance_starter' || intakeEntry === 'blank_project'

        const shouldInitReadme =
          explicitInitReadme === false
            ? false
            : hasStarterTemplate || isLegacyBlankOrFinance
              ? false
              : Boolean(
                  routeOptions.isV5AliasRoute ||
                    explicitInitReadme === true ||
                    zeroFile ||
                    description !== undefined ||
                    initialPrompt !== undefined,
                )

        let readmeMeta: { fileId: string; version: string; updatedAt: string } | null = null
        let ownerHasPreferences = false
        if (shouldInitReadme) {
          const personalFileCount = await countOwnerPersonalSpaceFiles(store, subject)
          ownerHasPreferences = await hasOwnerPreferences(store, subject)
          const starterMarkdown = buildStarterReadmeMarkdown({
            title: created.project.title,
            description,
            initialPrompt,
            personalFileCount,
            zeroFile: zeroFile || personalFileCount === 0,
            hasPreferences: ownerHasPreferences,
          })
          const written = await writeProjectReadme(store, {
            projectId: created.project.id,
            expectedAccess: access,
            rawBody: {
              markdown: starterMarkdown,
              version: 'v0.1',
              summary:
                zeroFile || personalFileCount === 0
                  ? '零参考件直接立项，初始化工程仓库与 README.md'
                  : '初始化工程仓库与项目简报 README.md',
              createSnapshot: true,
            },
            createdBy: 'system',
          })
          readmeMeta = {
            fileId: written.fileId,
            version: written.version,
            updatedAt: written.updatedAt,
          }
        }

        const responseProject = readmeMeta
          ? ((await enrichProjectsForList(store, [created.project], access))[0] ?? created.project)
          : created.project

        sendJson(
          res,
          201,
          created.starterFile
            ? {
                project: responseProject,
                starterFile: created.starterFile,
                openingEvent: created.openingEvent,
                ...(readmeMeta ? { readme: readmeMeta, hasPreferences: ownerHasPreferences } : {}),
              }
            : {
                project: responseProject,
                ...(readmeMeta ? { readme: readmeMeta, hasPreferences: ownerHasPreferences } : {}),
              },
        )
      } catch (err) {
        if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
          await accessGate.recordExternalGateBlock({
            code: 'active_project_limit_reached',
            status: 403,
            subjectId: subject,
            scope: 'active_projects',
            current: Number(err.details?.activeCount ?? 0),
            limit: Number(err.details?.maxActiveProjects ?? 0),
            reason: 'create_project_limit',
          })
          sendActiveProjectLimitError(res, err)
          return true
        }
        throw err
      }
      return true
    }

    const projectMatch = pathname.match(/^\/api\/container\/v1\/projects\/([^/]+)(\/.*)?$/)
    if (!projectMatch) {
      return false
    }
    const projectId = decodePathParam(projectMatch[1]!)
    const rest = projectMatch[2] ?? ''

    if (method === 'GET' && rest === '') {
      const project = await store.getProjectOrThrow(projectId, access)
      const hideWorking = shouldHideWorkingArea(project, access)
      const files = (await store.treeCrud.listProjectFilesWithTreeMeta(projectId, access)).map(
        withPreviewKind,
      )
      const folders = await store.treeCrud.listProjectFolders(projectId, access)
      const externalRefs = await store.externalRefs.listExternalRefs(projectId, access)
      const { trashCount } = await store.treeTrash.getTrashSummaryCounts(
        projectId,
        hideWorking,
        resolveTrashRetentionDays(process.env),
      )
      const hydration = await store.getHydrationEvents(projectId, {
        limit: 250,
        expectedSubject: access,
      })
      const { annotations } = await store.listAnnotations(projectId, {}, access)
      const artifactListing = await store.artifacts.listArtifacts(projectId, {}, access)
      sendJson(res, 200, {
        project,
        collaborationMode: project.collaborationMode ?? 'autonomous',
        files,
        folders,
        externalRefs,
        trashCount,
        artifacts: artifactListing.artifacts,
        artifactCounts: artifactListing.counts,
        artifactConfig: artifactListing.config,
        events: hydration.events,
        annotations,
        lastEventSeq: hydration.lastEventSeq,
        hasOlderEvents: hydration.hasOlderEvents,
        oldestLoadedSeq: hydration.oldestLoadedSeq,
      })
      return true
    }

    if (method === 'GET' && rest === '/readme') {
      const result = await getProjectReadme(store, projectId, access)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'PUT' && rest === '/readme') {
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 4 * 1024 * 1024))
      const rawBody = await readJsonBody(req, jsonLimit)
      const result = await writeProjectReadme(store, {
        projectId,
        expectedAccess: access,
        rawBody,
        createdBy: 'customer',
      })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && rest === '/versions') {
      const result = await listProjectRepoVersions(store, projectId, access)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && rest === '/evidence-ledger') {
      const snapshot = await getProjectEvidenceLedger(store, projectId, access)
      sendJson(res, 200, snapshot)
      return true
    }

    if ((method === 'GET' || method === 'HEAD') && rest === '/deliverables/latest-bundle.zip') {
      const bundle = await resolveLatestDeliverablesBundleForCustomer(store, projectId, access)
      await streamZipPackToHttpResponse({
        res,
        method,
        downloadFilename: bundle.downloadFilename,
        entries: bundle.entries,
        limits: bundle.limits,
        extraHeaders: {
          'X-Latest-Bundle-Excluded-Count': String(bundle.excludedCount),
        },
        onBeforeEnd: (outBytes) =>
          outBytes > 0
            ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes })
            : Promise.resolve(),
      })
      return true
    }

    if (await tryRouteProjectArtifacts(ctx, customer, projectId, rest, method, url, req, res)) {
      return true
    }

    if (await tryRouteProjectShares(ctx, customer, projectId, rest, method, req, res)) {
      return true
    }

    if (await tryRouteProjectTreeCrud(ctx, customer, projectId, rest, method, url, req, res)) {
      return true
    }

    if (await tryRouteProjectVoiceTranscribe(ctx, customer, projectId, rest, method, req, res)) {
      return true
    }

    if (await tryRouteProjectMeetings(ctx, customer, projectId, rest, method, url, req, res)) {
      return true
    }

    const versionDiffMatch = rest.match(/^\/versions\/([^/]+)\/diff$/)
    if (method === 'GET' && versionDiffMatch) {
      const versionId = decodePathParam(versionDiffMatch[1]!)
      const compareTo = url.searchParams.get('compareTo')
      const result = await diffProjectRepoVersion(store, projectId, versionId, compareTo, access)
      sendJson(res, 200, result)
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
            rawBody: {
              markdown: opts.markdown,
              summary: opts.summary,
              createSnapshot: true,
            },
            createdBy: opts.createdBy,
          })
          return {
            fileId: written.fileId,
            version: written.version,
            snapshot: written.snapshot,
          }
        },
      })
      sendJson(res, 201, result)
      return true
    }

    if (method === 'PATCH' && rest === '') {
      const result = await store.updateProjectTitle(projectId, access, await readJsonBody(req))
      sendJson(res, 200, result)
      return true
    }

    if (method === 'PATCH' && rest === '/collaboration-mode') {
      const result = await store.updateProjectCollaborationMode(
        projectId,
        access,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/archive') {
      const result = await store.archiveProject(projectId, access)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/unarchive') {
      try {
        const result = await store.unarchiveProject(projectId, access)
        sendJson(res, 200, result)
      } catch (err) {
        if (err instanceof HttpError && err.code === 'active_project_limit_reached') {
          await accessGate.recordExternalGateBlock({
            code: 'active_project_limit_reached',
            status: 403,
            subjectId: subject,
            projectId,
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
      const result = await store.resolveProjectMasterDoc(projectId, access, {
        ...(manifestPath ? { manifestPath } : {}),
      })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/master-doc/compile') {
      const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
      if (format !== 'docx' && format !== 'json') {
        throw new HttpError(400, 'invalid_compile_format', `Unsupported compile format: ${format}`)
      }
      const compiled = await store.compileProjectMasterDoc(
        projectId,
        access,
        await readJsonBody(req),
        {
          saveForJson: format === 'json',
          maxProjectStorageBytes: config.maxProjectStorageBytes,
        },
      )
      if (format === 'json') {
        sendJson(res, 200, {
          file: compiled.file,
          downloadUrl: compiled.downloadUrl,
          manifestPath: compiled.manifestPath,
          title: compiled.title,
          version: compiled.version,
        })
        return true
      }
      await store.recordProjectTrafficAsync(projectId, {
        fileBytesOut: compiled.docxBuffer.byteLength,
      })
      res.writeHead(200, {
        'Content-Type':
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        'Content-Length': String(compiled.docxBuffer.byteLength),
        'X-Content-Type-Options': 'nosniff',
        'Content-Disposition': contentDisposition(compiled.filename),
        'Cache-Control': 'no-store',
        ...(compiled.file ? { 'X-Compiled-File-Id': compiled.file.id } : {}),
      })
      res.end(compiled.docxBuffer)
      return true
    }

    if (method === 'GET' && rest === '/annotations') {
      const result = await store.listAnnotations(projectId, parseAnnotationQuery(url), access)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/annotations') {
      const result = await store.createAnnotation(
        projectId,
        access,
        identity.name,
        await readJsonBody(req),
      )
      sendJson(res, 201, result)
      return true
    }

    if (method === 'POST' && rest === '/annotations/batch') {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      const isManualRelease = existingProj.deliveryReleaseMode === 'manual_release'
      await accessGate.assertAiTurnAllowed({
        projectId,
        subject,
        clientIp: resolveClientIp(req),
        isGuest,
        isOperator: isExplicitOperator,
        skipConcurrentTurnLock: isManualRelease,
        studioStatus: existingProj.studioStatus,
      })
      const result = await store.createAnnotationBatch(
        projectId,
        access,
        identity.name,
        await readJsonBody(req),
      )
      if (!isManualRelease) {
        accessGate.markTurnInFlight(projectId)
      }
      sendJson(res, 201, result)
      return true
    }

    const customerAnnotationPatchMatch = rest.match(/^\/annotations\/([^/]+)$/)
    if (method === 'PATCH' && customerAnnotationPatchMatch) {
      const annotationId = decodePathParam(customerAnnotationPatchMatch[1]!)
      const result = await store.updateAnnotationAsCustomer(
        projectId,
        annotationId,
        access,
        await readJsonBody(req),
      )
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && rest === '/files') {
      const project = await store.getProjectOrThrow(projectId, access)
      const hideWorking = shouldHideWorkingArea(project, access)
      const files = (await store.treeCrud.listProjectFilesWithTreeMeta(projectId, access)).map(
        withPreviewKind,
      )
      const folders = await store.treeCrud.listProjectFolders(projectId, access)
      const externalRefs = await store.externalRefs.listExternalRefs(projectId, access)
      const { trashCount } = await store.treeTrash.getTrashSummaryCounts(
        projectId,
        hideWorking,
        resolveTrashRetentionDays(process.env),
      )
      sendJson(res, 200, { files, folders, externalRefs, trashCount })
      return true
    }

    if (method === 'POST' && rest === '/files') {
      const relPath = normalizeSafeUploadRelativePath(
        decodeHeaderValue(headerStr(req, 'x-sandbox-path') ?? '') || 'input.bin',
      )
      const rawFilename =
        decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '') ||
        relPath.split('/').pop() ||
        'input.bin'
      const filename = validateSafeNodeName(rawFilename, 260)
      if (isPinnedReadmeFile({ filename, path: relPath })) {
        throw new HttpError(
          400,
          'cannot_replace_readme',
          '工程主简报 README.md 受保护，请使用简报编辑入口更新',
        )
      }
      const mimeType = headerStr(req, 'x-sandbox-mime-type') ?? 'application/octet-stream'
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')
      const requestedArea = headerStr(req, 'x-sandbox-area')?.trim()
      const rawBucket = headerStr(req, 'x-sandbox-bucket')?.trim()
      const explicitBucket = rawBucket ? LifecycleBucketSchema.parse(rawBucket) : undefined
      const rawCollision = headerStr(req, 'x-sandbox-collision')?.trim().toLowerCase()
      const collisionMode =
        rawCollision === 'ask' || rawCollision === 'replace' || rawCollision === 'copy'
          ? rawCollision
          : undefined
      const area = explicitBucket
        ? bucketToDefaultArea(explicitBucket)
        : isExplicitOperator && requestedArea === 'working'
          ? SandboxAreaSchema.parse('working')
          : 'inputs'
      const rawContentLength = headerStr(req, 'content-length')?.trim()
      const parsedLength =
        rawContentLength !== undefined && rawContentLength !== '' ? Number(rawContentLength) : NaN
      const declaredBytes =
        Number.isFinite(parsedLength) && parsedLength >= 0 ? parsedLength : undefined

      let finalRelPath = relPath
      let finalFilename = filename
      if (explicitBucket || collisionMode) {
        const decision = await store.treeCrud.resolveUploadCollision({
          projectId,
          expectedAccess: access,
          relativePath: relPath,
          filename,
          mimeType,
          area,
          explicitBucket,
          collisionMode: collisionMode ?? 'copy',
        })
        if (decision.action === 'replace') {
          const replaced = await store.treeCrud.replaceFileStream({
            projectId,
            fileId: decision.existingFileId,
            expectedAccess: access,
            filename,
            mimeType,
            expectedSha256,
            stream: req,
            maxFileBytes: config.maxUploadBytes,
            maxProjectStorageBytes: config.maxProjectStorageBytes,
            declaredBytes,
          })
          await store.recordProjectTrafficAsync(projectId, { fileBytesIn: replaced.file.bytes })
          sendJson(res, 200, { ...replaced, replaced: true })
          return true
        }
        finalRelPath = decision.relativePath
        finalFilename = decision.filename
      }

      const file = await store.uploadFileStream({
        projectId,
        expectedSubject: access,
        area,
        relativePath: finalRelPath,
        filename: finalFilename,
        mimeType,
        lifecycleBucket: explicitBucket ?? null,
        uploadedBy: isExplicitOperator && area === 'working' ? 'agent' : 'customer',
        stream: req,
        maxFileBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        declaredBytes,
        expectedSha256,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: file.bytes })
      sendJson(res, 201, { file })
      return true
    }

    if (method === 'POST' && rest === '/files/instant-check') {
      const rawBody = await readJsonBody(req)
      const result = await store.instantCheckProjectFiles({
        projectId,
        expectedSubject: access,
        rawBody,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        maxFileBytes: config.maxUploadBytes,
      })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/files/presign') {
      const rawBody = await readJsonBody(req)
      const result = await store.createPresignedProjectUpload({
        projectId,
        expectedSubject: access,
        rawBody,
        sessionSecret: config.sessionSecret,
        isExplicitOperator,
        maxFileBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        presignExpiresSeconds: config.storage.s3?.presignExpiresSeconds,
      })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'POST' && rest === '/files/presign/complete') {
      const rawBody = await readJsonBody(req)
      const result = await store.completePresignedProjectUpload({
        projectId,
        expectedSubject: access,
        rawBody,
        sessionSecret: config.sessionSecret,
        maxFileBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
      })
      if (!result.deduplicated) {
        await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.file.bytes })
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }

    if (method === 'POST' && rest === '/intake-notify') {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      const parsed = IntakeNotifyBodySchema.parse(await readJsonBody(req))
      const releaseMode = existingProj.deliveryReleaseMode ?? 'auto'
      if (releaseMode !== 'manual_release' && parsed.entry !== 'concierge_drop') {
        sendJson(res, 200, {
          accepted: false,
          skipped: true,
          reason: 'not_intake_release_mode',
          batchId: parsed.batchId,
        })
        return true
      }
      const rateKey = `${projectId}:${subject}`
      if (!consumeIntakeNotifyRateLimit(rateKey)) {
        throw new HttpError(
          429,
          'rate_limited',
          'Too many intake notifications for this project; please wait a moment',
        )
      }
      let inserted = false
      try {
        const resEmit = await emitIntakeSubmittedTelemetry(store.pool, config, {
          projectId,
          title: existingProj.title,
          customerSubject: existingProj.subject,
          batchId: parsed.batchId,
          fileCount: parsed.fileCount,
          totalBytes: parsed.totalBytes,
          releaseMode,
          entry: parsed.entry,
        })
        inserted = resEmit.inserted
      } catch {
        // Never fail or block customer intake if telemetry outbox encounters a transient error
      }
      sendJson(res, 202, {
        accepted: true,
        deduplicated: !inserted,
        batchId: parsed.batchId,
      })
      return true
    }

    if (method === 'POST' && rest === '/files/import-shared') {
      const rawBody = await readJsonBody(req)
      const result = await store.importSharedFileToProject(access, projectId, rawBody, {
        maxFileBytes: config.maxUploadBytes,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
      })
      if (!result.deduplicated) {
        await store.recordProjectTrafficAsync(projectId, { fileBytesIn: result.file.bytes })
      }
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }

    if (method === 'POST' && rest === '/voice') {
      const rawMime =
        headerStr(req, 'x-sandbox-mime-type') ?? headerStr(req, 'content-type') ?? ''
      const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
      const ext = VOICE_MIME_EXT[baseMime]
      if (!ext) {
        throw new HttpError(
          400,
          'invalid_audio_type',
          `Unsupported audio MIME type: ${baseMime || 'unknown'}`,
        )
      }
      const bytes = await readRawBody(req, Math.min(config.maxUploadBytes, MAX_VOICE_BYTES))
      if (bytes.byteLength === 0) {
        throw new HttpError(400, 'empty_audio', 'Audio payload cannot be empty')
      }
      // Intentionally ignore X-Sandbox-Path so locked consult projects cannot write arbitrary paths
      const relPath = `voice/${randomUUID()}${ext}`
      const rawFilename = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()
      const safeFilename =
        (rawFilename ? path.posix.basename(rawFilename.replace(/\\/g, '/')) : '') ||
        `voice-${Date.now()}${ext}`
      const expectedSha256 = headerStr(req, 'x-sandbox-sha256')

      const file = await store.uploadFile({
        projectId,
        expectedSubject: access,
        area: 'inputs',
        relativePath: relPath,
        filename: safeFilename,
        mimeType: baseMime,
        uploadedBy: 'customer',
        data: bytes,
        expectedSha256,
        allowLockedConsultUpload: true,
        maxProjectStorageBytes: config.maxProjectStorageBytes,
      })
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: bytes.byteLength })
      sendJson(res, 201, { file })
      return true
    }

    const filePromoteMatch = rest.match(/^\/files\/([^/]+)\/promote$/)
    if (method === 'POST' && filePromoteMatch) {
      const fileId = decodePathParam(filePromoteMatch[1]!)
      const rawBody = await readJsonBody(req)
      const result = await store.promoteProjectFileToSharedSpace(
        access,
        projectId,
        fileId,
        rawBody,
        { uploadedBy: 'customer', targetScope: 'shared_customer', maxFileBytes: config.maxUploadBytes },
      )
      sendJson(res, result.deduplicated ? 200 : 201, result)
      return true
    }

    const fileExportMatch = rest.match(/^\/files\/([^/]+)\/export$/)
    if ((method === 'GET' || method === 'HEAD') && fileExportMatch) {
      const fileId = decodePathParam(fileExportMatch[1]!)
      const format = (url.searchParams.get('format') ?? 'docx').trim().toLowerCase()
      if (format !== 'docx') {
        throw new HttpError(400, 'invalid_export_format', `Unsupported export format: ${format}`)
      }
      // Uses getFileForDownload directly — allowed even when project quota is blocked
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
      await serveDocxExportResponse(
        res,
        method,
        {
          filename: meta.filename,
          mimeType: meta.mimeType,
          sha256: meta.sha256,
          version: meta.version,
        },
        bytes,
        (outBytes) =>
          outBytes > 0
            ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes })
            : Promise.resolve(),
      )
      return true
    }

    const fileDownloadMatch = rest.match(/^\/files\/([^/]+)\/download$/)
    if ((method === 'GET' || method === 'HEAD') && fileDownloadMatch) {
      const fileId = decodePathParam(fileDownloadMatch[1]!)
      const { meta, bytes } = await store.getFileForDownload(projectId, fileId, access)
      const isScriptable = isActiveOrScriptableDownload(meta.filename, meta.mimeType)
      let effectiveUrl = url
      if (isScriptable) {
        effectiveUrl = new URL(url.toString())
        effectiveUrl.searchParams.delete('inline')
        effectiveUrl.searchParams.set('download', '1')
        res.setHeader('Content-Security-Policy', 'sandbox')
      }
      await serveByteStreamWithRange(
        req,
        res,
        method,
        effectiveUrl,
        {
          filename: meta.filename,
          mimeType: isScriptable ? 'application/octet-stream' : meta.mimeType,
          sha256: meta.sha256,
        },
        bytes,
        (outBytes) =>
          outBytes > 0
            ? store.recordProjectTrafficAsync(projectId, { fileBytesOut: outBytes })
            : Promise.resolve(),
      )
      return true
    }

    const fileIdMatch = rest.match(/^\/files\/([^/]+)$/)
    if (method === 'PUT' && fileIdMatch) {
      const fileId = decodePathParam(fileIdMatch[1]!)
      const jsonLimit = Math.max(2 * 1024 * 1024, Math.min(config.maxUploadBytes, 8 * 1024 * 1024))
      const { body: rawBody, bytes: reqBytes } = await readJsonBodyWithBytes(req, jsonLimit)
      const result = await store.saveWorkingDraftFile(
        projectId,
        fileId,
        access,
        rawBody,
        config.maxUploadBytes,
      )
      await store.recordProjectTrafficAsync(projectId, { fileBytesIn: reqBytes })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'DELETE' && fileIdMatch) {
      const fileId = decodePathParam(fileIdMatch[1]!)
      const result = await store.treeTrash.softDeleteSingleFile(projectId, fileId, access, {
        maxProjectStorageBytes: config.maxProjectStorageBytes,
        retentionDays: resolveTrashRetentionDays(process.env),
      })
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && rest === '/events') {
      const afterSeq = parseCursor(url, req)
      const rawBeforeSeq = url.searchParams.get('beforeSeq')?.trim()
      const parsedBeforeSeq = rawBeforeSeq ? Number(rawBeforeSeq) : NaN
      const limit = Number(url.searchParams.get('limit') ?? '100')
      if (Number.isFinite(parsedBeforeSeq) && parsedBeforeSeq > 0) {
        const page = await store.getHydrationEvents(projectId, {
          beforeSeq: Math.floor(parsedBeforeSeq),
          limit: Number.isFinite(limit) ? limit : 100,
          expectedSubject: access,
        })
        sendJson(res, 200, {
          projectId,
          events: page.events,
          lastSeq: page.events.length > 0 ? page.events[page.events.length - 1]!.seq : 0,
          lastEventSeq: page.lastEventSeq,
          hasMore: page.hasOlderEvents,
          hasOlderEvents: page.hasOlderEvents,
          oldestLoadedSeq: page.oldestLoadedSeq,
        })
        return true
      }
      const page = await store.getEvents(projectId, {
        afterSeq,
        limit: Number.isFinite(limit) ? limit : 100,
        expectedSubject: access,
      })
      sendJson(res, 200, page)
      return true
    }

    if (method === 'POST' && (rest === '/events' || rest === '/messages')) {
      const rawBody = await readJsonBody(req)
      const parsed = PostCustomerMessageBodySchema.parse(rawBody)
      const rawObj =
        rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody)
          ? (rawBody as Record<string, unknown>)
          : null
      const rawMetaObj =
        rawObj?.meta && typeof rawObj.meta === 'object' && !Array.isArray(rawObj.meta)
          ? (rawObj.meta as Record<string, unknown>)
          : null
      const rawSlashCmd =
        rawObj?.slashCommand !== undefined ? rawObj.slashCommand : rawMetaObj?.slashCommand
      const slashValidation = validateCustomerMessageSlashCommand(parsed.body, rawSlashCmd)
      if (!slashValidation.ok) {
        sendJson(res, 400, {
          error: 'slash_command_not_allowed',
          code: 'slash_command_not_allowed',
          command: slashValidation.command,
          allowedCommands: SERVER_ALLOWED_SLASH_COMMANDS.map((c) => `/${c}`),
          message: slashValidation.message,
        })
        return true
      }

      const rawCollabMode =
        rawObj?.collaborationMode !== undefined
          ? rawObj.collaborationMode
          : rawMetaObj?.collaborationMode
      const requestedCollaborationMode =
        rawCollabMode !== undefined && rawCollabMode !== null && rawCollabMode !== ''
          ? CollaborationModeParamSchema.parse(rawCollabMode)
          : undefined

      const existingProj = await store.getProjectOrThrow(projectId, access)
      const existingWorkerQuotaState =
        existingProj.usageSummary?.laneQuota?.workerQuotaState ??
        existingProj.usageSummary?.workerQuotaState ??
        null
      const swarmRequested =
        requestedCollaborationMode === 'swarm' || slashValidation.slashCommand === 'swarm'
      const modeToCheck = swarmRequested ? 'swarm' : requestedCollaborationMode
      let downgradedSwarmInfo: {
        from: 'swarm'
        to: string
        reason: 'entitlement_required'
        featureKey: 'collaborationModes'
        currentPlanId: string | null
        currentPlanName: string | null
        requiredPlanId: string | null
        requiredPlanName: string | null
        upgradeSuggested: boolean
        message: string
      } | null = null
      let effectiveCollaborationMode = requestedCollaborationMode
      let effectiveSlashCommand = slashValidation.slashCommand

      if (modeToCheck) {
        const { resolved, decision } = await store.evaluateAccountEntitlement({
          subject,
          isGuest,
          isExplicitOperator,
          key: 'collaborationModes',
          requestedValue: modeToCheck,
        })
        const allowFallbackTeamwork =
          modeToCheck === 'teamwork' && decision.reason === 'entitlement_missing'
        const isLiteralSlashSwarm = slashValidation.slashCommand === 'swarm'
        const hasConfiguredPlanOrRestriction =
          resolved.planId !== null ||
          resolved.sources.collaborationModes !== 'default' ||
          store.getEntitlementPlans().length > 0 ||
          store.getPlanCatalog().length > 0
        const allowUnconfiguredLiteralSlashSwarm =
          isLiteralSlashSwarm &&
          requestedCollaborationMode === undefined &&
          !hasConfiguredPlanOrRestriction
        if (!decision.allowed && !allowFallbackTeamwork && !allowUnconfiguredLiteralSlashSwarm) {
          const dgMode = config.swarmEntitlementDowngradeMode
          const shouldGracefullyDowngrade =
            swarmRequested &&
            (dgMode === 'graceful_downgrade' ||
              (dgMode === 'slash_graceful' && isLiteralSlashSwarm))
          if (shouldGracefullyDowngrade) {
            const allowedModes = Array.isArray(resolved.values.collaborationModes)
              ? resolved.values.collaborationModes.map(String)
              : ['teamwork']
            const fallbackMode =
              existingWorkerQuotaState === 'reserve_only'
                ? 'single'
                : allowedModes.includes('teamwork')
                  ? 'teamwork'
                  : 'single'
            effectiveCollaborationMode = fallbackMode
            effectiveSlashCommand = null
            downgradedSwarmInfo = {
              from: 'swarm',
              to: fallbackMode,
              reason: 'entitlement_required',
              featureKey: 'collaborationModes',
              currentPlanId: resolved.planId,
              currentPlanName: resolved.planName,
              requiredPlanId: decision.requiredPlanId,
              requiredPlanName: decision.requiredPlanName,
              upgradeSuggested: decision.upgradeSuggested,
              message: store.formatEntitlementBlockedMessage(decision),
            }
            await accessGate.recordExternalGateBlock({
              code: 'entitlement_downgraded_swarm',
              status: 403,
              subjectId: subject,
              projectId,
              scope: 'entitlement',
              reason: decision.reason,
            })
          } else {
            await accessGate.recordExternalGateBlock({
              code: 'entitlement_required',
              status: 403,
              subjectId: subject,
              projectId,
              scope: 'entitlement',
              reason: decision.reason,
            })
            sendJson(res, 403, {
              error: 'entitlement_required',
              code: 'entitlement_required',
              featureKey: 'collaborationModes',
              requestedValue: modeToCheck,
              currentPlanId: resolved.planId,
              currentPlanName: resolved.planName,
              requiredPlanId: decision.requiredPlanId,
              requiredPlanName: decision.requiredPlanName,
              upgradeSuggested: decision.upgradeSuggested,
              message: store.formatEntitlementBlockedMessage(decision),
            })
            return true
          }
        }
      }

      const isManualRelease = existingProj.deliveryReleaseMode === 'manual_release'
      await accessGate.assertAiTurnAllowed({
        projectId,
        subject,
        clientIp: resolveClientIp(req),
        isGuest,
        isOperator: isExplicitOperator,
        skipConcurrentTurnLock: isManualRelease,
        studioStatus: existingProj.studioStatus,
      })
      let finalBody = parsed.body
      let finalFormat = parsed.format
      if (
        parsed.quote &&
        !finalBody.includes('【引用修订】') &&
        !finalBody.includes('【引用共享空间】')
      ) {
        const cleanSnippet = parsed.quote.selectedText.replace(/\s+/g, ' ').trim()
        const headerParts = [`文件：${parsed.quote.filename}`]
        if (parsed.quote.sectionTitle) {
          headerParts.push(`章节：${parsed.quote.sectionTitle}`)
        }
        const quoteTag =
          parsed.quote.spaceScope === 'shared_customer' || parsed.quote.spaceScope === 'shared_studio'
            ? '【引用共享空间】'
            : '【引用修订】'
        const quotePrefix = `> ${quoteTag}${headerParts.join('｜')}\n> 原文片段：“${cleanSnippet}”`
        finalBody = finalBody.trim()
          ? `${quotePrefix}\n\n用户修改意见：${finalBody.trim()}`
          : quotePrefix
        finalFormat = 'markdown'
      }
      const previewContextMeta: Record<string, unknown> = {}
      const previewProjectId = parsed.previewProjectId ?? parsed.meta?.previewProjectId
      const moduleId = parsed.moduleId ?? parsed.meta?.moduleId
      const modulePath = parsed.modulePath ?? parsed.meta?.modulePath
      const sectionTitle = parsed.sectionTitle ?? parsed.meta?.sectionTitle
      if (previewProjectId) previewContextMeta.previewProjectId = previewProjectId
      if (moduleId) previewContextMeta.moduleId = moduleId
      if (modulePath) previewContextMeta.modulePath = modulePath
      if (sectionTitle) previewContextMeta.sectionTitle = sectionTitle

      if (downgradedSwarmInfo) {
        previewContextMeta.collaborationMode = downgradedSwarmInfo.to
        previewContextMeta.swarmDowngradedByEntitlement = true
        if (existingWorkerQuotaState === 'reserve_only') {
          previewContextMeta.swarmDowngradedByReserve = true
          previewContextMeta.workerQuotaState = 'reserve_only'
        }
        previewContextMeta.upgradeTarget = {
          planId: downgradedSwarmInfo.requiredPlanId,
          planName: downgradedSwarmInfo.requiredPlanName,
        }
        previewContextMeta.entitlementDowngrade = downgradedSwarmInfo
      } else if (swarmRequested && existingWorkerQuotaState === 'reserve_only') {
        // Gracefully downgrade `/swarm` to Frontdesk chat in `reserve_only` (NEVER 402-block!)
        previewContextMeta.collaborationMode = 'single'
        previewContextMeta.swarmDowngradedByReserve = true
        previewContextMeta.workerQuotaState = 'reserve_only'
      } else {
        if (effectiveCollaborationMode) {
          previewContextMeta.collaborationMode = effectiveCollaborationMode
        }
        if (effectiveSlashCommand) {
          previewContextMeta.slashCommand = effectiveSlashCommand
        }
      }

      const result = await store.postCustomerMessage(projectId, access, identity.name, {
        body: finalBody,
        format: finalFormat,
        lane: parsed.lane,
        attachments: parsed.attachments,
        stagedAnnotationIds: parsed.stagedAnnotationIds,
        stagedFileIds: parsed.stagedFileIds,
        ...(Object.keys(previewContextMeta).length > 0 ? { meta: previewContextMeta } : {}),
        idempotencyKey: parsed.idempotencyKey,
      })
      if (!result.deduplicated && !isManualRelease) {
        accessGate.markTurnInFlight(projectId)
      }
      sendJson(
        res,
        result.deduplicated ? 200 : 201,
        downgradedSwarmInfo ? { ...result, downgraded: downgradedSwarmInfo } : result,
      )
      return true
    }

    if (method === 'POST' && rest === '/rating-followup') {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      const parsedFollowup = LowRatingFollowupBodySchema.parse(await readJsonBody(req))
      if (
        existingProj.deliveryReleaseMode === 'manual_release' ||
        existingProj.status === 'cancelled' ||
        existingProj.studioStatus?.state === 'running'
      ) {
        sendJson(res, 200, {
          ok: true,
          skipped: true,
          reason:
            existingProj.deliveryReleaseMode === 'manual_release'
              ? 'manual_release'
              : existingProj.studioStatus?.state === 'running'
                ? 'frontdesk_busy'
                : 'project_closed',
        })
        return true
      }
      const ratingKey = parsedFollowup.ratingEventId ?? `${projectId}_${parsedFollowup.rating}`
      const posted = await store.postAgentEvent(projectId, existingProj.claimedBy ?? 'frontdesk', {
        idempotencyKey: `rating_followup_${ratingKey}`.slice(0, 128),
        payload: {
          kind: 'text',
          body: buildLowRatingFollowupText(parsedFollowup.rating),
          format: 'plain',
          attachments: [],
          meta: {
            kind: 'rating_inline_followup',
            rating: parsedFollowup.rating,
            ratingEventId: ratingKey,
          },
        },
      })
      sendJson(res, posted.deduplicated ? 200 : 201, {
        ok: true,
        skipped: false,
        deduplicated: posted.deduplicated,
        event: posted.event,
      })
      return true
    }

    if (method === 'GET' && rest === '/events/stream') {
      const existingProj = await store.getProjectOrThrow(projectId, access)
      const afterSeq = parseCursor(url, req)
      const liveTeamBoardEntitled =
        isExplicitOperator || existingProj.runtimeEntitlements?.liveTeamBoard === true
      openSseStream(
        ctx,
        projectId,
        afterSeq,
        req,
        res,
        access,
        existingProj.deliveryReleaseMode ?? 'auto',
        existingProj.subject,
        liveTeamBoardEntitled,
      )
      return true
    }

    const cardRespondMatch = rest.match(/^\/cards\/([^/]+)\/respond$/)
    if (method === 'POST' && cardRespondMatch) {
      const cardId = decodePathParam(cardRespondMatch[1]!)
      const rawCardBody = (await readJsonBody(req)) as Record<string, unknown>
      const cardAction = typeof rawCardBody?.action === 'string' ? rawCardBody.action : ''
      if (
        cardAction === 'submit' ||
        cardAction === 'approve' ||
        cardAction === 'request_changes' ||
        cardAction === 'request_revision'
      ) {
        const existingProj = await store.getProjectOrThrow(projectId, access)
        await accessGate.assertAiTurnAllowed({
          projectId,
          subject,
          clientIp: resolveClientIp(req),
          isGuest,
          isOperator: isExplicitOperator || isOperator,
          skipConcurrentTurnLock: existingProj.deliveryReleaseMode === 'manual_release',
          studioStatus: existingProj.studioStatus,
        })
      }
      const result = await store.respondToCard(projectId, cardId, access, rawCardBody)
      sendJson(res, 200, result)
      return true
    }

    if (method === 'GET' && rest === '/usage') {
      const usage = await store.getProjectUsage(projectId, access)
      sendJson(res, 200, usage)
      return true
    }

    if (method === 'DELETE' && rest === '/purge') {
      const result = await store.purgeProject(projectId, access)
      sendJson(res, 200, result)
      return true
    }

    return false
}
