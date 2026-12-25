import { createHash, createHmac } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { PGlite } from '@electric-sql/pglite'
import { PGLiteSocketServer } from '@electric-sql/pglite-socket'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { loadRuntimeConfig } from '../server/config.ts'
import { bootstrapSchema, createDatabasePool } from '../server/db.ts'
import { HttpError } from '../server/errors.ts'
import { startContainerRuntime } from '../server/index.ts'
import { LocalDiskStorage } from '../server/storage/local-provider.ts'
import { signPresignUploadToken, verifyPresignUploadToken } from '../server/storage/presign-token.ts'
import { S3CompatObjectStorage } from '../server/storage/s3-provider.ts'
import {
  AWS4_ALGORITHM,
  EMPTY_PAYLOAD_SHA256,
  UNSIGNED_PAYLOAD,
  buildCanonicalQueryString,
  buildS3TargetUrl,
  createPresignedS3Url,
  deriveSigningKey,
  redactUrlForError,
  sanitizeBucketName,
  sanitizeObjectKey,
  sha256Hex,
  signS3Request,
  uriEncode,
} from '../server/storage/s3-sigv4.ts'

// ---- Local SigV4-Validating Mock S3 HTTP Server (zero external deps) ----

interface StoredMockObject {
  data: Buffer
  contentType: string
  etag: string
  metadata: Record<string, string>
  lastModified: string
}

interface MockMultipartUpload {
  key: string
  contentType: string
  metadata: Record<string, string>
  parts: Map<number, { data: Buffer; etag: string }>
}

interface MockS3Server {
  url: string
  objects: Map<string, StoredMockObject>
  activeUploads: Map<string, MockMultipartUpload>
  abortedUploadIds: string[]
  copyCount: number
  close: () => Promise<void>
}

function md5Hex(buf: Buffer): string {
  return createHash('md5').update(buf).digest('hex')
}

async function readIncomingBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  return chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks)
}

function verifySigV4IncomingRequest(
  req: IncomingMessage,
  rawUrl: URL,
  body: Buffer,
  expectedBucket: string,
  expectedRegion: string,
  accessKeyId: string,
  secretAccessKey: string,
): { ok: true } | { ok: false; reason: string } {
  const method = (req.method ?? 'GET').toUpperCase()
  const canonicalUri = rawUrl.pathname || '/'

  // Case 1: Query-String Presigned URL auth
  if (rawUrl.searchParams.has('X-Amz-Signature')) {
    const algo = rawUrl.searchParams.get('X-Amz-Algorithm')
    const cred = rawUrl.searchParams.get('X-Amz-Credential') ?? ''
    const amzDate = rawUrl.searchParams.get('X-Amz-Date') ?? ''
    const signedHeadersStr = rawUrl.searchParams.get('X-Amz-SignedHeaders') ?? ''
    const providedSig = rawUrl.searchParams.get('X-Amz-Signature') ?? ''

    if (algo !== AWS4_ALGORITHM) return { ok: false, reason: 'bad_algorithm' }
    const [ak, dateStamp, region, service, term] = cred.split('/')
    if (ak !== accessKeyId || region !== expectedRegion || service !== 's3' || term !== 'aws4_request' || !dateStamp) {
      return { ok: false, reason: 'bad_credential' }
    }

    const queryObj: Record<string, string> = {}
    for (const [k, v] of rawUrl.searchParams.entries()) {
      if (k === 'X-Amz-Signature') continue
      queryObj[k] = v
    }
    const canonicalQuery = buildCanonicalQueryString(queryObj)
    const signedHeaderNames = signedHeadersStr.split(';').filter(Boolean)
    const canonicalHeaders = signedHeaderNames
      .map((name) => {
        const val = req.headers[name]
        const str = Array.isArray(val) ? val.join(',') : (val ?? '')
        return `${name}:${str.trim().replace(/[ \t]+/g, ' ')}\n`
      })
      .join('')

    const canonicalRequest = [
      method,
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeadersStr,
      UNSIGNED_PAYLOAD,
    ].join('\n')

    const scope = `${dateStamp}/${region}/${service}/aws4_request`
    const stringToSign = [AWS4_ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
    const signingKey = deriveSigningKey(secretAccessKey, dateStamp, region, service)
    const expectedSig = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
    if (expectedSig !== providedSig) {
      return { ok: false, reason: `presign_mismatch:${expectedSig}!=${providedSig}` }
    }
    return { ok: true }
  }

  // Case 2: Authorization Header Auth
  const authHeader = String(req.headers['authorization'] ?? '')
  const match = authHeader.match(
    /^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\d{8})\/([^/]+)\/([^/]+)\/aws4_request, SignedHeaders=([^,]+), Signature=([0-9a-f]{64})$/,
  )
  if (!match) return { ok: false, reason: 'missing_or_malformed_authorization' }
  const [, ak, dateStamp, region, service, signedHeadersStr, providedSig] = match
  if (ak !== accessKeyId || region !== expectedRegion || service !== 's3') {
    return { ok: false, reason: 'credential_scope_mismatch' }
  }
  const amzDate = String(req.headers['x-amz-date'] ?? '')
  const payloadHash = String(req.headers['x-amz-content-sha256'] ?? '')
  if (payloadHash !== UNSIGNED_PAYLOAD) {
    const actualHash = body.byteLength > 0 ? sha256Hex(body) : EMPTY_PAYLOAD_SHA256
    if (actualHash !== payloadHash) {
      return { ok: false, reason: 'payload_sha256_mismatch' }
    }
  }

  const queryObj: Record<string, string> = {}
  for (const [k, v] of rawUrl.searchParams.entries()) {
    queryObj[k] = v
  }
  const canonicalQuery = buildCanonicalQueryString(queryObj)
  const signedHeaderNames = signedHeadersStr!.split(';').filter(Boolean)
  const canonicalHeaders = signedHeaderNames
    .map((name) => {
      const val = req.headers[name]
      const str = Array.isArray(val) ? val.join(',') : (val ?? '')
      return `${name}:${str.trim().replace(/[ \t]+/g, ' ')}\n`
    })
    .join('')

  const canonicalRequest = [
    method,
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeadersStr!,
    payloadHash,
  ].join('\n')

  const scope = `${dateStamp}/${region}/${service}/aws4_request`
  const stringToSign = [AWS4_ALGORITHM, amzDate, scope, sha256Hex(canonicalRequest)].join('\n')
  const signingKey = deriveSigningKey(secretAccessKey, dateStamp!, region!, service!)
  const expectedSig = createHmac('sha256', signingKey).update(stringToSign, 'utf8').digest('hex')
  if (expectedSig !== providedSig) {
    return { ok: false, reason: 'header_signature_mismatch' }
  }

  // Ensure path starts with /<bucket>
  if (!canonicalUri.startsWith(`/${expectedBucket}`)) {
    return { ok: false, reason: 'unknown_bucket' }
  }
  return { ok: true }
}

