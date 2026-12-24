import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { AgentBridgeClient, BridgeHttpError } from '@agentrouter-top/agent-bridge'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { startContainerRuntime } from '../server/index.ts'
import { sanitizeHandoffText } from '../server/domains/handoff/handoff-repo.ts'

async function startTempPg() {
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGlite socket conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
    },
  }
}

describe('Breakthrough 7: Soft Executor Affinity, Cloud Rolling Handoff Memory & Hardened Static Serving', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn().catch(() => {})
    }
  })

  it('sanitizes secrets, tokens, DB URLs, and local filesystem paths from handoff text', () => {
    const dirty = [
      'Use token ar_brg_superSecretToken12345 and sk-liveKey9876543210',
      'Header: Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signature12345',
      'DB: postgresql://admin:secretPass@10.0.0.5:5432/prod',
      'Win path: C:\\Users\\maybe\\secrets\\keys.txt and Unix /home/build/app/.env',
      'Internal file .ar-watch-state.json and .ar-studio-dispatch.json',
    ].join('\n')

    const clean = sanitizeHandoffText(dirty, 1000)
    expect(clean).not.toContain('ar_brg_superSecretToken12345')
    expect(clean).not.toContain('sk-liveKey9876543210')
    expect(clean).not.toContain('signature12345')
    expect(clean).not.toContain('secretPass')
    expect(clean).not.toContain('C:\\Users\\maybe')
    expect(clean).not.toContain('/home/build/app')
    expect(clean).not.toContain('.ar-watch-state.json')
    expect(clean).not.toContain('.ar-studio-dispatch.json')
    expect(clean).toContain('[REDACTED_TOKEN]')
    expect(clean).toContain('[REDACTED_DB_URL]')
    expect(clean).toContain('[LOCAL_PATH]')
    expect(clean).toContain('[INTERNAL_STATE]')
  })

  it(
    'enforces Soft Executor Affinity during grace window AND guarantees zero starvation on offline/stale/saturated/release/elapsed/disabled',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-affinity-test-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_affinity_test_token',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '1500',
        AR_EXECUTOR_ONLINE_TTL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const subject = 'cust_affinity_1'
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Affinity Project', workflowMode: 'direct' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const clientA = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_affinity_test_token',
        agentId: 'exec-A',
        executorId: 'exec-A',
      })
      const clientB = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_affinity_test_token',
        agentId: 'exec-B',
        executorId: 'exec-B',
      })

      // 1. First claim succeeds immediately when preferredExecutorId is null
      const claim1 = await clientA.claimProject(project.id, 60)
      expect(claim1.project.preferredExecutorId).toBe('exec-A')
      expect(claim1.project.sessionEpoch).toBe(1)

      // Turn 1 completes; release lease while PRESERVING affinity (`clearAffinity: false`) to simulate
      // an idle project whose warm cache still lives on exec-A.
      await clientA.postEvent(project.id, {
        payload: { kind: 'text', body: 'Turn 1 answered on Executor A', format: 'plain', attachments: [] },
      })
      await clientA.releaseProject(project.id, 'idle between turns', { clearAffinity: false })

      // Customer posts follow-up Turn 2
      const turn2Res = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Follow-up question for Turn 2' }),
      })
      expect(turn2Res.status).toBe(201)

      // Executor A is online with spare capacity (0/4)
      const hbA = await clientA.sendExecutorHeartbeat({
        executorId: 'exec-A',
        activeRuns: 0,
        maxConcurrent: 4,
        status: 'online',
      })
      expect(hbA?.status).toBe('online')

      // 2. Soft Affinity happy path: Executor B is deferred with 409 affinity_grace_window during grace window
      let graceErr: BridgeHttpError | null = null
      try {
        await clientB.claimProject(project.id, 60)
      } catch (err) {
        graceErr = err as BridgeHttpError
      }
      expect(graceErr).toBeInstanceOf(BridgeHttpError)
      expect(graceErr!.status).toBe(409)
      expect(graceErr!.code).toBe('affinity_grace_window')
      expect(graceErr!.details?.preferredExecutorId).toBe('exec-A')
      expect(Number(graceErr!.details?.retryAfterMs)).toBeGreaterThan(0)

      // Executor A wins immediately inside grace window without bumping sessionEpoch
      const claimA2 = await clientA.claimProject(project.id, 60)
      expect(claimA2.project.preferredExecutorId).toBe('exec-A')
      expect(claimA2.project.sessionEpoch).toBe(1)

      // 3. Anti-starvation #1: Explicit release (default clearAffinity=true) -> Executor B claims IMMEDIATELY
      await clientA.releaseProject(project.id, 'handoff to peer')
      const claimB1 = await clientB.claimProject(project.id, 60)
      expect(claimB1.project.preferredExecutorId).toBe('exec-B')

      // 4. Anti-starvation #2: Preferred executor at capacity -> Executor A claims IMMEDIATELY
      await clientB.releaseProject(project.id, 'idle', { clearAffinity: false })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Turn 3 while exec-B saturated' }),
      })
      await clientB.sendExecutorHeartbeat({
        executorId: 'exec-B',
        activeRuns: 4,
        maxConcurrent: 4,
        status: 'online',
      })
      const claimA3 = await clientA.claimProject(project.id, 60)
      expect(claimA3.project.preferredExecutorId).toBe('exec-A')
      expect((claimA3.project.sessionEpoch ?? 1)).toBeGreaterThan(claimB1.project.sessionEpoch ?? 0)

      // 5. Anti-starvation #3: Preferred executor offline -> Executor B claims IMMEDIATELY
      await clientA.releaseProject(project.id, 'idle', { clearAffinity: false })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Turn 4 while exec-A offline' }),
      })
      await clientA.sendExecutorHeartbeat({
        executorId: 'exec-A',
        activeRuns: 0,
        maxConcurrent: 4,
        status: 'offline',
      })
      const claimB2 = await clientB.claimProject(project.id, 60)
      expect(claimB2.project.preferredExecutorId).toBe('exec-B')

      // 6. Anti-starvation #4: Preferred executor heartbeat stale (> online TTL) -> Executor A claims IMMEDIATELY
      await clientB.releaseProject(project.id, 'idle', { clearAffinity: false })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Turn 5 while exec-B stale' }),
      })
      await runtime.store.pool.query(
        `UPDATE bridge_executors SET status = 'online', active_runs = 0, last_seen_at = NOW() - INTERVAL '5 minutes' WHERE executor_id = 'exec-B'`,
      )
      const claimA4 = await clientA.claimProject(project.id, 60)
      expect(claimA4.project.preferredExecutorId).toBe('exec-A')

      // 7. Anti-starvation #5: Grace window elapsed -> Executor B claims IMMEDIATELY
      await clientA.releaseProject(project.id, 'idle', { clearAffinity: false })
      await clientA.sendExecutorHeartbeat({
        executorId: 'exec-A',
        activeRuns: 0,
        maxConcurrent: 4,
        status: 'online',
      })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ body: 'Turn 6 wait for grace expiry' }),
      })
      // Age the latest customer event past the 1500ms grace window
      await runtime.store.pool.query(
        `UPDATE project_events SET created_at = NOW() - INTERVAL '5 seconds' WHERE project_id = $1`,
        [project.id],
      )
      const claimB3 = await clientB.claimProject(project.id, 60)
      expect(claimB3.project.preferredExecutorId).toBe('exec-B')
    },
  )

  it(
    'disables affinity completely when AR_EXECUTOR_AFFINITY_GRACE_MS=0',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-affinity-zero-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_affinity_zero',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
        AR_EXECUTOR_AFFINITY_GRACE_MS: '0',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_zero' },
        body: JSON.stringify({ title: 'No Affinity Grace', workflowMode: 'direct' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }

      const clientA = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_affinity_zero',
        agentId: 'exec-A',
      })
      const clientB = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_affinity_zero',
        agentId: 'exec-B',
      })

      await clientA.claimProject(project.id, 60)
      await clientA.releaseProject(project.id, 'idle', { clearAffinity: false })
      await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_zero' },
        body: JSON.stringify({ body: 'Immediate claim check' }),
      })

      // Even though exec-A is freshly online & idle, grace=0 lets exec-B claim immediately
      const claimB = await clientB.claimProject(project.id, 60)
      expect(claimB.project.preferredExecutorId).toBe('exec-B')
    },
  )

  it(
    'serves authenticated, sanitized L2 handoff-context, updates monotonic handoff-summary, and auto-refreshes deterministic fallback summary',
    { timeout: 45_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-handoff-api-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_handoff_secret_token',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        AUTH_MODE: 'dev_header',
      })
      cleanups.push(() => runtime.close())

      const subject = 'cust_handoff_1'
      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({ title: 'Smart Park Tender', workflowMode: 'direct' }),
      })
      const { project } = (await createRes.json()) as { project: { id: string } }

      // 1. Strictly enforce bridge auth on both endpoints
      expect(
        (await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/handoff-context`)).status,
      ).toBe(401)
      expect(
        (
          await fetch(`${runtime.baseUrl}/api/bridge/v1/projects/${project.id}/handoff-summary`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', Authorization: 'Bearer wrong_token' },
            body: JSON.stringify({ handoffSummary: 'unauth', handoffSummarySeq: 1 }),
          })
        ).status,
      ).toBe(401)

      const clientA = new AgentBridgeClient({
        baseUrl: runtime.baseUrl,
        token: 'ar_brg_handoff_secret_token',
        agentId: 'exec-A',
        executorId: 'exec-A',
      })
      await clientA.claimProject(project.id, 120)

      // Upload deliverable + noisy internal events + 10 clean exchanges (verify cap at last 8)
      const uploaded = await clientA.uploadFile(project.id, {
        area: 'deliverables',
        path: 'v1/proposal.md',
        filename: 'proposal.md',
        mimeType: 'text/markdown; charset=utf-8',
        data: Buffer.from('# Smart Park Proposal\nSection 1 content.', 'utf8'),
      })
      // Create one open annotation (using bid-delivery-v1 preset & text_quote locator)
      const defRes = await fetch(`${runtime.baseUrl}/api/container/v1/definition`)
      const defJson = (await defRes.json()) as {
        container: { annotationPresets?: Array<{ id: string }> }
      }
      const validPresetId = defJson.container.annotationPresets?.[0]?.id ?? 'revise'
      const annRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
        body: JSON.stringify({
          anchor: {
            targetKind: 'file',
            targetId: uploaded.file.id,
            locator: {
              kind: 'text_quote',
              sectionTitle: 'Section 1',
              exact: 'Section 1 content.',
            },
          },
          presetId: validPresetId,
          comment: 'Expand SLA metrics and never leak ar_brg_leakSecret99999',
        }),
      })
      expect(annRes.status).toBe(201)

      for (let i = 1; i <= 5; i += 1) {
        await fetch(`${runtime.baseUrl}/api/container/v1/projects/${project.id}/events`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': subject },
          body: JSON.stringify({
            body: `Customer requirement #${i} (ref C:\\Users\\secret\\file${i}.txt)`,
          }),
        })
        // Noise event that MUST be excluded from recentTurns
        await clientA.postEvent(project.id, {
          payload: {
            kind: 'coordinator_receipt',
            stage: 'triaging',
            summary: 'internal receipt noise',
          },
        })
        await clientA.postEvent(project.id, {
          payload: {
            kind: 'text',
            body: `Assistant completed item #${i} with token sk-secretLeak${i}99999`,
            format: 'plain',
            attachments: [],
          },
        })
      }

      // 2. Deterministic fallback summary is ALREADY fresh even before explicit POST /handoff-summary!
      const ctxAuto = await clientA.getHandoffContext(project.id)
      expect(ctxAuto).not.toBeNull()
      expect(ctxAuto!.handoffSummary).toContain('Smart Park Tender')
      expect(ctxAuto!.handoffSummarySeq).toBeGreaterThan(0)
      expect(ctxAuto!.recentTurns.length).toBe(8) // capped at last 8 clean turns!
      expect(ctxAuto!.recentTurns.every((t) => t.kind !== 'coordinator_receipt')).toBe(true)
      expect(JSON.stringify(ctxAuto)).not.toContain('ar_brg_leakSecret99999')
      expect(JSON.stringify(ctxAuto)).not.toContain('sk-secretLeak')
      expect(JSON.stringify(ctxAuto)).not.toContain('C:\\Users\\secret')
      expect(ctxAuto!.spaceManifest.some((f) => f.filename === 'proposal.md')).toBe(true)
      expect(ctxAuto!.unresolvedAnnotations).toHaveLength(1)
      expect(ctxAuto!.unresolvedAnnotations[0]!.sectionTitle).toBe('Section 1')
      expect(ctxAuto!.unresolvedAnnotations[0]!.quote).toBe('Section 1 content.')

      // 3. Explicit POST /handoff-summary updates rolling memory, redacts secrets, and enforces monotonic seq
      const upd1 = await clientA.updateHandoffSummary(project.id, {
        handoffSummary: 'Locked SLA at 99.95%; key ar_brg_shouldBeRedacted123 path /home/root/x.md',
        handoffSummarySeq: ctxAuto!.handoffSummarySeq + 5,
        preferredExecutorId: 'exec-A',
      })
      expect(upd1?.updated).toBe(true)
      expect(upd1?.handoffSummary).toContain('99.95%')
      expect(upd1?.handoffSummary).not.toContain('ar_brg_shouldBeRedacted123')
      expect(upd1?.handoffSummary).not.toContain('/home/root/x.md')

      // Stale seq write is ignored (monotonic)
      const updStale = await clientA.updateHandoffSummary(project.id, {
        handoffSummary: 'Stale overwrite attempt',
        handoffSummarySeq: 1,
      })
      expect(updStale?.updated).toBe(false)
      expect(updStale?.handoffSummary).toContain('99.95%')
    },
  )

  it(
    'serves nested web/styles/**/*.css cleanly while blocking path traversal, backslashes, null bytes, Windows drive paths, and symlink escapes',
    { timeout: 30_000 },
    async () => {
      const db = await startTempPg()
      cleanups.push(() => db.close())
      const rootDir = await mkdtemp(path.join(os.tmpdir(), 'ar-static-sec-'))
      cleanups.push(() => rm(rootDir, { recursive: true, force: true }))

      const webDir = path.join(rootDir, 'web')
      const outsideSecret = path.join(rootDir, 'secret.txt')
      await mkdir(path.join(webDir, 'styles', 'features'), { recursive: true })
      await writeFile(path.join(webDir, 'index.html'), '<!doctype html><html></html>', 'utf8')
      await writeFile(path.join(webDir, 'styles', 'tokens.css'), ':root { --brand: #2563eb; }\n', 'utf8')
      await writeFile(
        path.join(webDir, 'styles', 'features', 'workroom.css'),
        '.workroom { display: grid; }\n',
        'utf8',
      )
      await writeFile(outsideSecret, 'TOP_SECRET_OUTSIDE_WEB_DIR', 'utf8')

      let symlinkCreated = false
      try {
        await symlink(outsideSecret, path.join(webDir, 'styles', 'escape.css'))
        symlinkCreated = true
      } catch {
        // Windows without Developer Mode may disallow file symlinks; traversal checks still run
      }

      const storageDir = path.join(rootDir, 'storage')
      const baseRuntime = await startContainerRuntime({
        PORT: '0',
        HOST: '127.0.0.1',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'ar_brg_static_test',
      })
      cleanups.push(() => baseRuntime.close())

      const customCfg = {
        ...loadRuntimeConfig({
          PORT: '0',
          HOST: '127.0.0.1',
          DATABASE_URL: db.databaseUrl,
          STORAGE_DIR: storageDir,
          BRIDGE_TOKEN: 'ar_brg_static_test',
        }),
        webDir,
      }
      const auth = new AuthService({
        authMode: customCfg.authMode,
        bridgeToken: customCfg.bridgeToken,
        sessionSecret: customCfg.sessionSecret,
        cookieSecure: false,
      })
      const srv = createContainerRuntimeServer({
        config: customCfg,
        store: baseRuntime.store,
        auth,
      })
      const baseUrl = await srv.start()
      cleanups.push(() => srv.stop())

      // Nested CSS serves cleanly with text/css and supports ETag / 304 Not Modified revalidation
      const css1 = await fetch(`${baseUrl}/styles/tokens.css`)
      expect(css1.status).toBe(200)
      expect(css1.headers.get('content-type')).toContain('text/css')
      const etag1 = css1.headers.get('etag')
      expect(etag1).toBeTruthy()
      expect(await css1.text()).toContain('--brand: #2563eb')

      const css1Reval = await fetch(`${baseUrl}/styles/tokens.css`, {
        headers: { 'If-None-Match': etag1! },
      })
      expect(css1Reval.status).toBe(304)

      const css2 = await fetch(`${baseUrl}/styles/features/workroom.css`)
      expect(css2.status).toBe(200)
      expect(css2.headers.get('content-type')).toContain('text/css')
      expect(await css2.text()).toContain('.workroom')

      // Raw un-normalized path traversal, encoded %2e%2e, backslash, null byte, and Windows drive attacks
      // Sent via raw http.request (like curl --path-as-is) so client URL normalization does not mask them!
      const parsedBase = new URL(baseUrl)
      const sendRawPath = (rawPath: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              hostname: parsedBase.hostname,
              port: Number(parsedBase.port),
              method: 'GET',
              path: rawPath,
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (c: Buffer) => chunks.push(c))
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString('utf8') }),
              )
            },
          )
          req.on('error', reject)
          req.end()
        })

      const attackPaths = [
        '/styles/../../secret.txt',
        '/styles/%2e%2e/%2e%2e/secret.txt',
        '/styles/..%5c..%5csecret.txt',
        '/styles/tokens.css%00.png',
        '/C:/Windows/win.ini',
      ]
      for (const atk of attackPaths) {
        const res = await sendRawPath(atk)
        expect([400, 403], `Expected 400/403 for ${atk}, got ${res.status}`).toContain(res.status)
        expect(res.body).not.toContain('TOP_SECRET_OUTSIDE_WEB_DIR')
      }

      if (symlinkCreated) {
        const symRes = await fetch(`${baseUrl}/styles/escape.css`)
        expect(symRes.status).toBe(403)
        expect(await symRes.text()).not.toContain('TOP_SECRET_OUTSIDE_WEB_DIR')
      }
    },
  )
})
