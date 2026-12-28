// E2E + Unit Suite for 4-Tier Model-Weighted Metering (`flash` / `standard` / `pro` / `ultra`):
// - Strict fail-closed config validation (`USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON`, `OVERRIDES_JSON`)
// - Exact zero-drift conservation (`sum(rootByTier) === rootBillable`, `sum(subagentByTier) === subagentBillable`)
// - Standalone mixed-model turn (Neon 1.0x + Teamwork Hydrogen 0.6x + Helium 0.3x + Opus 2.5x)
// - Cheap Teamwork with 2x raw tokens bills LESS than flagship Neon + protected floor conservation
// - Fallback non-step report tier weighting & neutral 1.0x default when env is unset
// - Per-tier Store outbox `ag_tokens_*` observations on `platform_shared` & `hybrid`
import { createServer, type Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { UsageQuotaPolicySchema } from '@agentrouter-top/container-protocol'
import { loadContainerDefinition } from '../server/config.ts'
import {
  accumulateTierUsage,
  mergeTierBreakdowns,
  sumTierBillableTokens,
  type ModelTierBreakdownMap,
} from '../server/domains/billing/model-tier-metering.ts'
import type {
  StoreBillingSnapshotResponse,
  StoreUsageDebitRequest,
  StoreUsageDebitResponse,
} from '../server/domains/billing/platform-store-client.ts'
import { startContainerRuntime } from '../server/index.ts'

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

interface TieredStubStore {
  baseUrl: string
  appId: string
  appSecret: string
  accounts: Map<string, { walletPoints: number }>
  debitCalls: StoreUsageDebitRequest[]
  close: () => Promise<void>
}

const TIER_TARIFF_POINTS_PER_10K: Record<string, number> = {
  ag_tokens_flash: 30,
  ag_tokens_standard: 60,
  ag_tokens_pro: 100,
  ag_tokens_ultra: 250,
}

async function startTieredStubStore(): Promise<TieredStubStore> {
  const appId = 'bid-delivery-v1'
  const appSecret = 'stsec_model_tier_test_001'
  const accounts = new Map<string, { walletPoints: number }>()
  const debitCalls: StoreUsageDebitRequest[] = []
  let receiptSeq = 1

  const buildSnap = (account: string): StoreBillingSnapshotResponse => {
    const acc = accounts.get(account) ?? { walletPoints: 0 }
    return {
      schemaVersion: '2.0',
      appId,
      account,
      accountOpened: accounts.has(account),
      accountStatus: accounts.has(account) ? 'ok' : 'not_opened',
      currency: 'CNY',
      pointsPerYuan: 100,
      quotaUnitsPerPoint: 5000,
      wallet: {
        balancePoints: acc.walletPoints,
        exactBalancePoints: acc.walletPoints,
        quotaUnits: Math.round(acc.walletPoints * 5000),
      },
      pools: [],
      activePlan: null,
      dailyAppBurn: { dayKey: '2026-12-28', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
      fetchedAt: new Date().toISOString(),
    }
  }

  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const send = (status: number, body: unknown) => {
      const buf = Buffer.from(JSON.stringify(body), 'utf8')
      res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(buf.byteLength) })
      res.end(buf)
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) {
      return send(200, buildSnap(decodeURIComponent(snapMatch[2]!)))
    }
    if (req.method === 'POST' && url.pathname === `/api/agentrouter/v1/metered-apps/${appId}/usage/debit`) {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as StoreUsageDebitRequest
      debitCalls.push(body)
      const acc = accounts.get(body.account) ?? { walletPoints: 0 }
      accounts.set(body.account, acc)
      let grossPoints = 0
      const meterCharges = body.meters.map((m) => {
        const rate = TIER_TARIFF_POINTS_PER_10K[m.meterKey] ?? 100
        const bd = (m.breakdown ?? {}) as Record<string, unknown>
        const rawTok =
          Number(bd.inputTokens ?? 0) +
          Math.round(Number(bd.cacheReadTokens ?? 0) * 0.1) +
          Number(bd.outputTokens ?? 0)
        const pts = Math.round(((rawTok > 0 ? rawTok : m.quantity) * rate) / 10_000)
        grossPoints += pts
        return { meterKey: m.meterKey, tariffId: 1, modelPattern: '*', quantity: m.quantity, grossPoints: pts, quotaUnits: pts * 5000 }
      })
      const appliedLocal = Math.min(grossPoints, Math.max(0, Number(body.localCoveredPoints ?? 0)))
      const dueRemote = Math.max(0, grossPoints - appliedLocal)
      const floor = body.allowProtectedFloorDraw ? 0 : Math.max(0, body.protectedFloorPoints)
      const walletTake = Math.min(dueRemote, Math.max(0, acc.walletPoints - floor))
      acc.walletPoints = Math.max(0, acc.walletPoints - walletTake)
      const arrears = Math.max(0, dueRemote - walletTake)
      const receipt: StoreUsageDebitResponse = {
        receiptId: `rcpt_mt_${receiptSeq++}`,
        appId,
        idempotencyKey: body.idempotencyKey,
        account: body.account,
        projectId: body.projectId,
        lane: body.lane,
        deduplicated: false,
        status: 'settled',
        grossPoints,
        localCoveredPoints: appliedLocal,
        chargedPoints: walletTake,
        unsettledWorkerArrearsPoints: arrears,
        softSpillTriggered: false,
        meterCharges,
        breakdown: [],
        snapshot: buildSnap(body.account),
        settledAt: new Date().toISOString(),
      }
      return send(200, receipt)
    }
    return send(404, { error: 'NOT_FOUND' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    appId,
    appSecret,
    accounts,
    debitCalls,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

const WEIGHTS_4_TIER = JSON.stringify({
  flash: 3000,
  standard: 6000,
  pro: 10000,
  ultra: 25000,
})

const makeBaseEnv = (dbUrl: string, storageDir: string, extra: Record<string, string> = {}) => ({
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_URL: dbUrl,
  STORAGE_DIR: storageDir,
  BRIDGE_TOKEN: 'brg_mt_test_token',
  ADMIN_TOKEN: 'adm_mt_test_token',
  AUTH_MODE: 'dev_header',
  SESSION_SECRET: 'mt-session-secret',
  CONTAINER_RECIPE: 'bid-delivery-v1',
  BILLING_MODE: 'payg',
  STARTER_GRANT_CREDITS: '0',
  USAGE_QUOTA_ENABLED: 'true',
  USAGE_QUOTA_INCLUDED_TOKENS: '0',
  USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
  USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
  USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
  USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
  FRONTDESK_RESERVE_CREDITS: '1000',
  SSE_POLL_INTERVAL_MS: '60000',
  TELEMETRY_FLUSH_INTERVAL_MS: '0',
  BUSINESS_SYNC_INTERVAL_MS: '0',
  ...extra,
})

describe('4-Tier Model-Weighted Metering (Config, Conservation, Standalone & Store Outbox E2E)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!().catch(() => {})
  })

  it('parses USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON & OVERRIDES_JSON with neutral default and strict fail-closed validation', () => {
    // 1. Unset env -> neutral undefined (ZERO hardcoded commercial discounts!)
    const neutral = loadContainerDefinition({ CONTAINER_RECIPE: 'bid-delivery-v1' })
    expect(neutral.pricingPolicy?.usageQuota?.modelTierWeightsBps).toBeUndefined()
    expect(neutral.pricingPolicy?.usageQuota?.modelTierOverrides).toBeUndefined()

    // 2. Valid env overrides
    const configured = loadContainerDefinition({
      CONTAINER_RECIPE: 'bid-delivery-v1',
      USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: WEIGHTS_4_TIER,
      USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON: JSON.stringify({ 'internal-fast-v1': 'flash' }),
    })
    expect(configured.pricingPolicy?.usageQuota?.modelTierWeightsBps).toEqual({
      flash: 3000,
      standard: 6000,
      pro: 10000,
      ultra: 25000,
    })
    expect(configured.pricingPolicy?.usageQuota?.modelTierOverrides).toEqual({
      'internal-fast-v1': 'flash',
    })

    // 3. Fail-closed on malformed JSON, non-object, unknown tier, out-of-range bps, float bps, invalid override
    const badWeightInputs = [
      '{not-json',
      '[]',
      '"flash"',
      JSON.stringify({ flash: 99 }),
      JSON.stringify({ ultra: 100_001 }),
      JSON.stringify({ standard: 6000.5 }),
      JSON.stringify({ flsh: 3000 }),
    ]
    for (const bad of badWeightInputs) {
      expect(() =>
        loadContainerDefinition({
          CONTAINER_RECIPE: 'bid-delivery-v1',
          USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: bad,
        }),
      ).toThrow(/USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON/i)
    }

    const badOverrideInputs = [
      '{not-json',
      '[]',
      JSON.stringify({ 'my-model': 'mega' }),
      JSON.stringify({ '   ': 'flash' }),
    ]
    for (const bad of badOverrideInputs) {
      expect(() =>
        loadContainerDefinition({
          CONTAINER_RECIPE: 'bid-delivery-v1',
          USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON: bad,
        }),
      ).toThrow(/USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON/i)
    }
  })

  it('guarantees zero rounding drift across odd per-step tokens and protected/gated merges', () => {
    const policy = UsageQuotaPolicySchema.parse({
      enabled: true,
      includedTokensPerProject: 0,
      cacheReadWeightBps: 1000,
      outputWeightBps: 15_000,
      modelTierWeightsBps: { flash: 3333, standard: 6667, pro: 10_000, ultra: 25_001 },
    })
    const rootByTier: ModelTierBreakdownMap = {}
    const subByTier: ModelTierBreakdownMap = {}

    for (const [model, inTok, cacheTok, outTok] of [
      ['Gemini Neon (High)', 1337, 7, 251],
      ['Gemini Helium (High)', 999, 13, 41],
    ] as const) {
      accumulateTierUsage(
        rootByTier,
        { model, inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok },
        policy,
      )
    }
    for (const [model, inTok, cacheTok, outTok] of [
      ['Gemini Hydrogen (High)', 2777, 19, 313],
      ['Gemini Helium (High)', 4111, 23, 127],
      ['Claude Opus 5.5 (High)', 733, 5, 89],
    ] as const) {
      accumulateTierUsage(
        subByTier,
        { model, inputTokens: inTok, cacheReadTokens: cacheTok, outputTokens: outTok },
        policy,
      )
    }

    const rootTotal = sumTierBillableTokens(rootByTier)
    const subTotal = sumTierBillableTokens(subByTier)
    expect(rootTotal).toBe(
      (rootByTier.pro?.billableTokens ?? 0) + (rootByTier.flash?.billableTokens ?? 0),
    )
    expect(subTotal).toBe(
      (subByTier.standard?.billableTokens ?? 0) +
        (subByTier.flash?.billableTokens ?? 0) +
        (subByTier.ultra?.billableTokens ?? 0),
    )
    const merged = mergeTierBreakdowns(rootByTier, subByTier)
    expect(sumTierBillableTokens(merged)).toBe(rootTotal + subTotal)
  })

  it(
    'bills mixed-model single turn in standalone mode so 2x-token Helium Teamwork bills LESS than flagship Neon, enforces protected floor, handles fallback non-step path, and stays neutral 1.0x when env unset',
    { timeout: 35_000 },
    async () => {
      // ---- Part A: Configured 4-Tier Weights ----
      const db1 = await createTestDb()
      cleanups.push(() => db1.close())
      const dir1 = await mkdtemp(path.join(os.tmpdir(), 'ar-mt-standalone-'))
      cleanups.push(() => rm(dir1, { recursive: true, force: true }))
      const rt = await startContainerRuntime(
        makeBaseEnv(db1.databaseUrl, dir1, {
          USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: WEIGHTS_4_TIER,
          USAGE_QUOTA_MODEL_TIER_OVERRIDES_JSON: JSON.stringify({ 'internal-fast-v1': 'flash' }),
          STORE_BILLING_TIER_METERS_ENABLED: 'true',
        }),
      )
      cleanups.push(() => rt.close())

      // Fund wallet with 1,250 credits (1,000 protected floor + 250 worker-spendable)
      await rt.store.grantCredits({
        subject: 'usr_mt_1',
        amountCredits: 1250,
        reason: 'test fund',
        idempotencyKey: 'mt_fund_1',
      })
      const { project: proj } = await rt.store.createProject('usr_mt_1', {
        title: 'Mixed Model Turn',
        workflowMode: 'direct',
      })

      // Single mixed-model turn:
      // - Root Neon (pro, 1.0x): 10,000 raw -> 10,000 billable (protected)
      // - Teamwork Subagent 1 Hydrogen (standard, 0.6x): 20,000 raw -> 12,000 billable (gated)
      // - Teamwork Subagent 2 Helium (flash, 0.3x): 20,000 raw -> 6,000 billable (gated — 2x raw tokens, LESS than Neon's 10,000!)
      // - Teamwork Subagent 3 Opus (ultra, 2.5x): 4,000 raw -> 10,000 billable (gated)
      // Total billable = 10,000 + (12,000 + 6,000 + 10,000) = 38,000 (vs 54,000 raw) -> 4 units = 400 credits total due
      const res = await rt.store.reportProjectUsage(proj.id, 'watch-mt', {
        idempotencyKey: 'mt_turn_1',
        lane: 'frontdesk',
        turnCount: 1,
        metadata: { collaborationMode: 'teamwork' },
        conversationSteps: [
          {
            conversationId: 'conv_root_neon',
            model: 'Gemini Neon (High)',
            isSubagent: false,
            steps: [{ stepIndex: 0, inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'conv_sub_hydro',
            parentConversationId: 'conv_root_neon',
            typeName: 'teamwork',
            model: 'Gemini Hydrogen (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'conv_sub_helium',
            parentConversationId: 'conv_root_neon',
            typeName: 'teamwork',
            model: 'Gemini Helium (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'conv_sub_opus',
            parentConversationId: 'conv_root_neon',
            typeName: 'teamwork',
            model: 'Claude Opus 5.5 (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 4_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
        ],
      })

      expect(res.deltaBillableTokens).toBe(38_000)
      expect(res.usageSummary.frontdeskBillableTokens).toBe(10_000)
      expect(res.usageSummary.workerBillableTokens).toBe(28_000)
      expect(res.usageSummary.billableTokens).toBe(38_000)

      // Prove cheap Helium Teamwork (20k raw = 6k billable) bills strictly LESS than Neon (10k raw = 10k billable)!
      const repRow = (
        await rt.store.pool.query(
          `SELECT billable_tokens, by_model, objective_meters FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = 'mt_turn_1'`,
          [proj.id],
        )
      ).rows[0]!
      expect(Number(repRow.billable_tokens)).toBe(38_000)
      const byModel = repRow.by_model as Record<string, { billableTokens: number }>
      expect(byModel['Gemini Helium (High)']!.billableTokens).toBe(6_000)
      expect(byModel['Gemini Neon (High)']!.billableTokens).toBe(10_000)
      expect(byModel['Gemini Helium (High)']!.billableTokens).toBeLessThan(
        byModel['Gemini Neon (High)']!.billableTokens,
      )
      expect(byModel['Gemini Hydrogen (High)']!.billableTokens).toBe(12_000)
      expect(byModel['Claude Opus 5.5 (High)']!.billableTokens).toBe(10_000)

      // Protected floor conservation: total due = 400 -> protectedDue = floor(400*10000/38000) = 105, gatedDue = 295.
      // Wallet starts at 1250 -> protected takes 105 (bal 1145) -> gated spendable above 1000 floor = 145 ->
      // gated takes 145 (bal stays at EXACT 1000 protected floor!), remaining 150 isolated in worker_arrears_credits!
      const balAfter = Number(
        (await rt.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_mt_1'`)).rows[0]!
          .balance_credits,
      )
      expect(balAfter).toBe(1000)
      expect(res.usageSummary.workerArrearsCredits).toBe(150)

      // Objective meters contain all 4 canonical `ag_tokens_*` observations
      const meters = repRow.objective_meters as Array<{
        meterKey: string
        quantity: number
        breakdown: Record<string, unknown>
      }>
      expect(meters.map((m) => m.meterKey)).toEqual([
        'ag_tokens_flash',
        'ag_tokens_standard',
        'ag_tokens_pro',
        'ag_tokens_ultra',
      ])
      expect(meters.find((m) => m.meterKey === 'ag_tokens_flash')).toMatchObject({
        quantity: 20_000,
        breakdown: {
          inputTokens: 20_000,
          billableTokens: 6_000,
          modelTier: 'flash',
          collaborationMode: 'teamwork',
          model: 'Gemini Helium (High)',
          models: ['Gemini Helium (High)'],
        },
      })

      // Fallback non-step path (no steps/conversationSteps) applies tier weights & custom override!
      const fbRes = await rt.store.reportProjectUsage(proj.id, 'watch-mt', {
        idempotencyKey: 'mt_fallback_custom',
        lane: 'frontdesk',
        model: 'internal-fast-v1',
        inputTokens: 20_000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      })
      expect(fbRes.deltaBillableTokens).toBe(6_000)
      const fbMeters = (
        await rt.store.pool.query(
          `SELECT objective_meters FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = 'mt_fallback_custom'`,
          [proj.id],
        )
      ).rows[0]!.objective_meters as Array<{ meterKey: string; breakdown: Record<string, unknown> }>
      expect(fbMeters).toEqual([
        expect.objectContaining({
          meterKey: 'ag_tokens_flash',
          quantity: 20_000,
          breakdown: expect.objectContaining({
            billableTokens: 6_000,
            modelTier: 'flash',
            model: 'internal-fast-v1',
          }),
        }),
      ])

      // ---- Part B: Neutral 1.0x default when USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON is unset ----
      const db2 = await createTestDb()
      cleanups.push(() => db2.close())
      const dir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-mt-neutral-'))
      cleanups.push(() => rm(dir2, { recursive: true, force: true }))
      const rtNeutral = await startContainerRuntime(makeBaseEnv(db2.databaseUrl, dir2))
      cleanups.push(() => rtNeutral.close())

      await rtNeutral.store.grantCredits({
        subject: 'usr_mt_neutral',
        amountCredits: 3000,
        reason: 'fund',
        idempotencyKey: 'mt_neut_fund',
      })
      const { project: projN } = await rtNeutral.store.createProject('usr_mt_neutral', {
        title: 'Neutral 1x Project',
        workflowMode: 'direct',
      })
      const neutRes = await rtNeutral.store.reportProjectUsage(projN.id, 'watch-mt', {
        idempotencyKey: 'mt_neut_1',
        lane: 'frontdesk',
        turnCount: 1,
        conversationSteps: [
          {
            conversationId: 'n_root',
            model: 'Gemini Neon (High)',
            isSubagent: false,
            steps: [{ stepIndex: 0, inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'n_sub_flash',
            parentConversationId: 'n_root',
            model: 'Gemini Helium (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'n_sub_ultra',
            parentConversationId: 'n_root',
            model: 'Claude Opus 5.5 (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 4_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
        ],
      })
      // Exact 1.0x across ALL tiers (10k + 20k + 4k = 34k)
      expect(neutRes.deltaBillableTokens).toBe(34_000)
      expect(neutRes.usageSummary.frontdeskBillableTokens).toBe(10_000)
      expect(neutRes.usageSummary.workerBillableTokens).toBe(24_000)
    },
  )

  it(
    'emits exact split per-tier Store outbox ag_tokens_* observations on platform_shared and hybrid without cross-leg bleed',
    { timeout: 35_000 },
    async () => {
      const stub = await startTieredStubStore()
      cleanups.push(() => stub.close())

      // ---- 1. platform_shared ----
      const dbPlat = await createTestDb()
      cleanups.push(() => dbPlat.close())
      const dirPlat = await mkdtemp(path.join(os.tmpdir(), 'ar-mt-plat-'))
      cleanups.push(() => rm(dirPlat, { recursive: true, force: true }))
      stub.accounts.set('acc_usr_mt_plat', { walletPoints: 5000 })

      const rtPlat = await startContainerRuntime(
        makeBaseEnv(dbPlat.databaseUrl, dirPlat, {
          BILLING_AUTHORITY_MODE: 'platform_shared',
          STORE_BILLING_BASE_URL: stub.baseUrl,
          STORE_BILLING_APP_ID: stub.appId,
          STORE_BILLING_APP_SECRET: stub.appSecret,
          USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: WEIGHTS_4_TIER,
          STORE_BILLING_TIER_METERS_ENABLED: 'true',
        }),
      )
      cleanups.push(() => rtPlat.close())

      const { project: projPlat } = await rtPlat.store.createProject('usr_mt_plat', {
        title: 'Platform Shared Tiered',
        workflowMode: 'direct',
      })
      const platRes = await rtPlat.store.reportProjectUsage(projPlat.id, 'watch-mt', {
        idempotencyKey: 'plat_mixed_1',
        lane: 'frontdesk',
        turnCount: 1,
        metadata: { collaborationMode: 'teamwork' },
        conversationSteps: [
          {
            conversationId: 'p_root',
            model: 'Gemini Neon (High)',
            isSubagent: false,
            steps: [{ stepIndex: 0, inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'p_sub_h',
            parentConversationId: 'p_root',
            model: 'Gemini Hydrogen (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'p_sub_f',
            parentConversationId: 'p_root',
            model: 'Gemini Helium (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'p_sub_u',
            parentConversationId: 'p_root',
            model: 'Claude Opus 5.5 (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 4_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
        ],
      })

      expect(stub.debitCalls).toHaveLength(2)
      const [protCall, gatedCall] = stub.debitCalls
      // Protected leg: ONLY root Neon (ag_tokens_pro)
      expect(protCall).toMatchObject({
        idempotencyKey: `usage:${projPlat.id}:plat_mixed_1:protected`,
        lane: 'frontdesk',
        allowProtectedFloorDraw: true,
      })
      expect(protCall!.meters).toEqual([
        {
          meterKey: 'ag_tokens_pro',
          quantity: 10_000,
          breakdown: {
            inputTokens: 10_000,
            cacheReadTokens: 0,
            outputTokens: 0,
            billableTokens: 10_000,
            modelTier: 'pro',
            lane: 'frontdesk',
            collaborationMode: 'teamwork',
            model: 'Gemini Neon (High)',
            models: ['Gemini Neon (High)'],
          },
        },
      ])

      // Gated leg: exact 3 subagent tiers in canonical order (flash, standard, ultra), ZERO root bleed!
      expect(gatedCall).toMatchObject({
        idempotencyKey: `usage:${projPlat.id}:plat_mixed_1:gated`,
        lane: 'worker',
        allowProtectedFloorDraw: false,
      })
      expect(gatedCall!.meters.map((m) => m.meterKey)).toEqual([
        'ag_tokens_flash',
        'ag_tokens_standard',
        'ag_tokens_ultra',
      ])
      expect(gatedCall!.meters[0]).toMatchObject({
        meterKey: 'ag_tokens_flash',
        quantity: 20_000,
        breakdown: {
          inputTokens: 20_000,
          billableTokens: 6_000,
          modelTier: 'flash',
          lane: 'worker',
          model: 'Gemini Helium (High)',
        },
      })
      expect(gatedCall!.meters[1]).toMatchObject({
        meterKey: 'ag_tokens_standard',
        quantity: 20_000,
        breakdown: {
          inputTokens: 20_000,
          billableTokens: 12_000,
          modelTier: 'standard',
          lane: 'worker',
          model: 'Gemini Hydrogen (High)',
        },
      })
      expect(gatedCall!.meters[2]).toMatchObject({
        meterKey: 'ag_tokens_ultra',
        quantity: 4_000,
        breakdown: {
          inputTokens: 4_000,
          billableTokens: 10_000,
          modelTier: 'ultra',
          lane: 'worker',
          model: 'Claude Opus 5.5 (High)',
        },
      })
      // Store priced by tier tariffs: pro(100) + flash(60) + standard(120) + ultra(100) = 380 points!
      expect(platRes.chargedCredits).toBe(380)
      expect(stub.accounts.get('acc_usr_mt_plat')!.walletPoints).toBe(4620)

      // ---- 2. hybrid ----
      stub.debitCalls.length = 0
      const dbHyb = await createTestDb()
      cleanups.push(() => dbHyb.close())
      const dirHyb = await mkdtemp(path.join(os.tmpdir(), 'ar-mt-hyb-'))
      cleanups.push(() => rm(dirHyb, { recursive: true, force: true }))
      stub.accounts.set('acc_hyb_mt', { walletPoints: 2000 })

      const rtHyb = await startContainerRuntime(
        makeBaseEnv(dbHyb.databaseUrl, dirHyb, {
          BILLING_AUTHORITY_MODE: 'hybrid',
          STORE_BILLING_BASE_URL: stub.baseUrl,
          STORE_BILLING_APP_ID: stub.appId,
          STORE_BILLING_APP_SECRET: stub.appSecret,
          USAGE_QUOTA_MODEL_TIER_WEIGHTS_JSON: WEIGHTS_4_TIER,
          STORE_BILLING_TIER_METERS_ENABLED: 'true',
        }),
      )
      cleanups.push(() => rtHyb.close())

      const hybAcct = await rtHyb.store.ensurePersonalBillingAccount('usr_mt_hyb', 'Hybrid Tier User')
      await rtHyb.store.pool.query(
        `UPDATE billing_accounts SET store_account_id = 'acc_hyb_mt', auto_platform_overflow = TRUE WHERE id = $1`,
        [hybAcct.id],
      )
      // Local wallet has 100 pts (covers local portion, remainder overflows to Store!)
      await rtHyb.store.grantCredits({
        subject: 'usr_mt_hyb',
        amountCredits: 100,
        reason: 'local partial',
        idempotencyKey: 'hyb_mt_fund',
      })
      const { project: projHyb } = await rtHyb.store.createProject('usr_mt_hyb', {
        title: 'Hybrid Tiered Overflow',
        workflowMode: 'direct',
      })
      // Worker turn with Hydrogen (20k*0.6=12k) + Helium (20k*0.3=6k) = 18,000 billable -> 200 credits due!
      // Local wallet = 100 + Store = 2000 -> combined 2100, floor 1000 -> local covers 100, overflows 100 to Store!
      await rtHyb.store.reportProjectUsage(projHyb.id, 'watch-mt', {
        idempotencyKey: 'hyb_mixed_1',
        lane: 'worker',
        turnCount: 1,
        conversationSteps: [
          {
            conversationId: 'h_sub_1',
            model: 'Gemini Hydrogen (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
          {
            conversationId: 'h_sub_2',
            model: 'Gemini Helium (High)',
            isSubagent: true,
            steps: [{ stepIndex: 0, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }],
          },
        ],
      })

      expect(stub.debitCalls).toHaveLength(1)
      expect(stub.debitCalls[0]).toMatchObject({
        idempotencyKey: `usage:${projHyb.id}:hyb_mixed_1`,
        lane: 'worker',
        allowProtectedFloorDraw: false,
        localCoveredPoints: 100,
      })
      expect(stub.debitCalls[0]!.meters.map((m) => m.meterKey)).toEqual([
        'ag_tokens_flash',
        'ag_tokens_standard',
      ])
      // Store tiered gross = flash(60) + standard(120) = 180; localCovered = 100 -> Store charges 80!
      expect(stub.accounts.get('acc_hyb_mt')!.walletPoints).toBe(1920)
    },
  )
})