async function startMockS3Server(opts: {
  bucket: string
  region: string
  accessKeyId: string
  secretAccessKey: string
  listPageSize?: number
}): Promise<MockS3Server> {
  const objects = new Map<string, StoredMockObject>()
  const activeUploads = new Map<string, MockMultipartUpload>()
  const abortedUploadIds: string[] = []
  let uploadSeq = 0
  let copyCount = 0
  const pageSize = opts.listPageSize ?? 2

  const sendXml = (res: ServerResponse, status: number, xml: string, headers: Record<string, string> = {}) => {
    const buf = Buffer.from(xml, 'utf8')
    res.writeHead(status, {
      'Content-Type': 'application/xml',
      'Content-Length': String(buf.byteLength),
      ...headers,
    })
    res.end(buf)
  }

  const server: Server = createServer(async (req, res) => {
    try {
      const rawUrl = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`)
      const body = await readIncomingBody(req)
      const verified = verifySigV4IncomingRequest(
        req,
        rawUrl,
        body,
        opts.bucket,
        opts.region,
        opts.accessKeyId,
        opts.secretAccessKey,
      )
      if (!verified.ok) {
        sendXml(
          res,
          403,
          `<Error><Code>SignatureDoesNotMatch</Code><Message>${verified.reason}</Message></Error>`,
        )
        return
      }

      const method = (req.method ?? 'GET').toUpperCase()
      const pathWithoutLead = rawUrl.pathname.replace(/^\/+/, '')
      const slashIdx = pathWithoutLead.indexOf('/')
      const bucket = decodeURIComponent(slashIdx === -1 ? pathWithoutLead : pathWithoutLead.slice(0, slashIdx))
      const rawKeyPart = slashIdx === -1 ? '' : pathWithoutLead.slice(slashIdx + 1)
      const key = rawKeyPart
        ? rawKeyPart
            .split('/')
            .map((seg) => decodeURIComponent(seg))
            .join('/')
        : ''

      if (bucket !== opts.bucket) {
        sendXml(res, 404, `<Error><Code>NoSuchBucket</Code><Message>Bucket not found</Message></Error>`)
        return
      }

      // Bucket-level operations
      if (!key) {
        if (method === 'HEAD') {
          res.writeHead(200)
          res.end()
          return
        }
        if (method === 'GET' && rawUrl.searchParams.get('list-type') === '2') {
          const prefix = rawUrl.searchParams.get('prefix') ?? ''
          const afterKey = rawUrl.searchParams.get('continuation-token') ?? ''
          const allMatching = [...objects.keys()]
            .filter((k) => k.startsWith(prefix) && (!afterKey || k > afterKey))
            .sort()
          const slice = allMatching.slice(0, pageSize)
          const hasMore = slice.length < allMatching.length
          const nextToken = hasMore ? slice[slice.length - 1]! : ''
          const contentsXml = slice.map((k) => `<Contents><Key>${k}</Key></Contents>`).join('')
          sendXml(
            res,
            200,
            `<ListBucketResult><IsTruncated>${hasMore}</IsTruncated>${
              hasMore ? `<NextContinuationToken>${nextToken}</NextContinuationToken>` : ''
            }${contentsXml}</ListBucketResult>`,
          )
          return
        }
      }

      // Multipart Init: POST /bucket/key?uploads=
      if (method === 'POST' && rawUrl.searchParams.has('uploads')) {
        const uploadId = `upl_${++uploadSeq}`
        const metadata: Record<string, string> = {}
        for (const [h, v] of Object.entries(req.headers)) {
          if (h.startsWith('x-amz-meta-') && typeof v === 'string') {
            metadata[h.slice('x-amz-meta-'.length)] = v
          }
        }
        activeUploads.set(uploadId, {
          key,
          contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
          metadata,
          parts: new Map(),
        })
        sendXml(
          res,
          200,
          `<InitiateMultipartUploadResult><Bucket>${bucket}</Bucket><Key>${key}</Key><UploadId>${uploadId}</UploadId></InitiateMultipartUploadResult>`,
        )
        return
      }

      // Multipart UploadPart: PUT /bucket/key?partNumber=N&uploadId=ID
      if (method === 'PUT' && rawUrl.searchParams.has('uploadId') && rawUrl.searchParams.has('partNumber')) {
        const uploadId = rawUrl.searchParams.get('uploadId')!
        const partNumber = Number(rawUrl.searchParams.get('partNumber'))
        const upload = activeUploads.get(uploadId)
        if (!upload || upload.key !== key) {
          sendXml(res, 404, `<Error><Code>NoSuchUpload</Code><Message>Upload not found</Message></Error>`)
          return
        }
        const etag = `"${md5Hex(body)}"`
        upload.parts.set(partNumber, { data: body, etag })
        res.writeHead(200, { ETag: etag })
        res.end()
        return
      }

      // Multipart Complete: POST /bucket/key?uploadId=ID
      if (method === 'POST' && rawUrl.searchParams.has('uploadId')) {
        const uploadId = rawUrl.searchParams.get('uploadId')!
        const upload = activeUploads.get(uploadId)
        if (!upload || upload.key !== key) {
          sendXml(res, 404, `<Error><Code>NoSuchUpload</Code><Message>Upload not found</Message></Error>`)
          return
        }
        const xmlStr = body.toString('utf8')
        const partRegex = /<PartNumber>(\d+)<\/PartNumber>\s*<ETag>([^<]+)<\/ETag>/g
        const chunks: Buffer[] = []
        let m: RegExpExecArray | null
        while ((m = partRegex.exec(xmlStr)) !== null) {
          const partNum = Number(m[1])
          const expectedEtag = m[2]!.replace(/&quot;/g, '"').replace(/^"+|"+$/g, '')
          const storedPart = upload.parts.get(partNum)
          if (!storedPart || storedPart.etag.replace(/^"+|"+$/g, '') !== expectedEtag) {
            sendXml(res, 400, `<Error><Code>InvalidPart</Code><Message>Part ${partNum} mismatch</Message></Error>`)
            return
          }
          chunks.push(storedPart.data)
        }
        const assembled = Buffer.concat(chunks)
        const finalEtag = `"${md5Hex(assembled)}-${chunks.length}"`
        objects.set(key, {
          data: assembled,
          contentType: upload.contentType,
          etag: finalEtag,
          metadata: upload.metadata,
          lastModified: new Date().toUTCString(),
        })
        activeUploads.delete(uploadId)
        sendXml(
          res,
          200,
          `<CompleteMultipartUploadResult><Location>${rawUrl.origin}/${bucket}/${key}</Location><ETag>${finalEtag}</ETag></CompleteMultipartUploadResult>`,
        )
        return
      }

      // Multipart Abort: DELETE /bucket/key?uploadId=ID
      if (method === 'DELETE' && rawUrl.searchParams.has('uploadId')) {
        const uploadId = rawUrl.searchParams.get('uploadId')!
        activeUploads.delete(uploadId)
        abortedUploadIds.push(uploadId)
        res.writeHead(204)
        res.end()
        return
      }

      // CopyObject: PUT /bucket/dst with x-amz-copy-source
      if (method === 'PUT' && req.headers['x-amz-copy-source']) {
        const rawSrc = String(req.headers['x-amz-copy-source']).replace(/^\/+/, '')
        const srcSlash = rawSrc.indexOf('/')
        const srcBucket = decodeURIComponent(srcSlash === -1 ? rawSrc : rawSrc.slice(0, srcSlash))
        const srcKey = (srcSlash === -1 ? '' : rawSrc.slice(srcSlash + 1))
          .split('/')
          .map((s) => decodeURIComponent(s))
          .join('/')
        const srcObj = srcBucket === opts.bucket ? objects.get(srcKey) : undefined
        if (!srcObj) {
          sendXml(res, 404, `<Error><Code>NoSuchKey</Code><Message>Source missing</Message></Error>`)
          return
        }
        copyCount += 1
        objects.set(key, {
          data: Buffer.from(srcObj.data),
          contentType:
            req.headers['x-amz-metadata-directive'] === 'REPLACE' && req.headers['content-type']
              ? String(req.headers['content-type'])
              : srcObj.contentType,
          etag: srcObj.etag,
          metadata: { ...srcObj.metadata },
          lastModified: new Date().toUTCString(),
        })
        sendXml(res, 200, `<CopyObjectResult><ETag>${srcObj.etag}</ETag></CopyObjectResult>`)
        return
      }

      // PutObject: PUT /bucket/key
      if (method === 'PUT') {
        const metadata: Record<string, string> = {}
        for (const [h, v] of Object.entries(req.headers)) {
          if (h.startsWith('x-amz-meta-') && typeof v === 'string') {
            metadata[h.slice('x-amz-meta-'.length)] = v
          }
        }
        const etag = `"${md5Hex(body)}"`
        objects.set(key, {
          data: body,
          contentType: String(req.headers['content-type'] ?? 'application/octet-stream'),
          etag,
          metadata,
          lastModified: new Date().toUTCString(),
        })
        res.writeHead(200, { ETag: etag })
        res.end()
        return
      }

      // HeadObject / GetObject
      if (method === 'HEAD' || method === 'GET') {
        const obj = objects.get(key)
        if (!obj) {
          res.writeHead(404)
          res.end()
          return
        }
        const extraMeta: Record<string, string> = {}
        for (const [k, v] of Object.entries(obj.metadata)) {
          extraMeta[`x-amz-meta-${k}`] = v
        }
        const respDisposition = rawUrl.searchParams.get('response-content-disposition')
        const respContentType = rawUrl.searchParams.get('response-content-type')
        res.writeHead(200, {
          'Content-Type': respContentType || obj.contentType,
          'Content-Length': String(obj.data.byteLength),
          ETag: obj.etag,
          'Last-Modified': obj.lastModified,
          ...(respDisposition ? { 'Content-Disposition': respDisposition } : {}),
          ...extraMeta,
        })
        res.end(method === 'HEAD' ? undefined : obj.data)
        return
      }

      // DeleteObject
      if (method === 'DELETE') {
        objects.delete(key)
        res.writeHead(204)
        res.end()
        return
      }

      res.writeHead(405)
      res.end()
    } catch (err) {
      sendXml(
        res,
        500,
        `<Error><Code>InternalError</Code><Message>${err instanceof Error ? err.message : String(err)}</Message></Error>`,
      )
    }
  })

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${addr.port}`,
    objects,
    activeUploads,
    abortedUploadIds,
    get copyCount() {
      return copyCount
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

// ---- Test Suites ----

describe('AWS SigV4 deterministic test vectors & URL safety', () => {
  const awsCreds = {
    accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  }

  it('matches official AWS S3 SigV4 GET Object header auth test vector byte-for-byte', () => {
    const signed = signS3Request({
      method: 'GET',
      endpoint: 'https://s3.amazonaws.com',
      bucket: 'examplebucket',
      region: 'us-east-1',
      credentials: awsCreds,
      key: 'test.txt',
      headers: {
        Range: 'bytes=0-9',
      },
      payloadSha256: EMPTY_PAYLOAD_SHA256,
      now: new Date('2013-05-24T00:00:00Z'),
    })

    expect(signed.url).toBe('https://examplebucket.s3.amazonaws.com/test.txt')
    expect(signed.signedHeaders).toBe('host;range;x-amz-content-sha256;x-amz-date')
    expect(signed.signature).toBe(
      'f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
    expect(signed.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    )
  })

  it('matches official AWS S3 SigV4 PUT Object test vector (RFC 3986 special char + body hash)', () => {
    const payload = Buffer.from('Welcome to Amazon S3.', 'utf8')
    const signed = signS3Request({
      method: 'PUT',
      endpoint: 'https://s3.amazonaws.com',
      bucket: 'examplebucket',
      region: 'us-east-1',
      credentials: awsCreds,
      key: 'test$file.text',
      headers: {
        Date: 'Fri, 24 May 2013 00:00:00 GMT',
        'x-amz-storage-class': 'REDUCED_REDUNDANCY',
      },
      payloadSha256: sha256Hex(payload),
      now: new Date('2013-05-24T00:00:00Z'),
    })

    expect(signed.url).toBe('https://examplebucket.s3.amazonaws.com/test%24file.text')
    expect(signed.signature).toBe(
      '98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd',
    )
  })

  it('matches official AWS S3 SigV4 Query-String Presigned GET URL test vector byte-for-byte', () => {
    const presigned = createPresignedS3Url({
      method: 'GET',
      endpoint: 'https://s3.amazonaws.com',
      bucket: 'examplebucket',
      region: 'us-east-1',
      credentials: awsCreds,
      key: 'test.txt',
      expiresInSeconds: 86400,
      now: new Date('2013-05-24T00:00:00Z'),
    })

    expect(presigned.signature).toBe(
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    )
    expect(presigned.url).toBe(
      'https://examplebucket.s3.amazonaws.com/test.txt' +
        '?X-Amz-Algorithm=AWS4-HMAC-SHA256' +
        '&X-Amz-Credential=AKIAIOSFODNN7EXAMPLE%2F20130524%2Fus-east-1%2Fs3%2Faws4_request' +
        '&X-Amz-Date=20130524T000000Z' +
        '&X-Amz-Expires=86400' +
        '&X-Amz-SignedHeaders=host' +
        '&X-Amz-Signature=aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    )
  })

  it('supports Tencent COS, Alibaba OSS virtual-host, bucket-scoped acceleration domains, and R2 path-style', () => {
    const cos = buildS3TargetUrl({
      endpoint: 'https://cos.ap-guangzhou.myqcloud.com',
      bucket: 'ar-files-1251234567',
      key: '投标资料/技术方案 (终版) !\'*.pdf',
      forcePathStyle: false,
    })
    expect(cos.origin).toBe('https://ar-files-1251234567.cos.ap-guangzhou.myqcloud.com')
    expect(cos.canonicalUri).toBe(`/${uriEncode("投标资料/技术方案 (终版) !'*.pdf", false)}`)
    expect(cos.canonicalUri).toContain('%21%27%2A')

    // Acceleration domain already containing bucket prefix must NOT double-prefix
    const cosAccel = buildS3TargetUrl({
      endpoint: 'https://ar-files-1251234567.cos.accelerate.myqcloud.com',
      bucket: 'ar-files-1251234567',
      key: 'tenants/u1/doc.pdf',
      forcePathStyle: false,
    })
    expect(cosAccel.origin).toBe('https://ar-files-1251234567.cos.accelerate.myqcloud.com')

    const oss = buildS3TargetUrl({
      endpoint: 'https://s3.oss-cn-hangzhou.aliyuncs.com',
      bucket: 'agentrouter-hz',
      key: 'a/b.txt',
      forcePathStyle: false,
    })
    expect(oss.origin).toBe('https://agentrouter-hz.s3.oss-cn-hangzhou.aliyuncs.com')

    const r2 = buildS3TargetUrl({
      endpoint: 'https://acct123.r2.cloudflarestorage.com',
      bucket: 'agentrouter-r2',
      key: 'a/b.txt',
      forcePathStyle: true,
    })
    expect(r2.origin).toBe('https://acct123.r2.cloudflarestorage.com')
    expect(r2.canonicalUri).toBe('/agentrouter-r2/a/b.txt')
  })

  it('strictly rejects bucket and key traversal, control chars, and malformed inputs', () => {
    const badKeys = [
      '',
      '/leading-slash.txt',
      'trailing-slash/',
      '../escape.txt',
      'a/../../escape.txt',
      'a/./b.txt',
      'a/%2e%2e/secret.txt',
      'a/%2f/b.txt',
      'a\\b.txt',
      'C:/windows/system.ini',
      'null\0byte.txt',
      'ctrl\nchar.txt',
      'a//double-slash.txt',
      'x'.repeat(1025),
    ]
    for (const k of badKeys) {
      expect(() => sanitizeObjectKey(k), `should reject key ${JSON.stringify(k)}`).toThrow()
    }
    // Legitimate literal '%' in filename stays allowed
    expect(sanitizeObjectKey('tenants/u1/报价单 100%.pdf')).toBe('tenants/u1/报价单 100%.pdf')

    const badBuckets = ['', 'ab', 'UPPER-CASE', 'bad/bucket', 'bad..bucket', 'a?b=1', 'a@b', 'a.-b']
    for (const b of badBuckets) {
      expect(() => sanitizeBucketName(b), `should reject bucket ${JSON.stringify(b)}`).toThrow()
    }
    expect(sanitizeBucketName('agentrouter-dev-1251234567')).toBe('agentrouter-dev-1251234567')

    expect(
      redactUrlForError('https://b.cos.myqcloud.com/k?X-Amz-Signature=secret123&X-Amz-Credential=ak'),
    ).toBe('https://b.cos.myqcloud.com/k')
  })
})

describe('S3CompatObjectStorage end-to-end against SigV4-verifying mock S3 server', () => {
  const bucket = 'ar-test-1250000000'
  const region = 'ap-guangzhou'
  const accessKeyId = 'AKID_TEST_CONTAINER_001'
  const secretAccessKey = 'SECRET_KEY_MUST_NEVER_LEAK_XYZ987'

  let mockS3: MockS3Server
  let provider: S3CompatObjectStorage

  beforeAll(async () => {
    mockS3 = await startMockS3Server({
      bucket,
      region,
      accessKeyId,
      secretAccessKey,
      listPageSize: 2,
    })
    provider = new S3CompatObjectStorage({
      endpoint: mockS3.url,
      publicEndpoint: mockS3.url,
      region,
      bucket,
      accessKeyId,
      secretAccessKey,
      forcePathStyle: true,
      keyPrefix: 'containers/test-app',
      multipartPartSizeBytes: 64 * 1024, // 64 KiB for fast multi-part stream tests
    })
  })

  afterAll(async () => {
    await mockS3.close()
  })

  it('passes HeadBucket checkAccessible and ensureReady', async () => {
    await expect(provider.checkAccessible()).resolves.toBeUndefined()
    await expect(provider.ensureReady()).resolves.toBeUndefined()
  })

  it('puts, heads, reads (with SHA-256 verification), copies server-side, and deletes UTF-8 keys', async () => {
    const key = 'tenants/loc_u1/projects/prj_1/inputs/fil_1/技术标书 (终版).pdf'
    const payload = Buffer.from('PDF-MOCK-PAYLOAD-中文内容-2026', 'utf8')
    const expectedSha = sha256Hex(payload)

    const stored = await provider.putFile({
      key,
      data: payload,
      contentType: 'application/pdf',
      expectedSha256: expectedSha,
    })
    expect(stored.key).toBe(key)
    expect(stored.bytes).toBe(payload.byteLength)
    expect(stored.sha256).toBe(expectedSha)
    expect(stored.etag).toBeTruthy()
    expect(mockS3.objects.has(`containers/test-app/${key}`)).toBe(true)

    const head = await provider.headFile(key)
    expect(head).not.toBeNull()
    expect(head!.bytes).toBe(payload.byteLength)
    expect(head!.contentType).toBe('application/pdf')
    expect(head!.sha256).toBe(expectedSha)

    const fetched = await provider.getFile(key, expectedSha)
    expect(Buffer.from(fetched).equals(payload)).toBe(true)

    const streamedHash = await provider.computeFileSha256(key)
    expect(streamedHash).toEqual({ bytes: payload.byteLength, sha256: expectedSha })

    await expect(provider.getFile(key, '0'.repeat(64))).rejects.toMatchObject({
      status: 500,
      code: 'file_integrity_error',
    })

    // Server-side CopyObject (instant dedup without downloading bytes!)
    const copyKey = 'tenants/loc_u1/projects/prj_1/inputs/fil_2/技术标书副本.pdf'
    const beforeCopies = mockS3.copyCount
    const copied = await provider.copyFile({ sourceKey: key, destinationKey: copyKey })
    expect(copied.key).toBe(copyKey)
    expect(mockS3.copyCount).toBe(beforeCopies + 1)

    // Deleting source keeps copied object completely readable
    await provider.deleteFile(key)
    expect(await provider.headFile(key)).toBeNull()
    const copyBytes = await provider.getFile(copyKey, expectedSha)
    expect(Buffer.from(copyBytes).equals(payload)).toBe(true)

    // Delete is idempotent
    await provider.deleteFile(copyKey)
    await expect(provider.deleteFile(copyKey)).resolves.toBeUndefined()
  })

  it('streams both small files (single PUT) and large files (auto-multipart) and aborts on errors', async () => {
    // 1. Small stream (< 64 KiB -> single PutObject)
    const smallBuf = Buffer.from('small-stream-content-hello-world', 'utf8')
    const smallRes = await provider.putFileFromStream({
      key: 'tenants/u1/projects/p2/inputs/fil_s1/small.txt',
      stream: (async function* () {
        yield smallBuf.subarray(0, 10)
        yield smallBuf.subarray(10)
      })(),
      contentType: 'text/plain',
      maxBytes: 1024 * 1024,
      expectedSha256: sha256Hex(smallBuf),
    })
    expect(smallRes.bytes).toBe(smallBuf.byteLength)
    expect(Buffer.from(await provider.getFile(smallRes.key)).equals(smallBuf)).toBe(true)

    // 2. Large stream (150 KiB across 3 multipart parts: 64K + 64K + 22K)
    const largeBuf = Buffer.alloc(150 * 1024)
    for (let i = 0; i < largeBuf.length; i++) largeBuf[i] = i % 251
    const largeSha = sha256Hex(largeBuf)
    const largeRes = await provider.putFileFromStream({
      key: 'tenants/u1/projects/p2/inputs/fil_l1/large.bin',
      stream: (async function* () {
        for (let offset = 0; offset < largeBuf.length; offset += 25 * 1024) {
          yield largeBuf.subarray(offset, Math.min(offset + 25 * 1024, largeBuf.length))
        }
      })(),
      contentType: 'application/octet-stream',
      maxBytes: 1024 * 1024,
      expectedSha256: largeSha,
    })
    expect(largeRes.bytes).toBe(largeBuf.byteLength)
    expect(largeRes.sha256).toBe(largeSha)
    expect(largeRes.etag).toContain('-3') // 3 multipart parts assembled
    const downloadedLarge = await provider.getFile(largeRes.key, largeSha)
    expect(Buffer.from(downloadedLarge).equals(largeBuf)).toBe(true)

    // 3. Large stream exceeding maxRemainingBytes aborts in-flight multipart upload cleanly
    const abortedBefore = mockS3.abortedUploadIds.length
    await expect(
      provider.putFileFromStream({
        key: 'tenants/u1/projects/p2/inputs/fil_abort/over-quota.bin',
        stream: (async function* () {
          yield Buffer.alloc(70 * 1024, 0xaa) // triggers multipart upload part 1
          yield Buffer.alloc(40 * 1024, 0xbb) // crosses 100 KiB quota
        })(),
        maxBytes: 1024 * 1024,
        maxRemainingBytes: 100 * 1024,
      }),
    ).rejects.toMatchObject({ status: 413, code: 'project_storage_quota_exceeded' })
    expect(mockS3.abortedUploadIds.length).toBe(abortedBefore + 1)
    expect(mockS3.activeUploads.size).toBe(0)
    expect(await provider.headFile('tenants/u1/projects/p2/inputs/fil_abort/over-quota.bin')).toBeNull()

    // 4. Large stream with mismatched expectedSha256 aborts BEFORE completing object
    const abortedBeforeSha = mockS3.abortedUploadIds.length
    await expect(
      provider.putFileFromStream({
        key: 'tenants/u1/projects/p2/inputs/fil_badsha/bad.bin',
        stream: (async function* () {
          yield Buffer.alloc(80 * 1024, 0xcc)
        })(),
        maxBytes: 1024 * 1024,
        expectedSha256: 'f'.repeat(64),
      }),
    ).rejects.toMatchObject({ status: 400, code: 'sha256_mismatch' })
    expect(mockS3.abortedUploadIds.length).toBe(abortedBeforeSha + 1)
    expect(await provider.headFile('tenants/u1/projects/p2/inputs/fil_badsha/bad.bin')).toBeNull()
  })

  it('executes presigned direct PUT and presigned GET end-to-end and rejects tampered signatures', async () => {
    const key = 'tenants/u1/projects/p3/inputs/fil_pre1/direct-upload.pdf'
    const payload = Buffer.from('direct-browser-to-cos-payload-bytes', 'utf8')

    const putPresign = await provider.createPresignedPutUrl({
      key,
      contentType: 'application/pdf',
      contentLength: payload.byteLength,
      expiresInSeconds: 300,
    })
    expect(putPresign.method).toBe('PUT')
    expect(putPresign.headers['Content-Type']).toBe('application/pdf')
    expect(putPresign.url).toContain('X-Amz-Signature=')
    expect(putPresign.url).not.toContain(secretAccessKey)

    // Real browser-style direct PUT without server credentials
    const putRes = await fetch(putPresign.url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(payload.byteLength),
      },
      body: payload,
    })
    expect(putRes.status).toBe(200)

    // Tampered Content-Length (mismatching signed content-length) must fail SigV4 check with 403
    const biggerBody = Buffer.concat([payload, Buffer.from('EXTRA')])
    const tamperedLenRes = await fetch(putPresign.url, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(biggerBody.byteLength),
      },
      body: biggerBody,
    })
    expect(tamperedLenRes.status).toBe(403)

    // Tampered URL signature must fail with 403
    const tamperedUrl = putPresign.url.replace(/X-Amz-Signature=[0-9a-f]{64}/, `X-Amz-Signature=${'0'.repeat(64)}`)
    const tamperedSigRes = await fetch(tamperedUrl, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Length': String(payload.byteLength),
      },
      body: payload,
    })
    expect(tamperedSigRes.status).toBe(403)

    // Verify object via HEAD and download via presigned GET
    const head = await provider.headFile(key)
    expect(head?.bytes).toBe(payload.byteLength)

    const getPresign = await provider.createPresignedGetUrl({
      key,
      expiresInSeconds: 120,
      responseContentDisposition: 'attachment; filename="direct-upload.pdf"',
    })
    const getRes = await fetch(getPresign.url)
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('content-disposition')).toBe('attachment; filename="direct-upload.pdf"')
    const downloaded = Buffer.from(await getRes.arrayBuffer())
    expect(downloaded.equals(payload)).toBe(true)
  })

  it('executes presigned multipart upload (init -> signPart -> browser PUTs -> complete) and abort', async () => {
    const key = 'tenants/u1/projects/p4/inputs/fil_mp1/huge-archive.zip'
    const part1 = Buffer.from('PART-ONE-DATA-'.repeat(100), 'utf8')
    const part2 = Buffer.from('PART-TWO-DATA-'.repeat(80), 'utf8')

    const init = await provider.initMultipartUpload({
      key,
      contentType: 'application/zip',
    })
    expect(init.uploadId).toBeTruthy()

    const signedPart1 = await provider.signMultipartPart({
      key,
      uploadId: init.uploadId,
      partNumber: 1,
      contentLength: part1.byteLength,
    })
    const signedPart2 = await provider.signMultipartPart({
      key,
      uploadId: init.uploadId,
      partNumber: 2,
      contentLength: part2.byteLength,
    })

    const r1 = await fetch(signedPart1.url, { method: 'PUT', body: part1 })
    const r2 = await fetch(signedPart2.url, { method: 'PUT', body: part2 })
    expect(r1.status).toBe(200)
    expect(r2.status).toBe(200)

    const completed = await provider.completeMultipartUpload({
      key,
      uploadId: init.uploadId,
      parts: [
        { partNumber: 2, etag: r2.headers.get('etag')! },
        { partNumber: 1, etag: r1.headers.get('etag')! },
      ],
    })
    expect(completed.key).toBe(key)
    expect(completed.etag).toBeTruthy()

    const full = Buffer.from(await provider.getFile(key))
    expect(full.equals(Buffer.concat([part1, part2]))).toBe(true)

    // Explicit abort test
    const initAbort = await provider.initMultipartUpload({ key: `${key}.aborted` })
    await provider.abortMultipartUpload({ key: `${key}.aborted`, uploadId: initAbort.uploadId })
    expect(mockS3.activeUploads.has(initAbort.uploadId)).toBe(false)
  })

  it('paginates deletePrefix safely without affecting sibling prefixes (p1 vs p10)', async () => {
    await provider.putFile({ key: 'tenants/u1/projects/p1/inputs/f1/a.txt', data: Buffer.from('a') })
    await provider.putFile({ key: 'tenants/u1/projects/p1/inputs/f2/b.txt', data: Buffer.from('b') })
    await provider.putFile({ key: 'tenants/u1/projects/p1/working/f3/c.txt', data: Buffer.from('c') })
    await provider.putFile({ key: 'tenants/u1/projects/p10/inputs/f4/keep.txt', data: Buffer.from('keep') })

    await provider.deletePrefix('tenants/u1/projects/p1')

    expect(await provider.headFile('tenants/u1/projects/p1/inputs/f1/a.txt')).toBeNull()
    expect(await provider.headFile('tenants/u1/projects/p1/inputs/f2/b.txt')).toBeNull()
    expect(await provider.headFile('tenants/u1/projects/p1/working/f3/c.txt')).toBeNull()
    // Sibling project p10 MUST remain untouched!
    const kept = await provider.getFile('tenants/u1/projects/p10/inputs/f4/keep.txt')
    expect(Buffer.from(kept).toString('utf8')).toBe('keep')
  })

  it('never leaks secretAccessKey in error messages', async () => {
    const badProvider = new S3CompatObjectStorage({
      endpoint: mockS3.url,
      region,
      bucket,
      accessKeyId,
      secretAccessKey: 'TOP_SECRET_CREDENTIAL_DO_NOT_LEAK_42',
      forcePathStyle: true,
    })

    let caughtMessage = ''
    try {
      await badProvider.checkAccessible()
    } catch (err) {
      caughtMessage = err instanceof Error ? err.message : String(err)
    }
    expect(caughtMessage).toContain('403')
    expect(caughtMessage).not.toContain('TOP_SECRET_CREDENTIAL_DO_NOT_LEAK_42')
  })
})

