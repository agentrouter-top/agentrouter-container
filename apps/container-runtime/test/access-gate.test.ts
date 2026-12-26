import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { loadRuntimeConfig } from '../server/config.ts'
import { startContainerRuntime } from '../server/index.ts'

// @ts-expect-error Untyped browser ESM module tested in Node
import { apiFetchWithRetry, isRetryableApiError } from '../web/modules/api.js'

async function startTempPg() {
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const socketServer = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Failed to parse PGLiteSocketServer port')
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await db.close()
    },
  }
}

function makeJsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k: string) => (k.toLowerCase() === 'content-type' ? 'application/json' : null),
    },
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

function parseWarnEvents(spy: ReturnType<typeof vi.spyOn>): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = []
  for (const call of spy.mock.calls) {
    const first = call[0]
    if (typeof first !== 'string') continue
    try {
      const parsed = JSON.parse(first) as Record<string, unknown>
      if (parsed && typeof parsed === 'object') out.push(parsed)
    } catch {
      // ignore non-JSON warnings
    }
  }
  return out
}

describe('Access Gate: Lane 2 non-blocking concurrency, funded/subscribed daily cap exemptions, structured logs & frontend non-retry hygiene', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    vi.restoreAllMocks()
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('parses CONCURRENT_TURN_LOCK_ENABLED and PAID_DAILY_ACCOUNT_TOKEN_CAP config defaults cleanly', () => {
    const openCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://localhost/test',
      BRIDGE_TOKEN: 'brg_cfg_test',
      AI_ACCESS_GATE_MODE: 'open',
    })
    expect(openCfg.aiAccessGate.concurrentTurnLockEnabled).toBe(false)
    expect(openCfg.aiAccessGate.paidDailyAccountTokenCap).toBe(0)

    const gatedCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://localhost/test',
      BRIDGE_TOKEN: 'brg_cfg_test',
      AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
      DAILY_ACCOUNT_TOKEN_CAP: '5000000',
      PAID_DAILY_ACCOUNT_TOKEN_CAP: '50000000',
    })
    expect(gatedCfg.aiAccessGate.concurrentTurnLockEnabled).toBe(true)
    expect(gatedCfg.aiAccessGate.dailyAccountTokenCap).toBe(5_000_000)
    expect(gatedCfg.aiAccessGate.paidDailyAccountTokenCap).toBe(50_000_000)

    const disabledLockCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://localhost/test',
      BRIDGE_TOKEN: 'brg_cfg_test',
      AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
      CONCURRENT_TURN_LOCK_ENABLED: 'false',
    })
    expect(disabledLockCfg.aiAccessGate.concurrentTurnLockEnabled).toBe(false)
  })

  it(
    'never locks Frontdesk chat when Lane 2 background workers are running (studioStatus.state === running or coordinatorStage === dispatching), while preserving pre-reply double-submit guard',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate-conc-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_gate_conc',
        ADMIN_TOKEN: 'adm_gate_conc',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: 'CONC2026:10',
        CONCURRENT_TURN_LOCK_ENABLED: 'true',
        INFLIGHT_TURN_LOCK_TTL_SECONDS: '180',
        RATE_LIMIT_TURNS_PER_MINUTE: '50',
        RATE_LIMIT_IP_TURNS_PER_MINUTE: '100',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const guestAuth = await fetch(`${runtime.baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(guestAuth.status).toBe(201)
      const cookie = (guestAuth.headers.get('set-cookie') || '').split(';')[0]!

      const redeemRes = await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ code: 'CONC2026' }),
      })
      expect(redeemRes.status).toBe(200)

      const projRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: 'Lane 2 Concurrency Project', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_gate_conc',
        agentId: 'bridge-conc-agent',
      })

      // 1. Background Lane 2 worker is actively running (`studioStatus.state === 'running'`, fresh updatedAt).
      await bridge.updateStudioStatus(project.id, {
        state: 'running',
        taskType: 'draft_section',
        summary: 'Background specialist worker drafting deliverables',
        specialists: [{ role: 'tech_writer', label: 'Writer', state: 'working' }],
      })

      // Customer message MUST succeed (201) — never blocked by Lane 2 worker running!
      const msgDuringWorker = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: '请同时补充另一份清单' }),
        },
      )
      expect(msgDuringWorker.status).toBe(201)

      // 2. While Frontdesk has NOT yet replied to this turn, rapid double-submit IS guarded with 429 CONCURRENT_TURN_ACTIVE.
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const duplicateBurst = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: 'SECRET_USER_TEXT_MUST_NOT_BE_LOGGED' }),
        },
      )
      expect(duplicateBurst.status).toBe(429)
      expect(((await duplicateBurst.json()) as { error: { code: string } }).error.code).toBe(
        'CONCURRENT_TURN_ACTIVE',
      )
      const concLogs = parseWarnEvents(warnSpy).filter((e) => e.event === 'access_gate_blocked')
      expect(concLogs).toHaveLength(1)
      expect(concLogs[0]).toMatchObject({
        event: 'access_gate_blocked',
        code: 'CONCURRENT_TURN_ACTIVE',
        status: 429,
        projectId: project.id,
        scope: 'project_concurrency',
        current: 1,
        limit: 1,
      })
      expect(JSON.stringify(concLogs[0])).not.toContain('SECRET_USER_TEXT_MUST_NOT_BE_LOGGED')
      warnSpy.mockClear()

      // 3. Bridge emits coordinatorStage='triaging' while Frontdesk thinks, then Frontdesk posts reply.
      // Even before bridge emits 'dispatching'/'replying', Frontdesk's reply clears the lock despite stale 'triaging' & state='running'!
      await bridge.updateStudioStatus(project.id, {
        state: 'running',
        coordinatorStage: 'triaging',
        summary: 'Working',
      })
      await bridge.postEvent(project.id, {
        payload: { kind: 'text', body: '好的，已经同步派发给后台专才，随时继续说。' },
      })

      const followUpAfterReply = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: '再加一项并行任务' }),
        },
      )
      expect(followUpAfterReply.status).toBe(201)

      // 4. Bridge transitions studioStatus to coordinatorStage='dispatching' while state remains 'running'.
      // That clears inFlightTurns AND does NOT treat 'dispatching' or state='running' as a lock!
      await bridge.updateStudioStatus(project.id, {
        state: 'running',
        coordinatorStage: 'dispatching',
        summary: '已分派专才协同处理',
      })

      const followUpWhileDispatching = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: '继续补充细节' }),
        },
      )
      expect(followUpWhileDispatching.status).toBe(201)

      // Clear via coordinatorStage='replying' while state stays 'running'
      await bridge.updateStudioStatus(project.id, {
        state: 'running',
        coordinatorStage: 'replying',
        summary: '已生成回复',
      })

      // Card response while Lane 2 worker is running MUST also pass!
      const cardEvt = await bridge.postEvent(project.id, {
        payload: {
          kind: 'card',
          cardId: 'crd_worker_running_1',
          card: {
            type: 'clarification_form',
            title: '确认方案口径',
            fields: [{ id: 'q1', label: '方案', type: 'text', required: true }],
          },
        },
      })
      expect(cardEvt.event.seq).toBeGreaterThan(0)
      await bridge.updateStudioStatus(project.id, {
        state: 'running',
        summary: 'Lane 2 specialist still running',
      })
      const cardResp = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/cards/crd_worker_running_1/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ action: 'submit', values: { q1: 'B' } }),
        },
      )
      expect(cardResp.status).toBe(200)

      // Annotation batch while Lane 2 worker is running MUST also pass!
      const batchWhileWorker = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/annotations/batch`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({
            summary: '请同步处理这条批注',
            items: [
              {
                presetId: 'rewrite',
                comment: '补充技术参数',
                anchor: {
                  targetKind: 'timeline_event',
                  targetId: cardEvt.event.id,
                  locator: { kind: 'text_quote', exact: '确认方案口径' },
                },
              },
            ],
          }),
        },
      )
      expect(batchWhileWorker.status).toBe(201)
      await bridge.postEvent(project.id, {
        payload: { kind: 'text', body: '已收到批注' },
      })

      // 5. Multi-replica / fresh active pre-reply coordinatorStage ('received' or 'triaging') without a newer reply STILL guards.
      await runtime.accessGate.assertAiTurnAllowed({
        projectId: project.id,
        subject: 'subj_unseen_clear',
        clientIp: '127.0.0.1',
        isGuest: false,
        isOperator: true,
        studioStatus: {
          state: 'running',
          coordinatorStage: null,
          updatedAt: new Date().toISOString(),
        },
      })
      await expect(
        runtime.accessGate.assertAiTurnAllowed({
          projectId: 'prj_remote_replica_inflight',
          subject: 'subj_op',
          clientIp: '127.0.0.1',
          isGuest: false,
          isOperator: true,
          studioStatus: {
            state: 'running',
            coordinatorStage: 'triaging',
            updatedAt: new Date().toISOString(),
          },
        }),
      ).rejects.toMatchObject({ status: 429, code: 'CONCURRENT_TURN_ACTIVE' })
    },
  )

  it(
    'exempts funded credit balances, active subscriptions, org-funded members, allowlisted users & operators from DAILY_ACCOUNT_TOKEN_CAP while enforcing free-trial cap, optional PAID_DAILY_ACCOUNT_TOKEN_CAP, and GLOBAL_DAILY_TOKEN_CAP',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate-cap-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_gate_cap',
        ADMIN_TOKEN: 'adm_gate_cap',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: 'loc_ops_lead',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_ALLOWLIST_ACCOUNTS: 'allowlisted_vip',
        AI_INVITE_CODES: 'PILOT2026:20',
        CONCURRENT_TURN_LOCK_ENABLED: 'false',
        RATE_LIMIT_TURNS_PER_MINUTE: '100',
        RATE_LIMIT_IP_TURNS_PER_MINUTE: '200',
        DAILY_ACCOUNT_TOKEN_CAP: '5000',
        GLOBAL_DAILY_TOKEN_CAP: '60000',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        STARTER_GRANT_CREDITS: '0',
        MONTHLY_PLANS_JSON: JSON.stringify([
          {
            id: 'pro_monthly',
            label: '专业月卡',
            summary: '10M tokens/month',
            priceCredits: 9900,
            monthlyTokens: 10_000_000,
            allowImmediateUpload: true,
          },
        ]),
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_gate_cap',
        agentId: 'bridge-cap-agent',
      })

      async function createInvitedGuest(title: string) {
        const authRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/guest`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        })
        const cookie = (authRes.headers.get('set-cookie') || '').split(';')[0]!
        const authBody = (await authRes.json()) as { subject: string }
        await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ code: 'PILOT2026' }),
        })
        const projRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        const { project } = (await projRes.json()) as { project: { id: string } }
        return { subject: authBody.subject, cookie, projectId: project.id }
      }

      async function registerUser(username: string, title: string, redeemInvite = true) {
        const regRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ username, password: 'TestPassword1!' }),
        })
        expect(regRes.status).toBe(201)
        const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0]!
        const body = (await regRes.json()) as { subject: string }
        if (redeemInvite) {
          await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ code: 'PILOT2026' }),
          })
        }
        const projRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ title, workflowMode: 'direct' }),
        })
        expect(projRes.status).toBe(201)
        const { project } = (await projRes.json()) as { project: { id: string } }
        return { subject: body.subject, cookie, projectId: project.id }
      }

      // 1. Unfunded free-trial guest (0 credits, no sub) -> BLOCKED at 5000 tokens with 429 DAILY_QUOTA_EXCEEDED!
      const freeGuest = await createInvitedGuest('Free Trial Guest')
      await bridge.reportUsage(freeGuest.projectId, {
        idempotencyKey: 'u_free_1',
        inputTokens: 5500,
        outputTokens: 0,
        turnCount: 1,
      })
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const freeBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${freeGuest.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: freeGuest.cookie },
          body: JSON.stringify({ body: 'free user over cap' }),
        },
      )
      expect(freeBlocked.status).toBe(429)
      const freeBlockedBody = (await freeBlocked.json()) as {
        error: { code: string; details?: { scope?: string; tier?: string; used?: number; cap?: number } }
      }
      expect(freeBlockedBody.error.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(freeBlockedBody.error.details).toMatchObject({
        scope: 'account_tokens',
        tier: 'free_trial',
        used: 5500,
        cap: 5000,
      })
      const dailyLogs = parseWarnEvents(warnSpy).filter((e) => e.event === 'access_gate_blocked')
      expect(dailyLogs).toContainEqual(
        expect.objectContaining({
          event: 'access_gate_blocked',
          code: 'DAILY_QUOTA_EXCEEDED',
          status: 429,
          subjectId: freeGuest.subject,
          projectId: freeGuest.projectId,
          scope: 'account_tokens',
          current: 5500,
          limit: 5000,
        }),
      )
      warnSpy.mockClear()

      // 2. Funded guest with admin-granted credit balance (> 0, e.g. pilot balance grant) -> EXEMPT from free-trial cap!
      const fundedGuest = await createInvitedGuest('Funded Pilot Guest')
      await runtime.store.grantCredits({
        subject: fundedGuest.subject,
        amountCredits: 2_000_000,
        reason: 'Pilot credit grant',
        idempotencyKey: 'grant_pilot_funded_1',
      })
      await bridge.reportUsage(fundedGuest.projectId, {
        idempotencyKey: 'u_funded_guest_1',
        inputTokens: 6500,
        outputTokens: 0,
        turnCount: 1,
      })
      const fundedAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${fundedGuest.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: fundedGuest.cookie },
          body: JSON.stringify({ body: 'funded guest continues past 5k free cap' }),
        },
      )
      expect(fundedAllowed.status).toBe(201)

      // 3. Subscribed user with 0 remaining wallet balance (spent exact price on active monthly plan) -> EXEMPT!
      const subUser = await registerUser('sub_zero_wallet', 'Subscribed Project', true)
      const subRes = await fetch(`${runtime.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: subUser.cookie },
        body: JSON.stringify({ planId: 'pro_monthly', simulated: true }),
      })
      expect(subRes.status).toBe(201)
      // Verify wallet balance is 0 after simulated exact-price subscription purchase
      const subBalRes = await runtime.store.pool.query(
        `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
        [subUser.subject],
      )
      expect(Number(subBalRes.rows[0]?.balance_credits ?? 0)).toBe(0)

      await bridge.reportUsage(subUser.projectId, {
        idempotencyKey: 'u_sub_user_1',
        inputTokens: 6500,
        outputTokens: 0,
        turnCount: 1,
      })
      const subAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${subUser.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: subUser.cookie },
          body: JSON.stringify({ body: 'active subscriber continues past 5k free cap' }),
        },
      )
      expect(subAllowed.status).toBe(201)

      // Once subscription expires (with 0 wallet balance), user is back in unfunded free-trial tier -> BLOCKED!
      await runtime.store.pool.query(
        `UPDATE billing_subscriptions SET period_end = NOW() - INTERVAL '1 hour'`,
      )
      const expiredSubBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${subUser.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: subUser.cookie },
          body: JSON.stringify({ body: 'expired sub hits free cap' }),
        },
      )
      expect(expiredSubBlocked.status).toBe(429)
      expect(((await expiredSubBlocked.json()) as { error: { code: string } }).error.code).toBe(
        'DAILY_QUOTA_EXCEEDED',
      )

      // 4. Organization-funded member (personal balance = 0, org wallet funded > 0) -> EXEMPT while active, BLOCKED if disabled!
      const orgOwner = await registerUser('org_owner_cap', 'Org Owner Proj', true)
      const orgMember = await registerUser('org_member_cap', 'Org Member Personal Proj', true)
      const orgCreateRes = await fetch(`${runtime.baseUrl}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
        body: JSON.stringify({ name: 'Funded Org', switchContext: true }),
      })
      expect(orgCreateRes.status).toBe(201)
      const { organization } = (await orgCreateRes.json()) as { organization: { id: string } }
      await runtime.store.topUpOrganization(organization.id, {
        isAdminOrBridge: true,
        allowSimulated: false,
        rawBody: { amountCredits: 50_000, reason: 'Org wallet grant' },
      })
      const addMemRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: orgOwner.cookie },
          body: JSON.stringify({ subject: orgMember.subject, role: 'member' }),
        },
      )
      expect(addMemRes.status).toBe(201)
      const switchRes = await fetch(`${runtime.baseUrl}/api/container/v1/billing/context`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
        body: JSON.stringify({ billingAccountId: organization.id }),
      })
      expect(switchRes.status).toBe(200)
      const orgProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
        body: JSON.stringify({ title: 'Org Funded Project', workflowMode: 'direct' }),
      })
      expect(orgProjRes.status).toBe(201)
      const { project: orgProj } = (await orgProjRes.json()) as { project: { id: string } }

      await bridge.reportUsage(orgProj.id, {
        idempotencyKey: 'u_org_member_1',
        inputTokens: 6500,
        outputTokens: 0,
        turnCount: 1,
      })
      const orgMemberAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${orgProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
          body: JSON.stringify({ body: 'org funded member allowed past 5k' }),
        },
      )
      expect(orgMemberAllowed.status).toBe(201)

      // Disabled org member must NOT inherit org funding exemption on a personal project
      await runtime.store.pool.query(
        `UPDATE billing_account_members SET status = 'disabled'
         WHERE billing_account_id = $1 AND subject = $2`,
        [organization.id, orgMember.subject],
      )
      const disabledOrgMemberBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${orgMember.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: orgMember.cookie },
          body: JSON.stringify({ body: 'disabled org member should hit free cap' }),
        },
      )
      expect(disabledOrgMemberBlocked.status).toBe(429)
      expect(
        ((await disabledOrgMemberBlocked.json()) as { error: { code: string } }).error.code,
      ).toBe('DAILY_QUOTA_EXCEEDED')

      // 5. Allowlisted user (by username, 0 balance, no sub) -> EXEMPT!
      const allowUser = await registerUser('allowlisted_vip', 'VIP Allowlist Project', false)
      await bridge.reportUsage(allowUser.projectId, {
        idempotencyKey: 'u_allow_1',
        inputTokens: 6500,
        outputTokens: 0,
        turnCount: 1,
      })
      const allowAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${allowUser.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: allowUser.cookie },
          body: JSON.stringify({ body: 'allowlisted user allowed past 5k' }),
        },
      )
      expect(allowAllowed.status).toBe(201)

      // 6. Operator (0 balance, no sub) -> EXEMPT!
      const opUser = await registerUser('ops_lead', 'Operator Project', false)
      await bridge.reportUsage(opUser.projectId, {
        idempotencyKey: 'u_op_1',
        inputTokens: 6500,
        outputTokens: 0,
        turnCount: 1,
      })
      const opAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${opUser.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: opUser.cookie },
          body: JSON.stringify({ body: 'operator allowed past 5k' }),
        },
      )
      expect(opAllowed.status).toBe(201)

      // 7. Tier 3 GLOBAL_DAILY_TOKEN_CAP (60000) STILL blocks funded & operator accounts site-wide with 503!
      await bridge.reportUsage(fundedGuest.projectId, {
        idempotencyKey: 'u_global_push',
        inputTokens: 30_000,
        outputTokens: 0,
        turnCount: 1,
      })
      warnSpy.mockClear()
      const globalBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${fundedGuest.projectId}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: fundedGuest.cookie },
          body: JSON.stringify({ body: 'should hit global circuit breaker' }),
        },
      )
      expect(globalBlocked.status).toBe(503)
      expect(((await globalBlocked.json()) as { error: { code: string } }).error.code).toBe(
        'SITE_DAILY_BUDGET_REACHED',
      )
      const globalLogs = parseWarnEvents(warnSpy).filter((e) => e.event === 'access_gate_blocked')
      expect(globalLogs).toContainEqual(
        expect.objectContaining({
          event: 'access_gate_blocked',
          code: 'SITE_DAILY_BUDGET_REACHED',
          status: 503,
          subjectId: fundedGuest.subject,
          projectId: fundedGuest.projectId,
          scope: 'global_daily_tokens',
          limit: 60_000,
        }),
      )
    },
  )

  it(
    'enforces optional PAID_DAILY_ACCOUNT_TOKEN_CAP on funded accounts when explicitly configured, while keeping allowlist/operators exempt even in open gate mode',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate-paid-cap-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_paid_cap',
        ADMIN_TOKEN: 'adm_paid_cap',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AI_ACCESS_GATE_MODE: 'open',
        AI_ALLOWLIST_ACCOUNTS: 'open_vip',
        CONCURRENT_TURN_LOCK_ENABLED: 'false',
        DAILY_ACCOUNT_TOKEN_CAP: '5000',
        PAID_DAILY_ACCOUNT_TOKEN_CAP: '20000',
        STARTER_GRANT_CREDITS: '0',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_paid_cap',
        agentId: 'bridge-paid-cap-agent',
      })

      // Funded account passes 5000 free cap, gets blocked at explicit 20000 paid cap
      const regFunded = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'funded_paid_cap_user', password: 'TestPassword1!' }),
      })
      const fundedCookie = (regFunded.headers.get('set-cookie') || '').split(';')[0]!
      const { subject: fundedSubj } = (await regFunded.json()) as { subject: string }
      await runtime.store.grantCredits({
        subject: fundedSubj,
        amountCredits: 100_000,
        reason: 'Funded balance',
        idempotencyKey: 'grant_paid_cap_1',
      })
      const projRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: fundedCookie },
        body: JSON.stringify({ title: 'Paid Cap Proj', workflowMode: 'direct' }),
      })
      const { project: fundedProj } = (await projRes.json()) as { project: { id: string } }

      await bridge.reportUsage(fundedProj.id, {
        idempotencyKey: 'u_paid_10k',
        inputTokens: 10_000,
        outputTokens: 0,
        turnCount: 1,
      })
      const okAt10k = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${fundedProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: fundedCookie },
          body: JSON.stringify({ body: 'allowed at 10k under 20k paid cap' }),
        },
      )
      expect(okAt10k.status).toBe(201)

      await bridge.reportUsage(fundedProj.id, {
        idempotencyKey: 'u_paid_15k',
        inputTokens: 15_000,
        outputTokens: 0,
        turnCount: 1,
      })
      const blockedAt25k = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${fundedProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: fundedCookie },
          body: JSON.stringify({ body: 'blocked at 25k >= 20k paid cap' }),
        },
      )
      expect(blockedAt25k.status).toBe(429)
      const errBody = (await blockedAt25k.json()) as {
        error: { code: string; details?: { tier?: string; cap?: number; used?: number } }
      }
      expect(errBody.error.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(errBody.error.details).toMatchObject({ tier: 'paid', cap: 20_000, used: 25_000 })

      // Allowlisted user stays exempt even in open mode!
      const regVip = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'open_vip', password: 'TestPassword1!' }),
      })
      const vipCookie = (regVip.headers.get('set-cookie') || '').split(';')[0]!
      const vipProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: vipCookie },
        body: JSON.stringify({ title: 'Open VIP Proj', workflowMode: 'direct' }),
      })
      const { project: vipProj } = (await vipProjRes.json()) as { project: { id: string } }
      await bridge.reportUsage(vipProj.id, {
        idempotencyKey: 'u_vip_25k',
        inputTokens: 25_000,
        outputTokens: 0,
        turnCount: 1,
      })
      const vipAllowed = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${vipProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: vipCookie },
          body: JSON.stringify({ body: 'allowlisted in open mode exempt' }),
        },
      )
      expect(vipAllowed.status).toBe(201)
    },
  )

  it(
    'emits structured non-PII console.warn logs for all 403/429 gate blocks including active_project_limit_reached, rate limits, and invite gate',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-gate-logs-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_gate_logs',
        ADMIN_TOKEN: 'adm_gate_logs',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: 'LOG2026:10',
        CONCURRENT_TURN_LOCK_ENABLED: 'false',
        RATE_LIMIT_TURNS_PER_MINUTE: '1',
        RATE_LIMIT_IP_TURNS_PER_MINUTE: '100',
        MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const guestAuth = await fetch(`${runtime.baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      const cookie = (guestAuth.headers.get('set-cookie') || '').split(';')[0]!
      const { subject } = (await guestAuth.json()) as { subject: string }

      const p1Res = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: 'First Project', workflowMode: 'direct' }),
      })
      expect(p1Res.status).toBe(201)
      const { project: p1 } = (await p1Res.json()) as { project: { id: string } }

      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

      // 1. 403 active_project_limit_reached on createProject (must NOT leak title!)
      const p2Blocked = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: 'CONFIDENTIAL_TITLE_SECRET', workflowMode: 'direct' }),
      })
      expect(p2Blocked.status).toBe(403)
      const projLimitLogs = parseWarnEvents(warnSpy).filter(
        (e) => e.event === 'active_project_limit_reached',
      )
      expect(projLimitLogs).toHaveLength(1)
      expect(projLimitLogs[0]).toMatchObject({
        event: 'active_project_limit_reached',
        code: 'active_project_limit_reached',
        status: 403,
        subjectId: subject,
        scope: 'active_projects',
        action: 'create',
        current: 1,
        limit: 1,
      })
      expect(JSON.stringify(projLimitLogs[0])).not.toContain('CONFIDENTIAL_TITLE_SECRET')

      // Archive p1, create p2, then try unarchive p1 -> 403 active_project_limit_reached (action: 'unarchive')
      warnSpy.mockClear()
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/container/v1/projects/${p1.id}/archive`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: '{}',
          })
        ).status,
      ).toBe(200)
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Cookie: cookie },
            body: JSON.stringify({ title: 'Second Project', workflowMode: 'direct' }),
          })
        ).status,
      ).toBe(201)
      const unarchBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${p1.id}/unarchive`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: '{}',
        },
      )
      expect(unarchBlocked.status).toBe(403)
      const unarchLogs = parseWarnEvents(warnSpy).filter(
        (e) => e.event === 'active_project_limit_reached',
      )
      expect(unarchLogs).toHaveLength(1)
      expect(unarchLogs[0]).toMatchObject({
        event: 'active_project_limit_reached',
        code: 'active_project_limit_reached',
        status: 403,
        subjectId: subject,
        projectId: p1.id,
        scope: 'active_projects',
        action: 'unarchive',
        current: 1,
        limit: 1,
      })

      // 2. 403 AI_ACCESS_REQUIRES_INVITE
      warnSpy.mockClear()
      const inviteBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${p1.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: 'SECRET_PROMPT_DO_NOT_LOG' }),
        },
      )
      expect(inviteBlocked.status).toBe(403)
      const inviteLogs = parseWarnEvents(warnSpy).filter((e) => e.event === 'access_gate_blocked')
      expect(inviteLogs).toHaveLength(1)
      expect(inviteLogs[0]).toMatchObject({
        event: 'access_gate_blocked',
        code: 'AI_ACCESS_REQUIRES_INVITE',
        status: 403,
        subjectId: subject,
        projectId: p1.id,
        scope: 'access_mode',
      })
      expect(JSON.stringify(inviteLogs[0])).not.toContain('SECRET_PROMPT_DO_NOT_LOG')

      // 3. Redeem invite, send 1st turn (ok), send 2nd turn -> 429 RATE_LIMIT_EXCEEDED
      await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ code: 'LOG2026' }),
      })
      const okTurn = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${p1.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ body: 'first turn ok' }),
      })
      expect(okTurn.status).toBe(201)

      warnSpy.mockClear()
      const rateBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${p1.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: cookie },
          body: JSON.stringify({ body: 'second turn rate limited' }),
        },
      )
      expect(rateBlocked.status).toBe(429)
      const rateLogs = parseWarnEvents(warnSpy).filter((e) => e.event === 'access_gate_blocked')
      expect(rateLogs).toHaveLength(1)
      expect(rateLogs[0]).toMatchObject({
        event: 'access_gate_blocked',
        code: 'RATE_LIMIT_EXCEEDED',
        status: 429,
        subjectId: subject,
        projectId: p1.id,
        scope: 'account',
        current: 1,
        limit: 1,
      })
    },
  )

  it('frontend apiFetchWithRetry does NOT retry deterministic business gates (CONCURRENT_TURN_ACTIVE, DAILY_QUOTA_EXCEEDED, SITE_DAILY_BUDGET_REACHED) while still retrying transient 429/5xx/network errors', async () => {
    // Direct unit checks on isRetryableApiError
    expect(isRetryableApiError({ status: 429, code: 'CONCURRENT_TURN_ACTIVE' })).toBe(false)
    expect(isRetryableApiError({ status: 429, code: 'DAILY_QUOTA_EXCEEDED' })).toBe(false)
    expect(isRetryableApiError({ status: 429, error: 'daily_quota_exceeded' })).toBe(false)
    expect(isRetryableApiError({ status: 503, code: 'SITE_DAILY_BUDGET_REACHED' })).toBe(false)

    // Genuinely transient errors stay retryable
    expect(isRetryableApiError({ status: 429, code: 'RATE_LIMIT_EXCEEDED' })).toBe(true)
    expect(isRetryableApiError({ status: 429, code: 'http_error' })).toBe(true)
    expect(isRetryableApiError({ status: 503, code: 'upstream_unavailable' })).toBe(true)
    expect(isRetryableApiError({ status: 502, code: 'bad_gateway' })).toBe(true)
    expect(isRetryableApiError({ status: 504, code: 'gateway_timeout' })).toBe(true)
    expect(isRetryableApiError({ status: 408, code: 'request_timeout' })).toBe(true)
    expect(isRetryableApiError(new TypeError('Failed to fetch'))).toBe(true)

    // Deterministic 429 CONCURRENT_TURN_ACTIVE -> strictly 1 fetch attempt even with retries: 3
    let calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        return makeJsonResponse(429, {
          error: {
            code: 'CONCURRENT_TURN_ACTIVE',
            message: '当前项目上一轮请求仍在处理中，请稍候片刻再发送新消息。',
          },
        })
      }),
    )
    await expect(
      apiFetchWithRetry('/api/projects/prj_1/events', {
        method: 'POST',
        retries: 3,
        sleepFn: async () => {},
      }),
    ).rejects.toMatchObject({ status: 429, code: 'CONCURRENT_TURN_ACTIVE' })
    expect(calls).toBe(1)

    // Deterministic 429 DAILY_QUOTA_EXCEEDED -> strictly 1 fetch attempt
    calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        return makeJsonResponse(429, {
          error: {
            code: 'DAILY_QUOTA_EXCEEDED',
            message: '您的账户今日 AI 算力调用已达上限，将于明日 UTC 00:00 自动重置。',
          },
        })
      }),
    )
    await expect(
      apiFetchWithRetry('/api/projects/prj_1/events', {
        method: 'POST',
        retries: 3,
        sleepFn: async () => {},
      }),
    ).rejects.toMatchObject({ status: 429, code: 'DAILY_QUOTA_EXCEEDED' })
    expect(calls).toBe(1)

    // Deterministic 503 SITE_DAILY_BUDGET_REACHED -> strictly 1 fetch attempt
    calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        return makeJsonResponse(503, {
          error: {
            code: 'SITE_DAILY_BUDGET_REACHED',
            message: '站点今日总算力配额已达保护阈值',
          },
        })
      }),
    )
    await expect(
      apiFetchWithRetry('/api/projects/prj_1/events', {
        method: 'POST',
        retries: 3,
        sleepFn: async () => {},
      }),
    ).rejects.toMatchObject({ status: 503, code: 'SITE_DAILY_BUDGET_REACHED' })
    expect(calls).toBe(1)

    // Transient 429 RATE_LIMIT_EXCEEDED -> retried and succeeds on attempt 2
    calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        if (calls === 1) {
          return makeJsonResponse(429, {
            error: { code: 'RATE_LIMIT_EXCEEDED', message: '请求过于频繁，请稍后再试。' },
          })
        }
        return makeJsonResponse(200, { ok: true })
      }),
    )
    const recoveredRate = await apiFetchWithRetry('/api/projects', {
      retries: 2,
      sleepFn: async () => {},
    })
    expect(recoveredRate).toEqual({ ok: true })
    expect(calls).toBe(2)

    // Transient network drop -> retried and succeeds on attempt 2
    calls = 0
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        calls += 1
        if (calls === 1) throw new TypeError('Failed to fetch')
        return makeJsonResponse(200, { recovered: true })
      }),
    )
    const recoveredNet = await apiFetchWithRetry('/api/projects', {
      retries: 2,
      sleepFn: async () => {},
    })
    expect(recoveredNet).toEqual({ recovered: true })
    expect(calls).toBe(2)
  })
})
