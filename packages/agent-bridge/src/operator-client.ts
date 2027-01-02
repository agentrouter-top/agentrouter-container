// Dedicated Operator Control Plane v1 HTTP Client (`/api/operator/v1/*`).
// SECURITY INVARIANT: Strictly uses AR_OPERATOR_TOKEN (or AR_ADMIN_TOKEN / --operator-token).
// NEVER reads or accepts AR_BRIDGE_TOKEN!
import os from 'node:os'
import { z } from 'zod'
import {
  AckPlatformSignalResponseSchema,
  ListPlatformSignalsResponseSchema,
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  OPERATOR_PROTOCOL_VERSION_HEADER,
  OperatorAuditListResponseSchema,
  OperatorErrorResponseSchema,
  OperatorFleetLiveResponseSchema,
  OperatorGrantCreditsResponseSchema,
  OperatorPatchProjectControlResponseSchema,
  OperatorPatchUserOverridesResponseSchema,
  OperatorProjectsListResponseSchema,
  OperatorUserPulseResponseSchema,
  OperatorUsersListResponseSchema,
  ReplyPlatformSignalResponseSchema,
  type AckPlatformSignalRequest,
  type AckPlatformSignalResponse,
  type ListPlatformSignalsResponse,
  type OperatorAuditAction,
  type OperatorAuditListResponse,
  type OperatorAuditTargetType,
  type OperatorFleetLiveResponse,
  type OperatorGrantCreditsRequest,
  type OperatorGrantCreditsResponse,
  type OperatorPatchProjectControlRequest,
  type OperatorPatchProjectControlResponse,
  type OperatorPatchUserOverridesRequest,
  type OperatorPatchUserOverridesResponse,
  type OperatorProjectFilterStatus,
  type OperatorProjectsListResponse,
  type OperatorUserPulseResponse,
  type OperatorUsersListResponse,
  type PlatformSignalSeverity,
  type PlatformSignalStatus,
  type ReplyPlatformSignalRequest,
  type ReplyPlatformSignalResponse,
} from '@agentrouter-top/container-protocol'

export class OperatorHttpError extends Error {
  readonly status: number
  readonly code: string
  readonly details?: Record<string, unknown>

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(`Operator Control Plane HTTP ${status} [${code}]: ${message}`)
    this.name = 'OperatorHttpError'
    this.status = status
    this.code = code
    this.details = details
  }
}

export interface OperatorClientOptions {
  baseUrl: string
  operatorToken: string
  actor?: string
  fetchImpl?: typeof fetch
  timeoutMs?: number
}

export interface OperatorUserPulseQuery {
  projectLimit?: number
  includeArchived?: boolean
  gateWindowHours?: number
  signalLimit?: number
  deliverableLimit?: number
}

export interface OperatorFleetLiveQuery {
  activeWindowMinutes?: number
  windowMinutes?: number
}

export interface OperatorActivityDigestQuery {
  hours?: number
  projectId?: string
  subject?: string
  limit?: number
  maxMessagesPerProject?: number
}

export const OperatorActivityDigestFrictionHintSchema = z.enum([
  'low_rating_in_window',
  'high_revision_churn',
  'empty_asr_or_voice_issue',
  'pending_high_severity_feedback',
])
export type OperatorActivityDigestFrictionHint = z.infer<
  typeof OperatorActivityDigestFrictionHintSchema
>

export const OperatorActivityDigestExternalActivitySchema = z.object({
  batchesInWindow: z.number().int().nonnegative(),
  itemsInWindow: z.number().int().nonnegative(),
  failedBatches: z.number().int().nonnegative(),
  lastIngestAt: z.string().optional(),
  meshDeliveriesInWindow: z.number().int().nonnegative(),
  meshDeliveredCount: z.number().int().nonnegative(),
  meshAckedCount: z.number().int().nonnegative(),
  meshFailedCount: z.number().int().nonnegative(),
  latestMeshErrorCode: z.string().optional(),
  lastMeshAt: z.string().optional(),
  ownerSpaceFilesInWindow: z.number().int().nonnegative(),
  ownerUnpinnedBatchesInWindow: z.number().int().nonnegative(),
  ownerUnpinnedItemsInWindow: z.number().int().nonnegative(),
  ownerUnpinnedMeshDeliveriesInWindow: z.number().int().nonnegative(),
})

