// Renderer for `analysis_report` and `result_review` interactive cards.

import { sanitizeCardCopy } from './helpers.js'

export function renderAnalysisReport(box, card, definition = null) {
  if (card.metrics?.length) {
    const grid = document.createElement('div')
    grid.className = 'card-metrics-grid'
    for (const m of card.metrics) {
      const cell = document.createElement('div')
      cell.className = 'card-metric-tile'
      const lbl = document.createElement('div')
      lbl.className = 'card-metric-label'
      lbl.textContent = m.label
      const val = document.createElement('div')
      val.className = 'card-metric-value'
      val.textContent = `${m.value}${m.unit ? ` ${m.unit}` : ''}`
      cell.append(lbl, val)
      grid.appendChild(cell)
    }
    box.appendChild(grid)
  }

  for (const sec of card.sections || []) {
    const div = document.createElement('div')
    div.className = 'studio-card-section'
    const h = document.createElement('h4')
    h.textContent = sanitizeCardCopy(sec.heading, { definition })
    div.appendChild(h)

    if (sec.body) {
      const p = document.createElement('p')
      p.textContent = sanitizeCardCopy(sec.body, { definition })
      div.appendChild(p)
    }
    if (sec.bullets?.length) {
      const ul = document.createElement('ul')
      ul.className = 'studio-list'
      for (const b of sec.bullets) {
        const li = document.createElement('li')
        li.textContent = sanitizeCardCopy(b, { definition })
        ul.appendChild(li)
      }
      div.appendChild(ul)
    }
    if (sec.items?.length) {
      const list = document.createElement('div')
      list.className = 'kv-card-list'
      for (const item of sec.items) {
        const row = document.createElement('div')
        row.className = `kv-card-item status-${item.status || 'neutral'}`
        const top = document.createElement('div')
        top.className = 'kv-card-top'
        const k = document.createElement('span')
        k.className = 'kv-card-key'
        k.textContent = item.key
        const v = document.createElement('span')
        v.className = 'kv-card-val'
        v.textContent = item.value
        top.append(k, v)
        row.appendChild(top)
        if (item.note) {
          const note = document.createElement('div')
          note.className = 'kv-card-note'
          note.textContent = item.note
          row.appendChild(note)
        }
        list.appendChild(row)
      }
      div.appendChild(list)
    }
    box.appendChild(div)
  }

  if (card.risks?.length) {
    const div = document.createElement('div')
    div.className = 'studio-card-section'
    const h = document.createElement('h4')
    h.textContent = '重点注意事项'
    div.appendChild(h)
    const list = document.createElement('div')
    list.className = 'risk-card-list'
    for (const r of card.risks) {
      const item = document.createElement('div')
      item.className = `risk-card risk-${r.level}`
      const t = document.createElement('div')
      t.className = 'risk-card-title'
      t.textContent = r.title
      const d = document.createElement('div')
      d.className = 'risk-card-detail'
      d.textContent = `${r.detail}${r.mitigation ? `（建议：${r.mitigation}）` : ''}`
      item.append(t, d)
      list.appendChild(item)
    }
    div.appendChild(list)
    box.appendChild(div)
  }

  if (card.nextStepHint) {
    const hint = document.createElement('p')
    hint.className = 'muted small'
    hint.style.marginTop = '10px'
    hint.textContent = sanitizeCardCopy(card.nextStepHint, { definition })
    box.appendChild(hint)
  }
}
