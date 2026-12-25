import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import {
  MAX_PREFERENCES_BYTES,
  getOwnerPreferencesForProject,
  hashSharePasscode,
  hashShareToken,
  signShareAccessToken,
  verifyShareAccessToken,
  verifySharePasscode,
} from '../server/domains/personal-space/index.ts'
import { startContainerRuntime } from '../server/index.ts'

interface TestDatabase {
  databaseUrl: string
  close: () => Promise<void>
}

async function createTestDatabase(): Promise<TestDatabase> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE space_files, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      project_events, projects, container_config CASCADE`,
    )
    await pool.end()
    return { databaseUrl: externalUrl, close: async () => {} }
  }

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

describe('Personal Preferences & Read-Only Share Links (Crypto Unit)', () => {
  it('hashes tokens with SHA-256, passcodes with per-link salted scrypt, and verifies signed share access tokens', () => {
    const raw = 'test_raw_share_token_256bit'
    const h1 = hashShareToken(raw)
    expect(h1).toMatch(/^[a-f0-9]{64}$/)
    expect(h1).not.toBe(raw)
    expect(hashShareToken(raw)).toBe(h1)

    const pHashA = hashSharePasscode('8848')
    const pHashB = hashSharePasscode('8848')
    expect(pHashA).not.toBe(pHashB) // per-link random salt
    expect(pHashA.startsWith('scrypt_v1:')).toBe(true)
    expect(verifySharePasscode('8848', pHashA)).toBe(true)
    expect(verifySharePasscode('8849', pHashA)).toBe(false)
    expect(verifySharePasscode('8848', 'invalid_format')).toBe(false)

    const secret = 'test-session-secret-xyz'
    const futureExp = Math.floor(Date.now() / 1000) + 600
    const accessTok = signShareAccessToken(
      { v: 1, shareId: 'shr_abc123', tokenHash: h1, exp: futureExp },
      secret,
    )
    expect(verifyShareAccessToken(accessTok, 'shr_abc123', h1, secret)).toBe(true)
    expect(verifyShareAccessToken(accessTok, 'shr_other', h1, secret)).toBe(false)
    expect(verifyShareAccessToken(accessTok, 'shr_abc123', 'f'.repeat(64), secret)).toBe(false)
    expect(verifyShareAccessToken(`${accessTok}tamper`, 'shr_abc123', h1, secret)).toBe(false)

    const expiredTok = signShareAccessToken(
      { v: 1, shareId: 'shr_abc123', tokenHash: h1, exp: Math.floor(Date.now() / 1000) - 10 },
      secret,
    )
    expect(verifyShareAccessToken(expiredTok, 'shr_abc123', h1, secret)).toBe(false)
  })
})

describe('Personal Preferences Doc (`偏好与规范.md`) & Read-Only Share Links (HTTP Integration)', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it(
    'supports GET/PUT personal preferences (<=100KB cap, isolation, stable upsert, auto-reference in starter README.md)',
    { timeout: 30_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v5-prefs-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_prefs_secret',
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': 'loc_pref_alpha' }
      const hdrB = { 'X-Subject': 'loc_pref_beta' }

      // Unauthenticated -> 401
      expect((await fetch(`${base}/api/personal-space/preferences`)).status).toBe(401)

      // Initial GET -> exists=false, hasPreferences=false
      const initRes = await fetch(`${base}/api/personal-space/preferences`, { headers: hdrA })
      expect(initRes.status).toBe(200)
      expect(await initRes.json()).toMatchObject({
        ownerSubject: 'loc_pref_alpha',
        exists: false,
        hasPreferences: false,
        fileId: null,
        markdown: '',
        bytes: 0,
      })

      // Project created BEFORE preferences -> hasPreferences=false, no preferences note in README
      const projBeforeRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '无偏好阶段项目' }),
      })
      expect(projBeforeRes.status).toBe(201)
      const projBefore = (await projBeforeRes.json()) as {
        project: { id: string }
        hasPreferences: boolean
      }
      expect(projBefore.hasPreferences).toBe(false)
      const readmeBefore = (await (
        await fetch(`${base}/api/projects/${projBefore.project.id}/readme`, { headers: hdrA })
      ).json()) as { markdown: string }
      expect(readmeBefore.markdown).not.toContain('已关联个人偏好与规范.md')

      // Reject >100 KB payload (413) and NUL byte (400)
      const oversizeRes = await fetch(`${base}/api/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: 'a'.repeat(MAX_PREFERENCES_BYTES + 1) }),
      })
      expect(oversizeRes.status).toBe(413)

      const nulRes = await fetch(`${base}/api/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: 'hello\0world' }),
      })
      expect(nulRes.status).toBe(400)

      // Save preferences via top-level PUT using §7.1 `{ content }` -> stored in space_files (`shared_customer`, `偏好与规范.md`)
      const prefMd1 = '# 文风与排版规范\n\n- 段落简洁克制，数字保留两位小数。\n- 抬头统一使用「华星数字科技」。'
      const put1Res = await fetch(`${base}/api/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ content: prefMd1 }),
      })
      expect(put1Res.status).toBe(200)
      const put1 = (await put1Res.json()) as {
        exists: boolean
        hasPreferences: boolean
        fileId: string
        path: string
        content: string
        markdown: string
        updatedAt: string
      }
      expect(put1.exists).toBe(true)
      expect(put1.hasPreferences).toBe(true)
      expect(put1.path).toBe('偏好与规范.md')
      expect(put1.content).toBe(prefMd1)
      expect(put1.markdown).toBe(prefMd1)
      expect(put1.updatedAt).toBeTruthy()

      // Upsert via canonical `/api/container/v1/personal-space/preferences` preserves stable fileId
      const prefMd2 = `${prefMd1}\n- 禁止出现夸大承诺用语。`
      const put2Res = await fetch(`${base}/api/container/v1/personal-space/preferences`, {
        method: 'PUT',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ markdown: prefMd2 }),
      })
      expect(put2Res.status).toBe(200)
      const put2 = (await put2Res.json()) as { fileId: string; markdown: string }
      expect(put2.fileId).toBe(put1.fileId)
      expect(put2.markdown).toBe(prefMd2)

      // Visible in Personal Space listing (`hasPreferences: true`) and isolated from Owner B
      const psA = (await (
        await fetch(`${base}/api/personal-space/files`, { headers: hdrA })
      ).json()) as { totalFiles: number; hasPreferences: boolean; files: Array<{ path: string }> }
      expect(psA.hasPreferences).toBe(true)
      expect(psA.totalFiles).toBe(1)
      expect(psA.files[0]!.path).toBe('偏好与规范.md')

      const prefB = (await (
        await fetch(`${base}/api/personal-space/preferences`, { headers: hdrB })
      ).json()) as { exists: boolean; hasPreferences: boolean }
      expect(prefB.exists).toBe(false)
      expect(prefB.hasPreferences).toBe(false)

      // Project created AFTER preferences -> hasPreferences=true & starter README notes `已关联个人偏好与规范.md`
      const projAfterRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '已关联偏好新建项目' }),
      })
      expect(projAfterRes.status).toBe(201)
      const projAfter = (await projAfterRes.json()) as {
        project: { id: string }
        hasPreferences: boolean
      }
      expect(projAfter.hasPreferences).toBe(true)
      const readmeAfter = (await (
        await fetch(`${base}/api/projects/${projAfter.project.id}/readme`, { headers: hdrA })
      ).json()) as { markdown: string }
      expect(readmeAfter.markdown).toContain('已关联个人偏好与规范.md')

      const viaHelper = await getOwnerPreferencesForProject(runtime.store, projAfter.project.id, 'loc_pref_alpha')
      expect(viaHelper.markdown).toBe(prefMd2)
    },
  )

  it(
    'supports Read-Only Share Links: hashed token storage, public doc+marginNotes+range+docx export, passcode unlock+cookie+rate-limit, revoke 404, expiry 410, and manual_release working/ suppression',
    { timeout: 45_000 },
    async () => {
      const db = await createTestDatabase()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-v5-shares-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const bridgeToken = 'brg_shares_secret'
      const ownerA = 'loc_share_owner_a'
      const ownerB = 'loc_share_owner_b'
      const operatorSub = 'loc_share_operator'

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: bridgeToken,
        AUTH_MODE: 'dev_header',
        CONTAINER_RECIPE: 'bid-delivery-v1',
        OPERATOR_SUBJECTS: operatorSub,
        SSE_POLL_INTERVAL_MS: '60000',
      })
      cleanups.push(() => runtime.close())

      const base = runtime.baseUrl
      const hdrA = { 'X-Subject': ownerA }
      const hdrB = { 'X-Subject': ownerB }
      const hdrOp = { 'X-Subject': operatorSub }

      // Create project + deliverable doc + margin note + private customer chat event (must NEVER leak!)
      const projRes = await fetch(`${base}/api/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '2026 智算中心可研交付' }),
      })
      expect(projRes.status).toBe(201)
      const { project } = (await projRes.json()) as { project: { id: string } }

      const docMarkdown = '# 可行性研究报告\n\n## 第一章 概述\n\n目标 PUE 不高于 1.22，驻场运维 18 人。'
      const upDocRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': encodeURIComponent('可研报告_v1.0.md'),
          'X-Sandbox-Filename': encodeURIComponent('可研报告_v1.0.md'),
          'X-Sandbox-Version': 'v1.0',
        },
        body: Buffer.from(docMarkdown, 'utf8'),
      })
      expect(upDocRes.status).toBe(201)
      const { file: docFile } = (await upDocRes.json()) as { file: { id: string } }

      // Add a margin note annotation on docFile + a private chat event
      const annRes = await fetch(`${base}/api/container/v1/projects/${project.id}/annotations`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          presetId: 'verify_fact',
          comment: '已按最新测算修订 PUE <= 1.22',
          anchor: {
            targetKind: 'file',
            targetId: docFile.id,
            locator: { kind: 'text_quote', exact: '1.22' },
          },
        }),
      })
      expect(annRes.status).toBe(201)

      await fetch(`${base}/api/container/v1/projects/${project.id}/events`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'TOP_SECRET_INTERNAL_CHAT_NEVER_SHARE' }),
      })

      // 1. Create open (no passcode) doc share link
      const createDocShareRes = await fetch(`${base}/api/projects/${project.id}/shares`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'doc',
          fileId: docFile.id,
          includeMarginNotes: true,
          expiresInDays: 7,
        }),
      })
      expect(createDocShareRes.status).toBe(201)
      const docShare = (await createDocShareRes.json()) as {
        share: { id: string; hasPasscode: boolean; status: string; viewCount: number }
        token: string
        shareUrl: string
      }
      expect(docShare.token.length).toBeGreaterThanOrEqual(40)
      expect(docShare.shareUrl).toBe(`/share/${docShare.token}`)
      expect(docShare.share.hasPasscode).toBe(false)
      expect(docShare.share.status).toBe('active')

      // Verify raw token is NEVER persisted in DB (only SHA-256 hash)
      const dbRowRes = await runtime.store.pool.query(
        `SELECT token_hash, passcode_hash FROM project_share_links WHERE id = $1`,
        [docShare.share.id],
      )
      expect(dbRowRes.rows[0]?.token_hash).toBe(hashShareToken(docShare.token))
      expect(dbRowRes.rows[0]?.token_hash).not.toBe(docShare.token)

      // Owner list never exposes token or tokenHash; Owner B rejected with 403
      const listSharesRes = await fetch(`${base}/api/projects/${project.id}/shares`, { headers: hdrA })
      expect(listSharesRes.status).toBe(200)
      const listSharesText = await listSharesRes.text()
      expect(listSharesText).not.toContain(docShare.token)
      expect(listSharesText).not.toContain('tokenHash')
      expect(
        (await fetch(`${base}/api/projects/${project.id}/shares`, { headers: hdrB })).status,
      ).toBe(403)

      // 2. Public guest GET /api/shares/:token (NO auth headers!) -> 200 with doc + sanitized margin notes, ZERO chat leak
      const pubViewRes = await fetch(`${base}/api/shares/${docShare.token}`)
      expect(pubViewRes.status).toBe(200)
      const pubViewText = await pubViewRes.text()
      expect(pubViewText).not.toContain('TOP_SECRET_INTERNAL_CHAT_NEVER_SHARE')
      expect(pubViewText).not.toContain(ownerA)
      const pubView = JSON.parse(pubViewText) as {
        scope: string
        requiresPasscode: boolean
        unlocked: boolean
        document: { fileId: string; filename: string; previewKind: string; exportDocxUrl: string }
        marginNotes: Array<{ comment: string; createdBy?: unknown }>
        downloadUrl: string
      }
      expect(pubView.scope).toBe('doc')
      expect(pubView.requiresPasscode).toBe(false)
      expect(pubView.unlocked).toBe(true)
      expect((pubView as unknown as { includeMarginNotes: boolean }).includeMarginNotes).toBe(true)
      expect(pubView.document.filename).toBe('可研报告_v1.0.md')
      expect(pubView.document.previewKind).toBe('markdown')
      expect(pubView.document.exportDocxUrl).toContain('/export?format=docx')
      expect(pubView.marginNotes).toHaveLength(1)
      expect(pubView.marginNotes[0]!.comment).toContain('1.22')
      expect(pubView.marginNotes[0]!.createdBy).toBeUndefined()

      // Public content streaming (inline, CSP sandbox, nosniff, private no-store, Range 206, ?download=1, DOCX export)
      const pubContentRes = await fetch(`${base}/api/shares/${docShare.token}/content`)
      expect(pubContentRes.status).toBe(200)
      expect(pubContentRes.headers.get('content-security-policy')).toBe('sandbox')
      expect(pubContentRes.headers.get('cache-control')).toContain('no-store')
      expect(pubContentRes.headers.get('x-content-type-options')).toBe('nosniff')
      expect(pubContentRes.headers.get('content-disposition')).toContain('inline')
      expect(await pubContentRes.text()).toBe(docMarkdown)

      const pubRangeRes = await fetch(`${base}/api/shares/${docShare.token}/content`, {
        headers: { Range: 'bytes=0-11' },
      })
      expect(pubRangeRes.status).toBe(206)

      const pubDlRes = await fetch(`${base}/api/shares/${docShare.token}/content?download=1`)
      expect(pubDlRes.status).toBe(200)
      expect(pubDlRes.headers.get('content-disposition')).toContain('attachment')

      const pubDocxRes = await fetch(`${base}/api/shares/${docShare.token}/export?format=docx`)
      expect(pubDocxRes.status).toBe(200)
      expect(pubDocxRes.headers.get('cache-control')).toContain('no-store')
      const docxBytes = Buffer.from(await pubDocxRes.arrayBuffer())
      expect(docxBytes[0]).toBe(0x50)
      expect(docxBytes[1]).toBe(0x4b)

      // 2b. Stored-XSS defense on active/scriptable deliverables (.html, .svg, .xml):
      //     MUST ALWAYS return CSP: sandbox, Content-Disposition: attachment (even with ?inline=1!),
      //     and neutralized Content-Type: application/octet-stream (NEVER text/html or image/svg+xml)
      for (const activeCase of [
        { name: 'evil.html', mime: 'text/html; charset=utf-8', body: '<script>alert(1)</script>' },
        { name: 'evil.svg', mime: 'image/svg+xml', body: '<svg onload="alert(1)"/>' },
        { name: 'payload.xml', mime: 'application/xml', body: '<?xml version="1.0"?><x/>' },
      ]) {
        const upActiveRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bridgeToken}`,
            'Content-Type': activeCase.mime,
            'X-Sandbox-Area': 'deliverables',
            'X-Sandbox-Path': encodeURIComponent(activeCase.name),
            'X-Sandbox-Filename': encodeURIComponent(activeCase.name),
            'X-Sandbox-Mime-Type': activeCase.mime,
          },
          body: Buffer.from(activeCase.body, 'utf8'),
        })
        expect(upActiveRes.status).toBe(201)
        const { file: activeFile } = (await upActiveRes.json()) as { file: { id: string } }
        const activeShareRes = await fetch(`${base}/api/projects/${project.id}/shares`, {
          method: 'POST',
          headers: { ...hdrA, 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: 'doc', fileId: activeFile.id }),
        })
        expect(activeShareRes.status).toBe(201)
        const { token: activeTok } = (await activeShareRes.json()) as { token: string }
        const fetchedActive = await fetch(`${base}/api/shares/${activeTok}/content?inline=1`)
        expect(fetchedActive.status).toBe(200)
        expect(fetchedActive.headers.get('content-security-policy')).toBe('sandbox')
        expect(fetchedActive.headers.get('x-content-type-options')).toBe('nosniff')
        expect(fetchedActive.headers.get('cache-control')).toBe('private, no-store')
        expect(fetchedActive.headers.get('content-disposition')).toContain('attachment')
        expect(fetchedActive.headers.get('content-type')).toBe('application/octet-stream')
      }

      // Verify native .docx /export also carries private, no-store Cache-Control
      const upNativeDocxRes = await fetch(`${base}/api/bridge/v1/projects/${project.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
          'X-Sandbox-Area': 'deliverables',
          'X-Sandbox-Path': encodeURIComponent('native.docx'),
          'X-Sandbox-Filename': encodeURIComponent('native.docx'),
          'X-Sandbox-Mime-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        },
        body: docxBytes,
      })
      expect(upNativeDocxRes.status).toBe(201)
      const { file: nativeDocxFile } = (await upNativeDocxRes.json()) as { file: { id: string } }
      const nativeShareRes = await fetch(`${base}/api/projects/${project.id}/shares`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'doc', fileId: nativeDocxFile.id }),
      })
      expect(nativeShareRes.status).toBe(201)
      const { token: nativeTok } = (await nativeShareRes.json()) as { token: string }
      const nativeExportRes = await fetch(`${base}/api/shares/${nativeTok}/export?format=docx`)
      expect(nativeExportRes.status).toBe(200)
      expect(nativeExportRes.headers.get('cache-control')).toBe('private, no-store')

      // 3. Passcode-protected README share + unlock + rate limit + cookie access + instant revoke
      const createPassShareRes = await fetch(`${base}/api/container/v1/projects/${project.id}/shares`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          scope: 'readme',
          passcode: '628901',
          expiresInHours: 24,
        }),
      })
      expect(createPassShareRes.status).toBe(201)
      const passShare = (await createPassShareRes.json()) as {
        share: { id: string; hasPasscode: boolean }
        token: string
      }
      expect(passShare.share.hasPasscode).toBe(true)

      // Locked public view returns minimal metadata ONLY (zero readme content, zero downloadUrl)
      const lockedViewRes = await fetch(`${base}/api/shares/${passShare.token}`)
      expect(lockedViewRes.status).toBe(200)
      const lockedView = (await lockedViewRes.json()) as Record<string, unknown>
      expect(lockedView.requiresPasscode).toBe(true)
      expect(lockedView.unlocked).toBe(false)
      expect(lockedView.readme).toBeUndefined()
      expect(lockedView.downloadUrl).toBeUndefined()

      // Content blocked with 403 before unlock
      expect((await fetch(`${base}/api/shares/${passShare.token}/content`)).status).toBe(403)

      // Brute-force wrong passcode -> 403 for 8 attempts, then 429 rate_limited + Retry-After on 9th!
      const attackerHdr = { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.77' }
      for (let i = 0; i < 8; i += 1) {
        const wrongRes = await fetch(`${base}/api/shares/${passShare.token}/unlock`, {
          method: 'POST',
          headers: attackerHdr,
          body: JSON.stringify({ passcode: '000000' }),
        })
        expect(wrongRes.status).toBe(403)
      }
      const rateLimitRes = await fetch(`${base}/api/shares/${passShare.token}/unlock`, {
        method: 'POST',
        headers: attackerHdr,
        body: JSON.stringify({ passcode: '628901' }),
      })
      expect(rateLimitRes.status).toBe(429)
      expect(rateLimitRes.headers.get('retry-after')).toBeTruthy()

      // Legitimate client IP unlocks cleanly -> gets shareAccessToken + HttpOnly SameSite=Lax cookie
      const unlockRes = await fetch(`${base}/api/shares/${passShare.token}/unlock`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.10' },
        body: JSON.stringify({ passcode: '628901' }),
      })
      expect(unlockRes.status).toBe(200)
      const setCookie = unlockRes.headers.get('set-cookie') ?? ''
      expect(setCookie).toContain('HttpOnly')
      expect(setCookie).toContain('SameSite=Lax')
      const unlockJson = (await unlockRes.json()) as {
        ok: true
        unlocked: true
        shareAccessToken: string
      }
      expect(unlockJson.unlocked).toBe(true)

      // Unlocked GET via header token AND content via Cookie both succeed!
      const unlockedViewRes = await fetch(`${base}/api/shares/${passShare.token}`, {
        headers: { 'X-Share-Access-Token': unlockJson.shareAccessToken },
      })
      expect(unlockedViewRes.status).toBe(200)
      const unlockedView = (await unlockedViewRes.json()) as {
        unlocked: boolean
        readme: { markdown: string }
      }
      expect(unlockedView.unlocked).toBe(true)
      expect(unlockedView.readme.markdown).toContain('2026 智算中心可研交付')

      const cookiePair = setCookie.split(';')[0]!
      const unlockedContentRes = await fetch(`${base}/api/shares/${passShare.token}/content`, {
        headers: { Cookie: cookiePair },
      })
      expect(unlockedContentRes.status).toBe(200)
      expect(await unlockedContentRes.text()).toContain('2026 智算中心可研交付')

      // Instant revoke -> 404 immediately even with valid previously-issued shareAccessToken!
      const revokeRes = await fetch(`${base}/api/projects/${project.id}/shares/${passShare.share.id}`, {
        method: 'DELETE',
        headers: hdrA,
      })
      expect(revokeRes.status).toBe(200)
      expect(await revokeRes.json()).toMatchObject({
        revoked: true,
        id: passShare.share.id,
        shareId: passShare.share.id,
      })
      expect(
        (
          await fetch(`${base}/api/shares/${passShare.token}`, {
            headers: { 'X-Share-Access-Token': unlockJson.shareAccessToken },
          })
        ).status,
      ).toBe(404)
      expect(
        (
          await fetch(`${base}/api/shares/${passShare.token}/content`, {
            headers: { Cookie: cookiePair },
          })
        ).status,
      ).toBe(404)
      expect((await fetch(`${base}/api/shares/nonexistent_token_abc`)).status).toBe(404)

      // 4. Expired link -> 410 Gone
      await runtime.store.pool.query(
        `UPDATE project_share_links SET expires_at = NOW() - INTERVAL '5 minutes' WHERE id = $1`,
        [docShare.share.id],
      )
      expect((await fetch(`${base}/api/shares/${docShare.token}`)).status).toBe(410)
      expect((await fetch(`${base}/api/shares/${docShare.token}/content`)).status).toBe(410)

      // 5. Strict `manual_release` working/ suppression (pilot safety for prj_8b829145-6c2)
      const pilotRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '人工把关试点项目', workflowMode: 'direct' }),
      })
      const { project: pilotProj } = (await pilotRes.json()) as { project: { id: string } }
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [pilotProj.id],
      )

      const upWorkRes = await fetch(`${base}/api/bridge/v1/projects/${pilotProj.id}/sandbox/files`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${bridgeToken}`,
          'Content-Type': 'text/markdown; charset=utf-8',
          'X-Sandbox-Area': 'working',
          'X-Sandbox-Path': encodeURIComponent('README.md'),
          'X-Sandbox-Filename': encodeURIComponent('README.md'),
        },
        body: Buffer.from('# SECRET WORKING README NEVER LEAK', 'utf8'),
      })
      expect(upWorkRes.status).toBe(201)
      const { file: workFile } = (await upWorkRes.json()) as { file: { id: string } }

      // Operator cannot create public doc share for working/ file under manual_release -> 403
      const opShareWorkRes = await fetch(`${base}/api/projects/${pilotProj.id}/shares`, {
        method: 'POST',
        headers: { ...hdrOp, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'doc', fileId: workFile.id }),
      })
      expect(opShareWorkRes.status).toBe(403)

      // README share on manual_release project MUST NOT leak working/README.md!
      const pilotReadmeShareRes = await fetch(`${base}/api/projects/${pilotProj.id}/shares`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'readme' }),
      })
      expect(pilotReadmeShareRes.status).toBe(201)
      const { token: pilotReadmeTok } = (await pilotReadmeShareRes.json()) as { token: string }
      const pubPilotReadme = (await (
        await fetch(`${base}/api/shares/${pilotReadmeTok}`)
      ).json()) as { readme: { source: string; markdown: string } }
      expect(pubPilotReadme.readme.source).toBe('generated')
      expect(pubPilotReadme.readme.markdown).not.toContain('SECRET WORKING README')

      // If a working/ doc share existed BEFORE project switched to manual_release, public reads STILL block it (404)!
      const autoWorkProjRes = await fetch(`${base}/api/container/v1/projects`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: '切换模式保护测试', workflowMode: 'direct' }),
      })
      const { project: autoWorkProj } = (await autoWorkProjRes.json()) as { project: { id: string } }
      const autoWorkFileRes = await fetch(
        `${base}/api/bridge/v1/projects/${autoWorkProj.id}/sandbox/files`,
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${bridgeToken}`,
            'Content-Type': 'text/markdown; charset=utf-8',
            'X-Sandbox-Area': 'working',
            'X-Sandbox-Path': encodeURIComponent('draft.md'),
            'X-Sandbox-Filename': encodeURIComponent('draft.md'),
          },
          body: Buffer.from('# INTERNAL DRAFT', 'utf8'),
        },
      )
      const { file: autoWorkFile } = (await autoWorkFileRes.json()) as { file: { id: string } }
      const workShareRes = await fetch(`${base}/api/projects/${autoWorkProj.id}/shares`, {
        method: 'POST',
        headers: { ...hdrA, 'Content-Type': 'application/json' },
        body: JSON.stringify({ scope: 'doc', fileId: autoWorkFile.id }),
      })
      expect(workShareRes.status).toBe(201)
      const { token: workShareTok } = (await workShareRes.json()) as { token: string }
      await runtime.store.pool.query(
        `UPDATE projects SET delivery_release_mode = 'manual_release' WHERE id = $1`,
        [autoWorkProj.id],
      )
      expect((await fetch(`${base}/api/shares/${workShareTok}`)).status).toBe(404)
      expect((await fetch(`${base}/api/shares/${workShareTok}/content`)).status).toBe(404)
    },
  )
})
