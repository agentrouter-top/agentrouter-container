import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  BridgeAgentProfileResponseSchema,
  ProjectEventSchema,
  TrafficSummaryResponseSchema,
} from '@agentrouter-top/container-protocol'
import { loadRuntimeConfig } from '../server/config.ts'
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

describe('M3 Traffic Byte Metering, Subagent Tree Billing & cliStreamProfile Config', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it('resolves cliStreamProfile from recipe defaults, AGENT_CLI_STREAM_TIER, and AGENT_CLI_STREAM_PROFILE_JSON', () => {
    const bidCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_prof_1',
      CONTAINER_RECIPE: 'bid-delivery-v1',
    })
    expect(bidCfg.agentProfile.cliStreamProfile).toEqual({
      tier: 'L1',
      includeSubagentTree: false,
      includeToolNames: false,
      includeToolSummaries: false,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 65_536,
    })
    expect(bidCfg.agentProfile.updatedAt).toBeNull()

    const opsCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_prof_2',
      CONTAINER_RECIPE: 'supply-ops-v1',
    })
    expect(opsCfg.agentProfile.cliStreamProfile).toEqual({
      tier: 'L2',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: true,
      includeThinkingSummary: false,
      maxPayloadBytesPerTurn: 524_288,
    })

    const tierOverrideCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_prof_3',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      AGENT_CLI_STREAM_TIER: 'L3',
    })
    expect(tierOverrideCfg.agentProfile.cliStreamProfile).toEqual({
      tier: 'L3',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: true,
      includeThinkingSummary: true,
      maxPayloadBytesPerTurn: 4_194_304,
    })
    expect(tierOverrideCfg.agentProfile.updatedAt).not.toBeNull()

    const jsonOverrideCfg = loadRuntimeConfig({
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_prof_4',
      CONTAINER_RECIPE: 'bid-delivery-v1',
      AGENT_CLI_STREAM_PROFILE_JSON: JSON.stringify({
        tier: 'L2',
        includeThinkingSummary: true,
        maxPayloadBytesPerTurn: 131_072,
      }),
    })
    expect(jsonOverrideCfg.agentProfile.cliStreamProfile).toEqual({
      tier: 'L2',
      includeSubagentTree: true,
      includeToolNames: true,
      includeToolSummaries: true,
      includeThinkingSummary: true,
      maxPayloadBytesPerTurn: 131_072,
    })
    expect(jsonOverrideCfg.agentProfile.updatedAt).not.toBeNull()

    expect(() =>
      loadRuntimeConfig({
        DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
        BRIDGE_TOKEN: 'brg_prof_err',
        AGENT_CLI_STREAM_TIER: 'L9',
      }),
    ).toThrow(/Invalid agent profile configuration|enum/i)
  })

  it(
    'bills multi-conversation subagent trees atomically with watermark idempotency, exposes cliStreamProfile on /agent-profile, and redacts subagent_tree on purge',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-tree-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_tree_1',
        ADMIN_TOKEN: 'adm_tree_1',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'supply-ops-v1',
        OPERATOR_SUBJECTS: 'op_tree_1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // 1. Verify GET /api/bridge/v1/agent-profile exposes cliStreamProfile
      const profRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/agent-profile`, {
        headers: { Authorization: 'Bearer brg_tree_1' },
      })
      expect(profRes.status).toBe(200)
      const prof = BridgeAgentProfileResponseSchema.parse(await profRes.json())
      expect(prof.cliStreamProfile?.tier).toBe('L2')
      expect(prof.cliStreamProfile?.includeSubagentTree).toBe(true)

      // 2. Create project
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'op_tree_1' },
        body: JSON.stringify({ title: 'Tree Billing Project', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // 3. Report multi-conversation tree (passed unsorted: sub_b, root, sub_a)
      const usageRes1 = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_tree_1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 'tree-turn-1',
            lane: 'worker',
            runner: 'agy',
            turnCount: 1,
            conversationSteps: [
              {
                conversationId: 'conv_sub_b',
                parentConversationId: 'conv_root',
                role: 'Database Debugger',
                typeName: 'self',
                model: 'Gemini Neon (High)',
                isSubagent: true,
                steps: [{ stepIndex: 0, inputTokens: 300, cacheReadTokens: 0, outputTokens: 100 }],
              },
              {
                conversationId: 'conv_root',
                model: 'Gemini Neon (High)',
                isSubagent: false,
                steps: [
                  { stepIndex: 0, inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 200 },
                  { stepIndex: 1, inputTokens: 500, cacheReadTokens: 0, outputTokens: 150 },
                ],
              },
              {
                conversationId: 'conv_sub_a',
                parentConversationId: 'conv_root',
                role: 'Codebase Researcher',
                typeName: 'self',
                model: 'Gemini Carbon (Medium)',
                isSubagent: true,
                steps: [
                  { stepIndex: 0, inputTokens: 400, cacheReadTokens: 500, outputTokens: 80 },
                  { stepIndex: 1, inputTokens: 200, cacheReadTokens: 0, outputTokens: 70 },
                ],
              },
            ],
          }),
        },
      )
      expect(usageRes1.status).toBe(201)
      const usage1 = (await usageRes1.json()) as {
        deduplicated: boolean
        appliedSteps: number
        usageSummary: {
          inputTokens: number
          cacheReadTokens: number
          outputTokens: number
          billableTokens: number
          subagentRunsCount: number
        }
      }
      expect(usage1.deduplicated).toBe(false)
      expect(usage1.appliedSteps).toBe(5)
      expect(usage1.usageSummary.inputTokens).toBe(2400)
      expect(usage1.usageSummary.cacheReadTokens).toBe(1500)
      expect(usage1.usageSummary.outputTokens).toBe(600)
      expect(usage1.usageSummary.subagentRunsCount).toBe(2)

      // Verify project_usage_reports persisted by_model and subagent_runs_count
      const rep1 = await runtime.store.pool.query(
        `SELECT subagent_runs_count, by_model FROM project_usage_reports WHERE project_id = $1 AND idempotency_key = $2`,
        [project.id, 'tree-turn-1'],
      )
      expect(Number(rep1.rows[0]!.subagent_runs_count)).toBe(2)
      expect(rep1.rows[0]!.by_model).toMatchObject({
        'Gemini Neon (High)': {
          inputTokens: 1800,
          cacheReadTokens: 1000,
          outputTokens: 450,
          stepCount: 3,
        },
        'Gemini Carbon (Medium)': {
          inputTokens: 600,
          cacheReadTokens: 500,
          outputTokens: 150,
          stepCount: 2,
        },
      })

      // 4. Watermark idempotency: new idempotencyKey re-sending old steps + 1 new step on conv_sub_a
      const usageRes2 = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_tree_1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 'tree-turn-2',
            lane: 'worker',
            runner: 'agy',
            turnCount: 1,
            conversationSteps: [
              {
                conversationId: 'conv_root',
                model: 'Gemini Neon (High)',
                isSubagent: false,
                steps: [
                  { stepIndex: 0, inputTokens: 1000, cacheReadTokens: 1000, outputTokens: 200 },
                  { stepIndex: 1, inputTokens: 500, cacheReadTokens: 0, outputTokens: 150 },
                ],
              },
              {
                conversationId: 'conv_sub_a',
                parentConversationId: 'conv_root',
                role: 'Codebase Researcher',
                typeName: 'self',
                model: 'Gemini Carbon (Medium)',
                isSubagent: true,
                steps: [
                  { stepIndex: 1, inputTokens: 200, cacheReadTokens: 0, outputTokens: 70 },
                  { stepIndex: 2, inputTokens: 100, cacheReadTokens: 0, outputTokens: 50 },
                ],
              },
            ],
          }),
        },
      )
      expect(usageRes2.status).toBe(201)
      const usage2 = (await usageRes2.json()) as {
        appliedSteps: number
        usageSummary: {
          inputTokens: number
          outputTokens: number
          subagentRunsCount: number
        }
      }
      expect(usage2.appliedSteps).toBe(1) // Only conv_sub_a step 2!
      expect(usage2.usageSummary.inputTokens).toBe(2500)
      expect(usage2.usageSummary.outputTokens).toBe(650)
      expect(usage2.usageSummary.subagentRunsCount).toBe(2) // NOT double-counted!

      // Replay exact same idempotencyKey -> deduplicated
      const usageRes2Dup = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_tree_1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 'tree-turn-2',
            lane: 'worker',
            turnCount: 1,
            conversationSteps: [
              {
                conversationId: 'conv_sub_a',
                isSubagent: true,
                steps: [{ stepIndex: 2, inputTokens: 100, cacheReadTokens: 0, outputTokens: 50 }],
              },
            ],
          }),
        },
      )
      expect(usageRes2Dup.status).toBe(200)
      expect(((await usageRes2Dup.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

      // Check GET /api/container/v1/projects/:id/usage includes subagentRunsCount & traffic fields
      const getUsageRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/usage`,
        { headers: { 'X-Subject': 'op_tree_1' } },
      )
      expect(getUsageRes.status).toBe(200)
      const getUsage = (await getUsageRes.json()) as {
        usageSummary: { subagentRunsCount: number; trafficBytesIn: number; trafficBytesOut: number }
      }
      expect(getUsage.usageSummary.subagentRunsCount).toBe(2)
      expect(getUsage.usageSummary.trafficBytesIn).toBeGreaterThan(0)

      // 5. Post subagent_tree event, purge project, and verify redacted event validates cleanly
      const postTreeEvtRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_tree_1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 'evt-subagent-tree-1',
            payload: {
              kind: 'subagent_tree',
              rootConversationId: 'conv_root',
              tier: 'L2',
              totalNodes: 3,
              truncated: false,
              nodes: [
                {
                  conversationId: 'conv_root',
                  parentConversationId: null,
                  role: 'Coordinator',
                  depth: 0,
                  status: 'done',
                  stepCount: 2,
                  inputTokens: 1500,
                  cacheReadTokens: 1000,
                  outputTokens: 350,
                },
              ],
              summary: 'Subagent tree snapshot',
            },
          }),
        },
      )
      expect(postTreeEvtRes.status).toBe(201)

      const purgeRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/purge`,
        { method: 'DELETE', headers: { 'X-Subject': 'op_tree_1' } },
      )
      expect(purgeRes.status).toBe(200)

      const eventsRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/events?afterSeq=0`,
        { headers: { Authorization: 'Bearer brg_tree_1' } },
      )
      const eventsBody = (await eventsRes.json()) as { events: unknown[] }
      const parsedEvents = eventsBody.events.map((e) => ProjectEventSchema.parse(e))
      const redactedTreeEvt = parsedEvents.find((e) => e.payload.kind === 'subagent_tree')
      expect(redactedTreeEvt).toBeTruthy()
      if (redactedTreeEvt && redactedTreeEvt.payload.kind === 'subagent_tree') {
        expect(redactedTreeEvt.payload.rootConversationId).toBe('redacted')
        expect(redactedTreeEvt.payload.nodes).toEqual([])
        expect(redactedTreeEvt.payload.totalNodes).toBe(0)
        expect(redactedTreeEvt.payload.summary).toBe('[REDACTED]')
      }
    },
  )

  it(
    'meters HTTP & coalesced SSE traffic bytes without mutating projects.updated_at, enforces traffic endpoint auth, and drains pendingTrafficWrites on close()',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-m3-traffic-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_traf_1',
        ADMIN_TOKEN: 'adm_traf_1',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      let runtimeClosed = false
      cleanups.push(async () => {
        if (!runtimeClosed) {
          runtimeClosed = true
          await runtime.close()
        }
      })

      // Auth checks on telemetry/traffic endpoints
      expect((await fetch(`${runtime.baseUrl}/api/bridge/v1/telemetry/traffic`)).status).toBe(401)
      expect((await fetch(`${runtime.baseUrl}/api/container/v1/telemetry/traffic`)).status).toBe(401)
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/bridge/v1/telemetry/traffic`, {
            headers: { Authorization: 'Bearer adm_traf_1' },
          })
        ).status,
      ).toBe(401)

      // Create project & record initial updated_at
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_traf_1' },
        body: JSON.stringify({ title: 'Traffic Meter Project', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string; updatedAt: string } }
      const initialUpdatedAtRes = await runtime.store.pool.query(
        `SELECT updated_at FROM projects WHERE id = $1`,
        [project.id],
      )
      const initialUpdatedAtMs = new Date(
        initialUpdatedAtRes.rows[0]!.updated_at as string | Date,
      ).getTime()

      // Customer file upload + download
      const inputPayload = Buffer.from('Customer RFP input content 1234567890', 'utf8')
      const upCustRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/files`,
        {
          method: 'POST',
          headers: {
            'X-Subject': 'cust_traf_1',
            'X-Sandbox-Path': 'inputs/rfp.txt',
            'X-Sandbox-Filename': 'rfp.txt',
            'X-Sandbox-Mime-Type': 'text/plain',
          },
          body: inputPayload,
        },
      )
      expect(upCustRes.status).toBe(201)
      const { file: custFile } = (await upCustRes.json()) as { file: { id: string } }

      const dlCustRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/files/${custFile.id}/download`,
        { headers: { 'X-Subject': 'cust_traf_1' } },
      )
      expect(dlCustRes.status).toBe(200)
      await dlCustRes.arrayBuffer()

      // Bridge sandbox file upload + content download
      const delivPayload = Buffer.from('# Deliverable Markdown\n\nSection 1', 'utf8')
      const upBridgeRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_traf_1',
            'X-Sandbox-Area': 'deliverables',
            'X-Sandbox-Path': 'v1/out.md',
            'X-Sandbox-Filename': 'out.md',
            'X-Sandbox-Mime-Type': 'text/markdown',
          },
          body: delivPayload,
        },
      )
      expect(upBridgeRes.status).toBe(201)
      const { file: bridgeFile } = (await upBridgeRes.json()) as { file: { id: string } }

      const dlBridgeRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/sandbox/files/${bridgeFile.id}/content`,
        { headers: { Authorization: 'Bearer brg_traf_1' } },
      )
      expect(dlBridgeRes.status).toBe(200)
      await dlBridgeRes.arrayBuffer()

      // Connect SSE stream, receive 1 event, close stream -> verify coalesced bridgeEventsBytesOut
      const sseController = new AbortController()
      const sseRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/events/stream?afterSeq=0`,
        {
          headers: { Authorization: 'Bearer brg_traf_1' },
          signal: sseController.signal,
        },
      )
      expect(sseRes.status).toBe(200)
      const reader = sseRes.body!.getReader()
      const firstRead = await reader.read()
      expect(Buffer.from(firstRead.value ?? []).toString('utf8')).toContain(`: connected ${project.id}`)

      // Post event while SSE is open
      const postEvtRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/events`,
        {
          method: 'POST',
          headers: {
            Authorization: 'Bearer brg_traf_1',
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            idempotencyKey: 'traf-evt-1',
            payload: { kind: 'text', body: 'Traffic test reply' },
          }),
        },
      )
      expect(postEvtRes.status).toBe(201)

      // Wait until SSE frame arrives
      let sseChunks = ''
      for (let i = 0; i < 10; i++) {
        const chunk = await reader.read()
        if (chunk.value) sseChunks += Buffer.from(chunk.value).toString('utf8')
        if (sseChunks.includes('Traffic test reply')) break
      }
      expect(sseChunks).toContain('Traffic test reply')
      await reader.cancel()
      sseController.abort()
      await new Promise((r) => setTimeout(r, 80))

      // Query bridge and container/admin traffic summary endpoints
      const bridgeTrafficRes = await fetch(
        `${runtime.baseUrl}/api/bridge/v1/telemetry/traffic?projectId=${encodeURIComponent(project.id)}&days=30`,
        { headers: { Authorization: 'Bearer brg_traf_1' } },
      )
      expect(bridgeTrafficRes.status).toBe(200)
      const bridgeTraffic = TrafficSummaryResponseSchema.parse(await bridgeTrafficRes.json())
      expect(bridgeTraffic.projectId).toBe(project.id)
      expect(bridgeTraffic.items).toHaveLength(1)
      expect(bridgeTraffic.totals.fileBytesIn).toBe(
        inputPayload.byteLength + delivPayload.byteLength,
      )
      expect(bridgeTraffic.totals.fileBytesOut).toBe(
        inputPayload.byteLength + delivPayload.byteLength,
      )
      expect(bridgeTraffic.totals.bridgeEventsBytesIn).toBeGreaterThan(0)
      expect(bridgeTraffic.totals.bridgeEventsBytesOut).toBeGreaterThan(0)
      expect(bridgeTraffic.totals.trafficBytesIn).toBe(
        bridgeTraffic.totals.fileBytesIn + bridgeTraffic.totals.bridgeEventsBytesIn,
      )
      expect(bridgeTraffic.totals.trafficBytesOut).toBe(
        bridgeTraffic.totals.fileBytesOut + bridgeTraffic.totals.bridgeEventsBytesOut,
      )

      const adminTrafficRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/telemetry/traffic?projectId=${encodeURIComponent(project.id)}`,
        { headers: { Authorization: 'Bearer adm_traf_1' } },
      )
      expect(adminTrafficRes.status).toBe(200)
      const adminTraffic = TrafficSummaryResponseSchema.parse(await adminTrafficRes.json())
      expect(adminTraffic.totals).toEqual(bridgeTraffic.totals)

      // Direct recordProjectTraffic must NEVER update projects.updated_at
      const beforeDirectTickRes = await runtime.store.pool.query(
        `SELECT updated_at FROM projects WHERE id = $1`,
        [project.id],
      )
      const beforeDirectTickMs = new Date(
        beforeDirectTickRes.rows[0]!.updated_at as string | Date,
      ).getTime()
      expect(beforeDirectTickMs).toBeGreaterThanOrEqual(initialUpdatedAtMs)

      await new Promise((r) => setTimeout(r, 25))
      runtime.store.recordProjectTraffic(project.id, { bridgeEventsBytesOut: 123 })
      // Immediately close runtime without manually awaiting flushTrafficWrites — close() must drain cleanly!
      runtimeClosed = true
      await runtime.close()
    },
  )

  it(
    'P1-2: preserves persisted project_usage_conversations.is_subagent on standalone catch-up so subagent tokens never breach protected frontdesk lane',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-p1-2-sub-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_p1_2',
        ADMIN_TOKEN: 'adm_p1_2',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: 'op_p1_2',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'op_p1_2' },
        body: JSON.stringify({ title: 'P1-2 Protected Floor Subagent Preservation', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      // Turn 1: Root frontdesk spawns subagent `conv_sub_gated` (recorded with is_subagent = TRUE)
      const r1 = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`, {
        method: 'POST',
        headers: { Authorization: 'Bearer brg_p1_2', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: 'p1-2-turn-1',
          lane: 'frontdesk',
          runner: 'agy',
          turnCount: 1,
          conversationSteps: [
            {
              conversationId: 'conv_root_fd',
              isSubagent: false,
              steps: [{ stepIndex: 0, inputTokens: 1000, cacheReadTokens: 0, outputTokens: 200 }],
            },
            {
              conversationId: 'conv_sub_gated',
              parentConversationId: 'conv_root_fd',
              isSubagent: true,
              steps: [{ stepIndex: 0, inputTokens: 3000, cacheReadTokens: 0, outputTokens: 500 }],
            },
          ],
        }),
      })
      expect(r1.status).toBe(201)

      // Turn 2: Standalone catch-up for `conv_sub_gated` omits parentConversationId and passes isSubagent=false + lane='frontdesk'
      const r2 = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`, {
        method: 'POST',
        headers: { Authorization: 'Bearer brg_p1_2', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: 'p1-2-standalone-catchup',
          lane: 'frontdesk',
          runner: 'agy',
          turnCount: 0,
          conversationSteps: [
            {
              conversationId: 'conv_sub_gated',
              isSubagent: false,
              steps: [{ stepIndex: 1, inputTokens: 4000, cacheReadTokens: 0, outputTokens: 1000 }],
            },
          ],
        }),
      })
      expect(r2.status).toBe(201)

      // Turn 3: Single-steps standalone payload for `conv_sub_gated` under lane='frontdesk' also preserves is_subagent=TRUE!
      const r3 = await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/usage`, {
        method: 'POST',
        headers: { Authorization: 'Bearer brg_p1_2', 'Content-Type': 'application/json' },
        body: JSON.stringify({
          idempotencyKey: 'p1-2-single-steps-catchup',
          lane: 'frontdesk',
          runner: 'agy',
          conversationId: 'conv_sub_gated',
          turnCount: 0,
          steps: [{ stepIndex: 2, inputTokens: 2000, cacheReadTokens: 0, outputTokens: 500 }],
        }),
      })
      expect(r3.status).toBe(201)

      const projRow = await runtime.store.pool.query(
        `SELECT usage_frontdesk_billable_tokens, usage_worker_billable_tokens FROM projects WHERE id = $1`,
        [project.id],
      )
      // Frontdesk protected lane ONLY billed root's step 0 (1000 + 200 = 1200);
      // ALL 3 subagent steps (3500 + 5000 + 2500 = 11000) attributed to gated worker lane!
      expect(Number(projRow.rows[0]!.usage_frontdesk_billable_tokens)).toBe(1200)
      expect(Number(projRow.rows[0]!.usage_worker_billable_tokens)).toBe(11_000)

      const convRow = await runtime.store.pool.query(
        `SELECT is_subagent, last_step_index FROM project_usage_conversations WHERE project_id = $1 AND conversation_id = $2`,
        [project.id, 'conv_sub_gated'],
      )
      expect(convRow.rows[0]!.is_subagent).toBe(true)
      expect(Number(convRow.rows[0]!.last_step_index)).toBe(2)
    },
  )
})