describe('LocalDiskStorage ObjectStorageProvider parity', () => {
  let tmpDir: string
  let local: LocalDiskStorage

  beforeAll(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'ar-local-storage-test-'))
    local = new LocalDiskStorage(tmpDir)
    await local.ensureReady()
  })

  afterAll(async () => {
    await rm(tmpDir, { recursive: true, force: true })
  })

  it('supports put, stream, head, get, independent copy, delete, deletePrefix, and returns 501 on presign', async () => {
    const srcKey = 'tenants/u1/projects/p1/inputs/f1/doc.txt'
    const copyKey = 'tenants/u1/projects/p1/inputs/f2/doc-copy.txt'
    const payload = Buffer.from('local-disk-content-verify', 'utf8')

    const put = await local.putFile({ key: srcKey, data: payload })
    expect(put.bytes).toBe(payload.byteLength)
    expect((await local.headFile(srcKey))?.bytes).toBe(payload.byteLength)

    await local.copyFile({ sourceKey: srcKey, destinationKey: copyKey })
    await local.deleteFile(srcKey)
    expect(await local.headFile(srcKey)).toBeNull()
    expect(Buffer.from(await local.getFile(copyKey, put.sha256)).equals(payload)).toBe(true)

    const streamed = await local.putFileFromStream({
      key: 'tenants/u1/projects/p1/inputs/f3/stream.txt',
      stream: (async function* () {
        yield Buffer.from('hello ')
        yield Buffer.from('stream')
      })(),
      maxBytes: 1024,
    })
    expect(streamed.bytes).toBe(12)

    await local.deletePrefix('tenants/u1/projects/p1')
    expect(await local.headFile(copyKey)).toBeNull()
    expect(await local.headFile(streamed.key)).toBeNull()

    await expect(local.createPresignedPutUrl({ key: srcKey })).rejects.toBeInstanceOf(HttpError)
    await expect(local.createPresignedPutUrl({ key: srcKey })).rejects.toMatchObject({
      status: 501,
      code: 'direct_upload_not_configured',
    })
  })
})

