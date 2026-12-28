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
      `TRUNCATE TABLE billing_member_period_usage, billing_subscriptions,
                      user_billing_context, billing_account_members, billing_accounts,
                      project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files, space_files,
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

const SAMPLE_MONTHLY_PLANS = [
  {
    id: 'personal_monthly',
    label: '个人月卡',
    priceCredits: 9900,
    monthlyTokens: 100_000,
    waiveOutcomeFee: true,
    allowImmediateUpload: true,
    summary: '每月含 10 万计费算力，免单次基础费',
  },
  {
    id: 'team_monthly',
    label: '企业团队月卡',
    priceCredits: 39900,
    monthlyTokens: 500_000,
    waiveOutcomeFee: true,
    allowImmediateUpload: true,
    summary: '每月含 50 万团队共享算力，支持成员独立限额',
  },
]

describe('Unified Billing & Enterprise Team Quota Engine (3-Layer Waterfall, PAYG, Monthly Pass & Org Member Caps)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('parses BILLING_MODE, STARTER_GRANT_CREDITS, USAGE_QUOTA_INCLUDED_TOKENS=0, and MONTHLY_PLANS_JSON env overrides', () => {
    const def = loadContainerDefinition({
      CONTAINER_RECIPE: 'bid-delivery-v1',
      BILLING_MODE: 'payg',
      STARTER_GRANT_CREDITS: '2000',
      USAGE_QUOTA_ENABLED: 'true',
      USAGE_QUOTA_INCLUDED_TOKENS: '0',
      USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
      USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
      USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
      MONTHLY_PLANS_JSON: JSON.stringify(SAMPLE_MONTHLY_PLANS),
    })

    expect(def.pricingPolicy?.billingMode).toBe('payg')
    expect(def.pricingPolicy?.starterGrantCredits).toBe(2000)
    expect(def.pricingPolicy?.usageQuota?.includedTokensPerProject).toBe(0)
    expect(def.pricingPolicy?.monthlyPlans).toHaveLength(2)
    expect(def.pricingPolicy?.monthlyPlans[0]?.id).toBe('personal_monthly')
  })

  it(
    'supports pure PAYG (billingMode=payg, includedTokensPerProject=0): starter grant -> immediate upload unlock -> token-1 charge -> 402 block -> safe actions open -> top-up auto-unblock',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-unified-payg-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_payg_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'local_account',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_MODE: 'payg',
        STARTER_GRANT_CREDITS: '500', // ¥5 starter grant
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        MONTHLY_PLANS_JSON: JSON.stringify(SAMPLE_MONTHLY_PLANS),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-payg' })

      // 1. Fresh guest gets ¥5 (500 credits) starter grant automatically
      const guestRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      expect(guestRes.status).toBe(201)
      const cookie = guestRes.headers.get('set-cookie')!.split(';')[0]!

      const summaryRes = await fetch(`${baseUrl}/api/container/v1/billing/summary`, {
        headers: { Cookie: cookie },
      })
      if (summaryRes.status !== 200) {
        throw new Error(`billing/summary failed ${summaryRes.status}: ${await summaryRes.text()}`)
      }
      expect(summaryRes.status).toBe(200)
      const summary = (await summaryRes.json()) as {
        billingMode: string
        activeAccount: { type: string; balanceCredits: number }
        monthlyPlans: Array<{ id: string }>
      }
      expect(summary.billingMode).toBe('payg')
      expect(summary.activeAccount.type).toBe('personal')
      expect(summary.activeAccount.balanceCredits).toBe(500)
      expect(summary.monthlyPlans).toHaveLength(2)

      // 2. New consult project immediately unlocks uploads without quote barrier!
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'PAYG Immediate Upload Project', workflowMode: 'consult' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as {
        project: {
          id: string
          uploadUnlocked: boolean
          paymentStatus: string
          usageSummary: { billingMode: string; activeBillingSource: string; quotaStatus: string }
        }
      }
      expect(project.uploadUnlocked).toBe(true)
      expect(project.paymentStatus).toBe('waived')
      expect(project.usageSummary.billingMode).toBe('payg')
      expect(project.usageSummary.activeBillingSource).toBe('wallet_payg')
      expect(project.usageSummary.quotaStatus).toBe('normal')

      // Upload succeeds immediately on consult project!
      const upRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': 'rfp.md',
          'X-Sandbox-Filename': 'rfp.md',
          'X-Sandbox-Mime-Type': 'text/markdown',
        },
        body: '# Tender Document',
      })
      expect(upRes.status).toBe(201)
      const { file: uploadedFile } = (await upRes.json()) as { file: { id: string } }

      // 3. Token 1 charges wallet immediately (5,000 tokens -> 1 unit -> 100 credits; balance 500 -> 400)
      const rep1 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'payg_turn_1',
        inputTokens: 5_000,
        outputTokens: 0,
      })
      expect(rep1.chargedCredits).toBe(100)
      expect(rep1.ledgerEntry?.balanceAfter).toBe(400)
      expect(rep1.usageSummary.quotaStatus).toBe('metered_overage')
      expect(rep1.usageSummary.overageCreditsCharged).toBe(100)

      // 4. Burn remaining balance (+45,000 -> total 50,000 -> 5 units -> 400 more charged -> balance 0 -> blocked!)
      const rep2 = await bridge.reportUsage(project.id, {
        idempotencyKey: 'payg_turn_2',
        inputTokens: 45_000,
        outputTokens: 0,
      })
      expect(rep2.chargedCredits).toBe(400)
      expect(rep2.ledgerEntry?.balanceAfter).toBe(0)
      expect(rep2.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(rep2.usageSummary.blocked).toBe(true)

      // Customer message blocked with 402
      const blockedMsg = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'Blocked while wallet is 0' }),
      })
      expect(blockedMsg.status).toBe(402)

      // Download & DOCX export stay 100% open while blocked!
      const dlRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${uploadedFile.id}/download`,
        { headers: { Cookie: cookie } },
      )
      expect(dlRes.status).toBe(200)
      const exportRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${uploadedFile.id}/export?format=docx`,
        { headers: { Cookie: cookie } },
      )
      expect(exportRes.status).toBe(200)

      // 5. Simulated wallet top-up auto-unblocks the project!
      const topupRes = await fetch(`${baseUrl}/api/container/v1/billing/topup`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ amountCredits: 500, reason: '模拟充值 ¥5' }),
      })
      expect(topupRes.status).toBe(201)

      const unblockedMsg = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ body: 'Resumed immediately after top-up!' }),
        },
      )
      expect(unblockedMsg.status).toBe(201)
    },
  )

  it(
    'executes 3-Layer Automatic Waterfall (Monthly Pass -> Project Included -> Unified Wallet PAYG) with fee waiver, spillover & pass-renewal auto-unblock',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-unified-pass-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_waterfall_secret'
      const adminToken = 'adm_waterfall_secret'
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
        BILLING_MODE: 'outcome_hybrid',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        MONTHLY_PLANS_JSON: JSON.stringify(SAMPLE_MONTHLY_PLANS),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const subject = 'waterfall_user_1'
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-wf' })

      // Non-subscriber consult project starts upload-locked in outcome_hybrid
      const lockedProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Hybrid Pre-Pass Project', workflowMode: 'consult' }),
      })
      const { project: lockedProj } = (await lockedProjRes.json()) as {
        project: { id: string; uploadUnlocked: boolean }
      }
      expect(lockedProj.uploadUnlocked).toBe(false)

      // Activate personal monthly pass via simulated payment (covers 9900 credits)
      const subRes = await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ planId: 'personal_monthly', simulated: true }),
      })
      expect(subRes.status).toBe(201)
      const subBody = (await subRes.json()) as {
        subscription: { monthlyTokensTotal: number; monthlyTokensRemaining: number }
        ledgerEntry: { type: string; amountCredits: number }
      }
      expect(subBody.subscription.monthlyTokensTotal).toBe(100_000)
      expect(subBody.ledgerEntry.type).toBe('subscription')
      expect(subBody.ledgerEntry.amountCredits).toBe(9900)

      // Seed 150 credits in personal wallet (enough for 1 overage unit, then drops to 50 < minCredits 100)
      await fetch(`${baseUrl}/api/container/v1/credits/grant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ subject, amountCredits: 150 }),
      })

      // Existing consult project was automatically unlocked!
      const unlockedDetail = (await (
        await fetch(`${baseUrl}/api/container/v1/projects/${lockedProj.id}`, {
          headers: { 'X-Subject': subject },
        })
      ).json()) as { project: { uploadUnlocked: boolean; paymentStatus: string } }
      expect(unlockedDetail.project.uploadUnlocked).toBe(true)
      expect(unlockedDetail.project.paymentStatus).toBe('waived')

      // New consult project also immediately unlocks with waived outcome fee!
      const newSubProjRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Monthly Pass Project', workflowMode: 'consult' }),
      })
      const { project: passProj } = (await newSubProjRes.json()) as {
        project: {
          id: string
          uploadUnlocked: boolean
          usageSummary: { activeBillingSource: string; monthlyPassTokensTotal: number }
        }
      }
      expect(passProj.uploadUnlocked).toBe(true)
      expect(passProj.usageSummary.activeBillingSource).toBe('monthly_pass')
      expect(passProj.usageSummary.monthlyPassTokensTotal).toBe(100_000)

      // Layer 1: 60,000 tokens consumed -> 100% absorbed by Monthly Pass at 0 wallet cost!
      const r1 = await bridge.reportUsage(passProj.id, {
        idempotencyKey: 'wf_1',
        inputTokens: 60_000,
        outputTokens: 0,
      })
      expect(r1.chargedCredits).toBe(0)
      expect(r1.usageSummary.monthlyTokensCharged).toBe(60_000)
      expect(r1.usageSummary.monthlyPassTokensUsed).toBe(60_000)
      expect(r1.usageSummary.overageTokens).toBe(0)
      expect(r1.usageSummary.quotaStatus).toBe('normal')

      // Spillover across ALL 3 layers in a single turn!
      // +60,000 tokens:
      //   Layer 1 (Monthly Pass remaining 40,000): absorbs 40,000 -> pool hits 100k/100k
      //   Layer 2 (Project Included 10,000): absorbs 10,000
      //   Layer 3 (Wallet PAYG): remaining 10,000 overage -> 1 unit = 100 credits charged!
      //   Wallet 150 -> 50 (< minCredits 100) -> blocked_insufficient_credits!
      const r2 = await bridge.reportUsage(passProj.id, {
        idempotencyKey: 'wf_2',
        inputTokens: 60_000,
        outputTokens: 0,
      })
      expect(r2.chargedCredits).toBe(100)
      expect(r2.ledgerEntry?.balanceAfter).toBe(50)
      expect(r2.usageSummary.monthlyTokensCharged).toBe(100_000)
      expect(r2.usageSummary.overageTokens).toBe(10_000)
      expect(r2.usageSummary.overageCreditsCharged).toBe(100)
      expect(r2.usageSummary.quotaStatus).toBe('blocked_insufficient_credits')
      expect(r2.usageSummary.blocked).toBe(true)

      // Renewing monthly pass auto-unblocks the project even though wallet balance is still < 100!
      const renewRes = await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ planId: 'personal_monthly', simulated: true }),
      })
      expect(renewRes.status).toBe(201)
      const renewBody = (await renewRes.json()) as {
        unblockedProjects: Array<{ projectId: string; unblocked: boolean }>
      }
      expect(renewBody.unblockedProjects.some((u) => u.projectId === passProj.id && u.unblocked)).toBe(
        true,
      )

      const msgAfterRenew = await fetch(`${baseUrl}/api/container/v1/projects/${passProj.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Monthly pass renewed, continuing seamlessly!' }),
      })
      expect(msgAfterRenew.status).toBe(201)
    },
  )

  it(
    'supports Enterprise Unified Payer (organization) with shared pool vs individual monthly cap isolation, per-member usage breakdown & instant limit-raise auto-unblock',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-unified-org-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_org_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        ALLOW_DEV_SELF_TOPUP: 'true',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        MONTHLY_PLANS_JSON: JSON.stringify(SAMPLE_MONTHLY_PLANS),
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridge = new AgentBridgeClient({ baseUrl, token: bridgeToken, agentId: 'agent-org' })

      const boss = 'boss_acme'
      const empA = 'emp_alice'
      const empB = 'emp_bob'

      // 1. Boss creates organization unified billing account
      const orgRes = await fetch(`${baseUrl}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': boss, 'X-User-Name': 'Boss Chen' },
        body: JSON.stringify({ name: '星辰科技' }),
      })
      expect(orgRes.status).toBe(201)
      const { organization } = (await orgRes.json()) as {
        organization: { id: string; walletSubject: string; name: string }
      }
      expect(organization.name).toBe('星辰科技')
      expect(organization.walletSubject).toBe(`org:${organization.id}`)

      // 2. Boss tops up unified company wallet & activates Enterprise Monthly Pass (500,000 tokens)
      const orgTopupRes = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/topup`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': boss },
          body: JSON.stringify({ amountCredits: 50_000, reason: '企业预存 ¥500' }),
        },
      )
      expect(orgTopupRes.status).toBe(201)

      const orgSubRes = await fetch(`${baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': boss },
        body: JSON.stringify({ planId: 'team_monthly', billingAccountId: organization.id }),
      })
      expect(orgSubRes.status).toBe(201)

      // 3. Boss adds Employee A (cap = 50,000) & Employee B (cap = null, shared pool!)
      const addARes = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': boss },
          body: JSON.stringify({
            subject: empA,
            displayName: '张工',
            role: 'member',
            monthlyTokenLimit: 50_000,
          }),
        },
      )
      expect(addARes.status).toBe(201)

      const addBRes = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': boss },
          body: JSON.stringify({
            subject: empB,
            displayName: '李工',
            role: 'member',
            monthlyTokenLimit: null,
          }),
        },
      )
      expect(addBRes.status).toBe(201)

      // Non-admin member cannot add members -> 403
      const forbiddenAdd = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': empA },
          body: JSON.stringify({ subject: 'intruder_1' }),
        },
      )
      expect(forbiddenAdd.status).toBe(403)

      // 4. Both employees switch active billing context to the company unified payer
      for (const emp of [empA, empB]) {
        const ctxRes = await fetch(`${baseUrl}/api/container/v1/billing/context`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': emp },
          body: JSON.stringify({ billingAccountId: organization.id }),
        })
        expect(ctxRes.status).toBe(200)
      }

      // 5. Both employees create consult projects under the unified company account
      const projARes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': empA },
        body: JSON.stringify({ title: '张工的标书项目', workflowMode: 'consult' }),
      })
      const { project: projA } = (await projARes.json()) as {
        project: {
          id: string
          uploadUnlocked: boolean
          usageSummary: { payerType: string; payerName: string; memberMonthlyTokenLimit: number }
        }
      }
      expect(projA.uploadUnlocked).toBe(true)
      expect(projA.usageSummary.payerType).toBe('organization')
      expect(projA.usageSummary.payerName).toBe('星辰科技')
      expect(projA.usageSummary.memberMonthlyTokenLimit).toBe(50_000)

      const projBRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': empB },
        body: JSON.stringify({ title: '李工的标书项目', workflowMode: 'consult' }),
      })
      const { project: projB } = (await projBRes.json()) as {
        project: {
          id: string
          uploadUnlocked: boolean
          usageSummary: { payerType: string; memberMonthlyTokenLimit: number | null }
        }
      }
      expect(projB.uploadUnlocked).toBe(true)
      expect(projB.usageSummary.payerType).toBe('organization')
      expect(projB.usageSummary.memberMonthlyTokenLimit).toBeNull()

      // 6. Employee A consumes 50,000 tokens -> hits personal monthly cap -> blocked_member_limit!
      const repA = await bridge.reportUsage(projA.id, {
        idempotencyKey: 'org_empA_1',
        inputTokens: 50_000,
        outputTokens: 0,
      })
      expect(repA.chargedCredits).toBe(0) // Covered by company monthly pass!
      expect(repA.usageSummary.quotaStatus).toBe('blocked_member_limit')
      expect(repA.usageSummary.blocked).toBe(true)
      expect(repA.usageSummary.memberMonthlyTokensUsed).toBe(50_000)

      // Employee A is blocked with 403 member_monthly_limit_reached
      const empABlockedMsg = await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': empA },
        body: JSON.stringify({ body: 'Try sending after personal cap' }),
      })
      expect(empABlockedMsg.status).toBe(403)
      const empABlockedErr = (await empABlockedMsg.json()) as { error: { code: string } }
      expect(empABlockedErr.error.code).toBe('member_monthly_limit_reached')

      // 7. Employee B (shared pool, same company account!) keeps working cleanly with ZERO impact!
      const empBMsg = await fetch(`${baseUrl}/api/container/v1/projects/${projB.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': empB },
        body: JSON.stringify({ body: 'Colleague unaffected by Alice cap!' }),
      })
      expect(empBMsg.status).toBe(201)

      const repB = await bridge.reportUsage(projB.id, {
        idempotencyKey: 'org_empB_1',
        inputTokens: 120_000,
        outputTokens: 0,
      })
      expect(repB.chargedCredits).toBe(0)
      expect(repB.usageSummary.quotaStatus).toBe('normal')
      expect(repB.usageSummary.monthlyPassTokensUsed).toBe(170_000) // 50k + 120k unified company pool!

      // 8. Org usage breakdown attributes spend accurately to EACH employee
      const orgUsageRes = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/usage`,
        { headers: { 'X-Subject': boss } },
      )
      expect(orgUsageRes.status).toBe(200)
      const orgUsage = (await orgUsageRes.json()) as {
        totalBillableTokens: number
        activeSubscription: { monthlyTokensUsed: number; monthlyTokensRemaining: number }
        members: Array<{
          subject: string
          monthlyTokenLimit: number | null
          monthlyTokensUsed: number
        }>
      }
      expect(orgUsage.totalBillableTokens).toBe(170_000)
      expect(orgUsage.activeSubscription.monthlyTokensUsed).toBe(170_000)
      expect(orgUsage.activeSubscription.monthlyTokensRemaining).toBe(330_000)
      const aliceRow = orgUsage.members.find((m) => m.subject === empA)
      const bobRow = orgUsage.members.find((m) => m.subject === empB)
      expect(aliceRow?.monthlyTokensUsed).toBe(50_000)
      expect(aliceRow?.monthlyTokenLimit).toBe(50_000)
      expect(bobRow?.monthlyTokensUsed).toBe(120_000)
      expect(bobRow?.monthlyTokenLimit).toBeNull()

      // 9. Boss raises Employee A's cap to 200,000 -> Employee A IMMEDIATELY auto-unblocks!
      const raiseRes = await fetch(
        `${baseUrl}/api/container/v1/billing/organizations/${organization.id}/members/${encodeURIComponent(empA)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Subject': boss },
          body: JSON.stringify({ monthlyTokenLimit: 200_000 }),
        },
      )
      expect(raiseRes.status).toBe(200)
      const raiseBody = (await raiseRes.json()) as {
        member: { monthlyTokenLimit: number }
        unblockedProjects: Array<{ projectId: string; usageSummary: { quotaStatus: string } }>
      }
      expect(raiseBody.member.monthlyTokenLimit).toBe(200_000)
      expect(raiseBody.unblockedProjects.some((p) => p.projectId === projA.id)).toBe(true)

      const empAResumedMsg = await fetch(`${baseUrl}/api/container/v1/projects/${projA.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': empA },
        body: JSON.stringify({ body: 'Unblocked cleanly after boss raised cap!' }),
      })
      expect(empAResumedMsg.status).toBe(201)
    },
  )
})
