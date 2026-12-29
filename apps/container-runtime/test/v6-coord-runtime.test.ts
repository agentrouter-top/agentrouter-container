// End-to-end server verification for V6 Coordinator Runtime (Track 1):
// 1. Quote-reply (`replyToSeq` / `replyToExcerpt`) validation, server-side backfill,
//    strict tenant/project scoping (blocks cross-project & manual_release working-event injection).
// 2. Server-verified `fileReceipts` (verifies project & shared-space fileIds, rejects cross-project
//    fileId spoofing, backfills fileId for real filenames, drops fabricated filenames) & SSE streaming.
// 3. Real heartbeat freshness telemetry (`executorOnline`, `lastExecutorHeartbeatAt`, `lastTurnProgressAt`)
//    across `/me`, `/projects`, `/projects/:id`, and SSE (`/events/stream`: `sse_synced`, `executor_status`, `studio_status`).
// 4. `loadAgentProfile` never silently overrides `frontdeskModel` to slow `Gemini Neon (High)`.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { PLATFORM_CAPABILITY_CATALOG } from '@agentrouter-top/container-protocol'
import { DEFAULT_GENERIC_CONTAINER } from '../server/config.ts'
import { loadAgentProfile } from '../server/config/agent-profile.ts'
import { startContainerRuntime } from '../server/index.ts'

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()!()
})

async function createTestDbUrl(): Promise<string> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const db = new PGlite()
  await db.waitReady
  const server = new PGLiteSocketServer({ db, host: '127.0.0.1', port: 0 })
  await server.start()
  const port = server.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGlite socket conn')
  cleanups.push(async () => {
    await server.stop()
    await db.close()
    if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
    else process.env.PG_POOL_MAX = prevPoolMax
  })
  return `postgres://postgres@127.0.0.1:${port}/postgres`
}

interface ParsedSseFrame {
  event: string
  data: Record<string, unknown>
}

async function readSseFramesUntil(
  url: string,
  headers: Record<string, string>,
  predicate: (frames: ParsedSseFrame[]) => boolean,
  timeoutMs = 5_000,
): Promise<ParsedSseFrame[]> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  const frames: ParsedSseFrame[] = []
  try {
    const res = await fetch(url, { headers, signal: controller.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (!predicate(frames)) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const blocks = buf.split('\n\n')
      buf = blocks.pop() ?? ''
      for (const block of blocks) {
        if (!block.trim() || block.startsWith(':')) continue
        let ev = 'message'
        const dataLines: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) ev = line.slice(6).trim()
          else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart())
        }
        if (dataLines.length > 0) {
          frames.push({ event: ev, data: JSON.parse(dataLines.join('\n')) as Record<string, unknown> })
        }
      }
    }
    controller.abort()
    await reader.cancel().catch(() => {})
    return frames
  } finally {
    clearTimeout(timer)
  }
}

