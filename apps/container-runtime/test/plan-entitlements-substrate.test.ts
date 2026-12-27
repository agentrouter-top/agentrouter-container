// End-to-End Server Enforcement Tests for All 7 Canonical Declarative Entitlements:
// 1. collaborationModes (incl. sealing literal `/swarm` slash text bypass with graceful downgrade!)
// 2. maxActiveProjects
// 3. liveTeamBoard (SSE suppression on non-entitled accounts, live stream on Pro!)
// 4. meetingCaptureEnabled
// 5. meetingCaptureMaxMinutes (estimate clamp + session reject + chunk pause with `entitlement_duration_cap`)
// 6. wechatChannelsLimit (qr-start + POST /external-endpoints)
// 7. peerAgentContactsLimit (POST /api/container/v1/mesh/links)
// Plus DTO exposure on `/me`, `/billing/summary`, `/billing/plans`, `/api/bridge/v1/projects`, and `/claim`.
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { startContainerRuntime } from '../server/index.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..')

async function createTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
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

function extractCookie(res: Response): string {
  return (res.headers.get('set-cookie') ?? '').split(';')[0] ?? ''
}

async function registerUser(
  base: string,
  username: string,
  name: string,
): Promise<{ cookie: string; subject: string }> {
  const res = await fetch(`${base}/api/container/v1/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username, password: 'Password123!', name }),
  })
  expect(res.status).toBe(201)
  const data = (await res.json()) as { subject: string }
  return { cookie: extractCookie(res), subject: data.subject }
}

/** Build a valid minimal 16kHz 16-bit mono PCM WAV buffer with exact duration. */
function makeMinimalWav(durationSec = 1): Uint8Array<ArrayBuffer> {
  const sampleRate = 16_000
  const numSamples = Math.max(160, Math.round(sampleRate * durationSec))
  const dataBytes = numSamples * 2
  const ab = new ArrayBuffer(44 + dataBytes)
  const buf = Buffer.from(ab)
  buf.write('RIFF', 0, 'ascii')
  buf.writeUInt32LE(36 + dataBytes, 4)
  buf.write('WAVE', 8, 'ascii')
  buf.write('fmt ', 12, 'ascii')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36, 'ascii')
  buf.writeUInt32LE(dataBytes, 40)
  // Non-silent simple wave so silence fast-skip does not mark silent
  for (let i = 0; i < numSamples; i += 1) {
    buf.writeInt16LE(i % 2 === 0 ? 4000 : -4000, 44 + i * 2)
  }
  return new Uint8Array(ab)
}

async function readSseUntilSynced(url: string, headers: Record<string, string>): Promise<string> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 5000)
  try {
    const res = await fetch(url, { headers, signal: ac.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let acc = ''
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      acc += decoder.decode(value, { stream: true })
      if (acc.includes('event: sse_synced')) {
        ac.abort()
        break
      }
    }
    return acc
  } catch (err) {
    if ((err as { name?: string })?.name === 'AbortError') return ''
    throw err
  } finally {
    clearTimeout(timer)
  }
}

const TEST_PLANS = [
  {
    id: 'standard_monthly',
    label: '标准月卡',
    priceCredits: 9900,
    monthlyTokens: 200_000,
    tierOrder: 1,
    scope: 'app_scoped',
    planKind: 'monthly_pool',
    resetPolicy: 'monthly_cycle',
    poolPoints: 9900,
    summary: '个人标准协同',
    entitlements: {
      collaborationModes: ['teamwork'],
      maxActiveProjects: 5,
      liveTeamBoard: false,
      meetingCaptureEnabled: true,
      meetingCaptureMaxMinutes: 60,
      wechatChannelsLimit: 2,
      peerAgentContactsLimit: 5,
    },
  },
  {
    id: 'pro_monthly',
    label: '专业协同月卡',
    priceCredits: 29900,
    monthlyTokens: 1_000_000,
    tierOrder: 2,
    scope: 'app_scoped',
    planKind: 'monthly_pool',
    resetPolicy: 'monthly_cycle',
    poolPoints: 29900,
    summary: '解锁专家团作战与实时白板',
    entitlements: {
      collaborationModes: ['teamwork', 'swarm'],
      maxActiveProjects: 0,
      liveTeamBoard: true,
      meetingCaptureEnabled: true,
      meetingCaptureMaxMinutes: 360,
      wechatChannelsLimit: 5,
      peerAgentContactsLimit: 50,
    },
    laneQuotaPolicy: {
      reserveCredits: 1500,
      reserveEffortLevel: 'medium',
    },
  },
]

describe('Unified Plan Entitlements Substrate — All 7 Canonical Gates & Bridge/Me DTOs', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('contains ZERO hardcoded commercial retail prices in billing-authority, plan-catalog-repo, and trial-grants-repo', async () => {
    const files = [
      'packages/container-protocol/src/billing-authority.ts',
      'apps/container-runtime/server/domains/billing/billing-authority.ts',
      'apps/container-runtime/server/domains/billing/plan-catalog-repo.ts',
      'apps/container-runtime/server/domains/billing/trial-grants-repo.ts',
    ]
    for (const rel of files) {
      const src = await readFile(path.join(REPO_ROOT, rel), 'utf8')
      expect(src, `${rel} must not hardcode commercial retail CNY prices`).not.toMatch(
        /priceFen:\s*[1-9]\d{2,}/,
      )
      expect(src, `${rel} must not hardcode retail priceCredits`).not.toMatch(
        /priceCredits:\s*[1-9]\d{2,}/,
      )
    }
  })

  it(
    'enforces all 7 entitlements end-to-end (literal /swarm downgrade, maxActiveProjects, liveTeamBoard SSE, meetingCaptureEnabled/MaxMinutes, wechatChannelsLimit, peerAgentContactsLimit) and exposes runtimeEntitlements + billingSnapshot',
    { timeout: 45_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-ent7-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_ent7_secret'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        ADMIN_TOKEN: 'adm_ent7_secret',
        AUTH_MODE: 'local_account',
        SESSION_SECRET: 'ent7-secret',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        ASR_ENABLED: 'true',
        ASR_BASE_URL: 'https://mock-asr.example.com/v1',
        ASR_API_KEY: 'mock-asr-key',
        MONTHLY_PLANS_JSON: JSON.stringify(TEST_PLANS),
        TRIAL_WELCOME_POOL_POINTS: '1000',
        TRIAL_WELCOME_WORKER_CAP_POINTS: '700',
      })
      cleanups.push(() => runtime.close())
      const base = runtime.baseUrl

      // Register Trial User & Claim Trial Welcome (gets all 7 trial preset restrictions!)
      const trialUser = await registerUser(base, 'trial_u1', 'Trial User')
      const claimRes = await fetch(`${base}/api/container/v1/billing/trial/claim`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({}),
      })
      expect(claimRes.status).toBe(201)

      // A. `/me` exposes runtimeEntitlements, reserveEffortLevel='medium', billingAuthorityMode='standalone'
      const me = (await (
        await fetch(`${base}/api/container/v1/me`, { headers: { Cookie: trialUser.cookie } })
      ).json()) as {
        billingAuthorityMode: string
        reserveEffortLevel: string
        runtimeEntitlements: {
          planId: string
          collaborationModes: string[]
          liveTeamBoard: boolean
          swarmUpgradePlanName: string | null
          reserveEffortLevel: string
          reserveEffortApplyStrategy: string
          maxActiveProjects: number
          meetingCaptureEnabled: boolean
          meetingCaptureMaxMinutes: number
          wechatChannelsLimit: number
          peerAgentContactsLimit: number
        }
      }
      expect(me.billingAuthorityMode).toBe('standalone')
      expect(me.reserveEffortLevel).toBe('medium')
      expect(me.runtimeEntitlements).toMatchObject({
        planId: 'trial_welcome',
        collaborationModes: ['single', 'teamwork'],
        liveTeamBoard: false,
        swarmUpgradePlanName: '专业协同月卡',
        reserveEffortLevel: 'medium',
        reserveEffortApplyStrategy: 'prompt_only_no_respawn',
        maxActiveProjects: 1,
        meetingCaptureEnabled: true,
        meetingCaptureMaxMinutes: 15,
        wechatChannelsLimit: 1,
        peerAgentContactsLimit: 1,
      })

      // B. `/billing/summary` & `/billing/plans` expose normalized `billingSnapshot` v2.0
      const summary = (await (
        await fetch(`${base}/api/container/v1/billing/summary`, {
          headers: { Cookie: trialUser.cookie },
        })
      ).json()) as {
        billingAuthorityMode: string
        billingSnapshot: {
          schemaVersion: string
          authorityMode: string
          pools: Array<{ planKind: string; totalAmount: number; workerPoolCapAmount: number }>
          activePlan: { planId: string }
        }
      }
      expect(summary.billingAuthorityMode).toBe('standalone')
      expect(summary.billingSnapshot.schemaVersion).toBe('2.0')
      expect(summary.billingSnapshot.activePlan.planId).toBe('trial_welcome')
      expect(summary.billingSnapshot.pools[0]).toMatchObject({
        planKind: 'trial_welcome',
        totalAmount: 1000,
        workerPoolCapAmount: 700,
      })

      // C. Gate #2: `maxActiveProjects = 1` on Trial
      const p1Res = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ title: 'Trial Project 1', workflowMode: 'direct' }),
      })
      expect(p1Res.status).toBe(201)
      const p1 = ((await p1Res.json()) as { project: { id: string } }).project

      const p2Blocked = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ title: 'Trial Project 2', workflowMode: 'direct' }),
      })
      expect(p2Blocked.status).toBe(403)
      expect(((await p2Blocked.json()) as { error: string; featureKey: string })).toMatchObject({
        error: 'active_project_limit_reached',
        featureKey: 'maxActiveProjects',
      })

      // D. Bridge `/api/bridge/v1/projects` & `/claim` expose `runtimeEntitlements` + `policyMeta.reserveEffortLevel`
      const claimBridgeRes = await fetch(`${base}/api/bridge/v1/projects/${p1.id}/claim`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${bridgeToken}`,
        },
        body: JSON.stringify({ agentId: 'watch_1', executorId: 'exec_1' }),
      })
      expect(claimBridgeRes.status).toBe(200)
      const claimed = (await claimBridgeRes.json()) as {
        project: {
          runtimeEntitlements: {
            planId: string
            collaborationModes: string[]
            liveTeamBoard: boolean
            reserveEffortLevel: string
          }
          usageSummary?: {
            laneQuota?: {
              policyMeta?: {
                reserveEffortLevel: string
                messages?: { frontdeskUpgradeAdvisorNote?: string }
              }
            }
          }
        }
      }
      expect(claimed.project.runtimeEntitlements.planId).toBe('trial_welcome')
      expect(claimed.project.runtimeEntitlements.collaborationModes).toEqual(['single', 'teamwork'])
      expect(claimed.project.runtimeEntitlements.liveTeamBoard).toBe(false)
      expect(claimed.project.runtimeEntitlements.reserveEffortLevel).toBe('medium')

      // E. Gate #1: Literal `/swarm ...` slash bypass is SEALED & gracefully downgraded to `teamwork` (`201`, NOT 402!)
      const slashSwarmRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ body: '/swarm 请专家团分析这份标书核心评分点' }),
      })
      expect(slashSwarmRes.status).toBe(201)
      const slashSwarmJson = (await slashSwarmRes.json()) as {
        event: { payload: { meta?: Record<string, unknown> } }
        downgraded?: {
          from: string
          to: string
          reason: string
          requiredPlanId: string
          requiredPlanName: string
        }
      }
      expect(slashSwarmJson.downgraded).toMatchObject({
        from: 'swarm',
        to: 'teamwork',
        reason: 'entitlement_required',
        requiredPlanId: 'pro_monthly',
        requiredPlanName: '专业协同月卡',
      })
      expect(slashSwarmJson.event.payload.meta?.collaborationMode).toBe('teamwork')
      expect(slashSwarmJson.event.payload.meta?.swarmDowngradedByEntitlement).toBe(true)
      expect(slashSwarmJson.event.payload.meta?.slashCommand).toBeUndefined()

      // F. Gate #3: `liveTeamBoard = false` suppresses `swarm_board_post` SSE events while allowing regular events!
      await runtime.store.postAgentEvent(p1.id, 'watch_1', {
        payload: {
          kind: 'team_activity',
          agentRole: 'swarm_board',
          taskType: 'swarm_board_post',
          status: 'working',
          summary: 'Secret Swarm Board Post',
        },
      })
      await runtime.store.postAgentEvent(p1.id, 'watch_1', {
        payload: {
          kind: 'text',
          body: 'Normal advisor response',
          format: 'plain',
          attachments: [],
        },
      })
      const trialSse = await readSseUntilSynced(
        `${base}/api/container/v1/projects/${p1.id}/events/stream?afterSeq=0`,
        { Cookie: trialUser.cookie },
      )
      expect(trialSse).toContain('Normal advisor response')
      expect(trialSse).not.toContain('Secret Swarm Board Post')

      // G. Gate #4 & #5: `meetingCaptureEnabled` & `meetingCaptureMaxMinutes = 15`
      const estRes = await fetch(
        `${base}/api/container/v1/projects/${p1.id}/meetings/estimate?durationSec=3600`,
        { headers: { Cookie: trialUser.cookie } },
      )
      expect(estRes.status).toBe(200)
      const estJson = (await estRes.json()) as {
        enabled: boolean
        maxSessionDurationSec: number
        entitlementMaxMinutes: number
      }
      expect(estJson.enabled).toBe(true)
      expect(estJson.maxSessionDurationSec).toBe(15 * 60)
      expect(estJson.entitlementMaxMinutes).toBe(15)

      // Creating a 20-minute meeting on Trial (cap 15 min) -> 403 entitlement_required!
      const mtgTooLong = await fetch(`${base}/api/container/v1/projects/${p1.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({
          sourceKind: 'file_import',
          title: '20m Meeting',
          expectedDurationSec: 20 * 60,
        }),
      })
      expect(mtgTooLong.status).toBe(403)
      expect(((await mtgTooLong.json()) as { featureKey: string; maxMinutes: number })).toMatchObject({
        featureKey: 'meetingCaptureMaxMinutes',
        maxMinutes: 15,
      })

      // Creating a 10-minute live session succeeds; exceeding 15 min on chunk upload pauses gracefully with `entitlement_duration_cap`!
      const mtgOk = await fetch(`${base}/api/container/v1/projects/${p1.id}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ sourceKind: 'live_recording', title: 'Trial Live Meeting' }),
      })
      expect(mtgOk.status).toBe(201)
      const mtgSessionId = ((await mtgOk.json()) as { session: { id: string } }).session.id

      const wav1 = makeMinimalWav(1)
      const chunk0 = await fetch(
        `${base}/api/container/v1/projects/${p1.id}/meetings/${mtgSessionId}/chunks/0`,
        {
          method: 'PUT',
          headers: {
            Cookie: trialUser.cookie,
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'ck_ent_0',
            'X-Chunk-Duration-Ms': '1000',
          },
          body: wav1,
        },
      )
      expect(chunk0.status).toBe(201)

      // Advance recorded duration to 14m30s, then upload a 60s chunk -> exceeds 15m cap -> pauses with entitlement_duration_cap!
      await runtime.store.pool.query(
        `UPDATE meeting_sessions SET actual_audio_seconds = 870 WHERE id = $1`,
        [mtgSessionId],
      )
      const chunk1Over = await fetch(
        `${base}/api/container/v1/projects/${p1.id}/meetings/${mtgSessionId}/chunks/1`,
        {
          method: 'PUT',
          headers: {
            Cookie: trialUser.cookie,
            'Content-Type': 'audio/wav',
            'X-Idempotency-Key': 'ck_ent_1',
            'X-Chunk-Duration-Ms': '60000',
          },
          body: wav1,
        },
      )
      expect(chunk1Over.status).toBe(403)
      const overJson = (await chunk1Over.json()) as {
        error: string
        featureKey: string
        asrPausedReason: string
        session: { asrPausedReason: string; chunkCount: number }
      }
      expect(overJson).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'meetingCaptureMaxMinutes',
        asrPausedReason: 'entitlement_duration_cap',
      })
      expect(overJson.session.asrPausedReason).toBe('entitlement_duration_cap')
      expect(overJson.session.chunkCount).toBe(1) // prior chunk preserved!

      // H. Gate #6: `wechatChannelsLimit = 1` on Trial
      await runtime.externalIngest.ingestService.endpoints.upsertWechatIlinkEndpoint({
        ownerSubject: trialUser.subject,
        displayName: 'WeChat #1',
        credentials: {
          bot_token: 'tok_u1_1',
          ilink_bot_id: 'bot_u1_first',
          baseurl: 'https://ilinkai.weixin.qq.com',
          ilink_user_id: 'wx_u1_first',
          cdn_baseurl: 'https://novac2c.cdn.weixin.qq.com/c2c',
        },
      })
      const wx2Blocked = await fetch(
        `${base}/api/container/v1/external-endpoints/wechat/qr-start`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
          body: JSON.stringify({}),
        },
      )
      expect(wx2Blocked.status).toBe(403)
      expect(((await wx2Blocked.json()) as { error: string; featureKey: string })).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'wechatChannelsLimit',
      })

      const wxCreateBlocked = await fetch(`${base}/api/container/v1/external-endpoints`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({
          kind: 'wechat_ilink',
          displayName: 'Second WeChat',
          status: 'pending_bind',
        }),
      })
      expect(wxCreateBlocked.status).toBe(403)
      expect(((await wxCreateBlocked.json()) as { featureKey: string }).featureKey).toBe(
        'wechatChannelsLimit',
      )

      // I. Gate #7: `peerAgentContactsLimit = 1` on Trial
      // Seed 3 projects directly in DB to test creating 1st vs 2nd mesh link under Trial cap=1
      await runtime.store.pool.query(
        `INSERT INTO projects (id, container_id, subject, title, status, created_at, updated_at)
         VALUES ('prj_mesh_b', 'bid-delivery-v1', $1, 'Mesh B', 'open', NOW(), NOW()),
                ('prj_mesh_c', 'bid-delivery-v1', $1, 'Mesh C', 'open', NOW(), NOW())`,
        [trialUser.subject],
      )
      const link1Res = await fetch(`${base}/api/container/v1/mesh/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ sourceProjectId: p1.id, targetProjectId: 'prj_mesh_b' }),
      })
      expect(link1Res.status).toBe(201)

      const link2Blocked = await fetch(`${base}/api/container/v1/mesh/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ sourceProjectId: p1.id, targetProjectId: 'prj_mesh_c' }),
      })
      expect(link2Blocked.status).toBe(403)
      expect(((await link2Blocked.json()) as { error: string; featureKey: string })).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'peerAgentContactsLimit',
      })

      // J. Upgrade Trial User to `pro_monthly` -> unlocks ALL 7 gates cleanly!
      const upgRes = await fetch(`${base}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ planId: 'pro_monthly', simulated: true }),
      })
      expect(upgRes.status).toBe(201)

      // Now `/swarm` lands natively without downgrade, `liveTeamBoard` SSE streams swarm_board_post, and 2nd mesh link succeeds!
      const proSwarmRes = await fetch(`${base}/api/container/v1/projects/${p1.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ body: '/swarm 启动专业版专家团' }),
      })
      expect(proSwarmRes.status).toBe(201)
      const proSwarmJson = (await proSwarmRes.json()) as {
        downgraded?: unknown
        event: { payload: { meta?: Record<string, unknown> } }
      }
      expect(proSwarmJson.downgraded).toBeUndefined()
      expect(proSwarmJson.event.payload.meta?.slashCommand).toBe('swarm')

      const proSse = await readSseUntilSynced(
        `${base}/api/container/v1/projects/${p1.id}/events/stream?afterSeq=0`,
        { Cookie: trialUser.cookie },
      )
      expect(proSse).toContain('Secret Swarm Board Post')

      const link2ProOk = await fetch(`${base}/api/container/v1/mesh/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: trialUser.cookie },
        body: JSON.stringify({ sourceProjectId: p1.id, targetProjectId: 'prj_mesh_c' }),
      })
      expect(link2ProOk.status).toBe(201)
    },
  )

  it(
    'blocks meeting capture completely when meetingCaptureEnabled=false via declarative entitlement config',
    { timeout: 25_000 },
    async () => {
      const db = await createTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mtg-off-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_mtg_off',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        ASR_ENABLED: 'true',
        ASR_BASE_URL: 'https://mock-asr.example.com/v1',
        ASR_API_KEY: 'mock-key',
        DEFAULT_ENTITLEMENTS_JSON: JSON.stringify({ meetingCaptureEnabled: false }),
      })
      cleanups.push(() => runtime.close())

      const pRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'no_mtg_u1' },
        body: JSON.stringify({ title: 'No Meeting Project', workflowMode: 'direct' }),
      })
      const pid = ((await pRes.json()) as { project: { id: string } }).project.id

      const est = (await (
        await fetch(`${runtime.baseUrl}/api/container/v1/projects/${pid}/meetings/estimate`, {
          headers: { 'X-Subject': 'no_mtg_u1' },
        })
      ).json()) as { enabled: boolean; entitlementBlocked: boolean }
      expect(est.enabled).toBe(false)
      expect(est.entitlementBlocked).toBe(true)

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${pid}/meetings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'no_mtg_u1' },
        body: JSON.stringify({ sourceKind: 'live_recording', title: 'Blocked' }),
      })
      expect(createRes.status).toBe(403)
      expect(((await createRes.json()) as { error: string; featureKey: string })).toMatchObject({
        error: 'entitlement_required',
        featureKey: 'meetingCaptureEnabled',
      })
    },
  )
})
