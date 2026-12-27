// 5-Second Overlap Bipartite Speaker Alignment Graph, CJK Seam Deduplicator & Global Speaker Normalizer.
// Pure deterministic TypeScript — zero external deps, sub-millisecond runtime.
import type { MeetingSegment, MeetingSpeakerMap } from '@agentrouter-top/container-protocol'
import type { AsrDiarizedSegment } from '../voice/asr-client.ts'

const SPEAKER_COLOR_TONES = ['indigo', 'teal', 'slate', 'plum', 'steel', 'moss'] as const
const SEAM_DROP_TOLERANCE_SEC = 0.25
const TIME_MATCH_DRIFT_SEC = 1.2

export function formatDefaultSpeakerLabel(globalSpeakerIndex: number): string {
  if (globalSpeakerIndex >= 0 && globalSpeakerIndex < 26) {
    return `发言人 ${String.fromCharCode(65 + globalSpeakerIndex)}`
  }
  return `发言人 ${globalSpeakerIndex + 1}`
}

export function formatGlobalSpeakerId(globalSpeakerIndex: number): string {
  return `S${String(globalSpeakerIndex + 1).padStart(2, '0')}`
}

export function ensureSpeakerInMap(
  speakerMap: MeetingSpeakerMap,
  globalSpeakerId: string,
): MeetingSpeakerMap {
  if (speakerMap[globalSpeakerId]) return speakerMap
  const existingCount = Object.keys(speakerMap).length
  const match = globalSpeakerId.match(/^S(\d+)$/)
  const idx = match ? Math.max(0, Number(match[1]) - 1) : existingCount
  return {
    ...speakerMap,
    [globalSpeakerId]: {
      displayName: formatDefaultSpeakerLabel(idx),
      colorTone: SPEAKER_COLOR_TONES[idx % SPEAKER_COLOR_TONES.length],
    },
  }
}

function nextUnusedGlobalSpeakerId(
  speakerMap: MeetingSpeakerMap,
  usedGlobals: ReadonlySet<string>,
): string {
  let idx = 0
  while (idx < 1000) {
    const candidate = formatGlobalSpeakerId(idx)
    if (!speakerMap[candidate] && !usedGlobals.has(candidate)) {
      return candidate
    }
    idx += 1
  }
  return `S${usedGlobals.size + Object.keys(speakerMap).length + 1}`
}

function normalizeForSimilarity(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
    .trim()
}

function charBigramJaccard(aRaw: string, bRaw: string): number {
  const a = normalizeForSimilarity(aRaw)
  const b = normalizeForSimilarity(bRaw)
  if (!a || !b) return 0
  if (a === b) return 1
  if (a.length < 2 || b.length < 2) {
    return a.includes(b) || b.includes(a) ? 0.6 : 0
  }
  const setA = new Set<string>()
  for (let i = 0; i < a.length - 1; i += 1) setA.add(a.slice(i, i + 2))
  const setB = new Set<string>()
  for (let i = 0; i < b.length - 1; i += 1) setB.add(b.slice(i, i + 2))
  let inter = 0
  for (const bg of setA) {
    if (setB.has(bg)) inter += 1
  }
  const union = setA.size + setB.size - inter
  return union > 0 ? inter / union : 0
}

function temporalOverlapScore(
  aStart: number,
  aEnd: number,
  bStart: number,
  bEnd: number,
): number {
  const interStart = Math.max(aStart, bStart)
  const interEnd = Math.min(aEnd, bEnd)
  const inter = Math.max(0, interEnd - interStart)
  if (inter > 0) {
    const union = Math.max(aEnd, bEnd) - Math.min(aStart, bStart)
    const iou = union > 0 ? inter / union : 0
    return iou * Math.max(0.2, inter)
  }
  // Small drift tolerance for ASR boundary jitter across chunks
  const gap = Math.min(Math.abs(aStart - bEnd), Math.abs(bStart - aEnd))
  if (gap <= TIME_MATCH_DRIFT_SEC) {
    return 0.15 * (1 - gap / TIME_MATCH_DRIFT_SEC)
  }
  return 0
}

