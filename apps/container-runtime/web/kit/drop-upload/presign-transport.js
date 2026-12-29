// Optional Presigned Direct Upload transport adapter (S3 / COS / OSS / R2).
// Gracefully falls back to streaming upload when backend returns 501 (STORAGE_PROVIDER=local).

import { isDirectUploadNotConfiguredError } from './constants.js'

export function createPresignTransportAdapter({
  presignFile,
  completePresignedFile,
  fallbackUploadFile = null,
  fetchImpl = undefined,
  fallbackOnNotConfigured = true,
  onFallback = null,
} = {}) {
  let directUploadUnavailable = false

  return {
    isDirectUploadUnavailable() {
      return directUploadUnavailable
    },
    resetAvailability() {
      directUploadUnavailable = false
    },
    async uploadFile(projectId, file, prefix = null, options = {}) {
      if (
        (directUploadUnavailable ||
          typeof presignFile !== 'function' ||
          typeof completePresignedFile !== 'function') &&
        typeof fallbackUploadFile === 'function'
      ) {
        return fallbackUploadFile(projectId, file, prefix, options)
      }

      let presigned
      try {
        presigned = await presignFile(projectId, file, prefix, options)
      } catch (err) {
        if (
          fallbackOnNotConfigured &&
          isDirectUploadNotConfiguredError(err) &&
          typeof fallbackUploadFile === 'function'
        ) {
          directUploadUnavailable = true
          try {
            onFallback?.(err, file)
          } catch {
            // ignore observer errors
          }
          return fallbackUploadFile(projectId, file, prefix, options)
        }
        throw err
      }

      const fetchFn = fetchImpl || globalThis.fetch
      if (typeof fetchFn !== 'function') {
        throw new Error('当前环境不支持直传请求 (fetch unavailable)')
      }

      const putHeaders = { ...(presigned.headers || {}) }
      const putRes = await fetchFn(presigned.uploadUrl, {
        method: presigned.method || 'PUT',
        headers: putHeaders,
        body: file,
        ...(options.signal ? { signal: options.signal } : {}),
      })
      if (!putRes.ok) {
        const putErr = new Error(`对象存储直传失败 (${putRes.status})`)
        putErr.status = putRes.status
        putErr.code = 'direct_upload_put_failed'
        throw putErr
      }

      return completePresignedFile(
        projectId,
        {
          uploadToken: presigned.uploadToken,
          ...(options.sha256 ? { sha256: options.sha256 } : {}),
        },
        options.signal ? { signal: options.signal } : {},
      )
    },
  }
}
