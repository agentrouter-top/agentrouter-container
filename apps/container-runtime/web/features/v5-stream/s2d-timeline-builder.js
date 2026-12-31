// S2-D Timeline Segment Builder, Turn Grouper & Rail Display-Row Preparer

import { decodeV5ProcessEvent } from '../../kit/elements/cli-activity-stream.js'
import { isInlineAudioAttachment } from '../../modules/inline-audio-bar.js'
import { extractDesignComparisonSpec } from './iga-comparison-card.js'
import { extractCardDecisionSpec, extractQuickOptionsSpec } from './s2d-decision-specs.js'
import { compactS2dProcessRows } from './s2d-process-compaction.js'
import { createSegmentAccumulator } from './s2d-segment-accumulator.js'
import {
  S2D_DIRECT_PROCESS_KINDS,
  computeCompactionInputSig,
  isSyntheticGapEventId,
  mergeStandaloneRowsIntoTrace,
} from './s2d-sync-helpers.js'

export function collectStreamSegments({
  evList,
  turnTracesById,
  processRowsById,
  processRowOrder,
  failedMessages,
  runningNow,
  decodeProcessCached,
  decodeTurnTraceCached,
  sanitizeAgentText,
  agentNodesByKey,
  agentBodyByKey,
  agentQuickOptsByKey,
  agentComparisonByKey,
  cardSpecCacheByKey,
  postReplyAnchoredTraceIds,
}) {
  const segments = []
  const turnBounds = [{ startSegIdx: 0, startSeq: 0, turnKeys: new Set() }]
  const seenMsgKeys = new Set()
  const cardResponsesByCardId = new Map() // cardId -> card_response payload
  const cardResponseSeqByCardId = new Map() // cardId -> card_response event seq
  const msgBySeq = new Map() // seq -> { seq, body, role }
  let pendingTurnFileEvents = []

  for (const evt of evList) {
    const p = evt?.payload
    if (p && p.kind === 'card_response' && p.cardId) {
      const cid = String(p.cardId)
      cardResponsesByCardId.set(cid, p)
      const respSeq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0
      if (respSeq > 0) cardResponseSeqByCardId.set(cid, respSeq)
    }
    if (p && p.kind === 'text' && evt.seq != null && Number.isFinite(Number(evt.seq))) {
      msgBySeq.set(Number(evt.seq), {
        seq: Number(evt.seq),
        body: String(p.body || '').trim(),
        role: evt.actor?.role || 'system',
      })
    }
  }

  const resolveReplyQuote = (payload) => {
    const rawSeq = payload?.replyToSeq ?? payload?.quote?.replyToSeq ?? null
    const replyToSeq =
      rawSeq != null && Number.isFinite(Number(rawSeq)) && Number(rawSeq) > 0
        ? Number(rawSeq)
        : null
    let replyToExcerpt = String(
      payload?.replyToExcerpt || payload?.quote?.replyToExcerpt || '',
    ).trim()
    if (!replyToExcerpt && replyToSeq !== null) {
      const refMsg = msgBySeq.get(replyToSeq)
      if (refMsg?.body) replyToExcerpt = refMsg.body
    }
    return { replyToSeq, replyToExcerpt }
  }

  const acc = createSegmentAccumulator({
    segments,
    turnBounds,
    cardResponsesByCardId,
    cardResponseSeqByCardId,
    postReplyAnchoredTraceIds,
  })

  // 1. Walk project events in order (with fast O(1) skips for non-Frontdesk/worker & cached entries)
  for (let idx = 0; idx < evList.length; idx += 1) {
    const evt = evList[idx]
    if (!evt || typeof evt !== 'object') continue
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
    const payloadKind = String(payload.kind || '')
    const role = evt.actor?.role || 'system'

    // Advance customer turn boundaries on `card_response` (`action !== 'accept'`) and `annotation_batch`
    // so follow-up Turn 2 traces stay strictly after Turn 1's agent text & cards (never teleporting above!).
    if (
      role === 'customer' &&
      ((payloadKind === 'card_response' && payload.action !== 'accept') ||
        payloadKind === 'annotation_batch')
    ) {
      acc.pushTurnBoundary(evt.seq)
      continue
    }

    // Capture real non-worker `file_updated` events for the turn's Agent reply receipt & artifact card
    if (payloadKind === 'file_updated') {
      const lane = String(payload.lane || evt.lane || '').trim().toLowerCase()
      if (lane !== 'worker' && (payload.filename || payload.path)) {
        pendingTurnFileEvents.push(evt)
      }
      continue
    }

    // Skip non-visual telemetry frames early before any JSON.parse / regex decoding
    if (
      payloadKind === 'tool_activity' ||
      payloadKind === 'coordinator_receipt' ||
      payloadKind === 'swarm_board_post' ||
      payloadKind === 'agent_handoff' ||
      payloadKind === 'agent_challenge' ||
      payloadKind === 'card_response' ||
      payloadKind === 'annotation_batch'
    ) {
      continue
    }

    const effectiveKind =
      payloadKind === 'team_activity' ? String(payload.taskType || '') : payloadKind

    // 1a. Primary path: daemon-folded `turn_trace` snapshot (pure display!)
    // STRICT ISOLATION: skip background worker traces (`lane: 'worker'` / `trace_wk_*`) BEFORE JSON.parse!
    if (effectiveKind === 'turn_trace') {
      const rawTraceId = String(payload.dispatchId || payload.traceId || '')
      if (
        String(payload.lane || evt.lane || '').trim().toLowerCase() === 'worker' ||
        /^trace_wk_/i.test(rawTraceId)
      ) {
        continue
      }
      const latestTrace = rawTraceId ? turnTracesById?.[rawTraceId] : null
      // Already attached the authoritative latest snapshot for this traceId in this pass -> skip redundant re-decodes!
      if (rawTraceId && latestTrace && acc.hasTraceRail(rawTraceId)) {
        continue
      }
      const resolved = decodeTurnTraceCached(latestTrace || evt)
      if (!resolved || resolved.lane === 'worker' || /^trace_wk_/i.test(resolved.traceId)) {
        continue
      }
      const firstEvtDecoded = latestTrace ? decodeTurnTraceCached(evt) : resolved
      const firstEvtHadConcreteRunning = Boolean(
        firstEvtDecoded &&
          firstEvtDecoded.rows.some(
            (r) => r && r.status === 'running' && !isSyntheticGapEventId(r.eventId),
          ),
      )
      acc.attachTurnTrace(resolved, acc.getActiveTurnBoundIdx(), { firstEvtHadConcreteRunning })
      continue
    }

    // 1b. Legacy DB fallback: raw `cli_thought` / `cli_action` / `process_event` / `feedback` / `canvas_focus`
    if (S2D_DIRECT_PROCESS_KINDS.has(effectiveKind)) {
      const rawEventId = String(
        payload.dispatchId || payload.eventId || payload.thoughtId || payload.actionId || '',
      )
      if (
        String(payload.lane || evt.lane || '').trim().toLowerCase() === 'worker' ||
        /^(?:trace_wk_|wk_)/i.test(rawEventId)
      ) {
        continue
      }
      const latestStateRow = rawEventId ? processRowsById?.[rawEventId] : null
      const resolved = decodeProcessCached(latestStateRow || evt)
      if (!resolved || resolved.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(resolved.eventId)) {
        continue
      }
      acc.attachProcessRow(resolved, { targetBoundIdx: acc.getActiveTurnBoundIdx() })
      continue
    }

    if (payloadKind === 'team_activity') {
      continue
    }

    const key = evt.seq != null ? `seq:${evt.seq}` : evt.id ? `id:${evt.id}` : `idx:${idx}`
    if (seenMsgKeys.has(key)) continue

    if (payloadKind === 'card') {
      const cardStatus = String(payload.status || 'open')
      const cachedCard = cardSpecCacheByKey.get(key)
      let spec
      if (cachedCard && cachedCard.evtRef === evt && cachedCard.status === cardStatus) {
        spec = cachedCard.spec
      } else {
        spec = extractCardDecisionSpec(evt, sanitizeAgentText, idx)
        cardSpecCacheByKey.set(key, { evtRef: evt, status: cardStatus, spec })
      }
      if (spec) {
        seenMsgKeys.add(key)
        segments.push({ type: 'decision', key: `card:${spec.cardId}`, evt, spec })
      }
      continue
    }

    if (payloadKind === 'text') {
      if (role === 'customer') {
        seenMsgKeys.add(key)
        pendingTurnFileEvents = []
        acc.pushTurnBoundary(evt.seq)
        const { replyToSeq, replyToExcerpt } = resolveReplyQuote(payload)
        segments.push({ type: 'user', key, evt, replyToSeq, replyToExcerpt })
      } else if (role === 'agent') {
        const rawBody = String(payload.body || '').trim()
        const hasAudioAtts =
          Array.isArray(payload.attachments) && payload.attachments.some(isInlineAudioAttachment)
        if (!rawBody && !hasAudioAtts) continue
        const { replyToSeq, replyToExcerpt } = resolveReplyQuote(payload)
        const turnFileEvents = pendingTurnFileEvents.length > 0 ? pendingTurnFileEvents.slice() : []
        pendingTurnFileEvents = []
        const receiptsSig = Array.isArray(payload.fileReceipts)
          ? payload.fileReceipts.map((r) => `${r?.action || ''}:${r?.fileId || r?.filename || ''}`).join(',')
          : ''
        const citationsSig = Array.isArray(payload.citations)
          ? payload.citations
              .map((c) => `${c?.fileId || ''}:${c?.startLine || ''}-${c?.endLine || ''}:${c?.headerLine || ''}`)
              .join(',')
          : ''
        const fileEvtsSig = turnFileEvents
          .map((fe) => `${fe?.payload?.fileId || fe?.payload?.filename || ''}`)
          .join(',')
        const bodyKey = `${rawBody}|a${hasAudioAtts ? payload.attachments.length : 0}|q${replyToSeq ?? ''}:${replyToExcerpt}|r${receiptsSig}|c${citationsSig}|f${fileEvtsSig}`
        const hasCachedNode = agentNodesByKey.has(key) && agentBodyByKey.get(key) === bodyKey
        let cleanBody = ''
        let qoSpec = null
        let cmpSpec = null
        if (hasCachedNode) {
          qoSpec = agentQuickOptsByKey.get(key) || null
          cmpSpec = agentComparisonByKey.get(key) || null
        } else {
          cleanBody = rawBody ? sanitizeAgentText(rawBody) : ''
          if (!cleanBody && !hasAudioAtts) continue
          qoSpec = extractQuickOptionsSpec(evt, sanitizeAgentText)
          cmpSpec = extractDesignComparisonSpec(evt, sanitizeAgentText, idx)
          agentBodyByKey.set(key, bodyKey)
          agentQuickOptsByKey.set(key, qoSpec)
          agentComparisonByKey.set(key, cmpSpec)
          // Invalidate cached DOM node when body/receipt/quote metadata changed
          agentNodesByKey.delete(key)
        }
        seenMsgKeys.add(key)
        segments.push({
          type: 'agent',
          key,
          evt,
          cleanBody,
          replyToSeq,
          replyToExcerpt,
          turnFileEvents,
        })
        if (cmpSpec) {
          segments.push({ type: 'decision', key: `cmp:${key}`, evt, spec: cmpSpec })
        }
        if (qoSpec) {
          segments.push({ type: 'decision', key: `qo:${key}`, evt, spec: qoSpec })
        }
      }
    }
  }

  // 2a. Reconcile any daemon-folded `turn_trace` present in `state.s2dTurnTracesById` not yet attached from events
  for (const trace of Object.values(turnTracesById || {})) {
    if (!trace || !trace.traceId || acc.hasTraceRail(trace.traceId)) continue
    if (trace.lane === 'worker' || /^trace_wk_/i.test(String(trace.traceId))) continue
    const decoded = decodeTurnTraceCached(trace)
    if (!decoded || decoded.lane === 'worker' || /^trace_wk_/i.test(decoded.traceId)) continue
    const targetBoundIdx = acc.resolveTargetBoundIdxForReconcile(decoded)
    acc.attachTurnTrace(decoded, targetBoundIdx)
  }

  // 2b. Reconcile any legacy process rows present in `state.s2dProcessRowsById` not yet attached from events
  // STRICT PER-TURN ISOLATION: skip every eventId already assigned in Step 1, and route any remaining
  // historical row strictly to the turn matching its `turnKey` or `seq` (NEVER dump onto the latest turn!).
  const order =
    Array.isArray(processRowOrder) && processRowOrder.length > 0
      ? processRowOrder
      : Object.keys(processRowsById || {})
  for (const id of order) {
    const row = processRowsById?.[id]
    if (!row) continue
    if (row.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(String(row.eventId || id))) continue
    const decoded = decodeProcessCached(row)
    if (!decoded || !decoded.eventId) continue
    if (decoded.lane === 'worker' || /^(?:trace_wk_|wk_)/i.test(decoded.eventId)) continue
    if (acc.hasAttachedProcessEvent(decoded.eventId)) continue
    const targetBoundIdx = acc.resolveTargetBoundIdxForReconcile(decoded)
    acc.attachProcessRow(decoded, { targetBoundIdx })
  }

  // 3. Failed outbound messages -> borderless inline fault row on trailing 1px rail
  for (const failed of Array.isArray(failedMessages) ? failedMessages : []) {
    if (!failed || !failed.localId) continue
    const fid = `failed_${failed.localId}`
    const decoded = decodeV5ProcessEvent({
      eventId: fid,
      kind: 'thought',
      status: 'failed',
      verb: failed.retrying ? '正在重新发送' : '消息发送失败',
      summary: failed.errorMessage || failed.body || '网络波动，发送未成功',
    })
    if (decoded) {
      acc.attachProcessRow(decoded, { forceTail: true })
    }
  }

  // Ensure an active trailing rail exists at the end of the stream whenever `runningNow === true`
  let activeTrailingRailSeg = null
  if (runningNow) {
    const lastSeg = segments[segments.length - 1]
    if (lastSeg && lastSeg.type === 'rail') {
      activeTrailingRailSeg = lastSeg
    } else {
      activeTrailingRailSeg = {
        type: 'rail',
        key: `live-anchor-rail:${acc.getCurrentTurnStartIdx()}`,
        turnKey: '',
        preFolded: true,
        traceId: null,
        stats: null,
        rows: [],
      }
      segments.push(activeTrailingRailSeg)
    }
  }

  return {
    segments,
    cardResponsesByCardId,
    activeTrailingRailSeg,
  }
}

