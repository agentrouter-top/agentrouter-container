// Thorough server test suite for XuZhang V5 Standalone `/changelog`, PR Release-Notes Parser,
// Operator Bridge Releases API, Signal-to-Release Coalescing (strictly 1 message per user),
// and Single-Source-of-Truth (SSOT) Live `release_ref` Thread Hydration.
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { gunzipSync } from 'node:zlib'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import type { AiAccessGateService } from './access-gate.ts'
import type { AuthService } from './auth.ts'
import type { StoreBusinessSyncReporter } from './business-sync.ts'
import type { RuntimeConfig } from './config.ts'
import { bootstrapSchema, createDatabasePool } from './db.ts'
import { createContainerRuntimeServer } from './http.ts'
import { startContainerRuntime } from './index.ts'
import {
  MANIFEST_RELEASES,
  seedDay1ReleasesWithQueryable,
} from './domains/releases/releases-seed.ts'
import {
  parseReleaseNotes,
  sanitizePublicReleaseText,
  sanitizeReleaseItems,
} from './release-notes-parser.ts'
import {
  BANNED_JARGON_RULES,
  DEFAULT_MANIFEST_PATH,
  buildReleaseEntryFromPr,
  findBannedJargon,
  publishManifestLive,
  validateChangelogManifest,
// @ts-expect-error ESM automation script verified directly in server suite
} from '../../../scripts/sync-changelog-manifest.mjs'
import type { ContainerStore } from './store.ts'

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
      `TRUNCATE TABLE signal_release_links, platform_releases,
                      platform_thread_messages, platform_threads, platform_signals CASCADE`,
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
  const rawConn = socketServer.getServerConn()
  const portMatch = rawConn.match(/:(\d+)$/)
  if (!portMatch) throw new Error(`Unexpected PGLiteSocketServer conn: ${rawConn}`)
  const databaseUrl = `postgres://postgres@127.0.0.1:${portMatch[1]}/postgres`
  return {
    databaseUrl,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!
    await fn().catch(() => {})
  }
})

async function startTestRuntime(envOverrides: Record<string, string> = {}) {
  const db = await createTestDatabase()
  cleanups.push(() => db.close())
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-releases-test-'))
  cleanups.push(() => rm(tmpDir, { recursive: true, force: true }))

  const runtime = await startContainerRuntime({
    DATABASE_URL: db.databaseUrl,
    STORAGE_DIR: path.join(tmpDir, 'storage'),
    HOST: '127.0.0.1',
    PORT: '0',
    AUTH_MODE: 'dev_header',
    BRIDGE_TOKEN: 'bridge-test-token-releases',
    OPERATOR_TOKEN: 'operator-test-token-releases',
    ADMIN_TOKEN: 'admin-test-token-releases',
    OPERATOR_SUBJECTS: 'op_alice',
    SSE_POLL_INTERVAL_MS: '60000',
    SSE_KEEPALIVE_INTERVAL_MS: '60000',
    AI_ACCESS_GATE_MODE: 'open',
    ...envOverrides,
  })
  cleanups.push(() => runtime.close())

  return {
    runtime,
    tmpDir,
    baseUrl: runtime.baseUrl,
    bridgeAuth: { Authorization: 'Bearer bridge-test-token-releases' },
    operatorAuth: { Authorization: 'Bearer operator-test-token-releases' },
    adminHeaderAuth: { 'X-Admin-Token': 'admin-test-token-releases' },
  }
}

// ========================================================================================================
// 1. Unit Tests: PR `Release-Notes:` Parser & Private-ID / PII Redaction
// ========================================================================================================

describe('release-notes-parser (public-safe PR markdown parser & redaction)', () => {
  it('extracts structured items from a Release-Notes: block while ignoring unrelated PR sections', () => {
    const prBody = `
## Summary
Internal refactor for gst_998877 and prj_abcdef12.

## Release-Notes:
- [feature] (#rel-83-excel) Excel 宽表支持拖拽列宽与无级缩放 — 拖动表头分隔线即可微调列宽，并支持 75%–150% 平滑缩放。
- [improvement] (#rel-83-speed) 切换长文档进入毫秒级响应 — 减少重复排版计算。
- [fix] (#rel-83-pagebreak) 修复跨页表格末行截断 — A4 纸面模式留白更稳定。

## Test Plan
- Ran vitest locally
`
    const res = parseReleaseNotes(prBody, { prNumber: 83 })
    expect(res.foundSection).toBe(true)
    expect(res.scrubApplied).toBe(false)
    expect(res.redactions).toEqual([])
    expect(res.rejectedItems).toEqual([])
    expect(res.items).toEqual([
      {
        anchorId: 'rel-83-excel',
        category: 'feature',
        title: 'Excel 宽表支持拖拽列宽与无级缩放',
        summary: '拖动表头分隔线即可微调列宽，并支持 75%–150% 平滑缩放。',
      },
      {
        anchorId: 'rel-83-speed',
        category: 'improvement',
        title: '切换长文档进入毫秒级响应',
        summary: '减少重复排版计算。',
      },
      {
        anchorId: 'rel-83-pagebreak',
        category: 'fix',
        title: '修复跨页表格末行截断',
        summary: 'A4 纸面模式留白更稳定。',
      },
    ])
  })

  it('strips accidental private IDs (gst_, prj_, fbk_, sig_, thr_) and redacts PII/secrets', () => {
    const prBody = `
Release-Notes:
- [fix] (#rel-84-table) 修复宽表挤压问题 (fbk_123456 / prj_abc987) — 响应 gst_user01 在 sig_9988aa 与 thr_7766bb 反馈的列宽问题，联系 alice@example.com 或 13812345678，密钥 sk-proj-superSecret999，路径 D:\\AgentTeam\\secret.env
- [feature] (#fbk_leak99) 私有锚点条目 — 应被直接拒绝进入公开更新日志
- [improvement] (#rel-84-clean) 优化首屏加载 — 无隐私字段。
`
    const res = parseReleaseNotes(prBody, { prNumber: 84 })
    expect(res.foundSection).toBe(true)
    expect(res.scrubApplied).toBe(true)
    // Private-ID anchor item (#fbk_leak99) MUST be strictly rejected
    expect(res.rejectedItems).toHaveLength(1)
    expect(res.rejectedItems[0]?.reason).toBe('private_id_in_anchor')

    expect(res.items).toHaveLength(2)
    const first = res.items[0]!
    expect(first.anchorId).toBe('rel-84-table')
    expect(first.title).toBe('修复宽表挤压问题')

    const serialized = JSON.stringify(res.items)
    for (const leaked of [
      'fbk_123456',
      'prj_abc987',
      'gst_user01',
      'sig_9988aa',
      'thr_7766bb',
      'fbk_leak99',
      'alice@example.com',
      '13812345678',
      'sk-proj-superSecret999',
      'D:\\AgentTeam\\secret.env',
    ]) {
      expect(serialized).not.toContain(leaked)
    }
    expect(res.redactions).toEqual(
      expect.arrayContaining([
        'private_id:fbk_',
        'private_id:prj_',
        'private_id:gst_',
        'private_id:sig_',
        'private_id:thr_',
        'private_id_anchor',
        'email',
        'phone',
        'api_key',
        'host_path',
      ]),
    )
  })

  it('rejects private IDs and PII in strict mode and rejects private anchors in structured items', () => {
    expect(() =>
      sanitizePublicReleaseText('修复 prj_secret123 问题', { strict: true, fieldName: 'title' }),
    ).toThrow(/unsafe_public_release_copy|forbidden private IDs/i)

    expect(() =>
      sanitizeReleaseItems([
        {
          anchorId: 'gst_bad_anchor',
          category: 'fix',
          title: '不应通过',
          summary: '测试',
        },
      ]),
    ).toThrow(/forbidden private ID/i)
  })

  it('synthesizes clean anchors when omitted and deduplicates colliding anchors', () => {
    const prBody = `
Release-Notes:
- [feature] (#rel-85-dup) 第一条功能 — 描述一
- [improvement] (#rel-85-dup) 第二条优化 — 描述二
* [fix] 无显式锚点的修复 – 支持 en-dash 与星号
`
    const res = parseReleaseNotes(prBody, { prNumber: 85 })
    expect(res.items.map((i) => i.anchorId)).toEqual(['rel-85-dup', 'rel-85-dup-2', 'rel-85-item-3'])
    expect(res.items[2]?.summary).toBe('支持 en-dash 与星号')
  })
})

