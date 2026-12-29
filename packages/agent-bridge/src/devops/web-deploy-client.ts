// HTTP transport, error mapping, and `deliverables/ops-decision.json` `webPreviews[]`
// synchronization helpers for `container_web_deploy`.
import type { PostAgentEventInput, PostEventResponse } from '@agentrouter-top/container-protocol'
import { redactDevopsSecrets } from './safety.ts'

export interface WebDeploySpaceClient {
  getProjectSpaces?: (projectId: string) => Promise<{
    projectFiles?: Array<{ id: string; area: string; path: string; filename?: string }>
  }>
  readSpaceFileText?: (
    projectId: string,
    fileId: string,
    options?: { startLine?: number; endLine?: number },
  ) => Promise<{ content: string }>
  writeSpaceFileText?: (
    projectId: string,
    input: { area: 'working' | 'deliverables'; path: string; content: string; emitFileUpdatedEvent?: boolean },
  ) => Promise<unknown>
  postEvent?: (projectId: string, input: PostAgentEventInput) => Promise<PostEventResponse>
}

export class AgentDeployApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean
  readonly next?: string
  readonly requestId?: string

  constructor(opts: {
    status: number
    code: string
    message: string
    retryable?: boolean
    next?: string
    requestId?: string
  }) {
    super(opts.message)
    this.name = 'AgentDeployApiError'
    this.status = opts.status
    this.code = opts.code
    this.retryable = Boolean(opts.retryable)
    this.next = opts.next
    this.requestId = opts.requestId
  }
}

export function isSafeHttpsUrl(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const u = new URL(raw.trim())
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null
    return u.toString()
  } catch {
    return null
  }
}

export async function callAgentDeployApi(opts: {
  fetchFn: typeof fetch
  baseUrl: string
  apiKey: string
  method: 'GET' | 'PUT'
  endpointPath: string
  requestId?: string
  body?: Record<string, unknown>
  expectText?: boolean
  extraSecrets: readonly string[]
}): Promise<{ status: number; data: unknown; text: string; requestId: string | null; answeredBy: string | null }> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${opts.apiKey}`,
    Accept: opts.expectText ? 'text/plain, application/json' : 'application/json',
  }
  if (opts.requestId) headers['AgentRouter-Request-Id'] = opts.requestId
  let serialized: string | undefined
  if (opts.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    serialized = JSON.stringify(opts.body)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 30_000)
  timer.unref?.()
  try {
    const res = await opts.fetchFn(`${opts.baseUrl}${opts.endpointPath}`, {
      method: opts.method,
      headers,
      body: serialized,
      signal: controller.signal,
    })
    const rawText = await res.text()
    const requestId = res.headers.get('agentrouter-request-id')
    const answeredBy = res.headers.get('agentrouter-answered-by')
    let parsed: unknown = null
    if (rawText) {
      try {
        parsed = JSON.parse(rawText)
      } catch {
        parsed = null
      }
    }
    if (!res.ok) {
      const errObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {}
      const code = typeof errObj.error === 'string' ? errObj.error : `HTTP_${res.status}`
      const desc =
        typeof errObj.error_description === 'string'
          ? errObj.error_description
          : rawText.slice(0, 300) || res.statusText || `HTTP ${res.status}`
      const next = typeof errObj.next === 'string' ? redactDevopsSecrets(errObj.next, opts.extraSecrets) : undefined
      throw new AgentDeployApiError({
        status: res.status,
        code,
        message: redactDevopsSecrets(`${code} (${res.status}): ${desc}`, opts.extraSecrets),
        retryable: Boolean(errObj.retryable),
        next,
        requestId: requestId ?? opts.requestId,
      })
    }
    return { status: res.status, data: parsed, text: rawText, requestId, answeredBy }
  } finally {
    clearTimeout(timer)
  }
}

export async function upsertOpsDecisionWebPreview(
  client: WebDeploySpaceClient,
  projectId: string,
  entry: {
    label: string
    url: string
    targetType: string
    version: string
    status: string
    updatedAt: string
    appId: string
    environmentScope: string
  },
): Promise<{ updated: boolean; reason?: string }> {
  if (!client.writeSpaceFileText) {
    return { updated: false, reason: 'client_missing_writeSpaceFileText' }
  }
  let doc: Record<string, unknown> = { recipeFamily: 'miniprogram_devops', webPreviews: [] }
  try {
    if (client.getProjectSpaces && client.readSpaceFileText) {
      const spaces = await client.getProjectSpaces(projectId)
      const existing = (spaces.projectFiles ?? []).find(
        (f) =>
          f.area === 'deliverables' &&
          (f.path === 'ops-decision.json' || f.path.endsWith('/ops-decision.json') || f.filename === 'ops-decision.json'),
      )
      if (existing) {
        const read = await client.readSpaceFileText(projectId, existing.id)
        const parsed = JSON.parse(read.content)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          doc = parsed as Record<string, unknown>
        }
      }
    }
  } catch {
    // Preserve clean starter object if ops-decision.json does not yet exist
  }
  if (!doc.recipeFamily) doc.recipeFamily = 'miniprogram_devops'
  const existingList = Array.isArray(doc.webPreviews) ? [...(doc.webPreviews as Record<string, unknown>[])] : []
  const idx = existingList.findIndex(
    (item) =>
      item &&
      typeof item === 'object' &&
      ((item.appId && String(item.appId) === entry.appId) || String(item.url || '') === entry.url),
  )
  if (idx >= 0) existingList[idx] = { ...existingList[idx], ...entry }
  else existingList.unshift(entry)
  doc.webPreviews = existingList.slice(0, 12)
  await client.writeSpaceFileText(projectId, {
    area: 'deliverables',
    path: 'ops-decision.json',
    content: `${JSON.stringify(doc, null, 2)}\n`,
    emitFileUpdatedEvent: true,
  })
  return { updated: true }
}