describe('PresignUploadToken HMAC signing & tamper defense', () => {
  const secret = 'test-session-secret-0123456789abcdef'

  it('signs and verifies valid tokens and rejects tampered, wrong-secret, or expired tokens', () => {
    const nowMs = Date.UTC(2026, 11, 25, 8, 0, 0)
    const token = signPresignUploadToken(
      {
        v: 1,
        projectId: 'prj_abc',
        subject: 'loc_user1',
        fileId: 'fil_123',
        area: 'inputs',
        relativePath: '标书/方案.pdf',
        filename: '方案.pdf',
        mimeType: 'application/pdf',
        key: 'tenants/loc_user1/projects/prj_abc/inputs/fil_123/标书/方案.pdf',
        expectedBytes: 4096,
        uploadedBy: 'customer',
        exp: Math.floor(nowMs / 1000) + 900,
      },
      secret,
    )

    const verified = verifyPresignUploadToken(token, secret, nowMs + 1000)
    expect(verified.projectId).toBe('prj_abc')
    expect(verified.fileId).toBe('fil_123')
    expect(verified.expectedBytes).toBe(4096)

    // Wrong secret rejected
    expect(() => verifyPresignUploadToken(token, 'wrong-secret', nowMs + 1000)).toThrow(HttpError)

    // Tampered payload rejected
    const [b64, sig] = token.split('.')
    const tamperedPayload = Buffer.from(
      Buffer.from(b64!, 'base64url').toString('utf8').replace('prj_abc', 'prj_xyz'),
      'utf8',
    ).toString('base64url')
    expect(() => verifyPresignUploadToken(`${tamperedPayload}.${sig}`, secret, nowMs + 1000)).toThrow(
      HttpError,
    )

    // Expired token returns 410
    expect(() => verifyPresignUploadToken(token, secret, nowMs + 901_000)).toThrowError(
      expect.objectContaining({ status: 410, code: 'upload_token_expired' }),
    )
  })
})

