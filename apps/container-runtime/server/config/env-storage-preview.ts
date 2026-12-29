import path from 'node:path'
import type { ContainerDefinition } from '@agentrouter-top/container-protocol'
import { DEFAULT_S3_PRESIGN_EXPIRES_SECONDS } from '../storage/s3-provider.ts'
import {
  MAX_PRESIGN_EXPIRES_SECONDS,
  parseEndpointUrl,
  sanitizeBucketName,
  sanitizeKeyPrefix,
  sanitizeRegion,
} from '../storage/s3-sigv4.ts'
import {
  parseOptionalEnvBoolean,
  parseOptionalEnvInt,
  parseOptionalHttpUrl,
} from './env-helpers.ts'
import {
  DEFAULT_MAX_PROJECT_STORAGE_BYTES,
  type EnvMap,
  type StorageProviderKind,
  type StorageRuntimeConfig,
} from './types.ts'

export interface StorageConfigSlice {
  storageDir: string
  storage: StorageRuntimeConfig
}

export interface StorageCapsConfigSlice {
  maxUploadBytes: number
  maxProjectStorageBytes: number
}

export interface PreviewAndVoiceConfigSlice {
  officePreviewGotenbergUrl: string | null
  officePreviewTimeoutMs: number
  officePreviewMaxBytes: number
  asrBaseUrl: string
  asrApiKey: string
  asrModel: string
  asrTimeoutMs: number
  asrMaxBytes: number
  asrMaxDurationSec: number
  asrEnabled: boolean
  ttsBaseUrl: string
  ttsApiKey: string
  ttsModel: string
  ttsVoice: string
  ttsTimeoutMs: number
  ttsEnabled: boolean
  meetingWorkerConcurrency: number
  meetingWorkerPollMs: number
  meetingAsrChunkTimeoutMs: number
  meetingAsrLongTimeoutMs: number
}

export function loadStorageConfig(env: EnvMap): StorageConfigSlice {
  const storageDir = path.resolve((env.STORAGE_DIR ?? '/data/sandbox').trim() || '/data/sandbox')
  const rawStorageProvider = (
    (env.STORAGE_PROVIDER ?? env.OBJECT_STORAGE_PROVIDER)?.trim().toLowerCase() || 'local'
  ) as string
  if (rawStorageProvider !== 'local' && rawStorageProvider !== 's3') {
    throw new Error(
      `Invalid STORAGE_PROVIDER "${env.STORAGE_PROVIDER ?? env.OBJECT_STORAGE_PROVIDER}": expected "local" or "s3"`,
    )
  }
  const storageProvider: StorageProviderKind = rawStorageProvider
  let storageConfig: StorageRuntimeConfig = {
    provider: 'local',
    localDir: storageDir,
  }
  if (storageProvider === 's3') {
    const rawEndpoint = env.S3_ENDPOINT?.trim() || ''
    const rawRegion = env.S3_REGION?.trim() || ''
    const rawBucket = env.S3_BUCKET?.trim() || ''
    const accessKeyId = env.S3_ACCESS_KEY_ID?.trim() || ''
    const secretAccessKey = env.S3_SECRET_ACCESS_KEY?.trim() || ''
    const missing: string[] = []
    if (!rawEndpoint) missing.push('S3_ENDPOINT')
    if (!rawRegion) missing.push('S3_REGION')
    if (!rawBucket) missing.push('S3_BUCKET')
    if (!accessKeyId) missing.push('S3_ACCESS_KEY_ID')
    if (!secretAccessKey) missing.push('S3_SECRET_ACCESS_KEY')
    if (missing.length > 0) {
      throw new Error(
        `STORAGE_PROVIDER="s3" requires environment variables: ${missing.join(', ')}`,
      )
    }

    const endpoint = parseEndpointUrl(rawEndpoint).toString().replace(/\/+$/, '')
    const rawPublicEndpoint = env.S3_PUBLIC_ENDPOINT?.trim() || ''
    const publicEndpoint = rawPublicEndpoint
      ? parseEndpointUrl(rawPublicEndpoint).toString().replace(/\/+$/, '')
      : undefined
    const region = sanitizeRegion(rawRegion)
    const bucket = sanitizeBucketName(rawBucket)
    const forcePathStyle = parseOptionalEnvBoolean(env, 'S3_FORCE_PATH_STYLE') ?? false
    const keyPrefix = sanitizeKeyPrefix(env.S3_KEY_PREFIX) || undefined
    const sessionToken = env.S3_SESSION_TOKEN?.trim() || undefined
    const presignExpiresRaw = parseOptionalEnvInt(env, 'S3_PRESIGN_EXPIRES_SECONDS')
    const presignExpiresSeconds = presignExpiresRaw ?? DEFAULT_S3_PRESIGN_EXPIRES_SECONDS
    if (presignExpiresSeconds < 60 || presignExpiresSeconds > MAX_PRESIGN_EXPIRES_SECONDS) {
      throw new Error(
        `Invalid S3_PRESIGN_EXPIRES_SECONDS="${presignExpiresSeconds}" (expected integer 60..${MAX_PRESIGN_EXPIRES_SECONDS})`,
      )
    }

    storageConfig = {
      provider: 's3',
      localDir: storageDir,
      s3: {
        endpoint,
        ...(publicEndpoint ? { publicEndpoint } : {}),
        region,
        bucket,
        accessKeyId,
        secretAccessKey,
        ...(sessionToken ? { sessionToken } : {}),
        forcePathStyle,
        ...(keyPrefix ? { keyPrefix } : {}),
        presignExpiresSeconds,
      },
    }
  }

  return {
    storageDir,
    storage: storageConfig,
  }
}

