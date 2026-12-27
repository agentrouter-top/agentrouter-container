import { createCipheriv, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, expect, it } from 'vitest'
import {
  ILINK_APP_ID,
  ILINK_CLIENT_VERSION,
  ILINK_MESSAGE_ITEM_TYPE,
  WechatIlinkProtocolClient,
  createWechatAsrUsageGuard,
  decryptWechatItemBytes,
  downloadAndDecryptFileItem,
  downloadWechatCdnBytes,
  extractHttpUrlsFromText,
  hasDangerousHtmlOrSvgMagic,
  isAllowedWechatCdnHost,
  isAllowedWechatIlinkHost,
  parseWeixinApiJson,
  processWechatVoiceItem,
  resolveValidatedRedirectBaseUrl,
} from '../server/domains/external-ingest/index.ts'
import { HttpError } from '../server/errors.ts'

const PNG_MAGIC_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
])
const JPEG_MAGIC_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46])
const PDF_VALID_BYTES = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n', 'ascii')
const WAV_VALID_BYTES = Buffer.concat([
  Buffer.from('RIFF', 'ascii'),
  Buffer.from([0x24, 0x00, 0x00, 0x00]),
  Buffer.from('WAVEfmt ', 'ascii'),
  Buffer.alloc(32, 0),
])
const SILK_VALID_BYTES = Buffer.concat([Buffer.from('\x02#!SILK_V3', 'ascii'), Buffer.alloc(24, 0x11)])

function encryptAes128Ecb(plain: Uint8Array, key16: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-ecb', key16, null)
  cipher.setAutoPadding(true)
  return Buffer.concat([cipher.update(plain), cipher.final()])
}

async function startHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; origin: string }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return { server, origin: `http://127.0.0.1:${port}` }
}

function closeHttpServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.()
    server.close(() => resolve())
  })
}

