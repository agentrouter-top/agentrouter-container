// Platform-Shared Account Channel Authority Seam (`channel-authority.ts`).
// Enforces account-level (`ownerSubject`) WeChat channel ownership with `appScope: 'platform_shared' | 'app_local'`,
// decoupled from main Agents via `defaultTargetUri` (`agent://project/<pid>/frontdesk`, `agent://app/<appId>/frontdesk`, or `null`).
import { createHash } from 'node:crypto'
import type { Pool } from 'pg'
import type {
  ExternalChannelReplyResponse,
  ExternalEndpointAppScope,
  ExternalEndpointKind,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { toIso } from '../shared/mappers.ts'
import type { ChannelReplyService, DispatchExternalChannelReplyInput } from './channel-reply-service.ts'
import type { ExternalEndpointRecord } from './connector-types.ts'
import { ensureExternalIngestSchema } from './external-ingest-schema.ts'
import { mapExternalEndpointRecord } from './lease-manager.ts'

export const DEFAULT_CHANNEL_APP_SCOPE: ExternalEndpointAppScope = 'platform_shared'
const PROJECT_TARGET_URI_RE = /^agent:\/\/project\/([A-Za-z0-9_-]{1,128})\/([a-z][a-z0-9_-]{0,47})$/
const APP_TARGET_URI_RE = /^agent:\/\/app\/([a-z0-9][a-z0-9_-]{0,63})\/([a-z][a-z0-9_-]{0,47})$/
const HUMAN_TARGET_URI_RE = /^human:\/\/([^/\s]{1,200})\/(web|mobile|wechat|cli)$/
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f\r\n]+/g
const PROMPT_TAG_RE =
  /<\s*\/?\s*[a-zA-Z_][a-zA-Z0-9_-]*\b[^>]*>|<\|(?:im_start|im_end|system|user|assistant|endoftext)\|>/gi

export interface ChannelActiveProjectSummary {
  projectId: string
  title: string
  updatedAt: string
}

export interface ChannelAuthority {
  readonly defaultAppScope: ExternalEndpointAppScope
  resolveEndpointAppScope(endpoint: Pick<ExternalEndpointRecord, 'config'>): ExternalEndpointAppScope
  findActiveChannelForSubject(
    ownerSubject: string,
    kind: ExternalEndpointKind,
    options?: { appScope?: ExternalEndpointAppScope },
  ): Promise<ExternalEndpointRecord | null>
  listActiveChannelsForSubject(
    ownerSubject: string,
    kind?: ExternalEndpointKind,
  ): Promise<ExternalEndpointRecord[]>
  getChannelRecordById(endpointId: string): Promise<ExternalEndpointRecord | null>
  listActiveProjectsForSubject(
    ownerSubject: string,
    limit?: number,
  ): Promise<ChannelActiveProjectSummary[]>
  hasValidReplyWindow(endpoint: ExternalEndpointRecord, nowMs?: number): boolean
  dispatchReply(input: DispatchExternalChannelReplyInput): Promise<ExternalChannelReplyResponse>
}

export function resolveEndpointAppScope(
  endpoint: Pick<ExternalEndpointRecord, 'config'> | { config?: Record<string, unknown> },
): ExternalEndpointAppScope {
  return endpoint.config?.appScope === 'app_local' ? 'app_local' : 'platform_shared'
}

export function parseProjectIdFromTargetUri(
  rawUri: string | null | undefined,
): { projectId: string; role: string } | null {
  const match = rawUri?.trim().match(PROJECT_TARGET_URI_RE)
  return match?.[1] && match[2] ? { projectId: match[1], role: match[2] } : null
}

export const buildProjectFrontdeskUri = (projectId: string, role = 'frontdesk'): string =>
  `agent://project/${projectId}/${role}`

export function computeWechatIdFingerprint(
  kind: 'bot' | 'user',
  rawId: string | null | undefined,
): string | null {
  const clean = typeof rawId === 'string' ? rawId.trim().toLowerCase() : ''
  if (!clean) return null
  const prefix = kind === 'bot' ? 'xuzhang:ilink-bot-fp:v1:' : 'xuzhang:ilink-user-fp:v1:'
  return createHash('sha256').update(prefix).update(clean).digest('hex').slice(0, 16)
}

