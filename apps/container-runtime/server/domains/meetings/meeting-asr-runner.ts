// Chunk-level MOSS Diarized ASR Execution, Pure-Node 5s Overlap & Long-WAV Windowing,
// plus PR #94 Dual-Pool `meeting_asr` Usage Metering.
import type { Pool } from 'pg'
import {
  computeBillableTokens,
  type AudioIngestSubstrateConfig,
  type MeetingSegment,
  type MeetingSpeakerMap,
} from '@agentrouter-top/container-protocol'
import type { RuntimeConfig } from '../../config.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { transcribeAudioWithProvider, type AsrDiarizedSegment } from '../voice/asr-client.ts'
import {
  parseWavHeader,
  prependWavTailOverlap,
  splitWavIntoOverlappingWindows,
} from './audio-magic.ts'
import { parseChunkSegments } from './meetings-helpers.ts'
import { stitchChunkSegments } from './transcript-stitcher.ts'

export interface BillMeetingAsrUsageInput {
  store: ContainerStore
  projectId: string
  sessionId: string
  chunkId: string
  chunkSeq: number
  effectiveLane: string
  model: string
  promptTokens: number
  completionTokens: number
  durationSeconds: number
}

export async function billMeetingAsrUsage(
  params: BillMeetingAsrUsageInput,
): Promise<{ chargedCredits: number; billableTokens: number; idemKey: string }> {
  const idemKey = `meeting_asr:${params.chunkId}`
  const policy = params.store.container.pricingPolicy?.usageQuota
  const billableForModel = computeBillableTokens(
    {
      inputTokens: params.promptTokens,
      cacheReadTokens: 0,
      outputTokens: params.completionTokens,
    },
    policy?.enabled
      ? {
          cacheReadWeightBps: policy.cacheReadWeightBps,
          outputWeightBps: policy.outputWeightBps,
        }
      : undefined,
  )
  const usage = await params.store.reportProjectUsage(params.projectId, 'meeting-asr', {
    idempotencyKey: idemKey,
    lane: params.effectiveLane,
    runner: 'moss-asr',
    model: params.model,
    turnCount: 0,
    inputTokens: params.promptTokens,
    cacheReadTokens: 0,
    outputTokens: params.completionTokens,
    byModel: {
      [params.model]: {
        inputTokens: params.promptTokens,
        cacheReadTokens: 0,
        outputTokens: params.completionTokens,
        billableTokens: billableForModel,
        stepCount: 1,
      },
    },
    metadata: {
      source: 'meeting_asr',
      sessionId: params.sessionId,
      chunkSeq: params.chunkSeq,
      audioSeconds: params.durationSeconds,
    },
  })
  return {
    chargedCredits: usage.chargedCredits,
    billableTokens: usage.deltaBillableTokens || billableForModel,
    idemKey,
  }
}

export interface RunChunkAsrInput {
  pool: Pool
  storage: SandboxStorage
  config: RuntimeConfig
  audioIngest: AudioIngestSubstrateConfig
  sessionId: string
  sourceKind: string
  diarizationMode: string
  seq: number
  offsetMs: number
  durationMs: number
  mimeType: string
  currBytes: Uint8Array
  speakerMap: MeetingSpeakerMap
  chunkTimeoutMs: number
  longTimeoutMs: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
}

export interface RunChunkAsrResult {
  segments: MeetingSegment[]
  rawText: string
  speakerMap: MeetingSpeakerMap
  model: string
  durationSeconds: number
  promptTokens: number
  completionTokens: number
  totalTokens: number
}

