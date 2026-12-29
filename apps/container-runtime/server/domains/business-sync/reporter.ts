// Fail-open periodic + debounced outbound Store business-sync reporter with bounded timeouts and clean teardown.
import type { Pool } from 'pg'
import type { RuntimeConfig } from '../../config.ts'
import { isTelemetryConfigured } from '../../telemetry.ts'
import { recordBusinessSyncState } from './queries.ts'
import {
  buildBusinessSyncSnapshot,
  buildChunkedBusinessSyncBatches,
} from './snapshot-builder.ts'
import { sanitizeSyncError, type BusinessSyncRunResult } from './types.ts'

export class StoreBusinessSyncReporter {
  private readonly pool: Pool
  private readonly config: RuntimeConfig
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly initialDelayMs: number
  private readonly debounceDelayMs: number
  private initTimer: ReturnType<typeof setTimeout> | null = null
  private timer: ReturnType<typeof setInterval> | null = null
  private debounceTimer: ReturnType<typeof setTimeout> | null = null
  private inFlightAbort: AbortController | null = null
  private inFlight = false
  private stopped = false
  private trafficFieldsSupported: boolean | null = null
  private trafficRetryAfterMs = 0

  constructor(
    pool: Pool,
    config: RuntimeConfig,
    options: {
      fetchImpl?: typeof fetch
      timeoutMs?: number
      initialDelayMs?: number
      debounceDelayMs?: number
    } = {},
  ) {
    this.pool = pool
    this.config = config
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 15_000
    this.initialDelayMs = options.initialDelayMs ?? 3_000
    this.debounceDelayMs = options.debounceDelayMs ?? 2_000
  }

  private shouldAttemptTrafficFields(): boolean {
    if (this.trafficFieldsSupported === true) return true
    if (this.trafficFieldsSupported === false) {
      if (Date.now() >= this.trafficRetryAfterMs) {
        this.trafficFieldsSupported = null
        return true
      }
      return false
    }
    return true
  }

  isConfigured(): boolean {
    return isTelemetryConfigured(this.config)
  }

