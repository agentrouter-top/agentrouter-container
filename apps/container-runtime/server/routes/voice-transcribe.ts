// Customer Voice-to-Text Transcription Route (`POST /api/container/v1/projects/:id/voice/transcribe`).
// Enforces tenant access, project lifecycle, pre-flight quota/access-gate checks (PR #83 safe),
// audio MIME & size bounds, decoupled OpenAI-compatible ASR provider call, and unified
// frontdesk input-compute usage metering with non-PII structured telemetry.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { computeBillableTokens } from '@agentrouter-top/container-protocol'
import {
  assertProjectNotPurgedOrCancelled,
  assertProjectQuotaAllowsAiExecution,
} from '../domains/billing/ai-execution-quota-guard.ts'
import { transcribeAudioWithProvider } from '../domains/voice/asr-client.ts'
import { HttpError } from '../errors.ts'
import {
  VOICE_MIME_EXT,
  decodeHeaderValue,
  headerStr,
  readRawBody,
  sendJson,
  type CustomerRouteIdentity,
  type RouteContext,
} from './helpers.ts'

const SAFE_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{1,100}$/
const MULTIPART_OVERHEAD_BYTES = 256 * 1024

interface ParsedAudioUpload {
  bytes: Uint8Array
  mimeType: string
  filename: string
  hintDurationSeconds?: number
}

function parseOptionalDurationHint(
  req: IncomingMessage,
  maxDurationSec: number,
): number | undefined {
  const rawSec = headerStr(req, 'x-voice-duration-sec')?.trim()
  const rawMs = headerStr(req, 'x-audio-duration-ms')?.trim()
  let sec: number | undefined
  if (rawSec) {
    const n = Number(rawSec)
    if (!Number.isFinite(n) || n < 0) {
      throw new HttpError(400, 'invalid_audio_duration', 'Invalid X-Voice-Duration-Sec header')
    }
    sec = n
  } else if (rawMs) {
    const n = Number(rawMs)
    if (!Number.isFinite(n) || n < 0) {
      throw new HttpError(400, 'invalid_audio_duration', 'Invalid X-Audio-Duration-Ms header')
    }
    sec = n / 1000
  }
  if (sec !== undefined && sec > maxDurationSec) {
    throw new HttpError(
      400,
      'audio_too_long',
      `单次语音录音最长 ${maxDurationSec} 秒，请分段录制后重试`,
      { maxDurationSec },
    )
  }
  return sec && sec > 0 ? sec : undefined
}

function normalizeAudioMime(rawMime: string): { baseMime: string; ext: string } {
  const baseMime = rawMime.split(';')[0]?.trim().toLowerCase() ?? ''
  const ext = VOICE_MIME_EXT[baseMime]
  if (!ext) {
    throw new HttpError(
      400,
      'invalid_audio_type',
      `Unsupported audio MIME type: ${baseMime || 'unknown'}`,
    )
  }
  return { baseMime, ext }
}

function buildSafeAudioFilename(rawFilename: string, ext: string): string {
  const cleaned = rawFilename ? path.posix.basename(rawFilename.replace(/\\/g, '/')) : ''
  const ascii = cleaned.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '')
  if (ascii && ascii.toLowerCase().endsWith(ext)) {
    return ascii.slice(0, 120)
  }
  return `voice-${Date.now()}${ext}`
}

function assertNonEmptyAudioPayload(bytes: Uint8Array, baseMime: string): void {
  if (bytes.byteLength === 0) {
    throw new HttpError(400, 'empty_audio', 'Audio payload cannot be empty')
  }
  const isWavMime = baseMime === 'audio/wav' || baseMime === 'audio/wave' || baseMime === 'audio/x-wav'
  if (
    isWavMime &&
    bytes.byteLength <= 44 &&
    bytes.byteLength >= 4 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 // F
  ) {
    throw new HttpError(400, 'empty_audio', 'WAV audio payload contains no PCM frames')
  }
}

