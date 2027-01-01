// Decoupled ASR client supporting both OpenAI-compatible `/audio/transcriptions` (MOSS / api.mosi.cn)
// and Google Gemini `generateContent` audio transcription (`gemini-transcribe-1`, `gemini-3.5-transcribe`,
// `gemini-3.5-flash-lite`, etc.) with strict timeout, PCM silence guard, and zero-leak secret scrubbing.
import type { AsrProviderKind } from '../../config/types.ts'
import { HttpError } from '../../errors.ts'

export interface AsrDiarizedSegment {
  id: string
  start: number
  end: number
  text: string
  speaker: string
}

export interface AsrTranscribeInput {
  provider?: AsrProviderKind
  baseUrl: string
  apiKey: string
  model: string
  audioBytes: Uint8Array
  mimeType: string
  filename: string
  diarize?: boolean
  timeoutMs?: number
  maxDurationSec?: number
  hintDurationSeconds?: number
  language?: string
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface AsrTranscriptionResult {
  text: string
  durationSeconds: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
  model: string
  segments?: AsrDiarizedSegment[]
}

const DEFAULT_ASR_TIMEOUT_MS = 25_000
const DEFAULT_ASR_MAX_DURATION_SEC = 120
const FALLBACK_BYTES_PER_SECOND = 4_000

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function buildSecretsToScrub(apiKey: string, baseUrl: string, endpoint: string): string[] {
  const tokens = new Set<string>()
  const add = (val: string | undefined | null) => {
    const t = typeof val === 'string' ? val.trim() : ''
    if (t.length >= 3) tokens.add(t)
  }
  add(apiKey)
  add(baseUrl)
  add(endpoint)
  for (const candidate of [baseUrl, endpoint]) {
    try {
      const parsed = new URL(candidate)
      add(parsed.origin)
      add(parsed.host)
      add(parsed.hostname)
    } catch {
      // ignore non-URL candidates
    }
  }
  return [...tokens].sort((a, b) => b.length - a.length)
}

/**
 * Scrub any API keys, Bearer tokens, upstream origins/hosts, or sensitive URLs before logging/surfacing errors.
 */
export function sanitizeAsrErrorText(raw: string, secrets: readonly string[] = []): string {
  let out = String(raw ?? '')
  const ordered = [...new Set(secrets.map((s) => s.trim()).filter(Boolean))].sort(
    (a, b) => b.length - a.length,
  )
  for (const trimmed of ordered) {
    out = out.replace(new RegExp(escapeRegExp(trimmed), 'gi'), '[REDACTED]')
    const jsonEscaped = trimmed.replace(/\//g, '\\/')
    if (jsonEscaped !== trimmed) {
      out = out.replace(new RegExp(escapeRegExp(jsonEscaped), 'gi'), '[REDACTED]')
    }
    const encoded = encodeURIComponent(trimmed)
    if (encoded && encoded !== trimmed) {
      out = out.replace(new RegExp(escapeRegExp(encoded), 'gi'), '[REDACTED]')
    }
  }
  out = out
    .replace(/\bhttps?:\\?\/\\?\/[^\s"'<>)}\]]+/gi, '[REDACTED_URL]')
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-[A-Za-z0-9._-]{4,}/gi, '[REDACTED]')
    .replace(/\bAQ\.[A-Za-z0-9._~+/=-]{8,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(/\bx-goog-api-key\s*[:=]\s*[^\r\n,;}'"]+/gi, 'x-goog-api-key=[REDACTED]')
    .replace(/\bauthorization\s*[:=]\s*[^\r\n,;}]+/gi, 'authorization=[REDACTED]')
    .replace(/\bapi[_-]?key\s*[:=]\s*[^\s,;}'"]+/gi, 'api_key=[REDACTED]')
    .replace(/[\r\n\t]+/g, ' ')
    .trim()
  return out.length > 240 ? `${out.slice(0, 237)}...` : out
}

function isAbortOrTimeoutError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false
  const e = err as { name?: unknown; code?: unknown; cause?: unknown }
  const name = typeof e.name === 'string' ? e.name : ''
  const code = typeof e.code === 'string' ? e.code : ''
  if (
    name === 'TimeoutError' ||
    name === 'AbortError' ||
    code === 'ABORT_ERR' ||
    code === 'UND_ERR_HEADERS_TIMEOUT' ||
    code === 'UND_ERR_BODY_TIMEOUT'
  ) {
    return true
  }
  if (e.cause && e.cause !== err) {
    return isAbortOrTimeoutError(e.cause)
  }
  return false
}

function resolveTranscriptionsEndpoint(baseUrl: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, '')
  if (!normalized) {
    throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请使用文字输入')
  }
  return normalized.endsWith('/audio/transcriptions')
    ? normalized
    : `${normalized}/audio/transcriptions`
}

function normalizePositiveNumber(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return null
  return Math.round(value * 100) / 100
}

function normalizeNonNegInt(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null
  return Math.floor(value)
}

function estimateFallbackDurationSeconds(
  audioBytesLength: number,
  maxDurationSec: number,
  hintDurationSeconds?: number,
): number {
  const safeMax = Math.max(1, Math.floor(maxDurationSec))
  if (
    typeof hintDurationSeconds === 'number' &&
    Number.isFinite(hintDurationSeconds) &&
    hintDurationSeconds > 0
  ) {
    return Math.min(safeMax, Math.max(1, Math.round(hintDurationSeconds * 100) / 100))
  }
  const estimated = Math.round(audioBytesLength / FALLBACK_BYTES_PER_SECOND)
  return Math.min(safeMax, Math.max(1, estimated))
}

const DEFAULT_GEMINI_ASR_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const GEMINI_SILENT_SENTINEL_RE = /^[\s\[\(]*(SILENT|NO_SPEECH|EMPTY|静音|无语音)[\]\)\s.!。！]*$/i

function resolveGeminiGenerateContentEndpoint(baseUrl: string, model: string): string {
  const normalized = (baseUrl.trim() || DEFAULT_GEMINI_ASR_BASE_URL).replace(/\/+$/, '')
  const cleanModel = model.replace(/^models\//, '')
  if (normalized.endsWith(':generateContent')) return normalized
  return `${normalized}/models/${encodeURIComponent(cleanModel)}:generateContent`
}

/**
 * Fast PCM16 WAV silence check to prevent multimodal models from hallucinating text on pure-zero WAV clips.
 */
function inspectSilentPcmWav(
  audioBytes: Uint8Array,
  baseMime: string,
): { isSilent: boolean; durationSeconds?: number } {
  if (baseMime !== 'audio/wav' && baseMime !== 'audio/x-wav' && baseMime !== 'audio/wave') {
    return { isSilent: false }
  }
  if (audioBytes.byteLength < 44) return { isSilent: false }
  const buf = Buffer.from(audioBytes.buffer, audioBytes.byteOffset, audioBytes.byteLength)
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return { isSilent: false }
  }
  let offset = 12
  let audioFormat = 0
  let byteRate = 0
  let bitsPerSample = 0
  let dataOffset = -1
  let dataSize = 0
  while (offset + 8 <= buf.byteLength) {
    const id = buf.toString('ascii', offset, offset + 4)
    const size = buf.readUInt32LE(offset + 4)
    const bodyStart = offset + 8
    if (bodyStart + size > buf.byteLength) break
    if (id === 'fmt ' && size >= 16) {
      audioFormat = buf.readUInt16LE(bodyStart)
      byteRate = buf.readUInt32LE(bodyStart + 8)
      bitsPerSample = buf.readUInt16LE(bodyStart + 14)
    } else if (id === 'data') {
      dataOffset = bodyStart
      dataSize = size
      break
    }
    offset = bodyStart + size + (size % 2)
  }
  if (audioFormat !== 1 || bitsPerSample !== 16 || dataOffset < 0 || dataSize < 2) {
    return { isSilent: false }
  }
  const durationSeconds =
    byteRate > 0 ? Math.max(0.1, Math.round((dataSize / byteRate) * 100) / 100) : undefined
  let peak = 0
  const end = dataOffset + dataSize - 1
  for (let i = dataOffset; i < end; i += 2) {
    const sample = Math.abs(buf.readInt16LE(i))
    if (sample > peak) peak = sample
    if (peak > 16) return { isSilent: false, durationSeconds }
  }
  return { isSilent: true, durationSeconds }
}

async function transcribeAudioWithGemini(
  input: AsrTranscribeInput,
): Promise<AsrTranscriptionResult> {
  const apiKey = input.apiKey.trim()
  if (!apiKey) {
    throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请使用文字输入')
  }
  const model = input.model.trim() || 'gemini-transcribe-1'
  const baseUrl = input.baseUrl.trim() || DEFAULT_GEMINI_ASR_BASE_URL
  const endpoint = resolveGeminiGenerateContentEndpoint(baseUrl, model)
  const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS))
  const maxDurationSec = Math.max(
    1,
    Math.floor(input.maxDurationSec ?? DEFAULT_ASR_MAX_DURATION_SEC),
  )
  const baseMime = input.mimeType.split(';')[0]?.trim().toLowerCase() || 'audio/webm'

  const wavCheck = inspectSilentPcmWav(input.audioBytes, baseMime)
  if (wavCheck.isSilent) {
    const durationSeconds =
      wavCheck.durationSeconds ??
      estimateFallbackDurationSeconds(
        input.audioBytes.byteLength,
        maxDurationSec,
        input.hintDurationSeconds,
      )
    return {
      text: '',
      durationSeconds,
      promptTokens: 0,
      completionTokens: 0,
      totalTokens: 0,
      model,
    }
  }

  const langHint = input.language?.trim() ? `主要语言：${input.language.trim()}。` : ''
  const prompt = input.diarize
    ? `请精准逐字转写这段会议音频中的语音内容。${langHint}如果音频中没有清晰人声（纯静音或纯噪音），只输出 [SILENT]，不要编造内容，不要添加任何解释。`
    : `请精准逐字转写这段音频中的语音内容。${langHint}如果音频中没有清晰人声（纯静音或纯噪音），只输出 [SILENT]，不要编造内容，也不要添加任何解释或前缀。`

  const audioBase64 = Buffer.from(
    input.audioBytes.buffer,
    input.audioBytes.byteOffset,
    input.audioBytes.byteLength,
  ).toString('base64')

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeoutSignal])
    : timeoutSignal
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  const secretsToScrub = buildSecretsToScrub(apiKey, baseUrl, endpoint)

