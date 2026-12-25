// Collapsible Interactive TOC Outline Controller for Rich Document Canvas.
// NEVER mutates ProseMirror-owned heading DOM attributes directly, and NEVER retains
// stale DOM node references across ProseMirror DOM reconciliation.

import {
  buildTocChapterGroups,
  getCleanHeadingText,
  makeToolbarBtn,
  matchInDocTocLabelToHeadingIndex,
  scrollViewportToElement,
} from './dom-toolbar-helpers.js'

export function createTocController({
  container,
  layout,
  viewport,
  editorHost,
  getEditor,
  getHeadingFocusKey,
  isDiffMode,
  onExitDiff,
  isSpaceSidebarVisible,
}) {
  const tocRail = document.createElement('aside')
  tocRail.className = 'doc-toc-rail'
  tocRail.setAttribute('aria-label', '章节目录')
  const tocHead = document.createElement('div')
  tocHead.className = 'doc-toc-head'
  const tocHeadTitle = document.createElement('div')
  tocHeadTitle.className = 'doc-toc-head-title'
  const tocHeadLabel = document.createElement('span')
  tocHeadLabel.textContent = '章节目录'
  tocHeadTitle.append(tocHeadLabel)

  const tocHeadActions = document.createElement('div')
  tocHeadActions.className = 'doc-toc-head-actions'
  const tocExpandBtn = document.createElement('button')
  tocExpandBtn.type = 'button'
  tocExpandBtn.className = 'doc-toc-expand-btn hidden'
  tocExpandBtn.setAttribute('aria-pressed', 'false')
  tocExpandBtn.textContent = '展开全部'
  tocExpandBtn.title = '展开全部子章节'

  const tocCloseBtn = document.createElement('button')
  tocCloseBtn.type = 'button'
  tocCloseBtn.className = 'doc-toc-close-btn'
  tocCloseBtn.setAttribute('aria-label', '收起章节目录')
  tocCloseBtn.title = '收起目录'
  tocCloseBtn.innerHTML =
    '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>'

  tocHeadActions.append(tocExpandBtn, tocCloseBtn)
  tocHead.append(tocHeadTitle, tocHeadActions)

  const tocList = document.createElement('nav')
  tocList.className = 'doc-toc-list'
  tocRail.append(tocHead, tocList)

  const tocScrim = document.createElement('div')
  tocScrim.className = 'doc-toc-scrim'
  tocScrim.setAttribute('aria-hidden', 'true')

  let headingEntries = []
  let tocGroupNodes = []
  let currentActiveTocIdx = 0
  let tocInitialized = false
  let tocExpandAll = false
  const manualExpandedGroups = new Set()
  const manualCollapsedGroups = new Set()
  let manualTocLockUntil = 0
  let pendingTocTargetTop = null
  let headingPulseTimer = null
  let tocOpen = false
  let tocBtn = null

  function pulseHeadingByIndex(idx, durationMs = 1800) {
    const headingFocusKey = getHeadingFocusKey?.()
    const editor = getEditor?.()
    if (!headingFocusKey || !editor?.view) return
    try {
      editor.view.dispatch(
        editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: -1 }),
      )
      editor.view.dispatch(
        editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: idx }),
      )
      if (headingPulseTimer) clearTimeout(headingPulseTimer)
      headingPulseTimer = setTimeout(() => {
        headingPulseTimer = null
        try {
          editor.view.dispatch(
            editor.view.state.tr.setMeta(headingFocusKey, { focusHeadingIdx: -1 }),
          )
        } catch {
          // ignore
        }
      }, durationMs)
    } catch {
      // ignore
    }
  }

  function getLiveHeadings() {
    return Array.from(editorHost.querySelectorAll('h1, h2, h3'))
  }

  function getLiveHeadingMetadata() {
    return getLiveHeadings().map((el, idx) => ({
      idx,
      el,
      level: Number(el.tagName.slice(1)) || 2,
      text: getCleanHeadingText(el) || `第 ${idx + 1} 节`,
      inTocBlock: Boolean(el.closest?.('.tender-toc-block')),
    }))
  }

  function findGroupIdxForHeading(headingIdx) {
    const entry = headingEntries.find((item) => item.idx === headingIdx)
    return entry ? entry.groupIdx : -1
  }

  function isGroupExpanded(groupNode, activeGroupIdx) {
    if (!groupNode || !groupNode.hasChildren) return false
    const gIdx = groupNode.groupIdx
    if (manualCollapsedGroups.has(gIdx)) return false
    if (tocExpandAll || manualExpandedGroups.has(gIdx)) return true
    return gIdx === activeGroupIdx
  }

  function syncTocExpansionState() {
    const activeGroupIdx = findGroupIdxForHeading(currentActiveTocIdx)
    let collapsibleCount = 0
    let expandedCount = 0

    for (const g of tocGroupNodes) {
      const hasActiveChild =
        g.hasChildren &&
        g.childIndices.includes(currentActiveTocIdx)
      if (!g.hasChildren) {
        g.groupEl.classList.remove('is-expanded', 'has-active-descendant')
        continue
      }
      collapsibleCount += 1
      const expanded = isGroupExpanded(g, activeGroupIdx)
      if (expanded) expandedCount += 1
      g.groupEl.classList.toggle('is-expanded', expanded)
      g.groupEl.classList.toggle('has-active-descendant', !expanded && hasActiveChild)
      if (g.chevronBtn) {
        g.chevronBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false')
      }
    }

    if (collapsibleCount > 0) {
      const allOpen = tocExpandAll || expandedCount === collapsibleCount
      tocExpandBtn.classList.remove('hidden')
      tocExpandBtn.textContent = allOpen ? '收起子节' : '展开全部'
      tocExpandBtn.title = allOpen ? '仅保留当前章节展开' : '展开全部子章节'
      tocExpandBtn.setAttribute('aria-pressed', allOpen ? 'true' : 'false')
      tocExpandBtn.classList.toggle('is-expanded-all', allOpen)
    } else {
      tocExpandBtn.classList.add('hidden')
    }
  }

  tocExpandBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    const collapsibleCount = tocGroupNodes.filter((g) => g.hasChildren).length
    const expandedCount = tocGroupNodes.filter(
      (g) => g.hasChildren && g.groupEl.classList.contains('is-expanded'),
    ).length
    const nextAll = !(tocExpandAll || (collapsibleCount > 0 && expandedCount === collapsibleCount))
    tocExpandAll = nextAll
    manualExpandedGroups.clear()
    manualCollapsedGroups.clear()
    syncTocExpansionState()
  })

  function setActiveTocIdx(activeIdx, { scrollRail = false, revealActiveGroup = true } = {}) {
    const prevGroupIdx = findGroupIdxForHeading(currentActiveTocIdx)
    currentActiveTocIdx = activeIdx
    const nextGroupIdx = findGroupIdxForHeading(activeIdx)
    if (revealActiveGroup && nextGroupIdx >= 0 && nextGroupIdx !== prevGroupIdx) {
      manualCollapsedGroups.delete(nextGroupIdx)
    }
    syncTocExpansionState()

    let activeBtn = null
    for (const entry of headingEntries) {
      const isAct = entry.idx === activeIdx
      entry.btn.classList.toggle('is-active', isAct)
      entry.btn.setAttribute('aria-current', isAct ? 'location' : 'false')
      if (entry.rowEl) {
        entry.rowEl.classList.toggle('is-active-row', isAct)
      }
      if (isAct) activeBtn = entry.btn
    }
    if (scrollRail && activeBtn && tocList && !tocRail.classList.contains('hidden')) {
      const listRect = tocList.getBoundingClientRect()
      const btnRect = activeBtn.getBoundingClientRect()
      if (
        btnRect.height > 0 &&
        (btnRect.top < listRect.top + 8 || btnRect.bottom > listRect.bottom - 8)
      ) {
        activeBtn.scrollIntoView({ behavior: 'auto', block: 'nearest' })
      }
    }
  }

  function syncTocVisibility() {
    const inDiff = Boolean(isDiffMode?.())
    tocRail.classList.toggle('hidden', !tocOpen || inDiff)
    if (tocBtn) {
      tocBtn.classList.toggle('is-active', tocOpen && !inDiff)
    }
    layout.classList.toggle('has-toc-open', tocOpen && !inDiff)
  }

  function jumpToHeadingIndex(targetIdx, fallbackText = '') {
    // Close mobile TOC overlay BEFORE measuring heading coordinates so layout never shifts mid-scroll
    if (typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
      tocOpen = false
      syncTocVisibility()
    }
    const liveHeadings = getLiveHeadings()
    let targetEl = liveHeadings[targetIdx] || null
    if (!targetEl && fallbackText) {
      const meta = getLiveHeadingMetadata()
      const matchedIdx = matchInDocTocLabelToHeadingIndex(fallbackText, meta)
      if (matchedIdx >= 0) {
        targetIdx = matchedIdx
        targetEl = liveHeadings[matchedIdx] || null
      }
    }
    if (!targetEl) return false
    const targetTop = scrollViewportToElement(viewport, targetEl, {
      offsetTop: 24,
      block: 'start',
      behavior: 'smooth',
    })
    pendingTocTargetTop = targetTop
    manualTocLockUntil = Date.now() + 2000
    const targetGroupIdx = findGroupIdxForHeading(targetIdx)
    if (targetGroupIdx >= 0) {
      manualCollapsedGroups.delete(targetGroupIdx)
    }
    setActiveTocIdx(targetIdx, { scrollRail: true, revealActiveGroup: true })
    pulseHeadingByIndex(targetIdx, 1800)
    return true
  }

  function makeTocButton(item, { isChapter = false, isDocTitle = false, groupIdx = 0 } = {}) {
    const btn = document.createElement('button')
    btn.type = 'button'
    const extraClasses = [
      isChapter ? 'is-chapter' : 'is-subitem',
      isDocTitle ? 'is-doc-title' : '',
      item.idx === currentActiveTocIdx ? 'is-active' : '',
    ]
      .filter(Boolean)
      .join(' ')
    btn.className = `doc-toc-item level-${item.level}${extraClasses ? ` ${extraClasses}` : ''}`
    btn.dataset.headingIdx = String(item.idx)
    btn.setAttribute('aria-current', item.idx === currentActiveTocIdx ? 'location' : 'false')
    const label = document.createElement('span')
    label.className = 'doc-toc-label'
    label.textContent = item.text
    btn.title = item.text
    btn.appendChild(label)
    btn.addEventListener('click', (e) => {
      e.preventDefault()
      e.stopPropagation()
      jumpToHeadingIndex(item.idx, item.text)
    })
    return { btn, groupIdx }
  }

  function rebuildToc() {
    tocList.replaceChildren()
    const meta = getLiveHeadingMetadata()
    const clampedActive = meta.length > 0 ? Math.min(currentActiveTocIdx, meta.length - 1) : 0
    currentActiveTocIdx = clampedActive

    const { groups, hasCollapsibleGroups } = buildTocChapterGroups(meta)
    if (!tocInitialized) {
      tocExpandAll = !hasCollapsibleGroups || meta.length <= 16
      tocInitialized = true
    }

    tocRail.classList.toggle('has-collapsible-groups', hasCollapsibleGroups)

    headingEntries = []
    tocGroupNodes = []

    for (const group of groups) {
      const groupEl = document.createElement('div')
      groupEl.className = `doc-toc-group${group.children.length > 0 ? ' has-children' : ''}${group.isDocTitle ? ' is-doc-title-group' : ''}`
      groupEl.dataset.groupIdx = String(group.groupIdx)

      const rowEl = document.createElement('div')
      rowEl.className = `doc-toc-row is-chapter-row${group.root.idx === clampedActive ? ' is-active-row' : ''}`

      let chevronBtn = null
      if (hasCollapsibleGroups) {
        if (group.children.length > 0) {
          chevronBtn = document.createElement('button')
          chevronBtn.type = 'button'
          chevronBtn.className = 'doc-toc-chevron'
          chevronBtn.setAttribute('aria-label', `展开或收起 ${group.root.text}`)
          chevronBtn.setAttribute('aria-expanded', 'false')
          chevronBtn.innerHTML =
            '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M4.25 2.75L7.75 6L4.25 9.25" fill="none" stroke="currentColor" stroke-width="1.45" stroke-linecap="round" stroke-linejoin="round"/></svg>'
          chevronBtn.addEventListener('click', (e) => {
            e.preventDefault()
            e.stopPropagation()
            const currentlyExpanded = groupEl.classList.contains('is-expanded')
            if (currentlyExpanded) {
              manualExpandedGroups.delete(group.groupIdx)
              manualCollapsedGroups.add(group.groupIdx)
            } else {
              manualCollapsedGroups.delete(group.groupIdx)
              manualExpandedGroups.add(group.groupIdx)
            }
            syncTocExpansionState()
          })
          rowEl.appendChild(chevronBtn)
        } else {
          const spacer = document.createElement('span')
          spacer.className = 'doc-toc-chevron-spacer'
          spacer.setAttribute('aria-hidden', 'true')
          rowEl.appendChild(spacer)
        }
      }

      const rootMade = makeTocButton(group.root, {
        isChapter: true,
        isDocTitle: group.isDocTitle,
        groupIdx: group.groupIdx,
      })
      rowEl.appendChild(rootMade.btn)
      groupEl.appendChild(rowEl)
      headingEntries.push({
        idx: group.root.idx,
        text: group.root.text,
        btn: rootMade.btn,
        rowEl,
        groupIdx: group.groupIdx,
      })

      const childIndices = []
      if (group.children.length > 0) {
        const childrenEl = document.createElement('div')
        childrenEl.className = 'doc-toc-children'
        for (const child of group.children) {
          const childMade = makeTocButton(child, {
            isChapter: false,
            groupIdx: group.groupIdx,
          })
          childrenEl.appendChild(childMade.btn)
          childIndices.push(child.idx)
          headingEntries.push({
            idx: child.idx,
            text: child.text,
            btn: childMade.btn,
            rowEl: null,
            groupIdx: group.groupIdx,
          })
        }
        groupEl.appendChild(childrenEl)
      }

      tocGroupNodes.push({
        groupIdx: group.groupIdx,
        groupEl,
        chevronBtn,
        hasChildren: group.children.length > 0,
        childIndices,
      })
      tocList.appendChild(groupEl)
    }

    if (headingEntries.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'doc-toc-empty'
      empty.textContent = '本文档无多级标题'
      tocList.appendChild(empty)
    }

    syncTocExpansionState()
  }

  let rafScroll = 0
  const releaseTocLockOnUserScroll = () => {
    pendingTocTargetTop = null
    manualTocLockUntil = 0
  }
  const onViewportScroll = () => {
    if (rafScroll || isDiffMode?.() || headingEntries.length === 0) return
    if (pendingTocTargetTop !== null) {
      if (Math.abs(viewport.scrollTop - pendingTocTargetTop) <= 8) {
        pendingTocTargetTop = null
        manualTocLockUntil = 0
        return
      }
      if (Date.now() < manualTocLockUntil) return
      pendingTocTargetTop = null
      manualTocLockUntil = 0
    } else if (Date.now() < manualTocLockUntil) {
      return
    }
    rafScroll = requestAnimationFrame(() => {
      rafScroll = 0
      if (pendingTocTargetTop !== null && Date.now() < manualTocLockUntil) return
      const liveHeadings = getLiveHeadings()
      if (liveHeadings.length === 0) return
      const vpTop = viewport.getBoundingClientRect().top
      let activeIdx = 0
      for (let i = 0; i < liveHeadings.length; i += 1) {
        const top = liveHeadings[i].getBoundingClientRect().top - vpTop
        if (top <= 44) {
          activeIdx = i
        } else {
          break
        }
      }
      setActiveTocIdx(activeIdx, { scrollRail: true })
    })
  }
  viewport.addEventListener('scroll', onViewportScroll, { passive: true })
  viewport.addEventListener('wheel', releaseTocLockOnUserScroll, { passive: true })
  viewport.addEventListener('touchstart', releaseTocLockOnUserScroll, { passive: true })

  // Dismiss mobile TOC overlay when tapping paper viewport or pressing Escape
  const onViewportPointerDown = () => {
    if (typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
      tocOpen = false
      syncTocVisibility()
    }
  }
  viewport.addEventListener('pointerdown', onViewportPointerDown)

  const onDocEscapeForToc = (e) => {
    if (e.key === 'Escape' && typeof window !== 'undefined' && window.innerWidth < 1024 && tocOpen) {
      e.preventDefault()
      e.stopPropagation()
      tocOpen = false
      syncTocVisibility()
    }
  }
  document.addEventListener('keydown', onDocEscapeForToc)

  tocCloseBtn.addEventListener('click', (e) => {
    e.preventDefault()
    e.stopPropagation()
    tocOpen = false
    syncTocVisibility()
  })

  function mountToolbarButton(actionsEl) {
    const spaceSidebarVisible = Boolean(isSpaceSidebarVisible?.())
    const wideDesktop = typeof window !== 'undefined' && window.innerWidth >= 1600
    tocOpen =
      headingEntries.length >= 2 &&
      typeof window !== 'undefined' &&
      window.innerWidth >= 1024 &&
      (!spaceSidebarVisible || wideDesktop) &&
      (container.clientWidth >= 560 || container.clientWidth === 0)

    tocBtn = makeToolbarBtn({
      id: 'btn-canvas-toc',
      label: '目录',
      iconPath: 'M4 5.5h12M4 10h9M4 14.5h11',
      title: '展开或收起章节目录',
      active: tocOpen,
    })
    tocBtn.addEventListener('click', () => {
      if (isDiffMode?.()) void onExitDiff?.()
      tocOpen = !tocOpen
      syncTocVisibility()
    })
    actionsEl.appendChild(tocBtn)
    return tocBtn
  }

  function destroy() {
    if (rafScroll) cancelAnimationFrame(rafScroll)
    if (headingPulseTimer) clearTimeout(headingPulseTimer)
    viewport.removeEventListener('scroll', onViewportScroll)
    viewport.removeEventListener('wheel', releaseTocLockOnUserScroll)
    viewport.removeEventListener('touchstart', releaseTocLockOnUserScroll)
    viewport.removeEventListener('pointerdown', onViewportPointerDown)
    document.removeEventListener('keydown', onDocEscapeForToc)
  }

  return {
    tocRail,
    tocScrim,
    getLiveHeadings,
    getLiveHeadingMetadata,
    rebuildToc,
    jumpToHeadingIndex,
    mountToolbarButton,
    syncTocVisibility,
    destroy,
  }
}
