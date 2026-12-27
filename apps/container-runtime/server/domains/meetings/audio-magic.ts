// Pure-Node Binary Audio Magic-Byte Validator & RIFF/WAV DSP Engine (ZERO ffmpeg!).
// 1. Strictly validates 7 supported audio formats (wav, m4a/mp4, webm, ogg, mp3, aac, flac)
//    before storage write or MOSS upstream call, blocking spoofed HTML/ZIP/EXE/JSON payloads.
// 2. Pure-Node RIFF/WAV header parser, windowed PCM silence fast-skip (peakRms < 0.0005),
//    5-second PCM tail overlap extractor, WAV window splitter (>60m), and streaming WAV stitcher.
import { HttpError } from '../../errors.ts'

export type VerifiedAudioFormat = 'wav' | 'm4a' | 'webm' | 'ogg' | 'mp3' | 'aac' | 'flac'

export interface WavHeaderInfo {
  audioFormat: number
  channels: number
  sampleRate: number
  bitsPerSample: number
  byteRate: number
  blockAlign: number
  dataOffset: number
  dataBytes: number
  durationMs: number
}

export interface AudioMagicValidationResult {
  format: VerifiedAudioFormat
  mimeType: string
  ext: string
  wavInfo?: WavHeaderInfo
}

export const SILENCE_FAST_SKIP_PEAK_RMS = 0.0005

const ISO_BMFF_AUDIO_BRANDS = new Set([
  'M4A ',
  'M4B ',
  'mp41',
  'mp42',
  'isom',
  'iso2',
  'iso5',
  'iso6',
  'dash',
  'qt  ',
  '3gp4',
  '3gp5',
  'mmp4',
  'M4V ',
  'avc1',
  'f4v ',
])

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  const clampedEnd = Math.min(bytes.byteLength, end)
  let out = ''
  for (let i = start; i < clampedEnd; i += 1) {
    out += String.fromCharCode(bytes[i]!)
  }
  return out
}

function readUInt32LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset]! |
      (bytes[offset + 1]! << 8) |
      (bytes[offset + 2]! << 16) |
      (bytes[offset + 3]! << 24)) >>>
    0
  )
}

function readUInt16LE(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! | (bytes[offset + 1]! << 8)
}

function readUInt32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset]! << 24) |
      (bytes[offset + 1]! << 16) |
      (bytes[offset + 2]! << 8) |
      bytes[offset + 3]!) >>>
    0
  )
}

function isObviouslySpoofedNonAudio(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 4) return true
  const b0 = bytes[0]!
  const b1 = bytes[1]!
  const b2 = bytes[2]!
  const b3 = bytes[3]!
  // ZIP / DOCX / XLSX / JAR
  if (b0 === 0x50 && b1 === 0x4b && (b2 === 0x03 || b2 === 0x05 || b2 === 0x07)) return true
  // PE/EXE (`MZ`)
  if (b0 === 0x4d && b1 === 0x5a) return true
  // ELF
  if (b0 === 0x7f && b1 === 0x45 && b2 === 0x4c && b3 === 0x46) return true
  // PDF (`%PDF`)
  if (b0 === 0x25 && b1 === 0x50 && b2 === 0x44 && b3 === 0x46) return true
  // PNG / JPEG / GIF
  if (b0 === 0x89 && b1 === 0x50 && b2 === 0x4e && b3 === 0x47) return true
  if (b0 === 0xff && b1 === 0xd8 && b2 === 0xff) return true
  if (b0 === 0x47 && b1 === 0x49 && b2 === 0x46 && b3 === 0x38) return true
  // Shell shebang (`#!`)
  if (b0 === 0x23 && b1 === 0x21) return true
  // Leading ASCII whitespace followed by HTML/XML/JSON (`<`, `{`, `[`)
  let idx = 0
  while (
    idx < Math.min(bytes.byteLength, 32) &&
    (bytes[idx] === 0x20 || bytes[idx] === 0x09 || bytes[idx] === 0x0a || bytes[idx] === 0x0d)
  ) {
    idx += 1
  }
  if (idx < bytes.byteLength) {
    const first = bytes[idx]!
    if (first === 0x3c || first === 0x7b || first === 0x5b) return true // `<`, `{`, `[`
  }
  return false
}