describe('V6 Coordinator Runtime Server: Quote-Reply, Server-Verified File Receipts & Real Freshness Telemetry', () => {
  it('loadAgentProfile keeps frontdeskModel null by default (never silently slow Gemini Neon) and honors explicit config', () => {
    const defaultProfile = loadAgentProfile({}, DEFAULT_GENERIC_CONTAINER, 'local_bridge')
    expect(defaultProfile.frontdeskModel).toBeNull()

    const explicitProfile = loadAgentProfile(
      { AGENT_FRONTDESK_MODEL: 'Gemini Helium (High)' },
      DEFAULT_GENERIC_CONTAINER,
      'local_bridge',
    )
    expect(explicitProfile.frontdeskModel).toBe('Gemini Helium (High)')
    expect(PLATFORM_CAPABILITY_CATALOG.primitives.length).toBeGreaterThan(0)
  })

  it('validates & backfills replyToSeq/replyToExcerpt, verifies fileReceipts strictly per project/tenant, and streams over SSE', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v6-srv-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_v6_srv_token'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: bridgeToken,
      SSE_POLL_INTERVAL_MS: '100',
      SSE_KEEPALIVE_INTERVAL_MS: '15000',
    })
    cleanups.push(() => rt.close())

    // Create Project A (alice) and Project B (bob)
    const projARes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: 'Project A' }),
    })
    expect(projARes.status).toBe(201)
    const projectA = ((await projARes.json()) as { project: { id: string } }).project.id

    const projBRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
      body: JSON.stringify({ title: 'Project B' }),
    })
    expect(projBRes.status).toBe(201)
    const projectB = ((await projBRes.json()) as { project: { id: string } }).project.id

    // Post customer message on Project A and Project B
    const msgARes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectA}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: '请核对附件里的交付周期和质保条款。' }),
    })
    expect(msgARes.status).toBe(201)
    const msgASeq = ((await msgARes.json()) as { event: { seq: number } }).event.seq

    const msgBRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectB}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
      body: JSON.stringify({ body: 'SECRET_PROJECT_B_CONFIDENTIAL_PRICE_999999' }),
    })
    expect(msgBRes.status).toBe(201)
    const msgBSeq = ((await msgBRes.json()) as { event: { seq: number } }).event.seq

    // 1. Cross-project replyToSeq injection on Project A targeting Project B's seq MUST fail with 400 (zero leak!)
    const crossCustomerQuote = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectA}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: '想偷看项目B', replyToSeq: msgBSeq }),
    })
    expect(crossCustomerQuote.status).toBe(400)
    const crossCustomerJson = (await crossCustomerQuote.json()) as { error: { code: string; message: string } }
    expect(crossCustomerJson.error.code).toBe('invalid_reply_to_seq')
    expect(JSON.stringify(crossCustomerJson)).not.toContain('SECRET_PROJECT_B')

    // Cross-project replyToSeq injection on Bridge agent event MUST also fail with 400
    const crossBridgeQuote = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projectA}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Agent-Id': 'watch-v6',
      },
      body: JSON.stringify({
        payload: { kind: 'text', body: '非法跨项目引用', replyToSeq: msgBSeq },
      }),
    })
    expect(crossBridgeQuote.status).toBe(400)

    // 2. Upload real file on Project A and another file on Project B
    const uploadedA = await rt.store.uploadFile({
      projectId: projectA,
      expectedSubject: 'alice',
      area: 'inputs',
      relativePath: 'spec.md',
      filename: 'spec.md',
      mimeType: 'text/markdown',
      data: new TextEncoder().encode('# 交付规范\n周期 15 天'),
      uploadedBy: 'customer',
    })
    const uploadedB = await rt.store.uploadFile({
      projectId: projectB,
      expectedSubject: 'bob',
      area: 'inputs',
      relativePath: 'bob-secret.md',
      filename: 'bob-secret.md',
      mimeType: 'text/markdown',
      data: new TextEncoder().encode('# Bob Secret'),
      uploadedBy: 'customer',
    })

    // Cross-project fileId in fileReceipts MUST fail with 400 invalid_file_receipt
    const spoofedFileReceipt = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projectA}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Agent-Id': 'watch-v6',
      },
      body: JSON.stringify({
        payload: {
          kind: 'text',
          body: '尝试伪造跨项目文件回执',
          fileReceipts: [{ action: 'read', filename: 'bob-secret.md', fileId: uploadedB.id }],
        },
      }),
    })
    expect(spoofedFileReceipt.status).toBe(400)
    const spoofedJson = (await spoofedFileReceipt.json()) as { error: { code: string } }
    expect(spoofedJson.error.code).toBe('invalid_file_receipt')

    // 3. Valid agent reply with replyToSeq (omitting replyToExcerpt -> server backfills!),
    //    verified fileReceipt by filename (backfills fileId!), plus a fabricated filename (stripped!)
    const agentReplyRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projectA}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Agent-Id': 'watch-v6',
      },
      body: JSON.stringify({
        payload: {
          kind: 'text',
          body: '已核对交付周期为 15 天，质保条款见第 4 节。',
          replyToSeq: msgASeq,
          fileReceipts: [
            { action: 'read', filename: 'spec.md', section: '交付周期' },
            { action: 'write', filename: '不存在的幻觉文件.docx' },
          ],
        },
      }),
    })
    expect(agentReplyRes.status).toBe(201)
    const agentReplyJson = (await agentReplyRes.json()) as {
      event: {
        seq: number
        payload: {
          replyToSeq?: number
          replyToExcerpt?: string
          fileReceipts?: Array<{ action: string; filename: string; section?: string; fileId?: string }>
        }
      }
    }
    expect(agentReplyJson.event.payload.replyToSeq).toBe(msgASeq)
    expect(agentReplyJson.event.payload.replyToExcerpt).toBe('请核对附件里的交付周期和质保条款。')
    // Only the server-verified file receipt survives (with authoritative fileId backfilled); fabricated receipt is stripped!
    expect(agentReplyJson.event.payload.fileReceipts).toEqual([
      {
        action: 'read',
        filename: 'spec.md',
        section: '交付周期',
        fileId: uploadedA.id,
      },
    ])

    // 4. Customer follow-up quoting the agent's replyToSeq (backfills excerpt from agent reply!)
    const customerFollowupRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectA}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({
        body: '好的，那就按 15 天执行。',
        replyToSeq: agentReplyJson.event.seq,
      }),
    })
    expect(customerFollowupRes.status).toBe(201)
    const followupJson = (await customerFollowupRes.json()) as {
      event: { payload: { replyToSeq?: number; replyToExcerpt?: string } }
    }
    expect(followupJson.event.payload.replyToSeq).toBe(agentReplyJson.event.seq)
    expect(followupJson.event.payload.replyToExcerpt).toBe('已核对交付周期为 15 天，质保条款见第 4 节。')

    // 5. SSE stream delivers persisted replyToSeq, replyToExcerpt, and verified fileReceipts cleanly!
    const sseFrames = await readSseFramesUntil(
      `${rt.baseUrl}/api/container/v1/projects/${projectA}/events/stream?afterSeq=0`,
      { 'X-Subject': 'alice' },
      (frames) => frames.some((f) => f.event === 'sse_synced') && frames.some((f) => f.event === 'executor_status'),
    )
    const streamedAgent = sseFrames.find(
      (f) => f.event === 'project_event' && f.data.seq === agentReplyJson.event.seq,
    )
    expect(streamedAgent).toBeTruthy()
    const streamedPayload = streamedAgent!.data.payload as Record<string, unknown>
    expect(streamedPayload.replyToSeq).toBe(msgASeq)
    expect(streamedPayload.replyToExcerpt).toBe('请核对附件里的交付周期和质保条款。')
    expect(streamedPayload.fileReceipts).toEqual([
      {
        action: 'read',
        filename: 'spec.md',
        section: '交付周期',
        fileId: uploadedA.id,
      },
    ])

    // 6. Manual-release working-event oracle guard: customer CANNOT quote hidden internal team_activity events!
    const mrProjRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: 'Manual Release Guard', deliveryReleaseMode: 'manual_release' }),
    })
    expect(mrProjRes.status).toBe(201)
    const mrProjectId = ((await mrProjRes.json()) as { project: { id: string } }).project.id
    await rt.store.pool.query(
      `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
      [mrProjectId],
    )
    const hiddenTeamRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${mrProjectId}/events`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
        'X-Agent-Id': 'watch-v6',
      },
      body: JSON.stringify({
        payload: {
          kind: 'team_activity',
          agentRole: 'drafter',
          status: 'working',
          summary: 'INTERNAL_HIDDEN_WORKING_DRAFT_SECRET',
        },
      }),
    })
    expect(hiddenTeamRes.status).toBe(201)
    const hiddenTeamSeq = ((await hiddenTeamRes.json()) as { event: { seq: number } }).event.seq

    const probeHiddenRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${mrProjectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: 'probe hidden working event', replyToSeq: hiddenTeamSeq }),
    })
    expect(probeHiddenRes.status).toBe(400)
    const probeHiddenJson = (await probeHiddenRes.json()) as { error: { code: string } }
    expect(probeHiddenJson.error.code).toBe('invalid_reply_to_seq')
    expect(JSON.stringify(probeHiddenJson)).not.toContain('INTERNAL_HIDDEN_WORKING_DRAFT_SECRET')
  })

  it('exposes real executorOnline, lastExecutorHeartbeatAt, and lastTurnProgressAt on /me, /projects, /projects/:id, and SSE', async () => {
    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v6-fresh-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_v6_fresh_token'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: bridgeToken,
      SSE_POLL_INTERVAL_MS: '100',
      SSE_KEEPALIVE_INTERVAL_MS: '15000',
    })
    cleanups.push(() => rt.close())

    // 1. Before any executor heartbeat or agent progress: all freshness fields honestly report offline/null
    const me0 = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'alice' } })
    ).json()) as {
      executorOnlineCount: number
      executorOnline: boolean
      lastExecutorHeartbeatAt: string | null
    }
    expect(me0.executorOnlineCount).toBe(0)
    expect(me0.executorOnline).toBe(false)
    expect(me0.lastExecutorHeartbeatAt).toBeNull()

    const createRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: 'Freshness Project' }),
    })
    const projectId = ((await createRes.json()) as { project: { id: string } }).project.id

    const list0 = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects`, { headers: { 'X-Subject': 'alice' } })
    ).json()) as {
      executorOnline: boolean
      executorOnlineCount: number
      lastExecutorHeartbeatAt: string | null
    }
    expect(list0.executorOnline).toBe(false)
    expect(list0.executorOnlineCount).toBe(0)
    expect(list0.lastExecutorHeartbeatAt).toBeNull()

    const detail0 = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { 'X-Subject': 'alice' },
      })
    ).json()) as {
      executorOnline: boolean
      executorOnlineCount: number
      lastExecutorHeartbeatAt: string | null
      lastTurnProgressAt: string | null
    }
    expect(detail0.executorOnline).toBe(false)
    expect(detail0.executorOnlineCount).toBe(0)
    expect(detail0.lastExecutorHeartbeatAt).toBeNull()
    expect(detail0.lastTurnProgressAt).toBeNull()

    // Customer sends message -> lastTurnProgressAt MUST remain null (customer messages are NOT backend progress!)
    await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectId}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ body: '在吗？' }),
    })
    const detailAfterCustomer = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { 'X-Subject': 'alice' },
      })
    ).json()) as { lastTurnProgressAt: string | null }
    expect(detailAfterCustomer.lastTurnProgressAt).toBeNull()

    // 2. Register real executor heartbeat via Bridge API -> executorOnline becomes true + lastExecutorHeartbeatAt populated
    const hbRes = await fetch(`${rt.baseUrl}/api/bridge/v1/executors/heartbeat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({
        executorId: 'watch-v6-node-1',
        status: 'online',
        activeRuns: 1,
        maxConcurrent: 4,
      }),
    })
    expect(hbRes.status).toBe(200)

    const me1 = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'alice' } })
    ).json()) as {
      executorOnlineCount: number
      executorOnline: boolean
      lastExecutorHeartbeatAt: string | null
    }
    expect(me1.executorOnlineCount).toBe(1)
    expect(me1.executorOnline).toBe(true)
    expect(me1.lastExecutorHeartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // 3. Bridge posts studio-status update -> lastTurnProgressAt becomes authoritative ISO timestamp
    const studioRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projectId}/studio-status`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${bridgeToken}`,
      },
      body: JSON.stringify({
        state: 'idle',
        coordinatorStage: 'triaging',
      }),
    })
    expect(studioRes.status).toBe(200)

    const detail1 = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects/${projectId}`, {
        headers: { 'X-Subject': 'alice' },
      })
    ).json()) as {
      executorOnline: boolean
      executorOnlineCount: number
      lastExecutorHeartbeatAt: string | null
      lastTurnProgressAt: string | null
    }
    expect(detail1.executorOnline).toBe(true)
    expect(detail1.executorOnlineCount).toBe(1)
    expect(detail1.lastExecutorHeartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(detail1.lastTurnProgressAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    // 4. SSE stream emits authoritative freshness on sse_synced AND executor_status
    const sseFrames = await readSseFramesUntil(
      `${rt.baseUrl}/api/container/v1/projects/${projectId}/events/stream?afterSeq=0`,
      { 'X-Subject': 'alice' },
      (frames) => frames.some((f) => f.event === 'sse_synced') && frames.some((f) => f.event === 'executor_status'),
    )
    const synced = sseFrames.find((f) => f.event === 'sse_synced')
    const execStatus = sseFrames.find((f) => f.event === 'executor_status')
    expect(synced?.data.executorOnline).toBe(true)
    expect(synced?.data.executorOnlineCount).toBe(1)
    expect(synced?.data.lastExecutorHeartbeatAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(synced?.data.lastTurnProgressAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(execStatus?.data.executorOnline).toBe(true)
    expect(execStatus?.data.lastTurnProgressAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })
})