async function createIsolatedTestDb(): Promise<{ databaseUrl: string; close: () => Promise<void> }> {
  const externalUrl = process.env.TEST_DATABASE_URL?.trim()
  if (externalUrl) {
    const pool = createDatabasePool(externalUrl)
    await bootstrapSchema(pool)
    await pool.query(
      `TRUNCATE TABLE approval_callbacks, signal_cases, signal_deliveries,
                      telemetry_outbox, project_usage_reports, project_usage_conversations,
                      credit_ledger, credit_holds, credit_accounts,
                      topup_orders, customer_accounts,
                      vault_items, vault_profiles, sandbox_files,
                      space_files, project_events, projects, container_config CASCADE`,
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
  const match = socketServer.getServerConn().match(/:(\d+)$/)
  if (!match) throw new Error('Failed to parse PGLiteSocketServer port')
  return {
    databaseUrl: `postgres://postgres@127.0.0.1:${match[1]}/postgres`,
    close: async () => {
      await socketServer.stop()
      await pglite.close()
      if (prevPoolMax === undefined) delete process.env.PG_POOL_MAX
      else process.env.PG_POOL_MAX = prevPoolMax
    },
  }
}

describe('RuntimeConfig & Container Runtime presigned direct upload integration', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!().catch(() => {})
    }
  })

  it('defaults STORAGE_PROVIDER to local and validates S3 env vars cleanly without leaking secrets', () => {
    const baseEnv = {
      DATABASE_URL: 'postgres://postgres@127.0.0.1:5432/postgres',
      BRIDGE_TOKEN: 'brg_test',
    }
    const localCfg = loadRuntimeConfig(baseEnv)
    expect(localCfg.storage.provider).toBe('local')
    expect(localCfg.storage.s3).toBeUndefined()

    expect(() => loadRuntimeConfig({ ...baseEnv, STORAGE_PROVIDER: 'gcs' })).toThrow(
      /Invalid STORAGE_PROVIDER/,
    )
    expect(() =>
      loadRuntimeConfig({
        ...baseEnv,
        STORAGE_PROVIDER: 's3',
        S3_ENDPOINT: 'https://cos.ap-guangzhou.myqcloud.com',
        S3_SECRET_ACCESS_KEY: 'DO_NOT_LEAK_SECRET_KEY',
      }),
    ).toThrow(/S3_REGION.*S3_BUCKET.*S3_ACCESS_KEY_ID/)

    const s3Cfg = loadRuntimeConfig({
      ...baseEnv,
      STORAGE_PROVIDER: 's3',
      S3_ENDPOINT: 'https://cos-internal.ap-guangzhou.tencentcos.cn',
      S3_PUBLIC_ENDPOINT: 'https://cos.accelerate.myqcloud.com',
      S3_REGION: 'ap-guangzhou',
      S3_BUCKET: 'ar-prod-1250000000',
      S3_ACCESS_KEY_ID: 'AKID_SAMPLE',
      S3_SECRET_ACCESS_KEY: 'SECRET_SAMPLE',
      S3_FORCE_PATH_STYLE: 'false',
      S3_KEY_PREFIX: '/containers/app-1/',
      S3_PRESIGN_EXPIRES_SECONDS: '600',
    })
    expect(s3Cfg.storage.provider).toBe('s3')
    expect(s3Cfg.storage.s3).toMatchObject({
      endpoint: 'https://cos-internal.ap-guangzhou.tencentcos.cn',
      publicEndpoint: 'https://cos.accelerate.myqcloud.com',
      region: 'ap-guangzhou',
      bucket: 'ar-prod-1250000000',
      forcePathStyle: false,
      keyPrefix: 'containers/app-1',
      presignExpiresSeconds: 600,
    })
  })

  it(
    'returns 501 direct_upload_not_configured gracefully when STORAGE_PROVIDER=local (default)',
    { timeout: 30_000 },
    async () => {
      const db = await createIsolatedTestDb()
      cleanups.push(() => db.close())
      const storageDir = await mkdtemp(path.join(os.tmpdir(), 'ar-local-presign-501-'))
      cleanups.push(() => rm(storageDir, { recursive: true, force: true }))

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        STORAGE_DIR: storageDir,
        BRIDGE_TOKEN: 'brg_local_501',
        AUTH_MODE: 'dev_header',
      })
      cleanups.push(() => runtime.close())

      const createRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_local' },
        body: JSON.stringify({ title: 'Local Storage Project' }),
      })
      expect(createRes.status).toBe(201)
      const { project } = (await createRes.json()) as { project: { id: string } }

      const presignRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/files/presign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_local' },
          body: JSON.stringify({ filename: 'doc.pdf', bytes: 100 }),
        },
      )
      expect(presignRes.status).toBe(501)
      expect(((await presignRes.json()) as { error: { code: string } }).error.code).toBe(
        'direct_upload_not_configured',
      )

      const completeRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_local' },
          body: JSON.stringify({ uploadToken: 'dummy' }),
        },
      )
      expect(completeRes.status).toBe(501)

      // Unauthorized user gets 404/403 (never 501 capability probe)
      const unauthRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${project.id}/files/presign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'other_user' },
          body: JSON.stringify({ filename: 'doc.pdf', bytes: 100 }),
        },
      )
      expect([403, 404]).toContain(unauthRes.status)
    },
  )

  it(
    'runs full S3 presigned direct upload, HEAD verification, server-side CopyObject dedup, cross-project isolation, and atomic storage quota enforcement',
    { timeout: 30_000 },
    async () => {
      const db = await createIsolatedTestDb()
      cleanups.push(() => db.close())
      const mockS3 = await startMockS3Server({
        bucket: 'ar-e2e-1250000000',
        region: 'ap-guangzhou',
        accessKeyId: 'AKID_E2E',
        secretAccessKey: 'SECRET_E2E_DO_NOT_LEAK',
      })
      cleanups.push(() => mockS3.close())

      const runtime = await startContainerRuntime({
        HOST: '127.0.0.1',
        PORT: '0',
        DATABASE_URL: db.databaseUrl,
        BRIDGE_TOKEN: 'brg_s3_e2e',
        AUTH_MODE: 'dev_header',
        SESSION_SECRET: 's3-e2e-session-secret',
        STORAGE_PROVIDER: 's3',
        S3_ENDPOINT: mockS3.url,
        S3_PUBLIC_ENDPOINT: mockS3.url,
        S3_REGION: 'ap-guangzhou',
        S3_BUCKET: 'ar-e2e-1250000000',
        S3_ACCESS_KEY_ID: 'AKID_E2E',
        S3_SECRET_ACCESS_KEY: 'SECRET_E2E_DO_NOT_LEAK',
        S3_FORCE_PATH_STYLE: 'true',
        S3_KEY_PREFIX: 'containers/e2e',
        MAX_UPLOAD_BYTES: '1000',
        MAX_PROJECT_STORAGE_BYTES: '1200',
      })
      cleanups.push(() => runtime.close())

      // 1. Health check exercises HeadBucket
      const healthRes = await fetch(`${runtime.baseUrl}/api/health`)
      expect(healthRes.status).toBe(200)

      // Create Project A & Project B
      const projARes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
        body: JSON.stringify({ title: 'S3 Project A' }),
      })
      const { project: projA } = (await projARes.json()) as { project: { id: string } }

      const projBRes = await fetch(`${runtime.baseUrl}/api/container/v1/projects`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
        body: JSON.stringify({ title: 'S3 Project B' }),
      })
      const { project: projB } = (await projBRes.json()) as { project: { id: string } }

      // 2. Presign -> Direct PUT -> Complete (omitting sha256 so server streams hash cleanly!)
      const payloadA = Buffer.from('A'.repeat(400), 'utf8')
      const shaA = sha256Hex(payloadA)
      const presignA = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({
            filename: '标书原件.pdf',
            relativePath: '标书目录/标书原件.pdf',
            mimeType: 'application/pdf',
            bytes: payloadA.byteLength,
          }),
        },
      )
      expect(presignA.status).toBe(200)
      const preA = (await presignA.json()) as {
        uploadToken: string
        fileId: string
        key: string
        uploadUrl: string
        headers: Record<string, string>
      }

      // Completing before uploading to S3 must fail with 404 uploaded_object_not_found
      const missingRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: preA.uploadToken }),
        },
      )
      expect(missingRes.status).toBe(404)
      expect(((await missingRes.json()) as { error: { code: string } }).error.code).toBe(
        'uploaded_object_not_found',
      )

      // Direct browser PUT straight to mock S3 (no container auth headers!)
      const s3PutRes = await fetch(preA.uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': preA.headers['Content-Type']!,
          'Content-Length': String(payloadA.byteLength),
        },
        body: payloadA,
      })
      expect(s3PutRes.status).toBe(200)

      // Replaying Project A's uploadToken against Project B must be rejected with 403!
      const hijackRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projB.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: preA.uploadToken }),
        },
      )
      expect(hijackRes.status).toBe(403)
      expect(((await hijackRes.json()) as { error: { code: string } }).error.code).toBe(
        'token_project_mismatch',
      )

      // Legitimate complete on Project A -> 201 Created + real SHA-256
      const completeA = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: preA.uploadToken }),
        },
      )
      expect(completeA.status).toBe(201)
      const compBody = (await completeA.json()) as {
        file: { id: string; bytes: number; sha256: string }
        deduplicated: boolean
      }
      expect(compBody.deduplicated).toBe(false)
      expect(compBody.file.id).toBe(preA.fileId)
      expect(compBody.file.bytes).toBe(400)
      expect(compBody.file.sha256).toBe(shaA)

      // Idempotent retry on /complete -> 200 deduplicated=true
      const retryComplete = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: preA.uploadToken }),
        },
      )
      expect(retryComplete.status).toBe(200)
      expect(((await retryComplete.json()) as { deduplicated: boolean }).deduplicated).toBe(true)

      // Download route reads back exact bytes from S3 with SHA-256 verification
      const dlRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/${compBody.file.id}/download`,
        { headers: { 'X-Subject': 'cust_a' } },
      )
      expect(dlRes.status).toBe(200)
      expect(Buffer.from(await dlRes.arrayBuffer()).equals(payloadA)).toBe(true)

      // 3. Same-project instant-check triggers server-side CopyObject on S3 (0 download!)
      const copiesBefore = mockS3.copyCount
      const instantRes = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/instant-check`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({
            items: [
              {
                clientKey: 'dup-1',
                filename: '标书副本.pdf',
                relativePath: '附件/标书副本.pdf',
                bytes: 400,
                sha256: shaA,
              },
            ],
          }),
        },
      )
      expect(instantRes.status).toBe(200)
      const instantBody = (await instantRes.json()) as {
        results: Array<{ status: string; file?: { id: string } }>
      }
      expect(instantBody.results[0]?.status).toBe('instant_deduped')
      expect(mockS3.copyCount).toBe(copiesBefore + 1)

      // 4. Atomic project storage quota (used=800 / cap=1200):
      //    Pre-sign of 500 bytes fails immediately with 413
      const overQuotaPre = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ filename: 'too-big.bin', bytes: 500 }),
        },
      )
      expect(overQuotaPre.status).toBe(413)
      expect(((await overQuotaPre.json()) as { error: { code: string } }).error.code).toBe(
        'project_storage_quota_exceeded',
      )

      //    Two concurrent 300-byte presigns (each fits under 800+300 <= 1200) ->
      //    1st completes (used=1100), 2nd fails at /complete with 413 AND deletes orphan S3 object!
      const buf300 = Buffer.from('B'.repeat(300), 'utf8')
      const [p1Res, p2Res] = await Promise.all([
        fetch(`${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ filename: 'race1.bin', bytes: 300, sha256: sha256Hex(buf300) }),
        }),
        fetch(`${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ filename: 'race2.bin', bytes: 300, sha256: sha256Hex(buf300) }),
        }),
      ])
      expect(p1Res.status).toBe(200)
      expect(p2Res.status).toBe(200)
      const p1 = (await p1Res.json()) as { uploadToken: string; uploadUrl: string; key: string; headers: Record<string, string> }
      const p2 = (await p2Res.json()) as { uploadToken: string; uploadUrl: string; key: string; headers: Record<string, string> }

      expect(
        (await fetch(p1.uploadUrl, { method: 'PUT', headers: { 'Content-Type': p1.headers['Content-Type']!, 'Content-Length': '300' }, body: buf300 })).status,
      ).toBe(200)
      expect(
        (await fetch(p2.uploadUrl, { method: 'PUT', headers: { 'Content-Type': p2.headers['Content-Type']!, 'Content-Length': '300' }, body: buf300 })).status,
      ).toBe(200)

      const c1 = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: p1.uploadToken }),
        },
      )
      expect(c1.status).toBe(201)

      const c2 = await fetch(
        `${runtime.baseUrl}/api/container/v1/projects/${projA.id}/files/presign/complete`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Subject': 'cust_a' },
          body: JSON.stringify({ uploadToken: p2.uploadToken }),
        },
      )
      expect(c2.status).toBe(413)
      expect(((await c2.json()) as { error: { code: string } }).error.code).toBe(
        'project_storage_quota_exceeded',
      )
      // Orphan S3 object from rejected race2.bin must have been cleaned up!
      expect(mockS3.objects.has(`containers/e2e/${p2.key}`)).toBe(false)
    },
  )
})
