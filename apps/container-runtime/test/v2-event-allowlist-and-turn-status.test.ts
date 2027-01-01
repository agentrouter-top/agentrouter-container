import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import type { ProjectEvent } from '@agentrouter-top/container-protocol'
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

async function collectSseUntilSynced(
  url: string,
  headers: Record<string, string>,
): Promise<{ events: ProjectEvent[]; syncedLastSeq: number }> {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), 15_000)
  try {
    const res = await fetch(url, { headers, signal: ac.signal })
    expect(res.status).toBe(200)
    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    const events: ProjectEvent[] = []
    let syncedLastSeq = -1
    while (syncedLastSeq < 0) {
      const { value, done } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const frames = buf.split('\n\n')
      buf = frames.pop() ?? ''
      for (const frame of frames) {
        const lines = frame.split('\n')
        const evName = lines.find((l) => l.startsWith('event:'))?.slice(6).trim()
        const dataLine = lines.find((l) => l.startsWith('data:'))?.slice(5).trim()
        if (!dataLine) continue
        if (evName === 'project_event') {
          events.push(JSON.parse(dataLine) as ProjectEvent)
        } else if (evName === 'sse_synced') {
          const parsed = JSON.parse(dataLine) as { lastSeq: number }
          syncedLastSeq = parsed.lastSeq
          break
        }
      }
    }
    return { events, syncedLastSeq }
  } finally {
    clearTimeout(timer)
    ac.abort()
  }
}