export function loadStorageCapsConfig(
  env: EnvMap,
  container: ContainerDefinition,
): StorageCapsConfigSlice {
  const parsedUploadBytes = Number(env.MAX_UPLOAD_BYTES ?? String(container.bridgePolicy.maxFileBytes))
  const maxUploadBytes =
    Number.isFinite(parsedUploadBytes) && parsedUploadBytes > 0 ? parsedUploadBytes : 104_857_600

  const rawMaxProjectStorageBytes = env.MAX_PROJECT_STORAGE_BYTES?.trim()
  let maxProjectStorageBytes = DEFAULT_MAX_PROJECT_STORAGE_BYTES
  if (rawMaxProjectStorageBytes !== undefined && rawMaxProjectStorageBytes.length > 0) {
    const parsedStorageCap = Number(rawMaxProjectStorageBytes)
    if (!Number.isFinite(parsedStorageCap) || parsedStorageCap < 0) {
      throw new Error(
        `Invalid MAX_PROJECT_STORAGE_BYTES "${rawMaxProjectStorageBytes}": expected a non-negative integer (0 = unlimited)`,
      )
    }
    maxProjectStorageBytes = Math.floor(parsedStorageCap)
  }

  return {
    maxUploadBytes,
    maxProjectStorageBytes,
  }
}

