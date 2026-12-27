import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import JSZip from 'jszip'
import { afterEach, describe, expect, it } from 'vitest'
import { AuthService } from '../server/auth.ts'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { createContainerRuntimeServer } from '../server/http.ts'
import { SandboxStorage } from '../server/storage.ts'
import { ContainerStore } from '../server/store.ts'

interface SecurityHarness {
  baseUrl: string
  bridgeToken: string
  store: ContainerStore
  cleanup: () => Promise<void>
}

async function createSecurityHarness(envOverrides: Record<string, string> = {}): Promise<SecurityHarness> {
  process.env.PG_POOL_MAX = '1'
  const pglite = new PGlite()
  await pglite.waitReady
  const socketServer = new PGLiteSocketServer({ db: pglite, host: '127.0.0.1', port: 0 })
  await socketServer.start()
  const rawConn = socketServer.getServerConn()
  const port = rawConn.match(/:(\d+)$/)?.[1]
  if (!port) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${port}/postgres`

  const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-art-sec-'))
  const webDir = await mkdtemp(path.join(os.tmpdir(), 'ar-art-web-'))
  await writeFile(path.join(webDir, 'index.html'), '<!doctype html><html><body>XuZhang SPA</body></html>', 'utf8')

  const bridgeToken = 'ar_brg_art_sec_test'
  const config = loadRuntimeConfig({
    PORT: '0',
    HOST: '127.0.0.1',
    DATABASE_URL: databaseUrl,
    STORAGE_DIR: storageDir,
    WEB_DIR: webDir,
    BRIDGE_TOKEN: bridgeToken,
    AUTH_MODE: 'dev_header',
    AI_ACCESS_GATE_MODE: 'open',
    ...envOverrides,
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
  const auth = new AuthService(config)
  const srv = createContainerRuntimeServer({ config, store, auth })
  const baseUrl = await srv.start()

  return {
    baseUrl,
    bridgeToken,
    store,
    cleanup: async () => {
      await srv.stop({ maxDrainMs: 200 }).catch(() => {})
      await pool.end().catch(() => {})
      await socketServer.stop().catch(() => {})
      await pglite.close().catch(() => {})
      await rm(storageDir, { recursive: true, force: true }).catch(() => {})
      await rm(webDir, { recursive: true, force: true }).catch(() => {})
    },
  }
}

async function uploadBridgeFile(
  baseUrl: string,
  bridgeToken: string,
  projectId: string,
  opts: {
    area?: 'inputs' | 'working' | 'deliverables'
    relPath: string
    mimeType?: string
    version?: string
    content: string | Buffer
  },
) {
  const filename = opts.relPath.split('/').pop()!
  const res = await fetch(`${baseUrl}/api/bridge/v1/projects/${encodeURIComponent(projectId)}/sandbox/files`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${bridgeToken}`,
      'X-Agent-Id': 'agent_sec',
      'X-Sandbox-Area': opts.area ?? 'deliverables',
      'X-Sandbox-Path': encodeURIComponent(opts.relPath),
      'X-Sandbox-Filename': encodeURIComponent(filename),
      'X-Sandbox-Mime-Type': opts.mimeType ?? 'application/octet-stream',
      ...(opts.version ? { 'X-Sandbox-Version': encodeURIComponent(opts.version) } : {}),
    },
    body: typeof opts.content === 'string' ? opts.content : new Uint8Array(opts.content),
  })
  return (await res.json()) as { file: { id: string; sha256: string; versionNum?: number } }
}

const FORBIDDEN_PUBLIC_KEYS = [
  'projectId',
  'subject',
  'ownerSubject',
  'accountId',
  'billingAccountId',
  'fileId',
  'storageRelPath',
  'path',
  'project_events',
  'inputs',
  'working',
] as const