const KSDATAFORMAT_SUBTYPE_PCM = [
  0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]
const KSDATAFORMAT_SUBTYPE_IEEE_FLOAT = [
  0x03, 0x00, 0x00, 0x00, 0x00, 0x00, 0x10, 0x00, 0x80, 0x00, 0x00, 0xaa, 0x00, 0x38, 0x9b, 0x71,
]

function matchesGuid(bytes: Uint8Array, offset: number, guid: readonly number[]): boolean {
  if (offset + 16 > bytes.byteLength) return false
  for (let i = 0; i < 16; i += 1) {
    if (bytes[offset + i] !== guid[i]) return false
  }
  return true
}

export function parseWavHeader(
  bytes: Uint8Array,
  options: { partialHeaderOnly?: boolean } = {},
): WavHeaderInfo | null {
  if (bytes.byteLength < 36) return null
  if (asciiSlice(bytes, 0, 4) !== 'RIFF' || asciiSlice(bytes, 8, 12) !== 'WAVE') {
    return null
  }

  let offset = 12
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let byteRate = 0
  let blockAlign = 0
  let bitsPerSample = 0
  let hasFmt = false
  let dataOffset = -1
  let dataBytes = 0

  while (offset + 8 <= bytes.byteLength) {
    const chunkId = asciiSlice(bytes, offset, offset + 4)
    const chunkSize = readUInt32LE(bytes, offset + 4)
    const payloadStart = offset + 8

    if (chunkId === 'fmt ') {
      if (chunkSize < 16 || payloadStart + 16 > bytes.byteLength) return null
      const rawAudioFormat = readUInt16LE(bytes, payloadStart)
      channels = readUInt16LE(bytes, payloadStart + 2)
      sampleRate = readUInt32LE(bytes, payloadStart + 4)
      byteRate = readUInt32LE(bytes, payloadStart + 8)
      blockAlign = readUInt16LE(bytes, payloadStart + 12)
      bitsPerSample = readUInt16LE(bytes, payloadStart + 14)

      if (rawAudioFormat === 65534) {
        // WAVE_FORMAT_EXTENSIBLE requires >= 40-byte fmt chunk with valid PCM or IEEE_FLOAT SubFormat GUID
        if (chunkSize < 40 || payloadStart + 40 > bytes.byteLength) return null
        if (matchesGuid(bytes, payloadStart + 24, KSDATAFORMAT_SUBTYPE_PCM)) {
          audioFormat = 1
        } else if (matchesGuid(bytes, payloadStart + 24, KSDATAFORMAT_SUBTYPE_IEEE_FLOAT)) {
          audioFormat = 3
        } else {
          return null
        }
      } else {
        audioFormat = rawAudioFormat
      }
      hasFmt = true
    } else if (chunkId === 'data') {
      dataOffset = payloadStart
      const availableBytes = Math.max(0, bytes.byteLength - payloadStart)
      // Some streaming WAV encoders set chunkSize = 0xFFFFFFFF or slightly larger than EOF
      if (options.partialHeaderOnly) {
        dataBytes = chunkSize === 0xffffffff ? availableBytes : chunkSize
      } else {
        dataBytes = chunkSize === 0xffffffff ? availableBytes : Math.min(chunkSize, availableBytes)
      }
      break
    }

    const paddedSize = chunkSize + (chunkSize & 1)
    if (paddedSize < 0) break
    const nextOffset = payloadStart + paddedSize
    if (nextOffset <= offset) break
    offset = nextOffset
  }

  if (!hasFmt) return null
  if (sampleRate < 8000 || sampleRate > 96_000) return null
  if (channels < 1 || channels > 8) return null
  if (audioFormat === 1) {
    if (![8, 16, 24, 32].includes(bitsPerSample)) return null
  } else if (audioFormat === 3) {
    if (bitsPerSample !== 32) return null
  } else {
    return null
  }

  const expectedBlockAlign = channels * (bitsPerSample / 8)
  const expectedByteRate = sampleRate * expectedBlockAlign
  if (blockAlign !== 0 && blockAlign !== expectedBlockAlign) return null
  if (byteRate !== 0 && byteRate !== expectedByteRate) return null
  if (expectedByteRate <= 0) return null

  const effectiveBlockAlign = expectedBlockAlign
  const effectiveByteRate = expectedByteRate

  if (dataOffset < 0) {
    if (options.partialHeaderOnly) {
      return {
        audioFormat,
        channels,
        sampleRate,
        bitsPerSample,
        byteRate: effectiveByteRate,
        blockAlign: effectiveBlockAlign,
        dataOffset: bytes.byteLength,
        dataBytes: 0,
        durationMs: 0,
      }
    }
    return null
  }

  const durationMs = Math.max(0, Math.round((dataBytes / effectiveByteRate) * 1000))
  return {
    audioFormat,
    channels,
    sampleRate,
    bitsPerSample,
    byteRate: effectiveByteRate,
    blockAlign: effectiveBlockAlign,
    dataOffset,
    dataBytes,
    durationMs,
  }
}

