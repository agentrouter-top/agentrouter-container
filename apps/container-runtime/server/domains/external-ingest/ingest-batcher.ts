// 20s Sliding / 90s Capped Debounce Batcher & Background Worker (`ingest-batcher.ts`).
// Handles staging, deduplication (`external_msg_id` + `sha256`), sliding debounce windowing,
// early burst flush (`>= 20` items), and periodic flush / poller lease lifecycle.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  EXTERNAL_INGEST_DEFAULTS,
  type ExternalEndpointKind,
  type ExternalEndpointSummary,
  type ExternalIngestBatchSummary,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { safeEntitySegment } from '../../path-safety.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { toIso } from '../shared/mappers.ts'
import { executeClaimedBatchFlush, type FlushBatchResult } from './batch-flusher.ts'
import type {
  EmitExternalMeshEventFn,
  EnqueueExternalItemResult,
  ExternalEndpointRecord,
  IngestConnector,
  NormalizedIngestItem,
} from './connector-types.ts'
import type { ExternalCredentialVault } from './credential-vault.ts'
import { ExternalEndpointsRepo } from './endpoints-repo.ts'
import { ensureExternalIngestSchema } from './external-ingest-schema.ts'
import {
  buildSourceEndpointUri,
  buildTargetEndpointUri,
  resolveIngestDestination,
  sanitizeExternalIngestFile,
} from './ingest-router.ts'
import type { PollerLeaseManager } from './lease-manager.ts'

export type { FlushBatchResult }

export interface ExternalIngestServiceOptions {
  pool: Pool
  store: ContainerStore
  storage: SandboxStorage
  vault: ExternalCredentialVault
  leaseManager: PollerLeaseManager
  emitMeshEvent?: EmitExternalMeshEventFn
  maxProjectStorageBytes?: number
  maxUploadBytes?: number
  batchPollIntervalMs?: number
  debounceMaxCapMs?: number
  earlyFlushItemCount?: number
  now?: () => Date
  onLog?: (message: string) => void
}

export class ExternalIngestService {
  readonly pool: Pool
  readonly store: ContainerStore
  readonly storage: SandboxStorage
  readonly vault: ExternalCredentialVault
  readonly leaseManager: PollerLeaseManager
  readonly endpoints: ExternalEndpointsRepo

  private readonly emitMeshEvent?: EmitExternalMeshEventFn
  private readonly maxProjectStorageBytes: number
  private readonly maxUploadBytes: number
  private readonly batchPollIntervalMs: number
  private readonly debounceMaxCapMs: number
  private readonly earlyFlushItemCount: number
  private readonly nowFn: () => Date
  private readonly log: (msg: string) => void
  private readonly connectors = new Map<ExternalEndpointKind, IngestConnector>()

  private flushTimer: ReturnType<typeof setInterval> | null = null
  private flushingTick = false
  private stopped = false

  constructor(options: ExternalIngestServiceOptions) {
    this.pool = options.pool
    this.store = options.store
    this.storage = options.storage
    this.vault = options.vault
    this.leaseManager = options.leaseManager
    this.emitMeshEvent = options.emitMeshEvent
    this.maxProjectStorageBytes = Math.max(0, Number(options.maxProjectStorageBytes ?? 0))
    this.maxUploadBytes = Math.max(
      1024,
      Number(options.maxUploadBytes ?? options.store.container.bridgePolicy.maxFileBytes),
    )
    this.batchPollIntervalMs = Math.max(
      0,
      Math.floor(options.batchPollIntervalMs ?? EXTERNAL_INGEST_DEFAULTS.BATCH_POLL_INTERVAL_MS),
    )
    this.debounceMaxCapMs = Math.max(
      1_000,
      Math.floor(options.debounceMaxCapMs ?? EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_MAX_CAP_MS),
    )
    this.earlyFlushItemCount = Math.max(
      1,
      Math.floor(options.earlyFlushItemCount ?? EXTERNAL_INGEST_DEFAULTS.BATCH_MAX_ITEMS_EARLY_FLUSH),
    )
    this.nowFn = options.now ?? (() => new Date())
    this.log =
      options.onLog ??
      ((msg: string) => {
        process.stderr.write(`[external-ingest:batcher] ${msg}\n`)
      })
    this.endpoints = new ExternalEndpointsRepo({
      pool: this.pool,
      vault: this.vault,
      leaseManager: this.leaseManager,
      getConnector: (k) => this.connectors.get(k),
      now: this.nowFn,
    })
  }