// ========================================================================================================
// 2. Integration Tests: Day-1 Seed, Public `/api/changelog`, `/changelog` Route & Assets
// ========================================================================================================

describe('Standalone /changelog API, Boot-Time Manifest Sync & Static Page Serving', () => {
  it(
    'syncs the curated Dec 26-27 public manifest (preserving all 4 Day-1 releases verbatim) and filters by category/limit without auth',
    { timeout: 20_000 },
    async () => {
    const { baseUrl, runtime } = await startTestRuntime()

    // Public GET /api/changelog works with ZERO auth headers
    const res = await fetch(`${baseUrl}/api/changelog`)
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-cache')
    const data = (await res.json()) as {
      ok: boolean
      releases: Array<{
        id: string
        versionTag: string
        publishedAt: string
        title: string
        summary: string
        prNumber: number | null
        buildHash: string | null
        items: Array<{ anchorId: string; category: string; title: string; summary: string }>
      }>
    }
    expect(data.ok).toBe(true)
    expect(data.releases).toHaveLength(MANIFEST_RELEASES.length)
    expect(data.releases.length).toBe(12)
    expect(data.releases.map((r) => r.prNumber)).toEqual([108, 107, 103, 100, 98, 94, 92, 90, 82, 81, 80, 78])
    expect(data.releases.map((r) => r.id)).toEqual(MANIFEST_RELEASES.map((r) => r.id))

    // Day-1 releases preserved verbatim
    const rel82 = data.releases.find((r) => r.id === 'rel_20261226_pr82')!
    expect(rel82.versionTag).toBe('v2026.12.26 · 20:18')
    expect(rel82.buildHash).toBe('b3d6f39b0fba9163')
    expect(rel82.title).toBe('60fps 秒切文档与多文件极速响应')

    // Public-safety invariant: ZERO private IDs and ZERO banned jargon anywhere in live manifest payload
    const rawJson = JSON.stringify(data)
    expect(rawJson).not.toMatch(/\b(?:gst|prj|fbk|sig|thr|tmg|cust|usr)_[A-Za-z0-9]/i)
    for (const rel of data.releases) {
      expect(findBannedJargon(rel.title)).toEqual([])
      expect(findBannedJargon(rel.summary)).toEqual([])
      for (const item of rel.items) {
        expect(findBannedJargon(item.title)).toEqual([])
        expect(findBannedJargon(item.summary)).toEqual([])
      }
    }

    // Category filter: ?category=fix returns only fix items and omits releases with 0 fix items
    const fixRes = await fetch(`${baseUrl}/api/changelog?category=fix`)
    expect(fixRes.status).toBe(200)
    const fixData = (await fixRes.json()) as typeof data
    expect(fixData.releases.map((r) => r.prNumber)).toEqual([100, 92, 90, 82, 80, 78])
    for (const rel of fixData.releases) {
      expect(rel.items.length).toBeGreaterThan(0)
      expect(rel.items.every((it) => it.category === 'fix')).toBe(true)
    }

    // Category filter + limit returns newest feature release
    const featRes = await fetch(`${baseUrl}/api/changelog?category=feature&limit=1`)
    expect(featRes.status).toBe(200)
    const featData = (await featRes.json()) as typeof data
    expect(featData.releases).toHaveLength(1)
    expect(featData.releases[0]?.prNumber).toBe(108)
    expect(featData.releases[0]?.items.every((it) => it.category === 'feature')).toBe(true)

    // Invalid query params -> 400
    expect((await fetch(`${baseUrl}/api/changelog?category=invalid`)).status).toBe(400)
    expect((await fetch(`${baseUrl}/api/changelog?limit=0`)).status).toBe(400)
    expect((await fetch(`${baseUrl}/api/changelog`, { method: 'POST' })).status).toBe(405)

    // Idempotent re-bootstrap does not duplicate rows
    await bootstrapSchema(runtime.store.pool)
    const countRes = await runtime.store.pool.query(`SELECT COUNT(*)::int AS cnt FROM platform_releases`)
    expect(Number(countRes.rows[0]?.cnt)).toBe(MANIFEST_RELEASES.length)
  })

  it(
    'boot-time manifest upsert updates changed published copy idempotently while preserving operator rows, archived status, and signal_release_links',
    { timeout: 20_000 },
    async () => {
      const { baseUrl, operatorAuth, runtime } = await startTestRuntime()
      const pool = runtime.store.pool

      // 1. Insert a non-manifest operator release + link a customer signal to a manifest release
      const opRes = await fetch(`${baseUrl}/api/bridge/v1/releases`, {
        method: 'POST',
        headers: { ...operatorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rel_20261228_operator_custom',
          versionTag: 'v2026.12.28 · 10:00',
          title: '运营商定制发布',
          summary: '非 manifest 运营自定义发布条目，必须完整保留。',
          publishedAt: '2026-12-28T02:00:00.000Z',
          items: [{ anchorId: 'rel-op-1', category: 'improvement', title: '定制优化', summary: '保持存在' }],
          linkedSignals: [],
        }),
      })
      expect(opRes.status).toBe(201)

      await pool.query(
        `INSERT INTO signal_release_links (id, release_id, anchor_ids_json, signal_id, subject)
         VALUES ('srl_preserve_1', 'rel_20261227_pr108', '["rel-108-wechat-files"]'::jsonb, 'sig_preserve_1', 'cust_preserve')`,
      )
      // Archive one manifest release to verify boot upsert respects operator status changes
      await pool.query(`UPDATE platform_releases SET status = 'archived' WHERE id = 'rel_20261226_pr78'`)

      const beforeTsRes = await pool.query(`SELECT updated_at FROM platform_releases WHERE id = 'rel_20261227_pr108'`)
      const beforeTs = String(beforeTsRes.rows[0]!.updated_at)

      // 2. Re-running with identical manifest is a true no-op (updated_at unchanged)
      await seedDay1ReleasesWithQueryable(pool, MANIFEST_RELEASES)
      const sameTsRes = await pool.query(`SELECT updated_at FROM platform_releases WHERE id = 'rel_20261227_pr108'`)
      expect(String(sameTsRes.rows[0]!.updated_at)).toBe(beforeTs)

      // 3. Running with updated copy updates published manifest row, skips archived row, keeps operator row & signal_release_links!
      const modified = MANIFEST_RELEASES.map((rel) => {
        if (rel.id === 'rel_20261227_pr108') {
          return { ...rel, title: '微信助手双向联动与悬浮滚动条（文案修订）' }
        }
        if (rel.id === 'rel_20261226_pr78') {
          return { ...rel, title: '不应覆盖已归档条目' }
        }
        return rel
      })
      await seedDay1ReleasesWithQueryable(pool, modified)

      const updatedRow = (await pool.query(`SELECT title, status FROM platform_releases WHERE id = 'rel_20261227_pr108'`)).rows[0]!
      expect(updatedRow.title).toBe('微信助手双向联动与悬浮滚动条（文案修订）')
      expect(updatedRow.status).toBe('published')

      const archivedRow = (await pool.query(`SELECT title, status FROM platform_releases WHERE id = 'rel_20261226_pr78'`)).rows[0]!
      expect(archivedRow.status).toBe('archived')
      expect(archivedRow.title).toBe('首屏加载提速与旧版浏览器 PPTX 兼容保障')

      const opRow = (await pool.query(`SELECT id, title FROM platform_releases WHERE id = 'rel_20261228_operator_custom'`)).rows[0]
      expect(opRow?.title).toBe('运营商定制发布')

      const linkRow = (await pool.query(`SELECT id, signal_id FROM signal_release_links WHERE id = 'srl_preserve_1'`)).rows[0]
      expect(linkRow?.signal_id).toBe('sig_preserve_1')
    },
  )

  it(
    'serves GET /changelog fallback HTML when changelog.html is absent, and serves changelog.html + CSS/JS assets when present',
    { timeout: 20_000 },
    async () => {
      const startStaticOnlyServer = async (webDir: string): Promise<string> => {
        const srv = createContainerRuntimeServer({
          config: {
            port: 0,
            host: '127.0.0.1',
            webDir,
            authMode: 'dev_header',
            operatorSubjects: [],
            executionMode: 'local_bridge',
            containerAppId: 'test-changelog-static',
            aiAccessGate: { enabled: false },
            container: { id: 'bid-delivery-v1', version: '1.0.0' },
          } as unknown as RuntimeConfig,
          store: { pool: {} } as unknown as ContainerStore,
          auth: { authMode: 'dev_header' } as unknown as AuthService,
          accessGate: {} as unknown as AiAccessGateService,
          businessSyncReporter: {} as unknown as StoreBusinessSyncReporter,
        })
        const baseUrl = await srv.start()
        cleanups.push(() => srv.stop())
        return baseUrl
      }

      // 1. Minimal temp webDir without changelog.html -> safe fallback HTML (200 OK)
      const emptyWebDir = await mkdtemp(path.join(os.tmpdir(), 'ar-changelog-empty-web-'))
      cleanups.push(() => rm(emptyWebDir, { recursive: true, force: true }))

      const fallbackBaseUrl = await startStaticOnlyServer(emptyWebDir)
      const fbRes = await fetch(`${fallbackBaseUrl}/changelog`)
      expect(fbRes.status).toBe(200)
      expect(fbRes.headers.get('content-type')).toContain('text/html')
      expect(fbRes.headers.get('cache-control')).toBe('no-cache')
      const fbHtml = await fbRes.text()
      expect(fbHtml).toContain('/styles/changelog.css')
      expect(fbHtml).toContain('/features/v5-changelog/index.js')

      // HEAD /changelog works cleanly too
      const fbHead = await fetch(`${fallbackBaseUrl}/changelog`, { method: 'HEAD' })
      expect(fbHead.status).toBe(200)
      expect(await fbHead.text()).toBe('')

      // POST /changelog -> 405 Method Not Allowed
      const postRes = await fetch(`${fallbackBaseUrl}/changelog`, { method: 'POST' })
      expect(postRes.status).toBe(405)

      // 2. Populated temp webDir with changelog.html + assets -> serves real HTML & assets with gzip/ETag/304
      const populatedWebDir = await mkdtemp(path.join(os.tmpdir(), 'ar-changelog-real-web-'))
      cleanups.push(() => rm(populatedWebDir, { recursive: true, force: true }))
      await mkdir(path.join(populatedWebDir, 'styles'), { recursive: true })
      await mkdir(path.join(populatedWebDir, 'features', 'v5-changelog'), { recursive: true })
      await writeFile(
        path.join(populatedWebDir, 'changelog.html'),
        `<!doctype html><html><head><link rel="stylesheet" href="/styles/changelog.css" /></head><body><main id="cl-app"></main><script type="module" src="/features/v5-changelog/index.js"></script></body></html>`,
        'utf8',
      )
      await writeFile(
        path.join(populatedWebDir, 'styles', 'changelog.css'),
        `:root { --alabaster: #EFEFF5; }\nbody { background: var(--alabaster); }\n`,
        'utf8',
      )
      await writeFile(
        path.join(populatedWebDir, 'features', 'v5-changelog', 'index.js'),
        `export async function bootChangelog() { return fetch('/api/changelog'); }\n`,
        'utf8',
      )

      const realBaseUrl = await startStaticOnlyServer(populatedWebDir)
      const htmlRes = await fetch(`${realBaseUrl}/changelog`)
      expect(htmlRes.status).toBe(200)
      expect(htmlRes.headers.get('content-type')).toContain('text/html')
      expect(htmlRes.headers.get('cache-control')).toBe('no-cache')
      const htmlBody = await htmlRes.text()
      expect(htmlBody).toContain('id="cl-app"')
      const cssMatch = htmlBody.match(/href="(\/styles\/changelog\.css\?v=[a-f0-9]{16})"/)
      const jsMatch = htmlBody.match(/src="(\/features\/v5-changelog\/index\.js\?v=[a-f0-9]{16})"/)
      expect(cssMatch?.[1]).toBeTruthy()
      expect(jsMatch?.[1]).toBeTruthy()

      // Assets under /styles/changelog.css and /features/v5-changelog/index.js are publicly served
      const cssRes = await fetch(`${realBaseUrl}${cssMatch![1]}`)
      expect(cssRes.status).toBe(200)
      expect(cssRes.headers.get('content-type')).toContain('text/css')
      expect(cssRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(await cssRes.text()).toContain('--alabaster')

      const jsRes = await fetch(`${realBaseUrl}${jsMatch![1]}`)
      expect(jsRes.status).toBe(200)
      expect(jsRes.headers.get('content-type')).toContain('application/javascript')
      expect(jsRes.headers.get('cache-control')).toBe('public, max-age=31536000, immutable')
      expect(await jsRes.text()).toContain('bootChangelog')

      // 304 Not Modified on /changelog ETag
      const etag = htmlRes.headers.get('etag')
      expect(etag).toBeTruthy()
      const html304 = await fetch(`${realBaseUrl}/changelog`, {
        headers: { 'If-None-Match': etag! },
      })
      expect(html304.status).toBe(304)

      // Verify raw gzip encoding works on /changelog (using node:http so gzip bytes are not auto-decompressed)
      const gzipRaw = await new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: Buffer }>(
        (resolve, reject) => {
          const parsedUrl = new URL(`${realBaseUrl}/changelog`)
          const req = http.request(
            {
              hostname: parsedUrl.hostname,
              port: Number(parsedUrl.port),
              path: parsedUrl.pathname,
              method: 'GET',
              headers: { 'Accept-Encoding': 'gzip' },
            },
            (res) => {
              const chunks: Buffer[] = []
              res.on('data', (chunk: Buffer) => chunks.push(chunk))
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks) }),
              )
            },
          )
          req.on('error', reject)
          req.end()
        },
      )
      expect(gzipRaw.status).toBe(200)
      expect(gzipRaw.headers['content-encoding']).toBe('gzip')
      expect(gunzipSync(gzipRaw.body).toString('utf8')).toContain('id="cl-app"')
    },
  )
})