/**
 * Solves maximum-weight 1-to-1 bipartite assignment from local chunk speaker IDs
 * onto canonical global speaker IDs. Uses exact search when <= 8 speakers and
 * greedy maximum-weight matching for larger rooms.
 */
function solveBipartiteSpeakerAssignment(
  localSpeakers: readonly string[],
  globalSpeakers: readonly string[],
  scores: ReadonlyMap<string, ReadonlyMap<string, number>>,
): Map<string, string> {
  const assignment = new Map<string, string>()
  if (localSpeakers.length === 0 || globalSpeakers.length === 0) return assignment

  if (localSpeakers.length <= 8 && globalSpeakers.length <= 8) {
    let bestScore = 0
    let bestMapping: Array<[string, string]> = []
    const usedGlobal = new Set<string>()
    const current: Array<[string, string]> = []

    const dfs = (localIdx: number, accScore: number) => {
      if (localIdx >= localSpeakers.length) {
        if (accScore > bestScore) {
          bestScore = accScore
          bestMapping = [...current]
        }
        return
      }
      const loc = localSpeakers[localIdx]!
      const row = scores.get(loc)
      // Option 1: match with an unused global speaker having score > 0
      if (row) {
        for (const glob of globalSpeakers) {
          if (usedGlobal.has(glob)) continue
          const w = row.get(glob) ?? 0
          if (w <= 0) continue
          usedGlobal.add(glob)
          current.push([loc, glob])
          dfs(localIdx + 1, accScore + w)
          current.pop()
          usedGlobal.delete(glob)
        }
      }
      // Option 2: leave unmatched (fresh speaker)
      dfs(localIdx + 1, accScore)
    }

    dfs(0, 0)
    for (const [loc, glob] of bestMapping) {
      assignment.set(loc, glob)
    }
    return assignment
  }

  // Greedy max-weight fallback for > 8 speakers
  const edges: Array<{ loc: string; glob: string; score: number }> = []
  for (const loc of localSpeakers) {
    const row = scores.get(loc)
    if (!row) continue
    for (const glob of globalSpeakers) {
      const score = row.get(glob) ?? 0
      if (score > 0) edges.push({ loc, glob, score })
    }
  }
  edges.sort((a, b) => b.score - a.score)
  const matchedLocal = new Set<string>()
  const matchedGlobal = new Set<string>()
  for (const edge of edges) {
    if (matchedLocal.has(edge.loc) || matchedGlobal.has(edge.glob)) continue
    matchedLocal.add(edge.loc)
    matchedGlobal.add(edge.glob)
    assignment.set(edge.loc, edge.glob)
  }
  return assignment
}

/**
 * Deterministic CJK / Latin suffix-prefix overlap deduplicator for segments straddling
 * the 5-second chunk seam. Preserves punctuation in the surviving tail cleanly.
 */
export function trimCjkSeamOverlap(prevTailText: string, currText: string): string {
  const prev = prevTailText.trim()
  const curr = currText.trim()
  if (!prev || !curr) return curr

  // Build normalized character list with original string indices for curr
  const buildNormChars = (s: string): Array<{ ch: string; idx: number }> => {
    const arr: Array<{ ch: string; idx: number }> = []
    for (let i = 0; i < s.length; i += 1) {
      const ch = s[i]!.toLowerCase()
      if (/[\p{L}\p{N}]/u.test(ch)) {
        arr.push({ ch, idx: i })
      }
    }
    return arr
  }

  const prevNormAll = buildNormChars(prev)
  const currNormAll = buildNormChars(curr)
  if (prevNormAll.length === 0 || currNormAll.length === 0) return curr

  const prevWindow = prevNormAll.slice(-24)
  const currWindow = currNormAll.slice(0, 24)
  const maxOverlap = Math.min(prevWindow.length, currWindow.length)

  let matchedLen = 0
  for (let len = maxOverlap; len >= 2; len -= 1) {
    let ok = true
    for (let k = 0; k < len; k += 1) {
      if (prevWindow[prevWindow.length - len + k]!.ch !== currWindow[k]!.ch) {
        ok = false
        break
      }
    }
    if (ok) {
      // Avoid accidental 2-char ASCII collision (e.g. "to" / "in"); require >= 2 CJK or >= 4 ASCII
      const matchedStr = currWindow
        .slice(0, len)
        .map((c) => c.ch)
        .join('')
      const hasCjk = /[\u4e00-\u9fff]/.test(matchedStr)
      if (hasCjk || len >= 4) {
        matchedLen = len
        break
      }
    }
  }

  if (matchedLen === 0) return curr
  const cutAfterIdx = currWindow[matchedLen - 1]!.idx + 1
  const remainder = curr
    .slice(cutAfterIdx)
    .replace(/^[\s，,。、；;：:！？!?\-—…]+/, '')
    .trim()
  return remainder
}

