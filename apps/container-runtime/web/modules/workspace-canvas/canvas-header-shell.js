// Unified canvas topbar shell, pane stage layout, in-place header refresh,
// and Space Drawer trigger badge synchronization.

import {
  countVisibleProjectFiles,
  createIconSvg,
  extractVersionFromFilename,
  isSharedSpaceScope,
  resolveFileSpaceScope,
} from './canvas-registry-core.js'
import {
  buildOpenTabsStrip,
  buildSingleFileTitleMeta,
  buildVersionControls,
  collectOpenTabGroups,
  createFileTabsOverflowController,
} from './canvas-header-tabs.js'

export function createCanvasHeaderManager({
  state,
  paneEl,
  resolveStageEl,
  onOpenSpaceDrawer,
  onOpenFile,
  onOpenDeliverableDiff = null,
  onClose,
}) {
  const tabsOverflow = createFileTabsOverflowController()

  function buildHeaderShell(targetFile, existingActionsSlot = null) {
    const targetScope = targetFile ? resolveFileSpaceScope(targetFile) : 'project'
    const isSharedTarget = isSharedSpaceScope(targetScope)

    const group = targetFile ? state.catalog.fileIdToGroup.get(targetFile.id) || null : null
    const versions = group ? group.versions : []
    const currentVersionIdx = targetFile ? versions.findIndex((v) => v.file.id === targetFile.id) : -1
    const currentEntry = currentVersionIdx >= 0 ? versions[currentVersionIdx] : null
    const currentVersionLabel = !targetFile || isSharedTarget
      ? null
      : currentEntry?.versionLabel ||
        (typeof targetFile.version === 'string' && targetFile.version.startsWith('draft:')
          ? '草稿'
          : targetFile.version) ||
        extractVersionFromFilename(targetFile.filename) ||
        null

    let previousVersionEntry = null
    let nextVersionEntry = null
    if (!isSharedTarget && versions.length > 1 && currentVersionIdx >= 0) {
      if (currentVersionIdx > 0) {
        previousVersionEntry = versions[currentVersionIdx - 1]
      }
      if (currentVersionIdx < versions.length - 1) {
        nextVersionEntry = versions[currentVersionIdx + 1]
      }
    }

    const header = document.createElement('div')
    header.className = 'canvas-topbar'

    // Unified single Canvas bar (<= 40px): Mobile back + Space Drawer pill + active file title
    // (or open-file tabs ONLY when >= 2 files are actively open side-by-side) + viewer actions + Close.
    const tabsRow = document.createElement('div')
    tabsRow.className = 'canvas-tabs-row is-unified-canvas-bar'

    const mobileBackBtn = document.createElement('button')
    mobileBackBtn.type = 'button'
    mobileBackBtn.className = 'canvas-mobile-back'
    mobileBackBtn.id = 'btn-canvas-mobile-back'
    mobileBackBtn.append(
      createIconSvg('M12 5l-5 5 5 5'),
      document.createTextNode('返回对话'),
    )
    mobileBackBtn.addEventListener('click', () => {
      void onClose()
    })
    tabsRow.appendChild(mobileBackBtn)

    const spaceToggleBtn = document.createElement('button')
    spaceToggleBtn.type = 'button'
    spaceToggleBtn.id = 'btn-canvas-space-tree'
    spaceToggleBtn.className = `canvas-space-tree-btn${state.spaceDrawerOpen ? ' is-active' : ''}`
    spaceToggleBtn.title = '打开统一文件空间目录树'
    spaceToggleBtn.setAttribute('aria-label', '文件空间')
    spaceToggleBtn.setAttribute('aria-controls', 'drawer-studio')
    spaceToggleBtn.setAttribute('aria-expanded', String(state.spaceDrawerOpen))

    const spaceLabel = document.createElement('span')
    spaceLabel.className = 'canvas-space-label'
    spaceLabel.textContent = '文件空间'

    const visibleCount = countVisibleProjectFiles(state.files)
    const countBadge = document.createElement('span')
    countBadge.className = `canvas-space-count${visibleCount > 0 ? '' : ' hidden'}`
    countBadge.textContent = visibleCount > 0 ? String(visibleCount) : ''

    spaceToggleBtn.append(
      createIconSvg('M3 5.5A1.5 1.5 0 0 1 4.5 4h3l1.2 1.5H15.5A1.5 1.5 0 0 1 17 7v7.5A1.5 1.5 0 0 1 15.5 16h-11A1.5 1.5 0 0 1 3 14.5v-9z'),
      spaceLabel,
      countBadge,
    )
    spaceToggleBtn.addEventListener('click', () => {
      onOpenSpaceDrawer?.('project')
    })
    tabsRow.appendChild(spaceToggleBtn)

    let tabsStrip = null
    if (targetFile) {
      const openGroups = collectOpenTabGroups(state, targetFile, currentVersionLabel)
      if (openGroups.length >= 2) {
        tabsStrip = buildOpenTabsStrip({
          openGroups,
          targetFile,
          onSelectFile: (file) => void onOpenFile(file, { confirmIfDirty: true }),
          onScrollTabs: tabsOverflow.syncFileTabsOverflow,
        })
        tabsRow.appendChild(tabsStrip)
      } else {
        tabsRow.appendChild(buildSingleFileTitleMeta(targetFile, targetScope, isSharedTarget))
      }

      const versionCtrl = buildVersionControls({
        isSharedTarget,
        versions,
        targetFile,
        currentVersionLabel,
        onSelectVersion: (file) => void onOpenFile(file, { confirmIfDirty: true }),
      })
      if (versionCtrl) tabsRow.appendChild(versionCtrl)
      const inPlaceHasHistory =
        !isSharedTarget &&
        versions.length <= 1 &&
        (Number(targetFile.versionCount || 0) > 1 || Number(targetFile.versionNum || 0) > 1)
      if (inPlaceHasHistory && typeof onOpenDeliverableDiff === 'function') {
        const diffBtn = document.createElement('button')
        diffBtn.type = 'button'
        diffBtn.className = 'canvas-inline-diff-btn'
        diffBtn.dataset.testid = 'canvas-inplace-diff-btn'
        diffBtn.title = '一键对比当前版与上一版的文字和数值改动'
        diffBtn.append(
          createIconSvg('M6 4.5v11M3.5 7L6 4.5 8.5 7M14 15.5v-11M11.5 13L14 15.5 16.5 13'),
          document.createTextNode('对比上一版'),
        )
        diffBtn.addEventListener('click', () => onOpenDeliverableDiff(targetFile))
        tabsRow.appendChild(diffBtn)
      }
    } else {
      const explorerTitle = document.createElement('span')
      explorerTitle.className = 'canvas-explorer-heading'
      explorerTitle.textContent = '成果画布'
      tabsRow.appendChild(explorerTitle)
    }

    const actionsSlot = existingActionsSlot || document.createElement('div')
    if (!existingActionsSlot) {
      actionsSlot.className = 'canvas-viewer-actions'
      actionsSlot.id = 'canvas-viewer-actions'
    }
    if (targetFile) {
      tabsRow.appendChild(actionsSlot)
    }

    const closeBtn = document.createElement('button')
    closeBtn.type = 'button'
    closeBtn.id = 'btn-canvas-close'
    closeBtn.className = 'canvas-close-btn'
    closeBtn.setAttribute('aria-label', '关闭成果画布')
    closeBtn.title = '关闭画布'
    closeBtn.appendChild(createIconSvg('M5.5 5.5l9 9M14.5 5.5l-9 9'))
    closeBtn.addEventListener('click', () => {
      void onClose()
    })

    tabsRow.appendChild(closeBtn)
    header.appendChild(tabsRow)

    if (tabsStrip) {
      tabsOverflow.revealActiveFileTab(tabsStrip)
    }

    return {
      header,
      actionsSlot,
      versions,
      currentVersionLabel,
      previousVersionEntry,
      nextVersionEntry,
    }
  }

  function renderPaneShell(targetFile) {
    const stageEl = resolveStageEl()
    if (!paneEl || !stageEl) return null
    stageEl.replaceChildren()
    paneEl.classList.toggle('is-diff-active', state.isDiffModeActive)

    const headerInfo = buildHeaderShell(targetFile, null)
    const workspaceShell = document.createElement('div')
    workspaceShell.className = 'canvas-workspace-shell'

    const bodyHost = document.createElement('div')
    bodyHost.className = 'canvas-body-host'
    bodyHost.id = 'canvas-body-host'

    workspaceShell.append(bodyHost)

    state.activeHeaderEl = headerInfo.header
    state.activeBodyHost = bodyHost
    stageEl.append(headerInfo.header, workspaceShell)

    return {
      bodyHost,
      actionsSlot: headerInfo.actionsSlot,
      versions: headerInfo.versions,
      currentVersionLabel: headerInfo.currentVersionLabel,
      previousVersionEntry: headerInfo.previousVersionEntry,
      nextVersionEntry: headerInfo.nextVersionEntry,
    }
  }

  function refreshHeaderInPlace(targetFile) {
    if (!paneEl || !state.activeHeaderEl || !targetFile) return null
    const existingActionsSlot = state.activeHeaderEl.querySelector('#canvas-viewer-actions')
    const headerInfo = buildHeaderShell(targetFile, existingActionsSlot)
    state.activeHeaderEl.replaceWith(headerInfo.header)
    state.activeHeaderEl = headerInfo.header
    return headerInfo
  }

  function syncHeaderSpaceTrigger() {
    if (!state.activeHeaderEl) return
    const btn = state.activeHeaderEl.querySelector('#btn-canvas-space-tree')
    if (!btn) return
    btn.classList.toggle('is-active', state.spaceDrawerOpen)
    btn.setAttribute('aria-expanded', String(state.spaceDrawerOpen))
    const countEl = btn.querySelector('.canvas-space-count')
    if (countEl) {
      const visibleCount = countVisibleProjectFiles(state.files)
      if (visibleCount > 0) {
        countEl.textContent = String(visibleCount)
        countEl.classList.remove('hidden')
      } else {
        countEl.textContent = ''
        countEl.classList.add('hidden')
      }
    }
  }

  function pulseSpaceBadge() {
    syncHeaderSpaceTrigger()
    if (!state.activeHeaderEl) return
    const btn = state.activeHeaderEl.querySelector('#btn-canvas-space-tree')
    if (!btn) return
    btn.classList.remove('is-just-dropped')
    void btn.offsetWidth
    btn.classList.add('is-just-dropped')
    if (state.spaceBadgePulseTimer) clearTimeout(state.spaceBadgePulseTimer)
    state.spaceBadgePulseTimer = setTimeout(() => {
      btn.classList.remove('is-just-dropped')
      state.spaceBadgePulseTimer = null
    }, 1700)
  }

  function cleanup() {
    if (state.spaceBadgePulseTimer) {
      clearTimeout(state.spaceBadgePulseTimer)
      state.spaceBadgePulseTimer = null
    }
    tabsOverflow.disconnect()
  }

  return {
    buildHeaderShell,
    renderPaneShell,
    refreshHeaderInPlace,
    syncHeaderSpaceTrigger,
    pulseSpaceBadge,
    cleanup,
  }
}
