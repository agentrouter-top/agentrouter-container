import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { replyToPlatformSignal } from '../server/domains/signals/a2a-reply-repo.ts'
import { ackPlatformSignal } from '../server/domains/signals/platform-signals-repo.ts'
import { listPlatformThreads } from '../server/domains/signals/platform-threads-repo.ts'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase() {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE platform_thread_messages, platform_threads, platform_signals,
                      project_feedback, project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const portMatch = socketServer.getServerConn().match(/:(\d+)$/)
  if (!portMatch) throw new Error('Unexpected PGLiteSocketServer conn')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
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
  while (cleanups.length > 0) await cleanups.pop()!()
})

describe('P0 Security: Signal Bus & Threads BRIDGE_TOKEN Privilege Separation', () => {
  it('blocks BRIDGE_TOKEN escalation on threads/signals and enforces X-Bridge-Project-Id isolation', async () => {
    const db = await createTestDatabase()
    cleanups.push(() => db.close())
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p0-sec-sig-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'brg_p0_sec_token'
    const operatorToken = 'op_p0_sec_token'
    const adminToken = 'adm_p0_sec_token'
    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: bridgeToken,
      OPERATOR_TOKEN: operatorToken,
      ADMIN_TOKEN: adminToken,
      OPERATOR_SUBJECTS: 'op_alice',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    const bridgeAuth: Record<string, string> = { Authorization: `Bearer ${bridgeToken}` }
    const opBearer: Record<string, string> = { Authorization: `Bearer ${operatorToken}` }
    const opHeader: Record<string, string> = { 'X-Operator-Token': operatorToken }
    const adminHeader: Record<string, string> = { 'X-Admin-Token': adminToken }

    const createProject = async (subject: string, title: string) => {
      const r = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { project: { id: string } }).project.id
    }
    const projA = await createProject('cust_a', 'Tenant A')
    const projB = await createProject('cust_b', 'Tenant B')

    const emitSig = async (projectId: string, title: string) => {
      const r = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: {
          ...bridgeAuth,
          'X-Bridge-Project-Id': projectId,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          topic: 'agent.custom',
          projectId,
          title,
          summary: `Summary for ${title}`,
        }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { signal: { id: string; threadId: string } }).signal
    }
    const sigA = await emitSig(projA, 'Signal A')
    const sigB = await emitSig(projB, 'Signal B')
    expect(sigB.id).not.toBe(sigA.id)

    // 1. BRIDGE_TOKEN cannot access /api/container/v1/threads* (Bearer or spoofed X-Admin/X-Operator)
    const bridgeVariants: Array<Record<string, string>> = [
      bridgeAuth,
      { 'X-Admin-Token': bridgeToken },
      { 'X-Operator-Token': bridgeToken },
    ]
    for (const hdrs of bridgeVariants) {
      const listThr = await fetch(`${rt.baseUrl}/api/container/v1/threads?scope=all`, {
        headers: hdrs,
      })
      expect(listThr.status).toBe(403)
      expect(((await listThr.json()) as { error: { code: string } }).error.code).toBe(
        'operator_forbidden',
      )

      const createThr = await fetch(`${rt.baseUrl}/api/container/v1/threads`, {
        method: 'POST',
        headers: { ...hdrs, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'iteration_request', title: 'Forged', body: 'Escalation' }),
      })
      expect(createThr.status).toBe(403)

      const readMsg = await fetch(`${rt.baseUrl}/api/container/v1/threads/${sigA.threadId}/messages`, {
        headers: hdrs,
      })
      expect(readMsg.status).toBe(403)

      const postMsg = await fetch(`${rt.baseUrl}/api/container/v1/threads/${sigA.threadId}/messages`, {
        method: 'POST',
        headers: { ...hdrs, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          authorRole: 'platform_agent',
          body: 'Forged reply',
          notifyProjectAgent: true,
        }),
      })
      expect(postMsg.status).toBe(403)
    }

    // 2. BRIDGE_TOKEN blocked from /signals/:id/{ack,reply} and container-wide GET /signals{,/stream}
    const ackDenied = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/${sigA.id}/ack`, {
      method: 'POST',
      headers: { ...bridgeAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'acked' }),
    })
    expect(ackDenied.status).toBe(403)
    expect(((await ackDenied.json()) as { error: { code: string } }).error.code).toBe(
      'operator_forbidden',
    )

    const replyDenied = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/${sigA.id}/reply`, {
      method: 'POST',
      headers: { ...bridgeAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: 'Forged ops reply' }),
    })
    expect(replyDenied.status).toBe(403)
    expect(((await replyDenied.json()) as { error: { code: string } }).error.code).toBe(
      'operator_forbidden',
    )

    expect((await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, { headers: bridgeAuth })).status).toBe(
      403,
    )
    expect(
      (await fetch(`${rt.baseUrl}/api/bridge/v1/signals/stream`, { headers: bridgeAuth })).status,
    ).toBe(403)

    // 3. Project-scoped bridge reads/writes strictly enforce X-Bridge-Project-Id
    const scopedList = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
    })
    expect(scopedList.status).toBe(200)
    const scopedJson = (await scopedList.json()) as {
      signals: Array<{ id: string; projectId: string }>
    }
    expect(scopedJson.signals.map((s) => s.id)).toEqual([sigA.id])
    expect(scopedJson.signals.every((s) => s.projectId === projA)).toBe(true)

    const crossSigQuery = await fetch(`${rt.baseUrl}/api/bridge/v1/signals?projectId=${projB}`, {
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
    })
    expect(crossSigQuery.status).toBe(403)
    expect(((await crossSigQuery.json()) as { error: { code: string } }).error.code).toBe(
      'bridge_project_scope_mismatch',
    )

    const crossStream = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/stream?projectId=${projB}`, {
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
    })
    expect(crossStream.status).toBe(403)

    // Scoped SSE stream with X-Bridge-Project-Id receives ONLY own-project signals (never leaks projB)
    const sseAc = new AbortController()
    const sseRes = await fetch(`${rt.baseUrl}/api/bridge/v1/signals/stream?afterSeq=0`, {
      headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA, Accept: 'text/event-stream' },
      signal: sseAc.signal,
    })
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    let sseBuf = ''
    const deadline = Date.now() + 4000
    while (Date.now() < deadline && !sseBuf.includes(sigA.id)) {
      const { value, done } = await reader.read()
      if (done) break
      sseBuf += decoder.decode(value, { stream: true })
    }
    sseAc.abort()
    await reader.cancel().catch(() => {})
    expect(sseBuf).toContain(sigA.id)
    expect(sseBuf).not.toContain(sigB.id)

    const crossEmit = await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: {
        ...bridgeAuth,
        'X-Bridge-Project-Id': projA,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ topic: 'agent.custom', projectId: projB, title: 'Spoof', summary: 'Cross' }),
    })
    expect(crossEmit.status).toBe(403)
    expect(((await crossEmit.json()) as { error: { code: string } }).error.code).toBe(
      'bridge_project_scope_mismatch',
    )

    // Bridge project thread routes: missing or mismatched X-Bridge-Project-Id -> 403 bridge_project_scope_mismatch
    const badScopeHeaders: Array<Record<string, string>> = [
      bridgeAuth,
      { ...bridgeAuth, 'X-Bridge-Project-Id': projB },
    ]
    for (const hdrs of badScopeHeaders) {
      const rList = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projA}/threads`, {
        headers: hdrs,
      })
      expect(rList.status).toBe(403)
      expect(((await rList.json()) as { error: { code: string } }).error.code).toBe(
        'bridge_project_scope_mismatch',
      )

      const rDetail = await fetch(
        `${rt.baseUrl}/api/bridge/v1/projects/${projA}/threads/${sigA.threadId}`,
        { headers: hdrs },
      )
      expect(rDetail.status).toBe(403)

      const rReply = await fetch(
        `${rt.baseUrl}/api/bridge/v1/projects/${projA}/threads/${sigA.threadId}/reply`,
        {
          method: 'POST',
          headers: { ...hdrs, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'Cross reply' }),
        },
      )
      expect(rReply.status).toBe(403)
    }

    expect(
      (
        await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${projA}/threads`, {
          headers: { ...bridgeAuth, 'X-Bridge-Project-Id': projA },
        })
      ).status,
    ).toBe(200)

    // 4. OPERATOR_TOKEN & ADMIN_TOKEN succeed on all operator endpoints
    expect((await fetch(`${rt.baseUrl}/api/bridge/v1/signals`, { headers: opBearer })).status).toBe(
      200,
    )
    expect(
      (
        await fetch(`${rt.baseUrl}/api/bridge/v1/signals/${sigA.id}/ack`, {
          method: 'POST',
          headers: { ...opHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'acked' }),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await fetch(`${rt.baseUrl}/api/bridge/v1/signals/${sigA.id}/reply`, {
          method: 'POST',
          headers: { ...adminHeader, 'Content-Type': 'application/json' },
          body: JSON.stringify({ message: 'Legit ops reply' }),
        })
      ).status,
    ).toBe(201)
    expect(
      (await fetch(`${rt.baseUrl}/api/container/v1/threads?scope=all`, { headers: opBearer })).status,
    ).toBe(200)

    // 5. Defense-in-depth direct repository guards
    await expect(
      listPlatformThreads(rt.store.pool, {
        mode: 'bridge_admin',
        subject: 'rogue',
        displayName: 'rogue',
        isExplicitOperator: false,
        isAdminOrBridge: true,
      }),
    ).rejects.toMatchObject({ status: 403, code: 'operator_forbidden' })
    await expect(
      ackPlatformSignal(rt.store.pool, sigA.id, { status: 'acked' }, { callerAuth: 'bridge' }),
    ).rejects.toMatchObject({ status: 403, code: 'operator_forbidden' })
    await expect(
      replyToPlatformSignal(rt.store.pool, sigA.id, { message: 'nope' }, { callerAuth: 'bridge' }),
    ).rejects.toMatchObject({ status: 403, code: 'operator_forbidden' })
  })
})