  let response: Response
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [
              { inlineData: { mimeType: baseMime, data: audioBase64 } },
              { text: prompt },
            ],
          },
        ],
        generationConfig: {
          temperature: 0,
        },
      }),
      signal,
    })
  } catch (err) {
    if (isAbortOrTimeoutError(err)) {
      throw new HttpError(504, 'asr_timeout', '语音转写超时，请缩短录音时长后重试', {
        timeoutMs,
      })
    }
    const rawMsg = err instanceof Error ? err.message : String(err)
    void sanitizeAsrErrorText(rawMsg, secretsToScrub)
    throw new HttpError(502, 'asr_upstream_unreachable', '语音转写服务暂不可用，请稍后重试', {
      reason: 'network_error',
    })
  }

  let rawText = ''
  try {
    rawText = await response.text()
  } catch (err) {
    if (isAbortOrTimeoutError(err)) {
      throw new HttpError(504, 'asr_timeout', '语音转写超时，请缩短录音时长后重试', {
        timeoutMs,
      })
    }
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回异常，请稍后重试')
  }

  if (!response.ok) {
    void sanitizeAsrErrorText(rawText, secretsToScrub)
    if (response.status === 429) {
      throw new HttpError(
        503,
        'asr_upstream_rate_limited',
        '语音转写通道当前繁忙，请稍后重试',
        { upstreamStatus: 429 },
      )
    }
    throw new HttpError(502, 'asr_upstream_error', '语音转写服务返回异常，请稍后重试', {
      upstreamStatus: response.status,
    })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回格式异常，请稍后重试')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回格式异常，请稍后重试')
  }

  const obj = parsed as Record<string, unknown>
  const candidates = Array.isArray(obj.candidates) ? obj.candidates : []
  const firstCandidate =
    candidates[0] && typeof candidates[0] === 'object'
      ? (candidates[0] as Record<string, unknown>)
      : null
  const content =
    firstCandidate?.content && typeof firstCandidate.content === 'object'
      ? (firstCandidate.content as Record<string, unknown>)
      : null
  const parts = Array.isArray(content?.parts) ? content.parts : []
  const joined = parts
    .map((p) => (p && typeof p === 'object' && typeof (p as Record<string, unknown>).text === 'string' ? String((p as Record<string, unknown>).text) : ''))
    .join('')
    .trim()
  const text = GEMINI_SILENT_SENTINEL_RE.test(joined) ? '' : joined

  const usageMeta =
    obj.usageMetadata && typeof obj.usageMetadata === 'object' && !Array.isArray(obj.usageMetadata)
      ? (obj.usageMetadata as Record<string, unknown>)
      : null
  const durationSeconds =
    wavCheck.durationSeconds ??
    estimateFallbackDurationSeconds(
      input.audioBytes.byteLength,
      maxDurationSec,
      input.hintDurationSeconds,
    )

  const rawPromptTokens = normalizeNonNegInt(usageMeta?.promptTokenCount)
  const promptTokens =
    rawPromptTokens !== null && rawPromptTokens > 0
      ? rawPromptTokens
      : Math.max(30, Math.round(durationSeconds * 30))
  const rawCompletionTokens = normalizeNonNegInt(usageMeta?.candidatesTokenCount)
  const completionTokens =
    rawCompletionTokens !== null
      ? rawCompletionTokens
      : text.length > 0
        ? Math.ceil(text.length * 1.5)
        : 0
  const rawTotalTokens = normalizeNonNegInt(usageMeta?.totalTokenCount)
  const minTotal = promptTokens + completionTokens
  const totalTokens = rawTotalTokens !== null && rawTotalTokens >= minTotal ? rawTotalTokens : minTotal
  const resolvedModel =
    typeof obj.modelVersion === 'string' && obj.modelVersion.trim().length > 0
      ? obj.modelVersion.trim()
      : model

  return {
    text,
    durationSeconds,
    promptTokens,
    completionTokens,
    totalTokens,
    model: resolvedModel,
  }
}