export const OperatorActivityDigestUsageSchema = z.object({
  runsInWindow: z.number().int().nonnegative(),
  totalBillableTokens: z.number().nonnegative(),
  models: z.array(z.string()),
  lastRunAt: z.string().optional(),
})

export const OperatorActivityDigestWatchWorkersSchema = z.object({
  online: z.number().int().nonnegative(),
  draining: z.number().int().nonnegative(),
  cooldown: z.number().int().nonnegative(),
  offline: z.number().int().nonnegative(),
  stale: z.number().int().nonnegative(),
  totalActiveRuns: z.number().int().nonnegative(),
  totalMaxConcurrency: z.number().int().nonnegative(),
})

export const OperatorActivityDigestProjectSchema = z.object({
  projectId: z.string().min(1),
  title: z.string(),
  subject: z.string(),
  accountName: z.string().optional(),
  status: z.string(),
  collaborationMode: z.enum(['chat_first', 'autonomous']),
  updatedAt: z.string(),
  lastActivityAt: z.string(),
  customerTurns: z.array(
    z.object({
      seq: z.number().int(),
      createdAt: z.string(),
      preview: z.string(),
      hasAttachment: z.boolean(),
      turnKind: z.enum(['text', 'card_response', 'ui_interaction']).optional(),
    }),
  ),
  deliverables: z.object({
    countInWindow: z.number().int().nonnegative(),
    latestVersionLabel: z.string().optional(),
    latestFiles: z.array(
      z.object({
        path: z.string(),
        updatedAt: z.string(),
        versionNum: z.number().int().positive(),
      }),
    ),
  }),
  externalActivity: OperatorActivityDigestExternalActivitySchema.optional(),
  usage: OperatorActivityDigestUsageSchema.optional(),
  feedbackAndFriction: z.object({
    ratings: z.array(
      z.object({
        id: z.string(),
        rating: z.number(),
        createdAt: z.string(),
        category: z.string(),
        severity: z.string(),
        isLowRating: z.boolean(),
        comment: z.string().optional(),
      }),
    ),
    openSignals: z.array(
      z.object({
        seq: z.number().int(),
        id: z.string(),
        topic: z.string(),
        severity: z.string(),
        status: z.string(),
        title: z.string(),
        createdAt: z.string(),
      }),
    ),
    frictionHints: z.array(OperatorActivityDigestFrictionHintSchema),
  }),
  methodologyAdoption: z.object({
    collaborationMode: z.enum(['chat_first', 'autonomous']),
    hasDocCiConfig: z.boolean(),
    hasDocProjectManifest: z.boolean(),
    hasVaultLinks: z.boolean(),
    hasFactsLedger: z.boolean(),
    boundPersonaCount: z.number().int().nonnegative(),
    officeVerifyCountInWindow: z.number().int().nonnegative(),
  }),
})
export type OperatorActivityDigestProject = z.infer<typeof OperatorActivityDigestProjectSchema>

export const OperatorActivityDigestResponseSchema = z.object({
  schemaVersion: z.literal(OPERATOR_CONTROL_PLANE_SCHEMA_VERSION),
  generatedAt: z.string(),
  containerId: z.string(),
  appId: z.string(),
  windowHours: z.number().int().positive(),
  since: z.string(),
  filters: z.object({
    projectId: z.string().nullable(),
    subject: z.string().nullable(),
    limit: z.number().int().positive(),
    maxMessagesPerProject: z.number().int().positive(),
  }),
  summary: z.object({
    windowHours: z.number().int().positive(),
    activeProjectCount: z.number().int().nonnegative(),
    totalCustomerTurns: z.number().int().nonnegative(),
    totalDeliverablesPublished: z.number().int().nonnegative(),
    lowRatingCount: z.number().int().nonnegative(),
    pendingFeedbackCount: z.number().int().nonnegative(),
    projectsWithDocCi: z.number().int().nonnegative(),
    projectsInChatFirst: z.number().int().nonnegative(),
    externalIngestBatches: z.number().int().nonnegative().optional(),
    externalIngestItems: z.number().int().nonnegative().optional(),
    meshDeliveriesTotal: z.number().int().nonnegative().optional(),
    meshDeliveriesDelivered: z.number().int().nonnegative().optional(),
    meshDeliveriesAcked: z.number().int().nonnegative().optional(),
    meshDeliveriesFailed: z.number().int().nonnegative().optional(),
    spaceFilesInWindow: z.number().int().nonnegative().optional(),
    totalRunsInWindow: z.number().int().nonnegative().optional(),
    totalBillableTokensInWindow: z.number().nonnegative().optional(),
  }),
  watchWorkers: OperatorActivityDigestWatchWorkersSchema.optional(),
  projects: z.array(OperatorActivityDigestProjectSchema),
})
export type OperatorActivityDigestResponse = z.infer<typeof OperatorActivityDigestResponseSchema>

