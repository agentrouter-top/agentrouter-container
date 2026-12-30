// Route C Core P0 Part 1 Integration Tests (Real PGlite + Full HTTP Runtime + v6-shell wiring):
// 1. Idempotent DB migration (`kind` column + conditional unique index on active `main`)
// 2. Concurrent `POST /spaces/main` & `GET /spaces/main` idempotency + protection against archive/purge/promote
// 3. Zero-form `kind='chat'` (initReadme=false, idle entry, deterministic auto-title from first message)
// 4. Zero-copy in-place `POST /projects/:id/promote` preserving projectId, files, events, leases & workers
// 5. Space quota (`maxActiveProjects`) & `order.created` telemetry exclusion for `main`/`chat`, enforcement for `space`/`promote`,
//    with compute/token usage metering 100% active across ALL kinds
// 6. Bridge >100-project Watch discovery priority (`hasPendingWork` + `updated_at DESC`) & `GET /api/bridge/v1/projects/:id`
// 7. Minimal `v6-shell` wiring for `主助理` -> `POST /api/container/v1/spaces/main` and `+` -> `kind: 'chat'`

import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { bootstrapSchema } from '../server/db.ts'
import { startContainerRuntime, type RunningContainerRuntime } from '../server/index.ts'
// @ts-expect-error Untyped browser ESM module tested in Node
import { createV6ShellController } from '../web/features/v6-shell/index.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { partitionSidebarProjects } from '../web/features/v6-shell/sidebar.js'
// @ts-expect-error Untyped browser ESM module tested in Node
import { state } from '../web/modules/state.js'

const BRIDGE_TOKEN = 'ar_brg_route_c_test_token'

