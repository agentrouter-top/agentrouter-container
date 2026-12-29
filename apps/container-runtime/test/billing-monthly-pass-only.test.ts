// End-to-end tests for Monthly-Pass + Free-Trial Only mode (`allowWalletDraw: false`, `#1633`):
// - Propagates `allowWalletDraw` from Store snapshot (`wallet.allowWalletDraw ?? wallet.autoPlatformOverflow ?? true`)
//   AND defense-in-depth env `BILLING_ALLOW_WALLET_DRAW=false`.
// - Nulls `storeCheckout.topUpUrl` & `topUpsOffersUrl`, disables `topupConfig`, zeroes spendable wallet balance,
//   evaluates quota strictly from active pools (`trial_welcome` + monthly passes), and emits `monthlyPassOnly: true`.
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_POLICY,
  buildLaneQuotaSummary,
  evaluateLaneQuota,
  evaluateWaterfallDeduction,
  type BillingQuotaPool,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../server/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function createTestDbUrl(): Promise<string> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await server.start()
  const port = server.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  cleanups.push(async () => {
    await server.stop()
    await db.close()
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
  })
  return `postgres://postgres@127.0.0.1:${port}/postgres`
}

interface StubWalletConfig {
  balancePoints: number
  allowWalletDraw?: boolean
  autoPlatformOverflow?: boolean
  effectiveTotalBalancePoints?: number
}

async function startMonthlyPassStoreStub(initial: {
  wallet: StubWalletConfig
  pools: BillingQuotaPool[]
}) {
  const appId = 'xuzhang'
  const appSecret = 'ar_test_mpo_secret'
  let state = { wallet: { ...initial.wallet }, pools: [...initial.pools] }

  const catalog = [
    {
      offerId: 'month-1',
      title: '启航月卡',
      amountFen: 19900,
      days: 30,
      points: 19900,
      scope: 'platform_universal',
      planKind: 'universal_monthly',
      resetPolicy: 'daily_reset',
      dailyCapByApp: { xuzhang: 800 },
        onSale: true,
    },
  ]

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.headers.authorization !== `Bearer ${appSecret}`) {
      res.writeHead(401, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'UNAUTHORIZED' }))
      return
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) {
      const account = decodeURIComponent(snapMatch[2]!)
      const includeCatalog = url.searchParams.get('includeCatalog') === '1'
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          schemaVersion: '2.0',
          appId,
          account,
          accountOpened: account !== 'acc_catalog_probe',
          accountStatus: 'active',
          currency: 'CNY',
          pointsPerYuan: 100,
          quotaUnitsPerPoint: 5000,
          wallet: {
            balancePoints: state.wallet.balancePoints,
            exactBalancePoints: state.wallet.balancePoints,
            quotaUnits: state.wallet.balancePoints * 5000,
            ...(state.wallet.allowWalletDraw !== undefined ? { allowWalletDraw: state.wallet.allowWalletDraw } : {}),
            ...(state.wallet.autoPlatformOverflow !== undefined ? { autoPlatformOverflow: state.wallet.autoPlatformOverflow } : {}),
            ...(state.wallet.effectiveTotalBalancePoints !== undefined
              ? { effectiveTotalBalancePoints: state.wallet.effectiveTotalBalancePoints }
              : {}),
          },
          pools: account === 'acc_catalog_probe' ? [] : state.pools,
          activePlan: null,
          dailyAppBurn: { dayKey: '2026-12-29', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
          ...(includeCatalog ? { catalog } : {}),
          fetchedAt: new Date().toISOString(),
        }),
      )
      return
    }
    res.writeHead(404)
    res.end()
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const { port } = server.address() as AddressInfo
  cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())))
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    appId,
    appSecret,
    setState(next: { wallet?: Partial<StubWalletConfig>; pools?: BillingQuotaPool[] }) {
      state = {
        wallet: { ...state.wallet, ...(next.wallet ?? {}) },
        pools: next.pools ?? state.pools,
      }
    },
  }
}