  registerConnector(connector: IngestConnector): void {
    this.connectors.set(connector.kind, connector)
  }

  // ---- Endpoint Repository Delegates --------------------------------------------------------------------

  ensureBuiltInUrlIngestEndpoint(ownerSubject: string): Promise<ExternalEndpointRecord> {
    return this.endpoints.ensureBuiltInUrlIngestEndpoint(ownerSubject)
  }
  listEndpoints(ownerSubject: string): Promise<ExternalEndpointSummary[]> {
    return this.endpoints.listEndpoints(ownerSubject)
  }
  getEndpointSummary(ownerSubject: string, endpointId: string): Promise<ExternalEndpointSummary> {
    return this.endpoints.getEndpointSummary(ownerSubject, endpointId)
  }
  createEndpoint(
    ownerSubject: string,
    rawBody: unknown,
    credentials?: Record<string, unknown> | null,
  ): Promise<ExternalEndpointSummary> {
    return this.endpoints.createEndpoint(ownerSubject, rawBody, credentials)
  }
  updateEndpoint(
    ownerSubject: string,
    endpointId: string,
    rawBody: unknown,
  ): Promise<ExternalEndpointSummary> {
    return this.endpoints.updateEndpoint(ownerSubject, endpointId, rawBody)
  }
  revokeEndpoint(
    ownerSubject: string,
    endpointId: string,
  ): Promise<{ ok: true; id: string; status: 'revoked' }> {
    return this.endpoints.revokeEndpoint(ownerSubject, endpointId)
  }
  decryptEndpointCredentials(endpoint: ExternalEndpointRecord): Record<string, unknown> | null {
    return this.endpoints.decryptEndpointCredentials(endpoint)
  }
  listBatches(
    ownerSubject: string,
    filters?: { endpointId?: string; targetProjectId?: string; limit?: number },
  ): Promise<ExternalIngestBatchSummary[]> {
    return this.endpoints.listBatches(ownerSubject, filters)
  }

  // ---- Enqueue & 20s Sliding / 90s Capped Debounce Batching ---------------------------------------------