async function createPgliteUrl(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({
    db: pglite,
    host: '127.0.0.1',
    port: 0,
    maxConnections: 4,
  })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

async function loginDevUser(baseUrl: string, subject: string, name: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/container/v1/auth/session`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ subject, name }),
  })
  expect(res.status).toBe(200)
  const setCookie = res.headers.get('set-cookie')
  expect(setCookie).toBeTruthy()
  return setCookie!.split(';')[0]!
}

async function bootRuntime(extraEnv: Record<string, string | undefined> = {}): Promise<{
  rt: RunningContainerRuntime
  cleanup: () => Promise<void>
}> {
  const prevPoolMax = process.env.PG_POOL_MAX
  process.env.PG_POOL_MAX = '1'
  const pg = await createPgliteUrl()
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-route-c-core-'))
  const rt = await startContainerRuntime({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: pg.databaseUrl,
    STORAGE_DIR: path.join(tmpDir, 'storage'),
    AUTH_MODE: 'dev_header',
    BRIDGE_TOKEN,
    SESSION_SECRET: 'route_c_test_secret_0123456789abcdef',
    AI_ACCESS_GATE_MODE: 'open',
    ...extraEnv,
  })
  return {
    rt,
    cleanup: async () => {
      await rt.close({ maxDrainMs: 0 })
      await pg.close()
      await rm(tmpDir, { recursive: true, force: true })
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('Route C Core Runtime (P0 Part 1)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('runs idempotent DB migration twice, enforces race-safe single main assistant under concurrency, and protects main from archive/purge/promote', async () => {
    const { rt, cleanup } = await bootRuntime()
    cleanups.push(cleanup)

    // Re-running bootstrapSchema must be 100% idempotent
    await expect(bootstrapSchema(rt.store.pool)).resolves.toBeUndefined()

    const aliceCookie = await loginDevUser(rt.baseUrl, 'usr_alice', 'Alice')
    const bobCookie = await loginDevUser(rt.baseUrl, 'usr_bob', 'Bob')

    // 1. Concurrent POST /api/container/v1/spaces/main across 6 parallel "tabs" -> single project ID!
    const concurrent = await Promise.all(
      Array.from({ length: 6 }, () =>
        fetch(`${rt.baseUrl}/api/container/v1/spaces/main`, {
          method: 'POST',
          headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
          body: '{}',
        }).then(async (r) => ({ status: r.status, body: (await r.json()) as { project: { id: string; kind: string; title: string }; created: boolean } })),
      ),
    )

    for (const res of concurrent) {
      expect(res.status, JSON.stringify(res.body)).toBe(200)
      expect(res.body.project.kind).toBe('main')
      expect(res.body.project.title).toBe('主助理')
    }
    const uniqueAliceIds = new Set(concurrent.map((r) => r.body.project.id))
    expect(uniqueAliceIds.size).toBe(1)
    expect(concurrent.filter((r) => r.body.created).length).toBe(1)
    const aliceMainId = [...uniqueAliceIds][0]!

    // Verify GET alias returns the exact same main project without creating a duplicate
    const getMainRes = await fetch(`${rt.baseUrl}/api/container/v1/spaces/main`, {
      headers: { Cookie: aliceCookie },
    })
    expect(getMainRes.status).toBe(200)
    const getMainBody = (await getMainRes.json()) as { project: { id: string; kind: string }; created: boolean }
    expect(getMainBody.project.id).toBe(aliceMainId)
    expect(getMainBody.project.kind).toBe('main')
    expect(getMainBody.created).toBe(false)

    // Verify zero README files and zero auto-turn events created on main
    const detailRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${aliceMainId}`, {
      headers: { Cookie: aliceCookie },
    })
    expect(detailRes.status).toBe(200)
    const detailBody = (await detailRes.json()) as { files: unknown[]; events: unknown[] }
    expect(detailBody.files).toHaveLength(0)
    expect(detailBody.events).toHaveLength(0)

    // Tenant isolation: Bob gets his own separate `main`
    const bobMainRes = await fetch(`${rt.baseUrl}/api/container/v1/spaces/main`, {
      method: 'POST',
      headers: { Cookie: bobCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const bobMain = (await bobMainRes.json()) as { project: { id: string; kind: string } }
    expect(bobMain.project.kind).toBe('main')
    expect(bobMain.project.id).not.toBe(aliceMainId)

    // Direct DB unique index rejects inserting a second active `main` for the same subject.
    // Check out a pooled client and release it cleanly (without passing SQL errors to release)
    // so pg-pool does not tear down and immediately race-reconnect against PGLiteSocketServer.
    const dupCheckClient = await rt.store.pool.connect()
    try {
      await expect(
        dupCheckClient.query(
          `INSERT INTO projects (id, container_id, subject, title, kind, status)
           VALUES ('prj_dup_main', $1, 'usr_alice', 'Dup Main', 'main', 'open')`,
          [rt.config.container.id],
        ),
      ).rejects.toMatchObject({ code: '23505' })
    } finally {
      dupCheckClient.release()
    }

    // 2. Main assistant is protected from archive, delete/purge, and promote (`400 main_assistant_protected`)
    const archiveRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${aliceMainId}/archive`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const archiveBody = (await archiveRes.json()) as { error?: { code?: string } }
    expect(archiveRes.status, JSON.stringify(archiveBody)).toBe(400)
    expect(archiveBody.error?.code).toBe('main_assistant_protected')

    const purgeRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${aliceMainId}/purge`, {
      method: 'DELETE',
      headers: { Cookie: aliceCookie },
    })
    const purgeBody = (await purgeRes.json()) as { error?: { code?: string } }
    expect(purgeRes.status, JSON.stringify(purgeBody)).toBe(400)
    expect(purgeBody.error?.code).toBe('main_assistant_protected')

    const promoteMainRes = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${aliceMainId}/promote`,
      {
        method: 'POST',
        headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Trying to promote main' }),
      },
    )
    const promoteMainBody = (await promoteMainRes.json()) as { error?: { code?: string } }
    expect(promoteMainRes.status, JSON.stringify(promoteMainBody)).toBe(400)
    expect(promoteMainBody.error?.code).toBe('main_assistant_protected')

    // POST /projects with kind='main' is rejected (400)
    const badCreateMain = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'main', title: 'Bad Main' }),
    })
    expect(badCreateMain.status).toBe(400)
  })

  it('supports zero-form chat (no README, deterministic auto-title from first message) and zero-copy in-place promote preserving IDs, files, events, leases & workers', async () => {
    const { rt, cleanup } = await bootRuntime()
    cleanups.push(cleanup)

    const aliceCookie = await loginDevUser(rt.baseUrl, 'usr_alice', 'Alice')
    const bobCookie = await loginDevUser(rt.baseUrl, 'usr_bob', 'Bob')

    // Create zero-form chat via `/api/projects` (even with zeroFile/v5 alias, README must NOT be created!)
    const chatRes = await fetch(`${rt.baseUrl}/api/projects`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'chat', zeroFile: true }),
    })
    expect(chatRes.status).toBe(201)
    const chatCreated = (await chatRes.json()) as {
      project: { id: string; kind: string; title: string; intakeData: Record<string, unknown> }
      readme?: unknown
    }
    expect(chatCreated.project.kind).toBe('chat')
    expect(chatCreated.project.title).toBe('新对话')
    expect(chatCreated.readme).toBeUndefined()
    expect(chatCreated.project.intakeData.entry).toBe('blank_project')
    const chatId = chatCreated.project.id

    // Verify 0 files (no README.md) and 0 events
    const initialDetail = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}`, {
      headers: { Cookie: aliceCookie },
    }).then((r) => r.json() as Promise<{ files: unknown[]; events: unknown[] }>)
    expect(initialDetail.files).toHaveLength(0)
    expect(initialDetail.events).toHaveLength(0)

    // Upload a file to the chat
    const uploadRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}/files`, {
      method: 'POST',
      headers: {
        Cookie: aliceCookie,
        'Content-Type': 'text/plain',
        'X-Sandbox-Path': 'notes.txt',
        'X-Sandbox-Filename': 'notes.txt',
      },
      body: 'budget draft v1',
    })
    expect(uploadRes.status).toBe(201)
    const uploadedFile = ((await uploadRes.json()) as { file: { id: string } }).file

    // Send first customer message -> auto-sets concise title without LLM call!
    const msg1Res = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}/messages`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '帮我整理华东大区 Q4 报价与交付排期，输出一页执行摘要。' }),
    })
    expect(msg1Res.status).toBe(201)
    const msg1Event = ((await msg1Res.json()) as { event: { id: string; seq: number } }).event

    const afterMsg1 = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}`, {
      headers: { Cookie: aliceCookie },
    }).then((r) => r.json() as Promise<{ project: { title: string; kind: string } }>)
    expect(afterMsg1.project.title).toContain('帮我整理华东大区 Q4 报价')
    expect(afterMsg1.project.title).not.toBe('新对话')
    expect(Array.from(afterMsg1.project.title).length).toBeLessThanOrEqual(36)

    // Second message does NOT overwrite the auto-set title
    const titleAfterFirst = afterMsg1.project.title
    const msg2Res = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}/messages`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '另外补充一下风险清单' }),
    })
    expect(msg2Res.status).toBe(201)
    const afterMsg2 = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}`, {
      headers: { Cookie: aliceCookie },
    }).then((r) => r.json() as Promise<{ project: { title: string } }>)
    expect(afterMsg2.project.title).toBe(titleAfterFirst)

    // Simulate active executor claim, handoff summary, and running worker dispatch lease BEFORE promotion
    const claimRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${chatId}/claim`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${BRIDGE_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        agentId: 'watch_agent_1',
        executorId: 'exec_node_alpha',
        workerId: 'exec_node_alpha',
        leaseTtlSeconds: 300,
      }),
    })
    expect(claimRes.status).toBe(200)
    const claimed = (await claimRes.json()) as { leaseEpoch?: number }

    const handoffRes = await fetch(
      `${rt.baseUrl}/api/bridge/v1/projects/${chatId}/handoff-summary`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'Content-Type': 'application/json',
          'X-Executor-Id': 'exec_node_alpha',
          ...(claimed.leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(claimed.leaseEpoch) } : {}),
        },
        body: JSON.stringify({
          handoffSummary: 'Working on East China Q4 budget summary',
          handoffSummarySeq: msg1Event.seq,
        }),
      },
    )
    expect(handoffRes.status).toBe(200)

    const workerLeaseRes = await fetch(
      `${rt.baseUrl}/api/bridge/v1/projects/${chatId}/worker-leases/acquire`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'Content-Type': 'application/json',
          ...(claimed.leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(claimed.leaseEpoch) } : {}),
        },
        body: JSON.stringify({
          dispatchId: 'dsp_running_worker_1',
          lane: 'worker',
          estimatedTokens: 2000,
          ttlSeconds: 300,
        }),
      },
    )
    expect(workerLeaseRes.status).toBe(200)

    // Cross-tenant promotion attempt by Bob MUST fail with 403
    const crossTenantPromote = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${chatId}/promote`,
      {
        method: 'POST',
        headers: { Cookie: bobCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Hijack' }),
      },
    )
    expect(crossTenantPromote.status).toBe(403)

    // Zero-copy in-place promotion by Alice: chat -> space
    const promoteRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}/promote`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: '华东 Q4 报价专题空间', description: '由快捷对话原地升格' }),
    })
    expect(promoteRes.status).toBe(200)
    const promotedBody = (await promoteRes.json()) as {
      project: {
        id: string
        kind: string
        title: string
        claimedBy: string | null
        preferredExecutorId: string | null
        handoffSummary: string | null
        intakeData: Record<string, unknown>
      }
      promoted: boolean
      projectQuota: { activeCount: number }
    }
    expect(promotedBody.promoted).toBe(true)
    expect(promotedBody.project.id).toBe(chatId)
    expect(promotedBody.project.kind).toBe('space')
    expect(promotedBody.project.title).toBe('华东 Q4 报价专题空间')
    expect(promotedBody.project.claimedBy).toBe('watch_agent_1')
    expect(promotedBody.project.preferredExecutorId).toBe('exec_node_alpha')
    expect(promotedBody.project.handoffSummary).toBe('Working on East China Q4 budget summary')
    expect(promotedBody.projectQuota.activeCount).toBe(1)

    // Verify exact same fileIds, events, and active worker lease remain untouched!
    const afterPromoteDetail = await fetch(`${rt.baseUrl}/api/container/v1/projects/${chatId}`, {
      headers: { Cookie: aliceCookie },
    }).then((r) => r.json() as Promise<{ files: Array<{ id: string }>; events: Array<{ id: string }> }>)
    expect(afterPromoteDetail.files.map((f) => f.id)).toEqual([uploadedFile.id])
    expect(afterPromoteDetail.events.some((e) => e.id === msg1Event.id)).toBe(true)

    const workerLeasesRows = await rt.store.pool.query(
      `SELECT dispatch_id, status FROM worker_dispatch_leases WHERE project_id = $1`,
      [chatId],
    )
    expect(workerLeasesRows.rows.some((r) => r.dispatch_id === 'dsp_running_worker_1')).toBe(true)
  })

  it('excludes main/chat from active space quota & order.created telemetry, enforces quota on space & promote, and keeps compute usage metering active for all kinds', async () => {
    const { rt, cleanup } = await bootRuntime({
      MAX_ACTIVE_PROJECTS_PER_ACCOUNT: '1',
    })
    cleanups.push(cleanup)

    const aliceCookie = await loginDevUser(rt.baseUrl, 'usr_alice', 'Alice')

    // 1. Create main assistant + 3 chats -> active space count stays 0, 0 order.created events
    const mainRes = await fetch(`${rt.baseUrl}/api/container/v1/spaces/main`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })
    expect(mainRes.status).toBe(200)
    const mainId = ((await mainRes.json()) as { project: { id: string } }).project.id

    const chatIds: string[] = []
    for (let i = 0; i < 3; i += 1) {
      const r = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'chat' }),
      })
      expect(r.status).toBe(201)
      chatIds.push(((await r.json()) as { project: { id: string } }).project.id)
    }

    const listBeforeSpaces = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      headers: { Cookie: aliceCookie },
    }).then((r) => r.json() as Promise<{ projectQuota: { activeCount: number; maxActiveProjects: number } }>)
    expect(listBeforeSpaces.projectQuota.activeCount).toBe(0)
    expect(listBeforeSpaces.projectQuota.maxActiveProjects).toBe(1)

    const telemetryBeforeSpace = await rt.store.pool.query(
      `SELECT event_type, external_order_id FROM telemetry_outbox WHERE event_type = 'order.created'`,
    )
    expect(telemetryBeforeSpace.rows).toHaveLength(0)

    // 2. Compute/token usage metering works 100% normally on `main` and `chat`!
    for (const targetId of [mainId, chatIds[0]!]) {
      const usageRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${targetId}/usage`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${BRIDGE_TOKEN}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          idempotencyKey: `usage_${targetId}_turn1`,
          lane: 'frontdesk',
          inputTokens: 1200,
          cacheReadTokens: 400,
          outputTokens: 300,
          turnCount: 1,
        }),
      })
      expect(usageRes.status).toBe(201)
      const usageBody = (await usageRes.json()) as { usageSummary: { billableTokens: number } }
      expect(usageBody.usageSummary.billableTokens).toBeGreaterThan(0)
    }

    // 3. Create 1 space -> succeeds (activeCount = 1/1) and emits order.created
    const space1Res = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'space', title: '唯一活跃空间' }),
    })
    expect(space1Res.status).toBe(201)
    const space1Id = ((await space1Res.json()) as { project: { id: string } }).project.id

    // 4. Creating a 2nd space is BLOCKED (403 active_project_limit_reached)
    const space2Res = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'space', title: '超额空间' }),
    })
    expect(space2Res.status).toBe(403)
    expect(((await space2Res.json()) as { code: string }).code).toBe('active_project_limit_reached')

    // 5. Promoting a chat while at limit (1/1) is ALSO BLOCKED (403 active_project_limit_reached)
    const promoteBlockedRes = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${chatIds[0]!}/promote`,
      {
        method: 'POST',
        headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '超额升格' }),
      },
    )
    expect(promoteBlockedRes.status).toBe(403)
    expect(((await promoteBlockedRes.json()) as { code: string }).code).toBe(
      'active_project_limit_reached',
    )

    // 6. Creating ANOTHER chat while at space limit (1/1) STILL SUCCEEDS!
    const chatAtLimitRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ kind: 'chat' }),
    })
    expect(chatAtLimitRes.status).toBe(201)

    // 7. Archive space1 -> now promote chatIds[0] SUCCEEDS and emits order.created for chatIds[0]
    const archiveSpace1 = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${space1Id}/archive`,
      {
        method: 'POST',
        headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
        body: '{}',
      },
    )
    expect(archiveSpace1.status).toBe(200)

    const promoteOkRes = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${chatIds[0]!}/promote`,
      {
        method: 'POST',
        headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '升格成功空间' }),
      },
    )
    expect(promoteOkRes.status).toBe(200)

    const telemetryAfterPromote = await rt.store.pool.query(
      `SELECT external_order_id FROM telemetry_outbox WHERE event_type = 'order.created' ORDER BY id ASC`,
    )
    expect(telemetryAfterPromote.rows.map((r) => r.external_order_id)).toEqual([
      space1Id,
      chatIds[0]!,
    ])

    // Purging a plain chat does NOT emit `order.cancelled`
    const purgeChatRes = await fetch(
      `${rt.baseUrl}/api/container/v1/projects/${chatIds[1]!}/purge`,
      {
        method: 'DELETE',
        headers: { Cookie: aliceCookie },
      },
    )
    expect(purgeChatRes.status).toBe(200)
    const cancelTel = await rt.store.pool.query(
      `SELECT external_order_id FROM telemetry_outbox WHERE event_type = 'order.cancelled'`,
    )
    expect(cancelTel.rows).toHaveLength(0)
  })

  it('prevents >100-project Watch starvation via pending-work Bridge discovery and GET /api/bridge/v1/projects/:id', async () => {
    const { rt, cleanup } = await bootRuntime()
    cleanups.push(cleanup)

    const aliceCookie = await loginDevUser(rt.baseUrl, 'usr_alice', 'Alice')

    // 1. Create an old `main` assistant FIRST
    const mainRes = await fetch(`${rt.baseUrl}/api/container/v1/spaces/main`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: '{}',
    })
    const oldMainId = ((await mainRes.json()) as { project: { id: string } }).project.id

    // Backdate main assistant created_at/updated_at by 10 days, then insert 105 newer idle chats
    await rt.store.pool.query(
      `UPDATE projects SET created_at = NOW() - INTERVAL '10 days', updated_at = NOW() - INTERVAL '10 days' WHERE id = $1`,
      [oldMainId],
    )
    const nowMs = Date.now()
    for (let i = 0; i < 105; i += 1) {
      const ts = new Date(nowMs - (105 - i) * 1000).toISOString()
      await rt.store.pool.query(
        `INSERT INTO projects (
           id, container_id, subject, title, kind, status, workflow_mode,
           collaboration_mode, delivery_release_mode, payment_status, upload_unlocked,
           quota_status, intake_data, last_event_seq, created_at, updated_at
         ) VALUES (
           $1, $2, 'usr_alice', $3, 'chat', 'open', 'direct',
           'autonomous', 'auto', 'unpaid', TRUE,
           'normal', '{"entry":"blank_project"}'::jsonb, 0, $4::timestamptz, $4::timestamptz
         )`,
        [`prj_chat_flood_${String(i).padStart(3, '0')}`, rt.config.container.id, `Chat ${i}`, ts],
      )
    }

    // Even while idle and beyond the 100-project creation cliff, GET /api/bridge/v1/projects/:id fetches it directly!
    const byIdRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/${oldMainId}`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
    })
    expect(byIdRes.status).toBe(200)
    const byIdBody = (await byIdRes.json()) as { project: { id: string; kind: string } }
    expect(byIdBody.project.id).toBe(oldMainId)
    expect(byIdBody.project.kind).toBe('main')

    // Missing project returns 404
    const notFoundRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects/prj_does_not_exist`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
    })
    expect(notFoundRes.status).toBe(404)

    // User sends a message to oldMainId (keep created_at 10 days old, AND even backdate updated_at
    // to prove pending-work priority works independently of timestamps!)
    const msgRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${oldMainId}/messages`, {
      method: 'POST',
      headers: { Cookie: aliceCookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ body: '主助理，帮我看一下所有空间进度' }),
    })
    expect(msgRes.status).toBe(201)
    await rt.store.pool.query(
      `UPDATE projects SET updated_at = NOW() - INTERVAL '9 days' WHERE id = $1`,
      [oldMainId],
    )

    // Bridge listProjects(limit=100) MUST return oldMainId at index 0 because it has unhandled customer work!
    const bridgeListRes = await fetch(`${rt.baseUrl}/api/bridge/v1/projects?limit=100`, {
      headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` },
    })
    expect(bridgeListRes.status).toBe(200)
    const bridgeList = (await bridgeListRes.json()) as { projects: Array<{ id: string; kind: string }> }
    expect(bridgeList.projects).toHaveLength(100)
    expect(bridgeList.projects[0]?.id).toBe(oldMainId)
    expect(bridgeList.projects[0]?.kind).toBe('main')

    // `?hasPendingWork=1` filters strictly to pending-work projects
    const pendingOnlyRes = await fetch(
      `${rt.baseUrl}/api/bridge/v1/projects?hasPendingWork=1&limit=50`,
      { headers: { Authorization: `Bearer ${BRIDGE_TOKEN}` } },
    )
    expect(pendingOnlyRes.status).toBe(200)
    const pendingOnly = (await pendingOnlyRes.json()) as { projects: Array<{ id: string }> }
    expect(pendingOnly.projects.map((p) => p.id)).toEqual([oldMainId])
  })

  it('wires v6-shell sidebar partitioning, 主助理 click -> ensureMain, and + new chat -> startChatProject (kind=chat)', async () => {
    const partitioned = partitionSidebarProjects(
      [
        { id: 'prj_main', title: '主助理', kind: 'main' },
        { id: 'prj_space_1', title: '年度方案', kind: 'space' },
        { id: 'prj_chat_1', title: '临时问答', kind: 'chat' },
      ],
      'prj_space_1',
    )
    expect(partitioned.spaces.map((p: { id: string }) => p.id)).toEqual(['prj_space_1'])
    expect(partitioned.branches.map((p: { id: string }) => p.id)).toEqual(['prj_chat_1'])

    // Verify controller delegates `+` to `startChatProject` and `主助理` to `ensureMainFn` -> `openProject`
    const startChatProject = vi.fn().mockResolvedValue({ id: 'prj_chat_new', kind: 'chat' })
    const startZeroFileProject = vi.fn().mockResolvedValue(undefined)
    const openProject = vi.fn().mockResolvedValue(undefined)
    const ensureMainFn = vi
      .fn()
      .mockResolvedValue({ project: { id: 'prj_main_ensured', kind: 'main', title: '主助理' }, created: true })

    // Lightweight fake DOM for click verification
    const els = new Map<string, { id: string; click: () => void }>()
    const mkEl = (tag: string) => {
      const listeners = new Map<string, Array<(e?: unknown) => void>>()
      const children: unknown[] = []
      const classes = new Set<string>()
      const el = {
        nodeType: 1,
        tagName: tag.toUpperCase(),
        id: '',
        dataset: {} as Record<string, string>,
        style: { setProperty: () => {} },
        children,
        get childNodes() {
          return children
        },
        parentNode: null as unknown,
        classList: {
          add: (...xs: string[]) => xs.forEach((x) => x && classes.add(x)),
          remove: (...xs: string[]) => xs.forEach((x) => classes.delete(x)),
          toggle: (x: string, f?: boolean) => (f === undefined ? (classes.has(x) ? (classes.delete(x), false) : (classes.add(x), true)) : (f ? classes.add(x) : classes.delete(x), Boolean(f))),
          contains: (x: string) => classes.has(x),
        },
        setAttribute(k: string, v: string) {
          if (k === 'id') {
            el.id = v
            els.set(v, el)
          }
          if (k === 'class') {
            classes.clear()
            String(v).split(/\s+/).filter(Boolean).forEach((x) => classes.add(x))
          }
        },
        getAttribute: () => null,
        appendChild(c: Record<string, unknown>) {
          c.parentNode = el
          children.push(c)
          return c
        },
        insertBefore(c: Record<string, unknown>) {
          return el.appendChild(c)
        },
        append(...cs: unknown[]) {
          cs.forEach((c) => {
            if (c && typeof c === 'object') el.appendChild(c as Record<string, unknown>)
          })
        },
        remove() {},
        addEventListener(t: string, fn: (e?: unknown) => void) {
          const arr = listeners.get(t) ?? []
          arr.push(fn)
          listeners.set(t, arr)
        },
        removeEventListener() {},
        click() {
          ;(listeners.get('click') ?? []).forEach((fn) => fn({ preventDefault: () => {}, stopPropagation: () => {} }))
        },
        focus() {},
      }
      return el
    }

    const appEl = mkEl('div')
    appEl.setAttribute('id', 'app')
    appEl.classList.add('v5-shell-active')
    const mountsEl = mkEl('div')
    mountsEl.setAttribute('id', 'v5-workroom-mounts')
    appEl.appendChild(mountsEl)

    const doc = {
      documentElement: mkEl('html'),
      body: appEl,
      createElement: (t: string) => mkEl(t),
      createElementNS: (_: string, t: string) => mkEl(t),
      createTextNode: (t: string) => ({ nodeType: 3, textContent: t }),
      getElementById: (id: string) => els.get(id) ?? null,
      addEventListener: () => {},
      removeEventListener: () => {},
    }
    const win = {
      localStorage: { getItem: () => null, setItem: () => {} },
      addEventListener: () => {},
      removeEventListener: () => {},
    }

    state.layer = 'workroom'
    state.definition = { id: 'generic-v1', displayName: '小书桌' }
    state.projects = [{ id: 'prj_space_1', title: '空间A', kind: 'space' }]
    state.activeProjectId = 'prj_space_1'
    state.previewProjectId = 'prj_space_1'

    const ctrl = createV6ShellController(
      {
        v5Shell: { sync: vi.fn(), startChatProject, startZeroFileProject, renderPersonalSpaceInto: vi.fn() },
        openProject,
      },
      { doc, win, mountsEl, ensureMainFn, exposeGlobal: false },
    )
    ctrl.mount()

    els.get('v6-btn-new-chat')?.click()
    await Promise.resolve()
    expect(startChatProject).toHaveBeenCalledWith('新对话')
    expect(startZeroFileProject).not.toHaveBeenCalled()

    els.get('v6-nav-main-assistant')?.click()
    await new Promise((r) => setTimeout(r, 10))
    expect(ensureMainFn).toHaveBeenCalledTimes(1)
    expect(openProject).toHaveBeenCalledWith('prj_main_ensured')

    ctrl.destroy()
  })
})
