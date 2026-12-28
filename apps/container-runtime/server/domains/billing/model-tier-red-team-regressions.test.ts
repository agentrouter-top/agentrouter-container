// Red-Team Regressions for PR #121 Audit `#1044` (P1-1, P1-2, P1-3, P2-1, P2-2, P2-3).
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_POLICY,
  UsageQuotaPolicySchema,
  computeBillableTokens,
} from '@agentrouter-top/container-protocol'
import { loadRuntimeConfig } from '../../config.ts'
import { startContainerRuntime } from '../../index.ts'
import {
  buildObjectiveMetersFromUsage,
  buildSplitUsageLegs,
} from './billing-authority-helpers.ts'
import {
  accumulateTierUsage,
  attributeUsageLanesAndTiers,
  mergeTierBreakdowns,
  parseModelTierOverridesEnv,
  parseModelTierWeightsEnv,
  sumTierBillableTokens,
  type ModelTierBreakdownMap,
} from './model-tier-metering.ts'
import type {
  StoreBillingSnapshotResponse,
  StoreUsageDebitRequest,
  StoreUsageDebitResponse,
} from './platform-store-client.ts'

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${port}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

async function startCaptureStore() {
  const appId = 'bid-delivery-v1'
  const appSecret = 'stsec_rt121_001'
  const debitCalls: StoreUsageDebitRequest[] = []
  let seq = 1
  const buildSnap = (account: string): StoreBillingSnapshotResponse => ({
    schemaVersion: '2.0', appId, account, accountOpened: true, accountStatus: 'ok',
    currency: 'CNY', pointsPerYuan: 100, quotaUnitsPerPoint: 5000,
    wallet: { balancePoints: 5000, exactBalancePoints: 5000, quotaUnits: 25_000_000 },
    pools: [], activePlan: null,
    dailyAppBurn: { dayKey: '2026-12-28', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
    fetchedAt: new Date().toISOString(),
  })
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (code: number, payload: unknown) => {
      const buf = Buffer.from(JSON.stringify(payload), 'utf8')
      res.writeHead(code, { 'Content-Type': 'application/json', 'Content-Length': String(buf.byteLength) })
      res.end(buf)
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) return send(200, buildSnap(decodeURIComponent(snapMatch[2]!)))
    if (req.method === 'POST' && url.pathname === `/api/agentrouter\/v1\/metered-apps/${appId}/usage/debit`) {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as StoreUsageDebitRequest
      debitCalls.push(body)
      const receipt: StoreUsageDebitResponse = {
        receiptId: `rcpt_rt121_${seq++}`, appId, idempotencyKey: body.idempotencyKey, account: body.account,
        projectId: body.projectId, lane: body.lane, deduplicated: false, status: 'settled',
        grossPoints: 100, localCoveredPoints: 0, chargedPoints: 100, unsettledWorkerArrearsPoints: 0,
        softSpillTriggered: false, meterCharges: [], breakdown: [], snapshot: buildSnap(body.account),
        settledAt: new Date().toISOString(),
      }
      return send(200, receipt)
    }
    return send(404, { error: 'NOT_FOUND' })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    appId, appSecret, baseUrl: `http://127.0.0.1:${addr.port}`, debitCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('PR #121 Red-Team Regressions (#1044: P1-1, P1-2, P1-3, P2-1, P2-2, P2-3)', () => {
  const cleanups: Array<() => Promise<void>> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {})
  })

  it('seals P1-1: multi-model worker turn emits ALL tiers (never collapsed to last step) when lanePolicy.enabled === false', () => {
    const disabledLanePolicy = { ...DEFAULT_LANE_QUOTA_POLICY, enabled: false }
    const policy = UsageQuotaPolicySchema.parse({
      enabled: true, includedTokensPerProject: 0,
      modelTierWeightsBps: { flash: 3000, standard: 6000, pro: 10000, ultra: 25000 },
    })
    const rootByTier: ModelTierBreakdownMap = {}
    accumulateTierUsage(rootByTier, { model: 'Claude Opus 5.5 (High)', inputTokens: 20_000, outputTokens: 0 }, policy)
    accumulateTierUsage(rootByTier, { model: 'Gemini Helium (High)', inputTokens: 100, outputTokens: 0 }, policy)
    const computedByTier = mergeTierBreakdowns(rootByTier, {})
    const deltaBillable = sumTierBillableTokens(computedByTier)

    const attr = attributeUsageLanesAndTiers({
      lane: 'worker', lanePolicy: disabledLanePolicy, deltaBillableTokens: deltaBillable,
      rootBillableTokens: deltaBillable, subagentBillableTokens: 0, rootByTier, subagentByTier: {}, computedByTier,
    })
    const dummyAcct = {
      id: 'ba_1', type: 'personal' as const, name: 'u', ownerSubject: 'usr_1', walletSubject: 'usr_1',
      storeAccountId: null, autoPlatformOverflow: true, laneQuotaOverride: null,
      createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    }
    const legs = buildSplitUsageLegs({
      projectId: 'prj_1', subject: 'usr_1', billingAccount: dummyAcct,
      walletSubject: 'usr_1', lane: attr.effectiveLane, isGatedLane: false, idempotencyKey: 'k1', occurredAt: new Date().toISOString(),
      deltaInput: 20_100, deltaCacheRead: 0, deltaOutput: 0, deltaBillableTokens: deltaBillable,
      deltaProtectedBillable: attr.deltaProtectedBillable, deltaGatedBillable: attr.deltaGatedBillable,
      protectedLane: attr.protectedLaneKey, gatedLane: attr.gatedLaneKey, effectiveModel: 'Gemini Helium (High)',
      byTier: computedByTier, protectedByTier: attr.protectedByTier, gatedByTier: attr.gatedByTier,
      turnDueCredits: 500, protectedDueCredits: 0, gatedDueCredits: 500, lanePolicy: disabledLanePolicy,
      chargeLocalWalletTx: async () => ({ balanceAfter: 0, entryId: null }),
    })

    expect(legs).toHaveLength(1)
    const meters = buildObjectiveMetersFromUsage({
      lane: legs[0]!.lane, deltaInput: legs[0]!.deltaInput, deltaCacheRead: 0, deltaOutput: 0,
      deltaBillableTokens: legs[0]!.deltaBillableTokens, effectiveModel: 'Gemini Helium (High)',
      byTier: legs[0]!.byTier, emitTierMeters: true,
    })
    expect(meters.map((m) => m.meterKey)).toEqual(['ag_tokens_flash', 'ag_tokens_ultra'])
    expect(meters.find((m) => m.meterKey === 'ag_tokens_ultra')).toMatchObject({
      quantity: 20_000,
      breakdown: { inputTokens: 20_000, billableTokens: 50_000, model: 'Claude Opus 5.5 (High)' },
    })
    expect(meters.find((m) => m.meterKey === 'ag_tokens_flash')).toMatchObject({
      quantity: 100,
      breakdown: { inputTokens: 100, billableTokens: 30, model: 'Gemini Helium (High)' },
    })
  })

  it('seals P1-2: zero-billable non-zero raw steps keep strict protected/gated isolation without Frontdesk floor breach or silent root drop', () => {
    const policy = UsageQuotaPolicySchema.parse({ enabled: true, includedTokensPerProject: 0, cacheReadWeightBps: 0 })

    // (a) Subagent has 500k cacheReadTokens (billable=0) + Root has 10k inputTokens -> MUST split into 2 legs!
    const rootA: ModelTierBreakdownMap = {}
    const subA: ModelTierBreakdownMap = {}
    accumulateTierUsage(rootA, { model: 'Gemini Neon (High)', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 }, policy)
    accumulateTierUsage(subA, { model: 'Gemini Helium (High)', inputTokens: 0, cacheReadTokens: 500_000, outputTokens: 0 }, policy)
    const attrA = attributeUsageLanesAndTiers({
      lane: 'frontdesk', lanePolicy: DEFAULT_LANE_QUOTA_POLICY,
      deltaBillableTokens: 10_000, rootBillableTokens: 10_000, subagentBillableTokens: 0,
      rootByTier: rootA, subagentByTier: subA, computedByTier: mergeTierBreakdowns(rootA, subA),
    })
    const dummyAcct = {
      id: 'ba', type: 'personal' as const, name: 'u', ownerSubject: 'u', walletSubject: 'u',
      storeAccountId: null, autoPlatformOverflow: true, laneQuotaOverride: null,
      createdAt: '2026-12-28T00:00:00.000Z', updatedAt: '2026-12-28T00:00:00.000Z',
    }
    const legsA = buildSplitUsageLegs({
      projectId: 'p', subject: 'u', billingAccount: dummyAcct,
      walletSubject: 'u', lane: 'frontdesk', isGatedLane: false, idempotencyKey: 'a', occurredAt: new Date().toISOString(),
      deltaInput: 10_000, deltaCacheRead: 500_000, deltaOutput: 0, deltaBillableTokens: 10_000,
      deltaProtectedBillable: attrA.deltaProtectedBillable, deltaGatedBillable: attrA.deltaGatedBillable,
      protectedLane: attrA.protectedLaneKey, gatedLane: attrA.gatedLaneKey, effectiveModel: 'Gemini Helium (High)',
      byTier: mergeTierBreakdowns(rootA, subA), protectedByTier: attrA.protectedByTier, gatedByTier: attrA.gatedByTier,
      turnDueCredits: 100, protectedDueCredits: 100, gatedDueCredits: 0, lanePolicy: DEFAULT_LANE_QUOTA_POLICY,
      chargeLocalWalletTx: async () => ({ balanceAfter: 0, entryId: null }),
    })
    expect(legsA).toHaveLength(2)
    expect(legsA[0]).toMatchObject({ suffix: ':protected', isGatedLane: false, deltaInput: 10_000, deltaCacheRead: 0 })
    expect(legsA[1]).toMatchObject({ suffix: ':gated', isGatedLane: true, deltaInput: 0, deltaCacheRead: 500_000 })

    // (b) Root has 500k cacheReadTokens (billable=0) + Subagent has 20k inputTokens -> root MUST NOT be silently dropped!
    const rootB: ModelTierBreakdownMap = {}
    const subB: ModelTierBreakdownMap = {}
    accumulateTierUsage(rootB, { model: 'Gemini Neon (High)', inputTokens: 0, cacheReadTokens: 500_000, outputTokens: 0 }, policy)
    accumulateTierUsage(subB, { model: 'Gemini Helium (High)', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }, policy)
    const attrB = attributeUsageLanesAndTiers({
      lane: 'frontdesk', lanePolicy: DEFAULT_LANE_QUOTA_POLICY,
      deltaBillableTokens: 20_000, rootBillableTokens: 0, subagentBillableTokens: 20_000,
      rootByTier: rootB, subagentByTier: subB, computedByTier: mergeTierBreakdowns(rootB, subB),
    })
    const legsB = buildSplitUsageLegs({
      projectId: 'p', subject: 'u', billingAccount: dummyAcct,
      walletSubject: 'u', lane: 'frontdesk', isGatedLane: false, idempotencyKey: 'b', occurredAt: new Date().toISOString(),
      deltaInput: 20_000, deltaCacheRead: 500_000, deltaOutput: 0, deltaBillableTokens: 20_000,
      deltaProtectedBillable: attrB.deltaProtectedBillable, deltaGatedBillable: attrB.deltaGatedBillable,
      protectedLane: attrB.protectedLaneKey, gatedLane: attrB.gatedLaneKey, effectiveModel: 'Gemini Helium (High)',
      byTier: mergeTierBreakdowns(rootB, subB), protectedByTier: attrB.protectedByTier, gatedByTier: attrB.gatedByTier,
      turnDueCredits: 200, protectedDueCredits: 0, gatedDueCredits: 200, lanePolicy: DEFAULT_LANE_QUOTA_POLICY,
      chargeLocalWalletTx: async () => ({ balanceAfter: 0, entryId: null }),
    })
    expect(legsB).toHaveLength(2)
    expect(legsB[0]).toMatchObject({ suffix: ':protected', isGatedLane: false, deltaCacheRead: 500_000, deltaInput: 0 })
    expect(legsB[1]).toMatchObject({ suffix: ':gated', isGatedLane: true, deltaInput: 20_000, deltaCacheRead: 0 })
  })

  it('seals P2-1, P2-2 & P2-3: rejects __proto__/Object.prototype override keys, guards BigInt overflow/NaN, and eliminates O(stepCount) rounding drift', () => {
    // P2-1: raw JSON __proto__ / constructor / toString MUST throw fail-closed
    for (const bad of ['{"__proto__":"NOT_A_TIER"}', '{"__proto__":{"polluted":1}}', '{"constructor":"flash"}', '{"toString":"pro"}', '{"prototype":"ultra"}']) {
      expect(() => parseModelTierOverridesEnv(bad)).toThrow(/USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON/i)
    }
    expect(() => parseModelTierWeightsEnv('{"__proto__":3000}')).toThrow(/USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON/i)
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()

    // P2-2: BigInt overflow / NaN weights never crash
    expect(() => computeBillableTokens({ inputTokens: 1e308, outputTokens: 1e308, modelTier: 'ultra' }, { modelTierWeightBps: 25_000 })).not.toThrow()
    expect(computeBillableTokens({ inputTokens: 10, cacheReadTokens: 10, outputTokens: 10 }, { cacheReadWeightBps: Number.NaN })).toBe(21)

    // P2-3: 10x4 cacheRead = 4 (not 0), 10x5 cacheRead = 5 (not 10), 500x49 flash@100bps = 245 (not 0)
    const neutralPolicy = UsageQuotaPolicySchema.parse({ enabled: true, includedTokensPerProject: 0, cacheReadWeightBps: 1000 })
    const b4: ModelTierBreakdownMap = {}
    const b5: ModelTierBreakdownMap = {}
    for (let i = 0; i < 10; i++) {
      accumulateTierUsage(b4, { model: 'Gemini Neon (High)', inputTokens: 0, cacheReadTokens: 4, outputTokens: 0 }, neutralPolicy)
      accumulateTierUsage(b5, { model: 'Gemini Neon (High)', inputTokens: 0, cacheReadTokens: 5, outputTokens: 0 }, neutralPolicy)
    }
    expect(sumTierBillableTokens(b4)).toBe(4)
    expect(sumTierBillableTokens(b5)).toBe(5)

    const flashMinPolicy = UsageQuotaPolicySchema.parse({ enabled: true, includedTokensPerProject: 0, modelTierWeightsBps: { flash: 100 } })
    const bFlash: ModelTierBreakdownMap = {}
    for (let i = 0; i < 500; i++) {
      accumulateTierUsage(bFlash, { model: 'Gemini Helium (High)', inputTokens: 49, cacheReadTokens: 0, outputTokens: 0 }, flashMinPolicy)
    }
    expect(sumTierBillableTokens(bFlash)).toBe(245)
  })

  it('seals P1-3: defaults STORE_BILLING_TIER_METERS_ENABLED=false for legacy Store parity while gating ag_tokens_* opt-in cleanly', { timeout: 30_000 }, async () => {
    // Config defaults to false and fails closed on invalid boolean
    const defaultCfg = loadRuntimeConfig({ DATABASE_URL: 'postgres://u@127.0.0.1:5432/db', BRIDGE_TOKEN: 'brg_1' })
    expect(defaultCfg.storeBilling.tierMetersEnabled).toBe(false)
    expect(() =>
      loadRuntimeConfig({ DATABASE_URL: 'postgres://u@127.0.0.1:5432/db', BRIDGE_TOKEN: 'brg_1', STORE_BILLING_TIER_METERS_ENABLED: 'maybe' }),
    ).toThrow(/STORE_BILLING_TIER_METERS_ENABLED/i)

    const stub = await startCaptureStore()
    cleanups.push(() => stub.close())
    const db = await createTestDb()
    cleanups.push(() => db.close())
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-p13-legacy-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))

    // platform_shared with STORE_BILLING_TIER_METERS_ENABLED unset (default false) + local tier weights configured:
    // local billableTokens uses weights (Helium 20k * 0.3 = 6k), while Store receives legacy ag_frontdesk_tokens/ag_worker_tokens/ag_swarm_tokens!
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1', PORT: '0', DATABASE_URL: db.databaseUrl, STORAGE_DIR: dir,
      BRIDGE_TOKEN: 'brg_p13', ADMIN_TOKEN: 'adm_p13', AUTH_MODE: 'dev_header', SESSION_SECRET: 'p13-secret',
      CONTAINER_RECIPE: 'bid-delivery-v1', BILLING_MODE: 'payg', STARTER_GRANT_CREDITS: '0',
      USAGE_QUOTA_ENABLED: 'true', USAGE_QUOTA_INCLUDED_TOKENS: '0', USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
      USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000', USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
      USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: JSON.stringify({ flash: 3000, pro: 10000 }),
      BILLING_AUTHORITY_MODE: 'platform_shared', STORE_BILLING_BASE_URL: stub.baseUrl,
      STORE_BILLING_APP_ID: stub.appId, STORE_BILLING_APP_SECRET: stub.appSecret,
      SSE_POLL_INTERVAL_MS: '60000', TELEMETRY_FLUSH_INTERVAL_MS: '0', BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => rt.close())

    const { project } = await rt.store.createProject('usr_p13', { title: 'Legacy Store Parity', workflowMode: 'direct' })
    const rep1 = await rt.store.reportProjectUsage(project.id, 'w1', {
      idempotencyKey: 'p13_fd_1', lane: 'frontdesk', model: 'Gemini Helium (High)',
      inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1,
    })
    expect(rep1.deltaBillableTokens).toBe(6_000) // Local tier weighting still active!
    expect(stub.debitCalls[0]!.meters.map((m) => m.meterKey)).toEqual(['ag_frontdesk_tokens'])

    await rt.store.reportProjectUsage(project.id, 'w1', {
      idempotencyKey: 'p13_wk_1', lane: 'worker', model: 'Gemini Neon (High)',
      inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1,
    })
    expect(stub.debitCalls[1]!.meters.map((m) => m.meterKey)).toEqual(['ag_worker_tokens'])

    await rt.store.reportProjectUsage(project.id, 'w1', {
      idempotencyKey: 'p13_sw_1', lane: 'worker', model: 'Gemini Neon (High)',
      inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1, metadata: { collaborationMode: 'swarm' },
    })
    expect(stub.debitCalls[2]!.meters.map((m) => m.meterKey)).toEqual(['ag_swarm_tokens'])
  })
})