function makeWelcomeTrialPool(usedWorker: number, remaining: number): BillingQuotaPool {
  return {
    poolId: 'pool_welcome_trial_1',
    sourceAuthority: 'platform_store',
    scope: 'app_scoped',
    planKind: 'trial_welcome',
    planId: 'welcome-trial',
    planLabel: '新人体验额度',
    priority: 10,
    unit: 'points',
    totalAmount: 400,
    usedAmount: Math.max(0, 400 - remaining),
    remainingAmount: remaining,
    workerPoolCapAmount: 280,
    workerPoolUsedAmount: usedWorker,
    workerFrozenReason: null,
    windowSeconds: null,
    windowCapPoints: null,
    windowUsedPoints: 0,
    windowResetAt: null,
    resetPolicy: 'never',
    nextResetAt: null,
    dailyAppCapPoints: null,
    dailyAppUsedPoints: 0,
    appBurnMultiplier: 1,
    softSpillOnLimit: false,
    expiresAt: null,
  }
}

describe('Monthly-Pass + Free-Trial Only Mode (allowWalletDraw: false, #1633)', () => {
  it('evaluateLaneQuota & evaluateWaterfallDeduction ignore rich wallet balance when allowWalletDraw is false', () => {
    const activeTrial = makeWelcomeTrialPool(0, 400)
    const workerCappedTrial = makeWelcomeTrialPool(280, 120)
    const exhaustedTrial = makeWelcomeTrialPool(280, 0)

    const baseSnap = {
      payerType: 'personal' as const,
      totalBalanceCredits: 50_000,
      allowWalletDraw: false,
      overageMode: 'metered_overage' as const,
      minCreditsToContinue: 0,
      projectQuotaBlocked: false,
      projectQuotaStatus: 'normal' as const,
      monthlyPassTokensTotal: null,
      monthlyPassTokensUsed: 0,
      effectiveIncludedTokens: 0,
      nonPassBillableTokens: 0,
      hardCapTokens: null,
      billableTokens: 0,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
    }

    // 1. Active welcome trial -> worker allowed from pool, wallet spendable forced to 0
    const decActive = evaluateLaneQuota({ ...baseSnap, pools: [activeTrial] }, 'worker', DEFAULT_LANE_QUOTA_POLICY)
    expect(decActive.allowed).toBe(true)
    expect(decActive.reason).toBe('allowed_quota_pool')
    expect(decActive.totalBalanceCredits).toBe(0)
    expect(decActive.laneSpendableCredits).toBe(0)
    expect(decActive.allowWalletDraw).toBe(false)
    expect(decActive.monthlyPassOnly).toBe(true)

    // 2. Worker cap reached (280/280, 120 remaining for Frontdesk) -> worker paused reserve_only despite 50,000 wallet balance
    const decCap = evaluateLaneQuota({ ...baseSnap, pools: [workerCappedTrial] }, 'worker', DEFAULT_LANE_QUOTA_POLICY)
    expect(decCap.allowed).toBe(false)
    expect(decCap.state).toBe('reserve_only')
    expect(decCap.reason).toBe('worker_pool_cap_reached')
    const decFdCap = evaluateLaneQuota({ ...baseSnap, pools: [workerCappedTrial] }, 'frontdesk', DEFAULT_LANE_QUOTA_POLICY)
    expect(decFdCap.allowed).toBe(true)

    // 3. All pools exhausted (even with minCreditsToContinue=0 & 50,000 wallet!) -> exhausted / monthly_pass_required
    const decExhausted = evaluateLaneQuota({ ...baseSnap, pools: [exhaustedTrial] }, 'worker', DEFAULT_LANE_QUOTA_POLICY)
    expect(decExhausted.allowed).toBe(false)
    expect(decExhausted.state).toBe('exhausted')
    expect(decExhausted.reason).toBe('monthly_pass_required')

    const summary = buildLaneQuotaSummary({ ...baseSnap, pools: [exhaustedTrial] }, DEFAULT_LANE_QUOTA_POLICY)
    expect(summary.allowWalletDraw).toBe(false)
    expect(summary.monthlyPassOnly).toBe(true)
    expect(summary.totalBalanceCredits).toBe(0)
    expect(summary.workerSpendableCredits).toBe(0)
    expect(summary.workerQuotaState).toBe('exhausted')

    // 4. Waterfall deduction leaves wallet untouched when allowWalletDraw === false
    const wf = evaluateWaterfallDeduction({
      amountPoints: 500,
      isGatedLane: true,
      pools: [activeTrial],
      localWalletPoints: 20_000,
      platformWalletPoints: 50_000,
      autoPlatformOverflow: true,
      allowWalletDraw: false,
      protectedFloorPoints: 1000,
      allowProtectedFloorDraw: false,
    })
    expect(wf.walletDebitedPoints).toBe(0)
    expect(wf.localWalletDebitedPoints).toBe(0)
    expect(wf.platformWalletDebitedPoints).toBe(0)
    expect(wf.totalPoolDebitedPoints).toBe(280)
    expect(wf.unsettledArrearsPoints).toBe(220)
  })

  it('propagates Store allowWalletDraw=false across /plans, /summary, /store-checkout, worker leases & message guard', async () => {
    const stub = await startMonthlyPassStoreStub({
      wallet: { balancePoints: 50_000, allowWalletDraw: false, autoPlatformOverflow: false, effectiveTotalBalancePoints: 0 },
      pools: [makeWelcomeTrialPool(0, 400)],
    })
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mpo-store-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: 'ar_brg_mpo_test_tok',
      BILLING_AUTHORITY_MODE: 'platform_shared',
      CONTAINER_APP_ID: stub.appId,
      STORE_BILLING_BASE_URL: stub.baseUrl,
      STORE_BILLING_APP_SECRET: stub.appSecret,
      STORE_BILLING_CHECKOUT_ORIGIN: 'https://api.agentrouter.top',
      BILLING_SNAPSHOT_CACHE_TTL_MS: '0',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    // 1. Cold unauthenticated GET /billing/plans observes Store wallet.allowWalletDraw=false via catalog probe!
    const plansRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/plans`)
    expect(plansRes.status).toBe(200)
    const plansJson = (await plansRes.json()) as {
      allowWalletDraw: boolean
      monthlyPassOnly: boolean
      storeCheckout: { checkoutUrl: string; topUpUrl: string | null; topUpsOffersUrl: string | null }
      plans: Array<{ id: string }>
    }
    expect(plansJson.allowWalletDraw).toBe(false)
    expect(plansJson.monthlyPassOnly).toBe(true)
    expect(plansJson.storeCheckout.checkoutUrl).toContain('https://api.agentrouter.top/plans')
    expect(plansJson.storeCheckout.topUpUrl).toBeNull()
    expect(plansJson.storeCheckout.topUpsOffersUrl).toBeNull()
    expect(plansJson.plans.map((p) => p.id)).toEqual(['month-1'])

    // 2. Authenticated GET /billing/summary reports monthlyPassOnly=true, zeroes spendable balance, hides topUpUrl & topupConfig
    const sumRes = await fetch(`${rt.baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': 'alice' } })
    expect(sumRes.status).toBe(200)
    const sumJson = (await sumRes.json()) as {
      allowWalletDraw: boolean
      monthlyPassOnly: boolean
      activeAccount: { balanceCredits: number }
      billingSnapshot: { wallet: { platformBalancePoints: number; effectiveTotalBalancePoints: number; allowWalletDraw: boolean } }
      laneQuota: { allowWalletDraw: boolean; monthlyPassOnly: boolean; workerQuotaState: string; totalBalanceCredits: number }
      storeCheckout: { topUpUrl: string | null; topUpsOffersUrl: string | null }
      topupConfig: { epayEnabled: boolean; allowDevSelfTopup: boolean; allowWalletDraw?: boolean }
    }
    expect(sumJson.allowWalletDraw).toBe(false)
    expect(sumJson.monthlyPassOnly).toBe(true)
    expect(sumJson.activeAccount.balanceCredits).toBe(0)
    expect(sumJson.billingSnapshot.wallet.platformBalancePoints).toBe(50_000)
    expect(sumJson.billingSnapshot.wallet.effectiveTotalBalancePoints).toBe(0)
    expect(sumJson.billingSnapshot.wallet.allowWalletDraw).toBe(false)
    expect(sumJson.laneQuota.allowWalletDraw).toBe(false)
    expect(sumJson.laneQuota.monthlyPassOnly).toBe(true)
    expect(sumJson.laneQuota.totalBalanceCredits).toBe(0)
    expect(sumJson.laneQuota.workerQuotaState).toBe('available')
    expect(sumJson.storeCheckout.topUpUrl).toBeNull()
    expect(sumJson.storeCheckout.topUpsOffersUrl).toBeNull()
    expect(sumJson.topupConfig.epayEnabled).toBe(false)
    expect(sumJson.topupConfig.allowDevSelfTopup).toBe(false)

    // 3. Worker lease admitted while trial pool has worker cap remaining
    const { project } = await rt.store.createProject('alice', { title: 'Monthly Pass Test', workflowMode: 'direct' })
    const leaseOk = await rt.store.acquireWorkerDispatchLease(project.id, { dispatchId: 'disp_1', lane: 'worker' })
    expect(leaseOk.admitted).toBe(true)
    expect(leaseOk.laneQuota?.monthlyPassOnly).toBe(true)

    // 4. Trial worker cap exhausted (280/280, 120 left) -> worker lease DENIED despite 50,000 wallet balance
    stub.setState({ pools: [makeWelcomeTrialPool(280, 120)] })
    const leaseCap = await rt.store.acquireWorkerDispatchLease(project.id, { dispatchId: 'disp_2', lane: 'worker' })
    expect(leaseCap.admitted).toBe(false)
    expect(leaseCap.workerQuotaState).toBe('reserve_only')
    expect(leaseCap.reason).toBe('worker_pool_cap_reached')

    // 5. All pools exhausted (0 remaining) -> worker lease DENIED as exhausted (monthly_pass_required) despite 50,000 wallet
    stub.setState({ pools: [makeWelcomeTrialPool(280, 0)] })
    const leaseExhausted = await rt.store.acquireWorkerDispatchLease(project.id, { dispatchId: 'disp_3', lane: 'worker' })
    expect(leaseExhausted.admitted).toBe(false)
    expect(leaseExhausted.workerQuotaState).toBe('exhausted')
    expect(leaseExhausted.reason).toBe('monthly_pass_required')
  })

  it('enforces defense-in-depth env BILLING_ALLOW_WALLET_DRAW=false even when Store snapshot returns allowWalletDraw=true', async () => {
    const stub = await startMonthlyPassStoreStub({
      wallet: { balancePoints: 50_000, allowWalletDraw: true, autoPlatformOverflow: true },
      pools: [],
    })
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mpo-env-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: 'ar_brg_mpo_env_tok',
      BILLING_AUTHORITY_MODE: 'platform_shared',
      BILLING_ALLOW_WALLET_DRAW: 'false',
      CONTAINER_APP_ID: stub.appId,
      STORE_BILLING_BASE_URL: stub.baseUrl,
      STORE_BILLING_APP_SECRET: stub.appSecret,
      STORE_BILLING_CHECKOUT_ORIGIN: 'https://api.agentrouter.top',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    const plansJson = (await (await fetch(`${rt.baseUrl}/api/container/v1/billing/plans`)).json()) as {
      allowWalletDraw: boolean
      monthlyPassOnly: boolean
      storeCheckout: { topUpUrl: string | null; topUpsOffersUrl: string | null }
    }
    expect(plansJson.allowWalletDraw).toBe(false)
    expect(plansJson.monthlyPassOnly).toBe(true)
    expect(plansJson.storeCheckout.topUpUrl).toBeNull()
    expect(plansJson.storeCheckout.topUpsOffersUrl).toBeNull()

    const sumJson = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': 'bob' } })
    ).json()) as {
      allowWalletDraw: boolean
      monthlyPassOnly: boolean
      billingSnapshot: { wallet: { effectiveTotalBalancePoints: number; allowWalletDraw: boolean } }
      laneQuota: { workerQuotaState: string; monthlyPassOnly: boolean }
    }
    expect(sumJson.allowWalletDraw).toBe(false)
    expect(sumJson.monthlyPassOnly).toBe(true)
    expect(sumJson.billingSnapshot.wallet.effectiveTotalBalancePoints).toBe(0)
    expect(sumJson.billingSnapshot.wallet.allowWalletDraw).toBe(false)
    expect(sumJson.laneQuota.monthlyPassOnly).toBe(true)
    expect(sumJson.laneQuota.workerQuotaState).toBe('exhausted')
  })
})
