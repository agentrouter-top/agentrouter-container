import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  ContainerDefinitionSchema,
  validateContainerManifest,
} from '@agentrouter-top/container-protocol'
import * as builtInRecipes from '@agentrouter-top/container-protocol/recipes'
import { loadAgentProfile } from '../server/config/agent-profile.ts'
import { loadContainerDefinition } from '../server/config/recipe-loader.ts'
import { startContainerRuntime } from '../server/index.ts'
import {
  buildMiniprogramDevopsStarterFiles,
  MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD,
  MINIPROGRAM_DEVOPS_STARTER_DATASET,
  prepareMiniprogramStarterFiles,
} from '../server/recipes/miniprogram-devops.ts'
import type { SandboxStorage } from '../server/storage.ts'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RECIPES_DIR = path.resolve(__dirname, '..', 'server', 'recipes', 'miniprogram-devops')

const REQUIRED_EXTS = [
  '.html', '.css', '.wxml', '.wxss', '.js', '.ts', '.vue', '.tsx',
  '.json', '.md', '.png', '.jpg', '.svg', '.yml', '.yaml', '.sh', '.conf', '.log',
]

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function createTestDatabase() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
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

describe('小工坊 (miniprogram-devops-v1) Multi-Target Recipe, Profile, Starter Workspace & PGlite Runtime', () => {
  it('1. registers valid 小工坊 ContainerDefinition preserving miniprogram-devops-v1 compatibility & multi-target extensions', () => {
    expect(builtInRecipes.MINIPROGRAM_DEVOPS_RECIPE_V1).toBeTruthy()
    const parsed = ContainerDefinitionSchema.parse(builtInRecipes.MINIPROGRAM_DEVOPS_RECIPE_V1)
    const validation = validateContainerManifest(parsed)
    expect(validation.valid).toBe(true)

    const loaded = loadContainerDefinition({ CONTAINER_RECIPE: 'miniprogram-devops-v1' })
    expect(loaded.id).toBe('miniprogram-devops-v1')
    expect(loaded.name).toBe('小工坊 · 应用研发与运维工作台')
    expect(loaded.branding?.title).toBe('小工坊 · 应用研发与运维工作台')
    expect(loaded.branding?.subtitle).toBe('网页 · 小程序 · 小游戏 AI 协同研发 · 多端实时预览 · 审批放行服务器运维')
    expect(loaded.canvasPluginId).toBe('ops-canvas')
    expect(loaded.canvasPolicy?.storefrontEnabled).toBe(false)
    expect(loaded.gatePolicy?.delegationLevel).toBe('approval_always')
    expect(loaded.gatePolicy?.requireHumanApproval).toBe(true)
    expect(loaded.gatePolicy?.zeroSecretIsolation).toBe(true)
    expect(loaded.metadata?.recipeFamily).toBe('miniprogram_devops')
    expect(loaded.metadata?.brandName).toBe('小工坊')
    expect(loaded.eventCatalog?.acceptedPatterns).toContain('user.feedback')
    expect(loaded.agentProfile?.specialists).toHaveLength(4)
    expect(
      loaded.agentProfile?.specialists?.find((s) => s.id === 'release_safety_reviewer')?.canChallenge,
    ).toBe(true)

    for (const ext of REQUIRED_EXTS) {
      expect(loaded.spacePolicy?.allowedFileExtensions, `spacePolicy missing ${ext}`).toContain(ext)
      expect(loaded.bridgePolicy?.allowedFileExtensions, `bridgePolicy missing ${ext}`).toContain(ext)
    }

    const profile = loadAgentProfile({}, loaded, 'local_bridge')
    expect(profile.instructionsMarkdown).toBe(MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD)
    for (const token of [
      '小工坊',
      '网页/H5',
      '微信小程序',
      '微信小游戏',
      '后端/API',
      'webPreviews',
      'miniGame',
      'projectType',
      'container_mp_preview',
      'container_mp_upload',
      'container_ops_inspect',
      'container_ops_execute',
      'container_report_feedback',
      'user.feedback',
      'deliverables/ops-decision.json',
    ]) {
      expect(profile.instructionsMarkdown, `SKILL.md missing ${token}`).toContain(token)
    }
  })

  it('2. starter workspace files are multi-target 小工坊 ready, zero-secret, and roll back stored blobs on failure', async () => {
    const built = buildMiniprogramDevopsStarterFiles()
    expect(built.files.map((f) => `${f.area}/${f.relativePath}`)).toEqual([
      'working/README.md',
      'working/ops/targets.example.json',
      'working/ops/runbook.md',
      'working/miniprogram/app.json',
      'working/miniprogram/project.config.json',
      'deliverables/ops-decision.json',
    ])

    const secretPatterns = [
      /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
      /\bsk-[A-Za-z0-9]{16,}\b/,
      /\bart_[A-Za-z0-9]{16,}\b/,
      /password\s*[:=]\s*["'][^"'\s]{4,}/i,
    ]
    for (const file of built.files) {
      for (const re of secretPatterns) {
        expect(file.content, `${file.relativePath} must contain zero secrets`).not.toMatch(re)
      }
      if (file.relativePath.endsWith('.json')) {
        const json = JSON.parse(file.content) as Record<string, unknown>
        expect(json && typeof json === 'object').toBe(true)
      }
    }

    const readme = built.files.find((f) => f.relativePath === 'README.md')!.content
    const runbook = built.files.find((f) => f.relativePath === 'ops/runbook.md')!.content
    for (const doc of [readme, runbook]) {
      expect(doc).toContain('小工坊')
      expect(doc).toContain('网页/H5')
      expect(doc).toContain('微信小游戏')
      expect(doc).toContain('user.feedback')
    }
    expect(built.openingMessage).toContain('小工坊')
    expect(built.openingMessage).toContain('微信小游戏')

    const opsDecision = JSON.parse(
      built.files.find((f) => f.isPrimaryArtifact)!.content,
    ) as Record<string, unknown>
    expect(opsDecision.recipeFamily).toBe('miniprogram_devops')
    expect(Array.isArray(opsDecision.webPreviews)).toBe(true)
    expect(opsDecision.previewQr).toBeNull()
    expect(Array.isArray(opsDecision.serverHealth)).toBe(true)
    expect(Array.isArray(opsDecision.deployReceipts)).toBe(true)

    // Rollback blob cleanup when storage fails mid-batch
    const written: string[] = []
    const deleted: string[] = []
    const failingStorage = {
      writeProjectFile: vi.fn(async (opts: { relativePath: string }) => {
        if (written.length === 3) throw new Error('simulated_storage_full')
        const rel = `blobs/${written.length}_${opts.relativePath}`
        written.push(rel)
        return { bytes: 64, sha256: 'c'.repeat(64), storageRelPath: rel }
      }),
      deleteStoredFile: vi.fn(async (rel: string) => { deleted.push(rel) }),
    } as unknown as SandboxStorage

    await expect(prepareMiniprogramStarterFiles(failingStorage, 'sub_mp', 'prj_fail')).rejects.toThrow(
      'simulated_storage_full',
    )
    expect(written).toHaveLength(3)
    expect(deleted).toEqual(written)
  })

  it(
    '3. seeds starter workspace automatically on PGlite project creation and honors skipStarter: true',
    { timeout: 35_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-mp-devops-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const bridgeToken = 'test-mp-bridge-token'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'miniprogram-devops-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const profRes = await fetch(`${runtime.baseUrl}/api/bridge/v1/agent-profile`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      })
      expect(profRes.status).toBe(200)
      const prof = (await profRes.json()) as { instructionsMarkdown?: string; specialists?: unknown[] }
      expect(prof.instructionsMarkdown).toBe(MINIPROGRAM_DEVOPS_AGENT_INSTRUCTIONS_MD)
      expect(prof.specialists).toHaveLength(4)

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'studio_owner_1' },
        body: JSON.stringify({ title: '文旅官网与互动小游戏工程', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const created = (await createRes.json()) as {
        project: { id: string }
        starterFile: { filename: string; area: string } | null
        openingEvent: { actor: { id: string }; payload: { body: string } } | null
      }
      expect(created.starterFile?.filename).toBe(MINIPROGRAM_DEVOPS_STARTER_DATASET.primaryFilename)
      expect(created.starterFile?.area).toBe('deliverables')
      expect(created.openingEvent?.actor.id).toBe('mp_architect')
      expect(created.openingEvent?.payload.body).toContain('小工坊')

      const detailRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${created.project.id}`, {
        headers: { 'X-Subject': 'studio_owner_1' },
      })
      const detail = (await detailRes.json()) as { files: Array<{ area: string; path: string }> }
      expect(detail.files.map((f) => `${f.area}/${f.path}`).sort()).toEqual([
        'deliverables/ops-decision.json',
        'working/README.md',
        'working/miniprogram/app.json',
        'working/miniprogram/project.config.json',
        'working/ops/runbook.md',
        'working/ops/targets.example.json',
      ])

      const skipRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'studio_owner_1' },
        body: JSON.stringify({
          title: '空白多端工程',
          workflowMode: 'direct',
          intakeData: { skipStarter: true },
        }),
      })
      expect(skipRes.status).toBe(201)
      const skipped = (await skipRes.json()) as {
        project: { id: string }
        starterFile?: unknown
        openingEvent?: unknown
      }
      expect(skipped.starterFile ?? null).toBeNull()
      expect(skipped.openingEvent ?? null).toBeNull()
      const skippedDetailRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${skipped.project.id}`, {
        headers: { 'X-Subject': 'studio_owner_1' },
      })
      expect(skippedDetailRes.status).toBe(200)
      const skippedDetail = (await skippedDetailRes.json()) as { files: unknown[] }
      expect(skippedDetail.files).toEqual([])
    },
  )

  it('4. modularity gate: all miniprogram-devops modules <320L with 0 circular imports', async () => {
    const tsFiles = (await readdir(RECIPES_DIR)).filter((f) => f.endsWith('.ts')).sort()
    const graph = new Map<string, string[]>()
    for (const file of tsFiles) {
      const src = await readFile(path.join(RECIPES_DIR, file), 'utf8')
      expect(src.split('\n').length, `${file} must be <320L`).toBeLessThan(320)
      graph.set(file, [...src.matchAll(/from\s+['"]\.\/([^'"]+\.ts)['"]/g)].map((m) => m[1]!))
    }
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const dfs = (node: string) => {
      if (visited.has(node)) return
      expect(visiting.has(node), `Import cycle at ${node}`).toBe(false)
      visiting.add(node)
      for (const dep of graph.get(node) ?? []) dfs(dep)
      visiting.delete(node)
      visited.add(node)
    }
    for (const file of tsFiles) dfs(file)
  })
})
