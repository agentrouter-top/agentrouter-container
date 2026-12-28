import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AgentBridgeClient } from '@agentrouter-top/agent-bridge'
import { loadContainerDefinition } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { startContainerRuntime } from '../server/index.ts'
import { epaySigned } from '../server/payment.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return {
      databaseUrl: externalUrl,
      close: async () => {},
    }
  }

  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) {
    throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  }
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('Project Usage Quota, 80% Alert, Metered Overage, Flat Revision Fee Waiver & Auto-Block/Unblock', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('applies USAGE_QUOTA_* env overrides cleanly before manifest validation', () => {
    const hardStopDef = loadContainerDefinition({
      CONTAINER_RECIPE: 'bid-delivery-v1',
      USAGE_QUOTA_ENABLED: 'true',
      USAGE_QUOTA_INCLUDED_TOKENS: '350000',
      USAGE_QUOTA_WARN_PERCENT: '80',
      USAGE_QUOTA_OVERAGE_MODE: 'hard_stop',
      USAGE_QUOTA_CACHE_READ_WEIGHT_BPS: '1000',
      USAGE_QUOTA_OUTPUT_WEIGHT_BPS: '10000',
      USAGE_QUOTA_HARD_CAP_MESSAGE: '免费体验额度已用完，请联系工作室扩容。',
    })
    expect(hardStopDef.pricingPolicy?.usageQuota).toMatchObject({
      enabled: true,
      includedTokensPerProject: 350_000,
      warnAtPercent: 80,
      overageMode: 'hard_stop',
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      hardCapMessage: '免费体验额度已用完，请联系工作室扩容。',
    })
    expect(hardStopDef.pricingPolicy?.usageQuota?.hardCapTokensPerProject).toBeUndefined()

    const meteredDef = loadContainerDefinition({
      CONTAINER_RECIPE: 'generic',
      USAGE_QUOTA_ENABLED: 'true',
      USAGE_QUOTA_INCLUDED_TOKENS: '100000',
      USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
      USAGE_QUOTA_HARD_CAP_TOKENS: '500000',
      USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
      USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '50',
      USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
      USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE: 'true',
    })
    expect(meteredDef.pricingPolicy?.usageQuota).toEqual({
      enabled: true,
      includedTokensPerProject: 100_000,
      warnAtPercent: 80,
      overageMode: 'metered_overage',
      hardCapTokensPerProject: 500_000,
      overageUnitTokens: 10_000,
      overageCreditsPerUnit: 50,
      minCreditsToContinue: 100,
      cacheReadWeightBps: 1000,
      outputWeightBps: 10_000,
      waiveFlatRevisionFeeInOverage: true,
    })

    expect(() =>
      loadContainerDefinition({
        CONTAINER_RECIPE: 'generic',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '100000',
        USAGE_QUOTA_HARD_CAP_TOKENS: '50000',
      }),
    ).toThrow(/hardCapTokensPerProject/)
  })

  it(
    'runs complete metered_overage lifecycle: step watermarks -> 80% warning -> metered overage + flat revision fee waiver -> arrears block 402 -> safe actions allowed -> topup/epay auto-unblock -> SSE usage_status -> hard cap 403 -> quota-grant unblock',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-quota-metered-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_quota_metered_secret'
      const adminToken = 'adm_quota_metered_secret'
      const epayKey = 'epay_quota_test_key'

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
        DUAL_POOL_RESERVE_ENABLED: 'false',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '100000',
        USAGE_QUOTA_WARN_PERCENT: '80',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_HARD_CAP_TOKENS: '200000',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        USAGE_QUOTA_WAIVE_FLAT_REVISION_FEE: 'true',
        EPAY_URL: 'https://epay.example.test',
        EPAY_PID: '1001',
        EPAY_KEY: epayKey,
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const subject = 'metered_customer_1'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-m1' })

      // Seed customer balance = 350 credits (enough to enter overage, then hit arrears later)
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${adminToken}`,
        },
        body: JSON.stringify({ subject, amountCredits: 350, reason: 'Initial wallet' }),
      })

      // Create project
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Metered Quota Project', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Open SSE stream to verify real-time `usage_status` frame on 80% warning
      const sseController = new AbortController()
      cleanups.push(async () => sseController.abort())
      const sseRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events/stream`, {
        headers: { 'X-Subject': subject, Accept: 'text/event-stream' },
        signal: sseController.signal,
      })
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()
      let sseCollected = ''
      const firstChunk = await reader.read()
      if (firstChunk.value) {
        sseCollected += decoder.decode(firstChunk.value, { stream: true })
      }
      // Allow initial SSE drain to settle before pglite-socket processes next write
      await new Promise(r => setTimeout(r, 80))

      // 1. Report step 1 & 2 (50,000 + 30,000 = 80,000 billable -> 80% warning!)
      const rep1 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_warn_1',
        lane: 'frontdesk',
        runner: 'agy',
        conversationId: 'conv_m1',
        steps: [
          { stepIndex: 1, model: 'gemini-4-helium-low', inputTokens: 40_000, cacheReadTokens: 100_000, outputTokens: 0 }, // 40k + 10k = 50k
          { stepIndex: 2, model: 'gemini-4-helium-low', inputTokens: 25_000, cacheReadTokens: 0, outputTokens: 5_000 }, // 30k
        ],
      })
      expect(rep1.deduplicated).toBe(false)
      expect(rep1.appliedSteps).toBe(2)
      expect(rep1.deltaBillableTokens).toBe(80_000)
      expect(rep1.usageSummary.quotaStatus).toBe('warning')
      expect(rep1.usageSummary.usagePercent).toBe(80)
      expect(rep1.usageSummary.flatRevisionFeeWaived).toBe(false)
      expect(rep1.emittedEvents.map(e => e.payload.kind === 'milestone' ? e.payload.stageId : '')).toEqual([
        'quota.warning',
      ])

      const sseDeadline = Date.now() + 3000
      while (Date.now() < sseDeadline && !sseCollected.includes('event: usage_status')) {
        const { value, done } = await reader.read()
        if (done) break
        sseCollected += decoder.decode(value, { stream: true })
      }
      sseController.abort()
      expect(sseCollected).toContain('event: usage_status')
      expect(sseCollected).toContain('"quotaStatus":"warning"')
      await new Promise(r => setTimeout(r, 50))

      // Idempotent replay -> deduplicated=true, zero double count
      const rep1Dup = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_warn_1',
        lane: 'frontdesk',
        runner: 'agy',
        conversationId: 'conv_m1',
        steps: [
          { stepIndex: 1, inputTokens: 40_000, cacheReadTokens: 100_000, outputTokens: 0 },
          { stepIndex: 2, inputTokens: 25_000, cacheReadTokens: 0, outputTokens: 5_000 },
        ],
      })
      expect(rep1Dup.deduplicated).toBe(true)
      expect(rep1Dup.usageSummary.billableTokens).toBe(80_000)

      // Overlapping step watermark with NEW idempotencyKey: step 2 ignored, only step 3 applied!
      // Step 3 = 10,000 -> total 90,000 (still warning, NO duplicate warning milestone!)
      const rep2 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_warn_2',
        lane: 'frontdesk',
        runner: 'agy',
        conversationId: 'conv_m1',
        steps: [
          { stepIndex: 2, inputTokens: 999_999, outputTokens: 0 },
          { stepIndex: 3, inputTokens: 10_000, outputTokens: 0 },
        ],
      })
      expect(rep2.appliedSteps).toBe(1)
      expect(rep2.deltaBillableTokens).toBe(10_000)
      expect(rep2.usageSummary.billableTokens).toBe(90_000)
      expect(rep2.emittedEvents).toEqual([])

      // 2. Cross into metered_overage: +25,000 -> total 115,000 (overage = 15,000 -> ceil(15k/10k) = 2 units = 200 credits)
      // Balance 350 -> 150 (>= minCredits 100) -> metered_overage!
      const rep3 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_overage_1',
        lane: 'worker',
        runner: 'agy',
        conversationId: 'conv_worker_m1',
        steps: [{ stepIndex: 1, inputTokens: 25_000, outputTokens: 0 }],
      })
      expect(rep3.usageSummary.quotaStatus).toBe('metered_overage')
      expect(rep3.chargedCredits).toBe(200)
      expect(rep3.ledgerEntry?.type).toBe('charge')
      expect(rep3.ledgerEntry?.balanceAfter).toBe(150)
      expect(rep3.usageSummary.overageUnitsBilled).toBe(2)
      expect(rep3.usageSummary.overageCreditsCharged).toBe(200)
      expect(rep3.usageSummary.unpaidOverageCredits).toBe(0)
      expect(rep3.usageSummary.flatRevisionFeeWaived).toBe(true)
      expect(rep3.emittedEvents.map(e => e.payload.kind === 'milestone' ? e.payload.stageId : '')).toEqual([
        'quota.metered_overage',
      ])

      // 3. Flat revision fee waiver (zero double-charging!)
      // Upload a deliverable and publish -> nextRevisionFeeCredits MUST be 0 even after free revisions are exhausted!
      const delivUpload = await bridge.uploadFile(project.id, {
        area: 'deliverables',
        path: 'v1/draft.md',
        filename: 'draft.md',
        mimeType: 'text/markdown',
        data: new TextEncoder().encode('# Draft v1'),
      })
      const pub1 = await bridge.publishDeliverables(project.id, {
        version: 'v1.0',
        title: 'First Draft',
        summary: 'Draft in metered overage',
        files: [{ fileId: delivUpload.file.id }],
        includedRevisionsRemaining: 0,
        nextRevisionFeeCredits: 5000, // Even if agent passed 5000, server forces 0 when flatRevisionFeeWaived!
      })
      expect(
        pub1.event.payload.kind === 'card' &&
          pub1.event.payload.card.type === 'deliverable_bundle' &&
          pub1.event.payload.card.nextRevisionFeeCredits,
      ).toBe(0)

      // Exhaust 3 request_changes (more than includedFreeRevisions=2) -> STILL 0 flat fee, 0 hold!
      for (let i = 0; i < 3; i += 1) {
        const pub =
          i === 0
            ? pub1
            : await bridge.publishDeliverables(project.id, {
                version: `v1.${i}`,
                title: `Rev ${i}`,
                summary: 'Updated draft',
                files: [{ fileId: delivUpload.file.id }],
              })
        const cardId = pub.event.payload.kind === 'card' ? pub.event.payload.cardId : ''
        const revRes = await fetch(
          `${baseUrl}/api/container/v1/projects/${project.id}/cards/${cardId}/respond`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({
              action: 'request_changes',
              comment: `Metered revision #${i + 1}`,
              expectedCredits: 0,
            }),
          },
        )
        expect(revRes.status).toBe(200)
        const revBody = (await revRes.json()) as {
          creditHold: unknown
          event: { payload: { kind: string; chargedCredits?: number } }
        }
        expect(revBody.creditHold).toBeNull()
        expect(revBody.event.payload.chargedCredits).toBe(0)
      }

      // Publish another deliverable_bundle + vault_proposal + approval_gate BEFORE blocking to test safe vs blocked actions!
      const pubForSafeActions = await bridge.publishDeliverables(project.id, {
        version: 'v2.0',
        title: 'Deliverable Ready',
        summary: 'Can still be downloaded and accepted while blocked',
        files: [{ fileId: delivUpload.file.id }],
      })
      const delivCardId =
        pubForSafeActions.event.payload.kind === 'card' ? pubForSafeActions.event.payload.cardId : ''

      const vaultProp = await bridge.proposeVault(project.id, {
        title: 'Save Cert',
        summary: 'Save cert to vault',
        items: [
          {
            proposalItemId: 'vp_safe_1',
            category: 'qualification',
            title: 'ISO 9001',
            content: { no: 'ISO-1' },
          },
        ],
      })
      const vaultCardId = vaultProp.event.payload.kind === 'card' ? vaultProp.event.payload.cardId : ''

      const gateEvt = await bridge.postEvent(project.id, {
        payload: {
          kind: 'card',
          card: {
            type: 'approval_gate',
            title: 'Extra Phase Gate',
            summary: 'Requires AI execution',
            scopeItems: [{ label: 'Extra phase' }],
            quote: { credits: 100 },
            requireCreditHold: true,
          },
        },
      })
      const gateCardId = gateEvt.event.payload.kind === 'card' ? gateEvt.event.payload.cardId : ''

      // 4. Report +25,000 -> total 140,000 (overage = 40,000 -> 4 units = 400 total due, prev charged 200 -> unpaid 200!)
      // Balance is 150 -> charges 150 (balance=0, never negative!), leaves 50 unpaid arrears -> blocked_insufficient_credits!
      const rep4 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_overage_block',
        lane: 'worker',
        runner: 'agy',
        conversationId: 'conv_worker_m1',
        steps: [{ stepIndex: 2, inputTokens: 25_000, outputTokens: 0 }],
      })
      expect(rep4.chargedCredits).toBe(150)
      expect(rep4.ledgerEntry?.balanceAfter).toBe(0)
      expect(rep4.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(rep4.usageSummary.blocked).toBe(true)
      expect(rep4.usageSummary.overageCreditsCharged).toBe(350)
      expect(rep4.usageSummary.unpaidOverageCredits).toBe(50)
      expect(rep4.emittedEvents.map(e => e.payload.kind === 'milestone' ? e.payload.stageId : '')).toEqual([
        'quota.blocked_insufficient_credits',
      ])

      // 5. Verify blocked gates (402) vs ALWAYS-ALLOWED safe endpoints!
      // Blocked: POST /events, POST /files, POST /voice, AI card actions, devSimulatedCheckout
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ body: 'Blocked message' }),
          })
        ).status,
      ).toBe(402)

      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/octet-stream',
              'X-Subject': subject,
              'X-Sandbox-Path': 'blocked.txt',
              'X-Sandbox-Filename': 'blocked.txt',
            },
            body: 'blocked file',
          })
        ).status,
      ).toBe(402)

      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice`, {
            method: 'POST',
            headers: {
              'Content-Type': 'audio/webm',
              'X-Subject': subject,
              'X-Sandbox-Mime-Type': 'audio/webm',
            },
            body: new Uint8Array([1, 2, 3, 4]),
          })
        ).status,
      ).toBe(402)

      expect(
        (
          await fetch(
            `${baseUrl}/api/container/v1/projects/${project.id}/cards/${delivCardId}/respond`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
              body: JSON.stringify({ action: 'request_changes', comment: 'Should block 402' }),
            },
          )
        ).status,
      ).toBe(402)

      expect(
        (
          await fetch(
            `${baseUrl}/api/container/v1/projects/${project.id}/cards/${gateCardId}/respond`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
              body: JSON.stringify({ action: 'approve' }),
            },
          )
        ).status,
      ).toBe(402)

      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/payments/dev-simulated/checkout`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({
              projectId: project.id,
              cardId: gateCardId,
              paymentMethod: 'wxpay',
            }),
          })
        ).status,
      ).toBe(402)

      // Allowed while blocked: GET /projects/:id, GET /usage (customer-safe!), file downloads, commit_vault!
      const usageGetRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/usage`, {
        headers: { 'X-Subject': subject },
      })
      expect(usageGetRes.status).toBe(200)
      const usageGetBody = (await usageGetRes.json()) as {
        usageSummary: { quotaStatus: string; unpaidOverageCredits: number }
        history: Array<Record<string, unknown>>
      }
      expect(usageGetBody.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(usageGetBody.history.length).toBeGreaterThanOrEqual(4)
      // Customer-safe check: NO internal agentId / conversationId / runner / metadata leaked!
      for (const h of usageGetBody.history) {
        expect(h).not.toHaveProperty('agentId')
        expect(h).not.toHaveProperty('agent_id')
        expect(h).not.toHaveProperty('conversationId')
        expect(h).not.toHaveProperty('conversation_id')
        expect(h).not.toHaveProperty('runner')
        expect(h).not.toHaveProperty('metadata')
      }

      const dlRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${delivUpload.file.id}/download`,
        { headers: { 'X-Subject': subject } },
      )
      expect(dlRes.status).toBe(200)
      expect(await dlRes.text()).toBe('# Draft v1')

      const vaultCommitRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${vaultCardId}/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ action: 'commit_vault', approvedItemIds: ['vp_safe_1'] }),
        },
      )
      expect(vaultCommitRes.status).toBe(200)

      // 6. Partial top-up (50 credits = exact arrears, leaving balance 0 < minCreditsToContinue=100):
      // settles arrears cleanly, stays blocked_insufficient_credits!
      const partialTopupRes = await fetch(`${baseUrl}/api/container/v1/credits/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          amountCredits: 50,
          reason: 'Partial top-up',
          idempotencyKey: 'topup_partial_50',
        }),
      })
      expect(partialTopupRes.status).toBe(201)
      const partialTopupBody = (await partialTopupRes.json()) as {
        account: { balanceCredits: number }
      }
      expect(partialTopupBody.account.balanceCredits).toBe(0) // 50 settled arrears immediately!

      const afterPartialUsage = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/usage`, {
          headers: { 'X-Subject': subject },
        })
      ).json()) as { usageSummary: { quotaStatus: string; unpaidOverageCredits: number } }
      expect(afterPartialUsage.usageSummary.unpaidOverageCredits).toBe(0)
      expect(afterPartialUsage.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')

      // 7. Epay top-up (¥5 = 500 credits) -> auto-unblocks project to metered_overage!
      const orderRes = await fetch(`${baseUrl}/api/container/v1/credits/topup-orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ amountYuan: 5, paymentType: 'wxpay', idempotencyKey: 'epay_unblock_1' }),
      })
      expect(orderRes.status).toBe(201)
      const order = (await orderRes.json()) as { outTradeNo: string }
      const signedNotify = epaySigned(
        {
          pid: '1001',
          trade_no: 'TN_UNBLOCK_001',
          out_trade_no: order.outTradeNo,
          type: 'wxpay',
          name: 'Credits',
          money: '5.00',
          trade_status: 'TRADE_SUCCESS',
        },
        epayKey,
      )
      const notifyParams = new URLSearchParams(signedNotify)
      const notifyRes = await fetch(
        `${baseUrl}/api/container/v1/payments/epay/notify?${notifyParams.toString()}`,
      )
      expect(notifyRes.status).toBe(200)

      const afterEpayUsage = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/usage`, {
          headers: { 'X-Subject': subject },
        })
      ).json()) as { usageSummary: { quotaStatus: string; blocked: boolean } }
      expect(afterEpayUsage.usageSummary.quotaStatus).toBe('metered_overage')
      expect(afterEpayUsage.usageSummary.blocked).toBe(false)

      // Customer message now succeeds!
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ body: '已充值，继续处理' }),
          })
        ).status,
      ).toBe(201)

      // 8. Hit hardCapTokensPerProject (200,000): report +65,000 -> total 205,000 -> blocked_hard_cap (403)!
      const repHardCap = await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_hard_cap',
        lane: 'worker',
        inputTokens: 65_000,
        outputTokens: 0,
      })
      expect(repHardCap.usageSummary.quotaStatus).toBe('blocked_hard_cap')
      expect(repHardCap.usageSummary.blocked).toBe(true)

      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ body: 'Hard cap blocked' }),
          })
        ).status,
      ).toBe(403)

      // 9. Admin quota-grant requires admin/bridge auth (401 without) and unblocks blocked_hard_cap cleanly!
      expect(
        (
          await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/quota-grant`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
            body: JSON.stringify({ bonusTokens: 100_000 }),
          })
        ).status,
      ).toBe(401)

      // Top up first so balance covers any remaining metered units after hard cap lift
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject, amountCredits: 1000, reason: 'Buffer' }),
      })

      const grantRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/quota-grant`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            bonusTokens: 100_000,
            reason: 'Enterprise expansion',
            idempotencyKey: 'qgrant_1',
          }),
        },
      )
      expect(grantRes.status).toBe(200)
      const grantBody = (await grantRes.json()) as {
        grantedBonusTokens: number
        unblocked: boolean
        usageSummary: { quotaStatus: string; hardCapTokens: number; bonusTokens: number }
      }
      expect(grantBody.grantedBonusTokens).toBe(100_000)
      expect(grantBody.unblocked).toBe(true)
      expect(grantBody.usageSummary.bonusTokens).toBe(100_000)
      expect(grantBody.usageSummary.hardCapTokens).toBe(300_000)
      expect(grantBody.usageSummary.quotaStatus).toBe('metered_overage')

      // Idempotent replay of quota-grant does not add bonusTokens twice
      const grantDup = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/quota-grant`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${adminToken}`,
          },
          body: JSON.stringify({
            bonusTokens: 100_000,
            reason: 'Enterprise expansion',
            idempotencyKey: 'qgrant_1',
          }),
        })
      ).json()) as { grantedBonusTokens: number; usageSummary: { bonusTokens: number } }
      expect(grantDup.grantedBonusTokens).toBe(0)
      expect(grantDup.usageSummary.bonusTokens).toBe(100_000)

      // Accept deliverable STILL works even if we block again via hard_cap — test accept & purge safety!
      await bridge.reportUsage(project.id, {
        idempotencyKey: 'rep_hard_cap_again',
        inputTokens: 100_000,
        outputTokens: 0,
      })
      const acceptWhileBlockedRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/cards/${delivCardId}/respond`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ action: 'accept' }),
        },
      )
      expect(acceptWhileBlockedRes.status).toBe(200)

      const purgeWhileBlockedRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/purge`,
        {
          method: 'DELETE',
          headers: { 'X-Subject': subject },
        },
      )
      expect(purgeWhileBlockedRes.status).toBe(200)
    },
  )

  it(
    'detects cross-project wallet drain (402 + status sync) and supports hard_stop mode with reject/purge allowed & quota-grant unblock',
    { timeout: 25_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-quota-drain-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_quota_drain_secret'
      const adminToken = 'adm_quota_drain_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: adminToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DUAL_POOL_RESERVE_ENABLED: 'false',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '50000',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const subject = 'shared_wallet_user'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-drain' })

      // Wallet has 300 credits (strictly requires ADMIN_TOKEN/OPERATOR_TOKEN; BRIDGE_TOKEN rejected)
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject, amountCredits: 300 }),
      })

      const prjA = ((await (
        await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ title: 'Project A' }),
        })
      ).json()) as { project: { id: string } }).project
      const prjB = ((await (
        await fetch(`${baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({ title: 'Project B' }),
        })
      ).json()) as { project: { id: string } }).project

      // Project A enters metered_overage: 60,000 tokens -> charges 100, remaining balance = 200 (>= 100)
      const repA = await bridge.reportUsage(prjA.id, {
        idempotencyKey: 'a_overage_1',
        inputTokens: 60_000,
        outputTokens: 0,
      })
      expect(repA.usageSummary.quotaStatus).toBe('metered_overage')

      // Project B burns 70,000 tokens -> charges 200 -> shared wallet drops to 0!
      const repB = await bridge.reportUsage(prjB.id, {
        idempotencyKey: 'b_drain_1',
        inputTokens: 70_000,
        outputTokens: 0,
      })
      expect(repB.chargedCredits).toBe(200)
      expect(repB.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')

      // Now customer tries to post a message on Project A (whose cached status was still metered_overage!)
      // Cross-project wallet drain check MUST reject with 402 AND persist blocked_insufficient_credits on Project A!
      const postARes = await fetch(`${baseUrl}/api/container/v1/projects/${prjA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Should be blocked due to cross-project wallet drain' }),
      })
      expect(postARes.status).toBe(402)

      const projADetail = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${prjA.id}`, {
          headers: { 'X-Subject': subject },
        })
      ).json()) as { project: { usageSummary: { quotaStatus: string; blocked: boolean } } }
      expect(projADetail.project.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(projADetail.project.usageSummary.blocked).toBe(true)

      // Granting 200 credits reconciles BOTH blocked projects (neither has arrears; balance=200 >= 100)!
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject, amountCredits: 200 }),
      })
      const postAResumed = await fetch(`${baseUrl}/api/container/v1/projects/${prjA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Resumed cleanly!' }),
      })
      expect(postAResumed.status).toBe(201)

      // Also test hard_stop mode specifically with reject allowed while blocked
      const db2 = await createTestDatabase()
      cleanups.push(() => db2.close())
      const storageDir2 = await mkdtemp(path.join(os.tmpdir(), 'ar-quota-hardstop-'))
      cleanups.push(() => rm(storageDir2, { recursive: true, force: true }))

      const runtimeHardStop = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db2.databaseUrl,
        STORAGE_DIR: storageDir2,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'generic',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '350000',
        USAGE_QUOTA_WARN_PERCENT: '80',
        USAGE_QUOTA_OVERAGE_MODE: 'hard_stop',
        USAGE_QUOTA_HARD_CAP_MESSAGE: '本项目免费体验额度已用完，已暂停自动处理。',
      })
      cleanups.push(() => runtimeHardStop.close())

      const hsBase = runtimeHardStop.baseUrl
      const hsBridge = new AgentBridgeClient({ baseUrl: hsBase, token: bridgeToken, agentId: 'hs-1' })
      const hsProj = ((await (
        await fetch(`${hsBase}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'pilot_hs' },
          body: JSON.stringify({ title: 'Pilot Free Cap' }),
        })
      ).json()) as { project: { id: string } }).project

      const gate = await hsBridge.postEvent(hsProj.id, {
        payload: {
          kind: 'card',
          card: {
            type: 'approval_gate',
            title: 'Plan Gate',
            summary: 'Confirm plan',
            scopeItems: [{ label: 'Scope' }],
          },
        },
      })
      const hsGateId = gate.event.payload.kind === 'card' ? gate.event.payload.cardId : ''

      // Hit 350,000 -> blocked_hard_cap with custom message
      const hsRep = await hsBridge.reportUsage(hsProj.id, {
        idempotencyKey: 'hs_cap_1',
        inputTokens: 350_000,
        outputTokens: 0,
      })
      expect(hsRep.usageSummary.quotaStatus).toBe('blocked_hard_cap')
      expect(hsRep.usageSummary.blockReason).toBe('本项目免费体验额度已用完，已暂停自动处理。')

      // Customer message blocked with 403
      expect(
        (
          await fetch(`${hsBase}/api/container/v1/projects/${hsProj.id}/events`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': 'pilot_hs' },
            body: JSON.stringify({ body: 'Blocked by hard_stop' }),
          })
        ).status,
      ).toBe(403)

      // Rejecting the gate is STILL allowed while hard_stop blocked!
      expect(
        (
          await fetch(`${hsBase}/api/container/v1/projects/${hsProj.id}/cards/${hsGateId}/respond`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Subject': 'pilot_hs' },
            body: JSON.stringify({ action: 'reject' }),
          })
        ).status,
      ).toBe(200)
    },
  )
})