export interface StitchChunkInput {
  chunkSeq: number
  chunkOffsetMs: number
  overlapMs: number
  /** Absolute end timestamp (ms) of the previous non-silent chunk supplying the overlap tail. */
  overlapSourceEndMs?: number
  rawSegments: readonly AsrDiarizedSegment[]
  prevSegments: readonly MeetingSegment[]
  speakerMap: MeetingSpeakerMap
}

export interface StitchChunkResult {
  segments: MeetingSegment[]
  speakerMap: MeetingSpeakerMap
  localToGlobalSpeaker: Record<string, string>
}

/**
 * Aligns a newly transcribed chunk's local speaker IDs (`S01`, `S02`, ...) onto the session's
 * canonical global speaker map using the 5-second overlap window, trims duplicated seam text,
 * and emits absolute-timestamped `MeetingSegment[]`.
 */
export function stitchChunkSegments(input: StitchChunkInput): StitchChunkResult {
  const chunkOffsetSec = Math.max(0, input.chunkOffsetMs / 1000)
  const overlapSec = Math.max(0, input.overlapMs / 1000)
  let nextSpeakerMap: MeetingSpeakerMap = { ...input.speakerMap }

  const localSpeakers = Array.from(
    new Set(input.rawSegments.map((s) => s.speaker.trim() || 'S01')),
  )

  const localToGlobal = new Map<string, string>()
  const overlapWindowEndSec =
    input.overlapSourceEndMs !== undefined && Number.isFinite(input.overlapSourceEndMs)
      ? Math.max(0, input.overlapSourceEndMs / 1000)
      : chunkOffsetSec
  const isContiguousOverlap =
    Math.abs(chunkOffsetSec - overlapWindowEndSec) <= TIME_MATCH_DRIFT_SEC

  if (overlapSec > 0 && input.prevSegments.length > 0 && localSpeakers.length > 0) {
    const windowStartAbs = Math.max(0, overlapWindowEndSec - overlapSec)
    const prevOverlapSegs = input.prevSegments
      .filter(
        (s) =>
          s.endSec > windowStartAbs - TIME_MATCH_DRIFT_SEC &&
          s.startSec < overlapWindowEndSec + TIME_MATCH_DRIFT_SEC,
      )
      .map((s) => ({
        globalSpeaker: s.speaker,
        localStart: Math.max(0, s.startSec - windowStartAbs),
        localEnd: Math.max(0, s.endSec - windowStartAbs),
        text: s.text,
      }))
    const currOverlapSegs = input.rawSegments.filter(
      (s) => s.start < overlapSec + SEAM_DROP_TOLERANCE_SEC,
    )

    const globalSpeakers = Array.from(
      new Set([
        ...prevOverlapSegs.map((s) => s.globalSpeaker),
        ...Object.keys(nextSpeakerMap),
      ]),
    )

    const scoreMatrix = new Map<string, Map<string, number>>()
    for (const currSeg of currOverlapSegs) {
      const loc = currSeg.speaker.trim() || 'S01'
      let row = scoreMatrix.get(loc)
      if (!row) {
        row = new Map<string, number>()
        scoreMatrix.set(loc, row)
      }
      for (const prevSeg of prevOverlapSegs) {
        const tScore = temporalOverlapScore(
          currSeg.start,
          currSeg.end,
          prevSeg.localStart,
          prevSeg.localEnd,
        )
        const txtSim = charBigramJaccard(currSeg.text, prevSeg.text)
        const combined = tScore * (1 + 2.5 * txtSim) + (tScore > 0 ? txtSim * 0.5 : txtSim >= 0.45 ? txtSim * 0.35 : 0)
        if (combined > 0) {
          row.set(prevSeg.globalSpeaker, (row.get(prevSeg.globalSpeaker) ?? 0) + combined)
        }
      }
    }

    const matched = solveBipartiteSpeakerAssignment(localSpeakers, globalSpeakers, scoreMatrix)
    for (const [loc, glob] of matched.entries()) {
      localToGlobal.set(loc, glob)
    }
  }

  // Assign any remaining local speakers (chunk 0 or newly entering voices)
  const assignedGlobals = new Set<string>(localToGlobal.values())
  for (const loc of localSpeakers) {
    if (localToGlobal.has(loc)) continue
    let globalId: string
    if (input.chunkSeq === 0 && !assignedGlobals.has(loc)) {
      globalId = loc
    } else if (overlapSec === 0 && input.prevSegments.length === 0 && !assignedGlobals.has(loc)) {
      globalId = loc
    } else {
      globalId = nextUnusedGlobalSpeakerId(nextSpeakerMap, assignedGlobals)
    }
    localToGlobal.set(loc, globalId)
    assignedGlobals.add(globalId)
  }

  for (const glob of assignedGlobals) {
    nextSpeakerMap = ensureSpeakerInMap(nextSpeakerMap, glob)
  }

  const prevLastSeg =
    input.prevSegments.length > 0 ? input.prevSegments[input.prevSegments.length - 1]! : null
  const prevTailCombined = input.prevSegments
    .slice(-2)
    .map((s) => s.text)
    .join('')

  const stitched: MeetingSegment[] = []
  let outIdx = 0

  for (const raw of input.rawSegments) {
    let text = raw.text.trim()
    if (!text) continue

    // 1. Segments completely inside the overlap region are used only for speaker alignment
    if (overlapSec > 0 && raw.end <= overlapSec + SEAM_DROP_TOLERANCE_SEC) {
      continue
    }

    // 2. Straddling segment: trim overlapping prefix against previous chunk's tail only when contiguous
    if (overlapSec > 0 && raw.start < overlapSec && isContiguousOverlap && prevTailCombined) {
      text = trimCjkSeamOverlap(prevTailCombined, text)
      if (!text) continue
    }

    const loc = raw.speaker.trim() || 'S01'
    const globalSpeaker = localToGlobal.get(loc) ?? loc
    nextSpeakerMap = ensureSpeakerInMap(nextSpeakerMap, globalSpeaker)
    const speakerLabel = nextSpeakerMap[globalSpeaker]?.displayName ?? globalSpeaker

    const absStartRaw = chunkOffsetSec + raw.start - overlapSec
    const absEndRaw = chunkOffsetSec + raw.end - overlapSec
    const straddleFloor =
      overlapSec > 0 && raw.start < overlapSec
        ? isContiguousOverlap && prevLastSeg
          ? Math.max(0, prevLastSeg.endSec)
          : chunkOffsetSec
        : 0
    const startSec = Math.max(
      straddleFloor,
      Math.round(Math.max(0, absStartRaw) * 100) / 100,
    )
    const endSec = Math.max(startSec, Math.round(Math.max(0, absEndRaw) * 100) / 100)

    stitched.push({
      id: `mseg_${input.chunkSeq}_${outIdx}`,
      chunkSeq: input.chunkSeq,
      startSec,
      endSec,
      speaker: globalSpeaker,
      speakerLabel,
      text,
    })
    outIdx += 1
  }

  return {
    segments: stitched,
    speakerMap: nextSpeakerMap,
    localToGlobalSpeaker: Object.fromEntries(localToGlobal.entries()),
  }
}

/**
 * Re-applies updated `speakerMap` display names onto existing segments without re-running ASR.
 */
export function applySpeakerMapToSegments(
  segments: readonly MeetingSegment[],
  speakerMap: MeetingSpeakerMap,
): MeetingSegment[] {
  return segments.map((seg) => ({
    ...seg,
    speakerLabel: speakerMap[seg.speaker]?.displayName ?? seg.speakerLabel ?? seg.speaker,
  }))
}
