import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Pool } from 'pg'
import { describe, expect, it, vi } from 'vitest'
import { BillingSnapshotSchema, type BillingSnapshot } from '@agentrouter-top/container-protocol'
import {
  DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY,
  HybridBillingAuthority,
  PlatformSharedBillingAuthority,
  StandaloneBillingAuthority,
  advanceLocalResetIfDue,
  buildObjectiveMetersFromUsage,
  computeCachedWorkerBufferPoints,
  computeInitialNextResetAt,
  createBillingAuthority,
  mapSubscriptionRowToQuotaPool,
  normalizeStoreQuotaPool,
  runStandaloneUsageDeduction,
  runWithBoundedConcurrency,
  type RemoteSnapshotWithFreshness,
} from '../server/domains/billing/billing-authority.ts'
import type { EntitlementsService } from '../server/domains/billing/entitlements-service.ts'
import type { PlatformStoreClient } from '../server/domains/billing/platform-store-client.ts'
import type { BillingAccountRow } from '../server/domains/shared/types.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const BILLING_DIR = path.resolve(__dirname, '..', 'server', 'domains', 'billing')

function makeAccount(overrides: Partial<BillingAccountRow> = {}): BillingAccountRow {
  return {
    id: 'ba_test_1',
    type: 'personal',
    name: 'Test Account',
    walletSubject: 'usr_test',
    storeAccountId: null,
    autoPlatformOverflow: true,
    ownerSubject: 'usr_test',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  }
}

function makeFakeSnapshot(subject: string, billingAccountId: string): BillingSnapshot {
  return BillingSnapshotSchema.parse({
    schemaVersion: '2.0',
    authorityMode: 'platform_shared',
    appId: 'xuzhang',
    subject,
    storeAccountId: `acc_${subject}`,
    billingAccountId,
    payerType: 'personal',
    currency: 'CNY',
    pointsPerYuan: 100,
    wallet: {
      localBalancePoints: 0,
      platformBalancePoints: 500,
      effectiveTotalBalancePoints: 500,
      heldPoints: 0,
      autoPlatformOverflow: true,
    },
    pools: [],
    activePlan: null,
    entitlements: {
      planId: null,
      planName: null,
      isOperator: false,
      values: {},
      sources: {},
      upgradePathByFeature: {},
    },
    syncMeta: {
      fetchedAt: '2026-01-01T00:00:00.000Z',
      staleAfterAt: '2026-01-01T00:00:15.000Z',
      degraded: false,
      authoritativeSource: 'store_live',
    },
  })
}

const dummyPool = {} as unknown as Pool
const dummyEntitlements = {} as unknown as EntitlementsService

