// Integration tests for Recipe Work Modes Phase 1 (#1674):
// - Exposes recipe workModes & defaultWorkModeId on /me, /catalog, and /api/bridge/v1/catalog
// - Persists activeWorkMode on project creation (default + explicit + 400 validation)
// - Supports mid-chat switching via PATCH /api/container/v1/projects/:id/work-mode (and /api/projects alias),
//   emitting system mode_switched milestone events, idempotency, ownership checks, and legacy NULL fallback.
import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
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

async function bootRecipeRuntime(recipeId: 'bid-delivery-v1' | 'miniprogram-devops-v1') {
  const databaseUrl = await createTestDbUrl()
  const storageDir = await mkdtemp(path.join(os.tmpdir(), `ar-wm-${recipeId}-`))
  cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
  const rt = await startContainerRuntime({
    HOST: '127.0.0.1',
    PORT: '0',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    CONTAINER_RECIPE: recipeId,
    AUTH_MODE: 'dev_header',
    BRIDGE_TOKEN: 'ar_brg_work_modes_tok',
    SSE_POLL_INTERVAL_MS: '60000',
  })
  cleanups.push(() => rt.close())
  return rt
}

describe('Recipe Work Modes Manifest, Project Persistence & Mid-Chat Switch API (#1674)', () => {
  it('exposes bid-delivery-v1 workModes, creates projects with default/explicit mode, switches mid-chat & enforces validation', async () => {
    const rt = await bootRecipeRuntime('bid-delivery-v1')

    // 1. /me, /catalog, and /api/bridge/v1/catalog all expose the 4 bid-delivery-v1 modes
    const meJson = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'alice' } })
    ).json()) as {
      recipeId: string
      defaultWorkModeId: string | null
      workModes: Array<{ id: string; title: string; skillName: string; costTier: string }>
    }
    expect(meJson.recipeId).toBe('bid-delivery-v1')
    expect(meJson.defaultWorkModeId).toBe('skeleton-blueprint')
    expect(meJson.workModes.map((m) => m.id)).toEqual([
      'skeleton-blueprint',
      'multi-draft-batch',
      'red-blue-review',
      'swarm-delivery',
    ])

    const bridgeCat = (await (
      await fetch(`${rt.baseUrl}/api/bridge/v1/catalog`, {
        headers: { Authorization: 'Bearer ar_brg_work_modes_tok' },
      })
    ).json()) as { container: { id: string; workModes?: Array<{ id: string }> } }
    expect(bridgeCat.container.id).toBe('bid-delivery-v1')
    expect(bridgeCat.container.workModes?.map((m) => m.id)).toEqual([
      'skeleton-blueprint',
      'multi-draft-batch',
      'red-blue-review',
      'swarm-delivery',
    ])

    // 2. POST /api/container/v1/projects without workModeId defaults to skeleton-blueprint
    const createDefaultRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: '默认模式标书项目' }),
    })
    expect(createDefaultRes.status).toBe(201)
    const defaultProj = ((await createDefaultRes.json()) as { project: { id: string; activeWorkMode: string } }).project
    expect(defaultProj.activeWorkMode).toBe('skeleton-blueprint')

    // 3. POST with explicit valid workModeId persists swarm-delivery
    const createExplicitRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: '蜂群模式标书项目', workModeId: 'swarm-delivery' }),
    })
    expect(createExplicitRes.status).toBe(201)
    const explicitProj = ((await createExplicitRes.json()) as { project: { id: string; activeWorkMode: string } }).project
    expect(explicitProj.activeWorkMode).toBe('swarm-delivery')

    // 4. POST with cross-recipe or unknown workModeId fails closed 400 invalid_work_mode
    const badCreateRes = await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ title: '非法模式', workModeId: 'readonly-ops-diagnose' }),
    })
    expect(badCreateRes.status).toBe(400)
    const badCreateJson = (await badCreateRes.json()) as { error: { code: string } }
    expect(badCreateJson.error.code).toBe('invalid_work_mode')

    // 5. PATCH /api/container/v1/projects/:id/work-mode switches mid-chat, emits milestone event & broadcasts live SSE
    const liveSseEvents: Array<{ seq: number; payload: { kind: string; stageId?: string } }> = []
    const onLiveEvent = (evt: { seq: number; payload: { kind: string; stageId?: string } }) => liveSseEvents.push(evt)
    rt.store.eventsBus.on(`project:${defaultProj.id}`, onLiveEvent)
    const patchRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${defaultProj.id}/work-mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ workModeId: 'red-blue-review' }),
    })
    expect(patchRes.status).toBe(200)
    const patchJson = (await patchRes.json()) as {
      project: { id: string; activeWorkMode: string; lastEventSeq: number }
      activeWorkMode: string
      workMode: { id: string; title: string; skillName: string }
      changed: boolean
      event: { seq: number; actor: { role: string; id: string }; payload: { kind: string; stageId: string; meta?: Record<string, unknown> } } | null
    }
    expect(patchJson.changed).toBe(true)
    expect(patchJson.activeWorkMode).toBe('red-blue-review')
    expect(patchJson.project.activeWorkMode).toBe('red-blue-review')
    expect(patchJson.workMode.skillName).toBe('red-blue-review')
    expect(patchJson.event?.actor).toEqual({ role: 'system', id: 'work-mode' })
    expect(patchJson.event?.payload.kind).toBe('milestone')
    expect(patchJson.event?.payload.stageId).toBe('work_mode.switched')
    expect(patchJson.event?.payload.meta).toMatchObject({
      eventType: 'mode_switched',
      workModeId: 'red-blue-review',
      previousWorkModeId: 'skeleton-blueprint',
      skillName: 'red-blue-review',
      costTier: 'intensive',
      policyHint: 'default',
    })
    rt.store.eventsBus.off(`project:${defaultProj.id}`, onLiveEvent)
    expect(patchJson.project.lastEventSeq).toBe(patchJson.event?.seq)
    expect(liveSseEvents).toHaveLength(1)
    expect(liveSseEvents[0]?.seq).toBe(patchJson.event?.seq)
    expect(liveSseEvents[0]?.payload.stageId).toBe('work_mode.switched')

    // 6. Idempotent re-PATCH to same mode does NOT duplicate timeline events (also verifies /api/projects alias!)
    const noopRes = await fetch(`${rt.baseUrl}/api/projects/${defaultProj.id}/work-mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ workModeId: 'red-blue-review' }),
    })
    expect(noopRes.status).toBe(200)
    const noopJson = (await noopRes.json()) as { changed: boolean; event: unknown; activeWorkMode: string }
    expect(noopJson.changed).toBe(false)
    expect(noopJson.event).toBeNull()
    expect(noopJson.activeWorkMode).toBe('red-blue-review')

    // 7. Cross-user PATCH fails closed 403; invalid workModeId fails closed 400
    const forbiddenRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${defaultProj.id}/work-mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'mallory' },
      body: JSON.stringify({ workModeId: 'swarm-delivery' }),
    })
    expect(forbiddenRes.status).toBe(403)

    const invalidPatchRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${defaultProj.id}/work-mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ workModeId: 'nonexistent-mode' }),
    })
    expect(invalidPatchRes.status).toBe(400)

    // 8. Legacy NULL active_work_mode row gracefully falls back to defaultWorkModeId on GET /projects/:id
    await rt.store.pool.query(`UPDATE projects SET active_work_mode = NULL WHERE id = $1`, [explicitProj.id])
    const detailJson = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects/${explicitProj.id}`, {
        headers: { 'X-Subject': 'alice' },
      })
    ).json()) as { project: { activeWorkMode: string }; activeWorkMode: string }
    expect(detailJson.project.activeWorkMode).toBe('skeleton-blueprint')
    expect(detailJson.activeWorkMode).toBe('skeleton-blueprint')

    // 8b. Legacy NULL row PATCHed to its effective default mode is idempotent (silent backfill, 0 spurious milestone events!)
    const legacyIdemRes = await fetch(`${rt.baseUrl}/api/container/v1/projects/${explicitProj.id}/work-mode`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'alice' },
      body: JSON.stringify({ workModeId: 'skeleton-blueprint' }),
    })
    expect(legacyIdemRes.status).toBe(200)
    const legacyIdemJson = (await legacyIdemRes.json()) as { changed: boolean; event: unknown; activeWorkMode: string }
    expect(legacyIdemJson.changed).toBe(false)
    expect(legacyIdemJson.event).toBeNull()
    expect(legacyIdemJson.activeWorkMode).toBe('skeleton-blueprint')
  })

  it('exposes miniprogram-devops-v1 workModes including readonly_first policyHint on readonly-ops-diagnose', async () => {
    const rt = await bootRecipeRuntime('miniprogram-devops-v1')

    const meJson = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/me`, { headers: { 'X-Subject': 'bob' } })
    ).json()) as {
      recipeId: string
      defaultWorkModeId: string | null
      workModes: Array<{ id: string; policyHint?: string }>
    }
    expect(meJson.recipeId).toBe('miniprogram-devops-v1')
    expect(meJson.defaultWorkModeId).toBe('align-iterate')
    expect(meJson.workModes.map((m) => m.id)).toEqual([
      'align-iterate',
      'multi-prototype-race',
      'red-blue-release-audit',
      'readonly-ops-diagnose',
    ])
    expect(meJson.workModes.find((m) => m.id === 'readonly-ops-diagnose')?.policyHint).toBe('readonly_first')

    const created = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
        body: JSON.stringify({ title: '服务器只读排查' }),
      })
    ).json()) as { project: { id: string; activeWorkMode: string } }
    expect(created.project.activeWorkMode).toBe('align-iterate')

    const switched = (await (
      await fetch(`${rt.baseUrl}/api/container/v1/projects/${created.project.id}/work-mode`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'bob' },
        body: JSON.stringify({ workModeId: 'readonly-ops-diagnose' }),
      })
    ).json()) as {
      activeWorkMode: string
      workMode: { id: string; policyHint?: string }
      event: { payload: { meta?: { policyHint?: string; skillName?: string } } }
    }
    expect(switched.activeWorkMode).toBe('readonly-ops-diagnose')
    expect(switched.workMode.policyHint).toBe('readonly_first')
    expect(switched.event.payload.meta?.policyHint).toBe('readonly_first')
    expect(switched.event.payload.meta?.skillName).toBe('readonly-ops-diagnose')
  })
})
