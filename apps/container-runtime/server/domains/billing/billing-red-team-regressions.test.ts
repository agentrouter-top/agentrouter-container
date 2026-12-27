// Comprehensive Red-Team Regression Suite for Combined Batch Audits `#850` & `#851`:
// Covers P0-4, P0-5, P0-6, P0-7, P0-8, P0-9, P1-1, P1-2, P1-3, P1-4, P1-7, P1-8, `#851 P0/P1`, and `#855 order.fulfilled.v1`.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_POLICY,
  RuntimeEntitlementsSummarySchema,
  evaluateLaneQuota,
  type BillingQuotaPool,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../../index.ts'
import { signWebhookPayload } from '../../signals.ts'
import {
  computeWechatBotFingerprint,
  computeWechatChannelFingerprints,
} from '../external-ingest/channel-authority.ts'
import {
  HybridBillingAuthority,
} from './billing-authority.ts'
import {
  type StoreBillingSnapshotResponse,
  type StoreUsageDebitRequest,
  type StoreUsageDebitResponse,
} from './platform-store-client.ts'
import {
  claimTrialGrant,
} from './trial-grants-repo.ts'

async function createTestDatabase() {
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, port: 0, host: '127.0.0.1' })
  await server.start()
  const raw = server.getServerConn()
  return {
    databaseUrl: raw.startsWith('postgres://') || raw.startsWith('postgresql://') ? raw : `postgres://postgres:postgres@${raw}/postgres`,
    close: async () => { await server.stop(); await db.close() },
  }
}

interface StubAccount {
  walletBalancePoints: number
  pools: BillingQuotaPool[]
  activePlan: StoreBillingSnapshotResponse['activePlan']
}

async function startStubStore() {
  const appId = 'bid-delivery-v1'
  const appSecret = 'stsec_redteam_reg_secret_001'
  const accounts = new Map<string, StubAccount>()
  const snapshotCalls: string[] = []
  const debitCalls: StoreUsageDebitRequest[] = []
  let failSnapshotStatus: number | null = null
  let nextReceipt = 1

  const buildSnap = (account: string): StoreBillingSnapshotResponse => {
    const acc = accounts.get(account) ?? { walletBalancePoints: 0, pools: [], activePlan: null }
    return {
      schemaVersion: '2.0',
      appId,
      account,
      accountOpened: accounts.has(account),
      accountStatus: accounts.has(account) ? 'ok' : 'not_opened',
      currency: 'CNY',
      pointsPerYuan: 100,
      quotaUnitsPerPoint: 5000,
      wallet: { balancePoints: acc.walletBalancePoints, exactBalancePoints: acc.walletBalancePoints, quotaUnits: acc.walletBalancePoints * 5000 },
      pools: acc.pools.map((p) => ({ ...p })),
      activePlan: acc.activePlan,
      dailyAppBurn: { dayKey: '2026-12-27', timezone: 'Asia/Shanghai', chargedPoints: 0, universalPlanPoints: 0 },
      fetchedAt: new Date().toISOString(),
    }
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c))
    const raw = Buffer.concat(chunks).toString('utf8')
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify(body))
    }
    const snapMatch = url.pathname.match(/^\/api\/agentrouter\/v1\/metered-apps\/([^/]+)\/accounts\/([^/]+)\/snapshot$/)
    if (req.method === 'GET' && snapMatch) {
      const account = decodeURIComponent(snapMatch[2]!)
      snapshotCalls.push(account)
      if (failSnapshotStatus !== null) return send(failSnapshotStatus, { error: 'STORE_DOWN', retryable: true })
      return send(200, buildSnap(account))
    }
    if (req.method === 'POST' && url.pathname === `/api/agentrouter/v1/metered-apps/${appId}/usage/debit`) {
      const body = JSON.parse(raw) as StoreUsageDebitRequest
      debitCalls.push(body)
      const acc = accounts.get(body.account) ?? { walletBalancePoints: 0, pools: [], activePlan: null }
      accounts.set(body.account, acc)
      let gross = 0
      for (const m of body.meters) {
        if (m.meterKey === 'worker_arrears_settlement') {
          gross += Math.max(0, Math.floor(Number(m.quantity)))
        } else {
          const bill = Number((m.breakdown as Record<string, unknown> | undefined)?.billableTokens ?? m.quantity)
          gross += Math.ceil(bill / 10_000) * 100
        }
      }
      const localCov = Math.min(gross, Math.max(0, Number(body.localCoveredPoints ?? 0)))
      let rem = gross - localCov
      let charged = 0
      for (const p of acc.pools) {
        if (rem <= 0 || p.remainingAmount <= 0) continue
        const take = Math.min(rem, p.remainingAmount)
        p.usedAmount += take
        p.remainingAmount -= take
        charged += take
        rem -= take
      }
      if (rem > 0) {
        const floor = body.allowProtectedFloorDraw ? 0 : Math.max(0, Number(body.protectedFloorPoints ?? 0))
        const spendable = Math.max(0, acc.walletBalancePoints - floor)
        const take = Math.min(rem, spendable)
        acc.walletBalancePoints -= take
        charged += take
        rem -= take
      }
      const arrears = !body.allowProtectedFloorDraw ? rem : 0
      const resp: StoreUsageDebitResponse = {
        receiptId: `rcpt_rt_${nextReceipt++}`,
        appId,
        idempotencyKey: body.idempotencyKey,
        account: body.account,
        projectId: body.projectId,
        lane: body.lane,
        deduplicated: false,
        status: 'settled',
        grossPoints: gross,
        localCoveredPoints: localCov,
        chargedPoints: charged,
        unsettledWorkerArrearsPoints: arrears,
        softSpillTriggered: false,
        meterCharges: [],
        breakdown: [],
        snapshot: buildSnap(body.account),
        settledAt: new Date().toISOString(),
      }
      return send(200, resp)
    }
    send(404, { error: 'NOT_FOUND' })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const addr = server.address()
  const port = typeof addr === 'object' && addr ? addr.port : 0
  return {
    appId,
    appSecret,
    baseUrl: `http://127.0.0.1:${port}`,
    accounts,
    snapshotCalls,
    debitCalls,
    setFailSnapshotStatus(code: number | null) { failSnapshotStatus = code },
    close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
  }
}