function isValidIsoBmffAudio(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false
  if (asciiSlice(bytes, 4, 8) !== 'ftyp') return false
  const boxSize = readUInt32BE(bytes, 0)
  if (boxSize !== 0 && (boxSize < 16 || boxSize > 4096)) return false
  const majorBrand = asciiSlice(bytes, 8, 12)
  if (ISO_BMFF_AUDIO_BRANDS.has(majorBrand)) return true
  const scanEnd = Math.min(bytes.byteLength, boxSize > 0 ? boxSize : 64)
  for (let pos = 16; pos + 4 <= scanEnd; pos += 4) {
    if (ISO_BMFF_AUDIO_BRANDS.has(asciiSlice(bytes, pos, pos + 4))) {
      return true
    }
  }
  return false
}

function isValidWebm(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false
  if (bytes[0] !== 0x1a || bytes[1] !== 0x45 || bytes[2] !== 0xdf || bytes[3] !== 0xa3) {
    return false
  }
  const headAscii = asciiSlice(bytes, 4, Math.min(bytes.byteLength, 128)).toLowerCase()
  return headAscii.includes('webm') || headAscii.includes('matroska')
}

function isValidOgg(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false
  return asciiSlice(bytes, 0, 4) === 'OggS' && bytes[4] === 0x00
}

function isValidFlac(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 16) return false
  return asciiSlice(bytes, 0, 4) === 'fLaC' && (bytes[4]! & 0x7f) === 0x00
}

function isValidAdtsAac(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 7) return false
  // Syncword 0xFFF + layer bits === 00
  if (bytes[0] !== 0xff || (bytes[1]! & 0xf6) !== 0xf0) return false
  const sampleRateIdx = (bytes[2]! >> 2) & 0x0f
  if (sampleRateIdx === 15) return false
  const frameLen =
    ((bytes[3]! & 0x03) << 11) | (bytes[4]! << 3) | ((bytes[5]! & 0xe0) >> 5)
  return frameLen >= 7
}

function isValidMp3(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 10) return false
  // ID3v2 header
  if (asciiSlice(bytes, 0, 3) === 'ID3') {
    const major = bytes[3]!
    const rev = bytes[4]!
    const validSyncSafe =
      (bytes[6]! & 0x80) === 0 &&
      (bytes[7]! & 0x80) === 0 &&
      (bytes[8]! & 0x80) === 0 &&
      (bytes[9]! & 0x80) === 0
    return major >= 2 && major <= 4 && rev === 0 && validSyncSafe
  }
  // Raw MPEG frame sync (layer != 00 so ADTS AAC does not collide)
  if (bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
    const versionBits = (bytes[1]! >> 3) & 0x03
    const layerBits = (bytes[1]! >> 1) & 0x03
    const bitrateIdx = (bytes[2]! >> 4) & 0x0f
    const sampleRateIdx = (bytes[2]! >> 2) & 0x03
    return (
      versionBits !== 1 &&
      layerBits !== 0 &&
      bitrateIdx !== 0x0f &&
      sampleRateIdx !== 0x03
    )
  }
  return false
}

/**
 * Strictly validates binary audio magic bytes across the 7 supported formats before
 * storage writes or MOSS ASR calls. Throws `HttpError(400, 'invalid_audio_magic_bytes', ...)`
 * on any spoofed or unsupported file payload.
 */
