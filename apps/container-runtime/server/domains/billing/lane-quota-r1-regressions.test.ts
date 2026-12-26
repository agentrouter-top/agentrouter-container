import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '../../../../../packages/agent-bridge/src/client.ts'
import { startContainerRuntime } from '../../index.ts'
import { computeDualPoolUsageSettlement, DEFAULT_LANE_QUOTA_POLICY } from './lane-quota-engine.ts'

describe('PR #94 Round 1 Red-Team Regressions (P0-1, P0-2, P0-3, P1-5, P1-6)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(envOverrides: Record<string, string>) {
    const prevPoolMax = process.env.PG_POOL_MAX
    process.env.PG_POOL_MAX = '1'
    const pglite = new PGlite()
    await pglite.waitReady
    const sock = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
    await sock.start()
    const port = sock.getServerConn().match(/:(\d+)$/)?.[1]
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-dual-r1-'))
    const bridgeToken = 'brg_r1_test'
    const adminToken = 'adm_r1_test'
    const runtime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: `postgres://postgres@127.0.0.1:${port}/postgres`,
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
      FRONTDESK_RESERVE_CREDITS: '1000',
      SSE_POLL_INTERVAL_MS: '60000',
      ...envOverrides,
    })
    cleanups.push(async () => {
      await runtime.close()
      await sock.stop()
      await pglite.close()
      await rm(storageDir, { recursive: true, force: true })
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    })
    const bridge = new AgentBridgeClient({ baseUrl: runtime.baseUrl, token: bridgeToken, agentId: 'r1-agent' })
    return { runtime, baseUrl: runtime.baseUrl, bridge, bridgeToken, adminToken }
  }

  it('P1-5 unit: preserves prior Frontdesk unpaid debt without laundering it into worker_arrears_credits', () => {
    const s1 = computeDualPoolUsageSettlement({
      deltaProtectedBillable: 50_000,
      deltaGatedBillable: 0,
      subTotal: 0,
      subRemaining: 0,
      balanceBefore: 100,
      payerType: 'personal',
      effectiveIncluded: 0,
      prevNonPassBillable: 0,
      prevCreditsCharged: 0,
      prevWorkerArrears: 0,
      overageMode: 'metered_overage',
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      policy: DEFAULT_LANE_QUOTA_POLICY,
    })
    expect(s1.protectedChargeNow).toBe(100)
    expect(s1.balanceAfter).toBe(0)
    expect(s1.nextWorkerArrears).toBe(0)

    const s2 = computeDualPoolUsageSettlement({
      deltaProtectedBillable: 0,
      deltaGatedBillable: 20_000,
      subTotal: 0,
      subRemaining: 0,
      balanceBefore: 0,
      payerType: 'personal',
      effectiveIncluded: 0,
      prevNonPassBillable: 50_000,
      prevCreditsCharged: 100,
      prevWorkerArrears: 0,
      overageMode: 'metered_overage',
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 100,
      policy: DEFAULT_LANE_QUOTA_POLICY,
    })
    expect(s2.newWorkerArrearsDelta).toBe(200)
    expect(s2.nextWorkerArrears).toBe(200)
  })

  it('P0-1a: stops 4-worker concurrency stampede on hard_stop token pool', async () => {
    const { baseUrl, bridge } = await bootRuntime({
      USAGE_QUOTA_INCLUDED_TOKENS: '100000',
      USAGE_QUOTA_OVERAGE_MODE: 'hard_stop',
      LANE_QUOTA_POLICY_JSON: JSON.stringify({
        tokenPoolReserveBps: 2500,
        workerLeaseTokens: 30_000,
      }),
    })
    const projId = ((await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'hs_user' },
        body: JSON.stringify({ title: 'Hard Stop Stampede' }),
      })
    ).json()) as { project: { id: string } }).project.id

    // 100K included, 25K reserve => 75K worker spendable; use 45K => 30K remaining (exactly 1 lease!)
    await bridge.reportUsage(projId, { idempotencyKey: 'hs_u1', lane: 'worker', inputTokens: 45_000, outputTokens: 0 })
    const results = await Promise.all(
      [1, 2, 3, 4].map((i) =>
        bridge.acquireWorkerLease(projId, { dispatchId: `hs_d_${i}`, lane: 'worker', estimatedTokens: 30_000 }),
      ),
    )
    const admitted = results.filter((r) => r.admitted)
    const denied = results.filter((r) => !r.admitted)
    expect(admitted).toHaveLength(1)
    expect(admitted[0]!.poolSource).toBe('project_included')
    expect(admitted[0]!.reservedTokens).toBe(30_000)
    expect(denied).toHaveLength(3)
    expect(denied.every((r) => r.reason === 'frontdesk_reserve_protected')).toBe(true)
  })

  it('P0-1b, P0-2, P1-6: Pass->Wallet spillover, all 4 bulk-write bypasses closed, and idempotent replay preserves laneQuota', async () => {
    const { baseUrl, bridge, bridgeToken, adminToken } = await bootRuntime({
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
      LANE_QUOTA_POLICY_JSON: JSON.stringify({
        reserveCredits: 1000,
        workerLeaseCredits: 200,
        workerLeaseTokens: 30_000,
        tokenPoolReserveBps: 1500,
        protectedLaneMaxWriteBytesWhenGated: 16_384,
      }),
    })

    // P0-1b: 1M pass (810K used -> 40K worker pass left) + ¥200 wallet -> W1 takes pass, W2 spills over to wallet!
    const spillUser = 'spill_user'
    await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ subject: spillUser, amountCredits: 20_000, reason: 'Wallet' }),
    })
    expect(
      (
        await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': spillUser },
          body: JSON.stringify({ planId: 'pass_1m', simulated: true }),
        })
      ).status,
    ).toBe(201)
    const spillProj = ((await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': spillUser },
        body: JSON.stringify({ title: 'Pass Spillover' }),
      })
    ).json()) as { project: { id: string } }).project.id
    await bridge.reportUsage(spillProj, { idempotencyKey: 'sp_810k', lane: 'worker', inputTokens: 810_000, outputTokens: 0 })

    const w1 = await bridge.acquireWorkerLease(spillProj, { dispatchId: 'sp_w1', lane: 'worker', estimatedTokens: 30_000 })
    const w2 = await bridge.acquireWorkerLease(spillProj, { dispatchId: 'sp_w2', lane: 'worker', estimatedTokens: 30_000 })
    expect(w1.admitted).toBe(true)
    expect(w1.poolSource).toBe('monthly_pass')
    expect(w2.admitted).toBe(true)
    expect(w2.poolSource).toBe('wallet')
    expect(w2.reservedCredits).toBe(200)

    // P0-2 + P1-6: reserve_only user with ¥8.00 (800 cr)
    const guardUser = 'guard_r1_user'
    await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ subject: guardUser, amountCredits: 800, reason: 'Inside floor' }),
    })
    const guardProj = ((await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': guardUser },
        body: JSON.stringify({ title: 'Guard Anti-Bypass' }),
      })
    ).json()) as { project: { id: string } }).project.id

    const big20k = 'A'.repeat(20_480)
    const putFile = (filePath: string, content: string, laneHeader?: string) =>
      fetch(`${baseUrl}/api/bridge/v1/projects/${guardProj}/space/files`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridgeToken}`,
          ...(laneHeader ? { 'X-Agent-Lane': laneHeader } : {}),
        },
        body: JSON.stringify({ area: 'deliverables', path: filePath, content }),
      })

    // Root README.md IS exempt; sub/README.md, missing header, 'single', spoofed unleased 'worker' ALL blocked 402!
    expect((await putFile('README.md', big20k, 'frontdesk')).status).toBe(201)
    expect((await putFile('sub/README.md', big20k, 'frontdesk')).status).toBe(402)
    expect((await putFile('omit.md', big20k)).status).toBe(402)
    expect((await putFile('single.md', big20k, 'single')).status).toBe(402)
    expect((await putFile('spoof-worker.md', big20k, 'worker')).status).toBe(402)

    // Stub + PATCH > 16KB is ALSO blocked 402!
    const stubRes = await putFile('patch-target.md', 'STUB', 'frontdesk')
    expect(stubRes.status).toBe(201)
    const stubFileId = ((await stubRes.json()) as { file: { id: string } }).file.id
    const patchRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${guardProj}/space/files/${stubFileId}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Agent-Lane': 'frontdesk',
      },
      body: JSON.stringify({
        createWorkingCopy: true,
        targetPath: 'working-drafts/patch-target.md',
        edits: [{ target: 'STUB', replacement: big20k }],
      }),
    })
    expect(patchRes.status).toBe(402)

    // P1-6: Idempotent replay of POST /usage preserves laneQuota + workerArrearsCredits!
    const firstRep = await bridge.reportUsage(guardProj, {
      idempotencyKey: 'replay_wk_500',
      lane: 'worker',
      inputTokens: 50_000,
      outputTokens: 0,
    })
    expect(firstRep.deduplicated).toBe(false)
    expect(firstRep.usageSummary.workerArrearsCredits).toBe(500)
    expect(firstRep.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')

    const replayRep = await bridge.reportUsage(guardProj, {
      idempotencyKey: 'replay_wk_500',
      lane: 'worker',
      inputTokens: 50_000,
      outputTokens: 0,
    })
    expect(replayRep.deduplicated).toBe(true)
    expect(replayRep.usageSummary.workerArrearsCredits).toBe(500)
    expect(replayRep.usageSummary.laneQuota?.workerQuotaState).toBe('reserve_only')
    expect(replayRep.project.usageSummary?.laneQuota?.workerQuotaState).toBe('reserve_only')
  })

  it('P0-3: supports 3-lane custom vertical apps end-to-end (usage, perLaneFairUseDailyCaps, arrears repayment)', async () => {
    const { baseUrl, bridge, adminToken } = await bootRuntime({
      LANE_QUOTA_POLICY_JSON: JSON.stringify({
        reserveCredits: 1000,
        protectedLanes: ['advisor'],
        gatedLanes: ['batch_drafter', 'auditor'],
        perLaneFairUseDailyCaps: { auditor: 50_000 },
      }),
    })
    const user = 'custom3_user'
    await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
      body: JSON.stringify({ subject: user, amountCredits: 1300, reason: 'Seed' }),
    })
    const projId = ((await (
      await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': user },
        body: JSON.stringify({ title: '3-Lane Vertical App' }),
      })
    ).json()) as { project: { id: string } }).project.id

    // Acquire auditor lease -> report 50K tokens on custom lane 'auditor' -> charges 300, isolates 200 arrears on 'auditor'
    const lease1 = await bridge.acquireWorkerLease(projId, { dispatchId: 'aud_1', lane: 'auditor' })
    expect(lease1.admitted).toBe(true)
    const rep = await bridge.reportUsage(projId, {
      idempotencyKey: 'aud_rep_1',
      lane: 'auditor',
      inputTokens: 50_000,
      outputTokens: 0,
      metadata: { dispatchId: 'aud_1' },
    })
    expect(rep.chargedCredits).toBe(300)
    expect(rep.usageSummary.workerArrearsCredits).toBe(200)
    expect(rep.usageSummary.usageByLane?.auditor?.arrearsCredits).toBe(200)

    // Top up ¥20 (+2000 cr) -> settles 200 arrears directly on 'auditor' with ZERO phantom 'worker' key!
    await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': user },
      body: JSON.stringify({ amountCredits: 2000, idempotencyKey: 'custom3_topup_1' }),
    })
    const usageResp = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${projId}/usage`, { headers: { 'X-Subject': user } })
    ).json()) as {
      usageSummary: { workerArrearsCredits?: number; usageByLane?: Record<string, { arrearsCredits?: number; creditsCharged?: number }> }
      history: Array<{ lane: string | null }>
    }
    expect(usageResp.usageSummary.workerArrearsCredits).toBe(0)
    expect(usageResp.usageSummary.usageByLane?.auditor?.arrearsCredits).toBe(0)
    expect(usageResp.usageSummary.usageByLane?.auditor?.creditsCharged).toBe(500)
    expect(usageResp.usageSummary.usageByLane?.worker).toBeUndefined()
    expect(usageResp.history[0]?.lane).toBe('auditor')

    // Next auditor lease hits perLaneFairUseDailyCaps (50K / 50K used) and is DENIED while batch_drafter is still admitted!
    const lease2 = await bridge.acquireWorkerLease(projId, { dispatchId: 'aud_2', lane: 'auditor' })
    expect(lease2.admitted).toBe(false)
    expect(lease2.reason).toBe('lane_fair_use_daily_cap')
    const leaseBatch = await bridge.acquireWorkerLease(projId, { dispatchId: 'bd_1', lane: 'batch_drafter' })
    expect(leaseBatch.admitted).toBe(true)
  })
})
