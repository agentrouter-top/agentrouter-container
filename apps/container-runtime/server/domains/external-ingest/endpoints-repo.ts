// Tenant-Scoped External Endpoints & Batches Repository (`endpoints-repo.ts`).
// Handles CRUD for `external_endpoints`, atomic credential encryption/wiping, and batch queries
// while strictly ensuring zero plaintext or ciphertext credentials ever escape into DTOs.
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  CreateExternalEndpointRequestSchema,
  UpdateExternalEndpointRequestSchema,
  type ExternalEndpointAppScope,
  type ExternalEndpointKind,
  type ExternalEndpointSummary,
  type ExternalIngestBatchSummary,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { HttpError } from '../../errors.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import {
  computeWechatBotFingerprint,
  resolveSynchronizedChannelBinding,
} from './channel-authority.ts'
import type { ExternalEndpointRecord, IngestConnector } from './connector-types.ts'

export { computeWechatBotFingerprint }
import type { ExternalCredentialVault } from './credential-vault.ts'
import { ensureExternalIngestSchema } from './external-ingest-schema.ts'
import {
  mapExternalEndpointRecord,
  mapExternalEndpointSummary,
  type PollerLeaseManager,
} from './lease-manager.ts'

export const MAX_ENDPOINTS_PER_TENANT = 16
export const MAX_ENDPOINT_CONFIG_BYTES = 8_192

export interface ExternalEndpointsRepoOptions {
  pool: Pool
  vault: ExternalCredentialVault
  leaseManager: PollerLeaseManager
  getConnector: (kind: ExternalEndpointKind) => IngestConnector | undefined
  onWechatEndpointBound?: (info: {
    ownerSubject: string
    endpointId: string
    ilinkBotFingerprint: string | null
  }) => Promise<void>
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
  private readonly onWechatEndpointBound?: ExternalEndpointsRepoOptions['onWechatEndpointBound']
  private readonly nowFn: () => Date

