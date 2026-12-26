// Functional & Live Integration Suite for Substrate Operator Control Plane v1:
// Covers RT-08, RT-12, RT-13, RT-14, Pulse frontdesk/worker cache-hit breakdown,
// Fleet Live executor PID/stale detection, Legacy Concierge audit unification, and Audit pagination.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  OperatorAuditListResponseSchema,
  OperatorFleetLiveResponseSchema,
  OperatorGrantCreditsResponseSchema,
  OperatorPatchProjectControlResponseSchema,
  OperatorPatchUserOverridesResponseSchema,
  OperatorUserPulseResponseSchema,
  ProjectSchema,
} from '@agentrouter-top/container-protocol'
import { startContainerRuntime } from '../../index.ts'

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

describe('Operator Control Plane v1 — End-to-End Integration (RT-08, RT-12, RT-13, RT-14)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('RT-08: credit grant/debit idempotency replay, 409 hash conflict, 402 debit overdraft, and audit pagination', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-idem-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const opToken = 'ar_op_idem_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'ar_brg_idem_tok',
      OPERATOR_TOKEN: opToken,
      AUTH_MODE: 'dev_header',
      STARTER_GRANT_CREDITS: '500',
      BILLING_MODE: 'payg',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // Unknown subject -> 404 user_not_found
    const unknownRes = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_ghost/pulse`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(unknownRes.status).toBe(404)

    // 1st credit grant (must NOT trigger starter grant — grantStarter: false!)
    const g1 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 500,
        reason: 'Pilot grant #1',
        idempotencyKey: 'k1',
      }),
    })
    expect(g1.status).toBe(201)
    const g1Json = OperatorGrantCreditsResponseSchema.parse(await g1.json())
    expect(g1Json.deduplicated).toBe(false)
    expect(g1Json.balanceBeforeCredits).toBe(0)
    expect(g1Json.balanceAfterGrantCredits).toBe(500)

    // 2nd identical call -> 200 deduplicated: true, balance still 500, still 1 audit row
    const g2 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 500,
        reason: 'Pilot grant #1',
        idempotencyKey: 'k1',
      }),
    })
    expect(g2.status).toBe(200)
    const g2Json = OperatorGrantCreditsResponseSchema.parse(await g2.json())
    expect(g2Json.deduplicated).toBe(true)
    expect(g2Json.auditEntry.id).toBe(g1Json.auditEntry.id)

    // 3rd call with same idempotencyKey but different amount -> 409 idempotency_key_conflict
    const g3 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 900,
        reason: 'Pilot grant #1',
        idempotencyKey: 'k1',
      }),
    })
    expect(g3.status).toBe(409)
    expect(((await g3.json()) as { error: { code: string } }).error.code).toBe(
      'idempotency_key_conflict',
    )

    // R1 P1-2: Same idempotencyKey with flipped direction (credit -> debit) -> 409 idempotency_key_conflict (0 debit!)
    const gFlip = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 500,
        direction: 'debit',
        reason: 'Pilot grant #1',
        idempotencyKey: 'k1',
      }),
    })
    expect(gFlip.status).toBe(409)
    expect(((await gFlip.json()) as { error: { code: string } }).error.code).toBe(
      'idempotency_key_conflict',
    )
    const balAfterFlip = await runtime.store.pool.query(
      `SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_alice'`,
    )
    expect(Number(balAfterFlip.rows[0]?.balance_credits)).toBe(500)

    // Concurrent Promise.all credit vs debit race on isolated subject usr_race_idem with identical idempotencyKey
    // -> exactly 1 succeeds (201), 1 conflicts (409), and balance changes by only 1 operation!
    const seedRace = await fetch(
      `${runtime.baseUrl}/api/operator/v1/users/usr_race_idem/credits/grant`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
        body: JSON.stringify({ amountCredits: 200, reason: 'Seed race wallet' }),
      },
    )
    expect(seedRace.status).toBe(201)
    const [raceA, raceB] = await Promise.all([
      fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_race_idem/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
        body: JSON.stringify({
          amountCredits: 100,
          direction: 'credit',
          reason: 'Concurrent race test',
          idempotencyKey: 'race-dir-1',
        }),
      }),
      fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_race_idem/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
        body: JSON.stringify({
          amountCredits: 100,
          direction: 'debit',
          reason: 'Concurrent race test',
          idempotencyKey: 'race-dir-1',
        }),
      }),
    ])
    expect([raceA.status, raceB.status].sort()).toEqual([201, 409])
    const balanceAfterRace = Number(
      (
        await runtime.store.pool.query(
          `SELECT balance_credits FROM credit_accounts WHERE subject = 'usr_race_idem'`,
        )
      ).rows[0]?.balance_credits,
    )
    expect(balanceAfterRace === 300 || balanceAfterRace === 100).toBe(true)

    // Debit adjustment (valid + overdraft 402)
    const d1 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 200,
        direction: 'debit',
        reason: 'Correct duplicate promo',
      }),
    })
    expect(d1.status).toBe(201)
    const d1Json = OperatorGrantCreditsResponseSchema.parse(await d1.json())
    expect(d1Json.balanceAfterGrantCredits).toBe(300)
    expect(d1Json.auditEntry.action).toBe('credits.adjust')

    const d2 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_alice/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        amountCredits: 999,
        direction: 'debit',
        reason: 'Overdraft attempt',
      }),
    })
    expect(d2.status).toBe(402)

    // Audit pagination via both `/audit` and `/audit-logs` alias
    const aud1 = await fetch(`${runtime.baseUrl}/api/operator/v1/audit?targetId=usr_alice&limit=1`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(aud1.status).toBe(200)
    const aud1Json = OperatorAuditListResponseSchema.parse(await aud1.json())
    expect(aud1Json.items.length).toBe(1)
    expect(aud1Json.pagination.hasMore).toBe(true)
    expect(aud1Json.pagination.nextBeforeSeq).toBe(aud1Json.items[0]!.seq)

    const aud2 = await fetch(
      `${runtime.baseUrl}/api/operator/v1/audit-logs?targetId=usr_alice&limit=5&beforeSeq=${aud1Json.pagination.nextBeforeSeq}`,
      { headers: { Authorization: `Bearer ${opToken}` } },
    )
    expect(aud2.status).toBe(200)
    const aud2Json = OperatorAuditListResponseSchema.parse(await aud2.json())
    expect(aud2Json.items.length).toBe(1)
    expect(aud2Json.items[0]!.action).toBe('credits.grant')
  })

  it('RT-13: hot overrides take effect immediately without restart (maxActiveProjects, dailyTokenCapExempt, autoRelease, PR #94 laneQuotaOverride)', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-hot-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const opToken = 'ar_op_hot_tok'
    const bridgeToken = 'ar_brg_hot_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: opToken,
      AUTH_MODE: 'dev_header',
      MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
      DELIVERY_RELEASE_MODE: 'manual_release',
      AUTO_RELEASE_SUBJECTS: 'usr_revoked',
      DAILY_ACCOUNT_TOKEN_CAP: '1000',
      RATE_LIMIT_TURNS_PER_MINUTE: '100',
      RATE_LIMIT_IP_TURNS_PER_MINUTE: '100',
      CONCURRENT_TURN_LOCK_ENABLED: 'false',
      USAGE_QUOTA_ENABLED: 'true',
      USAGE_QUOTA_INCLUDED_TOKENS: '5000',
      USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
      USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
      USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
      FRONTDESK_RESERVE_CREDITS: '1000',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // (a) Create 1st project (manual_release by default), 2nd hits active_project_limit_reached (403)
    const p1Res = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_hot' },
      body: JSON.stringify({ title: 'Project 1' }),
    })
    expect(p1Res.status).toBe(201)
    const { project: p1 } = (await p1Res.json()) as { project: { id: string; deliveryReleaseMode: string } }
    expect(p1.deliveryReleaseMode).toBe('manual_release')

    const p2Blocked = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_hot' },
      body: JSON.stringify({ title: 'Project 2' }),
    })
    expect(p2Blocked.status).toBe(403)
    await runtime.accessGate.flushPendingGateWrites()

    // Hot-override maxActiveProjects=3 & autoRelease=true without restart!
    const ov1 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        maxActiveProjects: 3,
        autoRelease: true,
        reason: 'Pilot VIP upgrade',
      }),
    })
    expect(ov1.status).toBe(200)
    const ov1Json = OperatorPatchUserOverridesResponseSchema.parse(await ov1.json())
    expect(ov1Json.overrides.effective.maxActiveProjects).toBe(3)
    expect(ov1Json.overrides.effective.deliveryReleaseModeDefault).toBe('auto')

    // (a) & (c) 2nd project now succeeds immediately AND gets deliveryReleaseMode='auto'!
    // R1 P1-3 Forward: /me AND pre-existing manual_release project p1 worker-lease MUST also see 'auto' immediately!
    const meHotAfter = (await (
      await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        headers: { 'X-Subject': 'usr_hot' },
      })
    ).json()) as { deliveryReleaseMode: string }
    expect(meHotAfter.deliveryReleaseMode).toBe('auto')

    const leaseP1Auto = (await (
      await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p1.id}/worker-leases/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ dispatchId: 'dsp_p1_hot_auto', lane: 'worker' }),
      })
    ).json()) as { admitted: boolean; reason: string }
    expect(leaseP1Auto.reason).not.toBe('manual_release_mode')
    expect(leaseP1Auto.admitted).toBe(true)
    // Release the probe lease so activeWorkerLeases reflects only the Tier-1 lease tested below
    const releaseP1Auto = await fetch(
      `${runtime.baseUrl}/api/bridge/v1/projects/${p1.id}/worker-leases/dsp_p1_hot_auto/release`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ status: 'released' }),
      },
    )
    expect(releaseP1Auto.status).toBe(200)

    // R1 P1-3 Reverse: AUTO_RELEASE_SUBJECTS=usr_revoked + PATCH /overrides { autoRelease: false }
    // must immediately switch BOTH /me AND pre-existing manual_release project worker-lease back to 'manual_release'!
    const revPrjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_revoked' },
      body: JSON.stringify({ title: 'Revoked User Project' }),
    })
    const { project: revPrj } = (await revPrjRes.json()) as { project: { id: string } }
    await runtime.store.pool.query(
      `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
      [revPrj.id],
    )
    const meRevBefore = (await (
      await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        headers: { 'X-Subject': 'usr_revoked' },
      })
    ).json()) as { deliveryReleaseMode: string }
    expect(meRevBefore.deliveryReleaseMode).toBe('auto')

    await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_revoked/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ autoRelease: false, reason: 'Revoke env autoRelease live' }),
    })
    const meRevAfter = (await (
      await fetch(`${runtime.baseUrl}/api/container/v1/me`, {
        headers: { 'X-Subject': 'usr_revoked' },
      })
    ).json()) as { deliveryReleaseMode: string }
    expect(meRevAfter.deliveryReleaseMode).toBe('manual_release')

    const leaseRevBlocked = (await (
      await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${revPrj.id}/worker-leases/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ dispatchId: 'dsp_rev_blocked', lane: 'worker' }),
      })
    ).json()) as { admitted: boolean; reason: string }
    expect(leaseRevBlocked.admitted).toBe(false)
    expect(leaseRevBlocked.reason).toBe('manual_release_mode')

    const p2Ok = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_hot' },
      body: JSON.stringify({ title: 'Project 2 VIP' }),
    })
    expect(p2Ok.status).toBe(201)
    const { project: p2 } = (await p2Ok.json()) as { project: { id: string; deliveryReleaseMode: string } }
    expect(p2.deliveryReleaseMode).toBe('auto')

    // (b) Seed 2000 daily billable tokens across frontdesk & worker lanes -> hits DAILY_QUOTA_EXCEEDED (429)
    await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p2.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        idempotencyKey: 'u-fd-1',
        lane: 'frontdesk',
        inputTokens: 1000,
        cacheReadTokens: 3000,
        outputTokens: 200,
        turnCount: 1,
      }),
    })
    await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p2.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        idempotencyKey: 'u-wk-1',
        lane: 'worker',
        inputTokens: 800,
        cacheReadTokens: 200,
        outputTokens: 100,
        turnCount: 1,
      }),
    })

    const msgBlocked = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${p2.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_hot' },
      body: JSON.stringify({ body: 'Should hit daily token cap' }),
    })
    expect(msgBlocked.status).toBe(429)

    // Hot-override dailyTokenCapExempt=true -> next message succeeds immediately!
    const ov2 = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        dailyTokenCapExempt: true,
        reason: 'Exempt pilot from daily cap',
      }),
    })
    expect(ov2.status).toBe(200)

    const msgOk = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${p2.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_hot' },
      body: JSON.stringify({ body: 'Now exempt from daily cap' }),
    })
    expect(msgOk.status).toBe(201)

    // (d) Live PR #94 Tier-1 integration: consume included tokens on p2, grant 800 credits
    // (below default 1000 reserve -> reserve_only & worker lease denied), then lower
    // laneQuotaOverride.reserveCredits=500 -> worker lease admitted immediately!
    await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p2.id}/usage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        idempotencyKey: 'u-wk-exhaust-included',
        lane: 'worker',
        inputTokens: 4000,
        cacheReadTokens: 0,
        outputTokens: 0,
        turnCount: 1,
      }),
    })
    await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/credits/grant`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({ amountCredits: 800, reason: 'Fund pilot wallet' }),
    })
    const leaseBefore = (await (
      await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p2.id}/worker-leases/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ dispatchId: 'dsp_tier1_before', lane: 'worker' }),
      })
    ).json()) as { admitted: boolean; workerQuotaState: string }
    expect(leaseBefore.admitted).toBe(false)
    expect(leaseBefore.workerQuotaState).toBe('reserve_only')

    const pulseBefore = OperatorUserPulseResponseSchema.parse(
      await (
        await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/pulse`, {
          headers: { Authorization: `Bearer ${opToken}` },
        })
      ).json(),
    )
    expect(pulseBefore.billing.laneQuota.targetReserveCredits).toBe(1000)
    expect(pulseBefore.billing.laneQuota.workerSpendableCredits).toBe(0)
    // Verify frontdesk vs worker cacheHitRatio breakdown in pulse
    expect(pulseBefore.billing.usageBreakdown.today.frontdesk.cacheHitRatio).toBe(0.75)
    expect(pulseBefore.billing.usageBreakdown.today.worker.cacheHitRatio).toBeGreaterThan(0)

    const ovLane = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        laneQuotaOverride: { reserveCredits: 500 },
        reason: 'Lower reserve floor for pilot',
      }),
    })
    expect(ovLane.status).toBe(200)

    const leaseAfter = (await (
      await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${p2.id}/worker-leases/acquire`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ dispatchId: 'dsp_tier1_after', lane: 'worker' }),
      })
    ).json()) as { admitted: boolean; workerQuotaState: string }
    expect(leaseAfter.admitted).toBe(true)

    const pulseAfter = OperatorUserPulseResponseSchema.parse(
      await (
        await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/pulse`, {
          headers: { Authorization: `Bearer ${opToken}` },
        })
      ).json(),
    )
    expect(pulseAfter.billing.laneQuota.policySource).toBe('account_override')
    expect(pulseAfter.billing.laneQuota.targetReserveCredits).toBe(500)
    expect(pulseAfter.billing.laneQuota.workerSpendableCredits).toBeGreaterThan(0)
    expect(pulseAfter.billing.laneQuota.activeWorkerLeases).toBe(1)

    // Clear laneQuotaOverride back to null -> reverts cleanly to env_override (1000)!
    const ovClear = await fetch(`${runtime.baseUrl}/api/operator/v1/users/usr_hot/overrides`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        laneQuotaOverride: null,
        reason: 'Revert lane quota to default',
      }),
    })
    expect(ovClear.status).toBe(200)
    const ovClearJson = OperatorPatchUserOverridesResponseSchema.parse(await ovClear.json())
    expect(ovClearJson.overrides.laneQuotaOverride).toBeNull()
    expect(ovClearJson.overrides.effective.laneQuotaSource).toBe('env_override')
  })

  it('RT-12, RT-14, Fleet Live stale executor PID & legacy Concierge release-mode audit unification', async () => {
    const db = await createTestDb()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-op-fleet-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const opToken = 'ar_op_fleet_tok'
    const bridgeToken = 'ar_brg_fleet_tok'
    const runtime = await startContainerRuntime({
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: opToken,
      AUTH_MODE: 'dev_header',
      OPERATOR_SUBJECTS: 'usr_concierge_op',
      CONCURRENT_TURN_LOCK_ENABLED: 'true',
      RATE_LIMIT_TURNS_PER_MINUTE: '1',
      RATE_LIMIT_IP_TURNS_PER_MINUTE: '1000',
      ACCESS_GATE_EVENT_COALESCE_MS: '5000',
      ACCESS_GATE_EVENTS_RETENTION_DAYS: '7',
      ACCESS_GATE_EVENTS_MAX_ROWS: '1000',
      AR_EXECUTOR_ONLINE_TTL_MS: '60000',
      TELEMETRY_FLUSH_INTERVAL_MS: '0',
      BUSINESS_SYNC_INTERVAL_MS: '0',
    })
    cleanups.push(() => runtime.close())

    // Create project & pin stale Watch claim + running studio_status + worker lease + in-flight turn lock
    const pRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_stuck' },
      body: JSON.stringify({ title: 'Stuck Project' }),
    })
    const { project } = (await pRes.json()) as { project: { id: string } }

    await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({ agentId: 'watch-dead-1', executorId: 'watch-dead-1', leaseTtlSeconds: 600 }),
    })
    await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/studio-status`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({ state: 'running', coordinatorStage: 'triaging' }),
    })
    await runtime.store.pool.query(
      `INSERT INTO worker_dispatch_leases (id, wallet_subject, billing_account_id, project_id, dispatch_id, lane, pool_source, reserved_credits, reserved_tokens, status, expires_at)
       VALUES ('wls_stuck_1', 'usr_stuck', 'bac_stuck', $1, 'dsp_stuck_1', 'worker', 'free_pilot', 0, 0, 'active', NOW() + INTERVAL '10 minutes')`,
      [project.id],
    )
    runtime.accessGate.markTurnInFlight(project.id)

    // Verify customer is blocked by CONCURRENT_TURN_ACTIVE (429)
    const blockedTurn = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_stuck' },
      body: JSON.stringify({ body: 'Blocked while stuck' }),
    })
    expect(blockedTurn.status).toBe(429)

    // RT-14: Release stale lease + archive atomically (status stays ProjectStatusSchema-valid!)
    const ctrl1 = await fetch(`${runtime.baseUrl}/api/operator/v1/projects/${project.id}/control`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        releaseStaleLease: true,
        status: 'archived',
        reason: 'Executor host SIGKILLed; unstick and archive',
      }),
    })
    expect(ctrl1.status).toBe(200)
    const ctrl1Json = OperatorPatchProjectControlResponseSchema.parse(await ctrl1.json())
    expect(ctrl1Json.releasedStaleLease).toBe(true)
    expect(ctrl1Json.releasedWorkerLeasesCount).toBe(1)
    expect(ctrl1Json.project.claimedBy).toBeNull()
    expect(ctrl1Json.project.preferredExecutorId).toBeNull()
    expect(ctrl1Json.project.studioState).toBe('idle')
    expect(ctrl1Json.project.archived).toBe(true)
    expect(ctrl1Json.project.archivedAt).not.toBeNull()
    expect(ProjectSchema.shape.status.safeParse(ctrl1Json.project.status).success).toBe(true)

    // Reopen project with status='in_progress' & deliveryReleaseMode='auto'
    const ctrl2 = await fetch(`${runtime.baseUrl}/api/operator/v1/projects/${project.id}/control`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${opToken}` },
      body: JSON.stringify({
        status: 'in_progress',
        deliveryReleaseMode: 'auto',
        reason: 'Reopen for follow-up',
      }),
    })
    expect(ctrl2.status).toBe(200)
    const ctrl2Json = OperatorPatchProjectControlResponseSchema.parse(await ctrl2.json())
    expect(ctrl2Json.project.status).toBe('in_progress')
    expect(ctrl2Json.project.archived).toBe(false)
    expect(ctrl2Json.project.archivedAt).toBeNull()

    // Watch can immediately reclaim & customer message succeeds (turn lock cleared!)
    const reclaim = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({ agentId: 'watch-alive-2', executorId: 'watch-alive-2', leaseTtlSeconds: 300 }),
    })
    expect(reclaim.status).toBe(200)

    // Legacy Concierge release-mode route writes immutable audit entry with actorKind='legacy_concierge'
    const legRes = await fetch(
      `${runtime.baseUrl}/api/container/v1/operator/projects/${project.id}/release-mode`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'usr_concierge_op' },
        body: JSON.stringify({ deliveryReleaseMode: 'manual_release' }),
      },
    )
    expect(legRes.status).toBe(200)
    const legAudit = await runtime.store.pool.query(
      `SELECT actor, actor_kind, reason FROM operator_audit_logs
       WHERE target_id = $1 AND actor_kind = 'legacy_concierge'`,
      [project.id],
    )
    expect(legAudit.rows.length).toBe(1)
    expect(legAudit.rows[0]?.reason).toBe('concierge_ui_release_mode_toggle')

    // Executor heartbeat with PID/runner/bridgeVersion + stale executor detection
    const hbRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/executors/heartbeat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        executorId: 'watch-live-node',
        activeRuns: 2,
        maxConcurrent: 4,
        status: 'online',
        pid: 42424,
        runner: 'agy',
        bridgeVersion: '0.1.0',
      }),
    })
    expect(hbRes.status).toBe(200)
    await runtime.store.pool.query(
      `INSERT INTO bridge_executors (executor_id, last_seen_at, active_runs, max_concurrent, status, pid, runner, bridge_version)
       VALUES ('watch-stale-sigkill', NOW() - INTERVAL '5 minutes', 1, 3, 'online', 99999, 'agy', '0.1.0')`,
    )

    // RT-12: Trigger 500 rapid 429 RATE_LIMIT_EXCEEDED hits within 1s + test 7-day pruning
    for (let i = 0; i < 500; i += 1) {
      runtime.accessGate.recordExternalGateBlock({
        code: 'RATE_LIMIT_EXCEEDED',
        status: 429,
        subjectId: 'usr_flood',
        projectId: project.id,
        scope: 'account',
        current: 1,
        limit: 1,
      })
    }
    await runtime.accessGate.flushPendingGateWrites()

    const floodDbCount = await runtime.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM access_gate_events WHERE subject = 'usr_flood' AND code = 'RATE_LIMIT_EXCEEDED'`,
    )
    expect(Number(floodDbCount.rows[0]?.cnt)).toBe(1) // Coalesced to 1 DB row per 5s window!

    // Seed 50 aged rows (10 days old) and prune
    for (let i = 0; i < 50; i += 1) {
      await runtime.store.pool.query(
        `INSERT INTO access_gate_events (container_id, subject, code, http_status, scope, created_at)
         VALUES ($1, 'usr_old', 'RATE_LIMIT_EXCEEDED', 429, 'account', NOW() - INTERVAL '10 days')`,
        [runtime.config.container.id],
      )
    }
    const pruned = await runtime.accessGate.pruneAccessGateEvents()
    expect(pruned.deletedExpired).toBe(50)
    const remainingOld = await runtime.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM access_gate_events WHERE subject = 'usr_old'`,
    )
    expect(Number(remainingOld.rows[0]?.cnt)).toBe(0)

    // Verify ACCESS_GATE_EVENTS_MAX_ROWS (1000) overflow pruning deletes oldest rows cleanly
    await runtime.store.pool.query(
      `INSERT INTO access_gate_events (container_id, subject, code, http_status, scope, created_at)
       SELECT $1, 'usr_cap_' || g, 'RATE_LIMIT_EXCEEDED', 429, 'account', NOW()
       FROM generate_series(1, 1005) AS g`,
      [runtime.config.container.id],
    )
    const prunedOverflow = await runtime.accessGate.pruneAccessGateEvents()
    expect(prunedOverflow.deletedOverflow).toBeGreaterThanOrEqual(5)
    const totalAfterPrune = await runtime.store.pool.query(
      `SELECT COUNT(*)::int AS cnt FROM access_gate_events`,
    )
    expect(Number(totalAfterPrune.rows[0]?.cnt)).toBeLessThanOrEqual(1000)

    // Verify access_gate_events schema contains zero IP/header/body columns
    const colsRes = await runtime.store.pool.query(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'access_gate_events'`,
    )
    const colNames = colsRes.rows.map((r) => String(r.column_name))
    expect(colNames).not.toContain('client_ip')
    expect(colNames).not.toContain('ip')
    expect(colNames).not.toContain('headers')
    expect(colNames).not.toContain('body')

    // Fleet Live reflects exact 500+ 429s AND live + stale executor PIDs!
    const fleetRes = await fetch(`${runtime.baseUrl}/api/operator/v1/fleet/live`, {
      headers: { Authorization: `Bearer ${opToken}` },
    })
    expect(fleetRes.status).toBe(200)
    const fleet = OperatorFleetLiveResponseSchema.parse(await fleetRes.json())
    expect(fleet.recentErrors.gate429).toBeGreaterThanOrEqual(500)
    expect(fleet.recentErrors.byCode.RATE_LIMIT_EXCEEDED).toBeGreaterThanOrEqual(500)

    const liveExec = fleet.executors.items.find((e) => e.executorId === 'watch-live-node')
    expect(liveExec?.status).toBe('online')
    expect(liveExec?.stale).toBe(false)
    expect(liveExec?.pid).toBe(42424)
    expect(liveExec?.runner).toBe('agy')

    const staleExec = fleet.executors.items.find((e) => e.executorId === 'watch-stale-sigkill')
    expect(staleExec?.reportedStatus).toBe('online')
    expect(staleExec?.status).toBe('offline')
    expect(staleExec?.stale).toBe(true)
    expect(staleExec?.pid).toBe(99999)
  })
})