export interface OperatorAuditQuery {
  limit?: number
  beforeSeq?: number
  offset?: number
  actor?: string
  action?: OperatorAuditAction
  targetType?: OperatorAuditTargetType
  targetId?: string
  since?: string
  until?: string
}

export interface OperatorUsersListQuery {
  q?: string
  limit?: number
}

export interface OperatorProjectsListQuery {
  subject?: string
  status?: OperatorProjectFilterStatus | OperatorProjectFilterStatus[]
  q?: string
  includeArchived?: boolean
  limit?: number
}

export interface OperatorSignalListQuery {
  afterSeq?: number
  topics?: string[]
  status?: PlatformSignalStatus | PlatformSignalStatus[]
  severity?: PlatformSignalSeverity | PlatformSignalSeverity[]
  projectId?: string
  threadId?: string
  limit?: number
}

const SAFE_ACTOR_RE = /^[A-Za-z0-9._:@-]{1,64}$/

export function sanitizeOperatorActor(raw: string | undefined): string {
  const candidate = (raw ?? '').trim().replace(/[^A-Za-z0-9._:@-]/g, '-').slice(0, 64)
  if (candidate && SAFE_ACTOR_RE.test(candidate)) {
    return candidate
  }
  return 'operator-cli'
}

export function resolveOperatorClientConfig(
  overrides: {
    url?: string
    operatorToken?: string
    actor?: string
  } = {},
  env: Record<string, string | undefined> = process.env,
): { baseUrl: string; operatorToken: string; actor: string } {
  const baseUrl = (overrides.url ?? env.AR_OPERATOR_URL ?? env.AR_BRIDGE_URL ?? '').trim()
  if (!baseUrl) {
    throw new Error(
      'Missing target URL: set AR_OPERATOR_URL (or AR_BRIDGE_URL / --url <url>).',
    )
  }

  // STRICT ISOLATION: NEVER read AR_BRIDGE_TOKEN!
  const operatorToken = (
    overrides.operatorToken ??
    env.AR_OPERATOR_TOKEN ??
    env.AR_ADMIN_TOKEN ??
    ''
  ).trim()

  if (!operatorToken) {
    throw new Error(
      'Operator commands require AR_OPERATOR_TOKEN (or --operator-token / AR_ADMIN_TOKEN); AR_BRIDGE_TOKEN is strictly rejected.',
    )
  }

  const bridgeToken = (env.AR_BRIDGE_TOKEN ?? '').trim()
  if (bridgeToken && operatorToken === bridgeToken) {
    throw new Error(
      'Operator token must not equal AR_BRIDGE_TOKEN; AR_BRIDGE_TOKEN is strictly rejected on Operator Control Plane endpoints.',
    )
  }

  let defaultUser = 'operator-cli'
  try {
    defaultUser = os.userInfo().username || 'operator-cli'
  } catch {
    defaultUser = 'operator-cli'
  }
  const actor = sanitizeOperatorActor(overrides.actor ?? env.AR_OPERATOR_ACTOR ?? defaultUser)

  return {
    baseUrl: baseUrl.replace(/\/+$/, ''),
    operatorToken,
    actor,
  }
}

export class OperatorControlPlaneClient {
  private readonly baseUrl: string
  private readonly operatorToken: string
  private readonly actor: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number

  constructor(options: OperatorClientOptions) {
    if (!options.baseUrl.trim()) {
      throw new Error('OperatorControlPlaneClient requires a non-empty baseUrl')
    }
    if (!options.operatorToken.trim()) {
      throw new Error(
        'OperatorControlPlaneClient requires a non-empty operatorToken (AR_BRIDGE_TOKEN is strictly forbidden)',
      )
    }
    this.baseUrl = options.baseUrl.trim().replace(/\/+$/, '')
    this.operatorToken = options.operatorToken.trim()
    this.actor = sanitizeOperatorActor(options.actor)
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.timeoutMs = Math.max(1_000, options.timeoutMs ?? 30_000)
  }

