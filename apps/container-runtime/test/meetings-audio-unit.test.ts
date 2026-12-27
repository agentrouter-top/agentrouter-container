// Pure-Node Unit Tests for PR #103 Meeting Capture Audio Engine, Bipartite Speaker Stitcher,
// Protocol Contracts, and MOSS `diarized_json` + Empirical Silent-Audio Token Fallback.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ARTIFACT_PREVIEW_KINDS,
  AudioIngestSubstrateConfigSchema,
  ContainerDefinitionSchema,
  DEFAULT_LANE_QUOTA_POLICY,
  classifyArtifactPreviewKind,
} from '@agentrouter-top/container-protocol'
import {
  buildRiffWavHeader,
  computeWavPeakRms,
  createStitchedWavStream,
  isWavChunkSilent,
  parseWavHeader,
  prependWavTailOverlap,
  splitWavIntoOverlappingWindows,
  validateAudioMagicBytes,
} from '../server/domains/meetings/audio-magic.ts'
import { resolveEffectiveMeetingBillingLane } from '../server/domains/meetings/meetings-helpers.ts'
import {
  stitchChunkSegments,
  trimCjkSeamOverlap,
} from '../server/domains/meetings/transcript-stitcher.ts'
import { transcribeAudioWithProvider } from '../server/domains/voice/asr-client.ts'

function makePcmWav(options: {
  durationSec: number
  sampleRate?: number
  amplitude?: number
  freqHz?: number
}): Uint8Array {
  const sampleRate = options.sampleRate ?? 16_000
  const totalSamples = Math.max(1, Math.round(sampleRate * options.durationSec))
  const dataBytes = totalSamples * 2
  const header = buildRiffWavHeader({
    dataBytes,
    sampleRate,
    channels: 1,
    bitsPerSample: 16,
    audioFormat: 1,
  })
  const out = new Uint8Array(44 + dataBytes)
  out.set(header, 0)
  const view = new DataView(out.buffer)
  const amp = Math.max(0, Math.min(1, options.amplitude ?? 0.25))
  const freq = options.freqHz ?? 440
  for (let i = 0; i < totalSamples; i += 1) {
    const val = amp === 0 ? 0 : Math.round(Math.sin((2 * Math.PI * freq * i) / sampleRate) * amp * 32767)
    view.setInt16(44 + i * 2, val, true)
  }
  return out
}