export function validateAudioMagicBytes(
  bytes: Uint8Array,
  options: { partialHeaderOnly?: boolean } = {},
): AudioMagicValidationResult {
  if (!bytes || bytes.byteLength < 12 || isObviouslySpoofedNonAudio(bytes)) {
    throw new HttpError(
      400,
      'invalid_audio_magic_bytes',
      '文件格式校验失败，请确认上传的是有效音频文件',
    )
  }

  const wavInfo = parseWavHeader(bytes, options)
  if (wavInfo) {
    return { format: 'wav', mimeType: 'audio/wav', ext: '.wav', wavInfo }
  }
  if (isValidIsoBmffAudio(bytes)) {
    return { format: 'm4a', mimeType: 'audio/mp4', ext: '.m4a' }
  }
  if (isValidWebm(bytes)) {
    return { format: 'webm', mimeType: 'audio/webm', ext: '.webm' }
  }
  if (isValidOgg(bytes)) {
    return { format: 'ogg', mimeType: 'audio/ogg', ext: '.ogg' }
  }
  if (isValidFlac(bytes)) {
    return { format: 'flac', mimeType: 'audio/flac', ext: '.flac' }
  }
  if (isValidAdtsAac(bytes)) {
    return { format: 'aac', mimeType: 'audio/aac', ext: '.aac' }
  }
  if (isValidMp3(bytes)) {
    return { format: 'mp3', mimeType: 'audio/mpeg', ext: '.mp3' }
  }

  throw new HttpError(
    400,
    'invalid_audio_magic_bytes',
    '文件格式校验失败，请确认上传的是有效音频文件',
  )
}

/**
 * Computes windowed peak RMS (50ms windows, normalized to [0, 1]) for PCM WAV payloads.
 * Pure Node.js, zero ffmpeg. Used for pure-silence fast-skip (`peakRms < 0.0005` -> ¥0).
 */
export function computeWavPeakRms(
  wavBytes: Uint8Array,
  parsedInfo?: WavHeaderInfo | null,
): { peakRms: number; overallRms: number } | null {
  const info = parsedInfo ?? parseWavHeader(wavBytes)
  if (!info || info.dataBytes <= 0) return { peakRms: 0, overallRms: 0 }
  if (info.audioFormat !== 1 && info.audioFormat !== 3) return null

  const bytesPerSample = info.bitsPerSample / 8
  const dataEnd = Math.min(wavBytes.byteLength, info.dataOffset + info.dataBytes)
  const totalSamples = Math.floor((dataEnd - info.dataOffset) / bytesPerSample)
  if (totalSamples <= 0) return { peakRms: 0, overallRms: 0 }

  const view = new DataView(wavBytes.buffer, wavBytes.byteOffset, wavBytes.byteLength)
  const windowSamples = Math.max(1, Math.floor((info.sampleRate * info.channels) / 20)) // 50ms window

  let peakRms = 0
  let overallSumSq = 0
  let winSumSq = 0
  let winCount = 0

  for (let i = 0; i < totalSamples; i += 1) {
    const pos = info.dataOffset + i * bytesPerSample
    let sample = 0
    if (info.audioFormat === 1 && info.bitsPerSample === 16) {
      sample = view.getInt16(pos, true) / 32768
    } else if (info.audioFormat === 3 && info.bitsPerSample === 32) {
      sample = view.getFloat32(pos, true)
    } else if (info.audioFormat === 1 && info.bitsPerSample === 8) {
      sample = (wavBytes[pos]! - 128) / 128
    } else if (info.audioFormat === 1 && info.bitsPerSample === 32) {
      sample = view.getInt32(pos, true) / 2147483648
    } else {
      return null
    }
    if (!Number.isFinite(sample)) return null
    const sq = sample * sample
    overallSumSq += sq
    winSumSq += sq
    winCount += 1
    if (winCount >= windowSamples) {
      const rms = Math.sqrt(winSumSq / winCount)
      if (rms > peakRms) peakRms = rms
      winSumSq = 0
      winCount = 0
    }
  }
  if (winCount > 0) {
    const rms = Math.sqrt(winSumSq / winCount)
    if (rms > peakRms) peakRms = rms
  }

  return {
    peakRms: Math.round(peakRms * 1_000_000) / 1_000_000,
    overallRms: Math.round(Math.sqrt(overallSumSq / totalSamples) * 1_000_000) / 1_000_000,
  }
}

