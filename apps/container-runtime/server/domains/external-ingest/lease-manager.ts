// Single-Active Poller Lease Manager (`FOR UPDATE SKIP LOCKED` + atomic CAS + monotonic fencing token).
// Guarantees at most ONE active poller pod per `external_endpoints.id` across rolling K8s updates,
// multi-replica clusters, and PGlite tests, with instant `releaseAllForOwner()` on graceful `SIGTERM`.
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import type { Pool } from 'pg'
import {
  EXTERNAL_INGEST_DEFAULTS,
  type ExternalEndpointKind,
  type ExternalEndpointStatus,
  type ExternalEndpointSummary,
  type ExternalIngestWakeupPolicy,
} from '../../../../../packages/container-protocol/src/external-ingest.ts'
import { withTransaction } from '../../db.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'
import type {
  ActiveLeaseHandle,
  ExternalEndpointRecord,
  IngestConnector,
  PollerRunContext,
} from './connector-types.ts'
import { inspectEncryptedCredentialMeta } from './credential-vault.ts'
import { ensureExternalIngestSchema } from './external-ingest-schema.ts'

export interface ClaimedEndpointLease {
  endpoint: ExternalEndpointRecord
  leaseOwner: string
  fencingToken: number
  expiresAt: string
}

export interface PollerLeaseManagerOptions {
  leaseOwner?: string
  leaseTtlMs?: number
  renewIntervalMs?: number
  claimScanIntervalMs?: number
  maxConcurrentPollers?: number
  onLeaseReleaseTimeoutMs?: number
  now?: () => Date
  onLog?: (message: string) => void
}

export interface PollerRunnerHooks {
  decryptCredentials: (endpoint: ExternalEndpointRecord) => Record<string, unknown> | null
  enqueueItem: PollerRunContext['enqueueItem']
  updateCursorState: (
    endpointId: string,
    fencingToken: number,
    cursorState: Record<string, unknown>,
  ) => Promise<void>
  updateCredentials: (
    endpoint: ExternalEndpointRecord,
    fencingToken: number,
    credentials: Record<string, unknown>,
  ) => Promise<void>
  markReauthRequired: (endpoint: ExternalEndpointRecord, errorCode: string) => Promise<void>
}

interface ActivePollerEntry {
  endpoint: ExternalEndpointRecord
  connector: IngestConnector
  fencingToken: number
  controller: AbortController
  renewTimer: ReturnType<typeof setInterval> | null
  donePromise: Promise<void>
}

function parseJsonObject(val: unknown): Record<string, unknown> {
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    return val as Record<string, unknown>
  }
  if (typeof val === 'string' && val.trim()) {
    try {
      const parsed = JSON.parse(val)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      // ignore malformed JSON
    }
  }
  return {}
}