export function computeWechatChannelFingerprints(
  ilinkBotId: string | null | undefined,
  ilinkUserId?: string | null,
): {
  primary: string | null
  botFingerprint: string | null
  userFingerprint: string | null
  all: string[]
} {
  const botFingerprint = computeWechatIdFingerprint('bot', ilinkBotId)
  const userFingerprint = computeWechatIdFingerprint('user', ilinkUserId)
  const all: string[] = []
  if (botFingerprint) all.push(botFingerprint)
  if (userFingerprint && !all.includes(userFingerprint)) all.push(userFingerprint)
  return {
    primary: botFingerprint ?? userFingerprint,
    botFingerprint,
    userFingerprint,
    all,
  }
}

export function computeWechatBotFingerprint(
  ilinkBotId: string | null | undefined,
  ilinkUserId?: string | null,
): string | null {
  return computeWechatChannelFingerprints(ilinkBotId, ilinkUserId).primary
}

export async function validateSameTenantChannelTargetUri(
  ownerSubject: string,
  rawUri: string | null | undefined,
  verifyOwnedProject: (ownerSubject: string, projectId: string) => Promise<void>,
): Promise<string | null> {
  if (rawUri === undefined || rawUri === null) return null
  const trimmed = rawUri.trim()
  if (!trimmed) return null
  if (trimmed.length > 256 || /[\u0000-\u001f\u007f\s]/.test(trimmed) || trimmed.includes('..')) {
    throw new HttpError(400, 'invalid_default_target_uri', 'Invalid defaultTargetUri format')
  }
  const projMatch = trimmed.match(PROJECT_TARGET_URI_RE)
  if (projMatch?.[1]) {
    await verifyOwnedProject(ownerSubject, projMatch[1])
    return trimmed
  }
  if (APP_TARGET_URI_RE.test(trimmed)) return trimmed
  const humanMatch = trimmed.match(HUMAN_TARGET_URI_RE)
  if (humanMatch?.[1]) {
    let decodedSub: string
    try {
      decodedSub = decodeURIComponent(humanMatch[1])
    } catch {
      throw new HttpError(400, 'invalid_default_target_uri', 'Malformed human target URI encoding')
    }
    if (decodedSub !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'defaultTargetUri cannot target a different tenant subject')
    }
    return trimmed
  }
  throw new HttpError(
    400,
    'invalid_default_target_uri',
    'defaultTargetUri must be a same-tenant agent://project/<id>/<role>, agent://app/<appId>/<role>, or human://<subject>/<channel> URI',
  )
}

export async function resolveSynchronizedChannelBinding(
  ownerSubject: string,
  current: { defaultProjectId: string | null; defaultTargetUri: string | null },
  patch: { defaultProjectId?: string | null; defaultTargetUri?: string | null },
  verifyOwnedProject: (ownerSubject: string, projectId: string) => Promise<void>,
): Promise<{ defaultProjectId: string | null; defaultTargetUri: string | null }> {
  const hasPid = patch.defaultProjectId !== undefined
  const hasUri = patch.defaultTargetUri !== undefined
  if (!hasPid && !hasUri) return current

  const cleanPid = hasPid ? (patch.defaultProjectId?.trim() || null) : undefined
  const validatedUri = hasUri
    ? await validateSameTenantChannelTargetUri(ownerSubject, patch.defaultTargetUri, verifyOwnedProject)
    : undefined

  if (hasPid && hasUri) {
    const uriProj = parseProjectIdFromTargetUri(validatedUri)
    if (uriProj && cleanPid && uriProj.projectId !== cleanPid) {
      throw new HttpError(400, 'target_uri_project_mismatch', 'defaultTargetUri and defaultProjectId refer to different projects')
    }
    if (cleanPid) await verifyOwnedProject(ownerSubject, cleanPid)
    if (validatedUri) return { defaultTargetUri: validatedUri, defaultProjectId: uriProj ? uriProj.projectId : (cleanPid ?? null) }
    if (cleanPid) return { defaultProjectId: cleanPid, defaultTargetUri: buildProjectFrontdeskUri(cleanPid) }
    return { defaultProjectId: null, defaultTargetUri: null }
  }
  if (hasUri) {
    if (!validatedUri) return { defaultProjectId: null, defaultTargetUri: null }
    const uriProj = parseProjectIdFromTargetUri(validatedUri)
    return { defaultTargetUri: validatedUri, defaultProjectId: uriProj ? uriProj.projectId : null }
  }
  if (cleanPid) {
    await verifyOwnedProject(ownerSubject, cleanPid)
    const curProj = parseProjectIdFromTargetUri(current.defaultTargetUri)
    const role = curProj && curProj.projectId === cleanPid ? curProj.role : 'frontdesk'
    return { defaultProjectId: cleanPid, defaultTargetUri: buildProjectFrontdeskUri(cleanPid, role) }
  }
  return {
    defaultProjectId: null,
    defaultTargetUri: parseProjectIdFromTargetUri(current.defaultTargetUri) ? null : current.defaultTargetUri,
  }
}