  constructor(options: ExternalEndpointsRepoOptions) {
    this.pool = options.pool
    this.vault = options.vault
    this.leaseManager = options.leaseManager
    this.getConnector = options.getConnector
    this.onWechatEndpointBound = options.onWechatEndpointBound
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

  private resolveSynchronizedBinding(
    ownerSubject: string,
    current: { defaultProjectId: string | null; defaultTargetUri: string | null },
    patch: { defaultProjectId?: string | null; defaultTargetUri?: string | null },
  ): Promise<{ defaultProjectId: string | null; defaultTargetUri: string | null }> {
    return resolveSynchronizedChannelBinding(ownerSubject, current, patch, (sub, pid) =>
      this.verifyOwnedProject(sub, pid),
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
    const appScope: ExternalEndpointAppScope =
      body.appScope ??
      (body.config?.appScope === 'app_local' ? 'app_local' : 'platform_shared')
    const inferredWxFingerprint =
      body.kind === 'wechat_ilink' && credentials
        ? computeWechatBotFingerprint(
            typeof credentials.ilink_bot_id === 'string'
              ? credentials.ilink_bot_id
              : typeof credentials.ilinkBotId === 'string'
                ? credentials.ilinkBotId
                : null,
            typeof credentials.ilink_user_id === 'string'
              ? credentials.ilink_user_id
              : typeof credentials.ilinkUserId === 'string'
                ? credentials.ilinkUserId
                : null,
          )
        : null
    const cleanCallerConfig: Record<string, unknown> = { ...(body.config ?? {}) }
    delete cleanCallerConfig.ilinkBotFingerprint
    delete cleanCallerConfig.ilinkBotId
    delete cleanCallerConfig.ilink_bot_id
    delete cleanCallerConfig.boundAt
    const mergedConfig: Record<string, unknown> = {
      ...cleanCallerConfig,
      appScope,
      ...(inferredWxFingerprint ? { ilinkBotFingerprint: inferredWxFingerprint } : {}),
    }
    this.assertConfigSizeSafe(mergedConfig)

    if (body.wakeupPolicy === 'urgent' && mergedConfig.allowUrgentWakeup !== true) {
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

    const resolvedBinding = await this.resolveSynchronizedBinding(
      ownerSubject,
      { defaultProjectId: null, defaultTargetUri: null },
      {
        ...(body.defaultProjectId !== undefined ? { defaultProjectId: body.defaultProjectId } : {}),
        ...(body.defaultTargetUri !== undefined ? { defaultTargetUri: body.defaultTargetUri } : {}),
      },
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
          JSON.stringify(mergedConfig),
          resolvedBinding.defaultTargetUri,
          resolvedBinding.defaultProjectId,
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
    const baseConfig = body.config !== undefined ? { ...body.config } : { ...existing.config }
    if (body.config !== undefined) {
      // Never let callers wipe or spoof server-owned channel identity metadata via PATCH { config }
      delete baseConfig.ilinkBotFingerprint
      delete baseConfig.ilinkBotId
      delete baseConfig.ilink_bot_id
      delete baseConfig.boundAt
      if (typeof existing.config.ilinkBotFingerprint === 'string') {
        baseConfig.ilinkBotFingerprint = existing.config.ilinkBotFingerprint
      }
      if (typeof existing.config.boundAt === 'string') {
        baseConfig.boundAt = existing.config.boundAt
      }
    }
    const resolvedAppScope: ExternalEndpointAppScope =
      body.appScope ??
      (baseConfig.appScope === 'app_local'
        ? 'app_local'
        : existing.config.appScope === 'app_local' && body.config === undefined
          ? 'app_local'
          : 'platform_shared')
    const nextConfig: Record<string, unknown> = {
      ...baseConfig,
      appScope: resolvedAppScope,
    }
    this.assertConfigSizeSafe(nextConfig)
    const nextWakeup = body.wakeupPolicy ?? existing.wakeupPolicy
    if (nextWakeup === 'urgent' && nextConfig.allowUrgentWakeup !== true) {
      throw new HttpError(
        403,
        'urgent_wakeup_not_enabled',
        'Urgent wakeup for external endpoints requires config.allowUrgentWakeup=true',
      )
    }

    const resolvedBinding = await this.resolveSynchronizedBinding(
      ownerSubject,
      {
        defaultProjectId: existing.defaultProjectId,
        defaultTargetUri: existing.defaultTargetUri,
      },
      {
        ...(body.defaultProjectId !== undefined ? { defaultProjectId: body.defaultProjectId } : {}),
        ...(body.defaultTargetUri !== undefined ? { defaultTargetUri: body.defaultTargetUri } : {}),
      },
    )
    const nextDefaultProjectId = resolvedBinding.defaultProjectId
    const nextTargetUri = resolvedBinding.defaultTargetUri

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
       LIMIT 16`,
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

  async findActiveWechatEndpointByFingerprint(
    ownerSubject: string,
    botFingerprint: string,
  ): Promise<ExternalEndpointRecord | null> {
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1
         AND kind = 'wechat_ilink'
         AND status <> 'revoked'
         AND config_json->>'ilinkBotFingerprint' = $2
       ORDER BY updated_at DESC
       LIMIT 1`,
      [ownerSubject, botFingerprint],
    )
    if (res.rows[0]) return mapExternalEndpointRecord(res.rows[0])

    // Backward-compatible fallback for legacy WeChat rows lacking `config_json.ilinkBotFingerprint`
    const legacyRes = await this.pool.query(
      `SELECT * FROM external_endpoints
       WHERE owner_subject = $1
         AND kind = 'wechat_ilink'
         AND status <> 'revoked'
         AND (config_json->>'ilinkBotFingerprint') IS NULL
       ORDER BY updated_at DESC
       LIMIT 16`,
      [ownerSubject],
    )
    for (const row of legacyRes.rows) {
      const rec = mapExternalEndpointRecord(row)
      try {
        const creds = this.decryptEndpointCredentials(rec)
        const fp = computeWechatBotFingerprint(
          typeof creds?.ilink_bot_id === 'string' ? creds.ilink_bot_id : null,
          typeof creds?.ilink_user_id === 'string' ? creds.ilink_user_id : null,
        )
        if (fp === botFingerprint) return rec
      } catch {
        // ignore undecryptable legacy records
      }
    }
    return null
  }

  /**
   * Upserts a `wechat_ilink` channel upon QR confirmation, strictly keyed by
   * `(owner_subject, ilinkBotFingerprint)`:
   * - Re-scanning the SAME WeChat account updates/re-auths that exact channel without touching
   *   any other bound WeChat channels.
   * - Scanning a DIFFERENT WeChat account creates a separate independent `wechat_ilink` channel
   *   under the same user (up to `MAX_ENDPOINTS_PER_TENANT = 16`).
   * - Fail-closed `503` if credential vault is unconfigured.
   */
  async upsertWechatIlinkEndpoint(input: {
    ownerSubject: string
    displayName?: string | null
    defaultProjectId?: string | null
    defaultTargetUri?: string | null
    appScope?: ExternalEndpointAppScope | null
    wakeupPolicy?: 'passive_index' | 'when_idle' | null
    debounceWindowMs?: number | null
    credentials: {
      bot_token: string
      ilink_bot_id: string
      baseurl: string
      ilink_user_id: string
      cdn_baseurl: string
    }
  }): Promise<ExternalEndpointSummary> {
    await ensureExternalIngestSchema(this.pool)

    const nowIso = this.nowFn().toISOString()
    const botFingerprint = computeWechatBotFingerprint(
      input.credentials.ilink_bot_id,
      input.credentials.ilink_user_id,
    )

    const existing = botFingerprint
      ? await this.findActiveWechatEndpointByFingerprint(input.ownerSubject, botFingerprint)
      : null

    const resolvedAppScope: ExternalEndpointAppScope =
      input.appScope ??
      (existing?.config?.appScope === 'app_local' ? 'app_local' : 'platform_shared')
    const nonSecretMeta: Record<string, unknown> = {
      appScope: resolvedAppScope,
      ...(botFingerprint ? { ilinkBotFingerprint: botFingerprint } : {}),
      boundAt: nowIso,
    }

    if (existing) {
      this.leaseManager.revokeLocalPoller(existing.id, 'wechat_rebound')

      const bindingPatch: { defaultProjectId?: string | null; defaultTargetUri?: string | null } = {}
      if (input.defaultProjectId !== undefined && input.defaultProjectId !== null) {
        bindingPatch.defaultProjectId = input.defaultProjectId
      }
      if (input.defaultTargetUri !== undefined && input.defaultTargetUri !== null) {
        bindingPatch.defaultTargetUri = input.defaultTargetUri
      }
      const nextBinding = await this.resolveSynchronizedBinding(
        input.ownerSubject,
        {
          defaultProjectId: existing.defaultProjectId,
          defaultTargetUri: existing.defaultTargetUri,
        },
        bindingPatch,
      )

      const encrypted = this.vault.encryptEndpointCredentials(input.credentials, {
        endpointId: existing.id,
        ownerSubject: input.ownerSubject,
        kind: 'wechat_ilink',
      })
      const sanitizedPrevConfig = { ...existing.config }
      delete sanitizedPrevConfig.ilinkBotId
      delete sanitizedPrevConfig.ilink_bot_id
      const mergedConfig = { ...sanitizedPrevConfig, ...nonSecretMeta }
      const nextDisplayName = input.displayName?.trim() || existing.displayName
      const nextWakeupPolicy = input.wakeupPolicy ?? existing.wakeupPolicy
      const nextDebounceMs =
        typeof input.debounceWindowMs === 'number'
          ? input.debounceWindowMs
          : existing.debounceWindowMs

      const updRes = await this.pool.query(
        `UPDATE external_endpoints
         SET display_name = $3,
             status = 'active',
             encrypted_credentials_json = $4,
             config_json = $5::jsonb,
             default_project_id = $6,
             default_target_uri = $7,
             wakeup_policy = $8,
             debounce_window_ms = $9,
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
          nextDisplayName,
          encrypted,
          JSON.stringify(mergedConfig),
          nextBinding.defaultProjectId,
          nextBinding.defaultTargetUri,
          nextWakeupPolicy,
          nextDebounceMs,
          nowIso,
        ],
      )
      const updatedSummary = mapExternalEndpointSummary(mapExternalEndpointRecord(updRes.rows[0]!))
      if (this.onWechatEndpointBound) {
        await this.onWechatEndpointBound({
          ownerSubject: input.ownerSubject,
          endpointId: updatedSummary.id,
          ilinkBotFingerprint: botFingerprint,
        })
      }
      return updatedSummary
    }

    const createPayload: Record<string, unknown> = {
      kind: 'wechat_ilink',
      displayName: input.displayName?.trim() || '微信助手',
      status: 'active',
      appScope: resolvedAppScope,
      wakeupPolicy: input.wakeupPolicy ?? 'when_idle',
      debounceWindowMs: input.debounceWindowMs ?? 20_000,
      config: nonSecretMeta,
    }
    if (input.defaultProjectId !== undefined) {
      createPayload.defaultProjectId = input.defaultProjectId
    }
    if (input.defaultTargetUri !== undefined) {
      createPayload.defaultTargetUri = input.defaultTargetUri
    }
    const createdSummary = await this.createEndpoint(input.ownerSubject, createPayload, input.credentials)
    if (this.onWechatEndpointBound) {
      await this.onWechatEndpointBound({
        ownerSubject: input.ownerSubject,
        endpointId: createdSummary.id,
        ilinkBotFingerprint: botFingerprint,
      })
    }
    return createdSummary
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