export function mapExternalEndpointRecord(row: Record<string, unknown>): ExternalEndpointRecord {
  return {
    id: String(row.id),
    ownerSubject: String(row.owner_subject),
    kind: String(row.kind) as ExternalEndpointKind,
    displayName: String(row.display_name),
    status: String(row.status) as ExternalEndpointStatus,
    encryptedCredentialsJson:
      typeof row.encrypted_credentials_json === 'string' && row.encrypted_credentials_json.length > 0
        ? row.encrypted_credentials_json
        : null,
    config: parseJsonObject(row.config_json),
    defaultTargetUri: row.default_target_uri ? String(row.default_target_uri) : null,
    defaultProjectId: row.default_project_id ? String(row.default_project_id) : null,
    wakeupPolicy: (row.wakeup_policy ? String(row.wakeup_policy) : 'passive_index') as ExternalIngestWakeupPolicy,
    debounceWindowMs: Number(row.debounce_window_ms ?? EXTERNAL_INGEST_DEFAULTS.DEBOUNCE_WINDOW_MS),
    leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
    leaseExpiresAt: toIsoOrNull(row.lease_expires_at),
    leaseFencingToken: Number(row.lease_fencing_token ?? 0),
    cursorState: parseJsonObject(row.cursor_state_json),
    lastHeartbeatAt: toIsoOrNull(row.last_heartbeat_at),
    lastErrorCode: row.last_error_code ? String(row.last_error_code) : null,
    lastErrorAt: toIsoOrNull(row.last_error_at),
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

const REDACTED_ENDPOINT_CONFIG_KEYS = new Set([
  'ilinkBotId',
  'ilink_bot_id',
  'botToken',
  'bot_token',
  'contextToken',
  'context_token',
  'aesKey',
  'aes_key',
])

/**
 * Public-safe DTO mapper: NEVER exposes `encryptedCredentialsJson`, `cursorState`, or secret/bot IDs.
 */
export function mapExternalEndpointSummary(record: ExternalEndpointRecord): ExternalEndpointSummary {
  const credMeta = inspectEncryptedCredentialMeta(record.encryptedCredentialsJson)
  const safeConfig: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(record.config)) {
    if (!REDACTED_ENDPOINT_CONFIG_KEYS.has(k)) {
      safeConfig[k] = v
    }
  }
  const appScope = safeConfig.appScope === 'app_local' ? 'app_local' : 'platform_shared'
  return {
    id: record.id,
    ownerSubject: record.ownerSubject,
    kind: record.kind,
    displayName: record.displayName,
    status: record.status,
    appScope,
    hasCredentials: credMeta.hasCredentials,
    credentialKid: credMeta.credentialKid,
    config: safeConfig,
    defaultTargetUri: record.defaultTargetUri,
    defaultProjectId: record.defaultProjectId,
    wakeupPolicy: record.wakeupPolicy,
    debounceWindowMs: record.debounceWindowMs,
    leaseOwner: record.leaseOwner,
    leaseExpiresAt: record.leaseExpiresAt,
    lastHeartbeatAt: record.lastHeartbeatAt,
    lastErrorCode: record.lastErrorCode,
    lastErrorAt: record.lastErrorAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  }
}

async function runWithTimeout(task: () => Promise<void>, timeoutMs: number): Promise<void> {
  if (timeoutMs <= 0) return
  let timer: ReturnType<typeof setTimeout> | null = null
  try {
    await Promise.race([
      task(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export class PollerLeaseManager {
  readonly pool: Pool
  readonly leaseOwner: string
  readonly leaseTtlMs: number
  readonly renewIntervalMs: number
  readonly claimScanIntervalMs: number
  readonly maxConcurrentPollers: number
  readonly onLeaseReleaseTimeoutMs: number

  private readonly nowFn: () => Date
  private readonly log: (msg: string) => void
  private readonly activePollers = new Map<string, ActivePollerEntry>()
  private scanTimer: ReturnType<typeof setInterval> | null = null
  private stopping = false
  private scanning = false
  private inFlightScanPromise: Promise<number> | null = null
  private hooks: PollerRunnerHooks | null = null
  private connectors: ReadonlyMap<ExternalEndpointKind, IngestConnector> = new Map()

  constructor(pool: Pool, options: PollerLeaseManagerOptions = {}) {
    this.pool = pool
    this.leaseOwner =
      options.leaseOwner?.trim() ||
      `${os.hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`
    this.leaseTtlMs = Math.max(1_000, Math.floor(options.leaseTtlMs ?? EXTERNAL_INGEST_DEFAULTS.LEASE_TTL_MS))
    this.renewIntervalMs = Math.max(
      250,
      Math.floor(options.renewIntervalMs ?? EXTERNAL_INGEST_DEFAULTS.LEASE_RENEW_INTERVAL_MS),
    )
    this.claimScanIntervalMs = Math.max(
      0,
      Math.floor(options.claimScanIntervalMs ?? EXTERNAL_INGEST_DEFAULTS.CLAIM_SCAN_INTERVAL_MS),
    )
    this.maxConcurrentPollers = Math.max(1, Math.floor(options.maxConcurrentPollers ?? 32))
    this.onLeaseReleaseTimeoutMs = Math.max(200, Math.floor(options.onLeaseReleaseTimeoutMs ?? 2_000))
    this.nowFn = options.now ?? (() => new Date())
    this.log =
      options.onLog ??
      ((msg: string) => {
        process.stderr.write(`[external-ingest:lease] ${msg}\n`)
      })
  }

  getActivePollerIds(): string[] {
    return [...this.activePollers.keys()]
  }

  /**
   * Atomically claims up to `maxCount` available active endpoints matching `kinds` using
   * `FOR UPDATE SKIP LOCKED` + CAS predicate and increments the monotonic `lease_fencing_token`.
   */
  async claimAvailableLeases(
    kinds: readonly ExternalEndpointKind[],
    maxCount = 8,
    nowOverride?: Date,
  ): Promise<ClaimedEndpointLease[]> {
    if (this.stopping || kinds.length === 0 || maxCount <= 0) return []
    await ensureExternalIngestSchema(this.pool)

    const now = nowOverride ?? this.nowFn()
    const nowIso = now.toISOString()
    const expiresAtIso = new Date(now.getTime() + this.leaseTtlMs).toISOString()
    const alreadyLocalIds = [...this.activePollers.keys()]

    return withTransaction(this.pool, async (client) => {
      const selRes = await client.query(
        `SELECT id
         FROM external_endpoints
         WHERE status = 'active'
           AND kind = ANY($1::text[])
           AND (lease_owner IS NULL OR lease_expires_at <= $2::timestamptz)
           AND NOT (id = ANY($3::text[]))
         ORDER BY COALESCE(last_heartbeat_at, created_at) ASC
         LIMIT $4
         FOR UPDATE SKIP LOCKED`,
        [kinds, nowIso, alreadyLocalIds, maxCount],
      )

      const candidateIds = selRes.rows.map((r) => String(r.id))
      if (candidateIds.length === 0) return []

      const updRes = await client.query(
        `UPDATE external_endpoints
         SET lease_owner = $1,
             lease_expires_at = $2::timestamptz,
             lease_fencing_token = lease_fencing_token + 1,
             last_heartbeat_at = $3::timestamptz,
             updated_at = NOW()
         WHERE id = ANY($4::text[])
           AND status = 'active'
           AND (lease_owner IS NULL OR lease_expires_at <= $3::timestamptz)
         RETURNING *`,
        [this.leaseOwner, expiresAtIso, nowIso, candidateIds],
      )

      return updRes.rows.map((row) => {
        const endpoint = mapExternalEndpointRecord(row)
        return {
          endpoint,
          leaseOwner: this.leaseOwner,
          fencingToken: endpoint.leaseFencingToken,
          expiresAt: endpoint.leaseExpiresAt ?? expiresAtIso,
        }
      })
    })
  }

  /**
   * Fencing-checked lease renewal. If ownership, active status, or fencing token was lost,
   * returns `{ renewed: false }` and immediately aborts any local poller for this endpoint.
   */
  async renewLease(
    endpointId: string,
    fencingToken: number,
    nowOverride?: Date,
  ): Promise<{ renewed: boolean; expiresAt?: string }> {
    await ensureExternalIngestSchema(this.pool)
    const now = nowOverride ?? this.nowFn()
    const nowIso = now.toISOString()
    const expiresAtIso = new Date(now.getTime() + this.leaseTtlMs).toISOString()

    const res = await this.pool.query(
      `UPDATE external_endpoints
       SET lease_expires_at = $4::timestamptz,
           last_heartbeat_at = $5::timestamptz,
           updated_at = NOW()
       WHERE id = $1
         AND lease_owner = $2
         AND lease_fencing_token = $3
         AND status = 'active'
         AND lease_expires_at > $5::timestamptz
       RETURNING lease_expires_at`,
      [endpointId, this.leaseOwner, fencingToken, expiresAtIso, nowIso],
    )

    if (!res.rows[0]) {
      const local = this.activePollers.get(endpointId)
      if (local && local.fencingToken === fencingToken) {
        local.controller.abort(new Error('lease_lost'))
      }
      return { renewed: false }
    }

    return {
      renewed: true,
      expiresAt: toIso(res.rows[0].lease_expires_at),
    }
  }

  /** Verifies that `this.leaseOwner` still holds an unexpired lease with the exact fencing token. */
  async verifyFencingToken(
    endpointId: string,
    fencingToken: number,
    nowOverride?: Date,
  ): Promise<boolean> {
    await ensureExternalIngestSchema(this.pool)
    const nowIso = (nowOverride ?? this.nowFn()).toISOString()
    const res = await this.pool.query(
      `SELECT 1
       FROM external_endpoints
       WHERE id = $1
         AND lease_owner = $2
         AND lease_fencing_token = $3
         AND status = 'active'
         AND lease_expires_at > $4::timestamptz
       LIMIT 1`,
      [endpointId, this.leaseOwner, fencingToken, nowIso],
    )
    return res.rows.length > 0
  }

  /** Releases a single endpoint lease owned by this pod (optionally fencing-checked). */
  async releaseLease(endpointId: string, fencingToken?: number): Promise<boolean> {
    await ensureExternalIngestSchema(this.pool)
    const res =
      fencingToken !== undefined
        ? await this.pool.query(
            `UPDATE external_endpoints
             SET lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND lease_owner = $2 AND lease_fencing_token = $3
             RETURNING id`,
            [endpointId, this.leaseOwner, fencingToken],
          )
        : await this.pool.query(
            `UPDATE external_endpoints
             SET lease_owner = NULL,
                 lease_expires_at = NULL,
                 updated_at = NOW()
             WHERE id = $1 AND lease_owner = $2
             RETURNING id`,
            [endpointId, this.leaseOwner],
          )
    return res.rows.length > 0
  }

  /** Aborts a locally running poller immediately (e.g. on pause or revoke). */
  revokeLocalPoller(endpointId: string, reason = 'endpoint_revoked_or_paused'): void {
    const entry = this.activePollers.get(endpointId)
    if (!entry) return
    if (entry.renewTimer) {
      clearInterval(entry.renewTimer)
      entry.renewTimer = null
    }
    entry.controller.abort(new Error(reason))
  }

  /**
   * Graceful SIGTERM drain:
   * 1. Aborts all active poller AbortControllers.
   * 2. Runs best-effort `connector.onLeaseRelease()` hooks bounded to `onLeaseReleaseTimeoutMs`.
   * 3. Atomically releases all DB leases held by `owner` so rolling replacements claim within < 2s.
   */
  async releaseAllForOwner(ownerOverride?: string): Promise<number> {
    const targetOwner = ownerOverride?.trim() || this.leaseOwner
    const entries = [...this.activePollers.values()]

    for (const entry of entries) {
      if (entry.renewTimer) {
        clearInterval(entry.renewTimer)
        entry.renewTimer = null
      }
      entry.controller.abort(new Error('shutdown_drain'))
    }

    if (entries.length > 0 && this.hooks) {
      const hooks = this.hooks
      await runWithTimeout(async () => {
        await Promise.allSettled(
          entries.map(async (entry) => {
            if (!entry.connector.onLeaseRelease) return
            try {
              const creds = hooks.decryptCredentials(entry.endpoint)
              await entry.connector.onLeaseRelease(entry.endpoint, creds)
            } catch {
              // best-effort presence cleanup
            }
          }),
        )
      }, this.onLeaseReleaseTimeoutMs)

      await runWithTimeout(
        async () => {
          await Promise.allSettled(entries.map((e) => e.donePromise))
        },
        Math.min(1_000, this.onLeaseReleaseTimeoutMs),
      )
    }

    await ensureExternalIngestSchema(this.pool)
    const res = await this.pool.query(
      `UPDATE external_endpoints
       SET lease_owner = NULL,
           lease_expires_at = NULL,
           updated_at = NOW()
       WHERE lease_owner = $1`,
      [targetOwner],
    )
    return res.rowCount ?? 0
  }

  /** Runs a single scan-and-spawn tick for all registered `long_poll` connectors. */
  async scanAndSpawnOnce(): Promise<number> {
    if (this.stopping || this.scanning || !this.hooks) return 0
    const pollableKinds: ExternalEndpointKind[] = []
    for (const [kind, conn] of this.connectors.entries()) {
      if (conn.mode === 'long_poll' && typeof conn.runPoller === 'function') {
        pollableKinds.push(kind)
      }
    }
    if (pollableKinds.length === 0) return 0

    const capacity = this.maxConcurrentPollers - this.activePollers.size
    if (capacity <= 0) return 0

    this.scanning = true
    let runPromise: Promise<number> | null = null
    runPromise = (async () => {
      try {
        const claimed = await this.claimAvailableLeases(pollableKinds, capacity)
        // Guard against shutdown race: if stop() began mid-claim, release immediately and never spawn!
        if (this.stopping) {
          await Promise.allSettled(
            claimed.map((c) => this.releaseLease(c.endpoint.id, c.fencingToken)),
          )
          return 0
        }
        let spawned = 0
        for (const item of claimed) {
          if (this.stopping || !this.hooks) {
            await this.releaseLease(item.endpoint.id, item.fencingToken).catch(() => {})
            continue
          }
          const connector = this.connectors.get(item.endpoint.kind)
          if (!connector || typeof connector.runPoller !== 'function') {
            await this.releaseLease(item.endpoint.id, item.fencingToken).catch(() => {})
            continue
          }
          this.spawnPoller(item, connector, this.hooks)
          spawned += 1
        }
        return spawned
      } finally {
        this.scanning = false
        if (this.inFlightScanPromise === runPromise) {
          this.inFlightScanPromise = null
        }
      }
    })()

    this.inFlightScanPromise = runPromise
    return runPromise
  }

  private spawnPoller(
    claimed: ClaimedEndpointLease,
    connector: IngestConnector,
    hooks: PollerRunnerHooks,
  ): void {
    const endpointId = claimed.endpoint.id
    const controller = new AbortController()
    const leaseHandle: ActiveLeaseHandle = {
      endpointId,
      leaseOwner: claimed.leaseOwner,
      fencingToken: claimed.fencingToken,
      expiresAt: claimed.expiresAt,
      signal: controller.signal,
    }

    const renewTimer = setInterval(() => {
      if (this.stopping || controller.signal.aborted) return
      void this.renewLease(endpointId, claimed.fencingToken).catch((err) => {
        this.log(`renew error for ${endpointId}: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, this.renewIntervalMs)
    renewTimer.unref?.()

    let creds: Record<string, unknown> | null = null
    try {
      creds = hooks.decryptCredentials(claimed.endpoint)
    } catch (err) {
      clearInterval(renewTimer)
      this.log(
        `failed to decrypt credentials for ${endpointId}: ${err instanceof Error ? err.message : String(err)}`,
      )
      void this.releaseLease(endpointId, claimed.fencingToken).catch(() => {})
      return
    }

    const runCtx: PollerRunContext = {
      endpoint: claimed.endpoint,
      credentials: creds,
      lease: leaseHandle,
      signal: controller.signal,
      enqueueItem: hooks.enqueueItem,
      updateCursorState: (cursorState) =>
        hooks.updateCursorState(endpointId, claimed.fencingToken, cursorState),
      updateCredentials: (nextCreds) =>
        hooks.updateCredentials(claimed.endpoint, claimed.fencingToken, nextCreds),
      markReauthRequired: (errorCode) => hooks.markReauthRequired(claimed.endpoint, errorCode),
    }

    const donePromise = (async () => {
      try {
        await connector.runPoller!(runCtx)
      } catch (err) {
        if (!controller.signal.aborted) {
          this.log(`poller ${endpointId} exited with error: ${err instanceof Error ? err.message : String(err)}`)
        }
      } finally {
        clearInterval(renewTimer)
        this.activePollers.delete(endpointId)
        await this.releaseLease(endpointId, claimed.fencingToken).catch(() => {})
      }
    })()

    this.activePollers.set(endpointId, {
      endpoint: claimed.endpoint,
      connector,
      fencingToken: claimed.fencingToken,
      controller,
      renewTimer,
      donePromise,
    })
  }

  start(
    connectors: ReadonlyMap<ExternalEndpointKind, IngestConnector>,
    hooks: PollerRunnerHooks,
  ): void {
    this.stopping = false
    this.connectors = connectors
    this.hooks = hooks
    if (this.scanTimer || this.claimScanIntervalMs <= 0) return
    this.scanTimer = setInterval(() => {
      if (this.stopping) return
      void this.scanAndSpawnOnce().catch((err) => {
        this.log(`claim scan error: ${err instanceof Error ? err.message : String(err)}`)
      })
    }, this.claimScanIntervalMs)
    this.scanTimer.unref?.()
  }

  async stop(): Promise<void> {
    this.stopping = true
    if (this.scanTimer) {
      clearInterval(this.scanTimer)
      this.scanTimer = null
    }
    if (this.inFlightScanPromise) {
      await runWithTimeout(
        async () => {
          await this.inFlightScanPromise?.catch(() => {})
        },
        this.onLeaseReleaseTimeoutMs,
      )
    }
    await this.releaseAllForOwner()
  }
}
