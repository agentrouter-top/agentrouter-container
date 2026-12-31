// HTTP & SSE transport facade for Warm Service Studio (Website 2).
// Strictly decoupled behind /api/container/v1/* endpoints.
// Decomposed into domain submodules under ./api/* with 100% export parity.

export {
  apiFetch,
  apiFetchWithRetry,
  generateIdempotencyKey,
  isRetryableApiError,
  isSafeRedirectUrl,
  parseContentDispositionFilename,
} from './api/http-core.js'

export * from './api/auth-billing.js'
export * from './api/projects-chat.js'
export * from './api/project-files-annotations.js'
export * from './api/spaces-files.js'
export * from './api/personalization.js'
export * from './api/events-sse.js'
export * from './api/repos-feedback.js'
export * from './api-tree-crud.js'
export * from '../features/v5-meetings/api-meetings.js'
