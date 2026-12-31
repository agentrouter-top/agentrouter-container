// Per-project layered personalization (`GET/PUT /personalization`) and direct material intake
// landing / notification (`POST /intake-landed`, `POST /intake-notify`) routes.

import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  createUserMemoryReadOnlyError,
  getPersonalizationView,
  putProjectPersonalization,
} from '../../domains/personal-space/index.ts'
import { HttpError } from '../../errors.ts'
import { emitIntakeSubmittedTelemetry } from '../../telemetry.ts'
import {
  readJsonBody,
  resolveClientIp,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from '../helpers.ts'
import {
  IntakeLandedBodySchema,
  IntakeNotifyBodySchema,
  buildMaterialsLandedMessage,
  consumeIntakeNotifyRateLimit,
} from './slash-and-intake.ts'

export async function tryRouteProjectIntakeAndPersonalization(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { config, store, accessGate, auth } = ctx
  const { identity, subject, isGuest, isExplicitOperator, access } = customer

  if (method === 'GET' && rest === '/personalization') {
    sendJson(
      res,
      200,
      await getPersonalizationView(store, subject, { projectId, expectedAccess: access }),
    )
    return true
  }

  if (method === 'PUT' && rest === '/personalization') {
    if (auth.isBridgeRequest(req)) {
      throw createUserMemoryReadOnlyError()
    }
    const rawBody = await readJsonBody(req, 128 * 1024)
    sendJson(res, 200, await putProjectPersonalization(store, projectId, access, rawBody))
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
    if (!consumeIntakeNotifyRateLimit(`${projectId}:${subject}`)) {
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
    sendJson(res, 202, { accepted: true, deduplicated: !inserted, batchId: parsed.batchId })
    return true
  }

  if (method === 'POST' && rest === '/intake-landed') {
    const existingProj = await store.getProjectOrThrow(projectId, access)
    const parsed = IntakeLandedBodySchema.parse(await readJsonBody(req, 256 * 1024))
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

    const destinationLabel =
      parsed.destinationLabel ||
      (parsed.destination === 'personal_space' ? '我的资料' : existingProj.title || '当前空间')
    const attachments =
      parsed.destination === 'project'
        ? parsed.files
            .filter((f) => Boolean(f.fileId))
            .slice(0, 12)
            .map((f) => ({
              fileId: f.fileId!,
              filename: f.filename,
              mimeType: f.mimeType || 'application/octet-stream',
              bytes: f.bytes ?? 0,
              kind: 'file' as const,
            }))
        : []
    const bodyText = buildMaterialsLandedMessage({ ...parsed, destinationLabel })
    const posted = await store.postCustomerMessage(projectId, access, identity.name, {
      body: bodyText,
      format: 'plain',
      attachments,
      meta: {
        eventKind: 'materials_landed',
        batchId: parsed.batchId,
        destination: parsed.destination,
        destinationLabel,
        fileCount: parsed.files.length,
        folderNames: parsed.folderNames,
        files: parsed.files.slice(0, 50),
      },
      idempotencyKey: `intake:${parsed.batchId}`,
    })
    if (!isManualRelease && !posted.deduplicated) {
      accessGate.markTurnInFlight(projectId)
    }
    if (isManualRelease) {
      const totalBytes = parsed.files.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0)
      await emitIntakeSubmittedTelemetry(store.pool, config, {
        projectId,
        title: existingProj.title,
        customerSubject: existingProj.subject,
        batchId: parsed.batchId,
        fileCount: parsed.files.length,
        totalBytes,
        releaseMode: 'manual_release',
        entry: 'drop',
      }).catch(() => {})
    }
    sendJson(res, posted.deduplicated ? 200 : 201, {
      event: posted.event,
      deduplicated: posted.deduplicated,
      batchId: parsed.batchId,
    })
    return true
  }

  return false
}
