import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

const ENRICHMENT_TABLE_RE =
  /\b(billing_accounts|billing_subscriptions|credit_accounts|dual_pool_leases|billing_account_members|billing_member_period_usage)\b/i

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('Lightweight single-SQL project access check & parallel enrichProjectRows', () => {
  it(
    'skips enrichProjectRows on /personalization, /files, /events?format=v2, and /events/stream?format=v2 while preserving 403/404, auto_release overrides, and legacy liveTeamBoard gating',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-light-access-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_light_access',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'local_account',
        AI_ACCESS_GATE_MODE: 'open',
        DELIVERY_RELEASE_MODE: 'manual_release',
        ENV_ENTITLEMENTS_OVERRIDES_JSON: JSON.stringify({ liveTeamBoard: false }),
        SSE_POLL_INTERVAL_MS: '50',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // Register Alice and Bob as distinct local accounts
      const aliceReg = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'alice_perf', password: 'Password123!', displayName: 'Alice' }),
      })
      expect(aliceReg.status).toBe(201)
      const aliceAuth = (await aliceReg.json()) as { accessToken: string; subject: string }
      const aliceSubject = aliceAuth.subject

      const bobReg = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'bob_perf', password: 'Password123!', displayName: 'Bob' }),
      })
      expect(bobReg.status).toBe(201)
      const bobAuth = (await bobReg.json()) as { accessToken: string }

      const ownerHeaders = { Authorization: `Bearer ${aliceAuth.accessToken}` }
      const otherHeaders = { Authorization: `Bearer ${bobAuth.accessToken}` }

      // Create a space project for Alice
      const createRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '轻量切换空间', kind: 'space' }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as { project: { id: string; deliveryReleaseMode: string } }
      const projectId = created.project.id
      expect(created.project.deliveryReleaseMode).toBe('manual_release')

      // Post a regular text event + a swarm_board_post event so we can verify both v2 & legacy liveTeamBoard filtering
      await runtime.store.postCustomerMessage(
        projectId,
        { subject: aliceSubject, isOperator: false, isGuest: false },
        'Alice',
        { body: '你好，测试切换速度' },
      )
      await runtime.store.postAgentEvent(projectId, 'test-worker', {
        payload: {
          kind: 'team_activity',
          taskType: 'swarm_board_post',
          agentRole: 'researcher',
          status: 'working',
          summary: 'internal swarm update',
        },
      })

      // 1. Verify getProjectAccessRowOrThrow runs strictly 1 SQL query and honors tenant_operator_overrides.auto_release
      const capturedSql: string[] = []
      const origQuery = runtime.store.pool.query.bind(runtime.store.pool)
      runtime.store.pool.query = ((text: unknown, values?: unknown[]) => {
        const sql = typeof text === 'string' ? text : String((text as { text?: string })?.text ?? '')
        capturedSql.push(sql)
        return origQuery(text as never, values as never)
      }) as typeof runtime.store.pool.query

      const accessRowBeforeOverride = await runtime.store.getProjectAccessRowOrThrow(projectId, {
        subject: aliceSubject,
        isOperator: false,
        isGuest: false,
      })
      expect(accessRowBeforeOverride.id).toBe(projectId)
      expect(accessRowBeforeOverride.deliveryReleaseMode).toBe('manual_release')
      expect(capturedSql.length).toBe(1)
      expect(capturedSql.some((s) => ENRICHMENT_TABLE_RE.test(s))).toBe(false)

      // Enable auto_release override for Alice and verify single-SQL LEFT JOIN reflects it immediately
      await origQuery(
        `INSERT INTO tenant_operator_overrides (subject, auto_release, updated_by, updated_reason, updated_at)
         VALUES ($1, TRUE, 'test_operator', 'test_auto_release', NOW())
         ON CONFLICT (subject) DO UPDATE SET auto_release = TRUE, updated_by = 'test_operator', updated_reason = 'test_auto_release', updated_at = NOW()`,
        [aliceSubject],
      )
      capturedSql.length = 0
      const accessRowAfterOverride = await runtime.store.getProjectAccessRowOrThrow(projectId, {
        subject: aliceSubject,
        isOperator: false,
        isGuest: false,
      })
      expect(accessRowAfterOverride.deliveryReleaseMode).toBe('auto')
      expect(capturedSql.length).toBe(1)

      // 2. Verify 404 & 403 enforcement on getProjectAccessRowOrThrow and all 4 HTTP routes
      await expect(
        runtime.store.getProjectAccessRowOrThrow('prj_missing_id', {
          subject: aliceSubject,
          isOperator: false,
          isGuest: false,
        }),
      ).rejects.toMatchObject({ status: 404, code: 'project_not_found' })

      for (const route of [
        `/api/container/v1/projects/${projectId}/personalization`,
        `/api/container/v1/projects/${projectId}/files`,
        `/api/container/v1/projects/${projectId}/events?format=v2`,
        `/api/container/v1/projects/${projectId}/events/stream?format=v2`,
      ]) {
        const forbidden = await fetch(`${base}${route}`, { headers: otherHeaders })
        expect(forbidden.status, `expected 403 for ${route}`).toBe(403)
      }

      // 3. Verify all 4 high-frequency switch routes execute ZERO billing/enrichment queries
      for (const route of [
        `/api/container/v1/projects/${projectId}/personalization`,
        `/api/container/v1/projects/${projectId}/files`,
        `/api/container/v1/projects/${projectId}/events?format=v2`,
        `/api/container/v1/projects/${projectId}/events?format=v2&beforeSeq=9999`,
      ]) {
        capturedSql.length = 0
        const res = await fetch(`${base}${route}`, { headers: ownerHeaders })
        expect(res.status, `expected 200 for ${route}`).toBe(200)
        const enrichmentHits = capturedSql.filter((s) => ENRICHMENT_TABLE_RE.test(s))
        expect(enrichmentHits, `unexpected enrichment SQL on ${route}`).toEqual([])
      }

      // 4. Verify SSE /events/stream?format=v2 also skips enrichment queries completely & emits sse_synced
      capturedSql.length = 0
      const sseController = new AbortController()
      const sseRes = await fetch(
        `${base}/api/container/v1/projects/${projectId}/events/stream?format=v2`,
        { headers: ownerHeaders, signal: sseController.signal },
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseBuf = ''
      while (!sseBuf.includes('event: sse_synced')) {
        const { done, value } = await reader.read()
        if (done) break
        sseBuf += decoder.decode(value, { stream: true })
      }
      sseController.abort()
      await reader.cancel().catch(() => {})
      expect(sseBuf).toContain('event: server_hello')
      expect(sseBuf).toContain('event: sse_synced')
      expect(sseBuf).not.toContain('swarm_board_post')
      const sseEnrichmentHits = capturedSql.filter((s) => ENRICHMENT_TABLE_RE.test(s))
      expect(sseEnrichmentHits).toEqual([])

      // 5. Legacy raw GET /events & GET /events?beforeSeq still enforce liveTeamBoard=false filtering
      const rawEventsRes = await fetch(`${base}/api/container/v1/projects/${projectId}/events`, {
        headers: ownerHeaders,
      })
      expect(rawEventsRes.status).toBe(200)
      const rawEvents = (await rawEventsRes.json()) as {
        events: Array<{ payload: { kind: string; taskType?: string } }>
        lastSeq: number
      }
      expect(rawEvents.events.some((e) => e.payload.taskType === 'swarm_board_post')).toBe(false)
      expect(rawEvents.lastSeq).toBeGreaterThanOrEqual(2)

      const rawHistRes = await fetch(
        `${base}/api/container/v1/projects/${projectId}/events?beforeSeq=9999`,
        { headers: ownerHeaders },
      )
      expect(rawHistRes.status).toBe(200)
      const rawHist = (await rawHistRes.json()) as {
        events: Array<{ payload: { kind: string; taskType?: string } }>
      }
      expect(rawHist.events.some((e) => e.payload.taskType === 'swarm_board_post')).toBe(false)

      // 6. Parallelized enrichProjectRowsQuery still hydrates full org billing + credits + auto_release + entitlements
      const org = await runtime.store.createOrganization(aliceSubject, 'Alice', { name: '测试团队' })
      await runtime.store.switchBillingContext(aliceSubject, 'Alice', {
        billingAccountId: org.organization.id,
      })
      await runtime.store.topUpCredits(org.organization.walletSubject, {
        amountCredits: 500,
        reason: 'test topup',
        idempotencyKey: 'topup_org_1',
      })
      const orgProjRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...ownerHeaders, 'content-type': 'application/json' },
        body: JSON.stringify({ title: '组织空间', kind: 'space' }),
      })
      expect(orgProjRes.status).toBe(201)
      const orgProjBody = (await orgProjRes.json()) as { project: { id: string } }

      const detailRes = await fetch(
        `${base}/api/container/v1/projects/${orgProjBody.project.id}?format=v2`,
        { headers: ownerHeaders },
      )
      expect(detailRes.status).toBe(200)
      const detail = (await detailRes.json()) as {
        project: {
          id: string
          deliveryReleaseMode: string
          billingAccountId?: string
          usageSummary?: { payerType?: string; payerAccountId?: string; availableBalanceCredits?: number } | null
          runtimeEntitlements?: { liveTeamBoard: boolean }
        }
      }
      expect(detail.project.id).toBe(orgProjBody.project.id)
      expect(detail.project.deliveryReleaseMode).toBe('auto')
      expect(detail.project.billingAccountId).toBe(org.organization.id)
      expect(detail.project.usageSummary?.payerType).toBe('organization')
      expect(detail.project.usageSummary?.payerAccountId).toBe(org.organization.id)
      expect(detail.project.runtimeEntitlements?.liveTeamBoard).toBe(false)

      runtime.store.pool.query = origQuery
    },
  )
})
