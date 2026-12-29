import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  dispatchCanvasFocus,
  emitFeedbackTraceEvent,
} from '../domains/feedback/canvas-focus-service.ts'
import { createBridgeFeedback } from '../domains/feedback/feedback-repo.ts'
import { headerStr, readJsonBodyWithBytes, sendJson, type RouteContext } from './helpers.ts'

export async function tryRouteBridgeTopFeedback(
  ctx: RouteContext,
  method: string,
  pathname: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method !== 'POST' || pathname !== '/api/bridge/v1/feedback') return false
  const { store } = ctx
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
  return true
}

export async function tryRouteBridgeProjectFeedback(
  ctx: RouteContext,
  projectId: string,
  method: string,
  rest: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  const { store } = ctx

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
    return true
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
    return true
  }

  return false
}
