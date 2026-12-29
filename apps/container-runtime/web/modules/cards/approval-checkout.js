// Inline checkout payment sheet builder for `approval_gate` cards (Dev Simulated & Epay).

import { formatYuan } from '../state.js'

export function buildApprovalPaySheet({
  project,
  cardId,
  quoteCredits,
  balance,
  cpy,
  needsPayment,
  allowDevSim,
  epayEnabled,
  primaryBtn,
  errEl,
  onDevSimulatedCheckout,
  onEpayPayForCard,
}) {
  const paySheet = document.createElement('div')
  paySheet.className = 'checkout-sheet hidden'

  if (!needsPayment || (!allowDevSim && !epayEnabled)) {
    return paySheet
  }

  const sheetTitle = document.createElement('div')
  sheetTitle.className = 'checkout-sheet-title'
  sheetTitle.textContent = '确认订单与付款'

  const sheetMeta = document.createElement('div')
  sheetMeta.className = 'checkout-sheet-meta'
  sheetMeta.textContent = `应付金额 ${formatYuan(quoteCredits, cpy)}（当前余额 ${formatYuan(balance, cpy)}）`

  const methodRow = document.createElement('div')
  methodRow.className = 'checkout-methods'

  let selectedMethod = 'wxpay'
  const methods = [
    { id: 'wxpay', label: '微信支付' },
    { id: 'alipay', label: '支付宝' },
  ]
  const methodBtns = []
  for (const m of methods) {
    const mb = document.createElement('button')
    mb.type = 'button'
    mb.className = `method-pill${m.id === selectedMethod ? ' active' : ''}`
    mb.textContent = m.label
    mb.addEventListener('click', () => {
      selectedMethod = m.id
      for (const other of methodBtns) {
        other.classList.toggle('active', other === mb)
      }
    })
    methodBtns.push(mb)
    methodRow.appendChild(mb)
  }

  const confirmPayBtn = document.createElement('button')
  confirmPayBtn.type = 'button'
  confirmPayBtn.className = 'btn btn-primary btn-touch full-width'
  confirmPayBtn.textContent = allowDevSim
    ? `确认付款 ${formatYuan(quoteCredits, cpy)}（Dev 模拟支付）`
    : `前往支付 ${formatYuan(quoteCredits, cpy)}`

  confirmPayBtn.addEventListener('click', async () => {
    confirmPayBtn.disabled = true
    primaryBtn.disabled = true
    errEl.classList.add('hidden')
    try {
      if (allowDevSim) {
        await onDevSimulatedCheckout({
          projectId: project.id,
          cardId,
          paymentMethod: selectedMethod,
        })
      } else if (epayEnabled) {
        const shortfallCredits = Math.max(100, quoteCredits - balance)
        const amountYuan = Math.ceil(shortfallCredits / cpy)
        await onEpayPayForCard({
          projectId: project.id,
          cardId,
          amountYuan,
          paymentType: selectedMethod,
        })
      }
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      confirmPayBtn.disabled = false
      primaryBtn.disabled = false
    }
  })

  paySheet.append(sheetTitle, sheetMeta, methodRow, confirmPayBtn)
  return paySheet
}
