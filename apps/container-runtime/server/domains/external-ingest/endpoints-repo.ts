// Tenant-Scoped External Endpoints & Batches Repository (`endpoints-repo.ts`).
// Handles CRUD for `external_endpoints`, atomic credential encryption/wiping, and batch queries
// while strictly ensuring zero plaintext or ciphertext credentials ever escape into DTOs.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  CreateExternalEndpointRequestSchema,
  UpdateExternalEndpointRequestSchema,
  type ExternalEndpointKind,
  type ExternalEndpointSummary,
  type ExternalIngestBatchSummary,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type { ExternalEndpointRecord, IngestConnector } from './connector-types.ts'
import type { ExternalCredentialVault } from './credential-vault.ts'
import { ensureExternalIngestSchema } from './external-ingest-schema.ts'
import {
  mapExternalEndpointRecord,
  mapExternalEndpointSummary,
  type PollerLeaseManager,
} from './lease-manager.ts'

export const MAX_ENDPOINTS_PER_TENANT = 16
export const MAX_ENDPOINT_CONFIG_BYTES = 8_192

const PROJECT_TARGET_URI_RE = /^agent:\/\/project\/([A-Za-z0-9_-]{1,128})\/([a-z][a-z0-9_-]{0,47})$/
const HUMAN_TARGET_URI_RE = /^human:\/\/([^/\s]{1,200})\/(web|mobile|wechat|cli)$/

export interface ExternalEndpointsRepoOptions {
  pool: Pool
  vault: ExternalCredentialVault
  leaseManager: PollerLeaseManager
  getConnector: (kind: ExternalEndpointKind) => IngestConnector | undefined
  now?: () => Date
}

function parseJsonArrayStrings(val: unknown): string[] {
  if (Array.isArray(val)) return val.map((x) => String(x))
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val)
      if (Array.isArray(parsed)) return parsed.map((x) => String(x))
    } catch {
      // ignore
    }
  }
  return []
}

