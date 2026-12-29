// Warm mobile-first renderers for Interactive Cards (Website 2).
// Thin orchestrator facade delegating all protocol card types (`analysis_report`,
// `clarification_form`, `approval_gate`, `deliverable_bundle`, `design_comparison`,
// `vault_proposal`) to cohesive submodules under `./cards/`.

import { isBillingEnabled, isProjectClosed, isProjectQuotaBlocked } from './state.js'
import { renderAnalysisReport } from './cards/analysis-card.js'
import { renderApprovalGate } from './cards/approval-card.js'
import { renderClarificationForm } from './cards/clarification-card.js'
import { renderDeliverableBundle } from './cards/deliverable-card.js'
import { resolveCardContributors, sanitizeCardCopy } from './cards/helpers.js'
import { renderDesignComparisonCard, renderVaultProposal } from './cards/vault-card.js'

export {
  APPROVAL_STATUS_LABELS,
  DELEGATION_LEVEL_LABELS,
  resolveCardContributors,
  resolveDeliverablePlaceholderCount,
  resolveOpsApprovalSummary,
  sanitizeCardCopy,
} from './cards/helpers.js'

export function renderInteractiveCard({
  cardId,
  card,
  isResponded,
  actor = null,
  eventSeq = null,
  project,
  definition,
  events,
  credits,
  onRespondCard,
  onDevSimulatedCheckout,
  onEpayPayForCard,
  onOpenCredits,
  onUploadFile,
  onOpenFileInCanvas,
  onFocusOpsApproval,
}) {
  const isOpsCanvasPlugin = definition?.canvasPluginId === 'ops-canvas'
  const box = document.createElement('div')
  const sevClass = card.type === 'analysis_report' && card.severity ? ` severity-${card.severity}` : ''
  box.className = `studio-card card-type-${card.type}${sevClass}${isOpsCanvasPlugin ? ' is-ops-canvas-card' : ''}`
  box.dataset.cardId = cardId
  box.dataset.cardType = card.type
  box.dataset.billingEnabled = String(isBillingEnabled(definition))

  const header = document.createElement('div')
  header.className = 'studio-card-header'
  const title = document.createElement('h3')
  title.className = 'studio-card-title'
  const isOpsGateCard =
    isOpsCanvasPlugin && (card.type === 'approval_gate' || card.type === 'revision_quote')
  title.textContent = isOpsGateCard
    ? '拟变更提案摘要'
    : sanitizeCardCopy(card.title, { definition }) || '服务卡片'
  header.appendChild(title)

  if (isResponded && card.type !== 'analysis_report' && !(card.type === 'approval_gate' && isOpsCanvasPlugin)) {
    const doneNote = document.createElement('span')
    doneNote.className = 'studio-card-done-pill'
    doneNote.textContent = '已确认'
    header.appendChild(doneNote)
  }
  box.appendChild(header)

  const contributors = resolveCardContributors({
    card,
    actor,
    eventSeq,
    events,
    definition,
  })
  if (contributors.length > 0) {
    const details = document.createElement('details')
    details.className = 'card-contributors-details'
    const summary = document.createElement('summary')
    summary.className = 'card-contributors-summary'
    summary.textContent = `协作详情（${contributors.length} 位专才参与）`
    details.appendChild(summary)

    const contribRow = document.createElement('div')
    contribRow.className = 'card-contributors-row'
    const prefix = document.createElement('span')
    prefix.className = 'card-contributors-prefix'
    prefix.textContent = '协同产出：'
    contribRow.appendChild(prefix)
    for (const c of contributors) {
      const pill = document.createElement('span')
      pill.className = `card-contributor-pill tone-${c.tone || 'neutral'}`
      pill.textContent = c.label
      if (c.summary) pill.title = c.summary
      contribRow.appendChild(pill)
    }
    details.appendChild(contribRow)
    box.appendChild(details)
  }

  if (card.summary || card.description) {
    const p = document.createElement('p')
    p.className = 'studio-card-summary'
    p.textContent = sanitizeCardCopy(card.summary || card.description, { definition })
    box.appendChild(p)
  }

  const locked = Boolean(isResponded || isProjectClosed(project))
  const quotaBlocked = !locked && isProjectQuotaBlocked(project)

  if (card.type === 'analysis_report' || card.type === 'result_review') {
    renderAnalysisReport(box, card, definition)
  } else if (card.type === 'clarification_form') {
    renderClarificationForm(box, cardId, card, locked || quotaBlocked, {
      onRespondCard,
      onUploadFile,
      project,
      quotaBlocked,
    })
  } else if (card.type === 'approval_gate' || card.type === 'revision_quote') {
    renderApprovalGate(box, cardId, card, locked, {
      project,
      definition,
      events,
      credits,
      quotaBlocked,
      onRespondCard,
      onDevSimulatedCheckout,
      onEpayPayForCard,
      onOpenCredits,
      onFocusOpsApproval,
    })
  } else if (card.type === 'deliverable_bundle') {
    renderDeliverableBundle(box, cardId, card, locked, {
      eventSeq,
      project,
      definition,
      events,
      quotaBlocked,
      onRespondCard,
      onOpenCredits,
      onUploadFile,
      onOpenFileInCanvas,
    })
  } else if (card.type === 'design_comparison') {
    renderDesignComparisonCard(box, cardId, card, locked, {
      definition,
      onRespondCard,
    })
  } else if (card.type === 'vault_proposal') {
    renderVaultProposal(box, cardId, card, locked, { onRespondCard })
  } else {
    const pre = document.createElement('pre')
    pre.className = 'small muted'
    pre.textContent = JSON.stringify(card, null, 2)
    box.appendChild(pre)
  }

  return box
}
