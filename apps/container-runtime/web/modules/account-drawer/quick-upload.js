// Secondary modal: Returning-Customer Quick Upload form fields & selected-file summary.

import { formatBytes } from '../state.js'

export function renderQuickUploadView({
  definition,
  vaultProfiles,
  fieldsContainer,
  vaultContainer,
}) {
  if (fieldsContainer) {
    fieldsContainer.textContent = ''
    const nonFileFields = (definition?.intake?.fields || []).filter(
      (f) => f.type !== 'file_upload' && f.type !== 'file',
    )
    if (nonFileFields.length > 0) {
      const details = document.createElement('details')
      details.className = 'quick-optional-details'
      const summary = document.createElement('summary')
      summary.textContent = '补充项目信息（可选，不填也可直接上传）'
      details.appendChild(summary)

      const stack = document.createElement('div')
      stack.className = 'stack-sm'
      stack.style.marginTop = '12px'

      for (const field of nonFileFields) {
        const wrapper = document.createElement('label')
        wrapper.className = 'field'
        const labelSpan = document.createElement('span')
        labelSpan.textContent = field.label
        wrapper.appendChild(labelSpan)

        let inputEl
        if (field.type === 'textarea') {
          inputEl = document.createElement('textarea')
          inputEl.rows = 2
        } else if (field.type === 'select' || field.type === 'multiselect') {
          inputEl = document.createElement('select')
          if (field.type === 'multiselect') inputEl.multiple = true
          if (field.type === 'select') {
            const blank = document.createElement('option')
            blank.value = ''
            blank.textContent = '可选'
            inputEl.appendChild(blank)
          }
          for (const opt of field.options || []) {
            const o = document.createElement('option')
            o.value = opt.value
            o.textContent = opt.label
            inputEl.appendChild(o)
          }
        } else if (field.type === 'boolean') {
          inputEl = document.createElement('input')
          inputEl.type = 'checkbox'
        } else {
          inputEl = document.createElement('input')
          inputEl.type = field.type === 'number' ? 'number' : field.type === 'date' ? 'date' : 'text'
        }

        inputEl.dataset.quickFieldId = field.id
        inputEl.dataset.quickFieldType = field.type
        if (field.placeholder && 'placeholder' in inputEl) inputEl.placeholder = field.placeholder
        wrapper.appendChild(inputEl)
        stack.appendChild(wrapper)
      }
      details.appendChild(stack)
      fieldsContainer.appendChild(details)
    }
  }

  if (vaultContainer) {
    vaultContainer.textContent = ''
    const vaultMount = definition?.intake?.vaultMount
    if (vaultMount?.enabled) {
      vaultContainer.classList.remove('hidden')
      const lbl = document.createElement('span')
      lbl.textContent = vaultMount.label || '挂载企业资料库（可选）'
      const sel = document.createElement('select')
      sel.id = 'quick-vault-profile'

      const noneOpt = document.createElement('option')
      noneOpt.value = ''
      noneOpt.textContent = '暂不挂载'
      sel.appendChild(noneOpt)

      for (const prof of vaultProfiles || []) {
        const opt = document.createElement('option')
        opt.value = prof.id
        opt.textContent = prof.name
        sel.appendChild(opt)
      }
      vaultContainer.append(lbl, sel)
    } else {
      vaultContainer.classList.add('hidden')
    }
  }
}

export function describeSelectedFiles(files) {
  return Array.from(files || [])
    .map((f) => `${f.name} (${formatBytes(f.size)})`)
    .join('、')
}
