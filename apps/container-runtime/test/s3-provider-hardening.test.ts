import { Readable } from 'node:stream'
import { describe, expect, it } from 'vitest'
import { S3CompatObjectStorage } from '../server/storage/s3-provider.ts'
import {
  escapeXml,
  extractAllXmlTags,
  extractXmlTag,
  unescapeXml,
} from '../server/storage/s3/xml.ts'

function createStorage(
  fetchImpl: typeof fetch,
  overrides: Partial<ConstructorParameters<typeof S3CompatObjectStorage>[0]> = {},
): S3CompatObjectStorage {
  return new S3CompatObjectStorage({
    endpoint: 'https://s3.example.test',
    region: 'ap-guangzhou',
    bucket: 'ar-test-bucket',
    accessKeyId: 'AKID_TEST_KEY',
    secretAccessKey: 'SECRET_ACCESS_KEY_999+/%',
    sessionToken: 'SESSION_TOK_888+/%',
    forcePathStyle: true,
    multipartPartSizeBytes: 64 * 1024,
    fetchImpl,
    ...overrides,
  })
}

function makeTrackableResponse(
  status: number,
  headers: Record<string, string> = {},
  bodyText = 'ok',
): { res: Response; wasCanceled: () => boolean } {
  let canceled = false
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      if (bodyText) controller.enqueue(new TextEncoder().encode(bodyText))
    },
    cancel() {
      canceled = true
    },
  })
  return {
    res: new Response(stream, { status, headers }),
    wasCanceled: () => canceled,
  }
}

