// Pure ProseMirror linear document indexing, multi-mark annotation range matching,
// and status/activity label metadata. Safe to import in Node/Vitest without a DOM.

import { DEFAULT_ANNOTATION_PRESETS } from '../../workspace-canvas.js'
import { normalizeSearchPhrase } from './dom-toolbar-helpers.js'

export const ANNOTATION_STATUS_LABELS = {
  open: '待处理',
  triaged: '已受理',
  in_progress: '修订中',
  resolved: '已解决',
  dismissed: '已忽略',
}

export const CANVAS_ACTIVITY_ACTION_LABELS = {
  reading: '查阅中',
  editing: '正在修订',
  reviewing: '质检复核中',
  diff_ready: '新版可对比',
  idle: '已就绪',
}

const BLOCK_BOUNDARY_NODES = new Set([
  'paragraph',
  'heading',
  'tableCell',
  'tableHeader',
  'listItem',
  'blockquote',
  'codeBlock',
])

export function extractLinearDocIndex(doc) {
  const entries = []
  let currentHeading = ''

  function walk(node, pos) {
    if (!node) return
    const typeName = node.type?.name || ''

    if (typeName === 'heading') {
      currentHeading = (node.textContent || '').replace(/\s+/g, ' ').trim()
    }

    if (node.isText && node.text) {
      for (let i = 0; i < node.text.length; i += 1) {
        entries.push({
          ch: node.text[i],
          pmPos: pos + i,
          sectionTitle: currentHeading,
        })
      }
      return
    }

    if (typeName === 'hardBreak') {
      entries.push({
        ch: ' ',
        pmPos: pos,
        sectionTitle: currentHeading,
      })
      return
    }

    let childPos = pos + (typeName === 'doc' ? 0 : 1)
    const count = node.childCount || 0
    for (let i = 0; i < count; i += 1) {
      const child = node.child(i)
      walk(child, childPos)
      childPos += child.nodeSize
    }

    if (BLOCK_BOUNDARY_NODES.has(typeName)) {
      const last = entries[entries.length - 1]
      if (last && last.pmPos !== -1) {
        entries.push({
          ch: ' ',
          pmPos: -1,
          sectionTitle: currentHeading,
        })
      }
    }
  }

  walk(doc, 0)

  const normChars = []
  const normIndices = []
  let prevWasSpace = true
  for (let i = 0; i < entries.length; i += 1) {
    const ch = entries[i].ch
    if (/\s/.test(ch)) {
      if (!prevWasSpace) {
        normChars.push(' ')
        normIndices.push(i)
        prevWasSpace = true
      }
    } else {
      normChars.push(ch)
      normIndices.push(i)
      prevWasSpace = false
    }
  }

  return {
    entries,
    normStr: normChars.join(''),
    normIndices,
  }
}

export function findAnnotationRangesInDoc(doc, annotations = []) {
  if (!doc || !Array.isArray(annotations) || annotations.length === 0) return []
  const { entries, normStr, normIndices } = extractLinearDocIndex(doc)
  if (!normStr) return []

  const results = []
  for (const annotation of annotations) {
    const locator = annotation?.anchor?.locator || annotation?.locator || null
    const exactRaw = locator?.exact ? normalizeSearchPhrase(locator.exact) : ''
    if (!exactRaw) continue

    // Support truncated `…` suffix when selection exceeded popover preview cap
    const exactCandidates = [exactRaw]
    if (exactRaw.endsWith('…')) {
      exactCandidates.push(exactRaw.slice(0, -1).trim())
    }

    let matchedNormStart = -1
    let matchedNormEnd = -1
    let bestScore = -1

    const targetSection = normalizeSearchPhrase(locator?.sectionTitle || '').toLowerCase()
    const prefixNorm = normalizeSearchPhrase(locator?.prefix || '')
    const suffixNorm = normalizeSearchPhrase(locator?.suffix || '')

    for (const candidate of exactCandidates) {
      if (!candidate) continue
      let searchFrom = 0
      while (searchFrom <= normStr.length - candidate.length) {
        const idx = normStr.indexOf(candidate, searchFrom)
        if (idx === -1) break
        searchFrom = idx + Math.max(1, candidate.length)

        let score = 1
        const startEntry = entries[normIndices[idx]]
        const sec = normalizeSearchPhrase(startEntry?.sectionTitle || '').toLowerCase()
        if (targetSection && sec) {
          if (sec === targetSection) score += 120
          else if (sec.includes(targetSection) || targetSection.includes(sec)) score += 70
        }

        if (prefixNorm) {
          const leftCtx = normStr.slice(Math.max(0, idx - prefixNorm.length - 12), idx).trimEnd()
          if (leftCtx.endsWith(prefixNorm)) score += 80
          else if (prefixNorm.length >= 4 && leftCtx.includes(prefixNorm.slice(-Math.min(12, prefixNorm.length)))) {
            score += 35
          }
        }

        if (suffixNorm) {
          const endIdx = idx + candidate.length
          const rightCtx = normStr.slice(endIdx, endIdx + suffixNorm.length + 12).trimStart()
          if (rightCtx.startsWith(suffixNorm)) score += 80
          else if (suffixNorm.length >= 4 && rightCtx.includes(suffixNorm.slice(0, Math.min(12, suffixNorm.length)))) {
            score += 35
          }
        }

        if (score > bestScore) {
          bestScore = score
          matchedNormStart = idx
          matchedNormEnd = idx + candidate.length
        }
      }
      if (matchedNormStart >= 0) break
    }

    if (matchedNormStart < 0) continue

    let from = -1
    let to = -1
    for (let k = matchedNormStart; k < matchedNormEnd; k += 1) {
      const entry = entries[normIndices[k]]
      if (entry && entry.pmPos >= 0) {
        if (from === -1) from = entry.pmPos
        to = entry.pmPos + 1
      }
    }

    if (from >= 0 && to > from) {
      const startEntry = entries[normIndices[matchedNormStart]]
      results.push({
        annotation,
        from,
        to,
        sectionTitle: startEntry?.sectionTitle || locator?.sectionTitle || '',
      })
    }
  }

  return results
}

export function renderCanvasActivityStrip(stripEl, activities = []) {
  if (!stripEl) return
  stripEl.textContent = ''
  const active = (Array.isArray(activities) ? activities : []).filter(
    (a) => a && a.action && a.action !== 'idle',
  )
  if (active.length === 0) {
    stripEl.classList.add('hidden')
    return
  }
  stripEl.classList.remove('hidden')
  for (const act of active) {
    const pill = document.createElement('span')
    pill.className = `canvas-activity-pill tone-${act.tone || 'neutral'} action-${act.action}`
    pill.dataset.agentRole = act.agentRole || ''

    const dot = document.createElement('span')
    dot.className = 'canvas-activity-dot'
    dot.setAttribute('aria-hidden', 'true')

    const text = document.createElement('span')
    const actionLabel = CANVAS_ACTIVITY_ACTION_LABELS[act.action] || '协同处理中'
    const targetPart = act.sectionTitle ? ` ${act.sectionTitle}` : ''
    text.textContent = `${act.agentLabel || act.agentRole || '专才'} ${actionLabel}${targetPart}`

    pill.append(dot, text)
    stripEl.appendChild(pill)
  }
}

export function resolvePresetTone(presetId, presets = DEFAULT_ANNOTATION_PRESETS) {
  const matched = presets.find((p) => p.id === presetId)
  return matched?.tone || 'accent'
}