export function mapBatchSummary(row: Record<string, unknown>): ExternalIngestBatchSummary {
  const targetProjectId = row.target_project_id ? String(row.target_project_id) : null
  return {
    id: String(row.id),
    endpointId: String(row.endpoint_id),
    ownerSubject: String(row.owner_subject),
    targetKind: targetProjectId ? 'project' : 'personal_space',
    targetProjectId,
    batchKey: String(row.batch_key),
    status: String(row.status) as ExternalIngestBatchSummary['status'],
    itemCount: Number(row.item_count ?? 0),
    flushAfterAt: toIso(row.flush_after_at),
    archivedPaths: parseJsonArrayStrings(row.archived_paths_json),
    meshSignalId: row.mesh_signal_id ? String(row.mesh_signal_id) : null,
    receiptSentAt: toIsoOrNull(row.receipt_sent_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

export class ExternalEndpointsRepo {
  private readonly pool: Pool
  private readonly vault: ExternalCredentialVault
  private readonly leaseManager: PollerLeaseManager
  private readonly getConnector: (kind: ExternalEndpointKind) => IngestConnector | undefined
  private readonly nowFn: () => Date

  constructor(options: ExternalEndpointsRepoOptions) {
    this.pool = options.pool
    this.vault = options.vault
    this.leaseManager = options.leaseManager
    this.getConnector = options.getConnector
    this.nowFn = options.now ?? (() => new Date())
  }

  private async verifyOwnedProject(ownerSubject: string, projectId: string): Promise<void> {
    const res = await this.pool.query(
      `SELECT id, subject, purged_at FROM projects WHERE id = $1`,
      [projectId],
    )
    const row = res.rows[0]
    if (!row) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (String(row.subject) !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'Project belongs to a different subject')
    }
    if (row.purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
    }
  }

  private assertConfigSizeSafe(config: Record<string, unknown>): void {
    const bytes = Buffer.byteLength(JSON.stringify(config ?? {}), 'utf8')
    if (bytes > MAX_ENDPOINT_CONFIG_BYTES) {
      throw new HttpError(
        413,
        'endpoint_config_too_large',
        `Endpoint config exceeds maximum allowed size (${MAX_ENDPOINT_CONFIG_BYTES} bytes)`,
      )
    }
  }

  private async validateSameTenantTargetUri(
    ownerSubject: string,
    rawUri: string | null | undefined,
  ): Promise<string | null> {
    if (rawUri === undefined || rawUri === null) return null
    const trimmed = rawUri.trim()
    if (!trimmed) return null
    if (trimmed.length > 256 || /[\u0000-\u001f\u007f\s]/.test(trimmed) || trimmed.includes('..')) {
      throw new HttpError(400, 'invalid_default_target_uri', 'Invalid defaultTargetUri format')
    }

    const projMatch = trimmed.match(PROJECT_TARGET_URI_RE)
    if (projMatch?.[1]) {
      await this.verifyOwnedProject(ownerSubject, projMatch[1])
      return trimmed
    }

    const humanMatch = trimmed.match(HUMAN_TARGET_URI_RE)
    if (humanMatch?.[1]) {
      let decodedSub: string
      try {
        decodedSub = decodeURIComponent(humanMatch[1])
      } catch {
        throw new HttpError(400, 'invalid_default_target_uri', 'Malformed human target URI encoding')
      }
      if (decodedSub !== ownerSubject) {
        throw new HttpError(
          403,
          'forbidden',
          'defaultTargetUri cannot target a different tenant subject',
        )
      }
      return trimmed
    }

    throw new HttpError(
      400,
      'invalid_default_target_uri',
      'defaultTargetUri must be a same-tenant agent://project/<id>/<role> or human://<subject>/<channel> URI',
    )
  }

  async ensureBuiltInUrlIngestEndpoint(ownerSubject: string): Promise<ExternalEndpointRecord> {
    await ensureExternalIngestSchema(this.pool)
    const existingRes = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND kind = 'url_ingest' AND status <> 'revoked'
       LIMIT 1`,
      [ownerSubject],
    )
    if (existingRes.rows[0]) {
      return mapExternalEndpointRecord(existingRes.rows[0])
    }

    const endpointId = `eep_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const nowIso = this.nowFn().toISOString()
    try {
      const insRes = await this.pool.query(
        `INSERT INTO external_endpoints (
           id, owner_subject, kind, display_name, status,
           wakeup_policy, debounce_window_ms, created_at, updated_at
         ) VALUES ($1, $2, 'url_ingest', '网页链接采集', 'active', 'passive_index', 0, $3::timestamptz, $3::timestamptz)
         RETURNING *`,
        [endpointId, ownerSubject, nowIso],
      )
      return mapExternalEndpointRecord(insRes.rows[0]!)
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        const retry = await this.pool.query(
          `SELECT * FROM external_endpoints
           WHERE owner_subject = $1 AND kind = 'url_ingest' AND status <> 'revoked'
           LIMIT 1`,
          [ownerSubject],
        )
        if (retry.rows[0]) return mapExternalEndpointRecord(retry.rows[0])
      }
      throw err
    }
  }

  async listEndpoints(ownerSubject: string): Promise<ExternalEndpointSummary[]> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND status <> 'revoked'
       ORDER BY updated_at DESC, created_at DESC`,
      [ownerSubject],
    )
    return res.rows.map((r) => mapExternalEndpointSummary(mapExternalEndpointRecord(r)))
  }

  async getEndpointSummary(ownerSubject: string, endpointId: string): Promise<ExternalEndpointSummary> {
    const rec = await this.getEndpointRecordOrThrow(ownerSubject, endpointId)
    return mapExternalEndpointSummary(rec)
  }

  async getEndpointRecordOrThrow(
    ownerSubject: string,
    endpointId: string,
  ): Promise<ExternalEndpointRecord> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(`SELECT * FROM external_endpoints WHERE id = $1`, [endpointId])
    const row = res.rows[0]
    if (!row) {
      throw new HttpError(404, 'endpoint_not_found', `External endpoint not found: ${endpointId}`)
    }
    if (String(row.owner_subject) !== ownerSubject) {
      throw new HttpError(403, 'forbidden', 'External endpoint belongs to a different subject')
    }
    return mapExternalEndpointRecord(row)
  }

  async createEndpoint(
    ownerSubject: string,
    rawBody: unknown,
    credentials?: Record<string, unknown> | null,
  ): Promise<ExternalEndpointSummary> {
    await ensureExternalIngestSchema(this.pool)
    const body = CreateExternalEndpointRequestSchema.parse(rawBody)
    this.assertConfigSizeSafe(body.config ?? {})

    if (body.wakeupPolicy === 'urgent' && body.config?.allowUrgentWakeup !== true) {
      throw new HttpError(
        403,
        'urgent_wakeup_not_enabled',
        'Urgent wakeup for external endpoints requires config.allowUrgentWakeup=true',
      )
    }
    if (body.kind !== 'url_ingest' && body.status === 'active' && !credentials) {
      throw new HttpError(
        400,
        'credentials_required_for_active_endpoint',
        `Endpoint kind "${body.kind}" cannot be activated without bound credentials`,
      )
    }

    const countRes = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM external_endpoints WHERE owner_subject = $1 AND status <> 'revoked'`,
      [ownerSubject],
    )
    if (Number(countRes.rows[0]?.cnt ?? 0) >= MAX_ENDPOINTS_PER_TENANT) {
      throw new HttpError(
        409,
        'endpoint_limit_exceeded',
        `Account has reached the maximum of ${MAX_ENDPOINTS_PER_TENANT} active external endpoints`,
      )
    }

    if (body.defaultProjectId) {
      await this.verifyOwnedProject(ownerSubject, body.defaultProjectId)
    }
    const validatedTargetUri = await this.validateSameTenantTargetUri(
      ownerSubject,
      body.defaultTargetUri,
    )

    const endpointId = `eep_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const encryptedCredentials = credentials
      ? this.vault.encryptEndpointCredentials(credentials, {
          endpointId,
          ownerSubject,
          kind: body.kind,
        })
      : null
    const status = body.status ?? (body.kind === 'url_ingest' || credentials ? 'active' : 'pending_bind')
    const nowIso = this.nowFn().toISOString()

    try {
      const res = await this.pool.query(
        `INSERT INTO external_endpoints (
           id, owner_subject, kind, display_name, status,
           encrypted_credentials_json, config_json, default_target_uri,
           default_project_id, wakeup_policy, debounce_window_ms,
           created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12::timestamptz, $12::timestamptz)
         RETURNING *`,
        [
          endpointId,
          ownerSubject,
          body.kind,
          body.displayName,
          status,
          encryptedCredentials,
          JSON.stringify(body.config ?? {}),
          validatedTargetUri,
          body.defaultProjectId ?? null,
          body.wakeupPolicy,
          body.debounceWindowMs,
          nowIso,
        ],
      )
      return mapExternalEndpointSummary(mapExternalEndpointRecord(res.rows[0]!))
    } catch (err) {
      if ((err as { code?: string })?.code === '23505') {
        throw new HttpError(409, 'endpoint_already_exists', `Endpoint of kind "${body.kind}" already exists`)
      }
      throw err
    }
  }

  async updateEndpoint(
    ownerSubject: string,
    endpointId: string,
    rawBody: unknown,
  ): Promise<ExternalEndpointSummary> {
    const existing = await this.getEndpointRecordOrThrow(ownerSubject, endpointId)
    if (existing.status === 'revoked') {
      throw new HttpError(409, 'endpoint_revoked', `External endpoint ${endpointId} has been revoked`)
    }
    const body = UpdateExternalEndpointRequestSchema.parse(rawBody)
    const nextConfig = body.config !== undefined ? body.config : existing.config
    this.assertConfigSizeSafe(nextConfig)
    const nextWakeup = body.wakeupPolicy ?? existing.wakeupPolicy
    if (nextWakeup === 'urgent' && nextConfig.allowUrgentWakeup !== true) {
      throw new HttpError(
        403,
        'urgent_wakeup_not_enabled',
        'Urgent wakeup for external endpoints requires config.allowUrgentWakeup=true',
      )
    }

    const nextDefaultProjectId =
      body.defaultProjectId !== undefined ? body.defaultProjectId : existing.defaultProjectId
    if (nextDefaultProjectId) {
      await this.verifyOwnedProject(ownerSubject, nextDefaultProjectId)
    }
    const nextTargetUri =
      body.defaultTargetUri !== undefined
        ? await this.validateSameTenantTargetUri(ownerSubject, body.defaultTargetUri)
        : existing.defaultTargetUri

    const nextStatus = body.status ?? existing.status
    if (nextStatus === 'revoked') {
      await this.revokeEndpoint(ownerSubject, endpointId)
      const revokedRec = await this.getEndpointRecordOrThrow(ownerSubject, endpointId)
      return mapExternalEndpointSummary(revokedRec)
    }
    if (
      existing.kind !== 'url_ingest' &&
      nextStatus === 'active' &&
      !existing.encryptedCredentialsJson
    ) {
      throw new HttpError(
        400,
        'credentials_required_for_active_endpoint',
        `Endpoint kind "${existing.kind}" cannot be activated without bound credentials`,
      )
    }
    const clearLease = nextStatus === 'paused'
    if (clearLease) {
      this.leaseManager.revokeLocalPoller(endpointId, 'endpoint_paused')
      const connector = this.getConnector(existing.kind)
      if (connector?.onLeaseRelease && existing.encryptedCredentialsJson) {
        try {
          const creds = this.decryptEndpointCredentials(existing)
          await connector.onLeaseRelease(existing, creds)
        } catch {
          // best-effort remote presence pause
        }
      }
    }

    const res = await this.pool.query(
      `UPDATE external_endpoints
       SET display_name = $3,
           status = $4,
           default_project_id = $5,
           default_target_uri = $6,
           wakeup_policy = $7,
           debounce_window_ms = $8,
           config_json = $9::jsonb,
           lease_owner = CASE WHEN $10::boolean THEN NULL ELSE lease_owner END,
           lease_expires_at = CASE WHEN $10::boolean THEN NULL ELSE lease_expires_at END,
           updated_at = $11::timestamptz
       WHERE id = $1 AND owner_subject = $2
       RETURNING *`,
      [
        endpointId,
        ownerSubject,
        body.displayName ?? existing.displayName,
        nextStatus,
        nextDefaultProjectId,
        nextTargetUri,
        nextWakeup,
        body.debounceWindowMs ?? existing.debounceWindowMs,
        JSON.stringify(nextConfig),
        clearLease,
        this.nowFn().toISOString(),
      ],
    )
    const updated = mapExternalEndpointSummary(mapExternalEndpointRecord(res.rows[0]!))
    if (nextStatus === 'active' && existing.status !== 'active') {
      void this.leaseManager.scanAndSpawnOnce().catch(() => {})
    }
    return updated
  }

  /** Atomically revokes an endpoint and wipes encrypted credentials, cursor state, and poller lease. */
  async revokeEndpoint(
    ownerSubject: string,
    endpointId: string,
  ): Promise<{ ok: true; id: string; status: 'revoked' }> {
    const existing = await this.getEndpointRecordOrThrow(ownerSubject, endpointId)
    this.leaseManager.revokeLocalPoller(endpointId, 'endpoint_revoked')

    const connector = this.getConnector(existing.kind)
    if (connector?.onLeaseRelease && existing.encryptedCredentialsJson) {
      try {
        const creds = this.decryptEndpointCredentials(existing)
        await connector.onLeaseRelease(existing, creds)
      } catch {
        // best-effort remote presence stop
      }
    }

    await this.pool.query(
      `UPDATE external_endpoints
       SET status = 'revoked',
           encrypted_credentials_json = NULL,
           cursor_state_json = '{}'::jsonb,
           lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = $3::timestamptz
       WHERE id = $1 AND owner_subject = $2`,
      [endpointId, ownerSubject, this.nowFn().toISOString()],
    )
    return { ok: true, id: endpointId, status: 'revoked' }
  }

  decryptEndpointCredentials(endpoint: ExternalEndpointRecord): Record<string, unknown> | null {
    if (!endpoint.encryptedCredentialsJson) return null
    return this.vault.decryptEndpointCredentials(endpoint.encryptedCredentialsJson, {
      endpointId: endpoint.id,
      ownerSubject: endpoint.ownerSubject,
      kind: endpoint.kind,
    })
  }

  /** Returns decrypted active `bot_token` values for `local_token_list` during QR bootstrap. */
  async listDecryptedWechatBotTokens(ownerSubject: string): Promise<string[]> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status IN ('active', 'paused')
       ORDER BY updated_at DESC
       LIMIT 4`,
      [ownerSubject],
    )
    const tokens: string[] = []
    for (const row of res.rows) {
      const rec = mapExternalEndpointRecord(row)
      if (!rec.encryptedCredentialsJson) continue
      try {
        const creds = this.decryptEndpointCredentials(rec)
        const tok = typeof creds?.bot_token === 'string' ? creds.bot_token.trim() : ''
        if (tok && !tokens.includes(tok)) tokens.push(tok)
      } catch {
        // ignore undecryptable legacy/rotated records during QR start
      }
    }
    return tokens
  }

  async findLatestActiveWechatEndpoint(ownerSubject: string): Promise<ExternalEndpointRecord | null> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status = 'active'
       ORDER BY updated_at DESC
       LIMIT 1`,
      [ownerSubject],
    )
    return res.rows[0] ? mapExternalEndpointRecord(res.rows[0]) : null
  }

  /**
   * Upserts the tenant's `wechat_ilink` endpoint upon QR confirmation:
   * - Re-binding an existing non-revoked WeChat endpoint (e.g. `reauth_required` / `paused` / `active`)
   *   aborts any running poller, replaces encrypted credentials atomically, and restores `status = 'active'`.
   * - Otherwise creates a new active `wechat_ilink` endpoint respecting `MAX_ENDPOINTS_PER_TENANT`.
   * - Fail-closed `503` if credential vault is unconfigured.
   */
  async upsertWechatIlinkEndpoint(input: {
    ownerSubject: string
    displayName: string
    defaultProjectId: string | null
    wakeupPolicy: 'passive_index' | 'when_idle'
    debounceWindowMs: number
    credentials: {
      bot_token: string
      ilink_bot_id: string
      baseurl: string
      ilink_user_id: string
      cdn_baseurl: string
    }
  }): Promise<ExternalEndpointSummary> {
    await ensureExternalIngestSchema(this.pool)
    if (input.defaultProjectId) {
      await this.verifyOwnedProject(input.ownerSubject, input.defaultProjectId)
    }

    const existingRes = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1 AND kind = 'wechat_ilink' AND status <> 'revoked'
       ORDER BY updated_at DESC
       LIMIT 1`,
      [input.ownerSubject],
    )

    const nowIso = this.nowFn().toISOString()
    const botFingerprint = input.credentials.ilink_bot_id
      ? createHash('sha256')
          .update('xuzhang:ilink-bot-fp:v1:')
          .update(input.credentials.ilink_bot_id)
          .digest('hex')
          .slice(0, 16)
      : null
    const nonSecretMeta: Record<string, unknown> = {
      ...(botFingerprint ? { ilinkBotFingerprint: botFingerprint } : {}),
      boundAt: nowIso,
    }

    if (existingRes.rows[0]) {
      const existing = mapExternalEndpointRecord(existingRes.rows[0])
      this.leaseManager.revokeLocalPoller(existing.id, 'wechat_rebound')

      const encrypted = this.vault.encryptEndpointCredentials(input.credentials, {
        endpointId: existing.id,
        ownerSubject: input.ownerSubject,
        kind: 'wechat_ilink',
      })
      const sameBot =
        Boolean(botFingerprint) &&
        existing.config?.ilinkBotFingerprint === botFingerprint
      const sanitizedPrevConfig = { ...existing.config }
      delete sanitizedPrevConfig.ilinkBotId
      delete sanitizedPrevConfig.ilink_bot_id
      const mergedConfig = { ...sanitizedPrevConfig, ...nonSecretMeta }
      const nextDefaultProjectId =
        input.defaultProjectId !== null ? input.defaultProjectId : existing.defaultProjectId

      const updRes = await this.pool.query(
        `UPDATE external_endpoints
         SET display_name = $3,
             status = 'active',
             encrypted_credentials_json = $4,
             config_json = $5::jsonb,
             default_project_id = $6,
             wakeup_policy = $7,
             debounce_window_ms = $8,
             cursor_state_json = CASE WHEN $9::boolean THEN cursor_state_json ELSE '{}'::jsonb END,
             lease_owner = NULL,
             lease_expires_at = NULL,
             last_error_code = NULL,
             last_error_at = NULL,
             updated_at = $10::timestamptz
         WHERE id = $1 AND owner_subject = $2
         RETURNING *`,
        [
          existing.id,
          input.ownerSubject,
          input.displayName || existing.displayName,
          encrypted,
          JSON.stringify(mergedConfig),
          nextDefaultProjectId,
          input.wakeupPolicy,
          input.debounceWindowMs,
          sameBot,
          nowIso,
        ],
      )
      return mapExternalEndpointSummary(mapExternalEndpointRecord(updRes.rows[0]!))
    }

    return this.createEndpoint(
      input.ownerSubject,
      {
        kind: 'wechat_ilink',
        displayName: input.displayName || '微信收件助手',
        status: 'active',
        defaultProjectId: input.defaultProjectId,
        wakeupPolicy: input.wakeupPolicy,
        debounceWindowMs: input.debounceWindowMs,
        config: nonSecretMeta,
      },
      input.credentials,
    )
  }

  async listBatches(
    ownerSubject: string,
    filters: { endpointId?: string; targetProjectId?: string; limit?: number } = {},
  ): Promise<ExternalIngestBatchSummary[]> {
    await ensureExternalIngestSchema(this.pool)
    const params: unknown[] = [ownerSubject]
    const clauses = ['owner_subject = $1']
    if (filters.endpointId) {
      params.push(filters.endpointId)
      clauses.push(`endpoint_id = $${params.length}`)
    }
    if (filters.targetProjectId) {
      params.push(filters.targetProjectId)
      clauses.push(`target_project_id = $${params.length}`)
    }
    const limit = Math.max(1, Math.min(200, Math.floor(filters.limit ?? 50)))
    params.push(limit)

    const res = await this.pool.query(
      `SELECT * FROM external_ingest_batches
       WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT $${params.length}`,
      params,
    )
    return res.rows.map(mapBatchSummary)
  }
}