const makeEnv = (dbUrl: string, storageDir: string, extra: Record<string, string> = {}) => ({
  HOST: '127.0.0.1',
  PORT: '0',
  DATABASE_URL: dbUrl,
  STORAGE_DIR: storageDir,
  PG_POOL_MAX: '1',
  CONTAINER_RECIPE: 'bid-delivery-v1',
  BILLING_MODE: 'payg',
  BRIDGE_TOKEN: 'brg_rt_test',
  ADMIN_TOKEN: 'adm_rt_test',
  AUTH_MODE: 'dev_header',
  SESSION_SECRET: 'sess_rt_test_secret_0001',
  STARTER_GRANT_CREDITS: '0',
  AUTO_GRANT_STARTER_CREDITS: 'false',
  ALLOW_DEV_SELF_TOPUP: 'true',
  ALLOW_DEV_SIMULATED_PAYMENT: 'true',
  USAGE_QUOTA_ENABLED: 'true',
  USAGE_QUOTA_INCLUDED_TOKENS: '0',
  USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
  USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
  USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
  USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
  FRONTDESK_RESERVE_CREDITS: '1000',
  ...extra,
})

describe('Batch Red-Team Regressions (#850 & #851)', () => {
  const cleanups: Array<() => Promise<void> | void> = []
  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('seals P0-4 (standalone points pool debit + workerPoolCap), P0-7 (lease stampede), P1-7 (frozen trial + paid topup), and #851 P0/P1 defaults & zero-jargon', { timeout: 25_000 }, async () => {
    // #851 P0: prompt_only_no_respawn default everywhere
    expect(DEFAULT_LANE_QUOTA_POLICY.reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')
    expect(RuntimeEntitlementsSummarySchema.parse({ planId: null, planName: null }).reserveEffortApplyStrategy).toBe('prompt_only_no_respawn')

    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const dir = mkdtempSync(join(tmpdir(), 'ar-red-p04-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const rt = await startContainerRuntime(makeEnv(db.databaseUrl, dir))
    cleanups.push(() => rt.close())

    // #851 P1: zero-jargon entitlement definition (ZERO 通道)
    const wechatDef = rt.store.getEntitlementDefinitions().find((d) => d.key === 'wechatChannelsLimit')
    expect(wechatDef?.label).toBe('微信助手渠道数')
    expect(wechatDef?.label).not.toContain('通道')
    expect(wechatDef?.description).not.toContain('通道')

    // P0-4 + #871 P0 (A): Standalone points pool (500 total, 300 worker cap, ZERO cash wallet!) MUST show available & allow >16KB writes before cap!
    const claimed = await rt.store.claimTrialGrant({ ownerSubject: 'usr_p04', poolPoints: 500, workerPoolCapPoints: 300 })
    expect(claimed.granted).toBe(true)
    const { project } = await rt.store.createProject('usr_p04', { title: 'Points Pool Proj', workflowMode: 'direct' })
    const summaryBefore = await rt.store.getBillingSummary('usr_p04')
    expect(summaryBefore.workerQuotaState).toBe('available')
    const bridgeBefore = (await rt.store.listProjectsForBridge(null)).find((p) => p.id === project.id)!
    expect(bridgeBefore.usageSummary?.blocked).toBe(false)
    expect(bridgeBefore.usageSummary?.laneQuota?.workerQuotaState).toBe('available')
    const okWriteBeforeCap = await rt.store.writeCloudSpaceTextFile(project.id, 'agent-fd', { area: 'deliverables', path: 'ok-before-cap.md', content: 'B'.repeat(20_000) }, undefined, 'frontdesk')
    expect(okWriteBeforeCap.file.bytes).toBe(20_000)

    await rt.store.reportProjectUsage(project.id, 'w1', { idempotencyKey: 't1', lane: 'worker', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    const repCap = await rt.store.reportProjectUsage(project.id, 'w1', { idempotencyKey: 't2', lane: 'worker', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    const subAfter = (await rt.store.pool.query(`SELECT pool_points_used, worker_pool_used_points, monthly_tokens_used FROM billing_subscriptions WHERE id = $1`, [claimed.subscription!.id])).rows[0]!
    expect(Number(subAfter.pool_points_used)).toBe(300)
    expect(Number(subAfter.worker_pool_used_points)).toBe(300)
    expect(Number(subAfter.monthly_tokens_used)).toBe(0)
    // #871 P0 (B): Capped standalone points pool MUST transition to reserve_only AND enforce 16KB bulk-write guard!
    expect(repCap.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')
    await expect(
      rt.store.writeCloudSpaceTextFile(project.id, 'agent-fd', { area: 'deliverables', path: 'blocked-after-cap.md', content: 'C'.repeat(20_000) }, undefined, 'frontdesk'),
    ).rejects.toMatchObject({ status: 402, code: 'frontdesk_reserve_bulk_write_guard' })

    // Worker cap hit -> next worker lease MUST be denied while Frontdesk draws remaining 200 pts!
    const cappedLease = await rt.store.acquireWorkerDispatchLease(project.id, { dispatchId: 'd_cap', lane: 'worker' })
    expect(cappedLease.admitted).toBe(false)
    expect(cappedLease.reason).toBe('worker_pool_cap_reached')

    await rt.store.reportProjectUsage(project.id, 'fd1', { idempotencyKey: 't3', lane: 'frontdesk', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    const repExhausted = await rt.store.reportProjectUsage(project.id, 'fd1', { idempotencyKey: 't4', lane: 'frontdesk', inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    const subFd = (await rt.store.pool.query(`SELECT pool_points_used, worker_pool_used_points FROM billing_subscriptions WHERE id = $1`, [claimed.subscription!.id])).rows[0]!
    expect(Number(subFd.pool_points_used)).toBe(500)
    expect(Number(subFd.worker_pool_used_points)).toBe(300)
    expect(repExhausted.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
    expect(repExhausted.usageSummary.laneQuota?.workerQuotaState).toBe('exhausted')

    // P0-7: worker_dispatch_leases stampede guard on allowed_quota_pool (1 pt remaining -> 1st admitted, 2nd DENIED!)
    const claimStampede = await rt.store.claimTrialGrant({ ownerSubject: 'usr_stampede', poolPoints: 1, workerPoolCapPoints: 1 })
    expect(claimStampede.granted).toBe(true)
    const { project: projSt } = await rt.store.createProject('usr_stampede', { title: 'Stampede Proj', workflowMode: 'direct' })
    const w1 = await rt.store.acquireWorkerDispatchLease(projSt.id, { dispatchId: 'st_1', lane: 'worker', estimatedCredits: 200 })
    const w2 = await rt.store.acquireWorkerDispatchLease(projSt.id, { dispatchId: 'st_2', lane: 'worker', estimatedCredits: 200 })
    expect(w1.admitted).toBe(true)
    expect(w2.admitted).toBe(false)

    // P1-7: Frozen alt trial + ¥11 paid top-up: evaluateLaneQuota returns allowed_wallet directly (never allowed_monthly_pass),
    // and real paid top-up cancels frozen unpaid trial so workers charge the paid wallet instead of leaking free tokens!
    const frozenDec = evaluateLaneQuota({
      payerType: 'personal', totalBalanceCredits: 1100, overageMode: 'metered_overage', minCreditsToContinue: 100,
      projectQuotaBlocked: false, projectQuotaStatus: 'normal', monthlyPassTokensTotal: 100_000, monthlyPassTokensUsed: 0,
      effectiveIncludedTokens: 0, nonPassBillableTokens: 0, hardCapTokens: null, billableTokens: 0,
      memberMonthlyTokenLimit: null, memberMonthlyTokensUsed: 0,
      pools: [{ poolId: 'p_frz', planKind: 'trial_welcome', unit: 'points', totalAmount: 500, usedAmount: 0, remainingAmount: 500, workerFrozenReason: 'alt_account_fingerprint_collision' }],
    }, 'worker', DEFAULT_LANE_QUOTA_POLICY)
    expect(frozenDec.allowed).toBe(true)
    expect(frozenDec.reason).toBe('allowed_wallet')

    await rt.store.claimTrialGrant({ ownerSubject: 'usr_orig_wx', ilinkBotFingerprint: 'fp_wx_p17' })
    const altClaim = await rt.store.claimTrialGrant({ ownerSubject: 'usr_alt_wx', poolPoints: 500, workerPoolCapPoints: 300 })
    expect(altClaim.granted).toBe(true)
    const col = await rt.store.recordWechatFingerprintBind({ ownerSubject: 'usr_alt_wx', ilinkBotFingerprint: 'FP_WX_P17' })
    expect(col.collisionDetected).toBe(true)
    // Real non-simulated top-up cancels frozen unpaid trial
    await rt.store.topUpCredits('usr_alt_wx', { amountCredits: 1100, reason: 'Paid topup', idempotencyKey: 'real_topup_alt_1' })
    const altSub = (await rt.store.pool.query(`SELECT status, worker_frozen_reason FROM billing_subscriptions WHERE id = $1`, [altClaim.subscription!.id])).rows[0]!
    expect(altSub.status).toBe('cancelled')
    expect(altSub.worker_frozen_reason).toBeNull()
    // Cannot re-claim trial after flagging
    const reClaim = await rt.store.claimTrialGrant({ ownerSubject: 'usr_alt_wx' })
    expect(reClaim.granted).toBe(false)
  })

  it('seals P0-9 (trial anti-farming: route stripping, 1-trial cap across kinds, dual bot+user case-normalized fingerprints, concurrent race) & P1-1 (converted guest eligibility)', { timeout: 25_000 }, async () => {
    // Case + whitespace normalization & dual bot + user fingerprints
    expect(computeWechatBotFingerprint(' Bot_ABC ', null)).toBe(computeWechatBotFingerprint('bot_abc', null))
    const dualFp = computeWechatChannelFingerprints('BOT_1', ' User_XYZ ')
    expect(dualFp.botFingerprint).toBeTruthy()
    expect(dualFp.userFingerprint).toBeTruthy()
    expect(dualFp.all.length).toBe(2)

    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const dir = mkdtempSync(join(tmpdir(), 'ar-red-p09-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }))
    const rt = await startContainerRuntime(makeEnv(db.databaseUrl, dir))
    cleanups.push(() => rt.close())

    // Route strips caller-supplied referral_trial & spoofed ilinkBotFingerprint -> 2nd claim blocked (409)!
    const r1 = await fetch(`${rt.baseUrl}/api/container/v1/billing/trial/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_farm_1' },
      body: JSON.stringify({ claimKind: 'referral_trial', ilinkBotFingerprint: 'spoofed_fp' }),
    })
    expect(r1.status).toBe(201)
    const r2 = await fetch(`${rt.baseUrl}/api/container/v1/billing/trial/claim`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_farm_1' },
      body: JSON.stringify({ claimKind: 'trial_welcome' }),
    })
    expect(r2.status).toBe(409)
    // Direct referral_trial claim after trial_welcome also blocked by 1-trial cap across kinds!
    const refBlocked = await rt.store.claimTrialGrant({ ownerSubject: 'usr_farm_1', claimKind: 'referral_trial' })
    expect(refBlocked.granted).toBe(false)
    expect(refBlocked.reason).toBe('already_claimed_owner_subject')

    // Dual bot+user fingerprint collision: alt account uses DIFFERENT botId but SAME userId (uppercase!) -> frozen!
    await rt.store.claimTrialGrant({ ownerSubject: 'usr_u1', poolPoints: 500, workerPoolCapPoints: 300 })
    await rt.store.recordWechatFingerprintBind({ ownerSubject: 'usr_u1', ilinkBotFingerprint: dualFp.botFingerprint, ilinkUserFingerprint: dualFp.userFingerprint })
    await rt.store.claimTrialGrant({ ownerSubject: 'usr_u2', poolPoints: 500, workerPoolCapPoints: 300 })
    const altDual = computeWechatChannelFingerprints('BOT_ALT_DIFFERENT', 'user_xyz')
    const colDual = await rt.store.recordWechatFingerprintBind({ ownerSubject: 'usr_u2', ilinkBotFingerprint: altDual.botFingerprint, ilinkUserFingerprint: altDual.userFingerprint })
    expect(colDual.collisionDetected).toBe(true)
    expect(colDual.frozenSubscriptionIds.length).toBe(1)

    // Concurrent race simulation: force the pre-INSERT collision SELECT to return empty (simulating two parallel PG transactions
    // reading before either commits!) so INSERT ... ON CONFLICT DO NOTHING genuinely returns 0 rows -> re-query aborts & rolls back!
    const winner = await claimTrialGrant(rt.store.pool, { appId: 'bid-delivery-v1', ownerSubject: 'usr_race_a', ilinkBotFingerprint: 'shared_race_fp' })
    expect(winner.granted).toBe(true)
    const origConnect = rt.store.pool.connect.bind(rt.store.pool)
    let hidFirstSelect = false
    let loser: Awaited<ReturnType<typeof claimTrialGrant>>
    rt.store.pool.connect = (async () => {
      const client = await origConnect()
      const origQuery = client.query.bind(client)
      const origRelease = client.release.bind(client)
      client.query = ((sql: unknown, params?: unknown) => {
        if (typeof sql === 'string' && !hidFirstSelect && sql.includes('fingerprint_hash = ANY(')) {
          hidFirstSelect = true
          return Promise.resolve({ rows: [], rowCount: 0 })
        }
        return origQuery(sql as string, params as unknown[])
      }) as typeof client.query
      client.release = ((err?: Error | boolean) => {
        client.query = origQuery
        client.release = origRelease
        return origRelease(err)
      }) as typeof client.release
      return client
    }) as typeof rt.store.pool.connect
    try {
      loser = await claimTrialGrant(rt.store.pool, { appId: 'bid-delivery-v1', ownerSubject: 'usr_race_b', ilinkBotFingerprint: 'SHARED_RACE_FP' })
    } finally {
      rt.store.pool.connect = origConnect
    }
    expect(hidFirstSelect).toBe(true)
    expect(loser.granted).toBe(false)
    expect(loser.reason).toBe('alt_account_fingerprint_collision')
    const loserRows = await rt.store.pool.query(
      `SELECT bs.id FROM billing_subscriptions bs INNER JOIN billing_accounts ba ON ba.id = bs.billing_account_id WHERE ba.owner_subject = 'usr_race_b'`,
    )
    expect(loserRows.rows.length).toBe(0)

    // P1-1: Guest converted to local account (gst_... row in customer_accounts) CAN claim trial!
    await rt.store.pool.query(
      `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
       VALUES ('gst_converted_99', 'conv99', 'Converted User', 'hash', NOW())`,
    )
    const convClaim = await rt.store.claimTrialGrant({ ownerSubject: 'gst_converted_99' })
    expect(convClaim.granted).toBe(true)
    // Pure unconverted guest stays ineligible
    const pureGuest = await rt.store.claimTrialGrant({ ownerSubject: 'gst_unconverted_88' })
    expect(pureGuest.granted).toBe(false)
    expect(pureGuest.reason).toBe('guest_ineligible')
  })

  it('seals P0-5 (hybrid multi-turn conservation), P0-6 (no free arrears forgiveness + order.fulfilled.v1), P0-8 (Store entitlements/Watch/bulk-write), P1-2 (cache refresh on debit), P1-3 (hybrid local resilience), P1-4 (split subagent meters) & P1-8 (zero in-TX HTTP)', { timeout: 30_000 }, async () => {
    const stub = await startStubStore()
    cleanups.push(() => stub.close())
    const webhookSecret = 'whsec_redteam_p08_001'

    // ---- Part A: platform_shared (P0-6, P0-8, #871 P0/P1/P2, P1-1, P1-2, P1-4, P1-8, order.fulfilled.v1) ----
    // #871 P0 (A): Store Pro subscriber with 5000 pts pool AND ZERO cash wallet (`walletBalancePoints: 0`)!
    stub.accounts.set('acc_usr_pro', {
      walletBalancePoints: 0,
      pools: [{
        poolId: 'sub_store_pro', sourceAuthority: 'platform_store', scope: 'platform_universal', planKind: 'monthly_pool',
        planId: 'pro_monthly', planLabel: '专业协同月卡', priority: 300, unit: 'points', totalAmount: 5000, usedAmount: 0, remainingAmount: 5000,
        resetPolicy: 'monthly_cycle', nextResetAt: null, expiresAt: '2027-01-01T00:00:00.000Z',
        appBurnMultiplier: 1.0, dailyAppCapPoints: null, dailyAppUsedPoints: 0, softSpillOnLimit: true,
        workerPoolCapAmount: null, workerPoolUsedAmount: 0, workerFrozenReason: null,
      }],
      activePlan: {
        subscriptionId: 'sub_store_pro', planId: 'pro_monthly', planLabel: '专业协同月卡', scope: 'platform_universal', planKind: 'monthly_pool',
        tierOrder: 20, periodStart: '2026-12-01T00:00:00.000Z', periodEnd: '2027-01-01T00:00:00.000Z', workerFrozenReason: null,
        entitlementsSnapshot: { collaborationModes: ['teamwork', 'swarm'], liveTeamBoard: true, maxActiveProjects: 20 },
        laneQuotaPolicySnapshot: null,
      },
    })
    stub.accounts.set('acc_gst_conv1', { walletBalancePoints: 5000, pools: [], activePlan: null })

    const db1 = await createTestDatabase()
    cleanups.push(() => db1.close())
    const dir1 = mkdtempSync(join(tmpdir(), 'ar-red-plat-'))
    cleanups.push(() => rmSync(dir1, { recursive: true, force: true }))
    const rtPlat = await startContainerRuntime(makeEnv(db1.databaseUrl, dir1, {
      BILLING_AUTHORITY_MODE: 'platform_shared', STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_ID: stub.appId,
      STORE_BILLING_APP_SECRET: stub.appSecret, STORE_BILLING_WEBHOOK_SECRET: webhookSecret,
      MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
    }))
    cleanups.push(() => rtPlat.close())

    // P1-1: Converted guest resolves Store account `acc_gst_conv1`
    await rtPlat.store.pool.query(
      `INSERT INTO customer_accounts (subject, username, display_name, password_hash, created_at)
       VALUES ('gst_conv1', 'gconv1', 'Conv', 'hash', NOW())`,
    )
    const convSnap = await rtPlat.store.getBillingSnapshot('gst_conv1')
    expect(convSnap.storeAccountId).toBe('acc_gst_conv1')
    expect(convSnap.wallet.platformBalancePoints).toBe(5000)

    // P0-8 + #871 P0 (A) + #871 P1 #3: Store Pro with 0 cash wallet + 5000 pool MUST be unblocked, available, pass bulk-write & create Project #2 even when MAX_ACTIVE_PROJECTS_PER_ACCOUNT=1!
    const swarmEval = await rtPlat.store.evaluateAccountEntitlement({ subject: 'usr_pro', key: 'collaborationModes', requestedValue: 'swarm' })
    expect(swarmEval.decision.allowed).toBe(true)
    const directEntEval = await rtPlat.store['entitlementsService'].evaluateForSubject({ subject: 'usr_pro', key: 'maxActiveProjects', currentUsage: 1 })
    expect(directEntEval.decision.allowed).toBe(true)

    const { project: proProj } = await rtPlat.store.createProject('usr_pro', { title: 'Store Pro Project 1', workflowMode: 'direct' })
    // Cold-cache createProject MUST prefetch Store snapshot BEFORE TX (only 1 snapshot call total, zero HTTP under FOR UPDATE!)
    rtPlat.store.billingAuthority.invalidateStoreAccountCache('acc_usr_pro')
    const snapsBeforeCreate2 = stub.snapshotCalls.length
    const { project: proProj2 } = await rtPlat.store.createProject('usr_pro', { title: 'Store Pro Project 2', workflowMode: 'direct' })
    expect(proProj2.id).toBeTruthy()
    expect(stub.snapshotCalls.length).toBe(snapsBeforeCreate2 + 1)
    await rtPlat.store.archiveProject(proProj2.id, 'usr_pro')
    const proSummary = await rtPlat.store.getBillingSummary('usr_pro')
    expect(proSummary.workerQuotaState).toBe('available')
    const watchProjects = await rtPlat.store.listProjectsForBridge(null)
    const watchPro = watchProjects.find((p) => p.id === proProj.id)!
    expect(watchPro.runtimeEntitlements?.collaborationModes).toContain('swarm')
    expect(watchPro.runtimeEntitlements?.liveTeamBoard).toBe(true)
    expect(watchPro.usageSummary?.blocked).toBe(false)
    expect(watchPro.usageSummary?.laneQuota?.workerQuotaState).toBe('available')

    // Bulk write > 16KB succeeds for paying Store Pro user even with 0 cash wallet!
    const bigText = 'A'.repeat(20_000)
    const writeRes = await rtPlat.store.writeCloudSpaceTextFile(proProj.id, 'agent-fd', { area: 'deliverables', path: 'draft.md', content: bigText }, undefined, 'frontdesk')
    expect(writeRes.file.bytes).toBe(20_000)

    // P1-4 + #871 P2 (a): Inline teamwork subagents split into TWO Store debits AND link receipt ID onto project_usage_reports!
    stub.debitCalls.length = 0
    await rtPlat.store.reportProjectUsage(proProj.id, 'w-sub', {
      idempotencyKey: 'turn_inline_sub',
      lane: 'frontdesk',
      inputTokens: 30_000,
      cacheReadTokens: 0,
      outputTokens: 0,
      turnCount: 1,
      conversationSteps: [
        { conversationId: 'root_1', isSubagent: false, steps: [{ stepIndex: 1, inputTokens: 10_000, cacheReadTokens: 0, outputTokens: 0 }] },
        { conversationId: 'sub_1', parentConversationId: 'root_1', isSubagent: true, steps: [{ stepIndex: 1, inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0 }] },
      ],
    })
    expect(stub.debitCalls.length).toBe(2)
    expect(stub.debitCalls[0]).toMatchObject({ idempotencyKey: `usage:${proProj.id}:turn_inline_sub:protected`, allowProtectedFloorDraw: true })
    expect(stub.debitCalls[1]).toMatchObject({ idempotencyKey: `usage:${proProj.id}:turn_inline_sub:gated`, allowProtectedFloorDraw: false })
    const linkedReport = (await rtPlat.store.pool.query(`SELECT store_debit_receipt_id FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = 'turn_inline_sub'`, [proProj.id])).rows[0]!
    expect(linkedReport.store_debit_receipt_id).toBeTruthy()

    // P1-2: Store goes 503 immediately after debit -> Frontdesk stays OPEN on refreshed receipt.snapshot (NOT 503!)
    stub.setFailSnapshotStatus(503)
    const msgAfterBlip = await rtPlat.store.postCustomerMessage(proProj.id, 'usr_pro', 'Pro User', { body: 'Still open?' })
    expect(msgAfterBlip.event.id).toBeTruthy()
    stub.setFailSnapshotStatus(null)

    // P0-6 + #871 P1 #2 + #855 order.fulfilled.v1:
    // (1) When Store has NO spendable balance/pool above floor (0 pool, 500 wallet <= 1000 floor), arrears MUST NOT be forgiven for free!
    stub.accounts.set('acc_usr_pro', { walletBalancePoints: 500, pools: [], activePlan: stub.accounts.get('acc_usr_pro')!.activePlan })
    await rtPlat.store.pool.query(
      `UPDATE projects SET quota_status = 'blocked_insufficient_credits', worker_arrears_credits = 4999, worker_quota_paused_at = NOW(), usage_blocked_at = NOW() WHERE id = $1`,
      [proProj.id],
    )
    const evNoFund = '0195b000-0000-7000-8000-000000000008'
    const nowSec = Math.floor(Date.now() / 1000)
    const noFundBody = JSON.stringify({
      event_id: evNoFund, event_type: 'order.fulfilled.v1', schema_version: 'v1', occurred_at: new Date().toISOString(),
      source: 'store-sales', severity: 'info', subject: 'acc_usr_pro', dedupe_key: 'order.fulfilled:ord_98', trace_id: 'tr_98',
      payload: { account: 'acc_usr_pro', order_id: 'ord_98' },
    })
    const hookNoFund = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-events`, {
      method: 'POST', body: noFundBody,
      headers: { 'Content-Type': 'application/json', 'X-AgentRouter-Event-Id': evNoFund, 'X-AgentRouter-Timestamp': String(nowSec), 'X-AgentRouter-Signature': signWebhookPayload({ bodyJson: noFundBody, timestamp: nowSec, eventId: evNoFund, secret: webhookSecret }) },
    })
    expect(hookNoFund.status).toBe(200)
    expect(Number((await rtPlat.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [proProj.id])).rows[0]!.worker_arrears_credits)).toBe(4999)

    // (2) Customer tops up ¥1,000 (100,000 pts) on Store -> wallet.credited.v1 fires -> Container sends idempotent `worker_arrears_settlement`
    // debit to Store, Store actually deducts 4999 pts, and worker_arrears_credits drops cleanly to 0!
    stub.accounts.set('acc_usr_pro', { walletBalancePoints: 100_000, pools: [], activePlan: stub.accounts.get('acc_usr_pro')!.activePlan })
    stub.debitCalls.length = 0
    const evTopup = '0195b000-0000-7000-8000-000000000009'
    const topupBody = JSON.stringify({
      event_id: evTopup, event_type: 'wallet.credited.v1', schema_version: 'v1', occurred_at: new Date().toISOString(),
      source: 'store-sales', severity: 'info', subject: 'acc_usr_pro', dedupe_key: 'wallet.credited:ord_99', trace_id: 'tr_99',
      payload: { account: 'acc_usr_pro', points: 100_000 },
    })
    const hookRes = await fetch(`${rtPlat.baseUrl}/api/container/v1/billing/store-events`, {
      method: 'POST', body: topupBody,
      headers: { 'Content-Type': 'application/json', 'X-AgentRouter-Event-Id': evTopup, 'X-AgentRouter-Timestamp': String(nowSec), 'X-AgentRouter-Signature': signWebhookPayload({ bodyJson: topupBody, timestamp: nowSec, eventId: evTopup, secret: webhookSecret }) },
    })
    expect(hookRes.status).toBe(200)
    expect(stub.debitCalls.length).toBe(1)
    expect(stub.debitCalls[0]).toMatchObject({
      idempotencyKey: `arrears:${proProj.id}:4999`,
      allowProtectedFloorDraw: false,
      meters: [{ meterKey: 'worker_arrears_settlement', quantity: 4999 }],
    })
    expect(stub.accounts.get('acc_usr_pro')!.walletBalancePoints).toBe(95_001)
    const proAfterHook = (await rtPlat.store.pool.query(`SELECT quota_status, worker_arrears_credits, worker_quota_paused_at FROM projects WHERE id = $1`, [proProj.id])).rows[0]!
    expect(['normal', 'metered_overage']).toContain(proAfterHook.quota_status)
    expect(Number(proAfterHook.worker_arrears_credits)).toBe(0)
    expect(proAfterHook.worker_quota_paused_at).toBeNull()

    // P1-8: Calling assertProjectQuotaAllowsExecutionTx directly inside a TX with cold cache MUST NOT trigger any Store HTTP call!
    rtPlat.store.billingAuthority.invalidateStoreAccountCache('acc_usr_pro')
    const snapCountBeforeTx = stub.snapshotCalls.length
    const rawProjRow = (await rtPlat.store.pool.query(`SELECT * FROM projects WHERE id = $1`, [proProj.id])).rows[0]!
    await expect(
      rtPlat.store.pool.connect().then(async (client) => {
        try {
          await rtPlat.store['usageGuardsDomain'].assertProjectQuotaAllowsExecutionTx(client, rawProjRow, 'usr_pro')
        } finally { client.release() }
      }),
    ).rejects.toMatchObject({ status: 503, code: 'billing_authority_unavailable' })
    expect(stub.snapshotCalls.length).toBe(snapCountBeforeTx)

    // ---- Part B: hybrid (P0-5 multi-turn conservation & P1-3 local resilience during Store unavailable) ----
    stub.accounts.set('acc_hyb_p05', { walletBalancePoints: 2000, pools: [], activePlan: null })
    const db2 = await createTestDatabase()
    cleanups.push(() => db2.close())
    const dir2 = mkdtempSync(join(tmpdir(), 'ar-red-hyb-'))
    cleanups.push(() => rmSync(dir2, { recursive: true, force: true }))
    const rtHyb = await startContainerRuntime(makeEnv(db2.databaseUrl, dir2, {
      BILLING_AUTHORITY_MODE: 'hybrid', STORE_BILLING_BASE_URL: stub.baseUrl, STORE_BILLING_APP_ID: stub.appId,
      STORE_BILLING_APP_SECRET: stub.appSecret,
    }))
    cleanups.push(() => rtHyb.close())

    await rtHyb.store.topUpCredits('usr_h5', { amountCredits: 300, reason: 'Local wallet', idempotencyKey: 'h5_wal_1' })
    const h5Acc = await rtHyb.store.ensurePersonalBillingAccount('usr_h5')
    await rtHyb.store.pool.query(`UPDATE billing_accounts SET store_account_id = 'acc_hyb_p05', auto_platform_overflow = TRUE WHERE id = $1`, [h5Acc.id])
    await rtHyb.store.pool.query(
      `INSERT INTO billing_subscriptions (id, billing_account_id, plan_id, plan_label, status, monthly_tokens_total, monthly_tokens_used, price_credits, scope, plan_kind, reset_policy, pool_unit, pool_points_total, pool_points_used, period_start, period_end, created_at, updated_at)
       VALUES ('sub_h5_pts', $1, 'app_pack', '应用点包', 'active', 100000, 0, 400, 'app_scoped', 'monthly_pool', 'monthly_cycle', 'points', 400, 0, NOW(), NOW() + INTERVAL '30 days', NOW(), NOW())`,
      [h5Acc.id],
    )
    const { project: h5Proj } = await rtHyb.store.createProject('usr_h5', { title: 'Hybrid P0-5 Proj', workflowMode: 'direct' })

    // Turn 1: 800 pts -> 400 local pool + 300 local wallet + 100 Store overflow; monthly_tokens_used MUST stay 0!
    stub.debitCalls.length = 0
    await rtHyb.store.reportProjectUsage(h5Proj.id, 'w-h5', { idempotencyKey: 'h5_t1', lane: 'frontdesk', inputTokens: 80_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.debitCalls.length).toBe(1)
    expect(stub.debitCalls[0]!.localCoveredPoints).toBe(700)
    const h5SubAfter = (await rtHyb.store.pool.query(`SELECT pool_points_used, monthly_tokens_used FROM billing_subscriptions WHERE id = 'sub_h5_pts'`)).rows[0]!
    expect(Number(h5SubAfter.pool_points_used)).toBe(400)
    expect(Number(h5SubAfter.monthly_tokens_used)).toBe(0)
    const h5ProjAfter1 = (await rtHyb.store.pool.query(`SELECT overage_credits_charged, quota_status FROM projects WHERE id = $1`, [h5Proj.id])).rows[0]!
    expect(Number(h5ProjAfter1.overage_credits_charged)).toBe(800)

    // Customer message after Turn 1 MUST NOT falsely 402!
    const h5Msg = await rtHyb.store.postCustomerMessage(h5Proj.id, 'usr_h5', 'H5', { body: 'Continue cleanly' })
    expect(h5Msg.event.id).toBeTruthy()

    // Turn 2: +200 pts -> MUST ONLY bill 200 (NEVER re-bill Turn 1's 400 pool + 100 Store)!
    await rtHyb.store.topUpCredits('usr_h5', { amountCredits: 250, reason: 'Local wallet refill', idempotencyKey: 'h5_wal_2' })
    stub.debitCalls.length = 0
    await rtHyb.store.reportProjectUsage(h5Proj.id, 'w-h5', { idempotencyKey: 'h5_t2', lane: 'frontdesk', inputTokens: 20_000, cacheReadTokens: 0, outputTokens: 0, turnCount: 1 })
    expect(stub.debitCalls.length).toBe(0)
    const walAfter2 = (await rtHyb.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_h5'`)).rows[0]!
    expect(Number(walAfter2.balance_credits)).toBe(50)

    // P1-3: Hybrid locally-funded customer stays ALLOWED even when Store freshness is 'unavailable' (>300s) OR autoPlatformOverflow=false!
    const hybAuth = rtHyb.store.billingAuthority as HybridBillingAuthority
    const localFundedSnap = await hybAuth.getBillingSnapshot('usr_h5')
    const localWithBal = {
      ...localFundedSnap,
      wallet: { ...localFundedSnap.wallet, localBalancePoints: 2000, autoPlatformOverflow: true },
    }
    const unavailableFreshness = {
      window: 'unavailable' as const, ageMs: 600_000, degraded: true,
      authoritativeSource: 'store_cache_stale' as const, frontdeskAllowed: false, workerPolicy: 'fail_closed' as const,
    }
    expect(hybAuth.evaluateResilienceForLane({ snapshot: localWithBal, freshness: unavailableFreshness, lane: 'frontdesk', lanePolicy: DEFAULT_LANE_QUOTA_POLICY })).toMatchObject({ allowed: true, reason: 'hybrid_local_covered' })
    expect(hybAuth.evaluateResilienceForLane({ snapshot: localWithBal, freshness: unavailableFreshness, lane: 'worker', lanePolicy: DEFAULT_LANE_QUOTA_POLICY })).toMatchObject({ allowed: true, reason: 'hybrid_local_covered' })
    const noOverflowSnap = { ...localFundedSnap, wallet: { ...localFundedSnap.wallet, localBalancePoints: 0, autoPlatformOverflow: false } }
    expect(hybAuth.evaluateResilienceForLane({ snapshot: noOverflowSnap, freshness: unavailableFreshness, lane: 'worker', lanePolicy: DEFAULT_LANE_QUOTA_POLICY })).toMatchObject({ allowed: true, reason: 'hybrid_local_only' })

    // #878 P1: Hybrid local top-up settles worker_arrears_credits=200 ONCE locally (ZERO Store debit -> NOT 400!),
    // and autoPlatformOverflow=false NEVER debits Store for arrears!
    stub.accounts.set('acc_hyb_p05', { walletBalancePoints: 2000, pools: [], activePlan: null })
    await rtHyb.store.pool.query(`UPDATE credit_accounts SET balance_credits = 0 WHERE subject = 'usr_h5'`)
    await rtHyb.store.pool.query(`UPDATE billing_accounts SET auto_platform_overflow = TRUE WHERE id = $1`, [h5Acc.id])
    await rtHyb.store.pool.query(
      `UPDATE projects SET worker_arrears_credits = 200, worker_quota_paused_at = NOW() WHERE id = $1`,
      [h5Proj.id],
    )
    stub.debitCalls.length = 0
    await rtHyb.store.topUpCredits('usr_h5', { amountCredits: 1200, reason: 'Hybrid local arrears settle', idempotencyKey: 'h5_arr_loc_1' })
    expect(stub.debitCalls.length).toBe(0)
    expect(stub.accounts.get('acc_hyb_p05')!.walletBalancePoints).toBe(2000)
    expect(Number((await rtHyb.store.pool.query(`SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_h5'`)).rows[0]!.balance_credits)).toBe(1000)
    expect(Number((await rtHyb.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [h5Proj.id])).rows[0]!.worker_arrears_credits)).toBe(0)

    // autoPlatformOverflow = false -> Store NEVER debited even when local wallet has 0 above floor!
    await rtHyb.store.pool.query(`UPDATE billing_accounts SET auto_platform_overflow = FALSE WHERE id = $1`, [h5Acc.id])
    await rtHyb.store.pool.query(`UPDATE projects SET worker_arrears_credits = 200, worker_quota_paused_at = NOW() WHERE id = $1`, [h5Proj.id])
    stub.debitCalls.length = 0
    await rtHyb.store.reconcileBlockedProjectsForBillingAccount(h5Acc.id)
    expect(stub.debitCalls.length).toBe(0)
    expect(stub.accounts.get('acc_hyb_p05')!.walletBalancePoints).toBe(2000)
    expect(Number((await rtHyb.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [h5Proj.id])).rows[0]!.worker_arrears_credits)).toBe(200)

    // Store-only buffer: autoPlatformOverflow = true + local=1000 (0 above floor) + Store=1000 (0 above floor) -> 0 Store calls;
    // then Store=2000 (1000 above floor) -> settles 200 ONCE on Store with idempotencyKey `arrears:${h5Proj.id}:200`!
    await rtHyb.store.pool.query(`UPDATE billing_accounts SET auto_platform_overflow = TRUE WHERE id = $1`, [h5Acc.id])
    stub.accounts.set('acc_hyb_p05', { walletBalancePoints: 1000, pools: [], activePlan: null })
    rtHyb.store.billingAuthority.invalidateStoreAccountCache('acc_hyb_p05')
    stub.debitCalls.length = 0
    await rtHyb.store.reconcileBlockedProjectsForBillingAccount(h5Acc.id)
    expect(stub.debitCalls.length).toBe(0)
    expect(Number((await rtHyb.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [h5Proj.id])).rows[0]!.worker_arrears_credits)).toBe(200)

    stub.accounts.set('acc_hyb_p05', { walletBalancePoints: 2000, pools: [], activePlan: null })
    rtHyb.store.billingAuthority.invalidateStoreAccountCache('acc_hyb_p05')
    stub.debitCalls.length = 0
    await rtHyb.store.reconcileBlockedProjectsForBillingAccount(h5Acc.id)
    expect(stub.debitCalls.length).toBe(1)
    expect(stub.debitCalls[0]).toMatchObject({ idempotencyKey: `arrears:${h5Proj.id}:200`, meters: [{ meterKey: 'worker_arrears_settlement', quantity: 200 }] })
    expect(stub.accounts.get('acc_hyb_p05')!.walletBalancePoints).toBe(1800)
    expect(Number((await rtHyb.store.pool.query(`SELECT worker_arrears_credits FROM projects WHERE id = $1`, [h5Proj.id])).rows[0]!.worker_arrears_credits)).toBe(0)
  })
})
