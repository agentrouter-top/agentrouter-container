// Unit & integration tests for human-like WeChat outbound message chunking & pacing (#1707):
// - Short pass-through, paragraph/list/sentence/clause splitting, URL & number protection,
//   CJK & multi-codepoint emoji surrogate safety, max-bubble graceful compaction preserving share links,
//   sequential pacing with injectable sleepFn/env, deterministic per-bubble client_id, partial failure handling,
//   and single logical rate-limit & idempotency accounting.
import { createServer, type Server } from 'node:http'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ChannelReplyRateLimiter,
  ChannelReplyService,
  resolveWechatChunkDelayMs,
  splitWechatOutboundText,
} from '../server/domains/external-ingest/channel-reply-service.ts'
import { ExternalCredentialVault } from '../server/domains/external-ingest/credential-vault.ts'
import type { ExternalEndpointRecord } from '../server/domains/external-ingest/connector-types.ts'
import { WechatIlinkProtocolClient } from '../server/domains/external-ingest/wechat-ilink-protocol.ts'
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

describe('WeChat Outbound Semantic Text Chunker (`wechat-text-chunker.ts`, #1707)', () => {
  it('passes short replies (<=240 chars) or chunking=false through as a single bubble unchanged', () => {
    expect(splitWechatOutboundText('   ')).toEqual([])
    const shortMsg = '你好，方案已经更新好了，我先把核心结论发给你看看。'
    expect(splitWechatOutboundText(shortMsg)).toEqual([shortMsg])

    const longMsg = '这是一段很长的回复内容，用来测试禁用分段时的完整单气泡行为。'.repeat(20)
    expect(splitWechatOutboundText(longMsg, { enabled: false })).toEqual([longMsg])
  })

  it('splits multi-paragraph and list-item replies cleanly at natural boundaries', () => {
    const p1 = '第一部分我们已经把招标文件的六项核心废标指标全部拆解完毕，重点核对了报价含税口径与等保三级密评要求，目前每一项都对应到了独立章节。'.repeat(3)
    const p2 = '第二部分关于工期和驻场团队配置，我们把总工期压到了60天并预留14天试运行窗口，同时按要求配置了9名持证工程师。'.repeat(3)
    const p3 = '第三部分请您重点确认四处预算与服务明细：\n• 硬件与备件库占比是否维持在10%以上并按期驻场备齐\n• 售后服务响应是否保持2小时到场、4小时恢复\n• 试运行14天验收单是否需要甲方信息中心会签\n• 最终导出是否需要同步附带可编辑Word与PDF双版本'
    const text = `${p1}\n\n${p2}\n\n${p3}`

    const chunks = splitWechatOutboundText(text)
    expect(chunks.length).toBeGreaterThanOrEqual(3)
    expect(chunks.length).toBeLessThanOrEqual(6)
    expect(chunks.join('\n\n')).toContain('第一部分')
    expect(chunks.join('\n\n')).toContain('第二部分')
    expect(chunks.join('\n\n')).toContain('硬件与备件库占比')
    for (const c of chunks) {
      expect(Array.from(c).length).toBeLessThanOrEqual(280)
    }
  })

  it('never splits inside https:// URLs, numeric figures, or surrogate/ZWJ emoji clusters', () => {
    const shareUrl = 'https://desk.agentrouter.top/share/live_token_abcdefghijklmnopqrstuvwxyz_0123456789_very_long_url_segment'
    const prose = '项目预算总计540.75万元，SLA承诺99.95%，交付周期60天，团队9人🎉👨‍👩‍👧‍👦。'.repeat(5)
    const text = `${prose}\n\n点击这里查看最新交付物预览：${shareUrl}\n\n另外还有第二批数据明细，请核对2026-12-29的更新记录👍。`

    const chunks = splitWechatOutboundText(text)
    expect(chunks.length).toBeGreaterThanOrEqual(2)
    // Exact URL preserved intact inside one single bubble (never broken mid-URL)
    const urlBubbles = chunks.filter((c) => c.includes(shareUrl))
    expect(urlBubbles).toHaveLength(1)
    // Every numeric figure & emoji cluster stays intact (no lone UTF-16 surrogates!)
    for (const c of chunks) {
      expect(c).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/)
      expect(c).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/)
    }
    const rejoined = chunks.join('\n')
    expect(rejoined).toContain('540.75万元')
    expect(rejoined).toContain('99.95%')
    expect(rejoined).toContain('2026-12-29')
    expect(rejoined).toContain('🎉👨‍👩‍👧‍👦')
  })

  it('gracefully caps huge replies at maxBubbles (default 6) without dropping text or trailing share links', () => {
    const paragraphs = Array.from({ length: 24 }, (_, idx) =>
      `第${idx + 1}节交付说明：本节覆盖技术架构、接口契约、灰度回滚与验收测试闭环，所有关键数据均已与主账本对齐，确保审稿零遗漏、零口径冲突，并附带完整验收记录与风险处置预案。`,
    )
    const shareUrl = 'https://desk.agentrouter.top/share/final_pack_9988776655'
    const full = `${paragraphs.join('\n\n')}\n\n相关成果链接：\n• 终稿汇总包\n${shareUrl}`

    const chunks = splitWechatOutboundText(full)
    expect(chunks).toHaveLength(6)
    // Final bubble keeps the share link section intact & zero sections lost
    expect(chunks[5]).toContain('相关成果链接：')
    expect(chunks[5]).toContain(shareUrl)
    const combined = chunks.join('\n\n')
    for (let i = 1; i <= 24; i += 1) {
      expect(combined).toContain(`第${i}节交付说明`)
    }
  })

  it('resolves human pacing delay cleanly (fixedDelayMs > env > test 0ms > 700..1100ms jitter)', () => {
    expect(resolveWechatChunkDelayMs({ fixedDelayMs: 25, env: {} })).toBe(25)
    expect(resolveWechatChunkDelayMs({ env: { WECHAT_REPLY_CHUNK_DELAY_MS: '850' } })).toBe(850)
    expect(resolveWechatChunkDelayMs({ env: { VITEST: 'true' } })).toBe(0)
    expect(resolveWechatChunkDelayMs({ env: {}, randomFn: () => 0 })).toBe(700)
    expect(resolveWechatChunkDelayMs({ env: {}, randomFn: () => 0.999 })).toBe(1100)
  })

  it('keeps wechat-text-chunker.ts strictly under 220 lines', async () => {
    const src = await readFile(
      path.resolve(process.cwd(), 'server/domains/external-ingest/wechat-text-chunker.ts'),
      'utf8',
    )
    expect(src.trimEnd().split('\n').length).toBeLessThan(220)
  })
})

