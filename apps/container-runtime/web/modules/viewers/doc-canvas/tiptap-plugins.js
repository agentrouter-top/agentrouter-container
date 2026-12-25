// ProseMirror / Tiptap Plugin Extensions for Rich Document Canvas:
//   1. arPlaceholderHighlight: `[待替换：...]` / `[待确认：...]` clickable slot highlights
//   2. arAnnotationHighlight: persistent multi-mark annotation highlights & textblock-end pins
//   3. arCanvasActivityHighlight: live specialist revision linkage badges on section headings
//   4. arHeadingFocusPulse: native ProseMirror decoration pulse for TOC/anchor jumps

import {
  ANNOTATION_STATUS_LABELS,
  CANVAS_ACTIVITY_ACTION_LABELS,
  findAnnotationRangesInDoc,
  resolvePresetTone,
} from './annotation-index.js'
import { normalizeSearchPhrase } from './dom-toolbar-helpers.js'
import { isRealPlaceholderToken } from './markdown-helpers.js'

function defaultResolvePinPos(doc, to) {
  let pinPos = to
  try {
    const resolved = doc.resolve(Math.min(to, doc.content.size))
    for (let d = resolved.depth; d > 0; d -= 1) {
      if (resolved.node(d).isTextblock) {
        pinPos = resolved.end(d)
        break
      }
    }
  } catch {
    pinPos = to
  }
  return pinPos
}

function defaultFormatPinLabel(annotation) {
  const status = annotation.status || 'open'
  return status === 'resolved'
    ? '✓ 已解决'
    : annotation.presetLabel || annotation.presetId
}