  async enqueueItem(input: NormalizedIngestItem): Promise<EnqueueExternalItemResult> {
    await ensureExternalIngestSchema(this.pool)
    const endpoint = await this.endpoints.getEndpointRecordOrThrow(
      input.ownerSubject,
      input.endpointId,
    )
    if (endpoint.status !== 'active') {
      throw new HttpError(
        409,
        'endpoint_not_active',
        `External endpoint ${endpoint.id} is "${endpoint.status}" and cannot ingest items`,
      )
    }
    if (input.data.byteLength > this.maxUploadBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Ingested item exceeds maximum allowed size (${this.maxUploadBytes} bytes)`,
      )
    }

    const { safeFilename, mimeType } = sanitizeExternalIngestFile({
      filename: input.filename,
      mimeType: input.mimeType,
      data: input.data,
    })
    const sha256 = createHash('sha256').update(input.data).digest('hex')
    const bytes = input.data.byteLength
    const now = this.nowFn()
    const nowIso = now.toISOString()

    // 1. Dedupe Check 1: `(endpoint_id, external_msg_id)`
    const msgDupRes = await this.pool.query(
      `SELECT i.*, b.target_project_id, b.mesh_signal_id, b.status AS batch_status
       FROM external_ingest_items i
       LEFT JOIN external_ingest_batches b ON b.id = i.batch_id
       WHERE i.endpoint_id = $1 AND i.external_msg_id = $2
       LIMIT 1`,
      [endpoint.id, input.externalMsgId],
    )
    if (msgDupRes.rows[0]) {
      const row = msgDupRes.rows[0]
      const targetProjectId = row.target_project_id ? String(row.target_project_id) : null
      return {
        deduplicated: true,
        dedupeReason: 'external_msg_id',
        endpointId: endpoint.id,
        batchId: String(row.batch_id ?? ''),
        itemId: String(row.id),
        targetKind: targetProjectId ? 'project' : 'personal_space',
        targetProjectId,
        flushed: String(row.batch_status ?? '') === 'completed',
        archivedFileId: row.archived_file_id ? String(row.archived_file_id) : null,
        archivedPath: row.storage_rel_path ? String(row.storage_rel_path) : null,
        meshSignalId: row.mesh_signal_id ? String(row.mesh_signal_id) : null,
        directoryIndexSignature: null,
        sha256: String(row.sha256),
        bytes: Number(row.bytes ?? bytes),
      }
    }

    // 2. Deterministic 0-token destination routing
    const route = await resolveIngestDestination(this.pool, {
      endpointId: endpoint.id,
      ownerSubject: input.ownerSubject,
      explicitProjectId: input.explicitProjectId,
      routingText: input.routingText,
      endpointDefaultProjectId: endpoint.defaultProjectId,
    })

    // 3. Dedupe Check 2: identical `sha256` inside collecting batch OR within `dedupeWithinHours`
    const lookbackCutoffIso =
      input.dedupeWithinHours && input.dedupeWithinHours > 0
        ? new Date(now.getTime() - input.dedupeWithinHours * 3_600_000).toISOString()
        : null
    const shaDupRes = await this.pool.query(
      `SELECT i.*, b.target_project_id, b.mesh_signal_id, b.status AS batch_status
       FROM external_ingest_items i
       INNER JOIN external_ingest_batches b ON b.id = i.batch_id
       WHERE i.endpoint_id = $1
         AND i.owner_subject = $2
         AND i.sha256 = $3
         AND (
           (b.status = 'collecting' AND b.batch_key = $4 AND i.status = 'staged')
           OR (
             $5::timestamptz IS NOT NULL
             AND i.status = 'archived'
             AND b.target_project_id IS NOT DISTINCT FROM $6::text
             AND i.created_at >= $5::timestamptz
           )
         )
       ORDER BY i.created_at DESC
       LIMIT 1`,
      [endpoint.id, input.ownerSubject, sha256, route.batchKey, lookbackCutoffIso, route.targetProjectId],
    )
    if (shaDupRes.rows[0]) {
      const existing = shaDupRes.rows[0]
      const dedupeItemId = `eii_${randomUUID().replace(/-/g, '').slice(0, 12)}`
      await this.pool
        .query(
          `INSERT INTO external_ingest_items (
             id, batch_id, endpoint_id, owner_subject, external_msg_id,
             content_kind, sha256, mime_type, bytes, storage_rel_path,
             archived_file_id, raw_meta_json, status, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, 'deduped', $13::timestamptz)
           ON CONFLICT (endpoint_id, external_msg_id) DO NOTHING`,
          [
            dedupeItemId,
            existing.batch_id ? String(existing.batch_id) : null,
            endpoint.id,
            input.ownerSubject,
            input.externalMsgId,
            input.contentKind,
            sha256,
            mimeType,
            bytes,
            existing.storage_rel_path ? String(existing.storage_rel_path) : null,
            existing.archived_file_id ? String(existing.archived_file_id) : null,
            JSON.stringify({ ...(input.rawMeta ?? {}), dedupeOfItemId: String(existing.id) }),
            nowIso,
          ],
        )
        .catch(() => {})

      const existingPid = existing.target_project_id ? String(existing.target_project_id) : null
      return {
        deduplicated: true,
        dedupeReason: 'sha256',
        endpointId: endpoint.id,
        batchId: String(existing.batch_id ?? ''),
        itemId: String(existing.id),
        targetKind: existingPid ? 'project' : 'personal_space',
        targetProjectId: existingPid,
        flushed: String(existing.batch_status ?? '') === 'completed',
        archivedFileId: existing.archived_file_id ? String(existing.archived_file_id) : null,
        archivedPath: existing.storage_rel_path ? String(existing.storage_rel_path) : null,
        meshSignalId: existing.mesh_signal_id ? String(existing.mesh_signal_id) : null,
        directoryIndexSignature: null,
        sha256,
        bytes,
      }
    }

    // 4. Write crash-safe staging blob before DB commit
    const itemId = `eii_${randomUUID().replace(/-/g, '').slice(0, 12)}`
    const safeSub = safeEntitySegment(input.ownerSubject, 'tenant')
    const stagingKey = `tenants/${safeSub}/external-staging/${endpoint.id}/${itemId}/${safeFilename}`
    await this.storage.provider.putFile({
      key: stagingKey,
      data: input.data,
      contentType: mimeType,
      expectedSha256: sha256,
    })

    const effectiveWindowMs = input.flushImmediately ? 0 : endpoint.debounceWindowMs
    const itemMeta: Record<string, unknown> = {
      ...(input.rawMeta ?? {}),
      filename: safeFilename,
      matchedBy: route.matchedBy,
      fallbackReason: route.fallbackReason,
      ...(input.wakeupPolicyOverride ? { wakeupPolicyOverride: input.wakeupPolicyOverride } : {}),
    }

    let stagedBatchId: string
    let shouldFlushNow = Boolean(input.flushImmediately)

    try {
      const txOut = await withTransaction(this.pool, async (client) => {
        const curBatchRes = await client.query(
          `SELECT * FROM external_ingest_batches
           WHERE endpoint_id = $1 AND batch_key = $2 AND status = 'collecting'
           FOR UPDATE`,
          [endpoint.id, route.batchKey],
        )

        let batchId: string
        if (curBatchRes.rows[0]) {
          const batchRow = curBatchRes.rows[0]
          batchId = String(batchRow.id)
          const nextCount = Number(batchRow.item_count ?? 0) + 1
          const createdMs = new Date(toIso(batchRow.created_at)).getTime()
          const maxCapMs = createdMs + this.debounceMaxCapMs
          const slidingMs = now.getTime() + effectiveWindowMs
          const flushEarly = Boolean(input.flushImmediately) || nextCount >= this.earlyFlushItemCount
          const nextFlushMs = flushEarly ? now.getTime() : Math.min(maxCapMs, slidingMs)

          await client.query(
            `UPDATE external_ingest_batches
             SET item_count = $2, flush_after_at = $3::timestamptz, updated_at = $4::timestamptz
             WHERE id = $1`,
            [batchId, nextCount, new Date(nextFlushMs).toISOString(), nowIso],
          )
          if (flushEarly) shouldFlushNow = true
        } else {
          batchId = `eib_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          const flushEarly = Boolean(input.flushImmediately) || 1 >= this.earlyFlushItemCount
          const flushAfterIso = new Date(
            flushEarly ? now.getTime() : now.getTime() + effectiveWindowMs,
          ).toISOString()

          await client.query(
            `INSERT INTO external_ingest_batches (
               id, endpoint_id, owner_subject, target_project_id, batch_key,
               status, item_count, flush_after_at, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, 'collecting', 1, $6::timestamptz, $7::timestamptz, $7::timestamptz)`,
            [batchId, endpoint.id, input.ownerSubject, route.targetProjectId, route.batchKey, flushAfterIso, nowIso],
          )
          if (flushEarly) shouldFlushNow = true
        }

        await client.query(
          `INSERT INTO external_ingest_items (
             id, batch_id, endpoint_id, owner_subject, external_msg_id,
             content_kind, sha256, mime_type, bytes, storage_rel_path,
             raw_meta_json, status, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'staged', $12::timestamptz)`,
          [
            itemId,
            batchId,
            endpoint.id,
            input.ownerSubject,
            input.externalMsgId,
            input.contentKind,
            sha256,
            mimeType,
            bytes,
            stagingKey,
            JSON.stringify(itemMeta),
            nowIso,
          ],
        )
        return { batchId }
      })
      stagedBatchId = txOut.batchId
    } catch (err) {
      await this.storage.deleteStoredFile(stagingKey).catch(() => {})
      throw err
    }

    if (shouldFlushNow) {
      const flushed = await this.flushBatchById(stagedBatchId)
      const archived = flushed?.archivedItems.find((x) => x.itemId === itemId) ?? flushed?.archivedItems[0]
      return {
        deduplicated: false,
        endpointId: endpoint.id,
        batchId: stagedBatchId,
        itemId,
        targetKind: route.targetKind,
        targetProjectId: route.targetProjectId,
        flushed: Boolean(flushed),
        archivedFileId: archived?.fileId ?? null,
        archivedPath: archived?.path ?? null,
        meshSignalId: flushed?.meshSignalId ?? null,
        directoryIndexSignature: flushed?.directoryIndexSignature ?? null,
        sha256,
        bytes,
      }
    }

    return {
      deduplicated: false,
      endpointId: endpoint.id,
      batchId: stagedBatchId,
      itemId,
      targetKind: route.targetKind,
      targetProjectId: route.targetProjectId,
      flushed: false,
      archivedFileId: null,
      archivedPath: null,
      meshSignalId: null,
      directoryIndexSignature: null,
      sha256,
      bytes,
    }
  }

  // ---- Batch Flush Triggers & Background Worker ---------------------------------------------------------

  private flusherDeps() {
    return {
      pool: this.pool,
      store: this.store,
      storage: this.storage,
      emitMeshEvent: this.emitMeshEvent,
      maxProjectStorageBytes: this.maxProjectStorageBytes,
      maxUploadBytes: this.maxUploadBytes,
      nowFn: this.nowFn,
      getConnector: (k: ExternalEndpointKind) => this.connectors.get(k),
      decryptEndpointCredentials: (ep: ExternalEndpointRecord) => this.decryptEndpointCredentials(ep),
    }
  }

  async flushDueBatchesOnce(nowOverride?: Date, maxBatches = 10): Promise<FlushBatchResult[]> {
    await ensureExternalIngestSchema(this.pool)
    const nowIso = (nowOverride ?? this.nowFn()).toISOString()

    const claimedIds = await withTransaction(this.pool, async (client) => {
      const dueRes = await client.query(
        `SELECT id FROM external_ingest_batches
         WHERE status = 'collecting' AND flush_after_at <= $1::timestamptz
         ORDER BY flush_after_at ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [nowIso, maxBatches],
      )
      const ids = dueRes.rows.map((r) => String(r.id))
      if (ids.length === 0) return []
      await client.query(
        `UPDATE external_ingest_batches
         SET status = 'flushing', updated_at = $2::timestamptz
         WHERE id = ANY($1::text[]) AND status = 'collecting'`,
        [ids, nowIso],
      )
      return ids
    })

    const results: FlushBatchResult[] = []
    const deps = this.flusherDeps()
    for (const batchId of claimedIds) {
      try {
        const res = await executeClaimedBatchFlush(deps, batchId)
        if (res) results.push(res)
      } catch (err) {
        this.log(`batch ${batchId} flush error: ${err instanceof Error ? err.message : String(err)}`)
      }
    }
    return results
  }

  async flushBatchById(batchId: string): Promise<FlushBatchResult | null> {
    await ensureExternalIngestSchema(this.pool)
    const nowIso = this.nowFn().toISOString()
    const claimRes = await this.pool.query(
      `UPDATE external_ingest_batches
       SET status = 'flushing', updated_at = $2::timestamptz
       WHERE id = $1 AND status = 'collecting'
       RETURNING id`,
      [batchId, nowIso],
    )
    if (!claimRes.rows[0]) return null
    return executeClaimedBatchFlush(this.flusherDeps(), batchId)
  }

  start(): void {
    this.stopped = false
    if (!this.flushTimer && this.batchPollIntervalMs > 0) {
      this.flushTimer = setInterval(() => {
        if (this.stopped || this.flushingTick) return
        this.flushingTick = true
        void this.flushDueBatchesOnce()
          .catch((err) => this.log(`batch poll error: ${err instanceof Error ? err.message : String(err)}`))
          .finally(() => {
            this.flushingTick = false
          })
      }, this.batchPollIntervalMs)
      this.flushTimer.unref?.()
    }

    this.leaseManager.start(this.connectors, {
      decryptCredentials: (ep) => this.decryptEndpointCredentials(ep),
      enqueueItem: (item) => this.enqueueItem(item),
      updateCursorState: async (endpointId, fencingToken, cursorState) => {
        const res = await this.pool.query(
          `UPDATE external_endpoints SET cursor_state_json = $4::jsonb, updated_at = NOW()
           WHERE id = $1 AND lease_owner = $2 AND lease_fencing_token = $3 AND status = 'active'`,
          [endpointId, this.leaseManager.leaseOwner, fencingToken, JSON.stringify(cursorState)],
        )
        if ((res.rowCount ?? 0) === 0) {
          throw new HttpError(409, 'lease_fencing_lost', 'Lost endpoint lease before updating cursor')
        }
      },
      updateCredentials: async (ep, fencingToken, creds) => {
        const enc = this.vault.encryptEndpointCredentials(creds, {
          endpointId: ep.id,
          ownerSubject: ep.ownerSubject,
          kind: ep.kind,
        })
        const res = await this.pool.query(
          `UPDATE external_endpoints SET encrypted_credentials_json = $4, updated_at = NOW()
           WHERE id = $1 AND lease_owner = $2 AND lease_fencing_token = $3 AND status = 'active'`,
          [ep.id, this.leaseManager.leaseOwner, fencingToken, enc],
        )
        if ((res.rowCount ?? 0) === 0) {
          throw new HttpError(409, 'lease_fencing_lost', 'Lost endpoint lease before updating credentials')
        }
      },
      markReauthRequired: async (ep, errorCode) => {
        await this.pool.query(
          `UPDATE external_endpoints
           SET status = 'reauth_required', lease_owner = NULL, lease_expires_at = NULL,
               last_error_code = $2, last_error_at = NOW(), updated_at = NOW()
           WHERE id = $1`,
          [ep.id, errorCode],
        )
        this.leaseManager.revokeLocalPoller(ep.id, errorCode)
        if (this.emitMeshEvent) {
          await this.emitMeshEvent({
            fromUri: buildSourceEndpointUri(ep.ownerSubject, ep.kind, ep.id),
            toUri: buildTargetEndpointUri(ep.defaultProjectId, ep.ownerSubject),
            topic: 'external.endpoint.reauth_required',
            severity: 'high',
            title: `外部信息源需要重新授权（${ep.kind}）`,
            summary: `外部端点 ${ep.id} 触发授权失效（${errorCode}），已自动暂停拉取并保留已归档资料。`,
            payload: { endpointId: ep.id, sourceKind: ep.kind, targetProjectId: ep.defaultProjectId, errorCode },
            attachments: [],
            wakeupPolicy: 'passive_index',
            trustLevel: 'untrusted_external',
            ownerSubject: ep.ownerSubject,
            targetProjectId: ep.defaultProjectId,
            idempotencyKey: `ext_reauth:${ep.id}:${errorCode}:${Math.floor(Date.now() / 60_000)}`,
          }).catch(() => {})
        }
      },
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    await this.leaseManager.stop()
  }
}