async function readAudioUpload(
  req: IncomingMessage,
  maxBytes: number,
  maxDurationSec: number,
): Promise<ParsedAudioUpload> {
  const hintDurationSeconds = parseOptionalDurationHint(req, maxDurationSec)
  const contentType = headerStr(req, 'content-type') ?? ''
  const rawContentLength = headerStr(req, 'content-length')?.trim()
  const declaredBytes =
    rawContentLength !== undefined && rawContentLength !== '' ? Number(rawContentLength) : NaN

  if (contentType.toLowerCase().startsWith('multipart/form-data')) {
    const multipartLimit = maxBytes + MULTIPART_OVERHEAD_BYTES
    if (Number.isFinite(declaredBytes) && declaredBytes > multipartLimit) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Audio payload exceeds maximum size (${maxBytes} bytes)`,
      )
    }
    const rawBody = await readRawBody(req, multipartLimit)
    let form: FormData
    try {
      form = await new Response(Buffer.from(rawBody), {
        headers: { 'content-type': contentType },
      }).formData()
    } catch {
      throw new HttpError(400, 'invalid_multipart', 'Failed to parse multipart/form-data audio')
    }

    const fileEntry = form.get('file')
    if (!fileEntry || typeof fileEntry === 'string') {
      throw new HttpError(400, 'empty_audio', 'Audio file field is required')
    }
    const arrayBuf = await fileEntry.arrayBuffer()
    if (arrayBuf.byteLength === 0) {
      throw new HttpError(400, 'empty_audio', 'Audio payload cannot be empty')
    }
    if (arrayBuf.byteLength > maxBytes) {
      throw new HttpError(
        413,
        'payload_too_large',
        `Audio payload exceeds maximum size (${maxBytes} bytes)`,
      )
    }
    const mimeField = typeof form.get('mimeType') === 'string' ? String(form.get('mimeType')).trim() : ''
    const rawMime =
      mimeField ||
      headerStr(req, 'x-sandbox-mime-type') ||
      (typeof fileEntry.type === 'string' ? fileEntry.type : '')
    const { baseMime, ext } = normalizeAudioMime(rawMime)
    const rawFilename =
      (typeof form.get('filename') === 'string' ? String(form.get('filename')).trim() : '') ||
      (typeof (fileEntry as File).name === 'string' ? (fileEntry as File).name.trim() : '') ||
      decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()

    const audioBytes = new Uint8Array(arrayBuf)
    assertNonEmptyAudioPayload(audioBytes, baseMime)

    return {
      bytes: audioBytes,
      mimeType: baseMime,
      filename: buildSafeAudioFilename(rawFilename, ext),
      hintDurationSeconds,
    }
  }

  const rawMime = headerStr(req, 'x-sandbox-mime-type') ?? contentType
  const { baseMime, ext } = normalizeAudioMime(rawMime)

  if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
    throw new HttpError(
      413,
      'payload_too_large',
      `Audio payload exceeds maximum size (${maxBytes} bytes)`,
    )
  }

  const bytes = await readRawBody(req, maxBytes)
  assertNonEmptyAudioPayload(bytes, baseMime)
  const rawFilename = decodeHeaderValue(headerStr(req, 'x-sandbox-filename') ?? '').trim()
  return {
    bytes,
    mimeType: baseMime,
    filename: buildSafeAudioFilename(rawFilename, ext),
    hintDurationSeconds,
  }
}

export async function tryRouteProjectVoiceTranscribe(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  rest: string,
  method: string,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<boolean> {
  if (method !== 'POST' || rest !== '/voice/transcribe') {
    return false
  }

  const { config, store } = ctx
  const { access } = customer

  // 1. Full tenant/project access check (`404` missing, `403` wrong tenant)
  const project = await store.getProjectOrThrow(projectId, access)

  // 2. Project lifecycle guard (`409` if purged or cancelled)
  await assertProjectNotPurgedOrCancelled(ctx, projectId, project, 'voice input')

  // 3. ASR provider enabled check (`503 asr_not_configured`)
  if (!config.asrEnabled || !config.asrBaseUrl || !config.asrApiKey) {
    throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请使用文字输入')
  }

  // 4. Validate MIME, non-empty, size <= asrMaxBytes, duration <= asrMaxDurationSec
  const audio = await readAudioUpload(req, config.asrMaxBytes, config.asrMaxDurationSec)

  // 5. Pre-flight quota & access-gate check (strictly BEFORE calling external ASR)
  await assertProjectQuotaAllowsAiExecution(ctx, customer, projectId, req, {
    actionLabel: '语音转写',
  })

  // 6. Call decoupled ASR provider (`openai_compat` | `gemini`)
  const startedAtMs = Date.now()
  const asrResult = await transcribeAudioWithProvider({
    provider: config.asrProvider,
    baseUrl: config.asrBaseUrl,
    apiKey: config.asrApiKey,
    model: config.asrModel,
    audioBytes: audio.bytes,
    mimeType: audio.mimeType,
    filename: audio.filename,
    timeoutMs: config.asrTimeoutMs,
    maxDurationSec: config.asrMaxDurationSec,
    hintDurationSeconds: audio.hintDurationSeconds,
  })
  const latencyMs = Math.max(0, Date.now() - startedAtMs)

  // 7. Unified input-compute metering on `frontdesk` lane via existing billing ledger
  const rawClientIdem = headerStr(req, 'x-idempotency-key')?.trim() ?? ''
  const idempotencyKey =
    rawClientIdem && SAFE_IDEMPOTENCY_KEY_RE.test(rawClientIdem)
      ? `voice_asr:${rawClientIdem}`
      : `voice_asr:${randomUUID()}`

  const policy = store.container.pricingPolicy?.usageQuota
  const billableForModel = computeBillableTokens(
    {
      inputTokens: asrResult.promptTokens,
      cacheReadTokens: 0,
      outputTokens: asrResult.completionTokens,
    },
    policy?.enabled
      ? {
          cacheReadWeightBps: policy.cacheReadWeightBps,
          outputWeightBps: policy.outputWeightBps,
        }
      : undefined,
  )

  const textLen = asrResult.text.length
  const usageResult = await store.reportProjectUsage(projectId, 'voice-asr', {
    idempotencyKey,
    lane: 'frontdesk',
    runner: 'moss-asr',
    model: asrResult.model,
    turnCount: 0,
    inputTokens: asrResult.promptTokens,
    cacheReadTokens: 0,
    outputTokens: asrResult.completionTokens,
    byModel: {
      [asrResult.model]: {
        inputTokens: asrResult.promptTokens,
        cacheReadTokens: 0,
        outputTokens: asrResult.completionTokens,
        billableTokens: billableForModel,
        stepCount: 1,
      },
    },
    metadata: {
      source: 'voice_asr',
      audioSeconds: asrResult.durationSeconds,
      audioBytes: audio.bytes.byteLength,
      mimeType: audio.mimeType,
      textLen,
    },
  })

  await store.recordProjectTrafficAsync(projectId, { fileBytesIn: audio.bytes.byteLength })

  // Non-PII structured telemetry log (NEVER log transcript text or API key)
  const eventName = textLen > 0 ? 'voice_transcribe_ok' : 'voice_transcribe_empty'
  console.info(
    `${eventName} projectId=${projectId} mimeType=${audio.mimeType} bytes=${audio.bytes.byteLength} durationSec=${asrResult.durationSeconds} textLen=${textLen} promptTokens=${asrResult.promptTokens} completionTokens=${asrResult.completionTokens} creditsCharged=${usageResult.chargedCredits} latencyMs=${latencyMs} model=${asrResult.model}`,
  )

  sendJson(res, 200, {
    text: asrResult.text,
    durationSeconds: asrResult.durationSeconds,
    usage: {
      promptTokens: asrResult.promptTokens,
      completionTokens: asrResult.completionTokens,
      totalTokens: asrResult.totalTokens,
      creditsCharged: usageResult.chargedCredits,
    },
    model: asrResult.model,
  })
  return true
}