describe('format=v2 strict allowlist & server-driven turn_status lifecycle', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it(
    'enforces strict 6-kind allowlist on format=v2 (HTTP + SSE) with monotonic lastSeq, drives turn_status running->done with zero "已接收", and drops completed turn_status on hydration',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v2-allowlist-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_v2_strict',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        DELIVERY_RELEASE_MODE: 'auto',
        SSE_POLL_INTERVAL_MS: '100',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const base = runtime.baseUrl
      const hdr = { 'X-Subject': 'cust_v2_strict' }
      const brgHdr = {
        Authorization: 'Bearer brg_v2_strict',
        'Content-Type': 'application/json',
      }

      const projRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'V2 Strict Stream Project', workflowMode: 'direct' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      // 1. Customer sends message -> server emits `turn_status` (running, "正在思考…", zero "已接收")
      const msgRes = await fetch(`${base}/api/container/v1/projects/${project.id}/messages`, {
        method: 'POST',
        headers: { ...hdr, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: '你好，请帮我核查招标要求' }),
      })
      expect(msgRes.status).toBe(201)
      const { event: custEvt } = (await msgRes.json()) as { event: ProjectEvent }

      // Mid-turn hydration on ?format=v2 cleanly shows customer text + single active running turn_status
      const midHydration = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[]; lastEventSeq: number }
      expect(midHydration.events.map((e) => e.payload.kind)).toEqual(['text', 'turn_status'])
      expect(midHydration.events[1]!.actor).toMatchObject({ role: 'system', name: '主助理' })
      expect(midHydration.events[1]!.payload).toMatchObject({
        kind: 'turn_status',
        turnId: `turn:${custEvt.seq}`,
        status: 'running',
        label: '正在思考…',
        replyToSeq: custEvt.seq,
      })
      expect(JSON.stringify(midHydration.events)).not.toContain('已接收')

      // Legacy raw GET /events (without format=v2) and bridge GET /api/bridge/v1/.../events
      // both exclude synthetic `turn_status` so legacy web and older watch daemons stay 100% compatible
      const rawMid = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/events`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(rawMid.events.map((e) => e.payload.kind)).toEqual(['text'])

      const bridgeMid = (await (
        await fetch(`${base}/api/bridge/v1/projects/${project.id}/events?afterSeq=0`, {
          headers: { Authorization: 'Bearer brg_v2_strict' },
        })
      ).json()) as { events: ProjectEvent[]; lastSeq: number }
      expect(bridgeMid.events.map((e) => e.payload.kind)).toEqual(['text'])
      expect(bridgeMid.lastSeq).toBe(midHydration.lastEventSeq)

      // 2. Older/noisy bridge posts internal telemetry (turn_trace JSON + English CoT, coordinator_receipt,
      //    subagent_tree, swarm_snapshot, file_updated, internal whisper, JSON-label milestone)
      const noisyPayloads: unknown[] = [
        {
          kind: 'coordinator_receipt',
          stage: 'received',
          replyToSeq: custEvt.seq,
          summary: '已接收请求，正在整理上下文',
        },
        {
          kind: 'team_activity',
          agentRole: 'coordinator',
          taskType: 'turn_trace',
          status: 'working',
          summary: JSON.stringify({
            v: 1,
            turnKey: '1:1',
            stats: { steps: 3 },
            rows: [{ id: 'th_frontdesk_1', text: 'Internal English CoT reasoning' }, { id: 'gap_1' }],
          }),
        },
        {
          kind: 'subagent_tree',
          rootConversationId: 'conv_root_1',
          tier: 'L2',
          totalNodes: 2,
          truncated: false,
          nodes: [],
        },
        {
          kind: 'team_activity',
          agentRole: 'swarm_board',
          taskType: 'swarm_snapshot',
          status: 'working',
          summary: '{"posts":[]}',
        },
        {
          kind: 'file_updated',
          fileId: 'fil_internal_1',
          filename: 'draft.md',
          area: 'working',
        },
        {
          kind: 'text',
          body: 'internal whisper must never leak',
          meta: { internal: true },
        },
        {
          kind: 'milestone',
          stageId: 'raw_json_milestone',
          label: '{"shouldDrop":true}',
          status: 'in_progress',
        },
        {
          kind: 'milestone',
          stageId: 'clean_analysis',
          label: '正在拆解评分点',
          status: 'in_progress',
          summary: '已核对技术评分表',
        },
      ]

      let lastNoisySeq = 0
      for (const payload of noisyPayloads) {
        const res = await fetch(`${base}/api/bridge/v1/projects/${project.id}/events`, {
          method: 'POST',
          headers: brgHdr,
          body: JSON.stringify({ payload }),
        })
        expect(res.status).toBe(201)
        const body = (await res.json()) as { event: ProjectEvent }
        lastNoisySeq = body.event.seq
      }

      // 3. Bridge posts substantive agent reply -> server emits closing `turn_status` (done)
      const replyRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'text',
            body: '你好，我已经完成招标要求核查。',
            replyToSeq: custEvt.seq,
          },
        }),
      })
      expect(replyRes.status).toBe(201)

      // 4. GET /events?format=v2 drops ALL internal telemetry, preserves monotonic lastSeq, and includes running->done
      const v2Events = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}/events?format=v2&afterSeq=0`, {
          headers: hdr,
        })
      ).json()) as { events: ProjectEvent[]; lastSeq: number }
      expect(v2Events.lastSeq).toBeGreaterThan(lastNoisySeq)
      expect(v2Events.events.map((e) => e.payload.kind)).toEqual([
        'text', // customer
        'turn_status', // server running
        'turn_status', // normalized clean milestone
        'text', // agent reply
        'turn_status', // server done
      ])
      expect(v2Events.events[4]!.payload).toMatchObject({
        kind: 'turn_status',
        turnId: `turn:${custEvt.seq}`,
        status: 'done',
        label: '已完成',
        replyToSeq: custEvt.seq,
      })
      const v2Serialized = JSON.stringify(v2Events.events)
      expect(v2Serialized).not.toContain('turn_trace')
      expect(v2Serialized).not.toContain('th_frontdesk_1')
      expect(v2Serialized).not.toContain('gap_1')
      expect(v2Serialized).not.toContain('已接收')
      expect(v2Serialized).not.toContain('internal whisper')
      expect(v2Serialized).not.toContain('shouldDrop')

      // 5. SSE /events/stream?format=v2 drops ALL noisy telemetry frames while advancing sse_synced.lastSeq monotonically
      const sse = await collectSseUntilSynced(
        `${base}/api/container/v1/projects/${project.id}/events/stream?format=v2&afterSeq=0`,
        hdr,
      )
      expect(sse.syncedLastSeq).toBe(v2Events.lastSeq)
      expect(sse.events.map((e) => e.payload.kind)).toEqual([
        'text',
        'turn_status',
        'turn_status',
        'text',
        'turn_status',
      ])
      expect(JSON.stringify(sse.events)).not.toContain('turn_trace')
      expect(JSON.stringify(sse.events)).not.toContain('已接收')

      // 6. Hydration reload GET /projects/:id?format=v2 drops completed turn_status (no stale progress bars!)
      const postHydration = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[]; lastEventSeq: number }
      expect(postHydration.lastEventSeq).toBe(v2Events.lastSeq)
      expect(postHydration.events.map((e) => e.payload.kind)).toEqual([
        'text',
        'turn_status', // clean milestone (distinct turnId, or wait: clean milestone is milestone:clean_analysis)
        'text',
      ])
      // Zero completed turn:* progress bars remain on reload!
      expect(
        postHydration.events.some(
          (e) => e.payload.kind === 'turn_status' && e.payload.turnId === `turn:${custEvt.seq}`,
        ),
      ).toBe(false)

      // 7. Interactive ui_component interaction (`action !== 'dismiss'`) triggers running `turn_status`,
      //    while `dismiss` does NOT trigger `turn_status`.
      const compRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'ui_component',
            componentId: 'uic_dismiss_test',
            componentType: 'choice',
            title: '可选确认',
            interactive: true,
            props: {},
          },
        }),
      })
      expect(compRes.status).toBe(201)
      const dismissRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/components/uic_dismiss_test/interact`,
        {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'dismiss', idempotencyKey: 'idem_dismiss_1' }),
        },
      )
      expect(dismissRes.status).toBe(200)
      const afterDismiss = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(
        afterDismiss.events.some(
          (e) => e.payload.kind === 'turn_status' && e.payload.status === 'running' && e.payload.turnId.startsWith('turn:'),
        ),
      ).toBe(false)

      const comp2Res = await fetch(`${base}/api/bridge/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: brgHdr,
        body: JSON.stringify({
          payload: {
            kind: 'ui_component',
            componentId: 'uic_submit_test',
            componentType: 'choice',
            title: '请确认方向',
            interactive: true,
            props: {},
          },
        }),
      })
      expect(comp2Res.status).toBe(201)
      const submitRes = await fetch(
        `${base}/api/container/v1/projects/${project.id}/components/uic_submit_test/interact`,
        {
          method: 'POST',
          headers: { ...hdr, 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'submit', idempotencyKey: 'idem_submit_1' }),
        },
      )
      expect(submitRes.status).toBe(200)
      const { event: interactEvt } = (await submitRes.json()) as { event: ProjectEvent }
      const afterSubmit = (await (
        await fetch(`${base}/api/container/v1/projects/${project.id}?format=v2`, { headers: hdr })
      ).json()) as { events: ProjectEvent[] }
      expect(afterSubmit.events[afterSubmit.events.length - 1]!.payload).toMatchObject({
        kind: 'turn_status',
        turnId: `turn:${interactEvt.seq}`,
        status: 'running',
        label: '正在思考…',
        replyToSeq: interactEvt.seq,
      })
    },
  )
})
