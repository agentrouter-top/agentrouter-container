// S2-D Segment Accumulator & Turn-Boundary Indexing
// Enforces per-turn process/trace isolation, post-reply trace anchoring, and pre-reply rail attachment.

import { isSyntheticGapEventId } from './s2d-sync-helpers.js'

export function createSegmentAccumulator({
  segments,
  turnBounds,
  cardResponsesByCardId,
  cardResponseSeqByCardId,
  postReplyAnchoredTraceIds,
}) {
  let activeTurnBoundIdx = 0
  let currentTurnStartIdx = 0
  let railCounter = 0
  const processRefById = new Map() // eventId -> { railSeg, rowIdx }
  const attachedProcessEventIds = new Set() // Strict per-turn assignment guard: NEVER dump historical rows into latest turn!
  const traceRailById = new Map() // traceId -> railSeg
  const turnKeysWithTrace = new Set()

  function getTurnSliceRange(boundIdx = activeTurnBoundIdx) {
    const safeIdx = Math.max(0, Math.min(turnBounds.length - 1, boundIdx))
    const start = turnBounds[safeIdx].startSegIdx
    const end =
      safeIdx + 1 < turnBounds.length ? turnBounds[safeIdx + 1].startSegIdx : segments.length
    return { start, end, boundIdx: safeIdx }
  }

  function insertSegmentInTurn(seg, insertIdx, ownerBoundIdx) {
    segments.splice(insertIdx, 0, seg)
    for (let b = ownerBoundIdx + 1; b < turnBounds.length; b += 1) {
      turnBounds[b].startSegIdx += 1
    }
    currentTurnStartIdx = turnBounds[activeTurnBoundIdx].startSegIdx
  }

  function removeSegmentAt(removeIdx) {
    segments.splice(removeIdx, 1)
    for (let b = 1; b < turnBounds.length; b += 1) {
      if (turnBounds[b].startSegIdx > removeIdx) {
        turnBounds[b].startSegIdx -= 1
      }
    }
    currentTurnStartIdx = turnBounds[activeTurnBoundIdx].startSegIdx
  }

  function pushTurnBoundary(startSeq) {
    currentTurnStartIdx = segments.length
    turnBounds.push({
      startSegIdx: segments.length,
      startSeq: Number.isFinite(Number(startSeq)) ? Number(startSeq) : 0,
      turnKeys: new Set(),
    })
    activeTurnBoundIdx = turnBounds.length - 1
  }

  function createRailSeg(
    turnKey = '',
    { preFolded = false, traceId = null, boundIdx = activeTurnBoundIdx } = {},
  ) {
    railCounter += 1
    const ownerStart = turnBounds[boundIdx]?.startSegIdx ?? currentTurnStartIdx
    return {
      type: 'rail',
      key: traceId
        ? `trace:${traceId}`
        : turnKey
          ? `rail:${boundIdx}:${ownerStart}:${turnKey}`
          : `rail:${boundIdx}:${ownerStart}:${railCounter}`,
      turnKey: turnKey || '',
      preFolded,
      traceId,
      stats: null,
      rows: [],
      standaloneRows: [],
    }
  }

  function findRailInTurnSlice(start, end) {
    for (let i = end - 1; i >= start; i -= 1) {
      if (segments[i]?.type === 'rail') return segments[i]
    }
    return null
  }

  function findTraceRailInTurnSlice(start, end) {
    for (let i = end - 1; i >= start; i -= 1) {
      if (segments[i]?.type === 'rail' && segments[i].preFolded) return segments[i]
    }
    return null
  }

  function findFirstAgentInTurnSliceIdx(start, end, traceSeq = 0) {
    for (let i = start; i < end; i += 1) {
      const seg = segments[i]
      if (!seg) continue
      if (seg.type === 'agent') return i
      if (seg.type === 'decision' && seg.spec?.source === 'card') {
        const cid = String(seg.spec.cardId || '')
        const respSeq = cid ? cardResponseSeqByCardId.get(cid) || 0 : 0
        const isResponded = Boolean(cid && cardResponsesByCardId.has(cid))
        if (!isResponded || (traceSeq > 0 && respSeq > 0 && traceSeq <= respSeq)) {
          return i
        }
      }
    }
    return -1
  }

  function turnSliceHasMatchingFeedback(start, end, decodedRow) {
    if (!decodedRow || decodedRow.kind !== 'feedback') return false
    const targetSeq = Number(decodedRow.seq) || 0
    const targetId = decodedRow.eventId
    for (let i = start; i < end; i += 1) {
      const seg = segments[i]
      if (!seg || seg.type !== 'rail') continue
      for (const r of [...(seg.rows || []), ...(seg.standaloneRows || [])]) {
        if (!r || r.kind !== 'feedback') continue
        if (r.eventId === targetId) return true
        if (targetSeq > 0 && Number(r.seq) === targetSeq) return true
      }
    }
    return false
  }

  function resolveTargetBoundIdxForReconcile(decoded) {
    if (decoded?.turnKey) {
      for (let b = 0; b < turnBounds.length; b += 1) {
        if (turnBounds[b].turnKeys.has(decoded.turnKey)) return b
      }
    }
    const rowSeq = Number(decoded?.seq) || 0
    if (rowSeq > 0) {
      let matched = -1
      let firstCustomerStartSeq = Infinity
      for (let b = 0; b < turnBounds.length; b += 1) {
        const sSeq = turnBounds[b].startSeq
        if (sSeq > 0) {
          if (sSeq < firstCustomerStartSeq) firstCustomerStartSeq = sSeq
          if (sSeq <= rowSeq) matched = b
        }
      }
      if (matched >= 0) return matched
      if (Number.isFinite(firstCustomerStartSeq) && rowSeq < firstCustomerStartSeq) {
        return 0
      }
    }
    return turnBounds.length - 1
  }

  function attachTurnTrace(
    decodedTrace,
    targetBoundIdx = activeTurnBoundIdx,
    { firstEvtHadConcreteRunning = false } = {},
  ) {
    if (!decodedTrace || !decodedTrace.traceId || decodedTrace.rows.length === 0) return
    const { start, end, boundIdx } = getTurnSliceRange(targetBoundIdx)
    if (decodedTrace.turnKey) {
      turnKeysWithTrace.add(decodedTrace.turnKey)
      turnBounds[boundIdx].turnKeys.add(decodedTrace.turnKey)
    }
    for (const r of decodedTrace.rows) {
      if (r?.eventId) attachedProcessEventIds.add(r.eventId)
    }

    const existingRail = traceRailById.get(decodedTrace.traceId)
    if (existingRail) {
      existingRail.rows = decodedTrace.rows
      existingRail.stats = decodedTrace.stats || existingRail.stats || null
      existingRail.preFolded = true
      if (decodedTrace.turnKey) existingRail.turnKey = decodedTrace.turnKey
      return
    }

    const railSeg = createRailSeg(decodedTrace.turnKey, {
      preFolded: true,
      traceId: decodedTrace.traceId,
      boundIdx,
    })
    railSeg.rows = decodedTrace.rows
    railSeg.stats = decodedTrace.stats || null
    traceRailById.set(decodedTrace.traceId, railSeg)

    // Absorb any earlier standalone `feedback` / `canvas_focus` rows strictly within THIS turn
    // so they stay in ONE unified rail above the live anchor (and never bleed across turns!).
    let sliceEnd = end
    for (let i = sliceEnd - 1; i >= start; i -= 1) {
      const prev = segments[i]
      if (!prev || prev.type !== 'rail' || prev.preFolded) continue
      const kept = []
      for (const r of prev.rows) {
        if (r && (r.kind === 'feedback' || r.kind === 'canvas_focus')) {
          attachedProcessEventIds.add(r.eventId)
          processRefById.delete(r.eventId)
          if (!railSeg.standaloneRows.some((x) => x && x.eventId === r.eventId)) {
            railSeg.standaloneRows.push(r)
          }
        } else if (r) {
          kept.push(r)
        }
      }
      prev.rows = kept
      if (prev.rows.length === 0) {
        removeSegmentAt(i)
        sliceEnd -= 1
      }
    }

    // If a settled or gap-only turn_trace arrives after an agent answer/card in the same turn,
    // place BEFORE the reply immediately so pre-reply traces never mount below and teleport above.
    // Conversely, if a trace first arrived after Beat 1 with a concrete running post-reply tool,
    // keep it anchored AFTER Beat 1 (before Beat 2) even after it settles (zero below->above teleport!).
    const noConcreteRunning = decodedTrace.rows.every(
      (r) => !r || r.status !== 'running' || isSyntheticGapEventId(r.eventId),
    )
    const firstAgentIdx = findFirstAgentInTurnSliceIdx(start, sliceEnd, decodedTrace.seq)
    if (firstAgentIdx >= 0) {
      if (!noConcreteRunning || firstEvtHadConcreteRunning) {
        postReplyAnchoredTraceIds.add(decodedTrace.traceId)
      }
      if (noConcreteRunning && !postReplyAnchoredTraceIds.has(decodedTrace.traceId)) {
        insertSegmentInTurn(railSeg, firstAgentIdx, boundIdx)
        return
      }
    }
    insertSegmentInTurn(railSeg, sliceEnd, boundIdx)
  }

  function attachProcessRow(
    decodedRow,
    { forceTail = false, targetBoundIdx = activeTurnBoundIdx } = {},
  ) {
    if (!decodedRow || !decodedRow.eventId) return
    const { start, end, boundIdx } = getTurnSliceRange(targetBoundIdx)
    if (!forceTail) {
      attachedProcessEventIds.add(decodedRow.eventId)
      if (decodedRow.turnKey) turnBounds[boundIdx].turnKeys.add(decodedRow.turnKey)
    }

    // Standalone server-emitted `feedback` / `canvas_focus` arriving while a `turn_trace`
    // rail exists in the target turn MUST merge into that SAME turn's rail (above the live anchor)
    // and deduplicate against matching trace rows rather than creating a stray rail below!
    if (!forceTail && (decodedRow.kind === 'feedback' || decodedRow.kind === 'canvas_focus')) {
      const traceRail = findTraceRailInTurnSlice(start, end)
      if (traceRail) {
        const existingIdx = traceRail.standaloneRows.findIndex(
          (r) =>
            r &&
            (r.eventId === decodedRow.eventId ||
              (decodedRow.kind === 'feedback' &&
                Number(decodedRow.seq) > 0 &&
                Number(r.seq) === Number(decodedRow.seq))),
        )
        if (existingIdx >= 0) {
          traceRail.standaloneRows[existingIdx] = decodedRow
        } else {
          traceRail.standaloneRows.push(decodedRow)
        }
        return
      }
    }

    if (!forceTail && decodedRow.turnKey && turnKeysWithTrace.has(decodedRow.turnKey)) {
      return
    }
    const existingRef = processRefById.get(decodedRow.eventId)
    if (existingRef) {
      existingRef.railSeg.rows[existingRef.rowIdx] = decodedRow
      if (!existingRef.railSeg.turnKey && decodedRow.turnKey) {
        existingRef.railSeg.turnKey = decodedRow.turnKey
      }
      return
    }

    if (!forceTail && turnSliceHasMatchingFeedback(start, end, decodedRow)) {
      return
    }

    if (forceTail) {
      const lastSeg = segments[segments.length - 1]
      let tailRail = lastSeg && lastSeg.type === 'rail' && !lastSeg.preFolded ? lastSeg : null
      if (!tailRail) {
        tailRail = createRailSeg(decodedRow.turnKey, { boundIdx: turnBounds.length - 1 })
        segments.push(tailRail)
      }
      const rowIdx = tailRail.rows.length
      tailRail.rows.push(decodedRow)
      processRefById.set(decodedRow.eventId, { railSeg: tailRail, rowIdx })
      return
    }

    const lastInTurn = end > start ? segments[end - 1] : null
    if (lastInTurn && lastInTurn.type === 'rail' && !lastInTurn.preFolded) {
      if (!lastInTurn.turnKey && decodedRow.turnKey) lastInTurn.turnKey = decodedRow.turnKey
      const rowIdx = lastInTurn.rows.length
      lastInTurn.rows.push(decodedRow)
      processRefById.set(decodedRow.eventId, { railSeg: lastInTurn, rowIdx })
      return
    }

    // Legacy DB fallback: attach post-reply same-turn settled rows into the rail BEFORE the agent reply!
    if (lastInTurn && lastInTurn.type === 'agent') {
      const prevRail = findRailInTurnSlice(start, end)
      const sameTurnKey = Boolean(
        prevRail &&
          !prevRail.preFolded &&
          decodedRow.turnKey &&
          prevRail.turnKey &&
          decodedRow.turnKey === prevRail.turnKey,
      )
      const untaggedSettledTeardown = Boolean(
        prevRail &&
          !prevRail.preFolded &&
          decodedRow.status === 'done' &&
          (!decodedRow.turnKey || !prevRail.turnKey || prevRail.turnKey === decodedRow.turnKey),
      )
      if (prevRail && (sameTurnKey || untaggedSettledTeardown)) {
        if (!prevRail.turnKey && decodedRow.turnKey) prevRail.turnKey = decodedRow.turnKey
        const rowIdx = prevRail.rows.length
        prevRail.rows.push(decodedRow)
        processRefById.set(decodedRow.eventId, { railSeg: prevRail, rowIdx })
        return
      }
      if (!prevRail && decodedRow.status === 'done') {
        const firstAgentIdx = findFirstAgentInTurnSliceIdx(start, end)
        if (firstAgentIdx >= 0) {
          const preReplyRail = createRailSeg(decodedRow.turnKey, { boundIdx })
          insertSegmentInTurn(preReplyRail, firstAgentIdx, boundIdx)
          const rowIdx = preReplyRail.rows.length
          preReplyRail.rows.push(decodedRow)
          processRefById.set(decodedRow.eventId, { railSeg: preReplyRail, rowIdx })
          return
        }
      }
    }

    const nextRail = createRailSeg(decodedRow.turnKey, { boundIdx })
    insertSegmentInTurn(nextRail, end, boundIdx)
    const rowIdx = nextRail.rows.length
    nextRail.rows.push(decodedRow)
    processRefById.set(decodedRow.eventId, { railSeg: nextRail, rowIdx })
  }

  return {
    pushTurnBoundary,
    getActiveTurnBoundIdx: () => activeTurnBoundIdx,
    getCurrentTurnStartIdx: () => currentTurnStartIdx,
    hasTraceRail: (traceId) => traceRailById.has(traceId),
    hasAttachedProcessEvent: (eventId) => attachedProcessEventIds.has(eventId),
    resolveTargetBoundIdxForReconcile,
    attachTurnTrace,
    attachProcessRow,
  }
}