// ========================================================================================================
// 3. Integration Tests: Bridge Release Publishing, 3->1 Coalescing, Idempotency & Live SSOT Hydration
// ========================================================================================================

describe('Bridge Releases API, Signal Coalescing (3->1) & Live SSOT release_ref Hydration', () => {
  it(
    'enforces bridge auth, coalesces 3 overlapping signals for 1 user into strictly 1 release_ref message, is idempotent on re-run, and resolves signals',
    { timeout: 20_000 },
    async () => {
    const { baseUrl, bridgeAuth, operatorAuth, adminHeaderAuth, runtime } = await startTestRuntime()

    // 1. Auth enforcement on /api/bridge/v1/releases* (P0 privilege separation: BRIDGE_TOKEN strictly rejected 403!)
    expect((await fetch(`${baseUrl}/api/bridge/v1/releases`, { method: 'POST' })).status).toBe(401)
    expect(
      (
        await fetch(`${baseUrl}/api/bridge/v1/releases`, {
          method: 'POST',
          headers: { Authorization: 'Bearer invalid-token', 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(401)
    expect(
      (
        await fetch(`${baseUrl}/api/bridge/v1/releases`, {
          method: 'POST',
          headers: { ...bridgeAuth, 'Content-Type': 'application/json' },
          body: '{}',
        })
      ).status,
    ).toBe(403)
    expect(
      (await fetch(`${baseUrl}/api/bridge/v1/releases`, { headers: adminHeaderAuth })).status,
    ).toBe(200)

    // 2. Emit 3 overlapping platform_signals for user `cust_luo` + 1 signal for `cust_chen`
    const emitSignal = async (subject: string, title: string) => {
      const r = await fetch(`${baseUrl}/api/bridge/v1/signals`, {
        method: 'POST',
        headers: { ...adminHeaderAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          topic: 'user.feedback',
          severity: 'medium',
          subject,
          title,
          summary: `${title} 的详细反馈`,
        }),
      })
      expect(r.status).toBe(201)
      return ((await r.json()) as { signal: { id: string; status: string } }).signal
    }

    const sigLuo1 = await emitSignal('cust_luo', 'Excel 宽表太窄看不清')
    const sigLuo2 = await emitSignal('cust_luo', 'Excel 希望支持拖拽列宽和缩放')
    const sigLuo3 = await emitSignal('cust_luo', '长文档希望一键全屏或新标签页打开')
    const sigChen1 = await emitSignal('cust_chen', '长文档全屏查看建议')

    // Also create an existing open feedback thread for `cust_chen` to verify reuse of open thread
    const existingChenThrRes = await fetch(`${baseUrl}/api/container/v1/threads`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_chen' },
      body: JSON.stringify({
        kind: 'feedback',
        title: '全屏阅读体验建议',
        body: '希望能支持全屏打开长文档',
      }),
    })
    expect(existingChenThrRes.status).toBe(201)
    const existingChenThreadId = (
      (await existingChenThrRes.json()) as { thread: { id: string } }
    ).thread.id

    // 3. Publish release via PR markdown body (with accidental private IDs that must be stripped)
    //    + 3 overlapping signals for cust_luo + 1 signal for cust_chen + resolveSignals: true
    const publishPayload = {
      id: 'rel_20261226_pr83',
      versionTag: 'v2026.12.26 · 21:30',
      title: '宽表列宽自由拖拽与全屏专注预览 (prj_leak01)',
      summary: '回应宽表与长文审阅高频诉求，gst_leak02 已自动剥离。',
      publishedAt: '2026-12-26T13:30:00.000Z',
      prNumber: 83,
      buildHash: 'deadbeef12345678',
      prBody: `
## Release-Notes:
- [feature] (#rel-83-excel) Excel 宽表支持拖拽列宽与缩放 (fbk_leak03) — 直接拖动表头分隔线即可微调列宽并支持 75%–150% 缩放。
- [feature] (#rel-83-fullscreen) 文档与表格一键全屏及新标签页展开 — 预览区右上角新增全屏专注入口。
- [fix] (#rel-83-minor) 修复工具栏微抖动 — 切换文档更稳。
`,
      linkedSignals: [
        {
          signalId: sigLuo1.id,
          feedbackId: 'fbk_luo_1',
          subject: 'cust_luo',
          anchorIds: ['rel-83-excel'],
        },
        {
          signalId: sigLuo2.id,
          feedbackId: 'fbk_luo_2',
          subject: 'cust_luo',
          anchorIds: ['rel-83-excel'],
        },
        {
          signalId: sigLuo3.id,
          feedbackId: 'fbk_luo_3',
          subject: 'cust_luo',
          anchorIds: ['rel-83-fullscreen'],
        },
        {
          signalId: sigChen1.id,
          subject: 'cust_chen',
          anchorIds: ['rel-83-fullscreen'],
        },
      ],
      resolveSignals: true,
    }

    const pubRes1 = await fetch(`${baseUrl}/api/bridge/v1/releases`, {
      method: 'POST',
      headers: {
        ...operatorAuth,
        'Content-Type': 'application/json',
        'X-Agent-Id': 'release-captain',
      },
      body: JSON.stringify(publishPayload),
    })
    expect(pubRes1.status).toBe(201)
    const pub1 = (await pubRes1.json()) as {
      ok: boolean
      created: boolean
      release: { id: string; title: string; summary: string; versionTag: string; items: Array<{ anchorId: string; title: string }> }
      links: Array<{ signalId: string; subject: string; threadId: string; notifiedMessageId: string }>
      notifications: Array<{
        subject: string
        threadId: string
        messageId: string
        anchorIds: string[]
        signalIds: string[]
        created: boolean
        threadCreated: boolean
      }>
      resolvedSignals: Array<{ id: string; status: string }>
      scrubApplied: boolean
    }

    expect(pub1.ok).toBe(true)
    expect(pub1.created).toBe(true)
    expect(pub1.scrubApplied).toBe(true)
    expect(JSON.stringify(pub1.release)).not.toContain('prj_leak01')
    expect(JSON.stringify(pub1.release)).not.toContain('gst_leak02')
    expect(JSON.stringify(pub1.release)).not.toContain('fbk_leak03')

    // 4 signal_release_links rows inserted (3 for cust_luo, 1 for cust_chen)
    expect(pub1.links).toHaveLength(4)
    expect(pub1.notifications).toHaveLength(2)

    const luoNotif = pub1.notifications.find((n) => n.subject === 'cust_luo')!
    const chenNotif = pub1.notifications.find((n) => n.subject === 'cust_chen')!
    expect(luoNotif.created).toBe(true)
    expect(luoNotif.threadCreated).toBe(true)
    expect(luoNotif.signalIds).toEqual([sigLuo1.id, sigLuo2.id, sigLuo3.id])
    expect(luoNotif.anchorIds).toEqual(['rel-83-excel', 'rel-83-fullscreen'])

    // cust_chen reused their existing open feedback thread!
    expect(chenNotif.created).toBe(true)
    expect(chenNotif.threadCreated).toBe(false)
    expect(chenNotif.threadId).toBe(existingChenThreadId)
    expect(chenNotif.anchorIds).toEqual(['rel-83-fullscreen'])

    // All 3 links for cust_luo share the exact same coalesced threadId & notifiedMessageId
    const luoLinks = pub1.links.filter((l) => l.subject === 'cust_luo')
    expect(luoLinks).toHaveLength(3)
    expect(new Set(luoLinks.map((l) => l.notifiedMessageId)).size).toBe(1)
    expect(luoLinks[0]?.notifiedMessageId).toBe(luoNotif.messageId)

    // Verify all 4 platform_signals are now 'resolved'
    expect(pub1.resolvedSignals).toHaveLength(4)
    const sigCheck = await runtime.store.pool.query(
      `SELECT id, status FROM platform_signals WHERE id = ANY($1::text[])`,
      [[sigLuo1.id, sigLuo2.id, sigLuo3.id, sigChen1.id]],
    )
    expect(sigCheck.rows.every((r) => r.status === 'resolved')).toBe(true)

    // Fetch cust_luo's thread messages -> MUST have STRICTLY 1 platform_agent message with release_ref + action_gate
    const luoMsgsRes = await fetch(
      `${baseUrl}/api/container/v1/threads/${luoNotif.threadId}/messages`,
      { headers: { 'X-Subject': 'cust_luo' } },
    )
    expect(luoMsgsRes.status).toBe(200)
    const luoMsgsData = (await luoMsgsRes.json()) as {
      thread: { id: string; status: string; unreadByUserCount: number }
      messages: Array<{
        id: string
        authorRole: string
        body: string
        richBlocks: Array<Record<string, unknown>>
      }>
    }
    expect(luoMsgsData.thread.status).toBe('awaiting_user')
    expect(luoMsgsData.thread.unreadByUserCount).toBe(1)
    expect(luoMsgsData.messages).toHaveLength(1)

    const notifMsg = luoMsgsData.messages[0]!
    expect(notifMsg.authorRole).toBe('platform_agent')
    expect(notifMsg.richBlocks).toHaveLength(2)

    const releaseRef = notifMsg.richBlocks[0]!
    expect(releaseRef).toMatchObject({
      type: 'release_ref',
      releaseId: 'rel_20261226_pr83',
      versionTag: 'v2026.12.26 · 21:30',
      releaseTitle: '宽表列宽自由拖拽与全屏专注预览',
      anchorIds: ['rel-83-excel', 'rel-83-fullscreen'],
      url: '/changelog#rel-83-excel',
    })
    expect((releaseRef.items as Array<{ anchorId: string }>).map((i) => i.anchorId)).toEqual([
      'rel-83-excel',
      'rel-83-fullscreen',
    ])

    const actionGate = notifMsg.richBlocks[1]!
    expect(actionGate).toMatchObject({
      type: 'action_gate',
      prompt: '此更新已上线，刷新页面即可体验',
      actions: [
        { id: 'refresh_now', label: '刷新立即体验', style: 'primary' },
        { id: 'confirm_resolved', label: '确认已解决', style: 'secondary' },
        { id: 'follow_up', label: '仍有问题继续补充', style: 'ghost' },
      ],
    })

    // 4. IDEMPOTENT RE-RUN of the exact same POST /api/bridge/v1/releases -> ZERO duplicates!
    const pubRes2 = await fetch(`${baseUrl}/api/bridge/v1/releases`, {
      method: 'POST',
      headers: { ...operatorAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify(publishPayload),
    })
    expect(pubRes2.status).toBe(200)
    const pub2 = (await pubRes2.json()) as typeof pub1
    expect(pub2.created).toBe(false)
    expect(pub2.links).toHaveLength(4)
    expect(pub2.resolvedSignals).toHaveLength(0)
    expect(pub2.notifications.every((n) => n.created === false)).toBe(true)

    const luoMsgsAfterRerun = (await (
      await fetch(`${baseUrl}/api/container/v1/threads/${luoNotif.threadId}/messages`, {
        headers: { 'X-Subject': 'cust_luo' },
      })
    ).json()) as typeof luoMsgsData
    expect(luoMsgsAfterRerun.messages).toHaveLength(1)
    expect(luoMsgsAfterRerun.thread.unreadByUserCount).toBe(1)

    const luoThreadsList = (await (
      await fetch(`${baseUrl}/api/container/v1/threads`, {
        headers: { 'X-Subject': 'cust_luo' },
      })
    ).json()) as { threads: Array<{ id: string }> }
    expect(luoThreadsList.threads).toHaveLength(1)

    // 5. LIVE SSOT HYDRATION: PATCH /api/bridge/v1/releases/:id updates BOTH /api/changelog AND Comms Modal citations immediately!
    const patchRes = await fetch(`${baseUrl}/api/bridge/v1/releases/rel_20261226_pr83`, {
      method: 'PATCH',
      headers: { ...operatorAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        versionTag: 'v2026.12.26 · 21:35',
        title: '宽表拖拽缩放与全屏专注阅读（润色版）',
        itemPatches: [
          {
            anchorId: 'rel-83-excel',
            title: 'Excel 宽表自由拖拽列宽、双击自适应与 75%–150% 无级缩放 (sig_should_strip)',
            summary: '彻底告别宽表拥挤，精细核对每一列指标。',
          },
        ],
      }),
    })
    expect(patchRes.status).toBe(200)
    const patched = (await patchRes.json()) as { ok: boolean; scrubApplied: boolean; release: { title: string } }
    expect(patched.ok).toBe(true)
    expect(patched.scrubApplied).toBe(true)

    // Verify GET /api/changelog shows the new copy immediately (and zero sig_should_strip)
    const clAfterPatch = (await (await fetch(`${baseUrl}/api/changelog`)).json()) as {
      releases: Array<{ id: string; versionTag: string; title: string; items: Array<{ anchorId: string; title: string; summary: string }> }>
    }
    const rel83Public = clAfterPatch.releases.find((r) => r.id === 'rel_20261226_pr83')!
    expect(rel83Public.versionTag).toBe('v2026.12.26 · 21:35')
    expect(rel83Public.title).toBe('宽表拖拽缩放与全屏专注阅读（润色版）')
    const excelPublic = rel83Public.items.find((i) => i.anchorId === 'rel-83-excel')!
    expect(excelPublic.title).toBe('Excel 宽表自由拖拽列宽、双击自适应与 75%–150% 无级缩放')
    expect(excelPublic.title).not.toContain('sig_should_strip')

    // Verify GET /api/container/v1/threads/:id/messages LIVE HYDRATES the exact new copy!
    const hydratedMsgs = (await (
      await fetch(`${baseUrl}/api/container/v1/threads/${luoNotif.threadId}/messages`, {
        headers: { 'X-Subject': 'cust_luo' },
      })
    ).json()) as typeof luoMsgsData
    const hydratedRef = hydratedMsgs.messages[0]!.richBlocks[0]!
    expect(hydratedRef.versionTag).toBe('v2026.12.26 · 21:35')
    expect(hydratedRef.releaseTitle).toBe('宽表拖拽缩放与全屏专注阅读（润色版）')
    const hydratedExcel = (hydratedRef.items as Array<{ anchorId: string; title: string; summary: string }>).find(
      (i) => i.anchorId === 'rel-83-excel',
    )!
    expect(hydratedExcel.title).toBe('Excel 宽表自由拖拽列宽、双击自适应与 75%–150% 无级缩放')
    expect(hydratedExcel.summary).toBe('彻底告别宽表拥挤，精细核对每一列指标。')

    // 6. GRACEFUL FALLBACK AFTER RELEASE DELETION: deleting platform_releases row never crashes thread fetch!
    await runtime.store.pool.query(`DELETE FROM platform_releases WHERE id = $1`, ['rel_20261226_pr83'])
    const fallbackMsgsRes = await fetch(
      `${baseUrl}/api/container/v1/threads/${luoNotif.threadId}/messages`,
      { headers: { 'X-Subject': 'cust_luo' } },
    )
    expect(fallbackMsgsRes.status).toBe(200)
    const fallbackMsgs = (await fallbackMsgsRes.json()) as typeof luoMsgsData
    const snapshotRef = fallbackMsgs.messages[0]!.richBlocks[0]!
    expect(snapshotRef.type).toBe('release_ref')
    expect(snapshotRef.releaseId).toBe('rel_20261226_pr83')
    // Falls back gracefully to stored snapshot from message creation time
    expect(snapshotRef.versionTag).toBe('v2026.12.26 · 21:30')
    expect(snapshotRef.releaseTitle).toBe('宽表列宽自由拖拽与全屏专注预览')
    expect((snapshotRef.items as Array<{ anchorId: string }>).map((i) => i.anchorId)).toEqual([
      'rel-83-excel',
      'rel-83-fullscreen',
    ])

    // PATCH on nonexistent release -> 404
    const patch404 = await fetch(`${baseUrl}/api/bridge/v1/releases/rel_does_not_exist`, {
      method: 'PATCH',
      headers: { ...operatorAuth, 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'nope' }),
    })
    expect(patch404.status).toBe(404)

    // Cross-user isolation: another customer CANNOT fetch cust_luo's release_ref thread -> 403
    const crossUserRes = await fetch(
      `${baseUrl}/api/container/v1/threads/${luoNotif.threadId}/messages`,
      { headers: { 'X-Subject': 'cust_other' } },
    )
    expect(crossUserRes.status).toBe(403)
  })

  it(
    'hides draft releases from public /api/changelog until published via PATCH',
    { timeout: 20_000 },
    async () => {
      const { baseUrl, operatorAuth } = await startTestRuntime()

      const draftRes = await fetch(`${baseUrl}/api/bridge/v1/releases`, {
        method: 'POST',
        headers: { ...operatorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rel_20261226_pr84_draft',
          versionTag: 'v2026.12.26 · 22:00',
          title: '草稿版本不应提前公开',
          summary: '待灰度验证后正式发布。',
          prNumber: 84,
          status: 'draft',
          items: [
            {
              anchorId: 'rel-84-draft-item',
              category: 'feature',
              title: '草稿特性',
              summary: '草稿摘要',
            },
          ],
        }),
      })
      expect(draftRes.status).toBe(201)

      // Public /api/changelog MUST NOT show draft release
      const pubBefore = (await (await fetch(`${baseUrl}/api/changelog`)).json()) as {
        releases: Array<{ id: string }>
      }
      expect(pubBefore.releases.some((r) => r.id === 'rel_20261226_pr84_draft')).toBe(false)

      // Operator GET /api/bridge/v1/releases?status=draft DOES see it
      const bridgeDrafts = (await (
        await fetch(`${baseUrl}/api/bridge/v1/releases?status=draft`, { headers: operatorAuth })
      ).json()) as { releases: Array<{ id: string; status: string }> }
      expect(bridgeDrafts.releases.map((r) => r.id)).toEqual(['rel_20261226_pr84_draft'])

      // Publish via PATCH -> immediately visible on /api/changelog
      const pubPatch = await fetch(`${baseUrl}/api/bridge/v1/releases/rel_20261226_pr84_draft`, {
        method: 'PATCH',
        headers: { ...operatorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'published' }),
      })
      expect(pubPatch.status).toBe(200)

      const pubAfter = (await (await fetch(`${baseUrl}/api/changelog`)).json()) as {
        releases: Array<{ id: string }>
      }
      expect(pubAfter.releases.some((r) => r.id === 'rel_20261226_pr84_draft')).toBe(true)
    },
  )

  it(
    'attaches private per-user myMatchedAnchors & myLatestMatchedAnchors on GET /api/changelog with private no-store + Vary: Cookie and zero cross-user PII leaks',
    { timeout: 20_000 },
    async () => {
      const { baseUrl, operatorAuth } = await startTestRuntime()

      // Publish a newest release (PR #85) with signals linked ONLY to User A (`cust_user_a`)
      // and link an older Day-1 release (PR #81) to User A as well, while User B (`cust_user_b`) has ZERO links.
      const pubNewest = await fetch(`${baseUrl}/api/bridge/v1/releases`, {
        method: 'POST',
        headers: { ...operatorAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: 'rel_20261226_pr85',
          versionTag: 'v2026.12.28 · 22:15',
          title: '更新日志个性化反馈标记上线',
          summary: '支持为提交过建议的用户静默高亮对应已上线条目。',
          publishedAt: '2026-12-28T14:15:00.000Z',
          prNumber: 85,
          items: [
            {
              anchorId: 'rel-85-badge',
              category: 'feature',
              title: '更新提醒支持个人反馈命中提示',
              summary: '仅对反馈提交者本人展示已上线标记。',
            },
            {
              anchorId: 'rel-85-typography',
              category: 'improvement',
              title: '采用 54px 无框左分类列排版',
              summary: '单栏阅读更清爽。',
            },
            {
              anchorId: 'rel-85-fix',
              category: 'fix',
              title: '修复长列表滚轮回弹',
              summary: '滚动更平稳。',
            },
          ],
          linkedSignals: [
            {
              signalId: 'sig_usera_1',
              feedbackId: 'fbk_usera_1',
              subject: 'cust_user_a',
              anchorIds: ['rel-85-typography', 'rel-85-badge'],
            },
            {
              signalId: 'sig_usera_2',
              feedbackId: 'fbk_usera_2',
              subject: 'cust_user_a',
              anchorIds: ['rel-85-badge'],
            },
          ],
        }),
      })
      expect(pubNewest.status).toBe(201)

      // Mint a real signed session cookie for User A to verify Cookie-based session resolution too
      const sessRes = await fetch(`${baseUrl}/api/container/v1/auth/session`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subject: 'cust_user_a', name: 'SecretCustomerNameA' }),
      })
      expect(sessRes.status).toBe(200)
      const setCookie = sessRes.headers.get('set-cookie') ?? ''
      const cookiePair = setCookie.split(';')[0] ?? ''
      expect(cookiePair).toContain('ar_session=')

      type ChangelogResp = {
        ok: boolean
        myLatestMatchedAnchors: string[]
        releases: Array<{ id: string; myMatchedAnchors: string[] }>
      }

      const parseVaryTokens = (res: Response): string[] =>
        (res.headers.get('vary') ?? '')
          .split(',')
          .map((token) => token.trim().toLowerCase())
          .filter(Boolean)

      // 1. User A (authenticated via signed session cookie): sees ONLY User A's matched anchors
      const resUserA = await fetch(`${baseUrl}/api/changelog`, {
        headers: { Cookie: cookiePair },
      })
      expect(resUserA.status).toBe(200)
      expect(resUserA.headers.get('cache-control')).toBe('private, no-store')
      expect(parseVaryTokens(resUserA)).toContain('cookie')
      const bodyUserA = (await resUserA.json()) as ChangelogResp
      expect(bodyUserA.ok).toBe(true)
      // Ordered in canonical release.items order & deduplicated
      expect(bodyUserA.myLatestMatchedAnchors).toEqual(['rel-85-badge', 'rel-85-typography'])
      const rel85A = bodyUserA.releases.find((r) => r.id === 'rel_20261226_pr85')!
      expect(rel85A.myMatchedAnchors).toEqual(['rel-85-badge', 'rel-85-typography'])
      const rel82A = bodyUserA.releases.find((r) => r.id === 'rel_20261226_pr82')!
      expect(rel82A.myMatchedAnchors).toEqual([])

      // Zero PII or internal IDs leak into User A's response
      const rawUserA = JSON.stringify(bodyUserA)
      for (const forbidden of [
        'cust_user_a',
        'SecretCustomerNameA',
        'sig_usera_1',
        'sig_usera_2',
        'fbk_usera_1',
        'fbk_usera_2',
      ]) {
        expect(rawUserA).not.toContain(forbidden)
      }

      // 2. User B (authenticated via X-Subject): sees [] everywhere, NEVER User A's badges
      const resUserB = await fetch(`${baseUrl}/api/changelog`, {
        headers: { 'X-Subject': 'cust_user_b', 'X-Subject-Name': 'SecretCustomerNameB' },
      })
      expect(resUserB.status).toBe(200)
      expect(resUserB.headers.get('cache-control')).toBe('private, no-store')
      expect(parseVaryTokens(resUserB)).toContain('cookie')
      const bodyUserB = (await resUserB.json()) as ChangelogResp
      expect(bodyUserB.myLatestMatchedAnchors).toEqual([])
      expect(bodyUserB.releases.every((r) => r.myMatchedAnchors.length === 0)).toBe(true)
      expect(JSON.stringify(bodyUserB)).not.toContain('cust_user_a')
      expect(JSON.stringify(bodyUserB)).not.toContain('cust_user_b')
      expect(JSON.stringify(bodyUserB)).not.toContain('SecretCustomerName')

      // 3. Anonymous caller: HTTP 200, public cache header (`no-cache`), [] everywhere
      const resAnon = await fetch(`${baseUrl}/api/changelog`)
      expect(resAnon.status).toBe(200)
      expect(resAnon.headers.get('cache-control')).toBe('no-cache')
      expect(parseVaryTokens(resAnon)).not.toContain('cookie')
      const bodyAnon = (await resAnon.json()) as ChangelogResp
      expect(bodyAnon.myLatestMatchedAnchors).toEqual([])
      expect(bodyAnon.releases.every((r) => r.myMatchedAnchors.length === 0)).toBe(true)
      expect(JSON.stringify(bodyAnon)).not.toMatch(/\b(?:cust|gst|prj|fbk|sig|thr)_[A-Za-z0-9]/i)

      // 4. Category filter preserves top-level myLatestMatchedAnchors for User A while filtering per-release myMatchedAnchors to matching items
      const resUserAFix = await fetch(`${baseUrl}/api/changelog?category=feature`, {
        headers: { Cookie: cookiePair },
      })
      expect(resUserAFix.status).toBe(200)
      expect(resUserAFix.headers.get('cache-control')).toBe('private, no-store')
      const bodyUserAFix = (await resUserAFix.json()) as ChangelogResp
      expect(bodyUserAFix.myLatestMatchedAnchors).toEqual(['rel-85-badge', 'rel-85-typography'])
      expect(bodyUserAFix.releases[0]?.id).toBe('rel_20261226_pr85')
      expect(bodyUserAFix.releases[0]?.myMatchedAnchors).toEqual(['rel-85-badge'])
    },
  )
})

