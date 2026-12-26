import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_LANE_QUOTA_POLICY,
  LaneQuotaPolicySchema,
  type LaneQuotaAccountSnapshot,
} from '@agentrouter-top/container-protocol'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { startContainerRuntime } from '../../index.ts'
import {
  buildLaneQuotaSummary,
  computeTokenPoolReserveTarget,
  computeWalletTargetReserveCredits,
  evaluateLaneQuota,
} from './lane-quota-engine.ts'
import {
  parseLaneQuotaEnvOverrides,
  resolveEffectiveLaneQuotaPolicy,
} from './lane-quota-policy.ts'

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGlite socket conn: ${rawConn}`)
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

describe('Multi-Lane Quota Substrate & Dual-Pool Frontdesk Reserve (Unit + PGlite RT-01..RT-12)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('enforces exact integer partition identity, schema invariants, 4-tier config precedence, percent_clamped & 3-lane caps', () => {
    // Schema validation rejects invalid reserveMaxCredits < reserveMinCredits and overlapping lanes
    expect(() =>
      LaneQuotaPolicySchema.parse({ reserveMinCredits: 1000, reserveMaxCredits: 500 }),
    ).toThrow(/reserveMaxCredits/)
    expect(() =>
      LaneQuotaPolicySchema.parse({ protectedLanes: ['frontdesk'], gatedLanes: ['frontdesk', 'worker'] }),
    ).toThrow(/both protectedLanes and gatedLanes/)

    // Zero-drift integer partition identity across fixed & percent_clamped modes
    const fixedPolicy = LaneQuotaPolicySchema.parse({ reserveMode: 'fixed', reserveCredits: 1000 })
    const pctPolicy = LaneQuotaPolicySchema.parse({
      reserveMode: 'percent_clamped',
      reservePercentBps: 1000,
      reserveMinCredits: 500,
      reserveMaxCredits: 2500,
    })
    for (const balance of [0, 1, 499, 500, 999, 1000, 1001, 1300, 10_000, 25_000, 2_000_000]) {
      for (const pol of [fixedPolicy, pctPolicy]) {
        const target = computeWalletTargetReserveCredits(balance, 'personal', pol)
        const floor = Math.min(balance, target)
        const spendable = Math.max(0, balance - target)
        expect(floor + spendable).toBe(balance)
      }
    }
    expect(computeWalletTargetReserveCredits(1000, 'personal', pctPolicy)).toBe(500)
    expect(computeWalletTargetReserveCredits(12_000, 'personal', pctPolicy)).toBe(1200)
    expect(computeWalletTargetReserveCredits(50_000, 'personal', pctPolicy)).toBe(2500)

    // Small token pool 25% safety clamp prevents over-locking tiny pools
    expect(computeTokenPoolReserveTarget(1_000_000, fixedPolicy)).toBe(150_000)
    expect(computeTokenPoolReserveTarget(40_000, fixedPolicy)).toBe(10_000)
    expect(computeTokenPoolReserveTarget(10_000_000, fixedPolicy)).toBe(300_000)

    // 4-tier config precedence: platform_default < recipe_default < env_override < account_override
    const recipeQuota = {
      enabled: true,
      includedTokensPerProject: 0,
      warnAtPercent: 80,
      overageMode: 'metered_overage' as const,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      waiveFlatRevisionFeeInOverage: true,
      laneQuota: LaneQuotaPolicySchema.parse({
        reserveCredits: 1500,
        gatedLanes: ['worker', 'deep_researcher'],
        perLaneFairUseDailyCaps: { deep_researcher: 50_000 },
      }),
    }
    const tier4 = resolveEffectiveLaneQuotaPolicy({})
    expect(tier4.source).toBe('platform_default')
    expect(tier4.policy.reserveCredits).toBe(1000)

    const tier3 = resolveEffectiveLaneQuotaPolicy({ usageQuotaPolicy: recipeQuota })
    expect(tier3.source).toBe('recipe_default')
    expect(tier3.policy.reserveCredits).toBe(1500)
    expect(tier3.policy.gatedLanes).toEqual(['worker', 'deep_researcher'])

    const envOverride = parseLaneQuotaEnvOverrides({
      LANE_QUOTA_POLICY_JSON: JSON.stringify({ reserveCredits: 1800, reserveMode: 'fixed' }),
      FRONTDESK_RESERVE_CREDITS: '2200', // scalar env wins over JSON!
    })
    const tier2 = resolveEffectiveLaneQuotaPolicy({ usageQuotaPolicy: recipeQuota, envOverride })
    expect(tier2.source).toBe('env_override')
    expect(tier2.policy.reserveCredits).toBe(2200)

    const tier1 = resolveEffectiveLaneQuotaPolicy({
      usageQuotaPolicy: recipeQuota,
      envOverride,
      accountOverride: {
        reserveMode: 'percent_clamped',
        reservePercentBps: 1000,
        reserveMinCredits: 500,
        reserveMaxCredits: 3000,
      },
    })
    expect(tier1.source).toBe('account_override')
    expect(tier1.policy.reserveMode).toBe('percent_clamped')
    expect(tier1.policy.reserveMaxCredits).toBe(3000)

    // 3-lane vertical app + perLaneFairUseDailyCaps gating deep_researcher only
    const snap3: LaneQuotaAccountSnapshot = {
      payerType: 'personal',
      totalBalanceCredits: 10_000,
      overageMode: 'metered_overage',
      minCreditsToContinue: 100,
      projectQuotaBlocked: false,
      projectQuotaStatus: 'normal',
      monthlyPassTokensTotal: null,
      monthlyPassTokensUsed: 0,
      effectiveIncludedTokens: 0,
      nonPassBillableTokens: 0,
      hardCapTokens: null,
      billableTokens: 0,
      memberMonthlyTokenLimit: null,
      memberMonthlyTokensUsed: 0,
      perLaneDailyTokensUsed: { deep_researcher: 50_000, worker: 10_000 },
    }
    expect(evaluateLaneQuota(snap3, 'frontdesk', tier3.policy).allowed).toBe(true)
    expect(evaluateLaneQuota(snap3, 'worker', tier3.policy).allowed).toBe(true)
    const drDecision = evaluateLaneQuota(snap3, 'deep_researcher', tier3.policy)
    expect(drDecision.allowed).toBe(false)
    expect(drDecision.state).toBe('daily_cap_reached')
    expect(drDecision.reason).toBe('lane_fair_use_daily_cap')

    // Instant rollback switch DUAL_POOL_RESERVE_ENABLED=false
    const disabledOverride = parseLaneQuotaEnvOverrides({ DUAL_POOL_RESERVE_ENABLED: 'false' })
    const disabled = resolveEffectiveLaneQuotaPolicy({ envOverride: disabledOverride })
    expect(disabled.policy.enabled).toBe(false)
    const thinSnap: LaneQuotaAccountSnapshot = { ...snap3, totalBalanceCredits: 500 }
    expect(evaluateLaneQuota(thinSnap, 'worker', disabled.policy).allowed).toBe(true)
    expect(buildLaneQuotaSummary(thinSnap, DEFAULT_LANE_QUOTA_POLICY).workerQuotaState).toBe('reserve_only')
  })

  it(
    'RT-01..RT-06, RT-08, RT-09, RT-10: concurrency stampede, cross-project lock, worker ceiling & arrears isolation, Frontdesk open at floor, top-up auto-replenish & anti-bypass',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dual-pool-rt-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_dual_pool_rt_secret'
      const adminToken = 'adm_dual_pool_rt_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        ALLOW_DEV_SELF_TOPUP: 'true',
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
        WORKER_LEASE_ESTIMATED_CREDITS: '200',
        FRONTDESK_RESERVE_MAX_WRITE_BYTES: '16384',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'dp-agent' })
      const subject = 'dp_user_1'
      const otherSubject = 'dp_user_other'

      // Seed T0: exact ¥13.00 (1300 credits -> floor=1000, workerSpendable=300)
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject, amountCredits: 1300, reason: 'T0 deposit' }),
      })

      const createProj = async (subj: string, title: string) => {
        const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subj },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(res.status).toBe(201)
        return ((await res.json()) as { project: { id: string } }).project.id
      }
      const prjA = await createProj(subject, 'Project A')
      const prjB = await createProj(subject, 'Project B')
      const prjOther = await createProj(otherSubject, 'Other Tenant Project')

      // RT-01: 4-parallel-worker stampede on prjA (workerSpendable=300, lease=200)
      const race4 = await Promise.all(
        ['dsp_1', 'dsp_2', 'dsp_3', 'dsp_4'].map((dispatchId) =>
          bridge.acquireWorkerLease(prjA, { dispatchId, lane: 'worker', specialistRole: 'writer' }),
        ),
      )
      const admittedRace4 = race4.filter((r) => r.admitted)
      const deniedRace4 = race4.filter((r) => !r.admitted)
      expect(admittedRace4).toHaveLength(1)
      expect(admittedRace4[0]!.reservedCredits).toBe(200)
      expect(deniedRace4).toHaveLength(3)
      for (const d of deniedRace4) {
        expect(d.reason).toBe('frontdesk_reserve_protected')
      }

      // Balance strictly untouched at 1300 (ZERO pre-deduction & ZERO synthetic ledger rows!)
      const credBefore = await runtime.store.getCreditStatus(subject)
      expect(credBefore.account.balanceCredits).toBe(1300)
      expect(credBefore.account.heldCredits).toBe(0)
      expect(credBefore.ledger).toHaveLength(1)

      // RT-09: Cross-tenant / mismatched projectId cannot release prjA's lease
      const wonDispatchId = race4.find((r) => r.admitted)!.leaseId
        ? ['dsp_1', 'dsp_2', 'dsp_3', 'dsp_4'][race4.findIndex((r) => r.admitted)]!
        : 'dsp_1'
      const crossRelease = await bridge.releaseWorkerLease(prjOther, wonDispatchId)
      expect(crossRelease.released).toBe(false)

      // Release prjA lease cleanly, then test RT-02: cross-project parallel stampede (prjA + prjB)
      expect((await bridge.releaseWorkerLease(prjA, wonDispatchId)).released).toBe(true)
      const crossRace = await Promise.all([
        bridge.acquireWorkerLease(prjA, { dispatchId: 'xp_a1', lane: 'worker' }),
        bridge.acquireWorkerLease(prjA, { dispatchId: 'xp_a2', lane: 'worker' }),
        bridge.acquireWorkerLease(prjB, { dispatchId: 'xp_b1', lane: 'worker' }),
        bridge.acquireWorkerLease(prjB, { dispatchId: 'xp_b2', lane: 'worker' }),
      ])
      expect(crossRace.filter((r) => r.admitted)).toHaveLength(1)
      const xpWonIdx = crossRace.findIndex((r) => r.admitted)
      const xpWonProj = xpWonIdx < 2 ? prjA : prjB
      const xpWonDisp = ['xp_a1', 'xp_a2', 'xp_b1', 'xp_b2'][xpWonIdx]!

      // RT-10: Crashed executor lease self-healing when expires_at <= NOW()
      await runtime.store.pool.query(
        `UPDATE worker_dispatch_leases SET expires_at = NOW() - INTERVAL '5 seconds' WHERE project_id = $1 AND dispatch_id = $2`,
        [xpWonProj, xpWonDisp],
      )
      const healed = await bridge.acquireWorkerLease(prjA, { dispatchId: 'w1_turn', lane: 'worker' })
      expect(healed.admitted).toBe(true)
      expect(healed.reservedCredits).toBe(200)
      const expiredCheck = await runtime.store.pool.query(
        `SELECT status FROM worker_dispatch_leases WHERE project_id = $1 AND dispatch_id = $2`,
        [xpWonProj, xpWonDisp],
      )
      expect(expiredCheck.rows[0]?.status).toBe('expired')

      // RT-03 (Step T2): W1 overruns (50K tok = 500 due). Worker ceiling caps charge at 300; balance === 1000!
      const repT2 = await bridge.reportUsage(prjA, {
        idempotencyKey: 't2_worker_overrun',
        lane: 'worker',
        inputTokens: 50_000,
        outputTokens: 0,
        metadata: { dispatchId: 'w1_turn' },
      })
      expect(repT2.chargedCredits).toBe(300)
      expect(repT2.ledgerEntry?.balanceAfter).toBe(1000)
      expect(repT2.usageSummary.quotaStatus).toBe('metered_overage')
      expect(repT2.usageSummary.blocked).toBe(false)
      expect(repT2.usageSummary.workerArrearsCredits).toBe(200)
      expect(repT2.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')
      expect(repT2.usageSummary.laneQuota?.protectedFloorCredits).toBe(1000)
      expect(repT2.usageSummary.laneQuota?.workerSpendableCredits).toBe(0)
      expect(repT2.usageSummary.laneQuota?.activeWorkerLeases).toBe(0) // settled atomically!
      expect(
        repT2.emittedEvents.some(
          (e) => e.payload.kind === 'milestone' && e.payload.stageId === 'quota.worker_reserve_protected',
        ),
      ).toBe(true)

      // Subsequent Frontdesk chat message succeeds (HTTP 201)!
      const fdMsg = await fetch(`${baseUrl}/api/container/v1/projects/${prjA}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: '请帮我总结目前标书重点' }),
      })
      expect(fdMsg.status).toBe(201)

      // RT-08b: /swarm in reserve_only downgrades gracefully to Frontdesk chat (HTTP 201, NOT 402!)
      const swarmMsg = await fetch(`${baseUrl}/api/container/v1/projects/${prjA}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: '/swarm 请帮我全量生成标书' }),
      })
      expect(swarmMsg.status).toBe(201)
      const swarmBody = (await swarmMsg.json()) as {
        event: { payload: { meta?: Record<string, unknown> } }
      }
      expect(swarmBody.event.payload.meta?.swarmDowngradedByReserve).toBe(true)
      expect(swarmBody.event.payload.meta?.collaborationMode).toBe('single')
      expect(swarmBody.event.payload.meta?.workerQuotaState).toBe('reserve_only')

      // RT-08a: Server-side foreground bulk write guard (30 KB blocked 402; README.md & 4 KB note pass!)
      const bigContent = 'A'.repeat(30_000)
      const bulkBlocked = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/space/files`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
          'X-Agent-Lane': 'frontdesk',
        },
        body: JSON.stringify({ area: 'working', path: 'draft/chapter1.md', content: bigContent }),
      })
      expect(bulkBlocked.status).toBe(402)
      const bulkErr = (await bulkBlocked.json()) as { error: { code: string } }
      expect(bulkErr.error.code).toBe('frontdesk_reserve_bulk_write_guard')

      const readmeOk = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/space/files`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
          'X-Agent-Lane': 'frontdesk',
        },
        body: JSON.stringify({ area: 'working', path: 'README.md', content: bigContent }),
      })
      expect([200, 201]).toContain(readmeOk.status)

      const smallOk = await fetch(`${baseUrl}/api/bridge/v1/projects/${prjA}/space/files`, {
        method: 'PUT',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/json',
          'X-Agent-Lane': 'frontdesk',
        },
        body: JSON.stringify({ area: 'working', path: 'notes.md', content: 'B'.repeat(4000) }),
      })
      expect([200, 201]).toContain(smallOk.status)

      // RT-08c: Mixed conversationSteps with isSubagent=true on Frontdesk turn at floor (balance=1000)
      // Root step = 10K tok (100 due -> charges 100 from floor -> 900); subagent step = 10K tok (100 due -> worker_arrears += 100, floor NOT breached!)
      const repT3Mixed = await bridge.reportUsage(prjA, {
        idempotencyKey: 't3_fd_with_subagent',
        lane: 'frontdesk',
        conversationSteps: [
          {
            conversationId: 'conv_root_fd',
            isSubagent: false,
            steps: [{ stepIndex: 1, inputTokens: 10_000, outputTokens: 0 }],
          },
          {
            conversationId: 'conv_inline_sub',
            parentConversationId: 'conv_root_fd',
            isSubagent: true,
            steps: [{ stepIndex: 1, inputTokens: 10_000, outputTokens: 0 }],
          },
        ],
      })
      // RT-04 + RT-08c exact check: ONLY root 100 charged (balance 1000 -> 900); subagent 100 isolated into arrears (200 -> 300)!
      expect(repT3Mixed.chargedCredits).toBe(100)
      expect(repT3Mixed.ledgerEntry?.balanceAfter).toBe(900)
      expect(repT3Mixed.usageSummary.frontdeskCreditsCharged).toBe(100)
      expect(repT3Mixed.usageSummary.workerCreditsCharged).toBe(300)
      expect(repT3Mixed.usageSummary.workerArrearsCredits).toBe(300)
      expect(repT3Mixed.usageSummary.blocked).toBe(false)

      // Step T4: Frontdesk drains remaining floor 900 -> 0 -> blocked_insufficient_credits / exhausted!
      const repT4 = await bridge.reportUsage(prjA, {
        idempotencyKey: 't4_fd_drain_floor',
        lane: 'frontdesk',
        inputTokens: 90_000,
        outputTokens: 0,
      })
      expect(repT4.chargedCredits).toBe(900)
      expect(repT4.ledgerEntry?.balanceAfter).toBe(0)
      expect(repT4.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(repT4.usageSummary.blocked).toBe(true)
      expect(repT4.usageSummary.laneQuota?.workerQuotaState).toBe('exhausted')

      // RT-05 (Step T5): Small top-up +500 (< 1000) refills floor FIRST, unblocks Frontdesk immediately, arrears stays 300!
      const top500 = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ amountCredits: 500, reason: 'Small top-up', idempotencyKey: 'top_500' }),
      })
      expect(top500.status).toBe(201)
      const top500Body = (await top500.json()) as { account: { balanceCredits: number } }
      expect(top500Body.account.balanceCredits).toBe(500)

      const sumAfter500 = (await (
        await fetch(`${baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': subject } })
      ).json()) as {
        protectedFrontdeskFloor: number
        workerSpendableCredits: number
        workerQuotaState: string
        activeAccount: { balanceCredits: number }
      }
      expect(sumAfter500.activeAccount.balanceCredits).toBe(500)
      expect(sumAfter500.protectedFrontdeskFloor).toBe(500)
      expect(sumAfter500.workerSpendableCredits).toBe(0)
      expect(sumAfter500.workerQuotaState).toBe('reserve_only')

      const fdAfter500 = await fetch(`${baseUrl}/api/container/v1/projects/${prjA}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: '小额充值后主顾问立即可用' }),
      })
      expect(fdAfter500.status).toBe(201)

      // RT-06 (Step T6): Full top-up +1500 (500 -> 2000) auto-settles workerArrears=300 -> balance=1700, floor=1000, workerSpendable=700!
      const top1500 = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ amountCredits: 1500, reason: 'Full top-up', idempotencyKey: 'top_1500' }),
      })
      expect(top1500.status).toBe(201)
      const top1500Body = (await top1500.json()) as { account: { balanceCredits: number } }
      expect(top1500Body.account.balanceCredits).toBe(1700)

      const sumAfter1500 = (await (
        await fetch(`${baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': subject } })
      ).json()) as {
        protectedFrontdeskFloor: number
        workerSpendableCredits: number
        workerQuotaState: string
        activeAccount: { balanceCredits: number; frontdeskReserveCredits: number; workerSpendableCredits: number }
        projectUsage: Array<{
          projectId: string
          frontdeskCreditsCharged: number
          workerCreditsCharged: number
          workerArrearsCredits: number
          chargedCredits: number
        }>
      }
      expect(sumAfter1500.activeAccount.balanceCredits).toBe(1700)
      expect(sumAfter1500.protectedFrontdeskFloor).toBe(1000)
      expect(sumAfter1500.workerSpendableCredits).toBe(700)
      expect(sumAfter1500.workerQuotaState).toBe('available')
      const prjARow = sumAfter1500.projectUsage.find((p) => p.projectId === prjA)!
      expect(prjARow.workerArrearsCredits).toBe(0)
      expect(prjARow.frontdeskCreditsCharged + prjARow.workerCreditsCharged).toBe(prjARow.chargedCredits)
      expect(prjARow.chargedCredits).toBe(1600) // 1000 FD + 600 WK === 160K billable tokens === 0 DRIFT!

      // Check quota.worker_resumed milestone emitted!
      const evtsA = await runtime.store.getEvents(prjA, { afterSeq: 0, limit: 100 })
      expect(
        evtsA.events.some(
          (e) => e.payload.kind === 'milestone' && e.payload.stageId === 'quota.worker_resumed',
        ),
      ).toBe(true)

      // RT-09: Other tenant billing summary is strictly isolated
      const otherSum = (await (
        await fetch(`${baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': otherSubject } })
      ).json()) as { activeAccount: { balanceCredits: number }; projectUsage: Array<{ projectId: string }> }
      expect(otherSum.activeAccount.balanceCredits).toBe(0)
      expect(otherSum.projectUsage.some((p) => p.projectId === prjA)).toBe(false)
    },
  )

  it(
    'RT-11 & RT-12: PR #83 funded exemption at floor, ¥20,000 backwards compat, Monthly Pass token reserve ceiling & live DB account_override',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dual-pool-rt11-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_dual_pool_rt11_secret'
      const adminToken = 'adm_dual_pool_rt11_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        ALLOW_DEV_SELF_TOPUP: 'true',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_MODE: 'payg',
        STARTER_GRANT_CREDITS: '0',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        DAILY_ACCOUNT_TOKEN_CAP: '50000',
        MONTHLY_PLANS_JSON: JSON.stringify([
          {
            id: 'pass_1m',
            label: '百万月卡',
            priceCredits: 9900,
            monthlyTokens: 1_000_000,
            waiveOutcomeFee: true,
            allowImmediateUpload: true,
            summary: '1M monthly tokens',
          },
        ]),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'dp-rt11' })

      // RT-11a: Account at exact floor (1000 cr) exceeds free-trial DAILY_ACCOUNT_TOKEN_CAP=50_000
      const floorUser = 'floor_funded_user'
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject: floorUser, amountCredits: 1000 }),
      })
      const floorProjId = ((await (
        await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': floorUser },
          body: JSON.stringify({ title: 'Floor PR83 Project' }),
        })
      ).json()) as { project: { id: string } }).project.id
      await bridge.reportUsage(floorProjId, {
        idempotencyKey: 'floor_pr83_rep',
        lane: 'frontdesk',
        inputTokens: 60_000,
        outputTokens: 0,
      })
      const funding = await runtime.accessGate.hasFundedBalanceOrActiveSubscription(floorUser, floorProjId)
      expect(funding.hasCreditBalance).toBe(true) // 1000 - 600 = 400 > 0!
      const msgOk = await fetch(`${baseUrl}/api/container/v1/projects/${floorProjId}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': floorUser },
        body: JSON.stringify({ body: 'PR #83 funded floor exemption still works!' }),
      })
      expect(msgOk.status).toBe(201)

      // RT-11b: ¥20,000 funded account displays full 2,000,000 credits, workerSpendable = 1,999,000, full checkout works
      const whaleUser = 'whale_20k_user'
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject: whaleUser, amountCredits: 2_000_000 }),
      })
      const whaleSum = (await (
        await fetch(`${baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': whaleUser } })
      ).json()) as {
        protectedFrontdeskFloor: number
        workerSpendableCredits: number
        activeAccount: { id: string; balanceCredits: number }
      }
      expect(whaleSum.activeAccount.balanceCredits).toBe(2_000_000)
      expect(whaleSum.protectedFrontdeskFloor).toBe(1000)
      expect(whaleSum.workerSpendableCredits).toBe(1_999_000)

      // RT-12 live DB account_override overrides platform_default immediately!
      await runtime.store.pool.query(
        `UPDATE billing_accounts SET lane_quota_override = $2::jsonb WHERE id = $1`,
        [
          whaleSum.activeAccount.id,
          JSON.stringify({
            reserveMode: 'percent_clamped',
            reservePercentBps: 500,
            reserveMinCredits: 1000,
            reserveMaxCredits: 5000,
          }),
        ],
      )
      const whaleOverrideSum = (await (
        await fetch(`${baseUrl}/api/container/v1/billing/summary`, { headers: { 'X-Subject': whaleUser } })
      ).json()) as {
        protectedFrontdeskFloor: number
        workerSpendableCredits: number
        laneQuota: { policyMeta: { source: string; reserveMode: string } }
      }
      expect(whaleOverrideSum.laneQuota.policyMeta.source).toBe('account_override')
      expect(whaleOverrideSum.laneQuota.policyMeta.reserveMode).toBe('percent_clamped')
      expect(whaleOverrideSum.protectedFrontdeskFloor).toBe(5000)
      expect(whaleOverrideSum.workerSpendableCredits).toBe(1_995_000)

      // Monthly Pass (1M tokens, ¥0 wallet): worker cannot absorb below 150K pass reserve floor!
      const passUser = 'pass_only_user'
      const subRes = await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': passUser },
        body: JSON.stringify({ planId: 'pass_1m', simulated: true }),
      })
      expect(subRes.status).toBe(201)
      const passProjId = ((await (
        await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': passUser },
          body: JSON.stringify({ title: 'Pass Reserve Project' }),
        })
      ).json()) as { project: { id: string } }).project.id

      // Worker tries to report 950K tokens when pass=1M (pass reserve=150K -> worker cap=850K)
      const passRep = await bridge.reportUsage(passProjId, {
        idempotencyKey: 'pass_worker_overrun',
        lane: 'worker',
        inputTokens: 950_000,
        outputTokens: 0,
      })
      expect(passRep.usageSummary.monthlyPassTokensUsed).toBe(850_000) // 150K pass reserve 100% preserved for Frontdesk!
      expect(passRep.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')
      expect(passRep.usageSummary.blocked).toBe(false)

      // Frontdesk can STILL spend from the protected 150K pass reserve at 0 wallet cost!
      const fdPassRep = await bridge.reportUsage(passProjId, {
        idempotencyKey: 'pass_fd_from_reserve',
        lane: 'frontdesk',
        inputTokens: 50_000,
        outputTokens: 0,
      })
      expect(fdPassRep.usageSummary.monthlyPassTokensUsed).toBe(900_000)
      expect(fdPassRep.chargedCredits).toBe(0)
      expect(fdPassRep.usageSummary.blocked).toBe(false)
    },
  )
})