export async function runMeetingChunkAsr(input: RunChunkAsrInput): Promise<RunChunkAsrResult> {
  const { pool, storage, config, audioIngest, sessionId, seq, mimeType, currBytes } = input
  const isWav = mimeType === 'audio/wav'
  const isLongImport = input.sourceKind !== 'live_recording'
  const timeoutMs = isLongImport ? input.longTimeoutMs : input.chunkTimeoutMs
  if (input.signal?.aborted) {
    const abortErr = input.signal.reason instanceof Error ? input.signal.reason : new Error('meeting_asr_aborted')
    abortErr.name = 'AbortError'
    throw abortErr
  }

  const prevChunksRes = await pool.query(
    `SELECT seq, storage_rel_path, mime_type, is_silent, offset_ms, duration_ms, segments_json
     FROM meeting_audio_chunks
     WHERE session_id = $1 AND seq < $2 AND status = 'transcribed'
     ORDER BY seq ASC`,
    [sessionId, seq],
  )
  const prevSegments: MeetingSegment[] = []
  let prevNonSilentWavPath: string | null = null
  let prevNonSilentEndMs: number | undefined
  for (const pr of prevChunksRes.rows) {
    prevSegments.push(...parseChunkSegments(pr.segments_json))
    if (!pr.is_silent && String(pr.mime_type) === 'audio/wav') {
      prevNonSilentWavPath = String(pr.storage_rel_path)
      prevNonSilentEndMs = Number(pr.offset_ms ?? 0) + Number(pr.duration_ms ?? 0)
    }
  }

  let speakerMap: MeetingSpeakerMap = { ...input.speakerMap }
  const wavInfo = isWav ? parseWavHeader(currBytes) : null

  // Pure-Node window splitting for >60m WAV imports without ffmpeg
  if (
    isLongImport &&
    wavInfo &&
    wavInfo.durationMs > audioIngest.fileImport.maxDurationSecWithoutFfmpeg * 1000
  ) {
    const windows = splitWavIntoOverlappingWindows(currBytes, 1800, 15) ?? []
    let allSegments: MeetingSegment[] = []
    let totalPrompt = 0
    let totalCompletion = 0
    let totalTokens = 0
    let totalDurationSec = 0
    let lastModel = config.asrModel
    const rawTexts: string[] = []

    for (let wi = 0; wi < windows.length; wi += 1) {
      if (input.signal?.aborted) {
        const abortErr = input.signal.reason instanceof Error ? input.signal.reason : new Error('meeting_asr_aborted')
        abortErr.name = 'AbortError'
        throw abortErr
      }
      const win = windows[wi]!
      const res = await transcribeAudioWithProvider({
        provider: config.asrProvider,
        baseUrl: config.asrBaseUrl,
        apiKey: config.asrApiKey,
        model: config.asrModel,
        audioBytes: win.wavBytes,
        mimeType: 'audio/wav',
        filename: `chunk-${seq}-w${wi}.wav`,
        diarize: true,
        timeoutMs: input.longTimeoutMs,
        maxDurationSec: 3600,
        hintDurationSeconds: Math.max(1, win.durationMs / 1000),
        signal: input.signal,
        fetchImpl: input.fetchImpl,
      })
      const rawSegs: AsrDiarizedSegment[] =
        res.segments && res.segments.length > 0
          ? res.segments
          : res.text
            ? [{ id: `seg_${wi}_0`, start: 0, end: res.durationSeconds, text: res.text, speaker: 'S01' }]
            : []
      const stitched = stitchChunkSegments({
        chunkSeq: seq,
        chunkOffsetMs: input.offsetMs + win.offsetMs,
        overlapMs: win.overlapMs,
        rawSegments: rawSegs,
        prevSegments: [...prevSegments, ...allSegments],
        speakerMap,
      })
      speakerMap = stitched.speakerMap
      allSegments = [...allSegments, ...stitched.segments]
      totalPrompt += res.promptTokens
      totalCompletion += res.completionTokens
      totalTokens += res.totalTokens
      totalDurationSec += res.durationSeconds
      lastModel = res.model
      if (res.text) rawTexts.push(res.text)
    }

    return {
      segments: allSegments,
      rawText: rawTexts.join(' '),
      speakerMap,
      model: lastModel,
      durationSeconds: totalDurationSec,
      promptTokens: totalPrompt,
      completionTokens: totalCompletion,
      totalTokens,
    }
  }

  // Standard path: pure-Node 5s PCM WAV tail overlap prepend for rolling_overlap live capture
  let uploadBytes: Uint8Array = currBytes
  let overlapMs = 0
  if (
    input.diarizationMode === 'rolling_overlap' &&
    isWav &&
    prevNonSilentWavPath &&
    audioIngest.liveCapture.overlapSec > 0
  ) {
    try {
      const prevBytes = await storage.readStoredFile(prevNonSilentWavPath)
      const prepended = prependWavTailOverlap(prevBytes, currBytes, audioIngest.liveCapture.overlapSec)
      if (prepended) {
        uploadBytes = prepended.wavBytes
        overlapMs = prepended.overlapMs
      }
    } catch {
      // Proceed cleanly without overlap if previous raw blob was already pruned
    }
  }

  const ext = mimeType.split('/')[1]?.replace(/[^a-z0-9]/gi, '') || 'wav'
  const asrResult = await transcribeAudioWithProvider({
    provider: config.asrProvider,
    baseUrl: config.asrBaseUrl,
    apiKey: config.asrApiKey,
    model: config.asrModel,
    audioBytes: uploadBytes,
    mimeType,
    filename: `meeting-${seq}.${ext}`,
    diarize: true,
    timeoutMs,
    maxDurationSec: 3600,
    hintDurationSeconds: Math.max(1, (input.durationMs + overlapMs) / 1000),
    signal: input.signal,
    fetchImpl: input.fetchImpl,
  })

  const rawSegs: AsrDiarizedSegment[] =
    asrResult.segments && asrResult.segments.length > 0
      ? asrResult.segments
      : asrResult.text
        ? [
            {
              id: `seg_${seq}_0`,
              start: overlapMs / 1000,
              end: Math.max(overlapMs / 1000, asrResult.durationSeconds),
              text: asrResult.text,
              speaker: 'S01',
            },
          ]
        : []

  const stitched = stitchChunkSegments({
    chunkSeq: seq,
    chunkOffsetMs: input.offsetMs,
    overlapMs,
    ...(overlapMs > 0 && prevNonSilentEndMs !== undefined
      ? { overlapSourceEndMs: prevNonSilentEndMs }
      : {}),
    rawSegments: rawSegs,
    prevSegments,
    speakerMap,
  })

  return {
    segments: stitched.segments,
    rawText: asrResult.text,
    speakerMap: stitched.speakerMap,
    model: asrResult.model,
    durationSeconds: asrResult.durationSeconds,
    promptTokens: asrResult.promptTokens,
    completionTokens: asrResult.completionTokens,
    totalTokens: asrResult.totalTokens,
  }
}