describe('S3CompatObjectStorage hardening', () => {
  it('enforces XML 1.0 escaping, single-pass entity decoding, regex-safe tag names, and whitespace-preserving <Key>', () => {
    // 1. Strip XML 1.0 illegal control chars & lone surrogates while keeping valid whitespace & emoji
    const escaped = escapeXml('a\u0000\u0007\u000B\u000C\u001F\u007Fb\t\n\r<>&"\'\uD800😀')
    expect(escaped).toBe('ab\t\n\r&lt;&gt;&amp;&quot;&apos;😀')

    // 2. Single-pass entity decoding: numeric hex/dec decoded without double-unescaping &amp;#x20;
    expect(unescapeXml('a&#x20;b&#32;c&#X41;d&amp;#x20;e&amp;lt;f&#x1F600;')).toBe(
      'a b cAd&#x20;e&lt;f😀',
    )
    // Invalid / out-of-range numeric refs never throw RangeError
    expect(unescapeXml('bad&#999999999;&#xD800;&#0;ok')).toBe('bad&#999999999;&#xD800;&#0;ok')

    // 3. Regex metacharacters in tagName are escaped literally
    expect(extractXmlTag('<a.b>exact</a.b><axb>wrong</axb>', 'a.b')).toBe('exact')

    // 4. Whitespace-preserving <Key> extraction when trim: false
    const listXml =
      '<ListBucketResult>' +
      '<Contents><Key>proj/ leading.txt</Key></Contents>' +
      '<Contents><Key>proj/trailing.txt  </Key></Contents>' +
      '<Contents><Key>proj/a&#x20;&amp;&#x20;b </Key></Contents>' +
      '</ListBucketResult>'
    expect(extractAllXmlTags(listXml, 'Key', { trim: false })).toEqual([
      'proj/ leading.txt',
      'proj/trailing.txt  ',
      'proj/a & b ',
    ])
  })

  it('preserves leading/trailing spaces in deletePrefix() keys and breaks duplicate-token & max-page loops', async () => {
    // 1. Space-padded keys are deleted verbatim without trimming (no 404 orphan leak)
    const deletedUrls: string[] = []
    const spaceStorage = createStorage(async (url, init) => {
      const urlStr = String(url)
      if (init?.method === 'GET') {
        return new Response(
          `<ListBucketResult><IsTruncated>false</IsTruncated>` +
            `<Contents><Key>p1/trailing space.txt  </Key></Contents>` +
            `</ListBucketResult>`,
          { status: 200 },
        )
      }
      deletedUrls.push(urlStr)
      return new Response(null, { status: 204 })
    })
    await spaceStorage.deletePrefix('p1')
    expect(deletedUrls).toHaveLength(1)
    expect(deletedUrls[0]).toContain('/p1/trailing%20space.txt%20%20')

    // 2. Duplicate NextContinuationToken terminates immediately instead of looping forever
    let dupListCalls = 0
    const dupTokenStorage = createStorage(async (_url, init) => {
      if (init?.method === 'GET') {
        dupListCalls += 1
        return new Response(
          `<ListBucketResult><IsTruncated>true</IsTruncated>` +
            `<NextContinuationToken>stuck-token-1</NextContinuationToken>` +
            `</ListBucketResult>`,
          { status: 200 },
        )
      }
      return new Response(null, { status: 204 })
    })
    await dupTokenStorage.deletePrefix('p2')
    expect(dupListCalls).toBe(2)

    // 3. Distinct infinite tokens stop cleanly at maxDeletePrefixPages
    let unboundedCalls = 0
    const boundedStorage = createStorage(
      async (_url, init) => {
        if (init?.method === 'GET') {
          unboundedCalls += 1
          return new Response(
            `<ListBucketResult><IsTruncated>true</IsTruncated>` +
              `<NextContinuationToken>tok-${unboundedCalls}</NextContinuationToken>` +
              `</ListBucketResult>`,
            { status: 200 },
          )
        }
        return new Response(null, { status: 204 })
      },
      { maxDeletePrefixPages: 3 },
    )
    await boundedStorage.deletePrefix('p3')
    expect(unboundedCalls).toBe(3)
  })

  it('rejects duplicate partNumbers in completeMultipartUpload() before issuing any HTTP request', async () => {
    let fetchCalls = 0
    const storage = createStorage(async () => {
      fetchCalls += 1
      return new Response('<CompleteMultipartUploadResult/>', { status: 200 })
    })

    await expect(
      storage.completeMultipartUpload({
        key: 'proj/dup.bin',
        uploadId: 'up_123',
        parts: [
          { partNumber: 1, etag: 'aaa' },
          { partNumber: 2, etag: 'bbb' },
          { partNumber: 2, etag: 'ccc' },
        ],
      }),
    ).rejects.toThrow(/Duplicate multipart partNumber \(2\)/)
    expect(fetchCalls).toBe(0)
  })

  it('cancels unused response bodies for keep-alive socket reuse across HEAD/PUT/DELETE/UploadPart/Abort', async () => {
    const trackers: Array<{ op: string; wasCanceled: () => boolean }> = []
    let partIdx = 0

    const storage = createStorage(async (url, init) => {
      const method = init?.method ?? 'GET'
      const urlStr = String(url)
      if (method === 'POST' && urlStr.includes('uploads=')) {
        return new Response(
          '<InitiateMultipartUploadResult><UploadId>up_cancel</UploadId></InitiateMultipartUploadResult>',
          { status: 200 },
        )
      }
      if (method === 'POST' && urlStr.includes('uploadId=')) {
        return new Response(
          '<CompleteMultipartUploadResult><ETag>"final-etag"</ETag></CompleteMultipartUploadResult>',
          { status: 200 },
        )
      }
      const headers: Record<string, string> =
        method === 'PUT' ? { etag: `"etag-${++partIdx}"` } : { 'content-length': '5' }
      const tracked = makeTrackableResponse(200, headers, 'unused-body')
      trackers.push({ op: `${method}:${urlStr}`, wasCanceled: tracked.wasCanceled })
      return tracked.res
    })

    await storage.checkAccessible()
    await storage.putFile({ key: 'p/a.txt', data: new TextEncoder().encode('hello') })
    await storage.headFile('p/a.txt')
    await storage.deleteFile('p/a.txt')
    await storage.abortMultipartUpload({ key: 'p/a.txt', uploadId: 'up_old' })

    const bigBuf = Buffer.alloc(70 * 1024, 0x61)
    await storage.putFileFromStream({
      key: 'p/stream.bin',
      stream: Readable.from([bigBuf]),
      maxBytes: 1024 * 1024,
    })

    expect(trackers.length).toBeGreaterThanOrEqual(7)
    for (const tracker of trackers) {
      expect(tracker.wasCanceled(), `expected body canceled for ${tracker.op}`).toBe(true)
    }
  })

  it('bounds formatHttpFailure() error body reads to 8 KiB, cancels oversized streams, and redacts secrets & control chars', async () => {
    let chunksRead = 0
    let streamCanceled = false
    const secret = 'SECRET_ACCESS_KEY_999+/%'
    const encodedSecret = encodeURIComponent(secret)

    const oversizedStorage = createStorage(async () => {
      const prefix =
        `<Error><Code>AccessDenied</Code><Message>bad\r\nhttps://admin:pw@s3.test/x?X-Amz-Signature=sig123&token=t999 ` +
        `Bearer jwt.secret.tok raw=${secret} enc=${encodedSecret} sk-live-secret123 `
      const firstChunk = new TextEncoder().encode(prefix + 'A'.repeat(4_096))
      const filler = new TextEncoder().encode('B'.repeat(4_096))
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          chunksRead += 1
          if (chunksRead === 1) {
            controller.enqueue(firstChunk)
          } else if (chunksRead < 100) {
            controller.enqueue(filler)
          } else {
            controller.close()
          }
        },
        cancel() {
          streamCanceled = true
        },
      })
      return new Response(stream, { status: 403 })
    })

    let caught: Error | null = null
    try {
      await oversizedStorage.putFile({ key: 'p/fail.txt', data: new TextEncoder().encode('x') })
    } catch (err) {
      caught = err as Error
    }

    expect(caught).toBeInstanceOf(Error)
    expect(streamCanceled).toBe(true)
    expect(chunksRead).toBeLessThanOrEqual(3)

    // Also test well-formed XML error containing secrets & control characters
    const xmlSecretStorage = createStorage(async () => {
      const xml =
        `<Error><Code>SignatureDoesNotMatch</Code>` +
        `<Message>denied\r\nhttps://user:pass@cos.test/obj?X-Amz-Signature=deadbeef&amp;token=tok1 ` +
        `Bearer eyJsecret.jwt ${secret} ${encodedSecret} sk-proj-9999</Message></Error>`
      return new Response(xml, { status: 403 })
    })

    let xmlErr: Error | null = null
    try {
      await xmlSecretStorage.checkAccessible()
    } catch (err) {
      xmlErr = err as Error
    }
    expect(xmlErr).toBeInstanceOf(Error)
    const msg = xmlErr!.message
    expect(msg).toContain('SignatureDoesNotMatch')
    expect(msg).not.toContain('user:pass')
    expect(msg).not.toContain('deadbeef')
    expect(msg).not.toContain('tok1')
    expect(msg).not.toContain('eyJsecret.jwt')
    expect(msg).not.toContain(secret)
    expect(msg).not.toContain(encodedSecret)
    expect(msg).not.toContain('sk-proj-9999')
    expect(msg).not.toMatch(/[\r\n\u0000-\u001f\u007f]/)
  })
})