describe('WeChat iLink Wire Protocol, Lossless Uint64, SSRF Allowlists & Dual AES-128-ECB Media', () => {
  it('preserves uint64 message_id/msg_id/svr_id losslessly without touching string literals and never sets Content-Length', () => {
    const rawApiJson = `{
      "ret": 0,
      "msgs": [{
        "message_id": 18446744073709551615,
        "msg_id": 9223372036854775807,
        "svr_id": 9007199254740993123,
        "seq": 42,
        "item_list": [{
          "type": 1,
          "text_item": { "text": "literal \\"message_id\\": 123456 stays untouched" }
        }]
      }]
    }`
    const parsed = parseWeixinApiJson<{
      ret: number
      msgs: Array<{
        message_id: string
        msg_id: string
        svr_id: string
        seq: number
        item_list: Array<{ text_item: { text: string } }>
      }>
    }>(rawApiJson)
    expect(parsed.msgs[0]!.message_id).toBe('18446744073709551615')
    expect(parsed.msgs[0]!.msg_id).toBe('9223372036854775807')
    expect(parsed.msgs[0]!.svr_id).toBe('9007199254740993123')
    expect(parsed.msgs[0]!.seq).toBe(42)
    expect(parsed.msgs[0]!.item_list[0]!.text_item.text).toBe(
      'literal "message_id": 123456 stays untouched',
    )

    const client = new WechatIlinkProtocolClient()
    const postHeaders = client.buildHeaders({ method: 'POST', botToken: 'tok_abc' })
    expect(postHeaders['iLink-App-Id']).toBe(ILINK_APP_ID)
    expect(postHeaders['iLink-App-ClientVersion']).toBe(ILINK_CLIENT_VERSION)
    expect(postHeaders['AuthorizationType']).toBe('ilink_bot_token')
    expect(postHeaders['Authorization']).toBe('Bearer tok_abc')
    expect(postHeaders['Content-Type']).toBe('application/json')
    expect(postHeaders['X-WECHAT-UIN']).toBeTruthy()
    expect(Object.keys(postHeaders).some((k) => k.toLowerCase() === 'content-length')).toBe(false)
  })

  it('enforces strict redirect_host & CDN host SSRF allowlists, bounded upstream response size, and URL extraction caps', async () => {
    // P1-1: Strictly `*.weixin.qq.com` for iLink API (rejects evil-weixin.qq.com, bare weixin.qq.com, arbitrary *.qq.com)
    expect(isAllowedWechatIlinkHost('ilinkai.weixin.qq.com')).toBe(true)
    expect(isAllowedWechatIlinkHost('szilinkai.weixin.qq.com')).toBe(true)
    expect(resolveValidatedRedirectBaseUrl('szilinkai.weixin.qq.com')).toBe(
      'https://szilinkai.weixin.qq.com',
    )

    for (const badHost of [
      'evil-weixin.qq.com',
      'weixin.qq.com',
      'api.qq.com',
      'qq.com',
      '169.254.169.254',
      '127.0.0.1',
      'localhost',
      'evil.com',
      'weixin.qq.com.evil.com',
      'qq.com.attacker.cn',
      'ilinkai.weixin.qq.com:8080',
      'user@ilinkai.weixin.qq.com',
      'ilinkai.weixin.qq.com/evil',
    ]) {
      expect(isAllowedWechatIlinkHost(badHost)).toBe(false)
      expect(() => resolveValidatedRedirectBaseUrl(badHost)).toThrow(HttpError)
    }

    // P1-1: Strictly `*.weixin.qq.com` or `*.qpic.cn` for CDN
    expect(isAllowedWechatCdnHost('novac2c.cdn.weixin.qq.com')).toBe(true)
    expect(isAllowedWechatCdnHost('mmbiz.qpic.cn')).toBe(true)
    for (const badCdnHost of ['evil-weixin.qq.com', 'weixin.qq.com', 'res.qq.com', 'qpic.cn', 'evil-qpic.cn']) {
      expect(isAllowedWechatCdnHost(badCdnHost)).toBe(false)
    }
    for (const badCdnUrl of [
      'http://novac2c.cdn.weixin.qq.com/c2c/download?encrypted_query_param=1',
      'https://evil-weixin.qq.com/c2c/download',
      'https://res.qq.com/c2c/download',
      'https://169.254.169.254/latest/meta-data/',
      'https://127.0.0.1/secret',
      'https://qpic.cn.evil.com/img.png',
      'https://novac2c.cdn.weixin.qq.com:8443/c2c/download',
      'https://user:pass@novac2c.cdn.weixin.qq.com/c2c/download',
    ]) {
      await expect(downloadWechatCdnBytes(badCdnUrl)).rejects.toMatchObject({
        status: 400,
        code: 'wechat_cdn_ssrf_blocked',
      })
    }

    // P1-3: Oversized upstream iLink JSON response aborted with 502 `wechat_ilink_response_too_large`
    const bigSrv = await startHttpServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      res.end('A'.repeat(16 * 1024))
    })
    try {
      const cappedClient = new WechatIlinkProtocolClient({
        baseUrl: bigSrv.origin,
        maxResponseBytes: 4 * 1024,
        allowedOriginsForTest: new Set([bigSrv.origin]),
      })
      await expect(cappedClient.getBotQrcode()).rejects.toMatchObject({
        status: 502,
        code: 'wechat_ilink_response_too_large',
      })
    } finally {
      await closeHttpServer(bigSrv.server)
    }

    expect(
      extractHttpUrlsFromText(
        '参考 https://example.com/a, https://example.com/b. https://example.com/c https://example.com/d',
      ),
    ).toEqual(['https://example.com/a', 'https://example.com/b', 'https://example.com/c'])
  })

  it('decrypts dual-format AES-128-ECB keys and handles voice_item.text ¥0 shortcut, MOSS ASR fallback & graceful SILK archive', async () => {
    // (a) IMAGE(2) prefers 32-char hex `image_item.aeskey` -> 16B over `media.aes_key`
    const imgKeyHex = '00112233445566778899aabbccddeeff'
    const encPng = encryptAes128Ecb(PNG_MAGIC_BYTES, Buffer.from(imgKeyHex, 'hex'))
    const decPng = decryptWechatItemBytes(encPng, ILINK_MESSAGE_ITEM_TYPE.IMAGE, {
      imageAesKeyHex: imgKeyHex,
      mediaAesKeyBase64: Buffer.from('ffffffffffffffffffffffffffffffff', 'hex').toString('base64'),
    })
    expect(Buffer.from(decPng)).toEqual(PNG_MAGIC_BYTES)

    // (b) IMAGE(2) fallback to `media.aes_key` (base64 of 16 raw bytes)
    const rawKey16 = randomBytes(16)
    const encJpg = encryptAes128Ecb(JPEG_MAGIC_BYTES, rawKey16)
    const decJpg = decryptWechatItemBytes(encJpg, ILINK_MESSAGE_ITEM_TYPE.IMAGE, {
      mediaAesKeyBase64: rawKey16.toString('base64'),
    })
    expect(Buffer.from(decJpg)).toEqual(JPEG_MAGIC_BYTES)

    // (c) IMAGE(2) plaintext fallback
    expect(Buffer.from(decryptWechatItemBytes(PNG_MAGIC_BYTES, ILINK_MESSAGE_ITEM_TYPE.IMAGE, {}))).toEqual(
      PNG_MAGIC_BYTES,
    )

    // (d) FILE(4)/VOICE(3)/VIDEO(5): `media.aes_key` = base64(32-char ASCII hex) -> hex -> 16B!
    const fileHex32 = 'abcdef0123456789fedcba9876543210'
    const encPdf = encryptAes128Ecb(PDF_VALID_BYTES, Buffer.from(fileHex32, 'hex'))
    const decPdf = decryptWechatItemBytes(encPdf, ILINK_MESSAGE_ITEM_TYPE.FILE, {
      mediaAesKeyBase64: Buffer.from(fileHex32, 'ascii').toString('base64'),
    })
    expect(Buffer.from(decPdf)).toEqual(PDF_VALID_BYTES)

    // Built-in `voice_item.text` ¥0 ASR shortcut + MOSS ASR fallback + graceful SILK archive
    let asrCalls = 0
    const fakeAsrFetch: typeof fetch = async () => {
      asrCalls += 1
      return new Response(JSON.stringify({ text: '来自MOSS转写的语音内容', usage: { seconds: 4 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }

    const zeroCostVoice = await processWechatVoiceItem({
      item: {
        type: ILINK_MESSAGE_ITEM_TYPE.VOICE,
        voice_item: { text: '微信自带免费转写结果', playtime: 3500 },
      },
      msgIdShort: 'v1',
      cdnBaseUrl: 'https://novac2c.cdn.weixin.qq.com',
      maxUploadBytes: 1024 * 1024,
      asrConfig: {
        enabled: true,
        baseUrl: 'https://asr.example.test/v1',
        apiKey: 'sk-test-asr',
        model: 'moss-test',
        fetchImpl: fakeAsrFetch,
      },
    })
    expect(asrCalls).toBe(0)
    expect(zeroCostVoice.transcriptionSource).toBe('wechat_builtin')
    expect(zeroCostVoice.rawMeta.asrCostYuan).toBe(0)
    expect(Buffer.from(zeroCostVoice.data).toString('utf8')).toContain('微信自带免费转写结果')

    const wavKeyHex = '102030405060708090a0b0c0d0e0f001'
    const encWav = encryptAes128Ecb(WAV_VALID_BYTES, Buffer.from(wavKeyHex, 'hex'))
    const encSilk = encryptAes128Ecb(SILK_VALID_BYTES, Buffer.from(wavKeyHex, 'hex'))
    const encHtml = encryptAes128Ecb(Buffer.from('<!DOCTYPE html><script>alert(1)</script>', 'utf8'), Buffer.from(wavKeyHex, 'hex'))
    const encSvg = encryptAes128Ecb(Buffer.from('<?xml version="1.0"?><svg onload="alert(1)"/>', 'utf8'), Buffer.from(wavKeyHex, 'hex'))
    const encGarbage = encryptAes128Ecb(Buffer.from('NOT_AUDIO_BYTES_AT_ALL_123456', 'utf8'), Buffer.from(wavKeyHex, 'hex'))
    const keyB64 = Buffer.from(wavKeyHex, 'ascii').toString('base64')
    const cdnSrv = await startHttpServer((req, res) => {
      if (req.url?.includes('bad-redirect')) {
        res.writeHead(302, { Location: 'http://[::1' })
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' })
      if (req.url?.includes('wav')) res.end(encWav)
      else if (req.url?.includes('html')) res.end(encHtml)
      else if (req.url?.includes('svg')) res.end(encSvg)
      else if (req.url?.includes('garbage')) res.end(encGarbage)
      else res.end(encSilk)
    })
    try {
      const dlOpts = { allowedOriginsForTest: new Set([cdnSrv.origin]) }

      // P1-4: Malformed CDN redirect Location throws clean HttpError(400, 'wechat_cdn_invalid_redirect')
      await expect(downloadWechatCdnBytes(`${cdnSrv.origin}/bad-redirect`, dlOpts)).rejects.toMatchObject({
        status: 400,
        code: 'wechat_cdn_invalid_redirect',
      })

      // P1-4: HTML / SVG magic rejected on FILE(4) (.bin/.xml) and VOICE(3) + non-audio rejected on VOICE(3)
      expect(hasDangerousHtmlOrSvgMagic(Buffer.from('<!DOCTYPE html><script>alert(1)</script>'))).toBe(true)
      await expect(
        downloadAndDecryptFileItem({
          item: {
            type: ILINK_MESSAGE_ITEM_TYPE.FILE,
            file_item: { file_name: 'report.bin', media: { full_url: `${cdnSrv.origin}/html`, aes_key: keyB64 } },
          },
          msgIdShort: 'f1',
          cdnBaseUrl: cdnSrv.origin,
          maxUploadBytes: 1024 * 1024,
          downloadOptions: dlOpts,
        }),
      ).rejects.toMatchObject({ status: 415, code: 'disallowed_file_magic' })

      await expect(
        downloadAndDecryptFileItem({
          item: {
            type: ILINK_MESSAGE_ITEM_TYPE.FILE,
            file_item: { file_name: 'chart.xml', media: { full_url: `${cdnSrv.origin}/svg`, aes_key: keyB64 } },
          },
          msgIdShort: 'f2',
          cdnBaseUrl: cdnSrv.origin,
          maxUploadBytes: 1024 * 1024,
          downloadOptions: dlOpts,
        }),
      ).rejects.toMatchObject({ status: 415, code: 'disallowed_file_magic' })

      await expect(
        processWechatVoiceItem({
          item: { type: ILINK_MESSAGE_ITEM_TYPE.VOICE, voice_item: { media: { full_url: `${cdnSrv.origin}/html`, aes_key: keyB64 } } },
          msgIdShort: 'v_html',
          cdnBaseUrl: cdnSrv.origin,
          maxUploadBytes: 1024 * 1024,
          downloadOptions: dlOpts,
        }),
      ).rejects.toMatchObject({ status: 415, code: 'disallowed_file_magic' })

      await expect(
        processWechatVoiceItem({
          item: { type: ILINK_MESSAGE_ITEM_TYPE.VOICE, voice_item: { media: { full_url: `${cdnSrv.origin}/garbage`, aes_key: keyB64 } } },
          msgIdShort: 'v_bad',
          cdnBaseUrl: cdnSrv.origin,
          maxUploadBytes: 1024 * 1024,
          downloadOptions: dlOpts,
        }),
      ).rejects.toMatchObject({ status: 415, code: 'invalid_audio_magic' })

      // P1-6: MOSS ASR succeeds within cap, skips when playtime > maxDurationSec*1000 OR asrGuard limit exceeded!
      const asrGuard = createWechatAsrUsageGuard({ maxCallsPerHour: 1, maxSecondsPerDay: 60 })
      const asrCfg = {
        enabled: true,
        baseUrl: 'https://asr.example.test/v1',
        apiKey: 'sk-test-asr',
        model: 'moss-test',
        maxDurationSec: 30,
        fetchImpl: fakeAsrFetch,
      }

      const tooLongVoice = await processWechatVoiceItem({
        item: {
          type: ILINK_MESSAGE_ITEM_TYPE.VOICE,
          voice_item: { playtime: 90_000, media: { full_url: `${cdnSrv.origin}/voice.wav`, aes_key: keyB64 } },
        },
        msgIdShort: 'v_long',
        cdnBaseUrl: cdnSrv.origin,
        maxUploadBytes: 1024 * 1024,
        ownerSubject: 'usr_asr',
        asrConfig: asrCfg,
        asrGuard,
        downloadOptions: dlOpts,
      })
      expect(asrCalls).toBe(0)
      expect(tooLongVoice.transcriptionSource).toBe('audio_only_fallback')
      expect(tooLongVoice.rawMeta.reason).toBe('asr_duration_exceeded')

      const asrVoice = await processWechatVoiceItem({
        item: {
          type: ILINK_MESSAGE_ITEM_TYPE.VOICE,
          voice_item: { playtime: 5_000, media: { full_url: `${cdnSrv.origin}/voice.wav`, aes_key: keyB64 } },
        },
        msgIdShort: 'v2',
        cdnBaseUrl: cdnSrv.origin,
        maxUploadBytes: 1024 * 1024,
        ownerSubject: 'usr_asr',
        asrConfig: asrCfg,
        asrGuard,
        downloadOptions: dlOpts,
      })
      expect(asrCalls).toBe(1)
      expect(asrVoice.transcriptionSource).toBe('asr')
      expect(Buffer.from(asrVoice.data).toString('utf8')).toContain('来自MOSS转写的语音内容')

      // Second ASR call in same hour hits per-subject hourly cap -> gracefully falls back (0 extra MOSS spend!)
      const rateCappedVoice = await processWechatVoiceItem({
        item: {
          type: ILINK_MESSAGE_ITEM_TYPE.VOICE,
          voice_item: { playtime: 5_000, media: { full_url: `${cdnSrv.origin}/voice.wav`, aes_key: keyB64 } },
        },
        msgIdShort: 'v2_cap',
        cdnBaseUrl: cdnSrv.origin,
        maxUploadBytes: 1024 * 1024,
        ownerSubject: 'usr_asr',
        asrConfig: asrCfg,
        asrGuard,
        downloadOptions: dlOpts,
      })
      expect(asrCalls).toBe(1)
      expect(rateCappedVoice.transcriptionSource).toBe('audio_only_fallback')
      expect(rateCappedVoice.rawMeta.reason).toBe('asr_hourly_rate_limit')

      const silkFallback = await processWechatVoiceItem({
        item: {
          type: ILINK_MESSAGE_ITEM_TYPE.VOICE,
          voice_item: { media: { full_url: `${cdnSrv.origin}/voice.silk`, aes_key: keyB64 } },
        },
        msgIdShort: 'v3',
        cdnBaseUrl: cdnSrv.origin,
        maxUploadBytes: 1024 * 1024,
        asrConfig: { enabled: false, baseUrl: '', apiKey: '', model: '' },
        downloadOptions: dlOpts,
      })
      expect(silkFallback.transcriptionSource).toBe('audio_only_fallback')
      expect(silkFallback.filename).toMatch(/\.silk$/)
      expect(Buffer.from(silkFallback.data)).toEqual(SILK_VALID_BYTES)
    } finally {
      await closeHttpServer(cdnSrv.server)
    }
  })
})
