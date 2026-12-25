// Component #4: Q3 Real Persistent Message Queue (`art-swarm-hybrid.png`, `polish-14-message-queue.html`).
// Pure #FFFFFF, 2px dashed #ACA2D6 left stroke + muted `❯` + single-line preview
// + strictly 3 micro-icons: Paper-plane `立即`, Pencil `✎` (pull to C3), `×` (cancel).
// No numeric queue counter prefix and no upward-arrow edit icon.

import {
  createCloseSvg,
  createEl,
  createPaperPlaneSvg,
  createPencilSvg,
  getDocument,
} from './dom-svg.js'

export function createQ3Queue({
  mountEl,
  doc,
  onSendNow = null,
  onEdit = null,
  onDelete = null,
} = {}) {
  const d = getDocument(doc)
  if (!d || !mountEl) return null

  const slot = createEl(d, 'div', 'v5-q3-slot is-empty')
  slot.setAttribute('role', 'region')
  slot.setAttribute('aria-label', '待发送消息队列')
  mountEl.appendChild(slot)

  let currentItems = []
  let lastRenderSignature = null

  function render(items = [], { visible = true } = {}) {
    currentItems = Array.isArray(items) ? items.filter((it) => it && it.body) : []
    const signature =
      !visible || currentItems.length === 0
        ? '__empty__'
        : currentItems.map((it) => `${String(it.id)}\u0000${String(it.body)}`).join('\u0001')
    if (signature === lastRenderSignature) {
      return
    }
    lastRenderSignature = signature

    slot.replaceChildren()
    if (!visible || currentItems.length === 0) {
      slot.classList.add('is-empty')
      return
    }

    slot.classList.remove('is-empty')
    const wrap = createEl(d, 'div', 'v5-q3-wrap')

    for (const item of currentItems) {
      const row = createEl(d, 'div', 'v5-q3-row')
      row.dataset.queueId = String(item.id)

      const left = createEl(d, 'span', 'v5-q3-left')
      const mark = createEl(d, 'span', 'v5-q3-mark', '❯')
      mark.setAttribute('aria-hidden', 'true')
      const text = createEl(d, 'span', 'v5-q3-text', item.body)
      text.title = item.body
      left.append(mark, text)

      const right = createEl(d, 'span', 'v5-q3-right')

      // 1. Paper-plane `立即` (priority send / steer now)
      const sendNowBtn = createEl(d, 'button', 'v5-q3-send-now')
      sendNowBtn.type = 'button'
      sendNowBtn.dataset.q3Action = 'send-now'
      sendNowBtn.dataset.queueId = String(item.id)
      sendNowBtn.title = '立即优先发送'
      sendNowBtn.setAttribute('aria-label', '立即发送')
      sendNowBtn.append(createPaperPlaneSvg(d), createEl(d, 'span', '', '立即'))
      sendNowBtn.addEventListener('click', () => {
        onSendNow?.(item)
      })

      // 2. Pencil `✎` (pull back into C3 input for editing — ZERO ↑ icon!)
      const editBtn = createEl(d, 'button', 'v5-q3-ico')
      editBtn.type = 'button'
      editBtn.dataset.q3Action = 'edit'
      editBtn.dataset.queueId = String(item.id)
      editBtn.title = '退回输入框编辑'
      editBtn.setAttribute('aria-label', '编辑排队消息')
      editBtn.appendChild(createPencilSvg(d))
      editBtn.addEventListener('click', () => {
        onEdit?.(item)
      })

      // 3. Close `×` (cancel & remove from queue)
      const delBtn = createEl(d, 'button', 'v5-q3-ico is-del')
      delBtn.type = 'button'
      delBtn.dataset.q3Action = 'delete'
      delBtn.dataset.queueId = String(item.id)
      delBtn.title = '取消并移除'
      delBtn.setAttribute('aria-label', '取消排队消息')
      delBtn.appendChild(createCloseSvg(d))
      delBtn.addEventListener('click', () => {
        onDelete?.(item)
      })

      right.append(sendNowBtn, editBtn, delBtn)
      row.append(left, right)
      wrap.appendChild(row)
    }

    slot.appendChild(wrap)
  }

  return {
    el: slot,
    render,
    getCount: () => currentItems.length,
    destroy: () => {
      lastRenderSignature = null
      slot.replaceChildren()
    },
  }
}
