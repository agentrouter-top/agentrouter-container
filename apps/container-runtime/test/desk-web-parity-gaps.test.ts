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

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

describe('desk-web parity backend gaps: CORS upload/download headers, wallet-overflow, and projects?kind filter', () => {
  it(
    'exposes CORS file/voice upload request headers and Content-Disposition on cross-origin download',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-parity-cors-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_parity_cors',
        AUTH_MODE: 'local_account',
        CORS_ALLOWED_ORIGINS: 'https://aistudio.google.com,https://*.ai.studio',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl
      const origin = 'https://aistudio.google.com'

      // 1. OPTIONS preflight advertises upload/voice/range request headers & Content-Disposition expose header
      const optRes = await fetch(`${base}/api/container/v1/projects/proj_1/files`, {
        method: 'OPTIONS',
        headers: {
          Origin: origin,
          'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers':
            'Authorization, Content-Type, X-Sandbox-Path, X-Sandbox-Filename, X-Sandbox-Mime-Type, X-Voice-Duration-Sec',
        },
      })
      expect(optRes.status).toBe(204)
      const allowHeaders = (optRes.headers.get('access-control-allow-headers') ?? '').toLowerCase()
      for (const h of [
        'x-sandbox-path',
        'x-sandbox-filename',
        'x-sandbox-mime-type',
        'x-sandbox-sha256',
        'x-sandbox-area',
        'x-space-path',
        'x-space-filename',
        'x-voice-duration-sec',
        'x-audio-duration-ms',
        'x-idempotency-key',
        'range',
      ]) {
        expect(allowHeaders).toContain(h)
      }
      const exposeHeaders = (optRes.headers.get('access-control-expose-headers') ?? '').toLowerCase()
      for (const h of ['content-disposition', 'content-length', 'content-range', 'accept-ranges']) {
        expect(exposeHeaders).toContain(h)
      }

      // 2. Real cross-origin Bearer upload + binary download returns Content-Disposition + CORS headers
      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { Origin: origin },
      })
      const { accessToken } = (await guestRes.json()) as { accessToken: string }
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ title: 'CORS File Space' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      const uploadRes = await fetch(`${base}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Origin: origin,
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('inputs/合同清单.txt'),
          'X-Sandbox-Filename': encodeURIComponent('合同清单.txt'),
          'X-Sandbox-Mime-Type': 'text/plain; charset=utf-8',
        },
        body: '第一行内容\n第二行内容',
      })
      expect(uploadRes.status).toBe(201)
      const { file } = (await uploadRes.json()) as { file: { id: string; filename: string } }

      const dlRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/files/${file.id}/download?download=1`,
        {
          headers: { Origin: origin, Authorization: `Bearer ${accessToken}` },
        },
      )
      expect(dlRes.status).toBe(200)
      expect(dlRes.headers.get('access-control-allow-origin')).toBe(origin)
      expect((dlRes.headers.get('access-control-expose-headers') ?? '').toLowerCase()).toContain(
        'content-disposition',
      )
      expect(dlRes.headers.get('content-disposition')).toContain('attachment')
      expect(await dlRes.text()).toBe('第一行内容\n第二行内容')
    },
  )

  it(
    'supports GET /api/container/v1/projects?kind=space,main filter and rejects unknown kind with 400',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-parity-kind-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_parity_kind',
        AUTH_MODE: 'local_account',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      const { accessToken } = (await guestRes.json()) as { accessToken: string }
      const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      }

      // Create 1 main, 1 space, 1 chat
      const mainRes = await fetch(`${base}/api/container/v1/spaces/main`, {
        method: 'POST',
        headers: authHeaders,
      })
      expect(mainRes.status).toBe(200)
      const spaceRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'space', title: 'My Space' }),
      })
      expect(spaceRes.status).toBe(201)
      const chatRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ kind: 'chat', title: 'Legacy Chat' }),
      })
      expect(chatRes.status).toBe(201)

      // Unfiltered returns all 3
      const allRes = await fetch(`${base}/api/container/v1/projects`, { headers: authHeaders })
      const allBody = (await allRes.json()) as { projects: Array<{ kind: string }> }
      expect(allBody.projects.map((p) => p.kind).sort()).toEqual(['chat', 'main', 'space'])

      // Filtered ?kind=space,main omits chat
      const filteredRes = await fetch(`${base}/api/container/v1/projects?kind=space,main`, {
        headers: authHeaders,
      })
      expect(filteredRes.status).toBe(200)
      const filteredBody = (await filteredRes.json()) as { projects: Array<{ kind: string }> }
      expect(filteredBody.projects.map((p) => p.kind).sort()).toEqual(['main', 'space'])

      // Invalid kind returns 400
      const badRes = await fetch(`${base}/api/container/v1/projects?kind=bogus`, {
        headers: authHeaders,
      })
      expect(badRes.status).toBe(400)
      const badBody = (await badRes.json()) as { error?: { code?: string }; code?: string }
      expect(badBody.error?.code ?? badBody.code).toBe('invalid_project_kind')
    },
  )

  it(
    'toggles auto_platform_overflow via POST /api/container/v1/billing/wallet-overflow and resumes paused/blocked projects',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-parity-wallet-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_parity_wallet',
        AUTH_MODE: 'local_account',
        BILLING_MODE: 'payg',
        USAGE_QUOTA_ENABLED: 'true',
        USAGE_QUOTA_INCLUDED_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_MODE: 'metered_overage',
        USAGE_QUOTA_OVERAGE_UNIT_TOKENS: '10000',
        USAGE_QUOTA_OVERAGE_CREDITS_PER_UNIT: '100',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        STARTER_GRANT_CREDITS: '5000',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const regRes = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'wallet_owner', password: 'password-1234', name: 'Owner' }),
      })
      expect(regRes.status).toBe(201)
      const { accessToken, subject } = (await regRes.json()) as {
        accessToken: string
        subject: string
      }
      const authHeaders = {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      }

      // Create a project and simulate it being quota-paused with starter wallet credits available
      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ title: 'Paused Project' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      // Disable wallet overflow first
      const disableRes = await fetch(`${base}/api/container/v1/billing/wallet-overflow`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ enabled: false }),
      })
      expect(disableRes.status).toBe(200)
      const disableBody = (await disableRes.json()) as {
        billingAccountId: string
        autoPlatformOverflow: boolean
        reconciledCount: number
      }
      expect(disableBody.autoPlatformOverflow).toBe(false)
      expect(disableBody.reconciledCount).toBe(0)

      // Mark project as worker_quota_paused_at + blocked_insufficient_credits in DB
      await runtime.store.pool.query(
        `UPDATE projects
         SET quota_status = 'blocked_insufficient_credits',
             worker_quota_paused_at = NOW(),
             usage_blocked_at = NOW()
         WHERE id = $1`,
        [project.id],
      )

      // Enable wallet overflow -> persists TRUE and reconciles paused project immediately
      const enableRes = await fetch(`${base}/api/container/v1/billing/wallet-overflow`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableRes.status).toBe(200)
      const enableBody = (await enableRes.json()) as {
        billingAccountId: string
        autoPlatformOverflow: boolean
        resumedProjectIds: string[]
      }
      expect(enableBody.autoPlatformOverflow).toBe(true)
      expect(enableBody.resumedProjectIds).toContain(project.id)

      const dbCheck = await runtime.store.pool.query(
        `SELECT quota_status, worker_quota_paused_at FROM projects WHERE id = $1`,
        [project.id],
      )
      expect(dbCheck.rows[0]?.quota_status).toBe('normal')
      expect(dbCheck.rows[0]?.worker_quota_paused_at).toBeNull()

      // Org non-admin member is rejected with 403 org_admin_required
      const orgRes = await fetch(`${base}/api/container/v1/billing/organizations`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ name: 'Org Overflow Test', switchContext: false }),
      })
      const { organization } = (await orgRes.json()) as { organization: { id: string } }

      const memberReg = await fetch(`${base}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'wallet_member', password: 'password-1234', name: 'Member' }),
      })
      const memberBody = (await memberReg.json()) as { accessToken: string; subject: string }
      await fetch(`${base}/api/container/v1/billing/organizations/${organization.id}/members`, {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({ subject: memberBody.subject, role: 'member' }),
      })
      const forbiddenRes = await fetch(`${base}/api/container/v1/billing/wallet-overflow`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${memberBody.accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: true, billingAccountId: organization.id }),
      })
      expect(forbiddenRes.status).toBe(403)
      const forbiddenBody = (await forbiddenRes.json()) as {
        error?: { code?: string }
        code?: string
      }
      expect(forbiddenBody.error?.code ?? forbiddenBody.code).toBe('org_admin_required')
      expect(subject).toBeTruthy()
    },
  )

  it(
    'rejects enabling wallet overflow with 403 wallet_draw_disabled when BILLING_ALLOW_WALLET_DRAW=false',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-parity-passonly-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_parity_passonly',
        AUTH_MODE: 'local_account',
        BILLING_ALLOW_WALLET_DRAW: 'false',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      const guestRes = await fetch(`${base}/api/container/v1/auth/guest`, { method: 'POST' })
      const { accessToken } = (await guestRes.json()) as { accessToken: string }

      const enableRes = await fetch(`${base}/api/container/v1/billing/wallet-overflow`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ enabled: true }),
      })
      expect(enableRes.status).toBe(403)
      const body = (await enableRes.json()) as { error?: { code?: string }; code?: string }
      expect(body.error?.code ?? body.code).toBe('wallet_draw_disabled')
    },
  )
})