  start(): void {
    if (!this.isConfigured() || this.config.businessSyncIntervalMs <= 0 || this.timer) {
      return
    }
    this.stopped = false
    if (this.initTimer) {
      clearTimeout(this.initTimer)
      this.initTimer = null
    }
    // Initial sync shortly after startup (fail-open, tracked for clean stop())
    this.initTimer = setTimeout(() => {
      this.initTimer = null
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'snapshot_backfill' })
      }
    }, this.initialDelayMs)
    this.initTimer.unref?.()

    this.timer = setInterval(() => {
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'incremental' })
      }
    }, this.config.businessSyncIntervalMs)
    this.timer.unref?.()
  }

  stop(): void {
    this.stopped = true
    if (this.initTimer) {
      clearTimeout(this.initTimer)
      this.initTimer = null
    }
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer)
      this.debounceTimer = null
    }
    if (this.inFlightAbort) {
      this.inFlightAbort.abort(new Error('business_sync_stopped'))
      this.inFlightAbort = null
    }
  }

  close(): void {
    this.stop()
  }

  notifyMutation(): void {
    if (this.stopped || !this.isConfigured()) return
    if (this.debounceTimer) return
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null
      if (!this.stopped) {
        void this.syncNow({ syncMode: 'incremental' })
      }
    }, this.debounceDelayMs)
    this.debounceTimer.unref?.()
  }

  async syncNow(
    options: { syncMode?: 'incremental' | 'snapshot_backfill' } = {},
  ): Promise<BusinessSyncRunResult> {
    if (!this.isConfigured()) {
      return {
        ok: false,
        configured: false,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
        error: 'business_sync_not_configured',
      }
    }
    if (this.inFlight) {
      return {
        ok: true,
        configured: true,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
      }
    }
    this.inFlight = true
    const runAbort = new AbortController()
    this.inFlightAbort = runAbort

    try {
      const syncMode = options.syncMode ?? 'incremental'
      let includeTrafficFields = this.shouldAttemptTrafficFields()
      let snapshot = await buildBusinessSyncSnapshot(this.pool, this.config, {
        syncMode,
        includeTrafficFields,
      })
      let batches = buildChunkedBusinessSyncBatches(snapshot)
      const endpoint = `${this.config.storeTelemetryUrl}/api/agentrouter/v1/projects/${encodeURIComponent(this.config.storeProjectId!)}/business-sync`

      let lastStatus = 200
      let lastResponse: unknown = null
      let batchesSent = 0
      let requestIdSuffix = ''

      for (let idx = 0; idx < batches.length; ) {
        if (runAbort.signal.aborted) {
          throw runAbort.signal.reason instanceof Error
            ? runAbort.signal.reason
            : new Error('business_sync_stopped')
        }
        const batch = batches[idx]!
        const res = await this.fetchImpl(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.config.storeTelemetryToken}`,
            'AgentRouter-Request-Id': `bsync_${snapshot.sourceSeq}_${idx}${requestIdSuffix}`,
          },
          body: JSON.stringify(batch),
          signal: AbortSignal.any([runAbort.signal, AbortSignal.timeout(this.timeoutMs)]),
        })
        lastStatus = res.status
        if (!res.ok) {
          if (includeTrafficFields && (res.status === 400 || res.status === 422)) {
            this.trafficFieldsSupported = false
            this.trafficRetryAfterMs = Date.now() + 3_600_000
            includeTrafficFields = false
            snapshot = await buildBusinessSyncSnapshot(this.pool, this.config, {
              syncMode,
              nextSeq: snapshot.sourceSeq,
              includeTrafficFields: false,
            })
            batches = buildChunkedBusinessSyncBatches(snapshot)
            requestIdSuffix = '_compat'
            batchesSent = 0
            idx = 0
            continue
          }

          let snippet = ''
          try {
            snippet = (await res.text()).trim()
          } catch {
            // ignore
          }
          const errMsg = sanitizeSyncError(
            `Store business-sync returned HTTP ${res.status}${snippet ? `: ${snippet}` : ''}`,
            this.config.storeTelemetryToken,
          )
          await recordBusinessSyncState(this.pool, {
            sourceSeq: snapshot.sourceSeq - 1,
            sourceEpoch: snapshot.sourceEpoch,
            checksum: snapshot.checksum,
            status: res.status,
            error: errMsg,
          })
          return {
            ok: false,
            configured: true,
            batchesSent,
            sourceSeq: snapshot.sourceSeq,
            counts: {
              customers: snapshot.customers.length,
              plans: snapshot.plans.length,
              members: snapshot.members.length,
              financialEntries: snapshot.financialEntries.length,
              dailyActivity: snapshot.dailyActivity.length,
            },
            status: res.status,
            error: errMsg,
          }
        }
        try {
          lastResponse = await res.json()
        } catch {
          lastResponse = null
        }
        batchesSent += 1
        idx += 1
      }

      if (
        includeTrafficFields &&
        lastStatus === 200 &&
        (snapshot.customers.length > 0 || snapshot.dailyActivity.length > 0)
      ) {
        this.trafficFieldsSupported = true
      }

      await recordBusinessSyncState(this.pool, {
        sourceSeq: snapshot.sourceSeq,
        sourceEpoch: snapshot.sourceEpoch,
        checksum: snapshot.checksum,
        status: lastStatus,
        error: null,
      })

      return {
        ok: true,
        configured: true,
        batchesSent,
        sourceSeq: snapshot.sourceSeq,
        counts: {
          customers: snapshot.customers.length,
          plans: snapshot.plans.length,
          members: snapshot.members.length,
          financialEntries: snapshot.financialEntries.length,
          dailyActivity: snapshot.dailyActivity.length,
        },
        status: lastStatus,
        response: lastResponse,
      }
    } catch (err) {
      const errMsg = sanitizeSyncError(
        err instanceof Error ? err.message : String(err),
        this.config.storeTelemetryToken,
      )
      return {
        ok: false,
        configured: true,
        batchesSent: 0,
        sourceSeq: 0,
        counts: { customers: 0, plans: 0, members: 0, financialEntries: 0, dailyActivity: 0 },
        error: errMsg,
      }
    } finally {
      if (this.inFlightAbort === runAbort) {
        this.inFlightAbort = null
      }
      this.inFlight = false
    }
  }
}