export async function transcribeAudioWithProvider(
  input: AsrTranscribeInput,
): Promise<AsrTranscriptionResult> {
  if (input.provider === 'gemini') {
    return transcribeAudioWithGemini(input)
  }
  const apiKey = input.apiKey.trim()
  if (!apiKey) {
    throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请使用文字输入')
  }
  const endpoint = resolveTranscriptionsEndpoint(input.baseUrl)
  const model = input.model.trim() || 'moss-transcribe-diarize-flash-2026-09-02'
  const timeoutMs = Math.max(100, Math.floor(input.timeoutMs ?? DEFAULT_ASR_TIMEOUT_MS))
  const maxDurationSec = Math.max(
    1,
    Math.floor(input.maxDurationSec ?? DEFAULT_ASR_MAX_DURATION_SEC),
  )
  const baseMime = input.mimeType.split(';')[0]?.trim().toLowerCase() || 'audio/webm'
  const safeFilename = input.filename.replace(/[^A-Za-z0-9._-]/g, '_') || 'voice.webm'

  const form = new FormData()
  const audioCopy = new Uint8Array(input.audioBytes.byteLength)
  audioCopy.set(input.audioBytes)
  const audioBlob = new Blob([audioCopy], { type: baseMime })
  form.append('file', audioBlob, safeFilename)
  form.append('model', model)
  // MOSS supports `json` (flat text) and `diarized_json` (structured speaker segments + timestamps).
  // Never send `verbose_json` (rejected with 400 unsupported_response_format).
  form.append('response_format', input.diarize ? 'diarized_json' : 'json')
  if (input.language && input.language.trim()) {
    form.append('language', input.language.trim())
  }

  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const signal = input.signal
    ? AbortSignal.any([input.signal, timeoutSignal])
    : timeoutSignal
  const fetchFn = input.fetchImpl ?? globalThis.fetch
  const secretsToScrub = buildSecretsToScrub(apiKey, input.baseUrl, endpoint)

  let response: Response
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
      },
      body: form,
      signal,
    })
  } catch (err) {
    if (isAbortOrTimeoutError(err)) {
      throw new HttpError(504, 'asr_timeout', '语音转写超时，请缩短录音时长后重试', {
        timeoutMs,
      })
    }
    const rawMsg = err instanceof Error ? err.message : String(err)
    void sanitizeAsrErrorText(rawMsg, secretsToScrub)
    throw new HttpError(502, 'asr_upstream_unreachable', '语音转写服务暂不可用，请稍后重试', {
      reason: 'network_error',
    })
  }

  let rawText = ''
  try {
    rawText = await response.text()
  } catch (err) {
    if (isAbortOrTimeoutError(err)) {
      throw new HttpError(504, 'asr_timeout', '语音转写超时，请缩短录音时长后重试', {
        timeoutMs,
      })
    }
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回异常，请稍后重试')
  }

  if (!response.ok) {
    void sanitizeAsrErrorText(rawText, secretsToScrub)
    if (response.status === 429) {
      throw new HttpError(
        503,
        'asr_upstream_rate_limited',
        '语音转写通道当前繁忙，请稍后重试',
        { upstreamStatus: 429 },
      )
    }
    throw new HttpError(502, 'asr_upstream_error', '语音转写服务返回异常，请稍后重试', {
      upstreamStatus: response.status,
    })
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawText)
  } catch {
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回格式异常，请稍后重试')
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(502, 'asr_invalid_response', '语音转写服务返回格式异常，请稍后重试')
  }

  const obj = parsed as Record<string, unknown>
  let segments: AsrDiarizedSegment[] | undefined
  if (input.diarize || Array.isArray(obj.segments)) {
    const rawSegs = Array.isArray(obj.segments) ? obj.segments : []
    segments = []
    for (let i = 0; i < rawSegs.length; i += 1) {
      const item = rawSegs[i]
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue
      const rec = item as Record<string, unknown>
      const segText = typeof rec.text === 'string' ? rec.text.trim() : ''
      if (!segText) continue
      const rawStart = typeof rec.start === 'number' && Number.isFinite(rec.start) ? rec.start : 0
      const rawEnd = typeof rec.end === 'number' && Number.isFinite(rec.end) ? rec.end : rawStart
      const start = Math.max(0, Math.round(rawStart * 100) / 100)
      const end = Math.max(start, Math.round(rawEnd * 100) / 100)
      const rawSpeaker =
        typeof rec.speaker === 'string' && rec.speaker.trim().length > 0
          ? rec.speaker.trim()
          : 'S01'
      const rawId =
        typeof rec.id === 'string' && rec.id.trim().length > 0
          ? rec.id.trim()
          : `seg_${String(i + 1).padStart(3, '0')}`
      segments.push({
        id: rawId,
        start,
        end,
        text: segText,
        speaker: rawSpeaker,
      })
    }
  }

  const rawTopText = typeof obj.text === 'string' ? obj.text.trim() : ''
  const text =
    rawTopText ||
    (segments && segments.length > 0 ? segments.map((s) => s.text).join(' ').trim() : '')
  const usageObj =
    obj.usage && typeof obj.usage === 'object' && !Array.isArray(obj.usage)
      ? (obj.usage as Record<string, unknown>)
      : null

  const providerDuration =
    normalizePositiveNumber(usageObj?.input_audio_seconds) ??
    normalizePositiveNumber(usageObj?.seconds) ??
    normalizePositiveNumber(obj.duration)

  const durationSeconds =
    providerDuration ??
    estimateFallbackDurationSeconds(
      input.audioBytes.byteLength,
      maxDurationSec,
      input.hintDurationSeconds,
    )

  const rawPromptTokens = normalizeNonNegInt(usageObj?.prompt_tokens)
  // Empirical MOSS scaling (`84 + 12.9 * sec`) avoids 2.3x over-billing when MOSS omits
  // `prompt_tokens` on silent audio (`text === ''`) or diarized runs, while preserving the
  // legacy no-usage short-dictation fallback (`30 * sec`) for non-silent non-diarized responses.
  const useEmpiricalFallback = text.length === 0 || Boolean(input.diarize) || usageObj !== null
  const promptTokens =
    rawPromptTokens !== null && rawPromptTokens > 0
      ? rawPromptTokens
      : useEmpiricalFallback
        ? Math.max(30, Math.round(84 + durationSeconds * 12.9))
        : Math.max(30, Math.round(durationSeconds * 30))

  const rawCompletionTokens = normalizeNonNegInt(usageObj?.completion_tokens)
  const completionTokens =
    rawCompletionTokens !== null
      ? rawCompletionTokens
      : text.length > 0
        ? Math.ceil(text.length * 1.5)
        : 0

  const rawTotalTokens = normalizeNonNegInt(usageObj?.total_tokens)
  const minTotal = promptTokens + completionTokens
  const totalTokens = rawTotalTokens !== null && rawTotalTokens >= minTotal ? rawTotalTokens : minTotal

  const resolvedModel =
    typeof obj.model === 'string' && obj.model.trim().length > 0 ? obj.model.trim() : model

  return {
    text,
    durationSeconds,
    promptTokens,
    completionTokens,
    totalTokens,
    model: resolvedModel,
    ...(segments !== undefined ? { segments } : {}),
  }
}
