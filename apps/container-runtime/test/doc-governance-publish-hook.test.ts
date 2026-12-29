import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

interface TestHarness {
  baseUrl: string
  bridgeToken: string
  cleanup: () => Promise<void>
}

const cleanups: Array<() => Promise<void>> = []

async function createHarness(): Promise<TestHarness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const port = socketServer.getServerConn().match(/:(\d+)$/)?.[1]
  if (!port) throw new Error('Unexpected PGLiteSocketServer port')
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-docci-pubhook-'))
  const bridgeToken = 'ar_brg_docci_pubhook_test'
  const config = loadRuntimeConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    BRIDGE_TOKEN: bridgeToken,
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    SSE_POLL_INTERVAL_MS: '60',
  })
  const pool = createDatabasePool(databaseUrl)
  await bootstrapSchema(pool)
  const storage = new SandboxStorage(storageDir)
  await storage.ensureWritable()
  const store = new ContainerStore({
    pool,
    storage,
    container: config.container,
    deliveryReleaseMode: config.deliveryReleaseMode,
    operatorSubjects: config.operatorSubjects,
  })
  const srv = createContainerRuntimeServer({ config, store, auth: new AuthService(config) })
  const baseUrl = await srv.start()

  const cleanup = async () => {
    await srv.stop({ maxDrainMs: 200 }).catch(() => {})
    await pool.end().catch(() => {})
    await socketServer.stop().catch(() => {})
    await pglite.close().catch(() => {})
    await rm(storageDir, { recursive: true, force: true }).catch(() => {})
  }
  cleanups.push(cleanup)
  return { baseUrl, bridgeToken, cleanup }
}

function bridgeHeaders(token: string): Record<string, string> {
  return {
    authorization: `Bearer ${token}`,
    'content-type': 'application/json',
    'x-agent-id': 'agent-pubhook-test',
  }
}

function customerHeaders(subject: string): Record<string, string> {
  return {
    'content-type': 'application/json',
    'x-subject': subject,
  }
}

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!()
  }
})

