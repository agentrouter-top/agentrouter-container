// Customer Voice-to-Text Transcription Route (`POST /api/container/v1/projects/:id/voice/transcribe`).
// Enforces tenant access, project lifecycle, pre-flight quota/access-gate checks (PR #83 safe),
// audio MIME & size bounds, decoupled OpenAI-compatible ASR provider call, and unified
// frontdesk input-compute usage metering with non-PII structured telemetry.
import { randomUUID } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import path from 'node:path'
import { computeBillableTokens } from '@agentrouter-top/container-protocol'
import { transcribeAudioWithProvider } from '../domains/voice/asr-client.ts'
import { HttpError } from '../errors.ts'
import {
  VOICE_MIME_EXT,
  decodeHeaderValue,
  headerStr,
  readRawBody,
  resolveClientIp,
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

async function resolveProjectWalletSubject(
  ctx: RouteContext,
  projectSubject: string,
  billingAccountId: string | null,
): Promise<string> {
  if (billingAccountId) {
    const accRes = await ctx.store.pool.query(
      `SELECT wallet_subject FROM billing_accounts WHERE id = $1`,
      [billingAccountId],
    )
    const walletSubject = accRes.rows[0]?.wallet_subject
    if (typeof walletSubject === 'string' && walletSubject.trim()) {
      return walletSubject.trim()
    }
  }
  return projectSubject
}

async function assertProjectQuotaAllowsVoiceTranscribe(
  ctx: RouteContext,
  customer: CustomerRouteIdentity,
  projectId: string,
  req: IncomingMessage,
): Promise<void> {
  const { store, accessGate } = ctx
  const { subject, isGuest, isExplicitOperator, access } = customer

  let project = await store.getProjectOrThrow(projectId, access)

  // Check Access Gate (invite / rate limit / daily caps; PR #83 exempts funded accounts from
  // free-trial daily cap; skipConcurrentTurnLock so composer dictation works while a turn runs).
  await accessGate.assertAiTurnAllowed({
    projectId,
    subject,
    clientIp: resolveClientIp(req),
    isGuest,
    isOperator: isExplicitOperator,
    skipConcurrentTurnLock: true,
    studioStatus: project.studioStatus,
  })

  // Manual-release concierge mode never blocks 0-credit invited pilot customers on PAYG gates
  if (project.deliveryReleaseMode === 'manual_release') {
    return
  }

  let summary = project.usageSummary
  if (summary?.quotaStatus === 'blocked_insufficient_credits') {
    const walletSubject = await resolveProjectWalletSubject(
      ctx,
      project.subject,
      project.billingAccountId ?? null,
    )
    await store.reconcileBlockedProjectsForSubject(walletSubject)
    project = await store.getProjectOrThrow(projectId, access)
    summary = project.usageSummary
  }

  if (summary?.payerType === 'organization' && summary.payerAccountId) {
    const memRes = await store.pool.query(
      `SELECT status FROM billing_account_members
       WHERE billing_account_id = $1 AND subject = $2`,
      [summary.payerAccountId, project.subject],
    )
    if (memRes.rows[0]?.status === 'disabled') {
      throw new HttpError(
        403,
        'member_disabled',
        '您在当前企业统一账户中的成员权限已被停用，请联系企业管理员。',
        { billingAccountId: summary.payerAccountId },
      )
    }
  }

  if (summary?.quotaStatus === 'blocked_hard_cap') {
    throw new HttpError(
      402,
      'project_quota_hard_cap',
      summary.blockReason ?? '本项目已达到用量上限，已暂停语音转写。',
      { quotaStatus: 'blocked_hard_cap' },
    )
  }

  if (summary?.quotaStatus === 'blocked_member_limit') {
    throw new HttpError(
      402,
      'member_monthly_limit_reached',
      summary.blockReason ?? '您本月的个人可用额度已达上限，已暂停语音转写。',
      { quotaStatus: 'blocked_member_limit' },
    )
  }

  if (summary?.quotaStatus === 'blocked_insufficient_credits') {
    throw new HttpError(
      402,
      'insufficient_credits_for_overage',
      summary.blockReason ?? '当前账户余额不足，已暂停语音转写。请充值或开通月卡后继续。',
      { quotaStatus: 'blocked_insufficient_credits' },
    )
  }

  // Catch cross-project wallet drain for metered_overage / pure PAYG accounts when not covered by monthly pass
  const policy = store.container.pricingPolicy?.usageQuota
  if (policy?.enabled && policy.overageMode === 'metered_overage' && summary) {
    const monthlyPassRemaining =
      summary.monthlyPassTokensTotal !== null
        ? Math.max(0, summary.monthlyPassTokensTotal - summary.monthlyPassTokensUsed)
        : 0
    if (monthlyPassRemaining === 0) {
      const nonPassBillable = Math.max(0, summary.billableTokens - summary.monthlyTokensCharged)
      if (nonPassBillable >= summary.effectiveIncludedTokens) {
        const walletSubject = await resolveProjectWalletSubject(
          ctx,
          project.subject,
          project.billingAccountId ?? null,
        )
        const balRes = await store.pool.query(
          `SELECT balance_credits FROM credit_accounts WHERE subject = $1`,
          [walletSubject],
        )
        const availableCredits = Number(balRes.rows[0]?.balance_credits ?? 0)
        const minCredits = policy.minCreditsToContinue ?? policy.overageCreditsPerUnit
        const unpaid = summary.unpaidOverageCredits ?? 0
        if (unpaid > 0 || availableCredits < minCredits) {
          throw new HttpError(
            402,
            'insufficient_credits_for_overage',
            '当前账户余额不足，已暂停语音转写。请充值或开通月卡后继续。',
            {
              quotaStatus: 'blocked_insufficient_credits',
              availableCredits,
              requiredCredits: unpaid + minCredits,
            },
          )
        }
      }
    }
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
  const stateRes = await store.pool.query(
    `SELECT purged_at, status FROM projects WHERE id = $1`,
    [projectId],
  )
  const projRow = stateRes.rows[0]
  if (!projRow) {
    throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
  }
  if (projRow.purged_at) {
    throw new HttpError(
      409,
      'project_purged',
      `Project ${project.id} has been purged and can no longer accept voice input`,
    )
  }
  if (project.status === 'cancelled' || projRow.status === 'cancelled') {
    throw new HttpError(
      409,
      'project_closed',
      `Project ${project.id} is cancelled and can no longer accept voice input`,
    )
  }

  // 3. ASR provider enabled check (`503 asr_not_configured`)
  if (!config.asrEnabled || !config.asrBaseUrl || !config.asrApiKey) {
    throw new HttpError(503, 'asr_not_configured', '语音转写服务暂未启用，请使用文字输入')
  }

  // 4. Validate MIME, non-empty, size <= asrMaxBytes, duration <= asrMaxDurationSec
  const audio = await readAudioUpload(req, config.asrMaxBytes, config.asrMaxDurationSec)

  // 5. Pre-flight quota & access-gate check (strictly BEFORE calling external ASR)
  await assertProjectQuotaAllowsVoiceTranscribe(ctx, customer, projectId, req)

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
