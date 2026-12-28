import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import {
  AgentBridgeClient,
  AgentWatchDaemon,
  BRIDGE_MCP_TOOL_COUNT,
  HeartbeatManager,
  createBridgeTools,
  getProjectSandboxDir,
  isActionableIntakeEvent,
} from '@agentrouter-top/agent-bridge'
import {
  buildBusinessSyncSnapshot,
  computeFifoLotBalances,
  StoreBusinessSyncReporter,
} from '../server/business-sync.ts'
import { startContainerRuntime } from '../server/index.ts'
import { epaySign } from '../server/payment.ts'
import { backfillTelemetryOutbox, flushTelemetryOutbox } from '../server/telemetry.ts'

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

async function startMockStoreControlPlane() {
  const telemetryReqs: Array<{ url: string; auth: string; body: Record<string, unknown> }> = []
  const businessSyncReqs: Array<{ url: string; auth: string; body: Record<string, unknown> }> = []

  const server = createServer((req, res) => {
    const chunks: Buffer[] = []
    req.on('data', (c) => chunks.push(typeof c === 'string' ? Buffer.from(c) : c))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {}
      const auth = String(req.headers.authorization ?? '')
      const url = req.url ?? ''
      if (url.endsWith('/telemetry')) {
        telemetryReqs.push({ url, auth, body })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            accepted: Array.isArray(body.events) ? body.events.length : 0,
            deduplicated: 0,
          }),
        )
        return
      }
      if (url.endsWith('/business-sync')) {
        businessSyncReqs.push({ url, auth, body })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify({
            projectId: 'pj-doc-studio-bid-dev',
            appId: body.appId ?? 'ad-5sg5vnk2pl',
            syncMode: body.syncMode ?? 'incremental',
            manifestUpdated: Boolean(body.manifest),
            customers: { upserted: Array.isArray(body.customers) ? body.customers.length : 0, skippedStale: 0 },
            plans: { upserted: Array.isArray(body.plans) ? body.plans.length : 0, skippedStale: 0 },
            members: { upserted: Array.isArray(body.members) ? body.members.length : 0, skippedStale: 0 },
            financialEntries: {
              accepted: Array.isArray(body.financialEntries) ? body.financialEntries.length : 0,
              deduplicated: 0,
            },
            dailyActivity: { upserted: Array.isArray(body.dailyActivity) ? body.dailyActivity.length : 0 },
            eventsEmitted: 0,
            syncHealth: {
              status: 'healthy',
              hasBusinessData: true,
              lastSyncAt: new Date().toISOString(),
              lastTelemetryAt: new Date().toISOString(),
              staleMinutes: 0,
              sourceSeq: body.sourceSeq ?? 1,
              sourceEpoch: body.sourceEpoch ?? 'ad-5sg5vnk2pl:v1',
              checksum: body.checksum ?? null,
              pendingOutboxCount: body.pendingOutboxCount ?? 0,
              warnings: [],
            },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    telemetryReqs,
    businessSyncReqs,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Flagship 4-Part Convergence: Cloud-First MCP, Staged CLI, Access Gate + 3-Tier Breakers, Business-Sync', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!()
    }
  })

  it(
    'Part 1 & Part 2: Cloud-First MCP tools (list/read/write/patch/fetch_local + cloud fileId publish), zero local sync, disposable temp cleanup, and decoupled staged annotations/files',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-conv-p12-'))
      const workDir = await mkdtemp(path.join(os.tmpdir(), 'ar-conv-work-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      cleanups.push(() => rm(workDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_conv_p12',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // Create starter-template project
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_cloud_1' },
        body: JSON.stringify({
          title: 'Cloud-First CLI 测试项目',
          workflowMode: 'direct',
          starterTemplate: {
            templateId: 'tpl-cloud',
            templateTitle: '云端范本',
            filename: '技术方案.md',
            contentMarkdown: '# 技术方案\n\n## 第1章 背景\n项目名称：[待替换：项目名]\n\n## 第2章 SLA\n响应时间：30分钟\n',
            openingMessage: '范本已就绪，可直接标注或上传资料。',
            versionLabel: 'v0.1',
          },
        }),
      })
      expect(createRes.status).toBe(201)
      const { project, starterFile } = (await createRes.json()) as {
        project: { id: string }
        starterFile: { id: string; sha256: string }
      }

      // Upload a text file AND a binary file silently (staged!)
      const upTxt = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': 'cust_cloud_1',
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('specs/需求要点.md'),
          'X-Sandbox-Filename': encodeURIComponent('需求要点.md'),
          'X-Sandbox-Mime-Type': 'text/markdown; charset=utf-8',
        },
        body: Buffer.from('第1行：预算 500 万\n第2行：SLA 要求 15 分钟响应\n第3行：驻场 10 人\n', 'utf8'),
      })
      expect(upTxt.status).toBe(201)
      const { file: txtFile } = (await upTxt.json()) as { file: { id: string } }

      const upBin = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/files`, {
        method: 'POST',
        headers: {
          'X-Subject': 'cust_cloud_1',
          'Content-Type': 'application/octet-stream',
          'X-Sandbox-Path': encodeURIComponent('scans/合同扫描件.pdf'),
          'X-Sandbox-Filename': encodeURIComponent('合同扫描件.pdf'),
          'X-Sandbox-Mime-Type': 'application/pdf',
        },
        body: Buffer.from('%PDF-1.4\n%binary-sample\n', 'utf8'),
      })
      expect(upBin.status).toBe(201)
      const { file: binFile } = (await upBin.json()) as { file: { id: string } }

      // Create an inline annotation silently -> MUST NOT wake watch daemon!
      const annRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/annotations`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_cloud_1' },
          body: JSON.stringify({
            anchor: {
              targetKind: 'file',
              targetId: starterFile.id,
              locator: { kind: 'text_quote', exact: '响应时间：30分钟', sectionTitle: '第2章 SLA' },
            },
            presetId: 'rewrite',
            comment: '改为 15 分钟',
          }),
        },
      )
      expect(annRes.status).toBe(201)
      const { annotation, event: annEvent } = (await annRes.json()) as {
        annotation: { id: string }
        event: Parameters<typeof isActionableIntakeEvent>[0]
      }
      expect(isActionableIntakeEvent(annEvent)).toBe(false)

      // Exercise direct Cloud-First MCP tools via createBridgeTools
      const client = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_conv_p12',
        agentId: 'cloud-mcp-agent',
      })
      const heartbeats = new HeartbeatManager(client)
      const tools = createBridgeTools({ client, heartbeats, workDir })
      expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
      expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(59)
      const byName = new Map(tools.map((t) => [t.name, t]))

      // 1. container_space_list
      const listed = (await byName.get('container_space_list')!.execute({
        projectId: project.id,
      })) as { projectFiles: Array<{ fileId: string; folder: string; filename: string }>; totalCount: number }
      expect(listed.totalCount).toBe(3)
      expect(listed.projectFiles.map((f) => f.filename).sort()).toEqual([
        '合同扫描件.pdf',
        '技术方案.md',
        '需求要点.md',
      ])
      expect(listed.projectFiles.find((f) => f.fileId === txtFile.id)?.folder).toBe('specs')

      // 2. container_space_read with line range (zero local sync!)
      const readSlice = (await byName.get('container_space_read')!.execute({
        projectId: project.id,
        fileId: txtFile.id,
        startLine: 2,
        endLine: 2,
      })) as { content: string; totalLines: number; truncated: boolean }
      expect(readSlice.content).toBe('第2行：SLA 要求 15 分钟响应')
      expect(readSlice.totalLines).toBe(4) // trailing newline
      expect(readSlice.truncated).toBe(true)

      // Binary file rejected cleanly on container_space_read
      await expect(
        byName.get('container_space_read')!.execute({ projectId: project.id, fileId: binFile.id }),
      ).rejects.toThrow(/binary_file_use_fetch_local/)

      // 3. container_space_patch with optimistic expectedSha256 & copy-on-write fork from immutable deliverable
      await expect(
        byName.get('container_space_patch')!.execute({
          projectId: project.id,
          fileId: starterFile.id,
          expectedSha256: '0'.repeat(64),
          edits: [{ target: '响应时间：30分钟', replacement: '响应时间：15分钟' }],
        }),
      ).rejects.toThrow(/409|conflict/)

      const patched = (await byName.get('container_space_patch')!.execute({
        projectId: project.id,
        fileId: starterFile.id,
        expectedSha256: starterFile.sha256,
        edits: [
          { target: '[待替换：项目名]', replacement: '星河智慧园区一期' },
          { target: '响应时间：30分钟', replacement: '响应时间：15分钟' },
        ],
        summary: '按批注更新项目名称与 SLA 响应时间',
      })) as {
        file: { id: string; area: string; sha256: string }
        forkedFromArea: string | null
        appliedEdits: number
        event: { payload: { kind: string; fileId: string } } | null
      }
      expect(patched.forkedFromArea).toBe('deliverables')
      expect(patched.file.area).toBe('working')
      expect(patched.appliedEdits).toBe(2)
      expect(patched.event?.payload.kind).toBe('file_updated')

      // 4. container_space_write directly to deliverables/ + publish by cloud fileId (zero host disk files!)
      const writtenDeliv = (await byName.get('container_space_write')!.execute({
        projectId: project.id,
        area: 'deliverables',
        path: 'v1.0/技术方案.md',
        version: 'v1.0',
        content: '# 技术方案\n\n## 第1章 背景\n项目名称：星河智慧园区一期\n\n## 第2章 SLA\n响应时间：15分钟\n',
        summary: '生成 v1.0 正式交付稿',
      })) as { file: { id: string }; created: boolean }
      expect(writtenDeliv.created).toBe(true)

      const published = (await byName.get('container_publish_deliverables')!.execute({
        projectId: project.id,
        version: 'v1.0',
        title: '技术方案 v1.0',
        summary: '已根据云端资料与批注完成更新',
        files: [{ fileId: writtenDeliv.file.id, role: 'primary' }],
      })) as { deliverables: Array<{ fileId: string }> }
      expect(published.deliverables[0]?.fileId).toBe(writtenDeliv.file.id)

      // 5. Watch daemon in default Cloud-First mode:
      //    - Poll 1 after raw annotation + silent upload -> 0 AI turns!
      let capturedTurnTempDir: string | undefined
      let fetchedBinaryLocalPath = ''
      let capturedPrompt = ''
      const daemon = new AgentWatchDaemon({
        config: {
          url: runtime.baseUrl,
          token: 'brg_conv_p12',
          agentId: 'watch-cloud-test',
          workDir,
          runner: 'agy',
          mode: 'dual',
          workspaceMode: 'cloud_mcp',
          pollIntervalMs: 500,
          leaseTtlSeconds: 120,
          once: false,
          maxConcurrentRuns: 2,
          runTimeoutMs: 15_000,
          agySkipPermissions: true,
          agyNoServer: false,
          useSse: false,
          smartStartupSeed: true,
        },
        logToStdout: false,
        runnerExecutor: async (req) => {
          capturedTurnTempDir = req.turnTempDir
          capturedPrompt = req.promptText
          // Fetch binary inside turn into AR_TURN_TEMP_DIR and verify it exists mid-turn
          const prevEnv = process.env.AR_TURN_TEMP_DIR
          process.env.AR_TURN_TEMP_DIR = req.turnTempDir
          try {
            const fetched = (await byName.get('container_space_fetch_local')!.execute({
              projectId: project.id,
              fileId: binFile.id,
            })) as { localPath: string }
            fetchedBinaryLocalPath = fetched.localPath
            const binData = await readFile(fetched.localPath, 'utf8')
            expect(binData).toContain('%PDF-1.4')
          } finally {
            if (prevEnv === undefined) delete process.env.AR_TURN_TEMP_DIR
            else process.env.AR_TURN_TEMP_DIR = prevEnv
          }
          return { exitCode: 0, conversationId: 'conv_cloud_1', durationMs: 12 }
        },
      })
      cleanups.push(() => daemon.stop())

      const sweepStagedOnly = await daemon.pollOnce({ waitForRuns: true })
      expect(sweepStagedOnly.triggered).toEqual([]) // 0 turns on staged annotation + upload!

      // Explicit submit ("一并交给团队") with empty body + staged manifest -> fires 1 clean turn!
      const submitRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_cloud_1' },
        body: JSON.stringify({
          body: '',
          stagedAnnotationIds: [annotation.id],
          stagedFileIds: [txtFile.id, binFile.id],
        }),
      })
      expect(submitRes.status).toBe(201)
      const { event: submittedEvt } = (await submitRes.json()) as {
        event: { payload: { body: string; meta?: { stagedAnnotationIds?: string[]; stagedFileIds?: string[] } } }
      }
      expect(submittedEvt.payload.meta?.stagedAnnotationIds).toEqual([annotation.id])
      expect(submittedEvt.payload.meta?.stagedFileIds).toEqual([txtFile.id, binFile.id])

      const sweepSubmitted = await daemon.pollOnce({ waitForRuns: true })
      expect(sweepSubmitted.triggered).toEqual([project.id])
      expect(capturedPrompt).toContain(`StagedAnnotationIds (1): ["${annotation.id}"]`)
      expect(capturedPrompt).toContain(`StagedFileIds (2): ["${txtFile.id}","${binFile.id}"]`)
      expect(capturedPrompt).toContain('## Cloud Space Map')

      // Verify ZERO customer files written to persistent sandboxDir AND disposable turnTempDir was cleaned up!
      expect(capturedTurnTempDir).toBeTruthy()
      expect(fetchedBinaryLocalPath).toContain(capturedTurnTempDir!)
      await expect(stat(capturedTurnTempDir!)).rejects.toThrow()
      await expect(
        stat(path.join(getProjectSandboxDir(workDir, project.id), 'inputs', 'specs', '需求要点.md')),
      ).rejects.toThrow()
    },
  )

  it(
    'Part 3: Public Access Gate (guest blocked 403, allowlist/invite/real-cash allowed, simulated topup does NOT bypass) + 3-Tier Hard Circuit Breakers',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-conv-p3-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const epayKey = 'epay_test_secret_key_for_gate'
      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_conv_p3',
        ADMIN_TOKEN: 'adm_conv_p3',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_ALLOWLIST_ACCOUNTS: 'loc_z131629634,vip_owner',
        AI_INVITE_CODES: 'VIP2026:1',
        RATE_LIMIT_TURNS_PER_MINUTE: '4',
        RATE_LIMIT_IP_TURNS_PER_MINUTE: '100',
        CONCURRENT_TURN_LOCK_ENABLED: 'true',
        DAILY_PROJECT_TURN_CAP: '2',
        DAILY_ACCOUNT_TOKEN_CAP: '5000',
        GLOBAL_DAILY_TOKEN_CAP: '9000',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        STARTER_GRANT_CREDITS: '2000',
        EPAY_URL: 'https://epay.example.test',
        EPAY_PID: '10001',
        EPAY_KEY: epayKey,
        SSE_POLL_INTERVAL_MS: '60000',
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // 1. Public Storefront / Definition / Catalog stay 100% publicly browsable (HTTP 200)
      const defRes = await fetch(`${runtime.baseUrl}/api/container/v1/definition`)
      expect(defRes.status).toBe(200)

      // 2. Anonymous guest can open a starter template preview, gets 0 free starter credits, and is BLOCKED (403 AI_ACCESS_REQUIRES_INVITE) on AI turn!
      const guestAuth = await fetch(`${runtime.baseUrl}/api/container/v1/auth/guest`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      })
      expect(guestAuth.status).toBe(201)
      const guestCookie = (guestAuth.headers.get('set-cookie') || '').split(';')[0]!

      const guestCredits = await fetch(`${runtime.baseUrl}/api/container/v1/credits`, {
        headers: { Cookie: guestCookie },
      })
      const guestCreditsBody = (await guestCredits.json()) as { account?: { balanceCredits: number }; error?: unknown }
      expect(guestCredits.status, JSON.stringify(guestCreditsBody)).toBe(200)
      expect(guestCreditsBody.account!.balanceCredits).toBe(0) // No free starter grant for anonymous guest under gate!

      const guestProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ title: 'Guest Preview', workflowMode: 'direct' }),
      })
      expect(guestProjRes.status).toBe(201)
      const { project: guestProj } = (await guestProjRes.json()) as { project: { id: string } }

      const blockedGuestTurn = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '请帮我免费写标书' }),
        },
      )
      expect(blockedGuestTurn.status).toBe(403)
      const blockedErr = (await blockedGuestTurn.json()) as { error: { code: string } }
      expect(blockedErr.error.code).toBe('AI_ACCESS_REQUIRES_INVITE')

      // 3. Invite code redemption (VIP2026:1) unlocks guest #1, then 2nd user hits 409 INVITE_CODE_EXHAUSTED!
      const redeemRes = await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ code: 'vip2026' }),
      })
      expect(redeemRes.status).toBe(200)
      const redeemBody = (await redeemRes.json()) as { redeemed: boolean; remainingUses: number; aiAccess: { allowed: boolean } }
      expect(redeemBody.redeemed).toBe(true)
      expect(redeemBody.remainingUses).toBe(0)
      expect(redeemBody.aiAccess.allowed).toBe(true)

      // Now guest #1 CAN submit Turn 1!
      const turn1 = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '已兑换邀请码，启动第一轮' }),
        },
      )
      expect(turn1.status).toBe(201)

      // Tier 1 Concurrency Lock: immediate 2nd turn on SAME project while turn 1 in-flight -> 429 CONCURRENT_TURN_ACTIVE!
      const turnConcurrent = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '并发插队请求' }),
        },
      )
      expect(turnConcurrent.status).toBe(429)
      expect(((await turnConcurrent.json()) as { error: { code: string } }).error.code).toBe(
        'CONCURRENT_TURN_ACTIVE',
      )

      // Agent replies -> clears concurrency lock -> Turn 2 succeeds -> Turn 3 hits Tier 2 DAILY_PROJECT_TURN_CAP (2)!
      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_conv_p3',
        agentId: 'gate-agent',
      })
      await bridge.postEvent(guestProj.id, { payload: { kind: 'text', body: '已收到第一轮' } })

      const turn2 = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '第二轮对话' }),
        },
      )
      expect(turn2.status).toBe(201)
      await bridge.postEvent(guestProj.id, { payload: { kind: 'text', body: '已收到第二轮' } })

      const turn3Capped = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '第三轮超出项目日限' }),
        },
      )
      expect(turn3Capped.status).toBe(429)
      expect(((await turn3Capped.json()) as { error: { code: string } }).error.code).toBe(
        'DAILY_QUOTA_EXCEEDED',
      )

      // 4. Register allowlisted account `z131629634` (subject = `loc_z131629634`) -> allowed automatically!
      const regOwner = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'z131629634', password: 'OwnerPassword1!', name: 'Owner' }),
      })
      expect(regOwner.status).toBe(201)
      const ownerCookie = (regOwner.headers.get('set-cookie') || '').split(';')[0]!
      const ownerProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
        body: JSON.stringify({ title: 'Owner Project', workflowMode: 'direct' }),
      })
      const { project: ownerProj } = (await ownerProjRes.json()) as { project: { id: string } }
      const ownerTurn = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${ownerProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
          body: JSON.stringify({ body: '白名单账号直接可用' }),
        },
      )
      expect(ownerTurn.status).toBe(201)
      await bridge.postEvent(ownerProj.id, { payload: { kind: 'text', body: '好的' } })

      // 5. Non-allowlisted registered account: exhausted invite -> 409, simulated topup does NOT unlock, real Epay cash DOES unlock!
      const regPaid = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'real_cash_user', password: 'CashPassword1!' }),
      })
      expect(regPaid.status).toBe(201)
      const paidCookie = (regPaid.headers.get('set-cookie') || '').split(';')[0]!

      const exhaustedInvite = await fetch(`${runtime.baseUrl}/api/auth/redeem-invite`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
        body: JSON.stringify({ code: 'VIP2026' }),
      })
      expect(exhaustedInvite.status).toBe(409)
      expect(((await exhaustedInvite.json()) as { error: { code: string } }).error.code).toBe(
        'INVITE_CODE_EXHAUSTED',
      )

      // Simulated top-up MUST NOT bypass the real-cash access gate!
      const simTopup = await fetch(`${runtime.baseUrl}/api/container/v1/billing/topup`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
        body: JSON.stringify({ amountCredits: 1000, reason: '模拟充值' }),
      })
      expect(simTopup.status).toBe(201)

      const paidProjRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
        body: JSON.stringify({ title: 'Paid User Project', workflowMode: 'direct' }),
      })
      const { project: paidProj } = (await paidProjRes.json()) as { project: { id: string } }

      const stillBlockedAfterSim = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${paidProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
          body: JSON.stringify({ body: '模拟充值后尝试调用' }),
        },
      )
      expect(stillBlockedAfterSim.status).toBe(403)

      // Real Epay top-up -> unlocks immediately!
      const orderRes = await fetch(`${runtime.baseUrl}/api/container/v1/credits/topup-orders`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
        body: JSON.stringify({ amountYuan: 20, paymentType: 'alipay', idempotencyKey: 'epay_real_1' }),
      })
      expect(orderRes.status).toBe(201)
      const orderBody = (await orderRes.json()) as { outTradeNo: string }
      const notifyParams: Record<string, string> = {
        pid: '10001',
        trade_no: 'TR_REAL_001',
        out_trade_no: orderBody.outTradeNo,
        type: 'alipay',
        name: 'Credits',
        money: '20.00',
        trade_status: 'TRADE_SUCCESS',
      }
      notifyParams.sign = epaySign(notifyParams, epayKey)
      notifyParams.sign_type = 'MD5'
      const notifyQs = new URLSearchParams(notifyParams).toString()
      const notifyRes = await fetch(`${runtime.baseUrl}/api/container/v1/payments/epay/notify?${notifyQs}`)
      expect(notifyRes.status).toBe(200)

      const allowedAfterRealCash = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${paidProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
          body: JSON.stringify({ body: '真实充值后成功发起对话' }),
        },
      )
      expect(allowedAfterRealCash.status).toBe(201)
      await bridge.postEvent(paidProj.id, { payload: { kind: 'text', body: '已收到' } })

      // 6. Tier 2 DAILY_ACCOUNT_TOKEN_CAP (5000) applies ONLY to unfunded free-trial accounts;
      // allowlisted & funded accounts stay exempt, while Tier 3 GLOBAL_DAILY_TOKEN_CAP (9000) still fires site-wide!
      await bridge.reportUsage(ownerProj.id, {
        idempotencyKey: 'u_owner_1',
        inputTokens: 5100,
        outputTokens: 0,
        turnCount: 1,
      })
      const ownerExemptFromFreeCap = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${ownerProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: ownerCookie },
          body: JSON.stringify({ body: '白名单账号豁免免费试用日限' }),
        },
      )
      expect(ownerExemptFromFreeCap.status).toBe(201)
      await bridge.postEvent(ownerProj.id, { payload: { kind: 'text', body: '已收到' } })

      // Unfunded free-trial guest (0 balance, no subscription, non-allowlist) MUST hit 429 DAILY_QUOTA_EXCEEDED!
      const guestProj2Res = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
        body: JSON.stringify({ title: 'Guest Project 2', workflowMode: 'direct' }),
      })
      expect(guestProj2Res.status).toBe(201)
      const { project: guestProj2 } = (await guestProj2Res.json()) as { project: { id: string } }

      await bridge.reportUsage(guestProj.id, {
        idempotencyKey: 'u_guest_1',
        inputTokens: 5100,
        outputTokens: 0,
        turnCount: 1,
      })
      const guestDailyCapped = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${guestProj2.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: guestCookie },
          body: JSON.stringify({ body: '免费试用账号超出个人日算力上限' }),
        },
      )
      expect(guestDailyCapped.status).toBe(429)
      const guestDailyErr = (await guestDailyCapped.json()) as {
        error: { code: string; details?: { scope?: string } }
      }
      expect(guestDailyErr.error.code).toBe('DAILY_QUOTA_EXCEEDED')
      expect(guestDailyErr.error.details?.scope).toBe('account_tokens')

      // Global daily billable tokens are now 10200 >= 9000 -> even funded accounts hit 503 SITE_DAILY_BUDGET_REACHED + Store telemetry alert!
      const globalBlocked = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${paidProj.id}/events`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Cookie: paidCookie },
          body: JSON.stringify({ body: '全站熔断测试' }),
        },
      )
      expect(globalBlocked.status).toBe(503)
      expect(((await globalBlocked.json()) as { error: { code: string } }).error.code).toBe(
        'SITE_DAILY_BUDGET_REACHED',
      )

      const alertOutbox = await runtime.store.pool.query(
        `SELECT event_type, payload FROM telemetry_outbox WHERE idempotency_key LIKE 'alert:site_daily_budget:%'`,
      )
      expect(alertOutbox.rows).toHaveLength(1)
      expect(alertOutbox.rows[0]!.payload.status).toBe('site_daily_budget_reached')
    },
  )

  it(
    'Part 4: Exact FIFO lot balances, StoreBusinessSyncReporter contract compliance (including access gate & caps in pricingPolicySnapshot), and livemode/isSimulated telemetry isolation',
    { timeout: 45_000 },
    async () => {
      // Pure FIFO unit check: 2000 grant + 5000 real paid - 3000 charge => 0 grant remaining, 4000 paid remaining
      const fifo = computeFifoLotBalances(
        [
          { type: 'grant', amountCredits: 2000, idempotencyKey: 'starter-grant:u1', metadata: null },
          { type: 'topup', amountCredits: 5000, idempotencyKey: 'epay:ord_1', metadata: null },
          { type: 'charge', amountCredits: 3000, idempotencyKey: 'usage:1', metadata: null },
        ],
        4000,
      )
      expect(fifo.split).toEqual({ paidCreditsBalance: 4000, grantCreditsBalance: 0 })
      expect(fifo.deltasByIndex[2]).toEqual({ paidCreditsDelta: -1000, grantCreditsDelta: -2000 })

      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-conv-p4-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))
      const mockStore = await startMockStoreControlPlane()
      cleanups.push(() => mockStore.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_conv_p4',
        ADMIN_TOKEN: 'adm_conv_p4',
        AUTH_MODE: 'local_account',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        CONTAINER_APP_ID: 'ad-5sg5vnk2pl',
        STORE_TELEMETRY_URL: mockStore.baseUrl,
        STORE_TELEMETRY_TOKEN: 'art_secret_sync_token',
        STORE_PROJECT_ID: 'pj-doc-studio-bid-dev',
        AI_ACCESS_GATE_MODE: 'allowlist_or_invite',
        AI_ALLOWLIST_ACCOUNTS: 'loc_z131629634',
        DAILY_ACCOUNT_TOKEN_CAP: '5000000',
        DAILY_PROJECT_TURN_CAP: '60',
        GLOBAL_DAILY_TOKEN_CAP: '20000000',
        ALLOW_DEV_SIMULATED_PAYMENT: 'true',
        MONTHLY_PLANS_JSON: JSON.stringify([
          {
            id: 'personal_monthly',
            label: '个人月卡',
            summary: '150万算力/月',
            priceCredits: 9900,
            monthlyTokens: 1500000,
            allowImmediateUpload: true,
          },
        ]),
        TELEMETRY_FLUSH_INTERVAL_MS: '0',
        BUSINESS_SYNC_INTERVAL_MS: '0',
      })
      cleanups.push(() => runtime.close())

      // Create user, simulated topup, monthly pass subscription, project & usage report
      const regRes = await fetch(`${runtime.baseUrl}/api/container/v1/auth/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'z131629634', password: 'OwnerPassword1!', name: 'Owner' }),
      })
      const cookie = (regRes.headers.get('set-cookie') || '').split(';')[0]!

      const subRes = await fetch(`${runtime.baseUrl}/api/container/v1/billing/subscriptions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ planId: 'personal_monthly', simulated: true }),
      })
      expect(subRes.status).toBe(201)

      const projRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Cookie: cookie },
        body: JSON.stringify({ title: 'Sync Test Project', workflowMode: 'direct' }),
      })
      const { project } = (await projRes.json()) as { project: { id: string } }

      const bridge = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'brg_conv_p4',
        agentId: 'sync-agent',
      })
      await bridge.reportUsage(project.id, {
        idempotencyKey: 'sync_usage_1',
        model: 'Gemini Neon (High)',
        inputTokens: 12000,
        cacheReadTokens: 2000,
        outputTokens: 3000,
        turnCount: 1,
      })

      // Flush telemetry & verify subscription + simulated topup flags + 0 pending!
      await backfillTelemetryOutbox(runtime.store.pool, runtime.config)
      const flushRes = await flushTelemetryOutbox(runtime.store.pool, runtime.config)
      expect(flushRes.ok).toBe(true)
      expect(flushRes.remaining).toBe(0)
      const allTelEvents = mockStore.telemetryReqs.flatMap((r) => (r.body.events ?? []) as Array<Record<string, unknown>>)
      const subTel = allTelEvents.find(
        (e) => (e.dimensions as Record<string, unknown> | undefined)?.ledgerType === 'subscription',
      )
      expect(subTel).toBeTruthy()
      const simTopupTel = allTelEvents.find(
        (e) => e.eventType === 'topup.paid' && (e.dimensions as Record<string, unknown> | undefined)?.isSimulated === true,
      )
      expect(simTopupTel).toBeTruthy()
      expect((simTopupTel!.dimensions as Record<string, unknown>).livemode).toBe(false)

      // Trigger business-sync via HTTP route & verify exact Store contract payload!
      const syncHttpRes = await fetch(`${runtime.baseUrl}/api/container/v1/telemetry/business-sync`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer adm_conv_p4',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ syncMode: 'snapshot_backfill' }),
      })
      expect(syncHttpRes.status).toBe(200)
      const syncJson = (await syncHttpRes.json()) as { ok: boolean; batchesSent: number }
      expect(syncJson.ok).toBe(true)
      expect(mockStore.businessSyncReqs.length).toBeGreaterThanOrEqual(1)

      const sentBatch = mockStore.businessSyncReqs[0]!.body
      expect(mockStore.businessSyncReqs[0]!.auth).toBe('Bearer art_secret_sync_token')
      expect(sentBatch.appId).toBe('ad-5sg5vnk2pl')
      expect(sentBatch.pendingOutboxCount).toBe(0)

      // Verify manifest.pricingPolicySnapshot.rules exposes active access gate & 3-tier caps!
      const manifest = sentBatch.manifest as {
        recipe: string
        verticalKind: string
        pricingPolicySnapshot: { rules: Record<string, unknown> }
      }
      expect(manifest.recipe).toBe('bid-delivery-v1')
      expect(manifest.verticalKind).toBe('doc_studio')
      expect(manifest.pricingPolicySnapshot.rules).toMatchObject({
        aiAccessGateMode: 'allowlist_or_invite',
        allowlistCount: 1,
        dailyAccountTokenCap: 5000000,
        dailyProjectTurnCap: 60,
        globalDailyTokenCap: 20000000,
      })

      // Verify simulated topup is explicitly tagged `topup_simulated`, `livemode: false`, `isSimulated: true`!
      const snapshot = await buildBusinessSyncSnapshot(runtime.store.pool, runtime.config)
      const simEntry = snapshot.financialEntries.find((e) => e.entryKind === 'topup_simulated')
      expect(simEntry).toBeTruthy()
      expect(simEntry!.livemode).toBe(false)
      expect(simEntry!.isSimulated).toBe(true)
      expect(snapshot.plans.length).toBe(1)
      expect(snapshot.dailyActivity.length).toBeGreaterThanOrEqual(1)
      expect(
        (snapshot.dailyActivity[0]!.modelTokens as Record<string, unknown>)['Gemini Neon (High)'],
      ).toBeTruthy()

      // Verify StoreBusinessSyncReporter fails open and redacts secret token on error
      const failReporter = new StoreBusinessSyncReporter(runtime.store.pool, runtime.config, {
        fetchImpl: async () => {
          throw new Error('upstream down with art_secret_sync_token leaked')
        },
      })
      const failRes = await failReporter.syncNow()
      expect(failRes.ok).toBe(false)
      expect(failRes.error).not.toContain('art_secret_sync_token')
    },
  )
})
