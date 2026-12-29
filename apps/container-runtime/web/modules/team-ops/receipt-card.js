// L1 Ephemeral Inline Coordinator Status (`#coordinator-receipt-card.l1-inline-status`).

import { sanitizeCustomerText, sanitizeSpecialistLabel } from './sanitizer.js'

function buildL1StatusCopy(receipt) {
  const label = sanitizeSpecialistLabel(receipt.coordinatorLabel, '专属顾问')
  const activeCount = Array.isArray(receipt.activeSpecialists)
    ? receipt.activeSpecialists.length
    : Number(receipt.specialistCount || 0)

  switch (receipt.stage) {
    case 'replying':
      return `${label}正在整理回复…`
    case 'dispatching':
      return activeCount > 0 ? `正在协调 ${activeCount} 位专才处理…` : '正在为您协调处理…'
    case 'triaging':
      return `${label}正在查看需求…`
    case 'received':
    default:
      return `${label}正在查看…`
  }
}

export function renderCoordinatorReceiptCard({ receipt, onJumpToFile } = {}) {
  if (!receipt) return null
  const el = document.createElement('div')
  el.id = 'coordinator-receipt-card'
  el.className = 'coordinator-receipt-card l1-inline-status'
  el.setAttribute('role', 'status')
  el.setAttribute('aria-live', 'polite')
  el.dataset.stage = receipt.stage || 'received'
  if (receipt.startedAt) {
    el.dataset.startedAt = receipt.startedAt
  }

  const dot = document.createElement('span')
  dot.className = 'l1-status-dot crc-pulse-dot'
  dot.setAttribute('aria-hidden', 'true')

  const text = document.createElement('span')
  text.className = 'l1-status-text'
  const statusLine = buildL1StatusCopy(receipt)
  const cleanSummary = sanitizeCustomerText(receipt.summary || '')
  text.textContent =
    cleanSummary && cleanSummary !== statusLine && cleanSummary.length <= 40
      ? `${statusLine} · ${cleanSummary}`
      : statusLine

  el.append(dot, text)

  // Keep optional single inline target link only if a specialist has a clickable file
  const leadWithFile = Array.isArray(receipt.activeSpecialists)
    ? receipt.activeSpecialists.find((sp) => sp?.targetFileId)
    : null
  if (leadWithFile && typeof onJumpToFile === 'function') {
    const link = document.createElement('button')
    link.type = 'button'
    link.className = 'l1-status-jump'
    link.textContent = '查看文稿'
    link.addEventListener('click', () => onJumpToFile(leadWithFile.targetFileId, leadWithFile))
    el.appendChild(link)
  }

  return el
}