/** Scrubs a project title into a lightweight, zero-prose single-line label for routing hints. */
export function sanitizeCandidateProjectTitle(rawTitle: unknown, maxLen = 80): string {
  const cleaned = String(rawTitle ?? '')
    .replace(CONTROL_CHARS_RE, ' ')
    .replace(PROMPT_TAG_RE, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (!cleaned) return '未命名项目'
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1).trimEnd()}…` : cleaned
}

export interface LocalChannelAuthorityOptions {
  pool: Pool
  replyService: ChannelReplyService
  defaultAppScope?: ExternalEndpointAppScope
}

export class LocalChannelAuthority implements ChannelAuthority {
  readonly defaultAppScope: ExternalEndpointAppScope
  private readonly pool: Pool
  private readonly replyService: ChannelReplyService

  constructor(options: LocalChannelAuthorityOptions) {
    this.pool = options.pool
    this.replyService = options.replyService
    this.defaultAppScope = options.defaultAppScope ?? DEFAULT_CHANNEL_APP_SCOPE
  }

  resolveEndpointAppScope(endpoint: Pick<ExternalEndpointRecord, 'config'>): ExternalEndpointAppScope {
    return resolveEndpointAppScope(endpoint)
  }

  async findActiveChannelForSubject(
    ownerSubject: string,
    kind: ExternalEndpointKind,
    options: { appScope?: ExternalEndpointAppScope } = {},
  ): Promise<ExternalEndpointRecord | null> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND kind = $2 AND status = 'active'
       ORDER BY updated_at DESC, created_at DESC`,
      [ownerSubject, kind],
    )
    for (const row of res.rows) {
      const rec = mapExternalEndpointRecord(row)
      if (!options.appScope || this.resolveEndpointAppScope(rec) === options.appScope) {
        return rec
      }
    }
    return null
  }

  async listActiveChannelsForSubject(
    ownerSubject: string,
    kind?: ExternalEndpointKind,
  ): Promise<ExternalEndpointRecord[]> {
    await ensureExternalIngestSchema(this.pool)
    const params: unknown[] = [ownerSubject]
    const clauses = [`owner_subject = $1`, `status = 'active'`]
    if (kind) {
      params.push(kind)
      clauses.push(`kind = $${params.length}`)
    }
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE ${clauses.join(' AND ')}
       ORDER BY updated_at DESC, created_at DESC`,
      params,
    )
    return res.rows.map(mapExternalEndpointRecord)
  }

  async getChannelRecordById(endpointId: string): Promise<ExternalEndpointRecord | null> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(`SELECT * FROM external_endpoints WHERE id = $1 LIMIT 1`, [
      endpointId,
    ])
    return res.rows[0] ? mapExternalEndpointRecord(res.rows[0]) : null
  }

  /** Lightweight active non-archived projects for `ownerSubject` (zero private prose). */
  async listActiveProjectsForSubject(ownerSubject: string, limit = 8): Promise<ChannelActiveProjectSummary[]> {
    const safeLimit = Math.max(1, Math.min(20, Math.floor(limit)))
    const res = await this.pool.query(
      `SELECT id, title, updated_at FROM projects
       WHERE subject = $1 AND purged_at IS NULL AND archived_at IS NULL
         AND status NOT IN ('cancelled', 'completed')
       ORDER BY updated_at DESC, created_at DESC LIMIT $2`,
      [ownerSubject, safeLimit],
    )
    return res.rows.map((r) => ({
      projectId: String(r.id),
      title: sanitizeCandidateProjectTitle(r.title),
      updatedAt: toIso(r.updated_at),
    }))
  }

  hasValidReplyWindow(endpoint: ExternalEndpointRecord, nowMs?: number): boolean {
    return this.replyService.hasValidReplyWindow(endpoint, nowMs)
  }

  dispatchReply(input: DispatchExternalChannelReplyInput): Promise<ExternalChannelReplyResponse> {
    return this.replyService.dispatchReply(input)
  }
}
