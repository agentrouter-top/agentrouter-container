// S2-D Turn DOM Reconciler
// Reconciles chronological `.v5-s2d-turn` containers, user/agent nodes, decisions, and process rails in place.

import { createEl } from './dom-svg.js'
import { buildAgentAnswerElement, buildUserTurnElement } from './s2d-editorial-render.js'

export function createTurnReconciler({
  doc,
  agentNodesByKey,
}) {
  const userNodesByKey = new Map() // key -> HTMLElement (.v5-s2d-user)
  const turnNodesByKey = new Map() // turnKey -> HTMLElement (.v5-s2d-turn)

  function reconcileTurns({
    turns,
    latestTurnIdx,
    evList,
    cardResponsesByCardId,
    preparedRails,
    runningNow,
    activeTrailingRailSeg,
    preSettleHeightByRailEl,
    rowOpts,
    liveAnchorCtrl,
    turnStartedAt,
    foldedActiveStep,
    activeStats,
    trailingTraceStats,
    activeHeadline,
    nowMs,
    currentProjectId,
    projectTitle = '',
    turnHealth = null,
    onJumpToSeq = null,
    onQuoteMessage = null,
    onCopyMessage = null,
    onOpenPreviewDrawer = null,
    onOpenCitation = null,
    decisionRenderer,
    railRenderer,
    markBeforeDomMutation,
    reconcileTracked,
  }) {
    const desiredTurnEls = []
    const activeProcessIds = new Set()
    const activeRailKeys = new Set()
    const activeTurnKeys = new Set()
    const activeDecisionKeys = new Set()
    let hasNewOpenCard = false
    let lastRailEl = null

    for (let tIdx = 0; tIdx < turns.length; tIdx += 1) {
      const turn = turns[tIdx]
      const isLatestTurn = tIdx === latestTurnIdx
      activeTurnKeys.add(turn.key)

      let turnEl = turnNodesByKey.get(turn.key)
      if (!turnEl) {
        markBeforeDomMutation()
        turnEl = createEl(doc, 'div', 'v5-s2d-turn')
        turnNodesByKey.set(turn.key, turnEl)
      }
      const nextTurnState = isLatestTurn ? 'current' : 'historical'
      if (turnEl.dataset.turnState !== nextTurnState) {
        turnEl.classList.toggle('is-current', isLatestTurn)
        turnEl.classList.toggle('is-historical', !isLatestTurn)
        turnEl.dataset.turnState = nextTurnState
      }

      const desiredTurnChildren = []
      for (const seg of turn.segments) {
        if (seg.type === 'user') {
          let userEl = userNodesByKey.get(seg.key)
          if (!userEl) {
            userEl = buildUserTurnElement(seg.evt, {
              doc,
              projectId: currentProjectId,
              replyToSeq: seg.replyToSeq ?? null,
              replyToExcerpt: seg.replyToExcerpt || '',
              onJumpToSeq,
              onQuoteMessage,
              onCopyMessage,
              onOpenPreviewDrawer,
              onOpenCitation,
            })
            userNodesByKey.set(seg.key, userEl)
          }
          desiredTurnChildren.push(userEl)
          lastRailEl = null
        } else if (seg.type === 'agent') {
          let ansEl = agentNodesByKey.get(seg.key)
          if (!ansEl) {
            ansEl = buildAgentAnswerElement(seg.evt, seg.cleanBody, {
              doc,
              projectId: currentProjectId,
              projectTitle,
              replyToSeq: seg.replyToSeq ?? null,
              replyToExcerpt: seg.replyToExcerpt || '',
              turnFileEvents: seg.turnFileEvents || [],
              onJumpToSeq,
              onQuoteMessage,
              onCopyMessage,
              onOpenPreviewDrawer,
              onOpenCitation,
            })
            agentNodesByKey.set(seg.key, ansEl)
          }
          desiredTurnChildren.push(ansEl)
          lastRailEl = null
        } else if (seg.type === 'decision') {
          const { el: decEl, isNewOpenCard } = decisionRenderer.resolveDecisionSegment(seg, {
            evList,
            cardResponsesByCardId,
            isLatestTurn,
          })
          if (isNewOpenCard) hasNewOpenCard = true
          if (decEl) {
            activeDecisionKeys.add(seg.key)
            desiredTurnChildren.push(decEl)
          }
        } else if (seg.type === 'rail') {
          const railEl = railRenderer.renderRailSegment({
            seg,
            turn,
            turnEl,
            isLatestTurn,
            displayRows: preparedRails.get(seg) || [],
            isLiveRail: runningNow && seg === activeTrailingRailSeg,
            preSettleHeightByRailEl,
            rowOpts,
            activeRailKeys,
            activeProcessIds,
            liveAnchorCtrl,
            turnStartedAt,
            foldedActiveStep,
            activeStats,
            trailingTraceStats,
            activeHeadline,
            turnHealth,
            nowMs,
            markBeforeDomMutation,
            reconcileTracked,
          })
          if (railEl) {
            desiredTurnChildren.push(railEl)
            lastRailEl = railEl
          }
        }
      }

      reconcileTracked(turnEl, desiredTurnChildren)
      desiredTurnEls.push(turnEl)
    }

    railRenderer.prune(activeRailKeys, activeProcessIds)
    for (const key of Array.from(turnNodesByKey.keys())) {
      if (!activeTurnKeys.has(key)) turnNodesByKey.delete(key)
    }
    decisionRenderer.prune(activeDecisionKeys)

    return { desiredTurnEls, hasNewOpenCard, lastRailEl }
  }

  function reset() {
    userNodesByKey.clear()
    turnNodesByKey.clear()
  }

  return { reconcileTurns, reset }
}