export function isWavChunkSilent(
  wavBytes: Uint8Array,
  threshold = SILENCE_FAST_SKIP_PEAK_RMS,
  parsedInfo?: WavHeaderInfo | null,
): { silent: boolean; peakRms: number | null } {
  const rms = computeWavPeakRms(wavBytes, parsedInfo)
  if (!rms) return { silent: false, peakRms: null }
  return { silent: rms.peakRms < threshold, peakRms: rms.peakRms }
}

export function buildRiffWavHeader(params: {
  dataBytes: number
  sampleRate: number
  channels: number
  bitsPerSample: number
  audioFormat?: number
}): Uint8Array {
  const audioFormat = params.audioFormat === 3 && params.bitsPerSample === 32 ? 3 : 1
  const blockAlign = params.channels * (params.bitsPerSample / 8)
  const byteRate = params.sampleRate * blockAlign
  const dataBytes = Math.max(0, Math.floor(params.dataBytes))
  const riffSize = Math.min(0xffffffff, 36 + dataBytes)
  const header = new Uint8Array(44)
  const view = new DataView(header.buffer)

  header.set([0x52, 0x49, 0x46, 0x46], 0) // RIFF
  view.setUint32(4, riffSize, true)
  header.set([0x57, 0x41, 0x56, 0x45], 8) // WAVE
  header.set([0x66, 0x6d, 0x74, 0x20], 12) // fmt
  view.setUint32(16, 16, true)
  view.setUint16(20, audioFormat, true)
  view.setUint16(22, params.channels, true)
  view.setUint32(24, params.sampleRate, true)
  view.setUint32(28, byteRate, true)
  view.setUint16(32, blockAlign, true)
  view.setUint16(34, params.bitsPerSample, true)
  header.set([0x64, 0x61, 0x74, 0x61], 36) // data
  view.setUint32(40, Math.min(0xffffffff, dataBytes), true)
  return header
}

export function extractWavPcmPayload(wavBytes: Uint8Array, parsedInfo?: WavHeaderInfo | null): {
  info: WavHeaderInfo
  pcm: Uint8Array
} | null {
  const info = parsedInfo ?? parseWavHeader(wavBytes)
  if (!info) return null
  const end = Math.min(wavBytes.byteLength, info.dataOffset + info.dataBytes)
  const alignedLen = Math.floor((end - info.dataOffset) / info.blockAlign) * info.blockAlign
  return {
    info,
    pcm: wavBytes.subarray(info.dataOffset, info.dataOffset + alignedLen),
  }
}

/**
 * Prepends up to `overlapSec` of raw PCM from `prevWavBytes` onto `currWavBytes`
 * using pure RIFF/WAV header splicing (zero ffmpeg).
 */
export function prependWavTailOverlap(
  prevWavBytes: Uint8Array,
  currWavBytes: Uint8Array,
  overlapSec = 5,
): { wavBytes: Uint8Array; overlapMs: number; totalDurationMs: number } | null {
  if (overlapSec <= 0) return null
  const prev = extractWavPcmPayload(prevWavBytes)
  const curr = extractWavPcmPayload(currWavBytes)
  if (!prev || !curr) return null
  if (
    prev.info.audioFormat !== curr.info.audioFormat ||
    prev.info.sampleRate !== curr.info.sampleRate ||
    prev.info.channels !== curr.info.channels ||
    prev.info.bitsPerSample !== curr.info.bitsPerSample
  ) {
    return null
  }
  const desiredTailBytes =
    Math.floor((prev.info.byteRate * overlapSec) / prev.info.blockAlign) * prev.info.blockAlign
  const actualTailBytes = Math.min(prev.pcm.byteLength, desiredTailBytes)
  if (actualTailBytes <= 0) return null

  const tailPcm = prev.pcm.subarray(prev.pcm.byteLength - actualTailBytes)
  const totalDataBytes = tailPcm.byteLength + curr.pcm.byteLength
  const header = buildRiffWavHeader({
    dataBytes: totalDataBytes,
    sampleRate: curr.info.sampleRate,
    channels: curr.info.channels,
    bitsPerSample: curr.info.bitsPerSample,
    audioFormat: curr.info.audioFormat,
  })
  const out = new Uint8Array(44 + totalDataBytes)
  out.set(header, 0)
  out.set(tailPcm, 44)
  out.set(curr.pcm, 44 + tailPcm.byteLength)

  const overlapMs = Math.round((tailPcm.byteLength / curr.info.byteRate) * 1000)
  const totalDurationMs = Math.round((totalDataBytes / curr.info.byteRate) * 1000)
  return { wavBytes: out, overlapMs, totalDurationMs }
}