describe('Advisory Server-Side Doc-CI Auto-Refresh & Pre-Publish Gate on Deliverable Publish', () => {
  it('stays 0ms no-op when .docci.json is absent, refreshes lastCiRun & attaches docCiSummary when present, and blocks ONLY when prePublishGate=true && errorCount>0', async () => {
    const { baseUrl, bridgeToken } = await createHarness()
    const subject = 'cust_pubhook_1'

    // Create project
    const createRes = await fetch(`${baseUrl}/api/container/v1/projects`, {
      method: 'POST',
      headers: customerHeaders(subject),
      body: JSON.stringify({ title: '发布门禁与自动质检测试', workflowMode: 'direct' }),
    })
    expect(createRes.status).toBe(201)
    const { project } = (await createRes.json()) as { project: { id: string } }
    const projectId = project.id

    // Write flawed deliverable with TBD placeholder (NO .docci.json yet)
    const writeDraftRes = await fetch(
      `${baseUrl}/api/bridge/v1/projects/${projectId}/space/files`,
      {
        method: 'PUT',
        headers: bridgeHeaders(bridgeToken),
        body: JSON.stringify({
          area: 'deliverables',
          path: '主交付方案.md',
          filename: '主交付方案.md',
          content: '# 主交付方案\n\n项目工期：TBD\n总预算：500万元\n',
        }),
      },
    )
    expect(writeDraftRes.status).toBe(201)
    const { file: draftFile } = (await writeDraftRes.json()) as { file: { id: string } }

    // 1. Without .docci.json -> 0ms fast-path: publish succeeds 201, no docCiSummary, lastCiRun stays null
    const pubNoCfgRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`, {
      method: 'POST',
      headers: bridgeHeaders(bridgeToken),
      body: JSON.stringify({
        version: 'v1.0',
        title: '无配置发布',
        summary: '首次交付',
        files: [{ fileId: draftFile.id, role: 'primary' }],
      }),
    })
    expect(pubNoCfgRes.status).toBe(201)
    const pubNoCfg = (await pubNoCfgRes.json()) as Record<string, unknown>
    expect(pubNoCfg.docCiSummary).toBeUndefined()

    const govBefore = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
        headers: customerHeaders(subject),
      })
    ).json()) as { lastCiRun: unknown }
    expect(govBefore.lastCiRun).toBeNull()

    // 2. Configure advisory .docci.json (`prePublishGate: false`) -> publish succeeds 201, refreshes lastCiRun & attaches docCiSummary!
    const putAdvRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`,
      {
        method: 'PUT',
        headers: customerHeaders(subject),
        body: JSON.stringify({
          docCi: {
            version: 1,
            prePublishGate: false,
            rules: [
              { id: 'no-placeholder', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
            ],
          },
        }),
      },
    )
    expect(putAdvRes.status).toBe(200)

    const pubAdvRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`, {
      method: 'POST',
      headers: bridgeHeaders(bridgeToken),
      body: JSON.stringify({
        version: 'v1.1',
        title: '建议模式发布',
        summary: '含 TBD 占位符但非强制阻断',
        files: [{ fileId: draftFile.id, role: 'primary' }],
      }),
    })
    expect(pubAdvRes.status).toBe(201)
    const pubAdv = (await pubAdvRes.json()) as {
      docCiSummary?: {
        passed: boolean
        blocked: boolean
        prePublishGate: boolean
        errorCount: number
        filesChecked: string[]
      }
    }
    expect(pubAdv.docCiSummary).toMatchObject({
      passed: false,
      blocked: false,
      prePublishGate: false,
      errorCount: 1,
    })

    const govAfterAdv = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
        headers: customerHeaders(subject),
      })
    ).json()) as { lastCiRun: { errorCount: number; passed: boolean } | null }
    expect(govAfterAdv.lastCiRun).not.toBeNull()
    expect(govAfterAdv.lastCiRun?.errorCount).toBe(1)
    expect(govAfterAdv.lastCiRun?.passed).toBe(false)

    // 3. Enable strict prePublishGate: true -> publish BLOCKED with 422 doc_ci_gate_blocked!
    const putGateRes = await fetch(
      `${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`,
      {
        method: 'PUT',
        headers: customerHeaders(subject),
        body: JSON.stringify({
          docCi: {
            version: 1,
            prePublishGate: true,
            rules: [
              { id: 'no-placeholder', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
            ],
          },
        }),
      },
    )
    expect(putGateRes.status).toBe(200)

    const pubBlockedRes = await fetch(
      `${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`,
      {
        method: 'POST',
        headers: bridgeHeaders(bridgeToken),
        body: JSON.stringify({
          version: 'v1.2',
          title: '严格门禁阻断测试',
          summary: '应被 422 拦下',
          files: [{ fileId: draftFile.id, role: 'primary' }],
        }),
      },
    )
    expect(pubBlockedRes.status).toBe(422)
    const blockedBody = (await pubBlockedRes.json()) as {
      error: { code: string; details?: { docCiSummary?: { blocked: boolean; errorCount: number }; findings?: unknown[] } }
    }
    expect(blockedBody.error.code).toBe('doc_ci_gate_blocked')
    expect(blockedBody.error.details?.docCiSummary).toMatchObject({ blocked: true, errorCount: 1 })
    expect((blockedBody.error.details?.findings ?? []).length).toBeGreaterThanOrEqual(1)

    // 4. Audited bypassCiReason overrides strict gate cleanly
    const pubBypassRes = await fetch(
      `${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`,
      {
        method: 'POST',
        headers: bridgeHeaders(bridgeToken),
        body: JSON.stringify({
          version: 'v1.2-draft',
          title: '审校草稿带豁免发布',
          summary: '客户确认先看初版',
          files: [{ fileId: draftFile.id, role: 'primary' }],
          bypassCiReason: '客户确认先行审阅初版骨架',
          idempotencyKey: 'idem_pub_bypass_1',
        }),
      },
    )
    expect(pubBypassRes.status).toBe(201)
    const pubBypass = (await pubBypassRes.json()) as {
      docCiSummary?: { bypassed: boolean; bypassReason?: string; blocked: boolean }
    }
    expect(pubBypass.docCiSummary).toMatchObject({
      bypassed: true,
      blocked: false,
      bypassReason: '客户确认先行审阅初版骨架',
    })

    // Idempotency replay succeeds cleanly without re-blocking
    const replayRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`, {
      method: 'POST',
      headers: bridgeHeaders(bridgeToken),
      body: JSON.stringify({
        version: 'v1.2-draft',
        title: '审校草稿带豁免发布',
        summary: '客户确认先看初版',
        files: [{ fileId: draftFile.id, role: 'primary' }],
        idempotencyKey: 'idem_pub_bypass_1',
      }),
    })
    expect(replayRes.status).toBe(201)

    // 5. Fix deliverable via PUT /space/files -> advisory write auto-refreshes lastCiRun to passed=true, then strict publish succeeds 201!
    const writeCleanRes = await fetch(
      `${baseUrl}/api/bridge/v1/projects/${projectId}/space/files`,
      {
        method: 'PUT',
        headers: bridgeHeaders(bridgeToken),
        body: JSON.stringify({
          area: 'deliverables',
          path: '主交付方案.md',
          filename: '主交付方案.md',
          content: '# 主交付方案\n\n项目工期：12周\n总预算：500万元\n',
        }),
      },
    )
    expect(writeCleanRes.status).toBe(200)

    const govAfterCleanWrite = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
        headers: customerHeaders(subject),
      })
    ).json()) as { lastCiRun: { errorCount: number; passed: boolean } | null }
    expect(govAfterCleanWrite.lastCiRun).toMatchObject({ passed: true, errorCount: 0 })

    const pubCleanRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/deliverables`, {
      method: 'POST',
      headers: bridgeHeaders(bridgeToken),
      body: JSON.stringify({
        version: 'v2.0',
        title: '正式定稿发布',
        summary: '全部质检通过',
        files: [{ fileId: draftFile.id, role: 'primary' }],
      }),
    })
    expect(pubCleanRes.status).toBe(201)
    const pubClean = (await pubCleanRes.json()) as {
      docCiSummary?: { passed: boolean; blocked: boolean; errorCount: number; prePublishGate: boolean }
    }
    expect(pubClean.docCiSummary).toMatchObject({
      passed: true,
      blocked: false,
      prePublishGate: true,
      errorCount: 0,
    })
    // 7. POST /sandbox/files (area=deliverables) direct upload also refreshes advisory lastCiRun
    const uploadRes = await fetch(`${baseUrl}/api/bridge/v1/projects/${projectId}/sandbox/files`, {
      method: 'POST',
      headers: {
        ...bridgeHeaders(bridgeToken),
        'Content-Type': 'text/markdown; charset=utf-8',
        'X-Sandbox-Area': 'deliverables',
        'X-Sandbox-Path': encodeURIComponent('主交付方案.md'),
        'X-Sandbox-Filename': encodeURIComponent('主交付方案.md'),
        'X-Sandbox-Mime-Type': 'text/markdown',
      },
      body: '# 主交付方案\n\n项目工期：12周\n总预算：500万元\n\nTODO: 待补充风险说明\n',
    })
    expect([200, 201]).toContain(uploadRes.status)
    const govAfterUpload = (await (
      await fetch(`${baseUrl}/api/container/v1/projects/${projectId}/doc-governance`, {
        headers: customerHeaders(subject),
      })
    ).json()) as { lastCiRun: { passed: boolean; errorCount: number } | null }
    expect(govAfterUpload.lastCiRun).not.toBeNull()
    expect(govAfterUpload.lastCiRun?.passed).toBe(false)
    expect(govAfterUpload.lastCiRun?.errorCount).toBeGreaterThanOrEqual(1)
  }, 30_000)
})
