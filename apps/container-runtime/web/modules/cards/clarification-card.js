// Renderer for `clarification_form` interactive cards.

import { localizeLabel } from './helpers.js'

export function renderClarificationForm(box, cardId, card, locked, { onRespondCard, onUploadFile, project }) {
  const form = document.createElement('form')
  form.className = 'stack-sm'

  for (const field of card.fields || []) {
    const wrap = document.createElement('label')
    wrap.className = 'field'
    const span = document.createElement('span')
    span.textContent = field.label + (field.required ? ' *' : '')
    wrap.appendChild(span)

    let input
    if (field.type === 'textarea') {
      input = document.createElement('textarea')
      input.rows = 3
    } else if (field.type === 'select' || field.type === 'multiselect') {
      input = document.createElement('select')
      if (field.type === 'multiselect') input.multiple = true
      if (field.type === 'select') {
        const opt = document.createElement('option')
        opt.value = ''
        opt.textContent = '请选择'
        input.appendChild(opt)
      }
      for (const o of field.options || []) {
        const opt = document.createElement('option')
        opt.value = o.value
        opt.textContent = o.label
        input.appendChild(opt)
      }
    } else if (field.type === 'boolean') {
      input = document.createElement('input')
      input.type = 'checkbox'
    } else if (field.type === 'file') {
      input = document.createElement('input')
      input.type = 'file'
      input.multiple = true
    } else {
      input = document.createElement('input')
      input.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
    }

    input.dataset.cardFieldId = field.id
    input.dataset.cardFieldType = field.type
    if (field.placeholder && 'placeholder' in input) input.placeholder = field.placeholder
    if (field.required && field.type !== 'boolean') input.required = true
    if (locked) input.disabled = true

    wrap.appendChild(input)
    if (field.helpText) {
      const h = document.createElement('span')
      h.className = 'muted small'
      h.textContent = field.helpText
      wrap.appendChild(h)
    }
    form.appendChild(wrap)
  }

  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  if (!locked) {
    const btn = document.createElement('button')
    btn.type = 'submit'
    btn.className = 'btn btn-primary btn-touch full-width'
    btn.textContent = localizeLabel(card.submitLabel) || '提交补充信息'
    form.append(btn, errEl)

    form.addEventListener('submit', async (e) => {
      e.preventDefault()
      btn.disabled = true
      errEl.classList.add('hidden')
      try {
        const values = {}
        const attachmentFileIds = []
        for (const input of form.querySelectorAll('[data-card-field-id]')) {
          const id = input.dataset.cardFieldId
          const type = input.dataset.cardFieldType
          if (type === 'file') {
            const picked = Array.from(input.files || [])
            const uploadedIds = []
            for (const f of picked) {
              const up = await onUploadFile(project.id, f, `clarification/${id}`)
              uploadedIds.push(up.file.id)
              attachmentFileIds.push(up.file.id)
            }
            values[id] = uploadedIds
          } else if (type === 'boolean') {
            values[id] = input.checked
          } else if (type === 'multiselect') {
            values[id] = Array.from(input.selectedOptions).map((o) => o.value)
          } else if (type === 'number') {
            values[id] = input.value === '' ? null : Number(input.value)
          } else {
            values[id] = input.value
          }
        }
        await onRespondCard(cardId, {
          action: 'submit',
          values,
          attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        })
      } catch (err) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
        btn.disabled = false
      }
    })
  }

  box.appendChild(form)
}
