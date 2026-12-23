import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { loadRuntimeConfig } from '../server/config.ts'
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
      `TRUNCATE TABLE credit_ledger, credit_holds, credit_accounts,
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

describe('Milestone M1: Consult-first workflow, guest binding, voice uploads, Range/206, simulated checkout & studio-status SSE', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'defaults allowDevSimulatedPayment to false and forces false in oidc mode',
    { timeout: 15_000 },
    async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-cfg-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const defCfg = loadRuntimeConfig({
      DATABASE_URL: db.databaseUrl,
      BRIDGE_TOKEN: 'brg_cfg_secret',
      STORAGE_DIR: storageDir,
    })
    expect(defCfg.allowDevSimulatedPayment).toBe(false)

    const oidcCfg = loadRuntimeConfig({
      DATABASE_URL: db.databaseUrl,
      BRIDGE_TOKEN: 'brg_cfg_secret',
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'oidc',
      OIDC_ISSUER: 'https://issuer.example.test',
      ALLOW_DEV_SIMULATED_PAYMENT: 'true',
    })
    expect(oidcCfg.allowDevSimulatedPayment).toBe(false)

    const devSimCfg = loadRuntimeConfig({
      DATABASE_URL: db.databaseUrl,
      BRIDGE_TOKEN: 'brg_cfg_secret',
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'local_account',
      ALLOW_DEV_SIMULATED_PAYMENT: 'true',
    })
    expect(devSimCfg.allowDevSimulatedPayment).toBe(true)

    // When ALLOW_DEV_SIMULATED_PAYMENT is disabled, checkout returns 403 and topupConfig does not advertise it
    const disabledRuntime = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: 'brg_cfg_secret',
      AUTH_MODE: 'dev_header',
    })
    cleanups.push(() => disabledRuntime.close())
    const disabledCredits = (await (
      await fetch(`${disabledRuntime.baseUrl}/api/container/v1/credits`, {
        headers: { 'X-Subject': 'cfg_user' },
      })
    ).json()) as { topupConfig: { allowDevSimulatedPayment?: boolean } }
    expect(Boolean(disabledCredits.topupConfig.allowDevSimulatedPayment)).toBe(false)

    const disabledCheckoutRes = await fetch(
      `${disabledRuntime.baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
      {
        method: 'POST',
        headers: { 'X-Subject': 'cfg_user', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'prj_1',
          cardId: 'crd_1',
          paymentMethod: 'wxpay',
        }),
      },
    )
    expect(disabledCheckoutRes.status).toBe(403)
  })

  it(
    'supports guest session minting, guest-to-account binding preserving gst_* projects, duplicate bind 409, and bindGuest=false',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-guest-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_guest_secret',
        AUTH_MODE: 'local_account',
        COOKIE_SECURE: 'false',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // Unauthenticated /me
      const unauthMe = await (await fetch(`${baseUrl}/api/container/v1/me`)).json()
      expect(unauthMe).toMatchObject({ authenticated: false, subject: null, isGuest: false })

      // Mint guest session
      const guestRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      expect(guestRes.status).toBe(201)
      const guestCookie = (guestRes.headers.get('set-cookie') ?? '').split(';')[0]!
      const guestBody = (await guestRes.json()) as {
        authenticated: boolean
        subject: string
        isGuest: boolean
      }
      expect(guestBody.authenticated).toBe(true)
      expect(guestBody.subject).toMatch(/^gst_[a-f0-9]{16}$/)
      expect(guestBody.isGuest).toBe(true)

      // Calling /auth/guest again with existing valid cookie preserves the same gst_* subject
      const guestAgainRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { Cookie: guestCookie },
      })
      expect(guestAgainRes.status).toBe(200)
      const guestAgainBody = (await guestAgainRes.json()) as { subject: string; isGuest: boolean }
      expect(guestAgainBody.subject).toBe(guestBody.subject)
      expect(guestAgainBody.isGuest).toBe(true)

      // Guest creates a consult project
      const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: guestCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '访客咨询项目', workflowMode: 'consult' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as {
        project: { id: string; subject: string; workflowMode: string; uploadUnlocked: boolean }
      }
      expect(project.subject).toBe(guestBody.subject)
      expect(project.workflowMode).toBe('consult')
      expect(project.uploadUnlocked).toBe(false)

      // Register while holding guest cookie -> binds guest subject cleanly
      const bindRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { Cookie: guestCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'guest.upgraded',
          password: 'SafePassword123!',
          name: '张先生',
        }),
      })
      expect(bindRes.status).toBe(201)
      const boundCookie = (bindRes.headers.get('set-cookie') ?? '').split(';')[0]!
      const bindBody = (await bindRes.json()) as {
        subject: string
        name: string
        isGuest: boolean
      }
      expect(bindBody.subject).toBe(guestBody.subject)
      expect(bindBody.name).toBe('张先生')
      expect(bindBody.isGuest).toBe(false)

      // /me now computes isGuest: false from customer_accounts
      const meAfter = (await (
        await fetch(`${baseUrl}/api/container/v1/me`, { headers: { Cookie: boundCookie } })
      ).json()) as { subject: string; isGuest: boolean }
      expect(meAfter.subject).toBe(guestBody.subject)
      expect(meAfter.isGuest).toBe(false)

      // Duplicate register with bound gst_* cookie -> 409 guest_already_bound
      const dupBindRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { Cookie: boundCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'another.name',
          password: 'SafePassword123!',
        }),
      })
      expect(dupBindRes.status).toBe(409)
      const dupBindErr = (await dupBindRes.json()) as { error: { code: string } }
      expect(dupBindErr.error.code).toBe('guest_already_bound')

      // bindGuest: false creates independent loc_* account
      const separateRes = await fetch(`${baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { Cookie: boundCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'fresh.user',
          password: 'SafePassword123!',
          bindGuest: false,
        }),
      })
      expect(separateRes.status).toBe(201)
      const separateBody = (await separateRes.json()) as { subject: string; isGuest: boolean }
      expect(separateBody.subject).toBe('loc_fresh.user')
      expect(separateBody.isGuest).toBe(false)

      // Logging back in with bound username still accesses original gst_* project
      const loginRes = await fetch(`${baseUrl}/api/container/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'guest.upgraded', password: 'SafePassword123!' }),
      })
      expect(loginRes.status).toBe(200)
      const reloginCookie = (loginRes.headers.get('set-cookie') ?? '').split(';')[0]!
      const projRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}`, {
        headers: { Cookie: reloginCookie },
      })
      expect(projRes.status).toBe(200)
    },
  )

  it(
    'enforces consult upload lock, /voice validation & path isolation, Range/206/416 & HEAD download, simulated checkout, and studio-status SSE',
    { timeout: 25_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-voice-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_voice_secret',
        AUTH_MODE: 'local_account',
        COOKIE_SECURE: 'false',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        SSE_POLL_INTERVAL_MS: '500',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      // Guest session + consult project
      const guestRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      const cookie = (guestRes.headers.get('set-cookie') ?? '').split(';')[0]!

      const creditsBefore = (await (
        await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { Cookie: cookie } })
      ).json()) as { topupConfig: { allowDevSimulatedPayment: boolean } }
      expect(creditsBefore.topupConfig.allowDevSimulatedPayment).toBe(true)

      const consultCreate = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '电话语音咨询', workflowMode: 'consult' }),
      })
      expect(consultCreate.status).toBe(201)
      const { project: consultProject } = (await consultCreate.json()) as {
        project: {
          id: string
          workflowMode: string
          paymentStatus: string
          uploadUnlocked: boolean
          currentStageId: string | null
          studioStatus: unknown
        }
      }
      expect(consultProject.workflowMode).toBe('consult')
      expect(consultProject.paymentStatus).toBe('unpaid')
      expect(consultProject.uploadUnlocked).toBe(false)
      expect(consultProject.currentStageId).toBe('consult')
      expect(consultProject.studioStatus).toBeNull()

      // Direct project defaults to uploadUnlocked=true
      const directCreate = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '老客户快捷上传' }),
      })
      expect(directCreate.status).toBe(201)
      const { project: directProject } = (await directCreate.json()) as {
        project: { workflowMode: string; uploadUnlocked: boolean }
      }
      expect(directProject.workflowMode).toBe('direct')
      expect(directProject.uploadUnlocked).toBe(true)

      // Consult project blocks /files with 403 upload_locked
      const lockedUploadRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/files`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'application/octet-stream',
            'X-Sandbox-Path': 'tender.pdf',
          },
          body: Buffer.from('%PDF-1.4 locked'),
        },
      )
      expect(lockedUploadRes.status).toBe(403)
      const lockedErr = (await lockedUploadRes.json()) as { error: { code: string } }
      expect(lockedErr.error.code).toBe('upload_locked')

      // /voice rejects non-audio MIME
      const badVoiceRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/voice`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'application/pdf',
          },
          body: Buffer.from('%PDF-1.4 spoof'),
        },
      )
      expect(badVoiceRes.status).toBe(400)
      expect(((await badVoiceRes.json()) as { error: { code: string } }).error.code).toBe(
        'invalid_audio_type',
      )

      // /voice rejects >10MB with 413
      const hugeVoiceRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/voice`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'audio/webm',
          },
          body: Buffer.alloc(10 * 1024 * 1024 + 1, 1),
        },
      )
      expect(hugeVoiceRes.status).toBe(413)

      // /voice accepts audio/webm;codecs=opus even when uploadUnlocked=false, and ignores X-Sandbox-Path
      const audioBytes = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ')
      const voiceRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/voice`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'audio/webm;codecs=opus',
            'X-Sandbox-Path': '../../evil/override.txt',
            'X-Sandbox-Filename': encodeURIComponent('语音记录.webm'),
          },
          body: audioBytes,
        },
      )
      expect(voiceRes.status).toBe(201)
      const { file: voiceFile } = (await voiceRes.json()) as {
        file: { id: string; area: string; path: string; mimeType: string; bytes: number }
      }
      expect(voiceFile.area).toBe('inputs')
      expect(voiceFile.path).toMatch(/^voice\/[0-9a-f-]+\.webm$/)
      expect(voiceFile.mimeType).toBe('audio/webm')
      expect(voiceFile.bytes).toBe(audioBytes.byteLength)

      // Customer posts voice-only message (empty body normalized to '[语音消息]')
      const voiceMsgRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/events`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            body: '   ',
            format: 'plain',
            lane: 'frontdesk',
            attachments: [
              {
                fileId: voiceFile.id,
                filename: '语音记录.webm',
                mimeType: 'audio/webm',
                bytes: audioBytes.byteLength,
                kind: 'voice',
                durationMs: 4200,
              },
            ],
          }),
        },
      )
      expect(voiceMsgRes.status).toBe(201)
      const voiceMsgBody = (await voiceMsgRes.json()) as {
        event: { payload: { body: string; lane: string; attachments: Array<{ kind: string; durationMs: number }> } }
      }
      expect(voiceMsgBody.event.payload.body).toBe('[语音消息]')
      expect(voiceMsgBody.event.payload.lane).toBe('frontdesk')
      expect(voiceMsgBody.event.payload.attachments[0]?.kind).toBe('voice')
      expect(voiceMsgBody.event.payload.attachments[0]?.durationMs).toBe(4200)

      // Rejects nonexistent attachment fileId with 404
      const missingAttRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/events`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            body: 'bad attachment',
            attachments: [
              {
                fileId: 'fil_nonexistent',
                filename: 'nope.webm',
                mimeType: 'audio/webm',
                bytes: 10,
                kind: 'voice',
              },
            ],
          }),
        },
      )
      expect(missingAttRes.status).toBe(404)

      // HEAD & Range/206 & 416 on file download
      const downloadUrl = `${baseUrl}/api/container/v1/projects/${consultProject.id}/files/${voiceFile.id}/download`
      const headRes = await fetch(downloadUrl, { method: 'HEAD', headers: { Cookie: cookie } })
      expect(headRes.status).toBe(200)
      expect(headRes.headers.get('accept-ranges')).toBe('bytes')
      expect(headRes.headers.get('content-length')).toBe(String(audioBytes.byteLength))
      expect(headRes.headers.get('content-disposition')).toContain('inline;')

      const rangeRes = await fetch(downloadUrl, {
        headers: { Cookie: cookie, Range: 'bytes=0-9' },
      })
      expect(rangeRes.status).toBe(206)
      expect(rangeRes.headers.get('content-range')).toBe(`bytes 0-9/${audioBytes.byteLength}`)
      expect(Buffer.from(await rangeRes.arrayBuffer()).toString('utf8')).toBe('0123456789')

      const oobRangeRes = await fetch(downloadUrl, {
        headers: { Cookie: cookie, Range: 'bytes=99999-100010' },
      })
      expect(oobRangeRes.status).toBe(416)
      expect(oobRangeRes.headers.get('content-range')).toBe(`bytes */${audioBytes.byteLength}`)

      const forceDownloadRes = await fetch(`${downloadUrl}?download=1`, {
        method: 'HEAD',
        headers: { Cookie: cookie },
      })
      expect(forceDownloadRes.headers.get('content-disposition')).toContain('attachment;')

      // Bridge posts an approval_gate card (even with requireCreditHold=false) & non-approval card
      const bridgeHeaders = {
        Authorization: 'Bearer brg_voice_secret',
        'Content-Type': 'application/json',
      }

      await fetch(`${baseUrl}/api/bridge/v1/projects/${consultProject.id}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_clarify_1',
            card: {
              type: 'clarification_form',
              title: '补充问题',
              fields: [{ id: 'city', label: '城市', type: 'text', required: false }],
            },
          },
        }),
      })

      await fetch(`${baseUrl}/api/bridge/v1/projects/${consultProject.id}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_quote_1',
            card: {
              type: 'approval_gate',
              title: '方案确认与报价',
              summary: '全套技术与商务方案撰写',
              scopeItems: [{ label: '标书成稿' }],
              quote: { credits: 29900 },
              requireCreditHold: false,
            },
          },
        }),
      })

      // Direct approve on consult project enforces credit hold -> 402 insufficient_credits
      const brokeApproveRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/cards/crd_quote_1/respond`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'approve' }),
        },
      )
      expect(brokeApproveRes.status).toBe(402)

      // Simulated checkout rejects non-approval_gate card
      const wrongCardCheckout = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: consultProject.id,
            cardId: 'crd_clarify_1',
            paymentMethod: 'wxpay',
          }),
        },
      )
      expect(wrongCardCheckout.status).toBe(400)

      // Simulated checkout atomically tops up, holds credits, approves card & unlocks upload
      const checkoutKey = 'sim_pay_key_001'
      const simCheckoutRes = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: consultProject.id,
            cardId: 'crd_quote_1',
            paymentMethod: 'wxpay',
            idempotencyKey: checkoutKey,
          }),
        },
      )
      expect(simCheckoutRes.status).toBe(200)
      const simCheckoutBody = (await simCheckoutRes.json()) as {
        simulatedTopupCredits: number
        creditHold: { amountCredits: number; status: string }
        project: { uploadUnlocked: boolean; paymentStatus: string; status: string }
      }
      expect(simCheckoutBody.simulatedTopupCredits).toBe(29900)
      expect(simCheckoutBody.creditHold.amountCredits).toBe(29900)
      expect(simCheckoutBody.creditHold.status).toBe('held')
      expect(simCheckoutBody.project.uploadUnlocked).toBe(true)
      expect(simCheckoutBody.project.paymentStatus).toBe('held')
      expect(simCheckoutBody.project.status).toBe('in_progress')

      // Idempotent replay of simulated checkout
      const replayRes = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: consultProject.id,
            cardId: 'crd_quote_1',
            paymentMethod: 'wxpay',
            idempotencyKey: checkoutKey,
          }),
        },
      )
      expect(replayRes.status).toBe(200)
      const replayBody = (await replayRes.json()) as { simulatedTopupCredits: number }
      expect(replayBody.simulatedTopupCredits).toBe(0)

      // Now regular file upload succeeds!
      const unlockedUploadRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/files`,
        {
          method: 'POST',
          headers: {
            Cookie: cookie,
            'Content-Type': 'application/pdf',
            'X-Sandbox-Path': 'tender.pdf',
            'X-Sandbox-Filename': 'tender.pdf',
          },
          body: Buffer.from('%PDF-1.4 unlocked'),
        },
      )
      expect(unlockedUploadRes.status).toBe(201)

      // Bridge unlock-upload works on a second locked consult project
      const consult2Res = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '例外解锁测试', workflowMode: 'consult' }),
      })
      const { project: consult2 } = (await consult2Res.json()) as { project: { id: string } }
      const unlockRes = await fetch(
        `${baseUrl}/api/bridge/v1/projects/${consult2.id}/unlock-upload`,
        {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({ reason: 'VIP 先传后付' }),
        },
      )
      expect(unlockRes.status).toBe(200)
      const unlockBody = (await unlockRes.json()) as { project: { uploadUnlocked: boolean } }
      expect(unlockBody.project.uploadUnlocked).toBe(true)

      // SSE studio_status stream + GET /projects/:id studioStatus persistence
      const sseController = new AbortController()
      const sseRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}/events/stream?afterSeq=0`,
        {
          headers: { Cookie: cookie, Accept: 'text/event-stream' },
          signal: sseController.signal,
        },
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()

      // Wait for initial SSE handshake/drain so pglite-socket connection is idle before studio-status POST
      let collected = ''
      const initialChunk = await reader.read()
      if (initialChunk.value) {
        collected += decoder.decode(initialChunk.value, { stream: true })
      }
      await new Promise((r) => setTimeout(r, 80))

      // Emit studio-status update via bridge
      const studioRes = await fetch(
        `${baseUrl}/api/bridge/v1/projects/${consultProject.id}/studio-status`,
        {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({
            state: 'running',
            taskType: 'draft',
            summary: '后台工作室正在撰写标书初稿…',
            startedAt: new Date().toISOString(),
          }),
        },
      )
      const studioText = await studioRes.text()
      expect(studioRes.status, studioText).toBe(200)

      const deadline = Date.now() + 4000
      while (Date.now() < deadline && !collected.includes('event: studio_status')) {
        const { value, done } = await reader.read()
        if (done) break
        collected += decoder.decode(value, { stream: true })
      }
      sseController.abort()
      expect(collected).toContain('event: studio_status')
      expect(collected).toContain('后台工作室正在撰写标书初稿')

      const refreshedRes = await fetch(
        `${baseUrl}/api/container/v1/projects/${consultProject.id}`,
        { headers: { Cookie: cookie } },
      )
      const refreshed = (await refreshedRes.json()) as {
        project: { studioStatus: { state: string; taskType: string; summary: string } | null }
      }
      expect(refreshed.project.studioStatus?.state).toBe('running')
      expect(refreshed.project.studioStatus?.taskType).toBe('draft')
    },
  )

  it(
    'enforces boundary Range bytes=0-0 / malformed Range, cross-project & cross-tenant attachment 404, and non-audio MIME rejection',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-boundary-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_boundary_secret',
        AUTH_MODE: 'local_account',
        COOKIE_SECURE: 'false',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      const g1Res = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      const g1Cookie = (g1Res.headers.get('set-cookie') ?? '').split(';')[0]!
      const g2Res = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      const g2Cookie = (g2Res.headers.get('set-cookie') ?? '').split(';')[0]!

      const p1 = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { Cookie: g1Cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Boundary P1', workflowMode: 'consult' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const p1b = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { Cookie: g1Cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Boundary P1B', workflowMode: 'consult' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const p2 = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { Cookie: g2Cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Boundary P2', workflowMode: 'consult' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      for (const mime of ['application/pdf', 'text/html', 'image/png']) {
        const res = await fetch(`${baseUrl}/api/container/v1/projects/${p1.id}/voice`, {
          method: 'POST',
          headers: { Cookie: g1Cookie, 'Content-Type': mime },
          body: Buffer.from('not-audio'),
        })
        expect(res.status).toBe(400)
        expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
          'invalid_audio_type',
        )
      }

      const audioBytes = Buffer.from('0123456789ABCDEF')
      const voiceRes = await fetch(`${baseUrl}/api/container/v1/projects/${p1.id}/voice`, {
        method: 'POST',
        headers: {
          Cookie: g1Cookie,
          'Content-Type': 'audio/webm;codecs=opus',
          'X-Sandbox-Path': '../../evil.txt',
        },
        body: audioBytes,
      })
      expect(voiceRes.status).toBe(201)
      const { file: vFile } = (await voiceRes.json()) as { file: { id: string; path: string } }
      expect(vFile.path).toMatch(/^voice\/[0-9a-f-]+\.webm$/)

      // Cross-project (same tenant) and cross-tenant fileId in POST /events -> 404 file_not_found
      for (const target of [
        { projectId: p1b.id, cookie: g1Cookie },
        { projectId: p2.id, cookie: g2Cookie },
      ]) {
        const attRes = await fetch(
          `${baseUrl}/api/container/v1/projects/${target.projectId}/events`,
          {
            method: 'POST',
            headers: { Cookie: target.cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              body: 'cross attachment',
              attachments: [
                {
                  fileId: vFile.id,
                  filename: 'v.webm',
                  mimeType: 'audio/webm',
                  bytes: audioBytes.byteLength,
                  kind: 'voice',
                },
              ],
            }),
          },
        )
        expect(attRes.status).toBe(404)
        expect(((await attRes.json()) as { error: { code: string } }).error.code).toBe(
          'file_not_found',
        )
      }

      // Range: bytes=0-0 -> 206, Range: bytes=abc-def -> 416
      const dlUrl = `${baseUrl}/api/container/v1/projects/${p1.id}/files/${vFile.id}/download`
      const r00 = await fetch(dlUrl, { headers: { Cookie: g1Cookie, Range: 'bytes=0-0' } })
      expect(r00.status).toBe(206)
      expect(r00.headers.get('content-range')).toBe(`bytes 0-0/${audioBytes.byteLength}`)
      expect(Buffer.from(await r00.arrayBuffer()).toString('utf8')).toBe('0')

      const rMalformed = await fetch(dlUrl, {
        headers: { Cookie: g1Cookie, Range: 'bytes=abc-def' },
      })
      expect(rMalformed.status).toBe(416)
      expect(rMalformed.headers.get('content-range')).toBe(`bytes */${audioBytes.byteLength}`)
    },
  )

  it(
    'prevents cross-project credit hold hijacking when the same idempotencyKey is reused across two projects',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-idem-bug-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_idem_bug_secret',
        AUTH_MODE: 'local_account',
        COOKIE_SECURE: 'false',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl
      const bridgeHeaders = {
        Authorization: 'Bearer brg_idem_bug_secret',
        'Content-Type': 'application/json',
      }

      const guestRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      const cookie = (guestRes.headers.get('set-cookie') ?? '').split(';')[0]!

      const pA = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Project A', workflowMode: 'consult' }),
          })
        ).json()) as { project: { id: string } }
      ).project
      const pB = (
        (await (
          await fetch(`${baseUrl}/api/container/v1/projects`, {
            method: 'POST',
            headers: { Cookie: cookie, 'Content-Type': 'application/json' },
            body: JSON.stringify({ title: 'Project B', workflowMode: 'consult' }),
          })
        ).json()) as { project: { id: string } }
      ).project

      await fetch(`${baseUrl}/api/bridge/v1/projects/${pA.id}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_idem_a',
            card: {
              type: 'approval_gate',
              title: 'Quote A',
              summary: 'Quote A',
              scopeItems: [{ label: 'Scope A' }],
              quote: { credits: 29900 },
              requireCreditHold: false,
            },
          },
        }),
      })
      await fetch(`${baseUrl}/api/bridge/v1/projects/${pB.id}/events`, {
        method: 'POST',
        headers: bridgeHeaders,
        body: JSON.stringify({
          payload: {
            kind: 'card',
            cardId: 'crd_idem_b',
            card: {
              type: 'approval_gate',
              title: 'Quote B',
              summary: 'Quote B',
              scopeItems: [{ label: 'Scope B' }],
              quote: { credits: 50000 },
              requireCreditHold: false,
            },
          },
        }),
      })

      // Checkout Project A with explicit idempotencyKey
      const resA = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: pA.id,
            cardId: 'crd_idem_a',
            paymentMethod: 'wxpay',
            idempotencyKey: 'shared_client_idem_key',
          }),
        },
      )
      expect(resA.status).toBe(200)
      const bodyA = (await resA.json()) as {
        creditHold: { id: string; projectId: string; amountCredits: number }
      }
      expect(bodyA.creditHold.projectId).toBe(pA.id)

      // Checkout Project B reusing the same idempotencyKey must NOT attach Project A's hold to Project B
      const resB = await fetch(
        `${baseUrl}/api/container/v1/payments/dev-simulated/checkout`,
        {
          method: 'POST',
          headers: { Cookie: cookie, 'Content-Type': 'application/json' },
          body: JSON.stringify({
            projectId: pB.id,
            cardId: 'crd_idem_b',
            paymentMethod: 'wxpay',
            idempotencyKey: 'shared_client_idem_key',
          }),
        },
      )
      expect(resB.status).toBe(200)
      const bodyB = (await resB.json()) as {
        creditHold: { id: string; projectId: string; amountCredits: number }
        project: { activeHoldId: string | null; uploadUnlocked: boolean }
      }
      expect(bodyB.creditHold.projectId).toBe(pB.id)
      expect(bodyB.creditHold.id).not.toBe(bodyA.creditHold.id)
      expect(bodyB.creditHold.amountCredits).toBe(50000)
      expect(bodyB.project.activeHoldId).toBe(bodyB.creditHold.id)

      const credits = (await (
        await fetch(`${baseUrl}/api/container/v1/credits`, { headers: { Cookie: cookie } })
      ).json()) as { account: { heldCredits: number }; holds: Array<{ projectId: string }> }
      expect(credits.account.heldCredits).toBe(79900)
      expect(credits.holds).toHaveLength(2)
    },
  )

  it(
    'supports iOS Safari audio/mp4 & audio/aac voice uploads and zero-cost consult upload_locked copy',
    { timeout: 20_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())

      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m1-ios-zero-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const zeroManifest = {
        id: 'zero-pilot-v1',
        version: '1.0.0-free',
        name: 'Zero Pilot',
        description: 'Zero-cost pilot test',
        branding: {
          title: 'Zero Pilot',
          subtitle: 'Zero-cost test',
          accentColor: '#9E472A',
          locale: 'zh-CN',
        },
        primitives: [
          { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
          { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
          { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
          { id: 'billing_credits', enabled: true, tier: 'standard', config: {} },
        ],
        intake: { fields: [] },
        stages: [{ id: 'draft', label: 'Draft' }],
        pricingPolicy: {
          currency: 'CNY',
          creditsPerYuan: 100,
          holdOnApprovalGate: false,
          settleOnDeliverablePublish: false,
          starterGrantCredits: 0,
          tiers: [{ id: 'free', label: 'Free', credits: 0, summary: '¥0' }],
          outcomeFees: {
            analysisCredits: 0,
            initialDraftCredits: 0,
            includedFreeRevisions: 2,
            revisionRequestCredits: 0,
            finalAcceptanceCredits: 0,
            currency: 'CNY',
            creditsPerYuan: 100,
          },
        },
      }

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_ios_zero_secret',
        AUTH_MODE: 'local_account',
        COOKIE_SECURE: 'false',
        CONTAINER_DEFINITION_JSON: JSON.stringify(zeroManifest),
      })
      cleanups.push(() => runtime.close())
      const baseUrl = runtime.baseUrl

      const guestRes = await fetch(`${baseUrl}/api/container/v1/auth/guest`, { method: 'POST' })
      const cookie = (guestRes.headers.get('set-cookie') ?? '').split(';')[0]!

      const projRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'iOS Voice Zero Pilot', workflowMode: 'consult' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      // Locked upload error on zero-cost container must NOT mention payment ("付款")
      const lockedRes = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          Cookie: cookie,
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': 'spec.md',
        },
        body: Buffer.from('locked'),
      })
      expect(lockedRes.status).toBe(403)
      const lockedJson = (await lockedRes.json()) as { error: { code: string; message: string } }
      expect(lockedJson.error.code).toBe('upload_locked')
      expect(lockedJson.error.message).not.toContain('付款')

      // iOS Safari audio/mp4;codecs=mp4a.40.2 -> saved as .m4a with audio/mp4 MIME & inline Range 206
      const mp4Voice = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'audio/mp4;codecs=mp4a.40.2' },
        body: Buffer.from('00000020ftypM4A '),
      })
      expect(mp4Voice.status).toBe(201)
      const { file: m4aFile } = (await mp4Voice.json()) as {
        file: { id: string; path: string; mimeType: string }
      }
      expect(m4aFile.path).toMatch(/^voice\/[0-9a-f-]+\.m4a$/)
      expect(m4aFile.mimeType).toBe('audio/mp4')

      const m4aRange = await fetch(
        `${baseUrl}/api/container/v1/projects/${project.id}/files/${m4aFile.id}/download?inline=1`,
        { headers: { Cookie: cookie, Range: 'bytes=0-7' } },
      )
      expect(m4aRange.status).toBe(206)
      expect(m4aRange.headers.get('content-type')).toBe('audio/mp4')
      expect(m4aRange.headers.get('content-disposition')).toContain('inline;')

      // audio/x-aac variant -> saved as .aac
      const aacVoice = await fetch(`${baseUrl}/api/container/v1/projects/${project.id}/voice`, {
        method: 'POST',
        headers: { Cookie: cookie, 'Content-Type': 'audio/x-aac' },
        body: Buffer.from('ADTS-AAC-DATA'),
      })
      expect(aacVoice.status).toBe(201)
      const { file: aacFile } = (await aacVoice.json()) as { file: { path: string } }
      expect(aacFile.path).toMatch(/^voice\/[0-9a-f-]+\.aac$/)
    },
  )
})