export function groupSegmentsIntoTurns(segments) {
  // Group chronological segments cleanly into F1 `.v5-s2d-turn` containers so rail
  // preparation knows whether each rail's turn already has an answer (text OR interactive card).
  const turns = []
  const railOwnerTurn = new Map() // seg -> { turn, isLatestTurn }
  for (const seg of segments) {
    const isTurnAnswerSeg =
      seg.type === 'agent' || (seg.type === 'decision' && seg.spec?.source === 'card')
    if (seg.type === 'user' || turns.length === 0) {
      turns.push({
        key: seg.type === 'user' ? `turn:${seg.key}` : 'turn:leading',
        segments: [seg],
        hasAnswer: isTurnAnswerSeg,
      })
    } else {
      const curTurn = turns[turns.length - 1]
      curTurn.segments.push(seg)
      if (isTurnAnswerSeg) curTurn.hasAnswer = true
    }
  }
  const latestTurnIdx = turns.length - 1
  for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
    const turn = turns[tIdx]
    const isLatestTurn = tIdx === latestTurnIdx
    for (const seg of turn.segments) {
      if (seg.type === 'rail') {
        railOwnerTurn.set(seg, { turn, isLatestTurn })
      }
    }
  }
  return { turns, railOwnerTurn, latestTurnIdx }
}