// ========================================================================================================
// 4. Sync Automation & CI Guard Tests (`scripts/sync-changelog-manifest.mjs`)
// ========================================================================================================

describe('sync-changelog-manifest.mjs (--check, --from-pr & --publish-live)', () => {
  it('validates the checked-in releases-manifest.json and rejects banned jargon, private IDs, duplicates, and bad order', () => {
    const okRes = validateChangelogManifest({ schemaVersion: 1, releases: MANIFEST_RELEASES })
    expect(okRes.ok).toBe(true)
    expect(okRes.errors).toEqual([])

    // Every single banned jargon term MUST be caught
    for (const rule of BANNED_JARGON_RULES as Array<{ label: string }>) {
      expect(findBannedJargon(`测试文案包含 ${rule.label} 术语`).length).toBeGreaterThan(0)
    }
    expect(findBannedJargon('参考 PR #108 优化')).toContain('internal PR number')
    expect(findBannedJargon('修改 apps/container-runtime/server/index.ts')).toContain('internal repo path')

    // Rejects banned jargon, private IDs, duplicate anchors, and reversed chronological order
    const badManifest = {
      schemaVersion: 1,
      releases: [
        {
          id: 'rel_20261226_pr80',
          versionTag: 'v2026.12.26 · 19:07',
          publishedAt: '2026-12-26T11:07:00.000Z',
          title: '引入 IndexedDB 与 ASR 沙箱通道',
          summary: '包含 gst_secret01 与 k3s 术语',
          prNumber: 80,
          buildHash: 'abc1234',
          status: 'published',
          items: [
            { anchorId: 'dup-anchor', category: 'feature', title: '测试 Token 租约', summary: '使用 PGlite 与 Gotenberg' },
            { anchorId: 'dup-anchor', category: 'fix', title: '重复锚点', summary: '使用 agent:// Mesh' },
          ],
        },
        {
          id: 'rel_20261226_pr82',
          versionTag: 'v2026.12.26 · 20:18',
          publishedAt: '2026-12-26T12:18:00.000Z',
          title: '顺序倒挂的更新',
          summary: '时间戳晚于前一条',
          prNumber: 82,
          buildHash: 'def5678',
          status: 'published',
          items: [{ anchorId: 'rel-82-ok', category: 'improvement', title: '干净条目', summary: '正常描述' }],
        },
      ],
    }
    const badRes = validateChangelogManifest(badManifest)
    expect(badRes.ok).toBe(false)
    expect(badRes.errors.join('\n')).toMatch(/IndexedDB|ASR|沙箱|通道/)
    expect(badRes.errors.join('\n')).toMatch(/private_id:gst_|forbidden private IDs/i)
    expect(badRes.errors.join('\n')).toMatch(/duplicate anchorId/)
    expect(badRes.errors.join('\n')).toMatch(/out of descending chronological order/)
    expect(badRes.errors.join('\n')).toMatch(/Missing required Day-1 release/)
  })

  it('builds a valid public manifest entry from PR Release-Notes: and rejects jargon/private IDs', () => {
    const cleanEntry = buildReleaseEntryFromPr({
      number: 120,
      title: 'feat(ui): 表格导出与目录搜索体验升级',
      mergedAt: '2026-12-28T03:30:00Z',
      mergeCommit: { oid: '1234567890abcdef' },
      body: `
Release-Title: 表格导出与目录快速定位升级
Release-Summary: 让日常整理项目文件与交付表格更顺手。

## Release-Notes:
- [feature] (#rel-120-export) 支持一键导出标准格式表格 — 保留合并单元格与列宽比例。
- [fix] (#rel-120-scroll) 修复长目录滚动定位偏差 — 切换文件更顺滑。
`,
    })
    expect(cleanEntry.id).toBe('rel_20261228_pr120')
    expect(cleanEntry.versionTag).toBe('v2026.12.28 · 11:30')
    expect(cleanEntry.buildHash).toBe('1234567')
    expect(cleanEntry.items).toHaveLength(2)

    expect(() =>
      buildReleaseEntryFromPr({
        number: 121,
        title: 'feat: unsafe jargon',
        mergedAt: '2026-12-28T04:00:00Z',
        body: `Release-Notes:\n- [feature] (#rel-121-bad) 升级 Webhook 与 iLink 长轮询连接器 — 使用 WAV 分片。`,
      }),
    ).toThrow(/failed public-copy gate/i)
  })

  it(
    'publishes manifest idempotently via --publish-live with linkedSignals: [] and zero notifications/threads',
    { timeout: 20_000 },
    async () => {
      const { baseUrl, runtime } = await startTestRuntime()
      const pool = runtime.store.pool

      // Clear seeded rows to simulate an older Dev DB stuck on only the 4 Day-1 releases
      await pool.query(
        `DELETE FROM platform_releases WHERE id NOT IN ('rel_20261226_pr82', 'rel_20261226_pr81', 'rel_20261226_pr80', 'rel_20261226_pr78')`,
      )
      expect(Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM platform_releases`)).rows[0]!.cnt)).toBe(4)

      // BRIDGE_TOKEN MUST be rejected (HTTP 403)
      await expect(
        publishManifestLive({
          manifestPath: DEFAULT_MANIFEST_PATH,
          bridgeUrl: baseUrl,
          bridgeToken: 'bridge-test-token-releases',
        }),
      ).rejects.toThrow(/HTTP 403/)

      const firstRun = await publishManifestLive({
        manifestPath: DEFAULT_MANIFEST_PATH,
        bridgeUrl: baseUrl,
        bridgeToken: 'operator-test-token-releases',
      })
      expect(firstRun).toHaveLength(MANIFEST_RELEASES.length)
      expect(firstRun.filter((r: { created: boolean }) => r.created)).toHaveLength(MANIFEST_RELEASES.length - 4)

      // Second run is 100% idempotent (0 created, all updated)
      const secondRun = await publishManifestLive({
        manifestPath: DEFAULT_MANIFEST_PATH,
        bridgeUrl: baseUrl,
        bridgeToken: 'operator-test-token-releases',
      })
      expect(secondRun.every((r: { created: boolean }) => !r.created)).toBe(true)

      // Strictly ZERO customer threads or notifications created
      expect(Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM platform_threads`)).rows[0]!.cnt)).toBe(0)
      expect(Number((await pool.query(`SELECT COUNT(*)::int AS cnt FROM signal_release_links`)).rows[0]!.cnt)).toBe(0)

      // Public /api/changelog returns all 12 entries cleanly
      const liveResp = await fetch(`${baseUrl}/api/changelog`)
      expect(liveResp.status).toBe(200)
      const liveData = (await liveResp.json()) as { releases: Array<{ id: string }> }
      expect(liveData.releases).toHaveLength(MANIFEST_RELEASES.length)
      expect(liveData.releases[0]?.id).toBe('rel_20261227_pr108')
    },
  )
})
