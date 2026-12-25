// XuZhang V5 Hybrid Swarm Board — Stateful Controller, Event Bus Bridge & Keyboard Shortcuts.
// Hydrates live from `state.swarmBoardState` (`xuzhang:v5-state-sync`) + fallback team-board model,
// dispatches `xuzhang:canvas-focus` on inline doc links, and strictly avoids XSS / fake demo data.

import { getPreviewFiles, getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import {
  buildFilterCycleList,
  deriveHybridSwarmModel,
  extractDocReferences,
  formatFullTimestamp,
  formatRelativeAgo,
  formatShortTime,
  sanitizeSwarmText,
  selectVisiblePosts,
  tokenizeSwarmText,
} from './model.js'
import { renderV5SwarmHybridBoard } from './renderer.js'

export {
  buildFilterCycleList,
  deriveHybridSwarmModel,
  extractDocReferences,
  formatFullTimestamp,
  formatRelativeAgo,
  formatShortTime,
  renderV5SwarmHybridBoard,
  sanitizeSwarmText,
  selectVisiblePosts,
  tokenizeSwarmText,
}

function isEditableTarget(target) {
  if (!target || typeof target !== 'object') return false
  const tag = String(target.tagName || '').toUpperCase()
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true
  if (target.isContentEditable) return true
  return false
}

function dispatchWindowEvent(name, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(name, { detail })
        : { type: name, detail }
    return window.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function createV5SwarmHybridBoard({
  mountEl = null,
  rootEl = null,
  getAppState = () => state,
  onJumpDoc = null,
  bindGlobalEvents = true,
} = {}) {
  let containerEl = mountEl
  let slotRootEl = rootEl
  let teamBoardModelFallback = null
  let follow = true
  let selectedSeq = null
  let filterMember = null
  let hideMessage = false
  let zoomed = false
  let freshSeq = null
  let lastSeenLatestSeq = 0
  let lastModel = deriveHybridSwarmModel()
  let lastRenderSummary = null
  let destroyed = false

  function resolveInputs() {
    const appState = typeof getAppState === 'function' ? getAppState() || state : state
    const project = getPreviewProject(appState) || appState?.activeProject || null
    const files = getPreviewFiles(appState)
    return {
      appState,
      projectId: getPreviewProjectId(appState) || appState?.activeProjectId || null,
      projectTitle: project?.title || '',
      projectFiles: Array.isArray(files) ? files : [],
    }
  }

  function recomputeModel() {
    const { appState, projectFiles, projectTitle } = resolveInputs()
    const nextModel = deriveHybridSwarmModel({
      swarmBoardState: appState?.swarmBoardState || null,
      backgroundTasks: appState?.backgroundTasks || [],
      teamBoardModel: teamBoardModelFallback,
      projectFiles,
      projectTitle,
    })

    // Detect freshly arrived post for subtle rowPop highlight and smooth live-follow
    if (nextModel.latestSeq > lastSeenLatestSeq) {
      if (lastSeenLatestSeq > 0) {
        freshSeq = nextModel.latestSeq
      }
      lastSeenLatestSeq = nextModel.latestSeq
      if (follow) {
        selectedSeq = nextModel.latestSeq
      }
    } else if (nextModel.isEmpty) {
      lastSeenLatestSeq = 0
      freshSeq = null
      selectedSeq = null
    }

    lastModel = nextModel
    return { model: nextModel, projectFiles }
  }

  function emitBoardChange() {
    dispatchWindowEvent('xuzhang:swarm-board-change', {
      swarmId: lastModel.swarmId,
      isEmpty: lastModel.isEmpty,
      active: lastModel.active,
      percent: lastModel.percent,
      postCount: lastModel.postCount,
      latestSeq: lastModel.latestSeq,
      selectedSeq,
      follow,
      filterMember,
      zoomed,
      hideMessage,
    })
  }

  function handleDocJump(jump) {
    if (!jump || typeof jump !== 'object') return
    const { projectId } = resolveInputs()
    const detail = {
      focusId: `foc_swarm_${Date.now()}`,
      projectId,
      view: jump.view || 'doc',
      fileId: jump.fileId || null,
      path: jump.path || null,
      basename: jump.basename || null,
      section: jump.section || null,
      page: jump.page || null,
      highlight: jump.highlight || null,
      source: 'v5-swarm',
      issuedAt: new Date().toISOString(),
    }
    if (typeof onJumpDoc === 'function') {
      onJumpDoc(detail)
    }
    dispatchWindowEvent('xuzhang:canvas-focus', detail)
  }

  function render() {
    if (destroyed) return lastModel
    const { model, projectFiles } = recomputeModel()
    if (containerEl) {
      const activeEl =
        typeof document !== 'undefined' && document ? document.activeElement || null : null
      const hadFocusInside = Boolean(
        activeEl && typeof containerEl.contains === 'function' && containerEl.contains(activeEl),
      )
      lastRenderSummary = renderV5SwarmHybridBoard(containerEl, model, {
        follow,
        selectedSeq,
        filterMember,
        hideMessage,
        zoomed,
        freshSeq,
        projectFiles,
        onToggleFollow: () => toggleFollow(),
        onSelectSeq: (seq) => selectSeq(seq),
        onToggleFilterMember: (name) => toggleFilterMember(name),
        onClearFilter: () => setFilterMember(null),
        onCycleFilter: () => cycleFilter(),
        onToggleZoom: () => toggleZoom(),
        onToggleMessage: () => toggleMessage(),
        onJumpDoc: (jump) => handleDocJump(jump),
      })
      if (lastRenderSummary && lastRenderSummary.selectedSeq !== null) {
        selectedSeq = lastRenderSummary.selectedSeq
      }
      if (hadFocusInside && typeof containerEl.querySelector === 'function') {
        const boardEl = containerEl.querySelector('[data-v5-swarm-board="true"]')
        boardEl?.focus?.({ preventScroll: true })
      }
    }
    emitBoardChange()
    return model
  }

  function setFollow(nextFollow) {
    follow = Boolean(nextFollow)
    freshSeq = null
    if (follow && lastModel.latestSeq > 0) {
      selectedSeq = lastModel.latestSeq
    }
    return render()
  }

  function toggleFollow() {
    return setFollow(!follow)
  }

  function selectSeq(seq) {
    const num = Number(seq)
    if (!Number.isFinite(num)) return lastModel
    selectedSeq = num
    freshSeq = null
    const view = selectVisiblePosts(lastModel, {
      filterMember,
      selectedSeq: num,
      follow: false,
      zoomed,
    })
    const latestVisibleSeq = view.list.length > 0 ? view.list[view.list.length - 1].seq : null
    follow = latestVisibleSeq !== null && num === latestVisibleSeq
    return render()
  }

  function setFilterMember(memberName) {
    const next = memberName ? String(memberName).trim() : null
    filterMember = next || null
    freshSeq = null
    return render()
  }

  function toggleFilterMember(memberName) {
    if (!memberName) return setFilterMember(null)
    const same =
      filterMember && String(filterMember).toLowerCase() === String(memberName).toLowerCase()
    return setFilterMember(same ? null : memberName)
  }

  function cycleFilter() {
    const cycle = buildFilterCycleList(lastModel)
    if (cycle.length <= 1) return lastModel
    const idx = cycle.findIndex((item) =>
      item === null
        ? filterMember === null
        : filterMember !== null && item.toLowerCase() === filterMember.toLowerCase(),
    )
    const next = cycle[(idx + 1) % cycle.length]
    return setFilterMember(next)
  }

  function toggleZoom() {
    zoomed = !zoomed
    freshSeq = null
    return render()
  }

  function toggleMessage() {
    hideMessage = !hideMessage
    freshSeq = null
    return render()
  }

  function stepSelection(delta) {
    if (lastModel.isEmpty) return lastModel
    const view = selectVisiblePosts(lastModel, {
      filterMember,
      selectedSeq,
      follow: false,
      zoomed,
    })
    if (view.list.length === 0) return lastModel
    const curIdx = view.selectedIndex >= 0 ? view.selectedIndex : view.list.length - 1
    const nextIdx = Math.max(0, Math.min(view.list.length - 1, curIdx + delta))
    const target = view.list[nextIdx]
    if (!target) return lastModel
    return selectSeq(target.seq)
  }

  function isBoardKeyboardActive(evt) {
    if (destroyed || lastModel.isEmpty || !containerEl) return false
    if (isEditableTarget(evt?.target)) return false
    if (evt?.ctrlKey || evt?.metaKey || evt?.altKey) return false
    if (slotRootEl?.classList?.contains('hidden')) return false
    if (containerEl.classList?.contains('hidden')) return false
    if (typeof containerEl.contains === 'function' && evt?.target && containerEl.contains(evt.target)) {
      return true
    }
    const { appState } = resolveInputs()
    return appState?.activeLeftTab === 'swarm' && appState?.activeSpace === 'repo'
  }

  function handleKeyDown(evt) {
    if (!evt || !isBoardKeyboardActive(evt)) return false
    const key = String(evt.key || '')
    const lower = key.toLowerCase()

    if (lower === 'p') {
      evt.preventDefault?.()
      cycleFilter()
      return true
    }
    if (lower === 'f') {
      evt.preventDefault?.()
      toggleFollow()
      return true
    }
    if (lower === 'z') {
      evt.preventDefault?.()
      toggleZoom()
      return true
    }
    if (key === 'Enter') {
      // Allow focused inner action buttons (doc jump, follow, roster filter, clear) to execute natively
      const targetTag = String(evt.target?.tagName || '').toUpperCase()
      if (targetTag === 'BUTTON' && !evt.target?.dataset?.v5SwarmSeq) {
        return false
      }
      evt.preventDefault?.()
      toggleMessage()
      return true
    }
    if (key === 'ArrowUp' || lower === 'k') {
      evt.preventDefault?.()
      stepSelection(-1)
      return true
    }
    if (key === 'ArrowDown' || lower === 'j') {
      evt.preventDefault?.()
      stepSelection(1)
      return true
    }
    if (key === 'Escape') {
      if (filterMember) {
        evt.preventDefault?.()
        setFilterMember(null)
        return true
      }
      if (zoomed) {
        evt.preventDefault?.()
        toggleZoom()
        return true
      }
    }
    return false
  }

  function handleV5StateSync() {
    render()
  }

  function handleCanvasFocus(evt) {
    const detail = evt?.detail
    if (!detail || detail.view !== 'swarm') return
    if (slotRootEl) slotRootEl.classList?.remove('hidden')
    render()
  }

  function handlePreviewSpaceChange() {
    render()
  }

  if (bindGlobalEvents && typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('xuzhang:v5-state-sync', handleV5StateSync)
    window.addEventListener('xuzhang:canvas-focus', handleCanvasFocus)
    window.addEventListener('xuzhang:preview-space-change', handlePreviewSpaceChange)
    window.addEventListener('keydown', handleKeyDown)
  }

  function mount(nextMountEl, nextRootEl = slotRootEl) {
    containerEl = nextMountEl || containerEl
    slotRootEl = nextRootEl || slotRootEl
    return render()
  }

  function sync({ teamBoardModel, swarmBoardState } = {}) {
    if (teamBoardModel !== undefined) {
      teamBoardModelFallback = teamBoardModel
    }
    if (swarmBoardState !== undefined) {
      const appState = typeof getAppState === 'function' ? getAppState() : null
      if (appState) {
        appState.swarmBoardState = swarmBoardState
      }
    }
    return render()
  }

  function reset() {
    teamBoardModelFallback = null
    follow = true
    selectedSeq = null
    filterMember = null
    hideMessage = false
    zoomed = false
    freshSeq = null
    lastSeenLatestSeq = 0
    return render()
  }

  function destroy() {
    destroyed = true
    if (bindGlobalEvents && typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('xuzhang:v5-state-sync', handleV5StateSync)
      window.removeEventListener('xuzhang:canvas-focus', handleCanvasFocus)
      window.removeEventListener('xuzhang:preview-space-change', handlePreviewSpaceChange)
      window.removeEventListener('keydown', handleKeyDown)
    }
    containerEl?.replaceChildren?.()
  }

  return {
    mount,
    render,
    sync,
    reset,
    destroy,
    handleKeyDown,
    setFollow,
    toggleFollow,
    selectSeq,
    setFilterMember,
    toggleFilterMember,
    cycleFilter,
    toggleZoom,
    toggleMessage,
    stepSelection,
    getModel: () => lastModel,
    getState: () => ({
      follow,
      selectedSeq,
      filterMember,
      hideMessage,
      zoomed,
      freshSeq,
      isEmpty: lastModel.isEmpty,
    }),
  }
}

let singletonInstance = null

export function mountV5SwarmHybridBoard(opts = {}) {
  if (singletonInstance && !opts.forceNew) {
    if (opts.mountEl) singletonInstance.mount(opts.mountEl, opts.rootEl)
    return singletonInstance
  }
  const hasDom = typeof document !== 'undefined' && typeof document.getElementById === 'function'
  const mountEl = opts.mountEl || (hasDom ? document.getElementById('v5-swarm-board-mount') : null)
  const rootEl = opts.rootEl || (hasDom ? document.getElementById('v5-swarm-root') : null)
  const inst = createV5SwarmHybridBoard({
    mountEl,
    rootEl,
    getAppState: opts.getAppState || (() => state),
    onJumpDoc: opts.onJumpDoc || null,
    bindGlobalEvents: opts.bindGlobalEvents !== false,
  })
  if (mountEl) {
    inst.render()
  }
  if (!opts.forceNew) {
    singletonInstance = inst
    if (typeof window !== 'undefined') {
      window.__v5Swarm = inst
    }
  }
  return inst
}
