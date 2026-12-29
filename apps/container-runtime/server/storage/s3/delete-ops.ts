import { sanitizeObjectKey } from '../s3-sigv4.ts'
import { cancelResponseBody, type S3ClientContext } from './http-client.ts'
import { extractAllXmlTags, extractXmlTag } from './xml.ts'

export async function deleteObject(client: S3ClientContext, key: string): Promise<void> {
  if (!key) return
  const logicalKey = sanitizeObjectKey(key)
  const fullKey = client.resolveObjectKey(logicalKey)

  const res = await client.sendSigned({
    method: 'DELETE',
    key: fullKey,
  })
  if (res.status === 404 || res.ok) {
    cancelResponseBody(res)
    return
  }
  throw await client.formatHttpFailure('DeleteObject', res, logicalKey)
}

export async function deleteObjectsByPrefix(
  client: S3ClientContext,
  prefix: string,
): Promise<void> {
  const fullPrefix = client.resolveListPrefix(prefix)
  const seenTokens = new Set<string>()
  const maxPages = client.maxDeletePrefixPages
  let continuationToken: string | undefined
  let pages = 0

  while (pages < maxPages) {
    pages += 1
    const res = await client.sendSigned({
      method: 'GET',
      query: {
        'list-type': '2',
        prefix: fullPrefix,
        ...(continuationToken ? { 'continuation-token': continuationToken } : {}),
      },
    })
    if (res.status === 404) {
      cancelResponseBody(res)
      return
    }
    if (!res.ok) {
      throw await client.formatHttpFailure('ListObjectsV2', res)
    }
    const xml = await res.text()
    // Preserve exact leading/trailing spaces inside <Key> to avoid 404 orphan leaks.
    const keys = extractAllXmlTags(xml, 'Key', { trim: false })

    // Delete individually with bounded concurrency (avoids Content-MD5 vs CRC32 quirks across COS/OSS/R2).
    const concurrency = 8
    for (let i = 0; i < keys.length; i += concurrency) {
      const batch = keys.slice(i, i + concurrency)
      await Promise.all(
        batch.map(async (fullKey) => {
          if (!fullKey.startsWith(fullPrefix)) return
          const delRes = await client.sendSigned({
            method: 'DELETE',
            key: fullKey,
          })
          if (delRes.ok || delRes.status === 404) {
            cancelResponseBody(delRes)
            return
          }
          throw await client.formatHttpFailure('DeleteObject', delRes, fullKey)
        }),
      )
    }

    const isTruncated = extractXmlTag(xml, 'IsTruncated')?.toLowerCase() === 'true'
    const nextToken = isTruncated ? extractXmlTag(xml, 'NextContinuationToken') : undefined
    if (!nextToken || seenTokens.has(nextToken)) {
      break
    }
    seenTokens.add(nextToken)
    continuationToken = nextToken
  }
}
