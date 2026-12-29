// Pure DOM Section Renderers for the Deliverable Version Diff Drawer.
// ZERO `.innerHTML` — uses strictly `createElement`, `createElementNS`, and `textContent`.
import {
  buildFocusedDiffRows,
  buildInlineWordDiffSegments,
  formatNumericDelta,
  tokenizeNumericHighlights,
} from './deliverable-diff-engine.js'

const SVG_NS = 'http://www.w3.org/2000/svg'

export function mk(doc, tag, props = null, children = []) {
  const node = doc.createElement(tag)
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v === null || v === undefined || v === false) continue
      if (k === 'className') node.className = String(v)
      else if (k === 'text') node.textContent = String(v)
      else if (k === 'dataset' && typeof v === 'object') {
        for (const [dk, dv] of Object.entries(v)) {
          if (dv !== null && dv !== undefined) node.dataset[dk] = String(dv)
        }
      } else if (k === 'on' && typeof v === 'object') {
        for (const [evt, fn] of Object.entries(v)) {
          if (typeof fn === 'function') node.addEventListener(evt, fn)
        }
      } else if (k === 'disabled' || k === 'selected') {
        node[k] = Boolean(v)
      } else if (k === 'value') {
        node.value = String(v)
      } else {
        node.setAttribute(k, String(v))
      }
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue
    node.appendChild(typeof child === 'string' ? doc.createTextNode(child) : child)
  }
  return node
}