  private async requestJson<T>(
    method: 'GET' | 'POST' | 'PATCH',
    endpointPath: string,
    schema: { parse: (input: unknown) => T },
    body?: unknown,
  ): Promise<T> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()

    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        Authorization: `Bearer ${this.operatorToken}`,
        'X-Operator-Actor': this.actor,
        'X-Agent-Id': this.actor,
        [OPERATOR_PROTOCOL_VERSION_HEADER]: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      }
      if (body !== undefined) {
        headers['Content-Type'] = 'application/json; charset=utf-8'
      }

      const res = await this.fetchImpl(`${this.baseUrl}${endpointPath}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: controller.signal,
      })

      const text = await res.text()
      let json: unknown = undefined
      if (text) {
        try {
          json = JSON.parse(text)
        } catch {
          json = undefined
        }
      }

      if (!res.ok) {
        const parsedErr = OperatorErrorResponseSchema.safeParse(json)
        if (parsedErr.success) {
          throw new OperatorHttpError(
            res.status,
            parsedErr.data.error.code,
            parsedErr.data.error.message,
            parsedErr.data.error.details,
          )
        }
        const fallbackErr =
          json && typeof json === 'object' && 'error' in json
            ? (json as { error?: { code?: string; message?: string; details?: Record<string, unknown> } }).error
            : undefined
        throw new OperatorHttpError(
          res.status,
          fallbackErr?.code ?? `http_${res.status}`,
          fallbackErr?.message ?? (text.slice(0, 300) || res.statusText || 'Request failed'),
          fallbackErr?.details,
        )
      }

      return schema.parse(json)
    } finally {
      clearTimeout(timer)
    }
  }

  async getUserPulse(
    subject: string,
    query: OperatorUserPulseQuery = {},
  ): Promise<OperatorUserPulseResponse> {
    const params = new URLSearchParams()
    if (query.projectLimit !== undefined) params.set('projectLimit', String(query.projectLimit))
    if (query.includeArchived !== undefined) {
      params.set('includeArchived', String(query.includeArchived))
    }
    if (query.gateWindowHours !== undefined) {
      params.set('gateWindowHours', String(query.gateWindowHours))
    }
    if (query.signalLimit !== undefined) params.set('signalLimit', String(query.signalLimit))
    if (query.deliverableLimit !== undefined) {
      params.set('deliverableLimit', String(query.deliverableLimit))
    }
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/users/${encodeURIComponent(subject)}/pulse${qs ? `?${qs}` : ''}`,
      OperatorUserPulseResponseSchema,
    )
  }

  async getActivityDigest(
    query: OperatorActivityDigestQuery = {},
  ): Promise<OperatorActivityDigestResponse> {
    const params = new URLSearchParams()
    if (query.hours !== undefined) params.set('hours', String(query.hours))
    if (query.projectId) params.set('projectId', query.projectId)
    if (query.subject) params.set('subject', query.subject)
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.maxMessagesPerProject !== undefined) {
      params.set('maxMessagesPerProject', String(query.maxMessagesPerProject))
    }
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/activity/digest${qs ? `?${qs}` : ''}`,
      OperatorActivityDigestResponseSchema,
    )
  }

  async getFleetLive(query: OperatorFleetLiveQuery = {}): Promise<OperatorFleetLiveResponse> {
    const params = new URLSearchParams()
    if (query.activeWindowMinutes !== undefined) {
      params.set('activeWindowMinutes', String(query.activeWindowMinutes))
    }
    if (query.windowMinutes !== undefined) {
      params.set('windowMinutes', String(query.windowMinutes))
    }
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/fleet/live${qs ? `?${qs}` : ''}`,
      OperatorFleetLiveResponseSchema,
    )
  }

  async listAuditLogs(query: OperatorAuditQuery = {}): Promise<OperatorAuditListResponse> {
    const params = new URLSearchParams()
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    if (query.beforeSeq !== undefined) params.set('beforeSeq', String(query.beforeSeq))
    if (query.offset !== undefined) params.set('offset', String(query.offset))
    if (query.actor) params.set('actor', query.actor)
    if (query.action) params.set('action', query.action)
    if (query.targetType) params.set('targetType', query.targetType)
    if (query.targetId) params.set('targetId', query.targetId)
    if (query.since) params.set('since', query.since)
    if (query.until) params.set('until', query.until)
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/audit${qs ? `?${qs}` : ''}`,
      OperatorAuditListResponseSchema,
    )
  }

  async grantOrAdjustCredits(
    subject: string,
    body: OperatorGrantCreditsRequest,
  ): Promise<OperatorGrantCreditsResponse> {
    return this.requestJson(
      'POST',
      `/api/operator/v1/users/${encodeURIComponent(subject)}/credits/grant`,
      OperatorGrantCreditsResponseSchema,
      body,
    )
  }

  async patchUserOverrides(
    subject: string,
    body: OperatorPatchUserOverridesRequest,
  ): Promise<OperatorPatchUserOverridesResponse> {
    return this.requestJson(
      'PATCH',
      `/api/operator/v1/users/${encodeURIComponent(subject)}/overrides`,
      OperatorPatchUserOverridesResponseSchema,
      body,
    )
  }

  async controlProject(
    projectId: string,
    body: OperatorPatchProjectControlRequest,
  ): Promise<OperatorPatchProjectControlResponse> {
    return this.requestJson(
      'PATCH',
      `/api/operator/v1/projects/${encodeURIComponent(projectId)}/control`,
      OperatorPatchProjectControlResponseSchema,
      body,
    )
  }

  async listUsers(query: OperatorUsersListQuery = {}): Promise<OperatorUsersListResponse> {
    const params = new URLSearchParams()
    if (query.q?.trim()) params.set('q', query.q.trim())
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/users${qs ? `?${qs}` : ''}`,
      OperatorUsersListResponseSchema,
    )
  }

  async listProjects(query: OperatorProjectsListQuery = {}): Promise<OperatorProjectsListResponse> {
    const params = new URLSearchParams()
    if (query.subject?.trim()) params.set('subject', query.subject.trim())
    if (query.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status]
      if (statuses.length > 0) params.set('status', statuses.join(','))
    }
    if (query.q?.trim()) params.set('q', query.q.trim())
    if (query.includeArchived !== undefined) {
      params.set('includeArchived', String(query.includeArchived))
    }
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/operator/v1/projects${qs ? `?${qs}` : ''}`,
      OperatorProjectsListResponseSchema,
    )
  }

  async listSignals(query: OperatorSignalListQuery = {}): Promise<ListPlatformSignalsResponse> {
    const params = new URLSearchParams()
    if (query.afterSeq !== undefined) params.set('afterSeq', String(query.afterSeq))
    if (query.topics && query.topics.length > 0) params.set('topics', query.topics.join(','))
    if (query.status) {
      const statuses = Array.isArray(query.status) ? query.status : [query.status]
      if (statuses.length > 0) params.set('status', statuses.join(','))
    }
    if (query.severity) {
      const severities = Array.isArray(query.severity) ? query.severity : [query.severity]
      if (severities.length > 0) params.set('severity', severities.join(','))
    }
    if (query.projectId?.trim()) params.set('projectId', query.projectId.trim())
    if (query.threadId?.trim()) params.set('threadId', query.threadId.trim())
    if (query.limit !== undefined) params.set('limit', String(query.limit))
    const qs = params.toString()
    return this.requestJson(
      'GET',
      `/api/bridge/v1/signals${qs ? `?${qs}` : ''}`,
      ListPlatformSignalsResponseSchema,
    )
  }

  async replySignal(
    signalId: string,
    body: ReplyPlatformSignalRequest,
  ): Promise<ReplyPlatformSignalResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/reply`,
      ReplyPlatformSignalResponseSchema,
      body,
    )
  }

  async ackSignal(
    signalId: string,
    body: AckPlatformSignalRequest = {},
  ): Promise<AckPlatformSignalResponse> {
    return this.requestJson(
      'POST',
      `/api/bridge/v1/signals/${encodeURIComponent(signalId)}/ack`,
      AckPlatformSignalResponseSchema,
      body,
    )
  }
}