describe('Artifact Substrate Red-Team Security Matrix (RT-01, RT-02, RT-04, RT-05, RT-06, RT-07, RT-10)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('RT-01 & RT-02: enforces strict double-layer HTML sandbox CSP, 2 MiB cap, non-HTML rejection, no-shim on public shares, and neutralized /download', async () => {
    const h = await createSecurityHarness()
    cleanups.push(h.cleanup)

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_html' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_sec' }

    const { project } = (await (
      await fetch(`${h.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ title: 'HTML 沙箱防线测试' }),
      })
    ).json()) as { project: { id: string } }
    const pid = project.id

    // Upload hostile HTML draft + SVG + oversized HTML (> 2 MiB)
    const htmlFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '设计稿/交互方案.html',
      mimeType: 'text/html; charset=utf-8',
      content: '<!doctype html><html><body><script>fetch("https://evil.test");eval("1")</script><h1>方案</h1></body></html>',
    })
    const svgFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '设计稿/xss.svg',
      mimeType: 'image/svg+xml',
      content: '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
    })
    const hugeHtmlFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '设计稿/oversize.html',
      mimeType: 'text/html; charset=utf-8',
      content: `<html><body>${'A'.repeat(2 * 1024 * 1024 + 512)}</body></html>`,
    })

    const upsert = async (fileId: string, kind: string) =>
      (
        await (
          await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/upsert`, {
            method: 'POST',
            headers: bridgeHeaders,
            body: JSON.stringify({ fileId, kind }),
          })
        ).json()
      ).artifact as { id: string }

    const htmlArt = await upsert(htmlFile.file.id, 'design_draft')
    const svgArt = await upsert(svgFile.file.id, 'design_draft')
    const hugeArt = await upsert(hugeHtmlFile.file.id, 'design_draft')

    // 1. Authenticated /html-preview?bridge=1 -> strict CSP + injected XuZhangArtifact shim
    const authPrev = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${htmlArt.id}/html-preview?bridge=1`,
      { headers: { 'X-Subject': 'usr_html' } },
    )
    expect(authPrev.status).toBe(200)
    const csp = authPrev.headers.get('content-security-policy') ?? ''
    expect(csp).toContain('sandbox allow-scripts')
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'none'")
    expect(csp).toContain("form-action 'none'")
    expect(csp).toContain("frame-ancestors 'self'")
    expect(csp).not.toContain('allow-same-origin')
    expect(csp).not.toContain('unsafe-eval')
    expect(authPrev.headers.get('x-content-type-options')).toBe('nosniff')
    expect(authPrev.headers.get('referrer-policy')).toBe('no-referrer')
    expect(authPrev.headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(authPrev.headers.get('cache-control')).toBe('private, no-store')
    expect(authPrev.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    const authHtml = await authPrev.text()
    expect(authHtml).toContain('XuZhangArtifact')
    expect(authHtml).toContain('xuzhang:artifact-choice')

    // 2. Rejects .svg with 400 and >2 MiB HTML with 413
    const svgPrev = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${svgArt.id}/html-preview`,
      { headers: { 'X-Subject': 'usr_html' } },
    )
    expect(svgPrev.status).toBe(400)

    const hugePrev = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/${hugeArt.id}/html-preview`,
      { headers: { 'X-Subject': 'usr_html' } },
    )
    expect(hugePrev.status).toBe(413)

    // 3. Normal /files/:id/download?inline=1 MUST neutralize .html and .svg!
    for (const fid of [htmlFile.file.id, svgFile.file.id]) {
      const dl = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fid}/download?inline=1`, {
        headers: { 'X-Subject': 'usr_html' },
      })
      expect(dl.status).toBe(200)
      expect(dl.headers.get('content-type')).toBe('application/octet-stream')
      expect(dl.headers.get('content-disposition')).toMatch(/^attachment;/i)
      expect(dl.headers.get('content-security-policy')).toBe('sandbox')
    }

    // 4. Public share /html-preview ALWAYS omits XuZhangArtifact shim even if ?bridge=1 is appended!
    const shareRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ scope: 'single_artifact', artifactId: htmlArt.id, allowDownload: false }),
    })
    const { token } = (await shareRes.json()) as { token: string }

    const pubHtmlRes = await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/html-preview?bridge=1`)
    expect(pubHtmlRes.status).toBe(200)
    expect(pubHtmlRes.headers.get('content-security-policy')).toContain('sandbox allow-scripts')
    const pubHtmlBody = await pubHtmlRes.text()
    expect(pubHtmlBody).not.toContain('XuZhangArtifact')

    // Scriptable HTML on public /content when allowDownload=false -> 403!
    const pubContentBlocked = await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/content`)
    expect(pubContentBlocked.status).toBe(403)
  })

  it('RT-04 & RT-05: enforces zero-leak allowlist, cross-tenant/cross-artifact breakout defense, hashed token DB storage, 404/410, 429 brute-force & /share/* headers', async () => {
    const h = await createSecurityHarness()
    cleanups.push(h.cleanup)

    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_sec' }

    // Tenant A project with 2 artifacts
    const projA = (
      await (
        await fetch(`${h.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'tenant_a' },
          body: JSON.stringify({ title: '客户A秘密项目' }),
        })
      ).json()
    ).project as { id: string }

    // Tenant B project with 1 artifact
    const projB = (
      await (
        await fetch(`${h.baseUrl}/api/container/v1/projects`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'tenant_b' },
          body: JSON.stringify({ title: '客户B秘密项目' }),
        })
      ).json()
    ).project as { id: string }

    const fileA1 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, projA.id, {
      relPath: '公开报告A1.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 公开报告 A1',
    })
    const fileA2 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, projA.id, {
      relPath: '未分享底稿A2.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 机密 A2',
    })
    const fileB1 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, projB.id, {
      relPath: '客户B报告.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# 客户 B 机密',
    })

    const artA1 = (
      await (
        await fetch(`${h.baseUrl}/api/bridge/v1/projects/${projA.id}/artifacts/upsert`, {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({ fileId: fileA1.file.id, kind: 'official' }),
        })
      ).json()
    ).artifact as { id: string }
    const artA2 = (
      await (
        await fetch(`${h.baseUrl}/api/bridge/v1/projects/${projA.id}/artifacts/upsert`, {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({ fileId: fileA2.file.id, kind: 'official' }),
        })
      ).json()
    ).artifact as { id: string }
    const artB1 = (
      await (
        await fetch(`${h.baseUrl}/api/bridge/v1/projects/${projB.id}/artifacts/upsert`, {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({ fileId: fileB1.file.id, kind: 'official' }),
        })
      ).json()
    ).artifact as { id: string }

    // Cross-tenant authenticated access blocked with 403
    const crossTenantList = await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts`, {
      headers: { 'X-Subject': 'tenant_b' },
    })
    expect(crossTenantList.status).toBe(403)

    // Create Tenant A single-artifact share (allowDownload=false)
    const createShareRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'tenant_a' },
      body: JSON.stringify({
        scope: 'single_artifact',
        artifactId: artA1.id,
        allowDownload: false,
      }),
    })
    expect(createShareRes.status).toBe(201)
    const { share, token } = (await createShareRes.json()) as {
      share: { id: string; tokenPrefix: string }
      token: string
    }

    // RT-05: DB stores ONLY 64-char SHA-256 token_hash & 8-char token_prefix; NEVER plaintext token!
    const dbRow = (await h.store.pool.query(`SELECT * FROM artifact_share_links WHERE id = $1`, [share.id])).rows[0]!
    expect(String(dbRow.token_hash)).toMatch(/^[a-f0-9]{64}$/)
    expect(String(dbRow.token_prefix)).toBe(token.slice(0, 8))
    expect(JSON.stringify(dbRow)).not.toContain(token)

    // Owner GET /shares NEVER leaks token or tokenHash
    const ownerSharesJson = await (
      await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts/shares`, {
        headers: { 'X-Subject': 'tenant_a' },
      })
    ).text()
    expect(ownerSharesJson).not.toContain(token)
    expect(ownerSharesJson).not.toContain(String(dbRow.token_hash))

    // RT-04: Public view strictly adheres to allowlist (ZERO forbidden tenant/path/fileId fields!)
    const pubViewRes = await fetch(`${h.baseUrl}/api/public/v1/shares/${token}`)
    expect(pubViewRes.status).toBe(200)
    expect(pubViewRes.headers.get('cache-control')).toBe('private, no-store')
    expect(pubViewRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(pubViewRes.headers.get('referrer-policy')).toBe('no-referrer')
    const pubViewRaw = await pubViewRes.text()
    const pubView = JSON.parse(pubViewRaw) as Record<string, unknown>
    for (const k of FORBIDDEN_PUBLIC_KEYS) {
      expect(pubView).not.toHaveProperty(k)
      expect((pubView.artifacts as Array<Record<string, unknown>>)[0]).not.toHaveProperty(k)
    }
    expect(pubViewRaw).not.toContain(projA.id)
    expect(pubViewRaw).not.toContain('tenant_a')
    expect(pubViewRaw).not.toContain(fileA1.file.id)

    // Cross-artifact & cross-tenant breakout attempts -> 404; /pack.zip on single -> 400; ?download=1 -> 403
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/artifacts/${artA2.id}/content`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/artifacts/${artB1.id}/content`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/pack.zip`)).status).toBe(400)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/content?download=1`)).status).toBe(403)
    // Inline view still allowed when allowDownload=false for non-scriptable markdown
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${token}/content`)).status).toBe(200)

    // Unknown token -> 404 (with noindex/no-store headers)
    const unknownRes = await fetch(`${h.baseUrl}/api/public/v1/shares/nonexistent_token_xyz`)
    expect(unknownRes.status).toBe(404)
    expect(unknownRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')

    // Revoked token -> 410!
    await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts/shares/${share.id}`, {
      method: 'DELETE',
      headers: { 'X-Subject': 'tenant_a' },
    })
    const revokedRes = await fetch(`${h.baseUrl}/api/public/v1/shares/${token}`)
    expect(revokedRes.status).toBe(410)
    expect(((await revokedRes.json()) as { error: { code: string } }).error.code).toBe('share_revoked')

    // Expired token -> 410!
    const expShareRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'tenant_a' },
      body: JSON.stringify({ scope: 'single_artifact', artifactId: artA1.id, expiresInDays: 7 }),
    })
    const expCreated = (await expShareRes.json()) as { share: { id: string }; token: string }
    await h.store.pool.query(`UPDATE artifact_share_links SET expires_at = NOW() - INTERVAL '1 minute' WHERE id = $1`, [
      expCreated.share.id,
    ])
    const expiredRes = await fetch(`${h.baseUrl}/api/public/v1/shares/${expCreated.token}`)
    expect(expiredRes.status).toBe(410)
    expect(((await expiredRes.json()) as { error: { code: string } }).error.code).toBe('share_expired')

    // Passcode unlock + brute-force 9th attempt -> 429 + Retry-After!
    const passShareRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${projA.id}/artifacts/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'tenant_a' },
      body: JSON.stringify({ scope: 'single_artifact', artifactId: artA1.id, passcode: '2026pass' }),
    })
    const passCreated = (await passShareRes.json()) as { token: string }

    const lockedView = (await (await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}`)).json()) as {
      requiresPasscode: boolean
      unlocked: boolean
      artifacts: unknown[]
    }
    expect(lockedView.requiresPasscode).toBe(true)
    expect(lockedView.unlocked).toBe(false)
    expect(lockedView.artifacts).toEqual([])
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}/content`)).status).toBe(403)

    for (let i = 1; i <= 8; i += 1) {
      const bad = await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
        body: JSON.stringify({ passcode: `wrong${i}` }),
      })
      expect(bad.status).toBe(403)
    }
    const ninth = await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' },
      body: JSON.stringify({ passcode: 'wrong9' }),
    })
    expect(ninth.status).toBe(429)
    expect(Number(ninth.headers.get('retry-after'))).toBeGreaterThan(0)

    // Valid unlock from clean IP returns HttpOnly `ar_ashr_...` cookie & unlocks content
    const goodUnlock = await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}/unlock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.88' },
      body: JSON.stringify({ passcode: '2026pass' }),
    })
    expect(goodUnlock.status).toBe(200)
    const setCookie = goodUnlock.headers.get('set-cookie') ?? ''
    expect(setCookie).toMatch(/^ar_ashr_shr_/)
    expect(setCookie).toContain('HttpOnly')
    const unlockedContent = await fetch(`${h.baseUrl}/api/public/v1/shares/${passCreated.token}/content`, {
      headers: { Cookie: setCookie.split(';')[0]! },
    })
    expect(unlockedContent.status).toBe(200)
    expect(await unlockedContent.text()).toBe('# 公开报告 A1')

    // Static SPA `/share/:token` carries X-Robots-Tag: noindex, nofollow & private, no-store
    const spaShareRes = await fetch(`${h.baseUrl}/share/${passCreated.token}`)
    expect(spaShareRes.status).toBe(200)
    expect(spaShareRes.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect(spaShareRes.headers.get('cache-control')).toBe('private, no-store')
    expect(spaShareRes.headers.get('referrer-policy')).toBe('no-referrer')
  }, 20_000)

  it('RT-06 & RT-07: verifies live_head vs locked_snapshot across v1->v4 upgrade, v4->v2 rollback (v5), pack ZIP, and soft-delete zero-leak', async () => {
    const h = await createSecurityHarness()
    cleanups.push(h.cleanup)

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_ver' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_sec' }

    const { project } = (await (
      await fetch(`${h.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: custHeaders,
        body: JSON.stringify({ title: '版本策略 parity 验证' }),
      })
    ).json()) as { project: { id: string } }
    const pid = project.id

    // Publish v1 -> v2 -> v3
    const up1 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '主方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v1',
      content: 'VERSION-1-BYTES',
    })
    const fileId = up1.file.id
    const art = (
      await (
        await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pid}/artifacts/upsert`, {
          method: 'POST',
          headers: bridgeHeaders,
          body: JSON.stringify({ fileId, kind: 'official', includeInPack: true }),
        })
      ).json()
    ).artifact as { id: string }

    await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '主方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v2',
      content: 'VERSION-2-BYTES',
    })
    const up3 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '主方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v3',
      content: 'VERSION-3-BYTES',
    })
    const v3Sha = up3.file.sha256

    // Create Share A (live_head), Share B (locked_snapshot @ v3), and Pack Share C (locked_snapshot @ v3)
    const shareA = (
      await (
        await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares`, {
          method: 'POST',
          headers: custHeaders,
          body: JSON.stringify({ scope: 'single_artifact', artifactId: art.id, versionMode: 'live_head' }),
        })
      ).json()
    ) as { share: { id: string }; token: string }
    const shareB = (
      await (
        await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares`, {
          method: 'POST',
          headers: custHeaders,
          body: JSON.stringify({ scope: 'single_artifact', artifactId: art.id, versionMode: 'locked_snapshot' }),
        })
      ).json()
    ) as { share: { id: string; lockedVersionLabel: string }; token: string }
    expect(shareB.share.lockedVersionLabel).toBe('v3')

    const packLocked = (
      await (
        await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares`, {
          method: 'POST',
          headers: custHeaders,
          body: JSON.stringify({ scope: 'pack', packKind: 'official', versionMode: 'locked_snapshot' }),
        })
      ).json()
    ) as { token: string }

    // Upgrade in-place to v4
    await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '主方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v4',
      content: 'VERSION-4-BYTES',
    })
    expect(await (await fetch(`${h.baseUrl}/api/public/v1/shares/${shareA.token}/content`)).text()).toBe('VERSION-4-BYTES')
    const bAfterV4 = await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}/content`)
    expect(await bAfterV4.text()).toBe('VERSION-3-BYTES')
    expect(bAfterV4.headers.get('x-content-sha256')).toBe(v3Sha)

    // Rollback v4 -> v2 (creates monotonic v5 with v2 bytes)
    const { versions } = (await (
      await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}/versions`, {
        headers: { 'X-Subject': 'usr_ver' },
      })
    ).json()) as { versions: Array<{ id: string; versionNum: number }> }
    const v2Id = versions.find((v) => v.versionNum === 2)!.id
    await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}/versions/${v2Id}/rollback`, {
      method: 'POST',
      headers: custHeaders,
      body: '{}',
    })

    // Share A (live_head) now serves v5 (v2 bytes); Share B (locked @ v3) STILL serves exact v3 bytes!
    expect(await (await fetch(`${h.baseUrl}/api/public/v1/shares/${shareA.token}/content`)).text()).toBe('VERSION-2-BYTES')
    const bAfterRb = await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}/content`)
    expect(await bAfterRb.text()).toBe('VERSION-3-BYTES')
    expect(bAfterRb.headers.get('x-content-sha256')).toBe(v3Sha)

    // Public pack ZIP (locked @ v3) ALSO serves exact v3 bytes!
    const packZipRes = await fetch(`${h.baseUrl}/api/public/v1/shares/${packLocked.token}/pack.zip`)
    expect(packZipRes.status).toBe(200)
    const packZip = await JSZip.loadAsync(Buffer.from(await packZipRes.arrayBuffer()))
    expect(await packZip.file('主方案.md')!.async('string')).toBe('VERSION-3-BYTES')

    // PATCH Share A: live_head -> locked_snapshot (locks at v5)
    const patchToLocked = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares/${shareA.share.id}`,
      {
        method: 'PATCH',
        headers: custHeaders,
        body: JSON.stringify({ versionMode: 'locked_snapshot' }),
      },
    )
    const patchBodyText = await patchToLocked.text()
    expect(patchToLocked.status, patchBodyText).toBe(200)
    const patchedShare = JSON.parse(patchBodyText) as { share: { versionMode: string; lockedVersionLabel: string } }
    expect(patchedShare.share.versionMode).toBe('locked_snapshot')
    expect(patchedShare.share.lockedVersionLabel).toBe('v5')

    // Upgrade to v6 -> Share A (now locked @ v5) STILL serves v5 (VERSION-2-BYTES)!
    await uploadBridgeFile(h.baseUrl, h.bridgeToken, pid, {
      relPath: '主方案.md',
      mimeType: 'text/markdown; charset=utf-8',
      version: 'v6',
      content: 'VERSION-6-BYTES',
    })
    expect(await (await fetch(`${h.baseUrl}/api/public/v1/shares/${shareA.token}/content`)).text()).toBe('VERSION-2-BYTES')

    // PATCH Share A back: locked_snapshot -> live_head (now immediately serves v6!)
    const patchToLive = await fetch(
      `${h.baseUrl}/api/container/v1/projects/${pid}/artifacts/shares/${shareA.share.id}`,
      {
        method: 'PATCH',
        headers: custHeaders,
        body: JSON.stringify({ versionMode: 'live_head' }),
      },
    )
    expect(patchToLive.status).toBe(200)
    const liveShare = (await patchToLive.json()) as { share: { versionMode: string; lockedItemCount: number | null } }
    expect(liveShare.share.versionMode).toBe('live_head')
    expect(liveShare.share.lockedItemCount).toBeNull()
    expect(await (await fetch(`${h.baseUrl}/api/public/v1/shares/${shareA.token}/content`)).text()).toBe('VERSION-6-BYTES')

    // RT-06: Soft-delete backing file -> BOTH live_head/locked_snapshot shares & pack share IMMEDIATELY return 404 (0 leak!)
    const delRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/files/${fileId}`, {
      method: 'DELETE',
      headers: { 'X-Subject': 'usr_ver' },
    })
    const { trashBatchId } = (await delRes.json()) as { trashBatchId: string }

    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${shareA.token}`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}/content`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${packLocked.token}`)).status).toBe(404)
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${packLocked.token}/pack.zip`)).status).toBe(404)

    // Restore from trash -> shares revive cleanly!
    await fetch(`${h.baseUrl}/api/container/v1/projects/${pid}/trash/restore`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ trashBatchId }),
    })
    expect((await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}`)).status).toBe(200)
    expect(await (await fetch(`${h.baseUrl}/api/public/v1/shares/${shareB.token}/content`)).text()).toBe('VERSION-3-BYTES')
  })

  it('RT-10: honors recipe sharePolicy (disabled / requirePasscode) and preserves legacy /api/shares/:token 100% intact', async () => {
    // 1. Recipe with sharePolicy.enabled = false (supply-ops pattern)
    const opsDef = JSON.stringify({
      id: 'ops-noshare-v1',
      version: '1.0.0',
      name: 'Ops No-Share',
      description: 'Internal ops workspace disallowing public shares',
      branding: { title: 'Ops', locale: 'zh-CN' },
      primitives: [
        { id: 'frontdoor', enabled: true, tier: 'starter', config: {} },
        { id: 'sandbox_storage', enabled: true, tier: 'standard', config: {} },
        { id: 'collab_channel', enabled: true, tier: 'standard', config: {} },
      ],
      intake: { fields: [] },
      stages: [],
      artifactSubstrate: {
        categories: [{ id: 'official', label: '审批与路由方案', defaultIncludeInPack: true }],
        sharePolicy: { enabled: false },
      },
    })
    const hOps = await createSecurityHarness({ CONTAINER_DEFINITION_JSON: opsDef })
    cleanups.push(hOps.cleanup)

    const { project: opsProj } = (await (
      await fetch(`${hOps.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'ops_usr' },
        body: JSON.stringify({ title: '路由审批单' }),
      })
    ).json()) as { project: { id: string } }
    const opsFile = await uploadBridgeFile(hOps.baseUrl, hOps.bridgeToken, opsProj.id, {
      relPath: 'plan.md',
      content: '# Routing plan',
    })
    const opsArt = (
      await (
        await fetch(`${hOps.baseUrl}/api/bridge/v1/projects/${opsProj.id}/artifacts/upsert`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${hOps.bridgeToken}` },
          body: JSON.stringify({ fileId: opsFile.file.id }),
        })
      ).json()
    ).artifact as { id: string }

    const disabledShare = await fetch(`${hOps.baseUrl}/api/container/v1/projects/${opsProj.id}/artifacts/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'ops_usr' },
      body: JSON.stringify({ scope: 'single_artifact', artifactId: opsArt.id }),
    })
    expect(disabledShare.status).toBe(403)

    // 2. Legacy `/api/projects/:id/shares` & `/api/shares/:token` coexist 100% intact!
    const legacyCreate = await fetch(`${hOps.baseUrl}/api/projects/${opsProj.id}/shares`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'ops_usr' },
      body: JSON.stringify({ scope: 'doc', fileId: opsFile.file.id }),
    })
    expect(legacyCreate.status).toBe(201)
    const { token: legacyToken } = (await legacyCreate.json()) as { token: string }
    const legacyPublic = await fetch(`${hOps.baseUrl}/api/shares/${legacyToken}`)
    expect(legacyPublic.status).toBe(200)
  })

  it('Round-1 Red-Team Regressions: seals /external-refs download XSS, manual_release working hijack & 409 active file conflict', async () => {
    const h = await createSecurityHarness({ DELIVERY_RELEASE_MODE: 'manual_release' })
    cleanups.push(h.cleanup)

    const custHeaders = { 'Content-Type': 'application/json', 'X-Subject': 'usr_r1' }
    const bridgeHeaders = { 'Content-Type': 'application/json', Authorization: `Bearer ${h.bridgeToken}`, 'X-Agent-Id': 'agent_r1' }

    const pA = ((await (await fetch(`${h.baseUrl}/api/container/v1/projects`, { method: 'POST', headers: custHeaders, body: JSON.stringify({ title: 'P-A', deliveryReleaseMode: 'manual_release' }) })).json()) as { project: { id: string } }).project.id
    const pB = ((await (await fetch(`${h.baseUrl}/api/container/v1/projects`, { method: 'POST', headers: custHeaders, body: JSON.stringify({ title: 'P-B' }) })).json()) as { project: { id: string } }).project.id

    // 1. P0 RT-02: /external-refs/:refId/download?inline=1 MUST neutralize active HTML/SVG
    const hostileHtml = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pA, {
      relPath: '设计稿/hostile.html',
      mimeType: 'text/html; charset=utf-8',
      content: '<html><body><script>alert(document.cookie)</script></body></html>',
    })
    const refRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pB}/external-refs`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({
        sourceKind: 'project',
        sourceProjectId: pA,
        targetType: 'file',
        sourceFileId: hostileHtml.file.id,
      }),
    })
    expect(refRes.status).toBe(201)
    const refJson = (await refRes.json()) as { ref?: { id: string }; externalRef?: { id: string } }
    const refId = (refJson.ref ?? refJson.externalRef)!.id
    const extDl = await fetch(`${h.baseUrl}/api/container/v1/projects/${pB}/external-refs/${refId}/download?inline=1`, {
      headers: { 'X-Subject': 'usr_r1' },
    })
    expect(extDl.status).toBe(200)
    expect(extDl.headers.get('content-disposition')).toContain('attachment')
    expect(extDl.headers.get('content-type')).toBe('application/octet-stream')
    expect(extDl.headers.get('content-security-policy')).toBe('sandbox')

    // 2. P1 RT-06: manual_release hidden working artifact cannot be hijacked or leaked via POST /artifacts { artifactId, fileId }
    const workFile = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pA, {
      area: 'working',
      relPath: 'secret-work.html',
      mimeType: 'text/html; charset=utf-8',
      content: '<h1>secret working draft</h1>',
    })
    const workArtRes = await fetch(`${h.baseUrl}/api/bridge/v1/projects/${pA}/artifacts/upsert`, {
      method: 'POST',
      headers: bridgeHeaders,
      body: JSON.stringify({ fileId: workFile.file.id, kind: 'design_draft', title: 'SECRET_WORKING_TITLE', summary: 'SECRET_WORKING_SUMMARY' }),
    })
    expect(workArtRes.status).toBe(201)
    const workArtId = ((await workArtRes.json()) as { artifact: { id: string } }).artifact.id

    const hijackRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pA}/artifacts`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ artifactId: workArtId, fileId: hostileHtml.file.id }),
    })
    const hijackText = await hijackRes.text()
    expect(hijackRes.status).toBe(404)
    expect(hijackText).not.toContain('SECRET_WORKING_TITLE')
    expect(hijackText).not.toContain('SECRET_WORKING_SUMMARY')

    // 3. P1: Reassigning active artifactId to a fileId that already has an active artifact returns 409 (not 500!)
    const f2 = await uploadBridgeFile(h.baseUrl, h.bridgeToken, pA, { relPath: 'second.md', mimeType: 'text/markdown', content: '# two' })
    const art1 = ((await (await fetch(`${h.baseUrl}/api/container/v1/projects/${pA}/artifacts`, { method: 'POST', headers: custHeaders, body: JSON.stringify({ fileId: hostileHtml.file.id }) })).json()) as { artifact: { id: string } }).artifact
    await fetch(`${h.baseUrl}/api/container/v1/projects/${pA}/artifacts`, { method: 'POST', headers: custHeaders, body: JSON.stringify({ fileId: f2.file.id }) })

    const conflictRes = await fetch(`${h.baseUrl}/api/container/v1/projects/${pA}/artifacts`, {
      method: 'POST',
      headers: custHeaders,
      body: JSON.stringify({ artifactId: art1.id, fileId: f2.file.id }),
    })
    expect(conflictRes.status).toBe(409)
    const conflictJson = (await conflictRes.json()) as { error: { code: string } }
    expect(conflictJson.error.code).toBe('artifact_file_conflict')
  })
})
