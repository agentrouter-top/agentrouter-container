// Version Diff Surface renderer for Document Canvas Viewer.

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

function buildInlineWordDiffFragment(oldStr, newStr, diffWordsFn) {
  const parts = diffWordsFn(oldStr, newStr)
  const delFrag = document.createDocumentFragment()
  const addFrag = document.createDocumentFragment()

  for (const part of parts) {
    if (part.removed) {
      const mark = document.createElement('del')
      mark.className = 'diff-inline-del'
      mark.textContent = part.value
      delFrag.appendChild(mark)
    } else if (part.added) {
      const mark = document.createElement('ins')
      mark.className = 'diff-inline-add'
      mark.textContent = part.value
      addFrag.appendChild(mark)
    } else {
      delFrag.appendChild(document.createTextNode(part.value))
      addFrag.appendChild(document.createTextNode(part.value))
    }
  }
  return { delFrag, addFrag }
}

function appendFormattedDiffTokens(targetEl, text) {
  const tokenRe = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  tokenRe.lastIndex = 0
  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(text.slice(lastIndex, match.index)))
    }
    const tok = match[0]
    if (tok.startsWith('**') && tok.endsWith('**') && tok.length > 4) {
      const strong = document.createElement('strong')
      strong.textContent = tok.slice(2, -2)
      targetEl.appendChild(strong)
    } else if (tok.startsWith('`') && tok.endsWith('`') && tok.length > 2) {
      const code = document.createElement('code')
      code.textContent = tok.slice(1, -1)
      targetEl.appendChild(code)
    } else {
      targetEl.appendChild(document.createTextNode(tok))
    }
    lastIndex = match.index + tok.length
  }
  if (lastIndex < text.length) {
    targetEl.appendChild(document.createTextNode(text.slice(lastIndex)))
  }
}

function renderFormattedDiffLineContent(container, rawLine, isRemoved) {
  const headingMatch = rawLine.match(/^(#{1,6})\s+(.*)$/)
  const bulletMatch = !headingMatch ? rawLine.match(/^\s*[-*]\s+(.*)$/) : null
  const cleanText = headingMatch
    ? headingMatch[2]
    : bulletMatch
      ? `• ${bulletMatch[1]}`
      : rawLine

  if (isRemoved) {
    const del = document.createElement('del')
    appendFormattedDiffTokens(del, cleanText)
    container.appendChild(del)
    return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
  }

  appendFormattedDiffTokens(container, cleanText)
  return { isHeading: Boolean(headingMatch), headingLevel: headingMatch ? headingMatch[1].length : 0 }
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

  // Suppress blank-only leading/trailing diff noise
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
  headLeft.append(title, stats)

  const exitBtn = document.createElement('button')
  exitBtn.type = 'button'
  exitBtn.className = 'btn btn-ghost canvas-diff-back-btn'
  exitBtn.textContent = '退出对比'
  exitBtn.addEventListener('click', () => onExitDiff?.())

  header.append(headLeft, exitBtn)
  wrap.appendChild(header)

  const body = document.createElement('div')
  body.className = 'doc-diff-body'

  for (let i = 0; i < changes.length; i += 1) {
    const part = changes[i]
    const next = changes[i + 1]

    if (part.removed && next && next.added) {
      const oldLines = part.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      const newLines = next.value.replace(/\n$/, '').split('\n').filter((l) => l.trim().length > 0)
      const paired = oldLines.length === 1 && newLines.length === 1

      if (paired) {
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
      const fmt = renderFormattedDiffLineContent(content, line, Boolean(part.removed))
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