export function createTiptapPluginExtensions({
  Extension,
  Plugin,
  PluginKey,
  Decoration,
  DecorationSet,
  presets,
  getInitialAnnotations,
  getInitialCanvasActivities,
  getStatusCardCtrl,
  onAnnotationClick,
  resolvePinPos = defaultResolvePinPos,
  formatPinLabel = defaultFormatPinLabel,
}) {
  const pluginExtensions = []
  let placeholderKey = null
  let annotationKey = null
  let canvasActivityKey = null
  let headingFocusKey = null

  if (!(Extension && Plugin && PluginKey && Decoration && DecorationSet)) {
    return { pluginExtensions, placeholderKey, annotationKey, canvasActivityKey, headingFocusKey }
  }

  // ProseMirror Plugin 1: `[待替换：...]` slot highlights
  placeholderKey = new PluginKey('arPlaceholderHighlight')
  const buildPlaceholderDecorations = (doc, selectedKey = null) => {
    const decos = []
    doc.descendants((node, pos) => {
      if (!node.isText || !node.text) return
      if (node.marks && node.marks.some((m) => m.type?.name === 'code')) return
      const re = /\[(?:待替换|待确认)[：:][^\]\n]{1,120}\]/g
      let match
      while ((match = re.exec(node.text)) !== null) {
        if (!isRealPlaceholderToken(match[0])) continue
        const from = pos + match.index
        const to = from + match[0].length
        const slotKey = `${from}:${to}`
        const isSelected = selectedKey === slotKey
        decos.push(
          Decoration.inline(from, to, {
            class: `doc-placeholder-pill${isSelected ? ' is-selected-slot' : ''}`,
            'data-placeholder-token': match[0],
            'data-slot-key': slotKey,
            title: '点击直接引用到左侧，让顾问帮你替换为真实信息',
            role: 'button',
            tabindex: '0',
          }),
        )
      }
    })
    return DecorationSet.create(doc, decos)
  }

  pluginExtensions.push(
    Extension.create({
      name: 'arPlaceholderHighlight',
      addProseMirrorPlugins() {
        return [
          new Plugin({
            key: placeholderKey,
            state: {
              init(_, { doc }) {
                return { selectedKey: null, deco: buildPlaceholderDecorations(doc, null) }
              },
              apply(tr, prev) {
                const meta = tr.getMeta(placeholderKey)
                const nextKey = meta && 'selectedKey' in meta ? meta.selectedKey : prev.selectedKey
                if (tr.docChanged || nextKey !== prev.selectedKey) {
                  return { selectedKey: nextKey, deco: buildPlaceholderDecorations(tr.doc, nextKey) }
                }
                return prev
              },
            },
            props: {
              decorations(state) {
                return this.getState(state)?.deco ?? DecorationSet.empty
              },
            },
          }),
        ]
      },
    }),
  )

  // ProseMirror Plugin 2: Persistent Multi-Mark Annotation Highlights & Clickable Marker Pins
  annotationKey = new PluginKey('arAnnotationHighlight')
  const buildAnnotationDecorations = (doc, list, focusState = null) => {
    const decos = []
    const activeList = (list || []).filter((a) => a.status !== 'dismissed')
    const matched = findAnnotationRangesInDoc(doc, activeList)

    for (const item of matched) {
      const { annotation, from, to } = item
      const tone = resolvePresetTone(annotation.presetId, presets)
      const isFocused = focusState?.annotationId === annotation.id
      const status = annotation.status || 'open'

      decos.push(
        Decoration.inline(from, to, {
          class: `annotation-highlight tone-${tone} status-${status}${isFocused ? ' is-anchor-focus' : ''}`,
          'data-annotation-id': annotation.id,
          'data-annotation-status': status,
          title: `${annotation.presetLabel}${annotation.comment ? `：${annotation.comment}` : ''}`,
        }),
      )

      const pinPos = resolvePinPos(doc, to)

      decos.push(
        Decoration.widget(
          pinPos,
          () => {
            const pin = document.createElement('button')
            pin.type = 'button'
            pin.className = `annotation-inline-pin tone-${tone} status-${status}${isFocused ? ' is-anchor-focus' : ''}`
            pin.dataset.annotationId = annotation.id
            pin.dataset.annotationStatus = status
            pin.title = `${annotation.presetLabel}（${ANNOTATION_STATUS_LABELS[status] || status}）· 点击查看或定位`

            const dot = document.createElement('span')
            dot.className = 'annotation-inline-pin-dot'
            dot.setAttribute('aria-hidden', 'true')
            const label = document.createElement('span')
            label.textContent = formatPinLabel(annotation)
            pin.append(dot, label)

            pin.addEventListener('click', (e) => {
              e.preventDefault()
              e.stopPropagation()
              getStatusCardCtrl?.()?.show(annotation, pin)
              if (typeof window !== 'undefined' && window.innerWidth >= 1024) {
                onAnnotationClick?.(annotation)
              }
            })
            return pin
          },
          { side: 1, key: `pin_${annotation.id}_${status}` },
        ),
      )
    }

    if (focusState?.range && !focusState.annotationId) {
      const { from, to } = focusState.range
      if (from >= 0 && to > from && to <= doc.content.size) {
        decos.push(
          Decoration.inline(from, to, {
            class: 'annotation-highlight tone-accent is-anchor-focus',
          }),
        )
      }
    }

    return DecorationSet.create(doc, decos)
  }

  pluginExtensions.push(
    Extension.create({
      name: 'arAnnotationHighlight',
      addProseMirrorPlugins() {
        return [
          new Plugin({
            key: annotationKey,
            state: {
              init(_, { doc }) {
                const initial = getInitialAnnotations?.() || []
                return {
                  annotations: initial,
                  focusState: null,
                  deco: buildAnnotationDecorations(doc, initial, null),
                }
              },
              apply(tr, prev) {
                const meta = tr.getMeta(annotationKey)
                const nextAnnotations =
                  meta && 'annotations' in meta ? meta.annotations : prev.annotations
                const nextFocus =
                  meta && 'focusState' in meta ? meta.focusState : prev.focusState
                if (
                  tr.docChanged ||
                  nextAnnotations !== prev.annotations ||
                  nextFocus !== prev.focusState
                ) {
                  return {
                    annotations: nextAnnotations,
                    focusState: nextFocus,
                    deco: buildAnnotationDecorations(tr.doc, nextAnnotations, nextFocus),
                  }
                }
                return prev
              },
            },
            props: {
              decorations(state) {
                return this.getState(state)?.deco ?? DecorationSet.empty
              },
            },
          }),
        ]
      },
    }),
  )

  // ProseMirror Plugin 3: Live Specialist Revision Linkage Badges on Matching Section Headings
  canvasActivityKey = new PluginKey('arCanvasActivityHighlight')
  const buildActivityDecorations = (doc, activities = []) => {
    const active = (Array.isArray(activities) ? activities : []).filter(
      (a) => a && a.action && a.action !== 'idle' && a.sectionTitle,
    )
    if (active.length === 0) return DecorationSet.empty
    const decos = []
    doc.descendants((node, pos) => {
      if (node.type?.name !== 'heading') return
      const headingNorm = normalizeSearchPhrase(node.textContent).toLowerCase()
      if (!headingNorm) return
      const matching = active.filter((act) => {
        const needle = normalizeSearchPhrase(act.sectionTitle).toLowerCase()
        return needle && (headingNorm === needle || headingNorm.includes(needle) || needle.includes(headingNorm))
      })
      if (matching.length === 0) return
      decos.push(
        Decoration.node(pos, pos + node.nodeSize, {
          class: 'has-live-agent-activity',
        }),
      )
      const endPos = pos + node.nodeSize - 1
      for (const act of matching) {
        decos.push(
          Decoration.widget(
            endPos,
            () => {
              const badge = document.createElement('span')
              badge.className = `canvas-heading-agent-badge tone-${act.tone || 'neutral'} action-${act.action}`
              badge.dataset.agentRole = act.agentRole || ''
              badge.setAttribute('contenteditable', 'false')
              const actionLbl = CANVAS_ACTIVITY_ACTION_LABELS[act.action] || '协同中'
              badge.textContent = `${act.agentLabel || act.agentRole} · ${actionLbl}`
              return badge
            },
            { side: 1, key: `act_${act.agentRole}_${pos}_${act.action}` },
          ),
        )
      }
    })
    return DecorationSet.create(doc, decos)
  }

  pluginExtensions.push(
    Extension.create({
      name: 'arCanvasActivityHighlight',
      addProseMirrorPlugins() {
        return [
          new Plugin({
            key: canvasActivityKey,
            state: {
              init(_, { doc }) {
                const initial = getInitialCanvasActivities?.() || []
                return {
                  activities: initial,
                  deco: buildActivityDecorations(doc, initial),
                }
              },
              apply(tr, prev) {
                const meta = tr.getMeta(canvasActivityKey)
                const nextActivities =
                  meta && 'activities' in meta ? meta.activities : prev.activities
                if (tr.docChanged || nextActivities !== prev.activities) {
                  return {
                    activities: nextActivities,
                    deco: buildActivityDecorations(tr.doc, nextActivities),
                  }
                }
                return prev
              },
            },
            props: {
              decorations(state) {
                return this.getState(state)?.deco ?? DecorationSet.empty
              },
            },
          }),
        ]
      },
    }),
  )

  // ProseMirror Plugin 4: Native Heading Focus Pulse (zero direct DOM mutation on ProseMirror nodes)
  headingFocusKey = new PluginKey('arHeadingFocusPulse')
  const buildHeadingFocusDecos = (doc, focusHeadingIdx) => {
    if (typeof focusHeadingIdx !== 'number' || focusHeadingIdx < 0) return DecorationSet.empty
    let seen = 0
    let targetPos = -1
    let targetSize = 0
    doc.descendants((node, pos) => {
      if (targetPos >= 0) return false
      if (node.type?.name === 'heading' && (node.attrs?.level || 2) <= 3) {
        if (seen === focusHeadingIdx) {
          targetPos = pos
          targetSize = node.nodeSize
          return false
        }
        seen += 1
      }
      return true
    })
    if (targetPos < 0 || targetSize <= 0) return DecorationSet.empty
    return DecorationSet.create(doc, [
      Decoration.node(targetPos, targetPos + targetSize, { class: 'is-anchor-focus' }),
    ])
  }

  pluginExtensions.push(
    Extension.create({
      name: 'arHeadingFocusPulse',
      addProseMirrorPlugins() {
        return [
          new Plugin({
            key: headingFocusKey,
            state: {
              init() {
                return { focusHeadingIdx: -1, deco: DecorationSet.empty }
              },
              apply(tr, prev) {
                const meta = tr.getMeta(headingFocusKey)
                const nextIdx =
                  meta && 'focusHeadingIdx' in meta ? meta.focusHeadingIdx : prev.focusHeadingIdx
                if (tr.docChanged || nextIdx !== prev.focusHeadingIdx) {
                  return {
                    focusHeadingIdx: nextIdx,
                    deco: buildHeadingFocusDecos(tr.doc, nextIdx),
                  }
                }
                return prev
              },
            },
            props: {
              decorations(state) {
                return this.getState(state)?.deco ?? DecorationSet.empty
              },
            },
          }),
        ]
      },
    }),
  )

  return { pluginExtensions, placeholderKey, annotationKey, canvasActivityKey, headingFocusKey }
}