export function makeDiffSvg(doc, pathD, size = 14) {
  const svg = doc.createElementNS(SVG_NS, 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('width', String(size))
  svg.setAttribute('height', String(size))
  svg.setAttribute('fill', 'none')
  svg.setAttribute('stroke', 'currentColor')
  svg.setAttribute('stroke-width', '1.7')
  svg.setAttribute('stroke-linecap', 'round')
  svg.setAttribute('stroke-linejoin', 'round')
  svg.setAttribute('aria-hidden', 'true')
  const p = doc.createElementNS(SVG_NS, 'path')
  p.setAttribute('d', pathD)
  svg.appendChild(p)
  return svg
}

export function appendTextWithNumericHighlights(doc, parent, text, toneClass = '') {
  const parts = tokenizeNumericHighlights(text)
  if (parts.length === 0) {
    parent.appendChild(doc.createTextNode(String(text || ' ')))
    return
  }
  for (const part of parts) {
    if (part.type === 'num') {
      parent.appendChild(mk(doc, 'span', {
        className: `v5-dd-num-tok${toneClass ? ` ${toneClass}` : ''}`,
        text: part.value,
      }))
    } else {
      parent.appendChild(doc.createTextNode(part.value))
    }
  }
}

export function renderNumericSpotlight(doc, numericChanges, onJumpLine) {
  if (!Array.isArray(numericChanges) || numericChanges.length === 0) return null
  const cards = numericChanges.map((item) => {
    const deltaText = formatNumericDelta(item)
    return mk(doc, 'button', {
      type: 'button',
      className: `v5-dd-num-card is-${item.direction || 'changed'}`,
      dataset: { testid: `diff-num-card-${item.id}`, targetLineIdx: String(item.diffLineIndex) },
      on: { click: () => onJumpLine?.(item.diffLineIndex) },
    }, [
      mk(doc, 'div', { className: 'v5-dd-num-card-top' }, [
        mk(doc, 'span', { className: 'v5-dd-num-label', text: item.contextLabel || '数值项' }),
        mk(doc, 'span', { className: 'v5-dd-num-sec', text: item.section || '正文' }),
      ]),
      mk(doc, 'div', { className: 'v5-dd-num-values' }, [
        mk(doc, 'del', { className: 'v5-dd-num-before', text: item.beforeRaw }),
        mk(doc, 'span', { className: 'v5-dd-num-arrow', text: '→' }),
        mk(doc, 'ins', { className: 'v5-dd-num-after', text: item.afterRaw }),
      ]),
      deltaText ? mk(doc, 'span', { className: `v5-dd-num-delta is-${item.direction || 'changed'}`, text: deltaText }) : null,
    ])
  })

  return mk(doc, 'section', { className: 'v5-dd-num-panel', dataset: { testid: 'diff-numeric-panel' } }, [
    mk(doc, 'div', { className: 'v5-dd-num-panel-head' }, [
      mk(doc, 'span', { className: 'v5-dd-num-panel-title', text: `关键数值与金额变动（${numericChanges.length} 处）` }),
      mk(doc, 'span', { className: 'v5-dd-num-panel-hint', text: '点击任意卡片定位到对应改动行' }),
    ]),
    mk(doc, 'div', { className: 'v5-dd-num-grid' }, cards),
  ])
}

export function renderSectionJumps(doc, sections, onJumpLine) {
  if (!Array.isArray(sections) || sections.length <= 1) return null
  return mk(doc, 'div', { className: 'v5-dd-sec-bar', role: 'navigation', 'aria-label': '受影响章节跳转' }, [
    mk(doc, 'span', { className: 'v5-dd-sec-bar-lbl', text: '受影响章节' }),
    ...sections.map((sec) => mk(doc, 'button', {
      type: 'button',
      className: 'v5-dd-sec-pill',
      on: { click: () => onJumpLine?.(sec.firstLineIndex) },
    }, [
      mk(doc, 'span', { text: sec.title }),
      mk(doc, 'span', { className: 'v5-dd-sec-pill-stat', text: `+${sec.added}/−${sec.removed}` }),
    ])),
  ])
}

export function renderDiffLinesSheet(doc, data, { viewMode, expandedRanges, onExpandRange }) {
  const rows = buildFocusedDiffRows(data.lines || [], { mode: viewMode, contextLines: 2, expandedRanges })
  if (rows.length === 0) {
    return mk(doc, 'div', { className: 'v5-dd-state-card' }, [
      mk(doc, 'p', { className: 'v5-dd-state-sub', text: '当前筛选条件下暂无改动行。' }),
    ])
  }

  const sheet = mk(doc, 'div', { className: 'v5-dd-sheet', dataset: { testid: 'diff-lines-sheet' } })
  let lastSection = ''

  for (const item of rows) {
    if (item.kind === 'collapsed') {
      sheet.appendChild(mk(doc, 'button', {
        type: 'button',
        className: 'v5-dd-collapse-row',
        dataset: { expandRange: item.rangeKey },
        text: `⋯ 展开 ${item.count} 行未改动上下文 ⋯`,
        on: { click: () => onExpandRange?.(item.rangeKey) },
      }))
      continue
    }
    if (item.section && item.section !== lastSection) {
      lastSection = item.section
      sheet.appendChild(mk(doc, 'div', { className: 'v5-dd-sec-divider', text: item.section }))
    }
    if (item.kind === 'pair') {
      const segs = buildInlineWordDiffSegments(item.delRow.text, item.addRow.text)
      const delTextEl = mk(doc, 'span', { className: 'v5-dd-text' })
      const addTextEl = mk(doc, 'span', { className: 'v5-dd-text' })
      for (const seg of segs) {
        if (seg.type === 'del') {
          const delSpan = mk(doc, 'del', { className: 'v5-dd-inline-del' })
          appendTextWithNumericHighlights(doc, delSpan, seg.text, 'is-del')
          delTextEl.appendChild(delSpan)
        } else if (seg.type === 'add') {
          const addSpan = mk(doc, 'ins', { className: 'v5-dd-inline-add' })
          appendTextWithNumericHighlights(doc, addSpan, seg.text, 'is-add')
          addTextEl.appendChild(addSpan)
        } else {
          delTextEl.appendChild(doc.createTextNode(seg.text))
          addTextEl.appendChild(doc.createTextNode(seg.text))
        }
      }
      sheet.appendChild(mk(doc, 'div', {
        className: `v5-dd-row is-del${item.hasNumericChange ? ' has-num' : ''}`,
        dataset: { diffLineIdx: String(item.delIndex) },
      }, [
        mk(doc, 'span', { className: 'v5-dd-ln', text: item.delRow.oldLine ? String(item.delRow.oldLine) : '' }),
        mk(doc, 'span', { className: 'v5-dd-sign', text: '−' }),
        delTextEl,
      ]))
      sheet.appendChild(mk(doc, 'div', {
        className: `v5-dd-row is-add${item.hasNumericChange ? ' has-num' : ''}`,
        dataset: { diffLineIdx: String(item.addIndex) },
      }, [
        mk(doc, 'span', { className: 'v5-dd-ln', text: item.addRow.newLine ? String(item.addRow.newLine) : '' }),
        mk(doc, 'span', { className: 'v5-dd-sign', text: '+' }),
        addTextEl,
      ]))
      continue
    }

    const r = item.row
    const kindCls = r.type === 'add' ? 'is-add' : r.type === 'del' ? 'is-del' : 'is-ctx'
    const lineNo = r.type === 'del' ? r.oldLine : r.newLine ?? r.oldLine
    const textEl = mk(doc, 'span', { className: 'v5-dd-text' })
    if (r.type === 'add' || r.type === 'del') {
      appendTextWithNumericHighlights(doc, textEl, r.text, r.type === 'add' ? 'is-add' : 'is-del')
    } else {
      textEl.textContent = r.text || ' '
    }
    sheet.appendChild(mk(doc, 'div', {
      className: `v5-dd-row ${kindCls}${item.hasNumericChange ? ' has-num' : ''}`,
      dataset: { diffLineIdx: String(item.index) },
    }, [
      mk(doc, 'span', { className: 'v5-dd-ln', text: lineNo ? String(lineNo) : '' }),
      mk(doc, 'span', { className: 'v5-dd-sign', text: r.type === 'add' ? '+' : r.type === 'del' ? '−' : ' ' }),
      textEl,
    ]))
  }
  return sheet
}

export function renderNonReadyStateCard(doc, data, onCompareEarliest) {
  const titleMap = {
    first_version: `当前为首发版本（${data.toVersion?.versionLabel || 'v1'}）`,
    unchanged: '两个版本内容完全一致',
    binary_unsupported: '当前文件暂不支持在线文本对比',
    too_large: '文档体积超出在线逐行对比上限',
  }
  const earliest =
    data.status === 'unchanged' && Array.isArray(data.versions) && data.versions.length >= 3
      ? data.versions[data.versions.length - 1]
      : null
  const extraBtn = earliest
    ? mk(doc, 'button', {
        type: 'button',
        className: 'v5-dd-secondary-btn',
        text: `与初版 ${earliest.versionLabel} 对比`,
        on: { click: () => onCompareEarliest?.(earliest.id, data.toVersion?.id || 'current') },
      })
    : null

  return mk(doc, 'div', { className: 'v5-dd-state-card', dataset: { testid: `diff-state-${data.status}` } }, [
    makeDiffSvg(doc, 'M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13', 24),
    mk(doc, 'p', { className: 'v5-dd-state-title', text: titleMap[data.status] || '暂无文本差异' }),
    mk(doc, 'p', { className: 'v5-dd-state-sub', text: data.message || '' }),
    extraBtn,
  ])
}
