import { describe, expect, it, vi } from 'vitest'
import { parseCliArgs } from '../src/cli.ts'
import { AgentBridgeClient, BridgeHttpError } from '../src/client.ts'
import { HeartbeatManager } from '../src/heartbeat.ts'
import {
  WorkerQuotaProbe,
  detectRateLimit429InText,
  parseAgyUsageOutput,
  resolveWatchWorkerId,
} from '../src/watch.ts'

describe('Bucket 4 PR 1: Watch Client Worker ID, Quota Probe & Lease Epoch Fencing', () => {
  it('parses agy usage JSON and plain-text outputs cleanly with safe null fallback', () => {
    expect(
      parseAgyUsageOutput(
        JSON.stringify({
          window5h: { usedPct: 35, remainingPct: 65, resetAt: '2026-12-29T05:00:00.000Z' },
        }),
      ),
    ).toEqual({
      quotaHeadroomPct: 65,
      quota5hUsedPct: 35,
      quotaResetAt: '2026-12-29T05:00:00.000Z',
    })

    expect(parseAgyUsageOutput(JSON.stringify({ usedPct: 82 }))).toEqual({
      quotaHeadroomPct: 18,
      quota5hUsedPct: 82,
      quotaResetAt: null,
    })

    expect(parseAgyUsageOutput('5h usage: 40%\n')).toEqual({
      quotaHeadroomPct: 60,
      quota5hUsedPct: 40,
      quotaResetAt: null,
    })

    expect(parseAgyUsageOutput('Remaining: 72.4%')).toEqual({
      quotaHeadroomPct: 72,
      quota5hUsedPct: 28,
      quotaResetAt: null,
    })

    expect(parseAgyUsageOutput('unrecognized text')).toBeNull()
    expect(parseAgyUsageOutput('')).toBeNull()
  })

  it('detects 429 / RESOURCE_EXHAUSTED / Retry-After signals accurately', () => {
    expect(detectRateLimit429InText('HTTP 429 Too Many Requests; Retry-After: 120')).toEqual({
      is429: true,
      retryAfterMs: 120_000,
    })
    expect(detectRateLimit429InText('Error: RESOURCE_EXHAUSTED on model tier')).toEqual({
      is429: true,
    })
    expect(detectRateLimit429InText('All tasks completed normally')).toEqual({
      is429: false,
    })
  })

  it('tracks agy usage cache, falls back to soft_5h rolling burn, and applies reactive 429 cooldown with auto-expiry', async () => {
    let now = 1_700_000_000_000
    const execProbe = vi
      .fn<() => Promise<string>>()
      .mockResolvedValueOnce(JSON.stringify({ remainingPct: 78, usedPct: 22 }))
      .mockRejectedValueOnce(new Error('agy usage unsupported'))

    const probe = new WorkerQuotaProbe({
      runner: 'agy',
      enableCliProbe: true,
      probeIntervalMs: 60_000,
      defaultCooldownMs: 60_000,
      soft5hTokenBudget: 1_000_000,
      execProbe,
      nowFn: () => now,
    })

    // 1. CLI probe populates cached agy_usage
    const snap1 = await probe.refreshIfStale()
    expect(snap1.status).toBe('online')
    expect(snap1.quotaSource).toBe('agy_usage')
    expect(snap1.quotaHeadroomPct).toBe(78)
    expect(execProbe).toHaveBeenCalledTimes(1)

    // Within 60s cache window -> no second CLI call
    now += 10_000
    await probe.refreshIfStale()
    expect(execProbe).toHaveBeenCalledTimes(1)

    // 2. Reactive 429 overrides headroom to 0 and status to cooldown
    probe.recordRateLimit429(30_000, now)
    const coolSnap = probe.getSnapshot(now)
    expect(coolSnap.status).toBe('cooldown')
    expect(coolSnap.quotaHeadroomPct).toBe(0)
    expect(coolSnap.quotaSource).toBe('rate_limit_429')
    expect(coolSnap.cooldownUntil).toBe(new Date(now + 30_000).toISOString())

    // 3. After cooldown expires + CLI cache ages out -> falls back to soft_5h rolling burn
    now += 400_000
    probe.recordTokenBurn(400_000, now)
    const softSnap = await probe.refreshIfStale()
    expect(softSnap.status).toBe('online')
    expect(softSnap.quotaSource).toBe('soft_5h')
    expect(softSnap.quota5hUsedPct).toBe(40)
    expect(softSnap.quotaHeadroomPct).toBe(60)
  })

  it('parses AR_WATCH_WORKER_ID / --worker-id and AGY_ADC_AUTH cleanly with single-PC backwards compatibility', () => {
    const parsedMulti = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_tok',
      AR_WATCH_WORKER_ID: 'pc-2',
      AGY_ADC_AUTH: 'true',
    })
    expect(parsedMulti.mode).toBe('watch')
    if (parsedMulti.mode === 'watch') {
      expect(parsedMulti.config.workerId).toBe('pc-2')
      expect(parsedMulti.config.authMode).toBe('adc_payg')
      expect(resolveWatchWorkerId(parsedMulti.config)).toBe('pc-2')
    }

    const parsedFlag = parseCliArgs(['watch', '--worker-id', 'srv-hz-01'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_tok',
    })
    expect(parsedFlag.mode).toBe('watch')
    if (parsedFlag.mode === 'watch') {
      expect(parsedFlag.config.workerId).toBe('srv-hz-01')
      expect(parsedFlag.config.authMode).toBe('keyring')
    }

    // Legacy single-PC Watch without AR_WATCH_WORKER_ID falls back to agentId seamlessly
    const parsedLegacy = parseCliArgs(['watch'], {
      AR_BRIDGE_URL: 'https://example.test',
      AR_BRIDGE_TOKEN: 'ar_brg_tok',
      AR_AGENT_ID: 'local-single',
    })
    expect(parsedLegacy.mode).toBe('watch')
    if (parsedLegacy.mode === 'watch') {
      expect(parsedLegacy.config.workerId).toBeUndefined()
      expect(resolveWatchWorkerId(parsedLegacy.config)).toBe('local-single')
    }
  })

  it('attaches X-Lease-Epoch and X-Worker-Id on mutations, fires onStaleLeaseEpoch on 409, and stops HeartbeatManager on lease loss', async () => {
    const seenHeaders: Array<{ url: string; epoch: string | null; workerId: string | null }> = []
    const fetchMock = vi.fn<typeof fetch>(async (input, init) => {
      const url = String(input)
      const h = new Headers(init?.headers)
      seenHeaders.push({
        url,
        epoch: h.get('x-lease-epoch'),
        workerId: h.get('x-worker-id'),
      })

      if (url.endsWith('/claim')) {
        return new Response(
          JSON.stringify({
            project: {
              id: 'prj_1',
              containerId: 'generic-workspace-v1',
              subject: 'u1',
              title: 'P1',
              status: 'claimed',
              currentStageId: null,
              intakeData: {},
              mountedVaultProfileId: null,
              claimedBy: 'agent-1',
              leaseExpiresAt: new Date(Date.now() + 60_000).toISOString(),
              activeHoldId: null,
              lastEventSeq: 0,
              createdAt: new Date().toISOString(),
              updatedAt: new Date().toISOString(),
            },
            leaseTtlSeconds: 90,
            leaseExpiresAt: new Date(Date.now() + 90_000).toISOString(),
            leaseEpoch: 4,
            workerId: 'pc-1',
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/workers/heartbeat')) {
        return new Response(
          JSON.stringify({ error: { code: 'not_found', message: 'Legacy server' } }),
          { status: 404, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/executors/heartbeat')) {
        return new Response(
          JSON.stringify({
            executorId: 'pc-1',
            status: 'online',
            activeRuns: 0,
            maxConcurrent: 3,
            lastSeenAt: new Date().toISOString(),
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }

      if (url.endsWith('/heartbeat')) {
        return new Response(
          JSON.stringify({
            error: {
              code: 'stale_lease_epoch',
              message: 'Stale epoch 4 (current 5)',
              details: { currentLeaseEpoch: 5, providedLeaseEpoch: 4 },
            },
          }),
          { status: 409, headers: { 'Content-Type': 'application/json' } },
        )
      }

      return new Response(
        JSON.stringify({
          event: {
            seq: 1,
            id: 'evt_1',
            projectId: 'prj_1',
            actor: { role: 'agent', id: 'agent-1' },
            payload: { kind: 'text', body: 'hi', format: 'plain', attachments: [] },
            createdAt: new Date().toISOString(),
          },
          deduplicated: false,
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const staleCallbacks: string[] = []
    const client = new AgentBridgeClient({
      baseUrl: 'https://container.test',
      token: 'ar_brg_test',
      agentId: 'agent-1',
      workerId: 'pc-1',
      fetchImpl: fetchMock,
      onStaleLeaseEpoch: (pid) => staleCallbacks.push(pid),
    })

    const claimed = await client.claimProject('prj_1', 90)
    expect(claimed.leaseEpoch).toBe(4)
    expect(client.getProjectLeaseEpoch('prj_1')).toBe(4)

    // Subsequent mutation automatically attaches X-Lease-Epoch: 4 and X-Worker-Id: pc-1
    await client.postEvent('prj_1', {
      payload: { kind: 'text', body: 'hi', format: 'plain', attachments: [] },
    })
    const postEvtReq = seenHeaders.find((x) => x.url.endsWith('/events'))
    expect(postEvtReq?.epoch).toBe('4')
    expect(postEvtReq?.workerId).toBe('pc-1')

    // HeartbeatManager invokes onLeaseLost and stops itself on 409 stale_lease_epoch
    const lostEvents: string[] = []
    const hbManager = new HeartbeatManager(client, {
      onLeaseLost: (pid) => lostEvents.push(pid),
    })
    const activeLease = hbManager.start('prj_1', 90, claimed.leaseExpiresAt, 4)
    expect(activeLease.leaseEpoch).toBe(4)

    // Trigger one tick manually via private tick or heartbeat call
    await expect(client.heartbeat('prj_1', 90)).rejects.toBeInstanceOf(BridgeHttpError)
    expect(staleCallbacks).toEqual(['prj_1'])
    expect(client.getProjectLeaseEpoch('prj_1')).toBeUndefined()
    hbManager.stopAll()

    // sendWorkerHeartbeat falls back cleanly on 404 to /executors/heartbeat
    const fallbackRes = await client.sendWorkerHeartbeat({
      workerId: 'pc-1',
      quotaHeadroomPct: 80,
    })
    expect(fallbackRes).toBeNull()
    expect(seenHeaders.some((x) => x.url.endsWith('/executors/heartbeat'))).toBe(true)
  })
})