describe('BillingAuthority Hardening & Modular Decomposition', () => {
  it('1. Blocks gst_* guest Store cache leakage in getCachedSnapshotForTx while preserving linked & regular accounts', () => {
    const peekCachedSnapshot = vi.fn().mockReturnValue(null)
    const fakeStoreClient = {
      snapshotCacheTtlMs: 15_000,
      peekCachedSnapshot,
    } as unknown as PlatformStoreClient

    const psAuth = new PlatformSharedBillingAuthority({
      pool: dummyPool,
      appId: 'xuzhang',
      entitlementsService: dummyEntitlements,
      storeClient: fakeStoreClient,
    })
    const hybAuth = new HybridBillingAuthority({
      pool: dummyPool,
      appId: 'xuzhang',
      entitlementsService: dummyEntitlements,
      storeClient: fakeStoreClient,
      autoLinkOidcSubjects: true,
    })

    // Unlinked gst_* guest MUST return null and NEVER probe Store cache with `acc_gst_*`
    const guestAcc = makeAccount({ id: 'ba_gst_anon', walletSubject: 'gst_anon_99', storeAccountId: null })
    expect(psAuth.getCachedSnapshotForTx('gst_anon_99', guestAcc)).toBeNull()
    expect(hybAuth.getCachedSnapshotForTx('gst_anon_99', guestAcc)).toBeNull()
    expect(peekCachedSnapshot).not.toHaveBeenCalled()

    // Explicitly linked account (even with gst_* subject) MUST still resolve its linked acc_* ID
    const linkedGuestAcc = makeAccount({
      id: 'ba_gst_linked',
      walletSubject: 'gst_upgraded_7',
      storeAccountId: 'acc_linked_real_7',
    })
    const linkedRes = psAuth.getCachedSnapshotForTx('gst_upgraded_7', linkedGuestAcc)
    expect(linkedRes?.storeAccountId).toBe('acc_linked_real_7')
    expect(peekCachedSnapshot).toHaveBeenCalledWith('acc_linked_real_7')

    // Regular authenticated subject resolves `acc_<subject>` normally
    peekCachedSnapshot.mockClear()
    const userAcc = makeAccount({ id: 'ba_usr_1', walletSubject: 'usr_alice', storeAccountId: null })
    const userRes = psAuth.getCachedSnapshotForTx('usr_alice', userAcc)
    expect(userRes?.storeAccountId).toBe('acc_usr_alice')
    expect(peekCachedSnapshot).toHaveBeenCalledWith('acc_usr_alice')
  })

  it('2. Hydrates unique pairs with bounded concurrency (default 4), deduplicates keys, and isolates single-pair errors', async () => {
    expect(DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY).toBe(4)

    const fakeStoreClient = {
      snapshotCacheTtlMs: 15_000,
    } as unknown as PlatformStoreClient
    const psAuth = new PlatformSharedBillingAuthority({
      pool: dummyPool,
      appId: 'xuzhang',
      entitlementsService: dummyEntitlements,
      storeClient: fakeStoreClient,
    })

    let inFlight = 0
    let maxInFlight = 0
    const seenCalls: string[] = []

    vi.spyOn(psAuth, 'getSnapshotWithFreshness').mockImplementation(async (subject, ctx) => {
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
      seenCalls.push(`${subject}::${ctx?.billingAccountId ?? ''}`)
      try {
        await new Promise((resolve) => setTimeout(resolve, 25))
        if (subject === 'usr_fail') throw new Error('simulated transient store failure')
        const snap = makeFakeSnapshot(subject, ctx?.billingAccountId ?? `ba_${subject}`)
        const result: RemoteSnapshotWithFreshness = {
          snapshot: snap,
          freshness: null,
          storeAccountId: snap.storeAccountId,
        }
        return result
      } finally {
        inFlight -= 1
      }
    })

    // 10 unique pairs (incl. 1 failing pair) + 2 duplicates (null vs undefined billingAccountId)
    const pairs = [
      ...Array.from({ length: 9 }, (_, i) => ({ subject: `usr_${i}`, billingAccountId: `ba_${i}` })),
      { subject: 'usr_fail', billingAccountId: 'ba_fail' },
      { subject: 'usr_0', billingAccountId: 'ba_0' },
      { subject: 'usr_dup_null', billingAccountId: null },
      { subject: 'usr_dup_null', billingAccountId: undefined },
    ]

    const result = await psAuth.hydrateSnapshotsForPairs(pairs)

    expect(seenCalls).toHaveLength(11)
    expect(maxInFlight).toBeGreaterThan(1)
    expect(maxInFlight).toBeLessThanOrEqual(DEFAULT_HYDRATE_SNAPSHOTS_CONCURRENCY)
    expect(result.size).toBe(10)
    expect(result.has('usr_fail::ba_fail')).toBe(false)
    expect(result.get('usr_0::ba_0')?.subject).toBe('usr_0')
    expect(result.get('usr_dup_null::')?.subject).toBe('usr_dup_null')

    // Standalone helper edge case: invalid/zero concurrency clamps safely to >= 1
    const visited: number[] = []
    await runWithBoundedConcurrency([1, 2, 3], 0, async (n) => {
      visited.push(n)
    })
    expect(visited).toEqual([1, 2, 3])
  })

  it('3. Preserves 100% export parity, <80L barrel, <290L submodules, 0 retail prices, and 0 circular imports', async () => {
    expect(typeof StandaloneBillingAuthority).toBe('function')
    expect(typeof PlatformSharedBillingAuthority).toBe('function')
    expect(typeof HybridBillingAuthority).toBe('function')
    expect(typeof createBillingAuthority).toBe('function')
    expect(typeof runStandaloneUsageDeduction).toBe('function')
    expect(typeof advanceLocalResetIfDue).toBe('function')
    expect(typeof buildObjectiveMetersFromUsage).toBe('function')
    expect(typeof computeCachedWorkerBufferPoints).toBe('function')
    expect(typeof computeInitialNextResetAt).toBe('function')
    expect(typeof mapSubscriptionRowToQuotaPool).toBe('function')
    expect(typeof normalizeStoreQuotaPool).toBe('function')

    const subFiles = [
      'authority/types.ts',
      'authority/standalone-authority.ts',
      'authority/platform-shared-authority.ts',
      'authority/hybrid-authority.ts',
    ]
    const allFiles = ['billing-authority.ts', ...subFiles]
    const graph = new Map<string, string[]>()

    for (const rel of allFiles) {
      const src = await readFile(path.join(BILLING_DIR, rel), 'utf8')
      const lines = src.trimEnd().split('\n').length
      if (rel === 'billing-authority.ts') {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(80)
      } else {
        expect(lines, `${rel} is ${lines}L`).toBeLessThan(290)
      }
      expect(src, `${rel} must not hardcode commercial retail CNY prices`).not.toMatch(/priceFen:\s*[1-9]\d{2,}/)
      expect(src, `${rel} must not hardcode retail priceCredits`).not.toMatch(/priceCredits:\s*[1-9]\d{2,}/)

      const deps: string[] = []
      for (const m of src.matchAll(/from\s+['"](\.[^'"]+)['"]/g)) {
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), m[1]!))
        if (allFiles.includes(resolved)) deps.push(resolved)
      }
      graph.set(rel, deps)
    }

    const visiting = new Set<string>()
    const visited = new Set<string>()
    const visit = (node: string) => {
      if (visiting.has(node)) throw new Error(`Circular import detected at ${node}`)
      if (visited.has(node)) return
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) visit(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const f of allFiles) visit(f)
  })
})