async function createMiniMockMoss() {
  const responseFormats: string[] = []
  let handler: (res: ServerResponse) => void = (res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        usage: {
          type: 'duration',
          seconds: 10,
          input_audio_seconds: 10,
          prompt_tokens: 210,
          completion_tokens: 60,
          total_tokens: 270,
        },
        duration: 10,
        text: '大家好，今天我们核对需求收资表。',
        segments: [
          { id: 'seg_1', start: 0.2, end: 4.5, text: '大家好，今天我们核对需求收资表。', speaker: 'S01' },
          { id: 'seg_2', start: 5.2, end: 9.6, text: '另外旧系统迁移本次明确排除。', speaker: 'S02' },
        ],
      }),
    )
  }
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const bufs: Buffer[] = []
      for await (const c of req) bufs.push(typeof c === 'string' ? Buffer.from(c) : c)
      const ct = String(req.headers['content-type'] ?? '')
      const form = await new Response(Buffer.concat(bufs), { headers: { 'content-type': ct } }).formData()
      responseFormats.push(String(form.get('response_format') ?? ''))
      handler(res)
    })()
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const addr = server.address() as AddressInfo
  return {
    baseUrl: `http://127.0.0.1:${addr.port}/v1`,
    responseFormats,
    setHandler: (fn: (res: ServerResponse) => void) => {
      handler = fn
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('PR #103 · Meeting Capture Pure-Node Audio Engine, Stitcher & Protocol Contracts', () => {
  const cleanups: Array<() => Promise<void>> = []

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()!()
  })

  it('protocol contracts: audioIngest schema, meeting_asr gated lane, audio preview kind, defense-in-depth lane fallback', () => {
    const cfg = AudioIngestSubstrateConfigSchema.parse({})
    expect(cfg.enabled).toBe(true)
    expect(cfg.archiveFolderPath).toBe('01-原始资料/会议记录')
    expect(cfg.liveCapture.chunkDurationSec).toBe(45)
    expect(cfg.liveCapture.overlapSec).toBe(5)
    expect(cfg.billing.lane).toBe('meeting_asr')
    expect(cfg.billing.defaultSessionBudgetCredits).toBe(1500)

    expect(DEFAULT_LANE_QUOTA_POLICY.gatedLanes).toContain('meeting_asr')
    expect(ARTIFACT_PREVIEW_KINDS).toContain('audio')
    expect(classifyArtifactPreviewKind('meeting.wav', 'audio/wav')).toBe('audio')
    expect(classifyArtifactPreviewKind('note.m4a', 'audio/mp4')).toBe('audio')

    const def = ContainerDefinitionSchema.parse({
      id: 'meeting-demo-v1',
      version: '1.0.0',
      name: 'Meeting Demo',
      description: 'Demo',
      branding: { title: 'Demo' },
      audioIngest: { archiveFolderPath: '01-原始资料/审计访谈' },
      primitives: [{ id: 'collab_channel', enabled: true, tier: 'standard', config: {} }],
      intake: { fields: [] },
    })
    expect(def.audioIngest?.archiveFolderPath).toBe('01-原始资料/审计访谈')

    const overriddenPolicy = { ...DEFAULT_LANE_QUOTA_POLICY, gatedLanes: ['worker'] }
    expect(resolveEffectiveMeetingBillingLane('meeting_asr', overriddenPolicy)).toBe('worker')
    expect(resolveEffectiveMeetingBillingLane('meeting_asr', DEFAULT_LANE_QUOTA_POLICY)).toBe(
      'meeting_asr',
    )
  })

  it('audio-magic.ts: validates all 7 real formats, rejects spoofed HTML/ZIP/EXE/JSON, pure-Node silence fast-skip, 5s overlap & WAV stitching', async () => {
    const wav = makePcmWav({ durationSec: 10, amplitude: 0.2 })
    expect(validateAudioMagicBytes(wav).format).toBe('wav')

    const m4a = new Uint8Array(24)
    m4a.set([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x4d, 0x34, 0x41, 0x20], 0)
    expect(validateAudioMagicBytes(m4a).format).toBe('m4a')

    const webm = new Uint8Array(32)
    webm.set([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84], 0)
    webm.set(Buffer.from('webm'), 8)
    expect(validateAudioMagicBytes(webm).format).toBe('webm')

    const ogg = new Uint8Array(24)
    ogg.set(Buffer.from('OggS'), 0)
    ogg[4] = 0x00
    expect(validateAudioMagicBytes(ogg).format).toBe('ogg')

    const flac = new Uint8Array(24)
    flac.set(Buffer.from('fLaC'), 0)
    flac[4] = 0x00
    expect(validateAudioMagicBytes(flac).format).toBe('flac')

    const mp3 = new Uint8Array(24)
    mp3.set([0x49, 0x44, 0x33, 0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10], 0)
    expect(validateAudioMagicBytes(mp3).format).toBe('mp3')

    const aac = new Uint8Array(16)
    aac.set([0xff, 0xf1, 0x50, 0x80, 0x02, 0x1f, 0xfc], 0)
    expect(validateAudioMagicBytes(aac).format).toBe('aac')

    for (const fake of [
      Buffer.from('<html><script>alert(1)</script></html>'),
      Buffer.from('{"fake":true,"audio":"no"}'),
      Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00]),
      Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff]),
      Buffer.from('plain text masquerading as a wav recording!'),
    ]) {
      expect(() => validateAudioMagicBytes(new Uint8Array(fake))).toThrow(/文件格式校验失败/)
    }

    const silentWav = makePcmWav({ durationSec: 2, amplitude: 0 })
    const loudWav = makePcmWav({ durationSec: 2, amplitude: 0.15 })
    expect(isWavChunkSilent(silentWav).silent).toBe(true)
    expect(computeWavPeakRms(silentWav)?.peakRms).toBe(0)
    expect(isWavChunkSilent(loudWav).silent).toBe(false)

    const chunk0 = makePcmWav({ durationSec: 10, amplitude: 0.2, freqHz: 300 })
    const chunk1 = makePcmWav({ durationSec: 10, amplitude: 0.2, freqHz: 600 })
    const overlapped = prependWavTailOverlap(chunk0, chunk1, 5)
    expect(overlapped).not.toBeNull()
    expect(overlapped!.overlapMs).toBe(5000)
    expect(overlapped!.totalDurationMs).toBe(15000)
    expect(parseWavHeader(overlapped!.wavBytes)?.durationMs).toBe(15000)

    const stitchedParts: Uint8Array[] = []
    for await (const part of createStitchedWavStream(
      [
        { pcmBytes: chunk0.byteLength - 44, loadBytes: async () => chunk0 },
        { pcmBytes: chunk1.byteLength - 44, loadBytes: async () => chunk1 },
      ],
      { sampleRate: 16_000, channels: 1, bitsPerSample: 16 },
    )) {
      stitchedParts.push(part)
    }
    const stitched = Buffer.concat(stitchedParts)
    expect(parseWavHeader(new Uint8Array(stitched))?.durationMs).toBe(20000)

    const split = splitWavIntoOverlappingWindows(new Uint8Array(stitched), 12, 3)
    expect(split?.length).toBe(2)
    expect(split?.[1]?.overlapMs).toBe(3000)
  })

  it('transcript-stitcher.ts: resolves swapped speakers across 5s overlap via bipartite matching and deduplicates CJK seams', () => {
    const first = stitchChunkSegments({
      chunkSeq: 0,
      chunkOffsetMs: 0,
      overlapMs: 0,
      rawSegments: [
        { id: '1', start: 5.1, end: 7.2, text: '大家好，今天核对需求。', speaker: 'S01' },
        { id: '2', start: 7.5, end: 9.8, text: '第三条旧系统迁移明确排除。', speaker: 'S02' },
      ],
      prevSegments: [],
      speakerMap: {},
    })

    const second = stitchChunkSegments({
      chunkSeq: 1,
      chunkOffsetMs: 10_000,
      overlapMs: 5_000,
      rawSegments: [
        { id: '1', start: 0.1, end: 2.2, text: '大家好，今天核对需求。', speaker: 'S02' },
        { id: '2', start: 2.5, end: 4.8, text: '第三条旧系统迁移明确排除。', speaker: 'S01' },
        { id: '3', start: 4.6, end: 8.5, text: '明确排除，然后新增接口鉴权要求。', speaker: 'S02' },
        { id: '4', start: 8.8, end: 11.0, text: '我补充一下验收标准。', speaker: 'S03' },
      ],
      prevSegments: first.segments,
      speakerMap: first.speakerMap,
    })

    expect(second.localToGlobalSpeaker.S01).toBe('S02')
    expect(second.localToGlobalSpeaker.S02).toBe('S01')
    expect(second.localToGlobalSpeaker.S03).toBe('S03')
    expect(second.segments.length).toBe(2)
    expect(second.segments[0]?.speaker).toBe('S01')
    expect(second.segments[0]?.text).toBe('然后新增接口鉴权要求。')
    expect(second.segments[1]?.speaker).toBe('S03')
    expect(trimCjkSeamOverlap('核对需求收资表。', '需求收资表，补充接口鉴权。')).toBe('补充接口鉴权。')
  })

  it('asr-client.ts: diarize=true sends diarized_json + parses segments, and fixes empirical silent-audio token fallback', async () => {
    const moss = await createMiniMockMoss()
    cleanups.push(() => moss.close())

    const res1 = await transcribeAudioWithProvider({
      baseUrl: moss.baseUrl,
      apiKey: 'sk-test-diarize',
      model: 'moss-transcribe-diarize-flash-2026-09-02',
      audioBytes: makePcmWav({ durationSec: 10 }),
      mimeType: 'audio/wav',
      filename: 'mtg.wav',
      diarize: true,
    })
    expect(moss.responseFormats[0]).toBe('diarized_json')
    expect(res1.segments?.length).toBe(2)
    expect(res1.segments?.[0]).toMatchObject({ speaker: 'S01', start: 0.2, end: 4.5 })

    moss.setHandler((res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          usage: { type: 'duration', seconds: 60, input_audio_seconds: 60 },
          duration: 60,
          text: '',
          segments: [],
        }),
      )
    })
    const silentRes = await transcribeAudioWithProvider({
      baseUrl: moss.baseUrl,
      apiKey: 'sk-test-diarize',
      model: 'moss-transcribe-diarize-flash-2026-09-02',
      audioBytes: makePcmWav({ durationSec: 2, amplitude: 0 }),
      mimeType: 'audio/wav',
      filename: 'silent.wav',
      diarize: true,
    })
    expect(silentRes.promptTokens).toBe(Math.round(84 + 60 * 12.9))
    expect(silentRes.completionTokens).toBe(0)
  })

  it('R1 P1-2: rejects crafted WAV fmt forged byteRate/blockAlign, bad audioFormat, and float32 NaN silence spoofing', () => {
    // 1. Forged huge byteRate (0xFFFFFFFF) attempting to shrink 10s WAV into 0ms
    const forgedHugeByteRate = makePcmWav({ durationSec: 2, amplitude: 0.2 })
    new DataView(forgedHugeByteRate.buffer).setUint32(28, 0xffffffff, true)
    expect(parseWavHeader(forgedHugeByteRate)).toBeNull()
    expect(() => validateAudioMagicBytes(forgedHugeByteRate)).toThrow(/文件格式校验失败/)

    // 2. Forged tiny byteRate=1, blockAlign=1 attempting window-split DoS amplification
    const forgedTiny = makePcmWav({ durationSec: 2, amplitude: 0.2 })
    const tinyView = new DataView(forgedTiny.buffer)
    tinyView.setUint32(28, 1, true)
    tinyView.setUint16(32, 1, true)
    expect(parseWavHeader(forgedTiny)).toBeNull()

    // 3. audioFormat=3 (IEEE float) with non-32-bit sample depth -> rejected
    const badFloat16 = makePcmWav({ durationSec: 1, amplitude: 0.2 })
    new DataView(badFloat16.buffer).setUint16(20, 3, true)
    expect(parseWavHeader(badFloat16)).toBeNull()

    // 4. audioFormat=65534 with short 16-byte fmt chunk -> rejected
    const badExtShort = makePcmWav({ durationSec: 1, amplitude: 0.2 })
    new DataView(badExtShort.buffer).setUint16(20, 65534, true)
    expect(parseWavHeader(badExtShort)).toBeNull()

    // 5. Valid 40-byte WAVE_FORMAT_EXTENSIBLE with PCM SubFormat GUID -> accepted & normalized to format=1
    const pcmData = new Uint8Array(3200)
    const extWav = new Uint8Array(12 + 8 + 40 + 8 + pcmData.byteLength)
    const ev = new DataView(extWav.buffer)
    extWav.set([0x52, 0x49, 0x46, 0x46], 0)
    ev.setUint32(4, extWav.byteLength - 8, true)
    extWav.set([0x57, 0x41, 0x56, 0x45], 8)
    extWav.set([0x66, 0x6d, 0x74, 0x20], 12)
    ev.setUint32(16, 40, true)
    ev.setUint16(20, 65534, true)
    ev.setUint16(22, 1, true)
    ev.setUint32(24, 16_000, true)
    ev.setUint32(28, 32_000, true)
    ev.setUint16(32, 2, true)
    ev.setUint16(34, 16, true)
    ev.setUint16(36, 22, true)
    extWav.set(
      [0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71],
      44,
    )
    extWav.set([0x64, 0x61, 0x74, 0x61], 60)
    ev.setUint32(64, pcmData.byteLength, true)
    const parsedExt = parseWavHeader(extWav)
    expect(parsedExt).toMatchObject({ audioFormat: 1, sampleRate: 16_000, blockAlign: 2, byteRate: 32_000 })

    // 6. Float32 WAV containing NaN samples must NOT falsely trigger silent=true
    const f32Header = buildRiffWavHeader({
      dataBytes: 1600 * 4,
      sampleRate: 16_000,
      channels: 1,
      bitsPerSample: 32,
      audioFormat: 3,
    })
    const nanWav = new Uint8Array(44 + 1600 * 4)
    nanWav.set(f32Header, 0)
    const nv = new DataView(nanWav.buffer)
    for (let i = 0; i < 1600; i += 1) nv.setFloat32(44 + i * 4, Number.NaN, true)
    expect(computeWavPeakRms(nanWav)).toBeNull()
    expect(isWavChunkSilent(nanWav)).toEqual({ silent: false, peakRms: null })
  })

  it('R1 P1-3: preserves bipartite speaker alignment across a 45s silent chunk without inventing phantom speakers', () => {
    // Chunk 0 (0..45s spoken): both S01 & S02 speak in the 40..45s tail
    const chunk0 = stitchChunkSegments({
      chunkSeq: 0,
      chunkOffsetMs: 0,
      overlapMs: 0,
      rawSegments: [
        { id: 'c0_1', start: 40.2, end: 42.4, text: '第一期先保底交付核心平台。', speaker: 'S01' },
        { id: 'c0_2', start: 42.6, end: 44.8, text: '收到，旧库迁移排除在外。', speaker: 'S02' },
      ],
      prevSegments: [],
      speakerMap: {},
    })

    // Chunk 1 (45..90s): pure silence fast-skip (no segments!)
    // Chunk 2 (90..135s): server prepends Chunk 0's 40..45s tail -> overlapSourceEndMs = 45_000!
    // MOSS swaps local labels (S01 <-> S02) on Chunk 2!
    const chunk2 = stitchChunkSegments({
      chunkSeq: 2,
      chunkOffsetMs: 90_000,
      overlapMs: 5_000,
      overlapSourceEndMs: 45_000,
      rawSegments: [
        { id: 'c2_0', start: 0.2, end: 2.4, text: '第一期先保底交付核心平台。', speaker: 'S02' },
        { id: 'c2_1', start: 2.6, end: 4.8, text: '收到，旧库迁移排除在外。', speaker: 'S01' },
        { id: 'c2_2', start: 5.2, end: 9.0, text: '收到，刚才停顿了一下，继续确认验收标准。', speaker: 'S01' },
        { id: 'c2_3', start: 9.4, end: 13.0, text: '好的，验收标准按三级指标走。', speaker: 'S02' },
      ],
      prevSegments: chunk0.segments,
      speakerMap: chunk0.speakerMap,
    })

    expect(chunk2.localToGlobalSpeaker.S02).toBe('S01')
    expect(chunk2.localToGlobalSpeaker.S01).toBe('S02')
    expect(Object.keys(chunk2.speakerMap).sort()).toEqual(['S01', 'S02'])
    expect(chunk2.segments.length).toBe(2)
    expect(chunk2.segments[0]?.speaker).toBe('S02')
    expect(chunk2.segments[0]?.startSec).toBeCloseTo(90.2, 1)
    expect(chunk2.segments[0]?.text).toBe('收到，刚才停顿了一下，继续确认验收标准。')
    expect(chunk2.segments[1]?.speaker).toBe('S01')
  })
})