export function prepareRailDisplayRows({
  segments,
  railOwnerTurn,
  runningNow,
  activeTrailingRailSeg,
  compactedRailCache,
}) {
  // Prepare display rows per rail so we can cleanly hand over carried DOM nodes on settle.
  // Strict Chronological Law: settled/non-running factual rows ALWAYS appear ABOVE any
  // running/spinning row, non-live rails NEVER render spinning rows (`gap_*` dropped, leftover
  // running rows coerced to `done`), and multi-beat post-reply concrete tool steps carry into
  // `foldedActiveStep` so the live anchor stays 100% in sync with heartbeat-tips!
  const preparedRails = new Map()
  let foldedActiveStep = null
  let trailingTraceStats = null
  for (const seg of segments) {
    if (seg.type !== 'rail') continue
    let baseDisplayRows
    if (seg.preFolded) {
      baseDisplayRows = mergeStandaloneRowsIntoTrace(seg.rows, seg.standaloneRows)
    } else {
      const compSig = computeCompactionInputSig(seg.rows)
      const cachedComp = compactedRailCache.get(seg.key)
      if (cachedComp && cachedComp.sig === compSig) {
        baseDisplayRows = cachedComp.rows
      } else {
        baseDisplayRows = compactS2dProcessRows(seg.rows)
        compactedRailCache.set(seg.key, { sig: compSig, rows: baseDisplayRows })
      }
    }
    if (runningNow && seg === activeTrailingRailSeg) {
      const settledRows = []
      for (const r of baseDisplayRows) {
        if (r && r.status === 'running') {
          if (
            !foldedActiveStep ||
            !isSyntheticGapEventId(r.eventId) ||
            isSyntheticGapEventId(foldedActiveStep.eventId)
          ) {
            foldedActiveStep = r
          }
        } else if (r) {
          settledRows.push(r)
        }
      }
      if (seg.stats) trailingTraceStats = seg.stats
      preparedRails.set(seg, settledRows)
    } else {
      const owner = railOwnerTurn.get(seg)
      const isLatestTurnRail = Boolean(owner?.isLatestTurn)
      const turnHasAnswer = Boolean(owner?.turn?.hasAnswer)
      const settledRows = []
      for (const r of baseDisplayRows) {
        if (!r) continue
        if (isSyntheticGapEventId(r.eventId)) continue
        if (r.status === 'running') {
          if (runningNow && isLatestTurnRail && r.kind !== 'thought') {
            foldedActiveStep = r
            if (seg.stats) trailingTraceStats = seg.stats
            continue
          }
          if (turnHasAnswer || !runningNow || !isLatestTurnRail) {
            settledRows.push({ ...r, status: 'done' })
            continue
          }
        }
        settledRows.push(r)
      }
      preparedRails.set(seg, settledRows)
    }
  }
  return { preparedRails, foldedActiveStep, trailingTraceStats }
}