export function loadPreviewAndVoiceConfig(env: EnvMap): PreviewAndVoiceConfigSlice {
  const rawGotenbergUrl = env.OFFICE_PREVIEW_GOTENBERG_URL?.trim().replace(/\/+$/, '') || null
  const officePreviewGotenbergUrl = parseOptionalHttpUrl(
    rawGotenbergUrl,
    'OFFICE_PREVIEW_GOTENBERG_URL',
  )

  const rawPreviewTimeout = parseOptionalEnvInt(env, 'OFFICE_PREVIEW_TIMEOUT_MS')
  const officePreviewTimeoutMs = rawPreviewTimeout ?? 45_000
  if (officePreviewTimeoutMs < 1_000 || officePreviewTimeoutMs > 300_000) {
    throw new Error(
      `Invalid OFFICE_PREVIEW_TIMEOUT_MS="${officePreviewTimeoutMs}" (expected integer 1000..300000)`,
    )
  }

  const rawPreviewMaxBytes = parseOptionalEnvInt(env, 'OFFICE_PREVIEW_MAX_BYTES')
  const officePreviewMaxBytes = rawPreviewMaxBytes ?? 40 * 1024 * 1024
  if (officePreviewMaxBytes < 1024) {
    throw new Error(
      `Invalid OFFICE_PREVIEW_MAX_BYTES="${officePreviewMaxBytes}" (expected integer >= 1024)`,
    )
  }

  const rawAsrBaseUrl = env.ASR_BASE_URL?.trim().replace(/\/+$/, '') || null
  const asrBaseUrl = parseOptionalHttpUrl(rawAsrBaseUrl, 'ASR_BASE_URL') ?? ''
  const asrApiKey = env.ASR_API_KEY?.trim() || ''
  const asrModel = env.ASR_MODEL?.trim() || 'moss-transcribe-diarize-flash-2026-09-02'

  const rawAsrTimeoutMs = parseOptionalEnvInt(env, 'ASR_TIMEOUT_MS')
  const asrTimeoutMs = rawAsrTimeoutMs ?? 25_000
  if (asrTimeoutMs < 100 || asrTimeoutMs > 180_000) {
    throw new Error(`Invalid ASR_TIMEOUT_MS="${asrTimeoutMs}" (expected integer 100..180000)`)
  }

  const rawAsrMaxBytes = parseOptionalEnvInt(env, 'ASR_MAX_BYTES')
  const asrMaxBytes = rawAsrMaxBytes ?? 10 * 1024 * 1024
  if (asrMaxBytes < 1024 || asrMaxBytes > 100 * 1024 * 1024) {
    throw new Error(
      `Invalid ASR_MAX_BYTES="${asrMaxBytes}" (expected integer 1024..${100 * 1024 * 1024})`,
    )
  }

  const rawAsrMaxDurationSec = parseOptionalEnvInt(env, 'ASR_MAX_DURATION_SEC')
  const asrMaxDurationSec = rawAsrMaxDurationSec ?? 120
  if (asrMaxDurationSec < 1 || asrMaxDurationSec > 3600) {
    throw new Error(
      `Invalid ASR_MAX_DURATION_SEC="${asrMaxDurationSec}" (expected integer 1..3600)`,
    )
  }

  const asrEnabledFlag = parseOptionalEnvBoolean(env, 'ASR_ENABLED')
  const asrEnabled = asrEnabledFlag !== false && Boolean(asrBaseUrl && asrApiKey)

  const rawTtsBaseUrl = env.TTS_API_BASE_URL?.trim().replace(/\/+$/, '') || null
  const ttsBaseUrl = parseOptionalHttpUrl(rawTtsBaseUrl, 'TTS_API_BASE_URL') ?? ''
  const ttsApiKey = env.TTS_API_KEY?.trim() || ''
  const ttsModel = env.TTS_MODEL?.trim() || 'tts-1'
  const ttsVoice = env.TTS_VOICE?.trim() || 'alloy'
  const rawTtsTimeoutMs = parseOptionalEnvInt(env, 'TTS_TIMEOUT_MS')
  const ttsTimeoutMs = rawTtsTimeoutMs ?? 15_000
  if (ttsTimeoutMs < 100 || ttsTimeoutMs > 60_000) {
    throw new Error(`Invalid TTS_TIMEOUT_MS="${ttsTimeoutMs}" (expected integer 100..60000)`)
  }
  const ttsEnabledFlag = parseOptionalEnvBoolean(env, 'TTS_ENABLED')
  const ttsEnabled = ttsEnabledFlag !== false && Boolean(ttsBaseUrl && ttsApiKey)

  const rawMeetingConc = parseOptionalEnvInt(env, 'MEETING_WORKER_CONCURRENCY')
  const meetingWorkerConcurrency = rawMeetingConc ?? 3
  if (meetingWorkerConcurrency < 1 || meetingWorkerConcurrency > 16) {
    throw new Error(
      `Invalid MEETING_WORKER_CONCURRENCY="${meetingWorkerConcurrency}" (expected integer 1..16)`,
    )
  }

  const rawMeetingPollMs = parseOptionalEnvInt(env, 'MEETING_WORKER_POLL_MS')
  const meetingWorkerPollMs = rawMeetingPollMs ?? 1_500
  if (meetingWorkerPollMs < 0 || meetingWorkerPollMs > 60_000) {
    throw new Error(
      `Invalid MEETING_WORKER_POLL_MS="${meetingWorkerPollMs}" (expected integer 0..60000)`,
    )
  }

  const rawMeetingChunkTimeoutMs = parseOptionalEnvInt(env, 'MEETING_ASR_CHUNK_TIMEOUT_MS')
  const meetingAsrChunkTimeoutMs = rawMeetingChunkTimeoutMs ?? 60_000
  if (meetingAsrChunkTimeoutMs < 1_000 || meetingAsrChunkTimeoutMs > 300_000) {
    throw new Error(
      `Invalid MEETING_ASR_CHUNK_TIMEOUT_MS="${meetingAsrChunkTimeoutMs}" (expected integer 1000..300000)`,
    )
  }

  const rawMeetingLongTimeoutMs = parseOptionalEnvInt(env, 'MEETING_ASR_LONG_TIMEOUT_MS')
  const meetingAsrLongTimeoutMs = rawMeetingLongTimeoutMs ?? 300_000
  if (meetingAsrLongTimeoutMs < 1_000 || meetingAsrLongTimeoutMs > 600_000) {
    throw new Error(
      `Invalid MEETING_ASR_LONG_TIMEOUT_MS="${meetingAsrLongTimeoutMs}" (expected integer 1000..600000)`,
    )
  }

  return {
    officePreviewGotenbergUrl,
    officePreviewTimeoutMs,
    officePreviewMaxBytes,
    asrBaseUrl,
    asrApiKey,
    asrModel,
    asrTimeoutMs,
    asrMaxBytes,
    asrMaxDurationSec,
    asrEnabled,
    ttsBaseUrl,
    ttsApiKey,
    ttsModel,
    ttsVoice,
    ttsTimeoutMs,
    ttsEnabled,
    meetingWorkerConcurrency,
    meetingWorkerPollMs,
    meetingAsrChunkTimeoutMs,
    meetingAsrLongTimeoutMs,
  }
}
