import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { startContainerRuntime } from '../server/index.ts'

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

function extractCookie(res: Response): string {
  const raw = res.headers.get('set-cookie')
  if (!raw) throw new Error('Missing Set-Cookie header')
  return raw.split(';')[0]!
}

describe('Guest invite redemption idempotent starter grant & PAYG turn unlock', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it(
    'starts gst_* guest at 0 credits in allowlist_or_invite mode, blocks uninvited turns with 403, idempotently grants starter credits on invite redemption, and unlocks PAYG auto-release turns without double-granting',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-guest-invite-starter-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_guest_invite_test',
        ADMIN_TOKEN: 'adm_guest_invite_test',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'guest-invite-test-secret',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        BILLING_MODE: 'payg',
        STARTER_GRANT_CREDITS: '2000',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '0',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        USAGE_QUOTA_MIN_CREDITS_TO_CONTINUE: '100',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_INVITE_CODES: '131629:10',
        DELIVERY_RELEASE_MODE: 'auto',
        CONCURRENT_TURN_LOCK_ENABLED: 'false',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // 1. Fresh guest starts at 0 credits (`skipGuestStarter`) and cannot trigger AI turns
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(guestRes.status).toBe(201)
      const guestBody = (await guestRes.json()) as { subject: string }
      expect(guestBody.subject.startsWith('gst_')).toBe(true)
      const guestCookie = extractCookie(guestRes)

      const creditsBeforeRes = await fetch(`${base}/api/container/v1/credits`, {
        headers: { Cookie: guestCookie },
      })
      expect(creditsBeforeRes.status).toBe(200)
      const creditsBefore = (await creditsBeforeRes.json()) as {
        account: { balanceCredits: number }
        ledger: Array<{ idempotencyKey: string }>
      }
      expect(creditsBefore.account.balanceCredits).toBe(0)
      expect(creditsBefore.ledger).toHaveLength(0)

      const meBeforeRes = await fetch(`${base}/api/container/v1/me`, {
        headers: { Cookie: guestCookie },
      })
      expect(meBeforeRes.status).toBe(200)
      const meBefore = (await meBeforeRes.json()) as {
        aiAccess: { allowed: boolean; reason: string }
        deliveryReleaseMode: string
      }
      expect(meBefore.aiAccess.allowed).toBe(false)
      expect(meBefore.aiAccess.reason).toBe('requires_invite')
      expect(meBefore.deliveryReleaseMode).toBe('auto')

      // Stranger creates a project and tries to post a message -> hard-blocked with 403 AI_ACCESS_REQUIRES_INVITE
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ title: 'Invited Guest Trial Project', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as {
        project: { id: string; deliveryReleaseMode: string }
      }
      expect(project.deliveryReleaseMode).toBe('auto')

      const blockedMsgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ body: '未受邀访客不应消耗算力' }),
      })
      expect(blockedMsgRes.status).toBe(403)
      const blockedErr = (await blockedMsgRes.json()) as { error: { code: string } }
      expect(blockedErr.error.code).toBe('AI_ACCESS_REQUIRES_INVITE')

      // 2. Guest redeems valid invite code 131629 -> receives starterGrantCredits (2000) idempotently
      const redeemRes = await fetch(`${base}/api/container/v1/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ code: '131629' }),
      })
      expect(redeemRes.status).toBe(200)
      const redeemBody = (await redeemRes.json()) as {
        redeemed: boolean
        alreadyRedeemed: boolean
        aiAccess: { allowed: boolean; reason: string; hasInvite: boolean }
      }
      expect(redeemBody.redeemed).toBe(true)
      expect(redeemBody.alreadyRedeemed).toBe(false)
      expect(redeemBody.aiAccess).toMatchObject({
        allowed: true,
        reason: 'invite',
        hasInvite: true,
      })

      const creditsAfterRes = await fetch(`${base}/api/container/v1/credits`, {
        headers: { Cookie: guestCookie },
      })
      expect(creditsAfterRes.status).toBe(200)
      const creditsAfter = (await creditsAfterRes.json()) as {
        account: { balanceCredits: number }
        ledger: Array<{ idempotencyKey: string; amountCredits: number; type: string }>
      }
      expect(creditsAfter.account.balanceCredits).toBe(2000)
      expect(creditsAfter.ledger).toHaveLength(1)
      expect(creditsAfter.ledger[0]).toMatchObject({
        type: 'grant',
        amountCredits: 2000,
        idempotencyKey: `starter-grant:${guestBody.subject}`,
      })

      // 3. Redeeming a second time MUST be 100% idempotent (zero double-grant)
      const redeemAgainRes = await fetch(`${base}/api/container/v1/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ code: '131629' }),
      })
      expect(redeemAgainRes.status).toBe(200)
      const redeemAgainBody = (await redeemAgainRes.json()) as { alreadyRedeemed: boolean }
      expect(redeemAgainBody.alreadyRedeemed).toBe(true)

      await runtime.store.grantStarterCreditsOnInviteRedemption(guestBody.subject, '访客客户')

      const creditsAfterRepeat = (await (
        await fetch(`${base}/api/container/v1/credits`, { headers: { Cookie: guestCookie } })
      ).json()) as { account: { balanceCredits: number }; ledger: unknown[] }
      expect(creditsAfterRepeat.account.balanceCredits).toBe(2000)
      expect(creditsAfterRepeat.ledger).toHaveLength(1)

      // 4. Invited guest passes BOTH access gate AND PAYG quota gate (balance >= minCreditsToContinue),
      //    while starter-grant-only wallets remain classified as free-trial (not paid-funded) for Tier 2 daily caps
      const fundingStatus = await runtime.accessGate.hasFundedBalanceOrActiveSubscription(
        guestBody.subject,
        project.id,
      )
      expect(fundingStatus).toEqual({ hasCreditBalance: false, hasActiveSubscription: false })

      const allowedMsgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ body: '你好，请用一句话回复确认你在线' }),
      })
      expect(allowedMsgRes.status).toBe(201)

      // 5. Registered local user who already got starterGrantCredits on signup NEVER gets double-granted on invite redemption
      const regRes = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'already_funded_user', password: 'password123', name: 'Funded User' }),
      })
      expect(regRes.status).toBe(201)
      const userCookie = extractCookie(regRes)

      const userCreditsBefore = (await (
        await fetch(`${base}/api/container/v1/credits`, { headers: { Cookie: userCookie } })
      ).json()) as { account: { balanceCredits: number } }
      expect(userCreditsBefore.account.balanceCredits).toBe(2000)

      const userRedeemRes = await fetch(`${base}/api/container/v1/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: userCookie },
        body: JSON.stringify({ code: '131629' }),
      })
      expect(userRedeemRes.status).toBe(200)

      const userCreditsAfter = (await (
        await fetch(`${base}/api/container/v1/credits`, { headers: { Cookie: userCookie } })
      ).json()) as { account: { balanceCredits: number }; ledger: unknown[] }
      expect(userCreditsAfter.account.balanceCredits).toBe(2000)
      expect(userCreditsAfter.ledger).toHaveLength(1)
    },
  )
})
