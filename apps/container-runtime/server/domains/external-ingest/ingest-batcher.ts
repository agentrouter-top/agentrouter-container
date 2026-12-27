// 5s Sliding / 90s Capped Debounce Batcher & Event-Driven Background Worker (`ingest-batcher.ts`).
// - Concurrency-safe staging: isolated immediate batches for `flushImmediately: true`, atomic
//   `ON CONFLICT ... DO UPDATE` for debounced batches, idempotent `external_msg_id` race handling.
// - Exact earliest-due `setTimeout` wake alongside safety-net polling so batches flush at exact due time.
// - Crash-resilient flush recovery: reclaims stale `'flushing'` batches after pod restarts.
// - Clean shutdown drain: awaits bounded in-flight flush ticks before returning from `stop()`.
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
import type { ChannelAuthority } from './channel-authority.ts'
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

const DEFAULT_STALE_FLUSHING_MS = 120_000
const STOP_FLUSH_DRAIN_TIMEOUT_MS = 5_000

class DuplicateMsgIdRaceError extends Error {
  constructor() {
    super('duplicate_external_msg_id_race')
  }
}

export interface ExternalIngestServiceOptions {
  pool: Pool
  store: ContainerStore
  storage: SandboxStorage
  vault: ExternalCredentialVault
  leaseManager: PollerLeaseManager
  emitMeshEvent?: EmitExternalMeshEventFn
  maxProjectStorageBytes?: number
  maxUploadBytes?: number
  defaultDebounceWindowMs?: number
  batchPollIntervalMs?: number
  debounceMaxCapMs?: number
  earlyFlushItemCount?: number
  staleFlushingMs?: number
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
  private readonly staleFlushingMs: number
  private readonly nowFn: () => Date
  private readonly log: (msg: string) => void
  private readonly connectors = new Map<ExternalEndpointKind, IngestConnector>()
  private channelAuthority?: ChannelAuthority

  private flushTimer: ReturnType<typeof setInterval> | null = null
  private dueFlushTimer: ReturnType<typeof setTimeout> | null = null
  private dueFlushAtMs: number | null = null
  private inFlightFlushPromise: Promise<void> | null = null
  private flushRerunRequested = false
  private flushRerunFromDueTimer = false
  private started = false
  private stopped = false

  constructor(options: ExternalIngestServiceOptions) {
    this.pool = options.pool
    this.store = options.store
    this.storage = options.storage
    this.vault = options.vault
    this.leaseManager = options.leaseManager
    this.emitMeshEvent = options.emitMeshEvent
    this.maxProjectStorageBytes = Math.max(0, Number(options.maxProjectStorageBytes ?? 0))
    this.maxUploadBytes = Math.max(1024, Number(options.maxUploadBytes ?? options.store.container.bridgePolicy.maxFileBytes))
    this.batchPollIntervalMs = Math.max(0, Math.floor(options.batchPollIntervalMs ?? EXTERNAL_INGEST_DEFAULTS.BATCH_POLL_INTERVAL_MS))
    this.debounceMaxCapMs = Math.max(1_000, Math.floor(options.debounceMaxCapMs ?? EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_MAX_CAP_MS))
    this.earlyFlushItemCount = Math.max(1, Math.floor(options.earlyFlushItemCount ?? EXTERNAL_INGEST_DEFAULTS.BATCH_MAX_ITEMS_EARLY_FLUSH))
    this.staleFlushingMs = Math.max(1_000, Math.floor(options.staleFlushingMs ?? DEFAULT_STALE_FLUSHING_MS))
    this.nowFn = options.now ?? (() => new Date())
    this.log = options.onLog ?? ((msg: string) => { process.stderr.write(`[external-ingest:batcher] ${msg}\n`) })
    this.endpoints = new ExternalEndpointsRepo({
      pool: this.pool,
      vault: this.vault,
      leaseManager: this.leaseManager,
      getConnector: (k) => this.connectors.get(k),
      onWechatEndpointBound: async (info) => {
        if (typeof this.store.recordWechatFingerprintBind === 'function') {
          await this.store.recordWechatFingerprintBind({
            ownerSubject: info.ownerSubject,
            ilinkBotFingerprint: info.ilinkBotFingerprint,
          })
        }
      },
      assertWechatChannelLimitTx: async (client, ownerSubject, activeWechatCount) => {
        if (typeof this.store.evaluateAccountEntitlement !== 'function') return
        let isGuest = ownerSubject.startsWith('gst_')
        if (isGuest) {
          try {
            const accRes = await client.query(
              `SELECT 1 FROM customer_accounts WHERE subject = $1 LIMIT 1`,
              [ownerSubject],
            )
            if (accRes.rows[0]) isGuest = false
          } catch {
            // keep default startsWith('gst_') check if table unavailable
          }
        }
        const isExplicitOperator =
          !isGuest &&
          !ownerSubject.startsWith('gst_') &&
          Array.isArray(this.store.operatorSubjects) &&
          this.store.operatorSubjects.includes(ownerSubject)
        const { resolved, decision } = await this.store.evaluateAccountEntitlement({
          subject: ownerSubject,
          isGuest,
          isExplicitOperator,
          queryable: client,
          key: 'wechatChannelsLimit',
          currentUsage: activeWechatCount,
        })
        if (!decision.allowed) {
          throw new HttpError(403, 'entitlement_required', this.store.formatEntitlementBlockedMessage(decision), {
            featureKey: 'wechatChannelsLimit',
            currentUsage: activeWechatCount,
            limit: decision.currentValue,
            currentPlanId: resolved.planId,
            currentPlanName: resolved.planName,
            requiredPlanId: decision.requiredPlanId,
            requiredPlanName: decision.requiredPlanName,
            upgradeSuggested: decision.upgradeSuggested,
          })
        }
      },
      now: this.nowFn,
      defaultDebounceWindowMs: options.defaultDebounceWindowMs,
    })
  }