describe('ChannelReplyService Multi-Bubble Pacing, Rate-Limit & Error Handling (#1707)', () => {
  it('dispatches bubbles sequentially with pacing, unique deterministic client_id, 1 rate-limit slot, and stops on upstream error', async () => {
    const sent: Array<{ text: string; clientId: string }> = []
    let failOnCallIndex: number | null = null
    const ilinkServer: Server = createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(c as Buffer))
      req.on('end', () => {
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          msg: { client_id: string; item_list: Array<{ text_item?: { text?: string } }> }
        }
        const callIdx = sent.length
        if (failOnCallIndex !== null && callIdx === failOnCallIndex) {
          res.writeHead(200, { 'Content-Type': 'application/json' })
          res.end(JSON.stringify({ ret: -1, errcode: 5001, errmsg: 'simulated_upstream_fail' }))
          return
        }
        sent.push({
          clientId: body.msg.client_id,
          text: body.msg.item_list[0]?.text_item?.text ?? '',
        })
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({ ret: 0, errcode: 0 }))
      })
    })
    await new Promise<void>((resolve) => ilinkServer.listen(0, '127.0.0.1', () => resolve()))
    const ilinkBaseUrl = `http://127.0.0.1:${(ilinkServer.address() as AddressInfo).port}`
    cleanups.push(() => new Promise<void>((resolve) => ilinkServer.close(() => resolve())))

    const databaseUrl = await createTestDbUrl()
    const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-wx-chunk-'))
    cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

    const rt = await startContainerRuntime({
      HOST: '127.0.0.1',
      PORT: '0',
      DATABASE_URL: databaseUrl,
      STORAGE_DIR: storageDir,
      AUTH_MODE: 'dev_header',
      BRIDGE_TOKEN: 'ar_brg_chunk_tok',
      SSE_POLL_INTERVAL_MS: '60000',
    })
    cleanups.push(() => rt.close())

    const { project } = await rt.store.createProject('alice', { title: 'WeChat Chunk Test' })
    const vault = new ExternalCredentialVault({ sessionSecret: 'test-session-secret-0123456789' })
    const sealedCreds = vault.encryptEndpointCredentials(
      {
        bot_token: 'wx_tok_secret_12345',
        ilink_bot_id: 'bot_12345',
        ilink_user_id: 'wx_user_alice',
        context_token: 'ctx_fresh_secret_987',
        context_token_updated_at: new Date().toISOString(),
        baseurl: ilinkBaseUrl,
      },
      { endpointId: 'ep_wx_chunk_1', ownerSubject: 'alice', kind: 'wechat_ilink' },
    )

    const nowIso = new Date().toISOString()
    const endpoint: ExternalEndpointRecord = {
      id: 'ep_wx_chunk_1',
      ownerSubject: 'alice',
      kind: 'wechat_ilink',
      displayName: 'Alice WeChat',
      status: 'active',
      encryptedCredentialsJson: sealedCreds,
      config: {},
      defaultTargetUri: null,
      defaultProjectId: project.id,
      wakeupPolicy: 'when_idle',
      debounceWindowMs: 1_500,
      leaseOwner: null,
      leaseExpiresAt: null,
      leaseFencingToken: 0,
      cursorState: {},
      lastHeartbeatAt: null,
      lastErrorCode: null,
      lastErrorAt: null,
      createdAt: nowIso,
      updatedAt: nowIso,
    }

    // Strict rate limiter: ONLY 2 logical replies allowed per minute!
    // Sending a 3-bubble reply MUST consume strictly 1 slot (not 3!).
    const rateLimiter = new ChannelReplyRateLimiter(2, 10)
    const sleepCalls: number[] = []
    const service = new ChannelReplyService({
      pool: rt.store.pool,
      store: rt.store,
      vault,
      wechatProtocol: new WechatIlinkProtocolClient({ baseUrl: ilinkBaseUrl, allowedOriginsForTest: new Set([ilinkBaseUrl]) }),
      getEndpointById: async (id) => (id === endpoint.id ? endpoint : null),
      rateLimiter,
      env: {},
      randomFn: () => 0.5, // deterministic 900ms jitter
      sleepFn: async (ms) => {
        sleepCalls.push(ms)
      },
    })

    const longReply = [
      '第一段总结：我们已经把招标文件的核心商务与技术指标全部梳理完毕，含税总报价540万元，包含所有备件与三年运维服务。同时逐条核对了六项废标条款、等保三级合规证据、密评改造路径以及所有资质扫描件的有效期，并完成了全套商务偏离表与技术响应矩阵的交叉复核，还附带检查了wx_tok_secret_12345脱敏情况。',
      '第二段安排：进度计划已经同步压缩到60天完成主体交付，并留出14天试运行窗口与2小时割接回退预案，确保不影响线上业务。驻场实施团队共9名持证工程师，核心项目经理与架构师均已补齐连续六个月社保缴纳证明、同类案例验收单及应急响应排班方案，完全满足评分标准要求。',
      '第三段行动：接下来请您先看下预算表与团队名单，确认没问题的话我们直接启动最终成稿与红蓝对抗审稿。如果报价拆分、备件比例或交付里程碑还有任何临时调整，您直接在这里发消息告诉我，我会在同一份数据源里一键同步更新全套交付文件并重新打包预览链接发您确认。',
    ].join('\n\n')

    const res1 = await service.dispatchReply({
      endpointId: endpoint.id,
      scopedProjectId: project.id,
      rawBody: { projectId: project.id, text: longReply, idempotencyKey: 'idem_chunk_01' },
    })
    expect(res1.ok).toBe(true)
    expect(res1.scrubApplied).toBe(true)
    expect(sent).toHaveLength(3)
    expect(sleepCalls).toEqual([900, 900]) // pacing between bubble 1->2 and 2->3 only
    expect(sent[0]!.text).toContain('第一段总结')
    expect(sent[0]!.text).not.toContain('wx_tok_secret_12345')
    expect(sent[1]!.text).toContain('第二段安排')
    expect(sent[2]!.text).toContain('第三段行动')
    // Unique & deterministic per-bubble client_id suffixes _1, _2, _3
    expect(sent[0]!.clientId).toMatch(/^xz_rpl_[0-9a-f]{16}_1$/)
    expect(sent[1]!.clientId).toMatch(/^xz_rpl_[0-9a-f]{16}_2$/)
    expect(sent[2]!.clientId).toMatch(/^xz_rpl_[0-9a-f]{16}_3$/)
    expect(new Set(sent.map((s) => s.clientId)).size).toBe(3)

    // Idempotent replay does NOT re-send or consume rate-limit slot
    const res1Replay = await service.dispatchReply({
      endpointId: endpoint.id,
      scopedProjectId: project.id,
      rawBody: { projectId: project.id, text: longReply, idempotencyKey: 'idem_chunk_01' },
    })
    expect(res1Replay.deduplicated).toBe(true)
    expect(sent).toHaveLength(3)

    // Second logical reply succeeds (proves first 3-bubble reply only consumed 1 of 2 rate-limit slots!)
    // Also test partial upstream failure on bubble #2 stops remaining bubbles cleanly with 502 + deliveredBubbles=1
    failOnCallIndex = 4 // index 3 succeeds (bubble 1), index 4 fails (bubble 2)
    await expect(
      service.dispatchReply({
        endpointId: endpoint.id,
        scopedProjectId: project.id,
        rawBody: { projectId: project.id, text: longReply, idempotencyKey: 'idem_chunk_02' },
      }),
    ).rejects.toMatchObject({
      status: 502,
      code: 'wechat_ilink_send_failed',
      details: { upstreamRet: 5001, deliveredBubbles: 1, totalBubbles: 3 },
    })
    // Bubble 1 sent (index 3), bubble 2 failed (index 4), bubble 3 was NOT attempted!
    expect(sent).toHaveLength(4)

    // Third logical reply hits 429 (proves exactly 2 logical replies consumed the 2/min limit)
    await expect(
      service.dispatchReply({
        endpointId: endpoint.id,
        scopedProjectId: project.id,
        rawBody: { projectId: project.id, text: '第三条短消息', idempotencyKey: 'idem_chunk_03' },
      }),
    ).rejects.toMatchObject({ status: 429, code: 'external_reply_rate_limited' })
  })
})
