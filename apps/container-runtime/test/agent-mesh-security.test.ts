import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { CANONICAL_MESH_TOPICS } from '@agentrouter-top/container-protocol'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { sendMeshMessage } from '../server/domains/signals/agent-mesh-repo.ts'
import { MeshRateLimiter } from '../server/domains/signals/mesh-acl.ts'
import { startContainerRuntime } from '../server/index.ts'

async function createTestDatabase() {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE external_ingest_items, external_ingest_batches, external_endpoints,
                      mesh_deliveries, mesh_peer_links, project_external_refs,
                      platform_thread_messages, platform_threads, platform_signals,
                      sandbox_files, project_events, projects, container_config CASCADE`,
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

describe('AgentEvents Mesh Red-Team Security Regressions (Round 1 P0/P1)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  async function bootRuntime(envOverrides: Record<string, string | undefined> = {}) {
    const db = await createTestDatabase()
    cleanups.push(db.close)
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mesh-sec-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const bridgeToken = 'ar_brg_mesh_sec_01'
    const adminToken = 'ar_adm_mesh_sec_01'
    const runtime = await startContainerRuntime({
      NODE_ENV: 'test',
      PORT: '0',
      HOST: '127.0.0.1',
      DATABASE_URL: db.databaseUrl,
      STORAGE_DIR: storageDir,
      BRIDGE_TOKEN: bridgeToken,
      ADMIN_TOKEN: adminToken,
      OPERATOR_TOKEN: 'ar_op_mesh_sec_01',
      CONTAINER_CATALOG_ID: 'generic-workspace-v1',
      AGENT_MESH_SAME_TENANT_POLICY: 'explicit_links_only',
      EXTERNAL_INGEST_BATCH_POLL_MS: '0',
      ...envOverrides,
    })
    cleanups.push(() => runtime.close())
    return { runtime, bridgeToken, adminToken }
  }

  async function createProject(baseUrl: string, subject: string, title: string): Promise<string> {
    const res = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ title }),
    })
    expect(res.status).toBe(201)
    return ((await res.json()) as { project: { id: string } }).project.id
  }

  async function linkProjects(baseUrl: string, subject: string, src: string, tgt: string) {
    const res = await fetch(`${baseUrl}/api/container/v1/mesh/links`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
      body: JSON.stringify({ sourceProjectId: src, targetProjectId: tgt, bidirectional: true }),
    })
    expect(res.status).toBe(201)
  }

  it('[P0-1 & P0-2] blocks mesh topics on /signals, enforces mesh topic privilege boundary, and bans wildcard links', async () => {
    const { runtime, bridgeToken } = await bootRuntime()
    const baseUrl = runtime.baseUrl
    const prjA = await createProject(baseUrl, 'alice', 'Sec Project A')
    const prjB = await createProject(baseUrl, 'alice', 'Sec Project B')
    await linkProjects(baseUrl, 'alice', prjA, prjB)

    // P0-1: ALL 5 canonical mesh topics are strictly blocked on POST /api/bridge/v1/signals
    for (const topic of CANONICAL_MESH_TOPICS) {
      const res = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}`, 'X-Bridge-Project-Id': prjB },
        body: JSON.stringify({
          topic,
          projectId: prjB,
          title: 'Forged mesh signal',
          summary: 'Attempted bypass via /signals',
          payload: {
            mesh: {
              fromUri: `agent://project/${prjA}/frontdesk`,
              toUri: `agent://project/${prjB}/frontdesk`,
            },
          },
        }),
      })
      expect(res.status).toBe(403)
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        'forbidden_signal_topic',
      )
    }

    // P0-2a: POST /api/container/v1/mesh/links rejects wildcard '*' and privileged topics
    for (const badTopics of [['*'], ['platform.agent_reply'], ['external.ingest.batch']]) {
      const linkRes = await fetch(`${baseUrl}/api/container/v1/mesh/links`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
        body: JSON.stringify({
          sourceProjectId: prjA,
          targetProjectId: prjB,
          allowedTopics: badTopics,
        }),
      })
      expect(linkRes.status).toBe(400)
    }

    // P0-2b: POST /api/bridge/v1/mesh/send blocks privileged & external topics from project agents
    for (const badTopic of [
      'platform.agent_reply',
      'owner.iteration_request',
      'external.ingest.batch',
      'external.endpoint.reauth_required',
      'ops.supply_alert',
    ]) {
      const sendRes = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({
          fromUri: `agent://project/${prjA}/frontdesk`,
          toUri: `agent://project/${prjB}/frontdesk`,
          topic: badTopic,
          title: 'Privilege escalation attempt',
          summary: 'Must be blocked with 403',
        }),
      })
      expect(sendRes.status).toBe(403)
      expect(((await sendRes.json()) as { error: { code: string } }).error.code).toBe(
        'mesh_topic_forbidden',
      )
    }
  })

  it('[P0-3] enforces project-scoped pair rate limit against role-rotation and bounds MeshRateLimiter LRU memory', async () => {
    // LRU memory bound check
    const limiter = new MeshRateLimiter(3)
    limiter.consumeOrThrow('a', '1', { pairPerMin: 2, nowMs: 1000 })
    limiter.consumeOrThrow('a', '2', { pairPerMin: 2, nowMs: 2000 })
    limiter.consumeOrThrow('a', '3', { pairPerMin: 2, nowMs: 3000 })
    limiter.consumeOrThrow('a', '4', { pairPerMin: 2, nowMs: 4000 })
    limiter.consumeOrThrow('a', '5', { pairPerMin: 2, nowMs: 5000 })
    expect(limiter.getTrackedKeyCounts().pairs).toBeLessThanOrEqual(3)
    expect(limiter.getTrackedKeyCounts().senders).toBeLessThanOrEqual(3)

    // Project-scoped pair rate limit defeats role rotation (`r1..r4 -> t1..t4`)
    const { runtime, bridgeToken } = await bootRuntime({ MESH_RATE_LIMIT_PAIR_PER_MIN: '3' })
    const baseUrl = runtime.baseUrl
    const prjA = await createProject(baseUrl, 'alice', 'Rotate A')
    const prjB = await createProject(baseUrl, 'alice', 'Rotate B')
    await linkProjects(baseUrl, 'alice', prjA, prjB)

    for (let i = 1; i <= 3; i += 1) {
      const res = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({
          fromUri: `agent://project/${prjA}/role_${i}`,
          toUri: `agent://project/${prjB}/target_${i}`,
          title: `Rotated ${i}`,
          summary: 'Counts against same project pair',
        }),
      })
      expect(res.status).toBe(201)
    }

    const blocked = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjA}/role_fresh_99`,
        toUri: `agent://project/${prjB}/target_fresh_99`,
        title: 'Rotated 4th must fail',
        summary: 'Cannot bypass pair limit via role rotation',
      }),
    })
    expect(blocked.status).toBe(429)
    expect(((await blocked.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_rate_limited',
    )
  })

  it('[P1-1 & P1-2] enforces traceId hop continuation, reply sender/parent checks, serialized trace fan-out <= 12, and tenant-namespaced idempotency', async () => {
    const { runtime, bridgeToken } = await bootRuntime({ MESH_RATE_LIMIT_PAIR_PER_MIN: '50' })
    const baseUrl = runtime.baseUrl
    const prjA = await createProject(baseUrl, 'alice', 'Trace A')
    const prjB = await createProject(baseUrl, 'alice', 'Trace B')
    const prjBob = await createProject(baseUrl, 'bob', 'Bob Isolated')
    const prjBob2 = await createProject(baseUrl, 'bob', 'Bob Peer')
    await linkProjects(baseUrl, 'alice', prjA, prjB)
    await linkProjects(baseUrl, 'bob', prjBob, prjBob2)

    // P1-1a: Reusing traceId WITHOUT replyToSignalId increments hopCount and caps at 3
    const traceId = 'trc_aabbccddeeff0011'
    let firstSigId = ''
    for (let expectedHop = 0; expectedHop <= 3; expectedHop += 1) {
      const res = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({
          fromUri: expectedHop % 2 === 0 ? `agent://project/${prjA}/frontdesk` : `agent://project/${prjB}/frontdesk`,
          toUri: expectedHop % 2 === 0 ? `agent://project/${prjB}/frontdesk` : `agent://project/${prjA}/frontdesk`,
          traceId,
          title: `Trace hop ${expectedHop}`,
          summary: 'No replyToSignalId supplied',
        }),
      })
      expect(res.status).toBe(201)
      const body = (await res.json()) as { hopCount: number; signal: { id: string } }
      expect(body.hopCount).toBe(expectedHop)
      if (expectedHop === 0) firstSigId = body.signal.id
    }
    const hop4 = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjA}/frontdesk`,
        toUri: `agent://project/${prjB}/frontdesk`,
        traceId,
        title: 'Hop 4 must fail',
        summary: 'Exceeds max hops via traceId reuse',
      }),
    })
    expect(hop4.status).toBe(429)
    expect(((await hop4.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_hop_limit_exceeded',
    )

    // P1-1b: Self-reply (A replying to A->B) rejected 403 mesh_invalid_reply_sender
    const selfReply = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjA}/frontdesk`,
        toUri: `agent://project/${prjB}/frontdesk`,
        replyToSignalId: firstSigId,
        title: 'Self reply',
        summary: 'Sender was NOT recipient of parent',
      }),
    })
    expect(selfReply.status).toBe(403)
    expect(((await selfReply.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_invalid_reply_sender',
    )

    // P1-1c: Replying to a non-mesh signal rejected 400 mesh_invalid_parent_signal
    const nonMeshRes = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}`, 'X-Bridge-Project-Id': prjA },
      body: JSON.stringify({
        topic: 'agent.custom',
        projectId: prjA,
        title: 'Normal signal',
        summary: 'Not a mesh signal',
      }),
    })
    expect(nonMeshRes.status).toBe(201)
    const nonMeshId = ((await nonMeshRes.json()) as { signal: { id: string } }).signal.id
    const badParentRes = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjB}/frontdesk`,
        toUri: `agent://project/${prjA}/frontdesk`,
        replyToSignalId: nonMeshId,
        title: 'Bad parent',
        summary: 'Cannot anchor to non-mesh signal',
      }),
    })
    expect(badParentRes.status).toBe(400)
    expect(((await badParentRes.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_invalid_parent_signal',
    )

    // P1-1d: Cross-tenant traceId reuse rejected 403
    const crossTrace = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjBob}/frontdesk`,
        toUri: `agent://project/${prjBob2}/frontdesk`,
        traceId,
        title: 'Cross-tenant trace probe',
        summary: 'Must fail 403',
      }),
    })
    expect(crossTrace.status).toBe(403)
    expect(((await crossTrace.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_cross_tenant_denied',
    )

    // P1-2a: Tenant-namespaced idempotency (alice and bob can use same key; same-tenant conflict -> 409)
    const idemAlice = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjA}/frontdesk`,
        toUri: `agent://project/${prjB}/frontdesk`,
        title: 'Alice idem',
        summary: 'Tenant scoped',
        idempotencyKey: 'shared_key_001',
      }),
    })
    expect(idemAlice.status).toBe(201)
    const idemBob = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjBob}/frontdesk`,
        toUri: `agent://project/${prjBob2}/frontdesk`,
        title: 'Bob idem',
        summary: 'Does NOT collide with Alice',
        idempotencyKey: 'shared_key_001',
      }),
    })
    expect(idemBob.status).toBe(201)
    const aliceSigId = ((await idemAlice.json()) as { signal: { id: string } }).signal.id
    const bobSigId = ((await idemBob.json()) as { signal: { id: string } }).signal.id
    expect(aliceSigId).not.toBe(bobSigId)

    const conflictRes = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjB}/frontdesk`,
        toUri: `agent://project/${prjA}/frontdesk`,
        title: 'Conflicting route on same key',
        summary: 'Must return 409',
        idempotencyKey: 'shared_key_001',
      }),
    })
    expect(conflictRes.status).toBe(409)
    expect(((await conflictRes.json()) as { error: { code: string } }).error.code).toBe(
      'mesh_idempotency_conflict',
    )

    // P1-2b: Concurrent trace fan-out serialization (`pg_advisory_xact_lock`) caps at <= 12
    const fanoutTrace = 'trc_1122334455667788'
    const rootRes = await sendMeshMessage(
      runtime.store.pool,
      {
        fromUri: `agent://project/${prjA}/frontdesk`,
        toUri: `agent://project/${prjB}/frontdesk`,
        traceId: fanoutTrace,
        title: 'Fanout root',
        summary: 'hop 0',
      },
      { caller: { kind: 'bridge' }, eventsBus: runtime.store.eventsBus, pairRateLimitPerMin: 50 },
    )
    const concurrent = await Promise.allSettled(
      Array.from({ length: 14 }, (_, idx) =>
        sendMeshMessage(
          runtime.store.pool,
          {
            fromUri: `agent://project/${prjB}/frontdesk`,
            toUri: `agent://project/${prjA}/frontdesk`,
            replyToSignalId: rootRes.signal.id,
            title: `Fanout child ${idx}`,
            summary: 'Concurrent fan-out check',
          },
          {
            caller: { kind: 'bridge' },
            eventsBus: runtime.store.eventsBus,
            pairRateLimitPerMin: 50,
          },
        ),
      ),
    )
    const succeeded = concurrent.filter((r) => r.status === 'fulfilled')
    const failed = concurrent.filter((r) => r.status === 'rejected')
    // 1 root + 11 children = 12 total messages max!
    expect(succeeded).toHaveLength(11)
    expect(failed).toHaveLength(3)
  })

  it('[P1-3 & P1-4] enforces X-Bridge-Project-Id scoping on peers/deliveries/ack and allows opt-in urgent external flush', async () => {
    const { runtime, bridgeToken } = await bootRuntime()
    const baseUrl = runtime.baseUrl
    const prjA = await createProject(baseUrl, 'alice', 'Scope A')
    const prjB = await createProject(baseUrl, 'alice', 'Scope B')
    await linkProjects(baseUrl, 'alice', prjA, prjB)

    // Send one delivery to prjB and one to prjA
    const toB = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjA}/frontdesk`,
        toUri: `agent://project/${prjB}/frontdesk`,
        title: 'For B',
        summary: 'Only B may read/ack',
      }),
    })
    expect(toB.status).toBe(201)
    const delBId = ((await toB.json()) as { delivery: { id: string } }).delivery.id

    const toA = await fetch(`${baseUrl}/api/bridge/v1/mesh/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${bridgeToken}` },
      body: JSON.stringify({
        fromUri: `agent://project/${prjB}/frontdesk`,
        toUri: `agent://project/${prjA}/frontdesk`,
        title: 'For A',
        summary: 'A can read this',
      }),
    })
    expect(toA.status).toBe(201)

    const scopedHeaders = {
      Authorization: `Bearer ${bridgeToken}`,
      'X-Bridge-Project-Id': prjA,
    }

    // P1-3: Scoped bridge caller CANNOT query prjB peers, prjB deliveries, or ack prjB delivery
    expect(
      (await fetch(`${baseUrl}/api/bridge/v1/mesh/peers?projectId=${prjB}`, { headers: scopedHeaders })).status,
    ).toBe(403)
    expect(
      (await fetch(`${baseUrl}/api/bridge/v1/mesh/deliveries?projectId=${prjB}`, { headers: scopedHeaders })).status,
    ).toBe(403)
    expect(
      (
        await fetch(
          `${baseUrl}/api/bridge/v1/mesh/deliveries?toUri=${encodeURIComponent(`agent://project/${prjB}/frontdesk`)}`,
          { headers: scopedHeaders },
        )
      ).status,
    ).toBe(403)
    expect(
      (
        await fetch(`${baseUrl}/api/bridge/v1/mesh/deliveries/${delBId}/ack`, {
          method: 'POST',
          headers: { ...scopedHeaders, 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: 'acked' }),
        })
      ).status,
    ).toBe(403)

    // Scoped bridge caller omitting projectId ONLY receives prjA's deliveries
    const ownDelRes = await fetch(`${baseUrl}/api/bridge/v1/mesh/deliveries`, {
      headers: scopedHeaders,
    })
    expect(ownDelRes.status).toBe(200)
    const ownDel = (await ownDelRes.json()) as { deliveries: Array<{ targetProjectId: string }> }
    expect(ownDel.deliveries.length).toBeGreaterThan(0)
    expect(ownDel.deliveries.every((d) => d.targetProjectId === prjA)).toBe(true)

    // P1-4 / #732 P1-7: External endpoint with explicit opt-in `allowUrgentWakeup: true` flushes cleanly
    const ep = await runtime.externalIngest.createEndpoint(
      'alice',
      {
        kind: 'webhook',
        displayName: 'Urgent Opt-In Webhook',
        defaultProjectId: prjA,
        status: 'active',
        wakeupPolicy: 'urgent',
        config: { allowUrgentWakeup: true },
      },
      { secret: 'urgent-secret-123' },
    )

    const enq = await runtime.externalIngest.enqueueItem({
      endpointId: ep.id,
      ownerSubject: 'alice',
      externalMsgId: 'urgent_optin_1',
      contentKind: 'text',
      filename: 'urgent-note.md',
      mimeType: 'text/markdown',
      data: new TextEncoder().encode('# Urgent opt-in note'),
      explicitProjectId: prjA,
      flushImmediately: true,
    })
    expect(enq.flushed).toBe(true)
    expect(enq.meshSignalId).toMatch(/^sig_/)
  })
})