  registerConnector(connector: IngestConnector): void {
    this.connectors.set(connector.kind, connector)
  }

  setChannelAuthority(authority: ChannelAuthority): void {
    this.channelAuthority = authority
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

  // ---- Dedupe Helper ------------------------------------------------------------------------------------

  private async findActiveMsgIdDuplicate(
    endpointId: string,
    externalMsgId: string,
    fallbackBytes: number,
  ): Promise<EnqueueExternalItemResult | null> {
    const res = await this.pool.query(
      `SELECT i.*, b.target_project_id, b.mesh_signal_id, b.status AS batch_status
       FROM external_ingest_items i
       LEFT JOIN external_ingest_batches b ON b.id = i.batch_id
       WHERE i.endpoint_id = $1
         AND i.external_msg_id = $2
         AND i.status <> 'failed'
       ORDER BY i.created_at DESC
       LIMIT 1`,
      [endpointId, externalMsgId],
    )
    const row = res.rows[0]
    if (!row) return null
    const targetProjectId = row.target_project_id ? String(row.target_project_id) : null
    return {
      deduplicated: true,
      dedupeReason: 'external_msg_id',
      endpointId,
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
      bytes: Number(row.bytes ?? fallbackBytes),
    }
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

    // 1. Dedupe Check 1: active `(endpoint_id, external_msg_id)` (ignores `'failed'` so retries work!)
    const msgDup = await this.findActiveMsgIdDuplicate(endpoint.id, input.externalMsgId, bytes)
    if (msgDup) return msgDup

    // 2. Deterministic 0-token destination routing
    const route = await resolveIngestDestination(this.pool, {
      endpointId: endpoint.id,
      ownerSubject: input.ownerSubject,
      explicitProjectId: input.explicitProjectId,
      routingText: input.routingText,
      endpointDefaultProjectId: endpoint.defaultProjectId,
      endpointDefaultTargetUri: endpoint.defaultTargetUri,
      enableSingleActiveProjectAutoRoute: endpoint.kind !== 'url_ingest',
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
           ON CONFLICT (endpoint_id, external_msg_id) WHERE status <> 'failed' DO NOTHING`,
          [
            dedupeItemId, existing.batch_id ? String(existing.batch_id) : null, endpoint.id, input.ownerSubject,
            input.externalMsgId, input.contentKind, sha256, mimeType, bytes,
            existing.storage_rel_path ? String(existing.storage_rel_path) : null,
            existing.archived_file_id ? String(existing.archived_file_id) : null,
            JSON.stringify({ ...(input.rawMeta ?? {}), dedupeOfItemId: String(existing.id) }), nowIso,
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
    let alreadyClaimedForFlush = false
    let shouldFlushCollectingBatch = false
    let stagedFlushAtMs: number | null = null

    try {
      const txOut = await withTransaction(this.pool, async (client) => {
        let batchId: string
        let claimedDirectly = false
        let triggerEarlyFlush = false
        let nextFlushAtMs: number | null = null

        if (input.flushImmediately) {
          // Isolated immediate batch created directly in `'flushing'` -> zero contention between
          // concurrent `POST /api/ingest/url` calls on the same subject/project!
          batchId = `eib_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          const isolatedBatchKey = `${route.batchKey}:imm:${itemId}`
          await client.query(
            `INSERT INTO external_ingest_batches (
               id, endpoint_id, owner_subject, target_project_id, batch_key,
               status, item_count, flush_after_at, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, 'flushing', 1, $6::timestamptz, $6::timestamptz, $6::timestamptz)`,
            [batchId, endpoint.id, input.ownerSubject, route.targetProjectId, isolatedBatchKey, nowIso],
          )
          claimedDirectly = true
        } else {
          // Atomic cold-batch upsert (PG 15+ & PGlite compatible): eliminates concurrent `23505` races!
          const candidateBatchId = `eib_${randomUUID().replace(/-/g, '').slice(0, 12)}`
          const initialFlushIso = new Date(now.getTime() + effectiveWindowMs).toISOString()
          const upsertRes = await client.query(
            `INSERT INTO external_ingest_batches (
               id, endpoint_id, owner_subject, target_project_id, batch_key,
               status, item_count, flush_after_at, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, 'collecting', 1, $6::timestamptz, $7::timestamptz, $7::timestamptz)
             ON CONFLICT (endpoint_id, batch_key) WHERE status = 'collecting'
             DO UPDATE SET
               item_count = external_ingest_batches.item_count + 1,
               updated_at = EXCLUDED.updated_at
             RETURNING id, item_count, created_at`,
            [candidateBatchId, endpoint.id, input.ownerSubject, route.targetProjectId, route.batchKey, initialFlushIso, nowIso],
          )
          const batchRow = upsertRes.rows[0]!
          batchId = String(batchRow.id)
          const nextCount = Number(batchRow.item_count ?? 1)
          const createdMs = new Date(toIso(batchRow.created_at)).getTime()
          const maxCapMs = createdMs + this.debounceMaxCapMs
          const slidingMs = now.getTime() + effectiveWindowMs
          triggerEarlyFlush = nextCount >= this.earlyFlushItemCount
          const nextFlushMs = triggerEarlyFlush ? now.getTime() : Math.min(maxCapMs, slidingMs)
          nextFlushAtMs = nextFlushMs

          await client.query(
            `UPDATE external_ingest_batches SET flush_after_at = $2::timestamptz WHERE id = $1`,
            [batchId, new Date(nextFlushMs).toISOString()],
          )
        }

        // Atomic duplicate `external_msg_id` guard: rolls back batch increment cleanly if raced!
        const insItemRes = await client.query(
          `INSERT INTO external_ingest_items (
             id, batch_id, endpoint_id, owner_subject, external_msg_id,
             content_kind, sha256, mime_type, bytes, storage_rel_path,
             raw_meta_json, status, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, 'staged', $12::timestamptz)
           ON CONFLICT (endpoint_id, external_msg_id) WHERE status <> 'failed' DO NOTHING
           RETURNING id`,
          [
            itemId, batchId, endpoint.id, input.ownerSubject, input.externalMsgId,
            input.contentKind, sha256, mimeType, bytes, stagingKey, JSON.stringify(itemMeta), nowIso,
          ],
        )
        if (insItemRes.rows.length === 0) {
          throw new DuplicateMsgIdRaceError()
        }

        return { batchId, claimedDirectly, triggerEarlyFlush, nextFlushAtMs }
      })

      stagedBatchId = txOut.batchId
      alreadyClaimedForFlush = txOut.claimedDirectly
      shouldFlushCollectingBatch = txOut.triggerEarlyFlush
      stagedFlushAtMs = txOut.nextFlushAtMs
    } catch (err) {
      await this.storage.deleteStoredFile(stagingKey).catch(() => {})
      if (err instanceof DuplicateMsgIdRaceError) {
        const racedDup = await this.findActiveMsgIdDuplicate(endpoint.id, input.externalMsgId, bytes)
        if (racedDup) return racedDup
      }
      throw err
    }

