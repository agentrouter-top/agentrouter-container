// Renderers for `design_comparison` (IGA) and `vault_proposal` interactive cards.

import {
  createInitialIgaState,
  normalizeDesignComparisonSpec,
  renderIgaComparisonCard,
} from '../../features/v5-stream/iga-comparison-card.js'
import { localizeLabel, sanitizeCardCopy } from './helpers.js'

export function renderDesignComparisonCard(box, cardId, card, locked, { definition = null, onRespondCard }) {
  const spec = normalizeDesignComparisonSpec(card, {
    source: 'card',
    cardId,
    status: locked ? 'responded' : 'open',
    sanitize: (raw) => sanitizeCardCopy(raw, { definition }),
  })
  if (!spec) return
  const cardState = createInitialIgaState(spec)
  const host = document.createElement('div')
  host.className = 'studio-card-iga-host'
  let renderedEl = null

  const rerender = () => {
    renderedEl = renderIgaComparisonCard({
      doc: document,
      existingEl: renderedEl,
      spec,
      cardState,
      isResponded: locked || cardState.settled,
      onSubmitSelection: async (selection) => {
        await onRespondCard?.(cardId, selection.cardPayload)
      },
      onRerender: rerender,
    })
    if (renderedEl && renderedEl.parentNode !== host) {
      host.replaceChildren(renderedEl)
    }
  }
  rerender()
  box.appendChild(host)
}

export function renderVaultProposal(box, cardId, card, locked, { onRespondCard }) {
  const list = document.createElement('div')
  list.className = 'stack-sm'

  const checkboxes = []
  for (const item of card.items || []) {
    const row = document.createElement('label')
    row.className = 'checkbox-card-row'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.checked = true
    cb.value = item.proposalItemId
    if (locked) cb.disabled = true
    checkboxes.push(cb)

    const body = document.createElement('div')
    body.className = 'checkbox-card-body'
    const title = document.createElement('div')
    title.className = 'checkbox-card-title'
    title.textContent = item.title
    body.appendChild(title)

    if (item.summary) {
      const s = document.createElement('div')
      s.className = 'muted small'
      s.textContent = item.summary
      body.appendChild(s)
    }

    row.append(cb, body)
    list.appendChild(row)
  }
  box.appendChild(list)

  if (locked) return

  const actions = document.createElement('div')
  actions.className = 'card-actions-row'
  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  const commitBtn = document.createElement('button')
  commitBtn.type = 'button'
  commitBtn.className = 'btn btn-primary btn-touch'
  commitBtn.textContent = localizeLabel(card.approveAllLabel) || '存入企业资料库'

  const dismissBtn = document.createElement('button')
  dismissBtn.type = 'button'
  dismissBtn.className = 'btn btn-secondary btn-touch'
  dismissBtn.textContent = localizeLabel(card.dismissLabel) || '暂不保存'

  commitBtn.addEventListener('click', async () => {
    const selected = checkboxes.filter((c) => c.checked).map((c) => c.value)
    if (selected.length === 0) {
      errEl.textContent = '请至少勾选一项，或点击“暂不保存”。'
      errEl.classList.remove('hidden')
      return
    }
    commitBtn.disabled = true
    dismissBtn.disabled = true
    errEl.classList.add('hidden')
    try {
      await onRespondCard(cardId, { action: 'commit_vault', approvedItemIds: selected })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      commitBtn.disabled = false
      dismissBtn.disabled = false
    }
  })

  dismissBtn.addEventListener('click', async () => {
    commitBtn.disabled = true
    dismissBtn.disabled = true
    try {
      await onRespondCard(cardId, { action: 'dismiss' })
    } catch (err) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
      commitBtn.disabled = false
      dismissBtn.disabled = false
    }
  })

  actions.append(commitBtn, dismissBtn)
  box.append(actions, errEl)
}
