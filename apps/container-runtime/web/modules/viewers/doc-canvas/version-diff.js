// Version Diff Surface renderer for Document Canvas Viewer.
// Pure DOM composition ONLY: ZERO `.innerHTML`, with inline numeric/amount highlight accents.

import {
  extractClientNumericChanges,
  formatNumericDelta,
  tokenizeNumericHighlights,
} from '../../workspace-canvas/deliverable-diff-engine.js'
import { normalizeMarkdownForDiff } from './markdown-helpers.js'

function defaultStripDiffBoilerplateComments(text) {
  return normalizeMarkdownForDiff(text)
    .replace(/<!--\s*(?:cover:start|cover:end|pagebreak)\s*-->/gi, '')
    .replace(/^[ \t]*---pagebreak---[ \t]*$/gim, '')
    .replace(/^\n+|\n+$/g, '')
    .replace(/\n{3,}/g, '\n\n')
}

function defaultCleanDiffRaw(str) {
  return str
    .replace(/^#{1,6}\s+/, '')
    .replace(/^\s*[-*]\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/`([^`\n]+)`/g, '$1')
}

function appendNumericAccentedText(targetEl, text, tone) {
  const tokens = tokenizeNumericHighlights(text)
  if (tokens.length === 0) {
    targetEl.appendChild(document.createTextNode(String(text || '')))
    return
  }
  for (const tok of tokens) {
    if (tok.type === 'num') {
      const span = document.createElement('span')
      span.className = `diff-num-accent is-${tone}`
      span.textContent = tok.value
      targetEl.appendChild(span)
    } else {
      targetEl.appendChild(document.createTextNode(tok.value))
    }
  }
}

function buildInlineWordDiffFragment(oldStr, newStr, diffWordsFn) {
  const parts = diffWordsFn(oldStr, newStr)
  const delFrag = document.createDocumentFragment()
  const addFrag = document.createDocumentFragment()

  for (const part of parts) {
    if (part.removed) {
      const mark = document.createElement('del')
      mark.className = 'diff-inline-del'
      appendNumericAccentedText(mark, part.value, 'del')
      delFrag.appendChild(mark)
    } else if (part.added) {
      const mark = document.createElement('ins')
      mark.className = 'diff-inline-add'
      appendNumericAccentedText(mark, part.value, 'add')
      addFrag.appendChild(mark)
    } else {
      delFrag.appendChild(document.createTextNode(part.value))
      addFrag.appendChild(document.createTextNode(part.value))
    }
  }
  return { delFrag, addFrag }
}

function appendFormattedDiffTokens(targetEl, text, numericTone = null) {
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  tokenRe.lastIndex = 0
  const writePlain = (parent, chunk) => {
    if (numericTone) appendNumericAccentedText(parent, chunk, numericTone)
    else parent.appendChild(document.createTextNode(chunk))
  }
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      writePlain(targetEl, text.slice(lastIndex, match.index))
    }
    const tok = match[0]
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      const strong = document.createElement('strong')
      writePlain(strong, tok.slice(2, -2))
      targetEl.appendChild(strong)
    } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      const code = document.createElement('code')
      code.textContent = tok.slice(1, -1)
      targetEl.appendChild(code)
    } else {
      writePlain(targetEl, tok)
    }
    lastIndex = match.index + tok.length
  }
  if (lastIndex < text.length) {
    writePlain(targetEl, text.slice(lastIndex))
  }
}

function renderFormattedDiffLineContent(container, rawLine, isRemoved, isAdded) {
  const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/)
  const bulletMatch = !headingMatch ? rawLine.match(/^\s*[-*]\s+(.*)$/) : null
  const cleanText = headingMatch
    ? headingMatch[2]
    : bulletMatch
      ? `• ${bulletMatch[1]}`
      : rawLine

  if (isRemoved) {
    const del = document.createElement('del')
    appendFormattedDiffTokens(del, cleanText, 'del')
    container.appendChild(del)
    return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
  }

  appendFormattedDiffTokens(container, cleanText, isAdded ? 'add' : null)
  return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
}

function buildNumericSummaryStrip(numericChanges) {
  if (!Array.isArray(numericChanges) || numericChanges.length === 0) return null
  const strip = document.createElement('div')
  strip.className = 'doc-diff-num-strip'
  strip.dataset.testid = 'doc-diff-numeric-strip'

  const label = document.createElement('div')
  label.className = 'doc-diff-num-strip-title'
  label.textContent = `关键数值与金额变动（${numericChanges.length} 处）`
  strip.appendChild(label)

  const list = document.createElement('div')
  list.className = 'doc-diff-num-strip-list'
  for (const item of numericChanges.slice(0, 12)) {
    const chip = document.createElement('span')
    chip.className = `doc-diff-num-chip is-${item.direction || 'changed'}`
    const nameEl = document.createElement('span')
    nameEl.className = 'doc-diff-num-chip-lbl'
    nameEl.textContent = item.contextLabel || '数值'
    const delEl = document.createElement('del')
    delEl.className = 'doc-diff-num-chip-del'
    delEl.textContent = item.beforeRaw
    const arrowEl = document.createElement('span')
    arrowEl.textContent = '→'
    const addEl = document.createElement('ins')
    addEl.className = 'doc-diff-num-chip-add'
    addEl.textContent = item.afterRaw
    chip.append(nameEl, delEl, arrowEl, addEl)
    const deltaStr = formatNumericDelta(item)
    if (deltaStr) {
      const dEl = document.createElement('span')
      dEl.className = 'doc-diff-num-chip-delta'
      dEl.textContent = deltaStr
      chip.appendChild(dEl)
    }
    list.appendChild(chip)
  }
  strip.appendChild(list)
  return strip
}

export function renderVersionDiffSurface({
  olderText,
  newerText,
  olderLabel,
  newerLabel,
  diffLines,
  diffWords,
  onExitDiff,
  stripDiffBoilerplateComments = defaultStripDiffBoilerplateComments,
  cleanDiffRaw = defaultCleanDiffRaw,
}) {
  const normOlderText = stripDiffBoilerplateComments(olderText)
  const normNewerText = stripDiffBoilerplateComments(newerText)
  const rawChanges = diffLines(normOlderText, normNewerText)

  const changes = rawChanges.filter((part, idx) => {
    if ((part.added || part.removed) && !part.value.trim()) {
      if (idx === 0 || idx === rawChanges.length - 1) return false
    }
    return true
  })

  let addedLines = 0
  let removedLines = 0
  for (const part of changes) {
    const lineCount = part.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0).length
    if (part.added) addedLines += lineCount
    else if (part.removed) removedLines += lineCount
  }

  const numericChanges = extractClientNumericChanges(changes)

  const wrap = document.createElement('div')
  wrap.className = 'doc-diff-sheet'

  const header = document.createElement('div')
  header.className = 'doc-diff-header'

  const headLeft = document.createElement('div')
  headLeft.className = 'doc-diff-title-wrap'
  const title = document.createElement('div')
  title.className = 'doc-diff-title'
  title.textContent = `版本改动对比 · ${olderLabel} → ${newerLabel}`
  const stats = document.createElement('div')
  stats.className = 'doc-diff-stats'
  const addBadge = document.createElement('span')
  addBadge.className = 'diff-stat-pill is-add'
  addBadge.textContent = `+${addedLines} 处新增`
  const delBadge = document.createElement('span')
  delBadge.className = 'diff-stat-pill is-del'
  delBadge.textContent = `-${removedLines} 处删改`
  stats.append(addBadge, delBadge)
  if (numericChanges.length > 0) {
    const numBadge = document.createElement('span')
    numBadge.className = 'diff-stat-pill is-num'
    numBadge.textContent = `${numericChanges.length} 处数值变动`
    stats.appendChild(numBadge)
  }
  headLeft.append(title, stats)

  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'btn btn-ghost canvas-diff-back-btn'
  exitBtn.textContent = '退出对比'
  exitBtn.addEventListener('click', () => onExitDiff?.())

  header.append(headLeft, exitBtn)
  wrap.appendChild(header)

  const numStrip = buildNumericSummaryStrip(numericChanges)
  if (numStrip) wrap.appendChild(numStrip)

  const body = document.createElement('div')
  body.className = 'doc-diff-body'

  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]
    const next = changes[i + 1]

    if (part.removed && next && next.added) {
      const oldLines = part.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      const newLines = next.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      if (oldLines.length === 1 && newLines.length === 1) {
        const isBullet = /^\s*[-*]\s+/.test(oldLines[0]) || /^\s*[-*]\s+/.test(newLines[0])
        const cleanOld = (isBullet ? '• ' : '') + cleanDiffRaw(oldLines[0])
        const cleanNew = (isBullet ? '• ' : '') + cleanDiffRaw(newLines[0])
        const { delFrag, addFrag } = buildInlineWordDiffFragment(cleanOld, cleanNew, diffWords)

        const delRow = document.createElement('div')
        delRow.className = 'diff-line is-removed'
        const delSign = document.createElement('span')
        delSign.className = 'diff-gutter'
        delSign.textContent = '−'
        const delContent = document.createElement('span')
        delContent.className = 'diff-text'
        delContent.appendChild(delFrag)
        delRow.append(delSign, delContent)

        const addRow = document.createElement('div')
        addRow.className = 'diff-line is-added'
        const addSign = document.createElement('span')
        addSign.className = 'diff-gutter'
        addSign.textContent = '+'
        const addContent = document.createElement('span')
        addContent.className = 'diff-text'
        addContent.appendChild(addFrag)
        addRow.append(addSign, addContent)

        body.append(delRow, addRow)
        i += 1
        continue
      }
    }

    const lines = part.value.replace(/\n$/, '').split('\n')
    for (const line of lines) {
      if (!line.trim()) {
        if (!part.added && !part.removed) {
          const spacer = document.createElement('div')
          spacer.className = 'diff-spacer'
          body.appendChild(spacer)
        }
        continue
      }
      const row = document.createElement('div')
      row.className = `diff-line${part.added ? ' is-added' : part.removed ? ' is-removed' : ' is-context'}`

      const gutter = document.createElement('span')
      gutter.className = 'diff-gutter'
      gutter.textContent = part.added ? '+' : part.removed ? '−' : '·'

      const content = document.createElement('span')
      content.className = 'diff-text'
      const fmt = renderFormattedDiffLineContent(content, line, Boolean(part.removed), Boolean(part.added))
      if (fmt.isHeading) {
        row.classList.add('is-heading', `heading-lv-${fmt.headingLevel}`)
      }

      row.append(gutter, content)
      body.appendChild(row)
    }
  }

  wrap.appendChild(body)
  return wrap
}