    if (alreadyClaimedForFlush || shouldFlushCollectingBatch) {
      const flushed = alreadyClaimedForFlush
        ? await executeClaimedBatchFlush(this.flusherDeps(), stagedBatchId)
        : await this.flushBatchById(stagedBatchId)
      const archived =
        flushed?.archivedItems.find((x) => x.itemId === itemId) ?? flushed?.archivedItems[0]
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

    if (stagedFlushAtMs !== null) {
      this.scheduleDueFlushWake(stagedFlushAtMs)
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

  // ---- Batch Flush Triggers (With Stale `'flushing'` Crash Recovery) & Background Worker ----------------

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
      channelAuthority: this.channelAuthority,
    }
  }

  async flushDueBatchesOnce(nowOverride?: Date, maxBatches = 10): Promise<FlushBatchResult[]> {
    await ensureExternalIngestSchema(this.pool)
    const now = nowOverride ?? this.nowFn()
    const nowIso = now.toISOString()
    const staleFlushingCutoffIso = new Date(now.getTime() - this.staleFlushingMs).toISOString()

    // Fast read-only probe avoids opening idle `BEGIN ... FOR UPDATE` transactions when no batch is due
    const hasDueRes = await this.pool.query(
      `SELECT 1 FROM external_ingest_batches
       WHERE (status = 'collecting' AND flush_after_at <= $1::timestamptz)
          OR (status = 'flushing' AND updated_at <= $2::timestamptz)
       LIMIT 1`,
      [nowIso, staleFlushingCutoffIso],
    )
    if (hasDueRes.rows.length === 0) return []

    const claimedIds = await withTransaction(this.pool, async (client) => {
      const dueRes = await client.query(
        `SELECT id FROM external_ingest_batches
         WHERE (status = 'collecting' AND flush_after_at <= $1::timestamptz)
            OR (status = 'flushing' AND updated_at <= $2::timestamptz)
         ORDER BY flush_after_at ASC
         LIMIT $3
         FOR UPDATE SKIP LOCKED`,
        [nowIso, staleFlushingCutoffIso, maxBatches],
      )
      const ids = dueRes.rows.map((r) => String(r.id))
      if (ids.length === 0) return []
      await client.query(
        `UPDATE external_ingest_batches
         SET status = 'flushing', updated_at = $2::timestamptz
         WHERE id = ANY($1::text[])
           AND (status = 'collecting' OR (status = 'flushing' AND updated_at <= $3::timestamptz))`,
        [ids, nowIso, staleFlushingCutoffIso],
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

  /** Marks an endpoint `reauth_required`, aborts its local poller, clears lease, and emits mesh signal. */
  async markEndpointReauthRequired(
    ep: ExternalEndpointRecord,
    errorCode: string,
  ): Promise<void> {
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
  }

  private clearDueFlushTimer(): void {
    if (this.dueFlushTimer) {
      clearTimeout(this.dueFlushTimer)
      this.dueFlushTimer = null
    }
    this.dueFlushAtMs = null
  }

  private scheduleDueFlushWake(flushAtMs: number): void {
    if (!this.started || this.stopped || !Number.isFinite(flushAtMs)) return
    if (this.dueFlushAtMs !== null && this.dueFlushAtMs <= flushAtMs) return
    this.clearDueFlushTimer()
    this.dueFlushAtMs = flushAtMs
    const delayMs = Math.max(0, Math.ceil(flushAtMs - this.nowFn().getTime()))
    this.dueFlushTimer = setTimeout(() => {
      this.dueFlushTimer = null
      this.dueFlushAtMs = null
      this.triggerFlushTick(true)
    }, delayMs)
    this.dueFlushTimer.unref?.()
  }

  private async rescheduleNextDueBatchFromDb(): Promise<void> {
    if (!this.started || this.stopped) return
    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `SELECT MIN(flush_after_at) AS next_flush_at FROM external_ingest_batches WHERE status = 'collecting'`,
    )
    const nextVal = res.rows[0]?.next_flush_at
    if (nextVal) {
      this.scheduleDueFlushWake(new Date(toIso(nextVal)).getTime())
    }
  }

  private triggerFlushTick(fromDueTimer = false): void {
    if (!this.started || this.stopped) return
    if (this.inFlightFlushPromise) {
      this.flushRerunRequested = true
      if (fromDueTimer) this.flushRerunFromDueTimer = true
      return
    }
    let flushedCount = 0
    const tick = this.flushDueBatchesOnce()
      .then((res) => {
        flushedCount = res.length
      })
      .catch((err) => this.log(`batch poll error: ${err instanceof Error ? err.message : String(err)}`))
      .finally(() => {
        if (this.inFlightFlushPromise === tick) {
          this.inFlightFlushPromise = null
        }
        if (!this.started || this.stopped) return
        if (this.flushRerunRequested) {
          const rerunFromDue = fromDueTimer || this.flushRerunFromDueTimer
          this.flushRerunRequested = false
          this.flushRerunFromDueTimer = false
          this.triggerFlushTick(rerunFromDue)
        } else if (fromDueTimer || flushedCount > 0) {
          void this.rescheduleNextDueBatchFromDb().catch(() => {})
        }
      })
    this.inFlightFlushPromise = tick
  }

  start(): void {
    this.stopped = false
    this.started = true
    if (!this.flushTimer && this.batchPollIntervalMs > 0) {
      this.flushTimer = setInterval(() => this.triggerFlushTick(false), this.batchPollIntervalMs)
      this.flushTimer.unref?.()
    }

    this.leaseManager.start(this.connectors, {
      decryptCredentials: (ep) => this.decryptEndpointCredentials(ep),
      enqueueItem: (item) => this.enqueueItem(item),
      updateCursorState: async (endpointId, fencingToken, cursorState) => {
        const nowIso = this.nowFn().toISOString()
        const res = await this.pool.query(
          `UPDATE external_endpoints SET cursor_state_json = $4::jsonb, updated_at = $5::timestamptz
           WHERE id = $1 AND lease_owner = $2 AND lease_fencing_token = $3
             AND status = 'active' AND lease_expires_at > $5::timestamptz`,
          [endpointId, this.leaseManager.leaseOwner, fencingToken, JSON.stringify(cursorState), nowIso],
        )
        if ((res.rowCount ?? 0) === 0) {
          throw new HttpError(409, 'lease_fencing_lost', 'Lost or expired endpoint lease before updating cursor')
        }
      },
      updateCredentials: async (ep, fencingToken, creds) => {
        const nowIso = this.nowFn().toISOString()
        const enc = this.vault.encryptEndpointCredentials(creds, {
          endpointId: ep.id,
          ownerSubject: ep.ownerSubject,
          kind: ep.kind,
        })
        const res = await this.pool.query(
          `UPDATE external_endpoints SET encrypted_credentials_json = $4, updated_at = $5::timestamptz
           WHERE id = $1 AND lease_owner = $2 AND lease_fencing_token = $3
             AND status = 'active' AND lease_expires_at > $5::timestamptz`,
          [ep.id, this.leaseManager.leaseOwner, fencingToken, enc, nowIso],
        )
        if ((res.rowCount ?? 0) === 0) {
          throw new HttpError(409, 'lease_fencing_lost', 'Lost or expired endpoint lease before updating credentials')
        }
      },
      markReauthRequired: (ep, errorCode) => this.markEndpointReauthRequired(ep, errorCode),
    })
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.started = false
    this.flushRerunRequested = false
    this.flushRerunFromDueTimer = false
    this.clearDueFlushTimer()
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = null
    }
    if (this.inFlightFlushPromise) {
      let timer: ReturnType<typeof setTimeout> | null = null
      try {
        await Promise.race([
          this.inFlightFlushPromise,
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, STOP_FLUSH_DRAIN_TIMEOUT_MS)
            timer.unref?.()
          }),
        ])
      } finally {
        if (timer) clearTimeout(timer)
      }
    }
    await this.leaseManager.stop()
  }
}