/**
 * Pure-Node streaming WAV stitcher: yields a single valid 44-byte RIFF/WAV header
 * followed by contiguous PCM payloads from each chunk loader in O(chunk) memory.
 */
export async function* createStitchedWavStream(
  chunks: ReadonlyArray<{
    loadBytes: () => Promise<Uint8Array>
    pcmBytes: number
  }>,
  format: {
    sampleRate: number
    channels: number
    bitsPerSample: number
    audioFormat?: number
  },
): AsyncIterable<Uint8Array> {
  const totalDataBytes = chunks.reduce((sum, c) => sum + Math.max(0, c.pcmBytes), 0)
  yield buildRiffWavHeader({
    dataBytes: totalDataBytes,
    sampleRate: format.sampleRate,
    channels: format.channels,
    bitsPerSample: format.bitsPerSample,
    audioFormat: format.audioFormat ?? 1,
  })
  for (const chunk of chunks) {
    const raw = await chunk.loadBytes()
    const extracted = extractWavPcmPayload(raw)
    if (!extracted || extracted.pcm.byteLength === 0) continue
    yield extracted.pcm
  }
}

/**
 * Splits a long (>60 min) PCM WAV into overlapping windows (e.g. 30 min + 15s overlap)
 * without ffmpeg so MOSS's 60-minute per-request limit is never breached.
 */
export function splitWavIntoOverlappingWindows(
  wavBytes: Uint8Array,
  maxWindowSec = 1800,
  overlapSec = 15,
): Array<{ wavBytes: Uint8Array; offsetMs: number; overlapMs: number; durationMs: number }> | null {
  const extracted = extractWavPcmPayload(wavBytes)
  if (!extracted) return null
  const { info, pcm } = extracted
  const windowBytes =
    Math.floor((info.byteRate * maxWindowSec) / info.blockAlign) * info.blockAlign
  const overlapBytes =
    Math.floor((info.byteRate * Math.min(overlapSec, maxWindowSec / 4)) / info.blockAlign) *
    info.blockAlign
  if (windowBytes <= 0 || pcm.byteLength <= windowBytes) {
    return [
      {
        wavBytes,
        offsetMs: 0,
        overlapMs: 0,
        durationMs: info.durationMs,
      },
    ]
  }

  const windows: Array<{
    wavBytes: Uint8Array
    offsetMs: number
    overlapMs: number
    durationMs: number
  }> = []
  let cursor = 0
  while (cursor < pcm.byteLength) {
    const start = cursor === 0 ? 0 : Math.max(0, cursor - overlapBytes)
    const end = Math.min(pcm.byteLength, cursor + windowBytes)
    const slice = pcm.subarray(start, end)
    const header = buildRiffWavHeader({
      dataBytes: slice.byteLength,
      sampleRate: info.sampleRate,
      channels: info.channels,
      bitsPerSample: info.bitsPerSample,
      audioFormat: info.audioFormat,
    })
    const out = new Uint8Array(44 + slice.byteLength)
    out.set(header, 0)
    out.set(slice, 44)
    windows.push({
      wavBytes: out,
      offsetMs: Math.round((cursor / info.byteRate) * 1000),
      overlapMs: Math.round(((cursor - start) / info.byteRate) * 1000),
      durationMs: Math.round((slice.byteLength / info.byteRate) * 1000),
    })
    if (end >= pcm.byteLength) break
    cursor += windowBytes
  }
  return windows
}
