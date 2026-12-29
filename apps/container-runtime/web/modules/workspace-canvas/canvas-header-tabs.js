// Open-file horizontal tab strip, single-file title/space badge, version switcher,
// and ResizeObserver-driven edge-fade overflow scrolling for the canvas header.

import {
  VIRTUAL_MASTER_DOC_ID,
  VIRTUAL_OPS_FILE_ID,
  resolveFileSpaceScope,
  stripVersionFromBasename,
} from './canvas-registry-core.js'
import {
  buildVirtualMasterDocFile,
  buildVirtualOpsCanvasFile,
  findKnownFileById,
  findPrimaryPluginArtifact,
  hasLiveOpsSignalContext,
  isMasterDocAvailable,
} from './canvas-file-resolver.js'

export function createFileTabsOverflowController() {
  let fileTabsResizeObserver = null

  function syncFileTabsOverflow(tabsStrip) {
    if (!tabsStrip || !tabsStrip.isConnected) return
    const maxScroll = tabsStrip.scrollWidth - tabsStrip.clientWidth
    const overflowing = maxScroll > 1
    tabsStrip.classList.toggle('has-overflow-start', overflowing && tabsStrip.scrollLeft > 1)
    tabsStrip.classList.toggle('has-overflow-end', overflowing && tabsStrip.scrollLeft < maxScroll - 1)
  }

  function watchFileTabsOverflow(tabsStrip) {
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
    if (!tabsStrip || typeof ResizeObserver !== 'function') return
    fileTabsResizeObserver = new ResizeObserver(() => syncFileTabsOverflow(tabsStrip))
    fileTabsResizeObserver.observe(tabsStrip)
  }

  function revealActiveFileTab(tabsStrip) {
    if (!tabsStrip) return
    watchFileTabsOverflow(tabsStrip)
    const run = () => {
      const activeTab = tabsStrip.querySelector('.canvas-file-tab.is-active')
      if (!activeTab || !activeTab.isConnected) return
      if (tabsStrip.scrollWidth <= tabsStrip.clientWidth + 1) {
        syncFileTabsOverflow(tabsStrip)
        return
      }
      const stripRect = tabsStrip.getBoundingClientRect()
      const tabRect = activeTab.getBoundingClientRect()
      // Clear the 36px trailing fade so the active tab is never ghosted
      const inset = 40
      if (tabRect.left < stripRect.left + inset) {
        tabsStrip.scrollLeft += tabRect.left - stripRect.left - inset
      } else if (tabRect.right > stripRect.right - inset) {
        tabsStrip.scrollLeft += tabRect.right - stripRect.right + inset
      }
      syncFileTabsOverflow(tabsStrip)
    }
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(run)
    } else {
      run()
    }
  }

  function disconnect() {
    fileTabsResizeObserver?.disconnect()
    fileTabsResizeObserver = null
  }

  return {
    syncFileTabsOverflow,
    revealActiveFileTab,
    disconnect,
  }
}

export function collectOpenTabGroups(state, targetFile, currentVersionLabel) {
  const openGroups = []
  const seenGroupKeys = new Set()
  const orderedIds = state.openFileIds.includes(targetFile.id)
    ? state.openFileIds
    : [...state.openFileIds, targetFile.id]

  for (const fid of orderedIds) {
    if (fid === VIRTUAL_MASTER_DOC_ID && isMasterDocAvailable(state.activeMasterDoc)) {
      if (!seenGroupKeys.has(VIRTUAL_MASTER_DOC_ID)) {
        seenGroupKeys.add(VIRTUAL_MASTER_DOC_ID)
        const mFile = buildVirtualMasterDocFile(state)
        openGroups.push({
          groupKey: VIRTUAL_MASTER_DOC_ID,
          label: mFile.displayTitle || mFile.filename,
          shortLabel: mFile.displayTitle || stripVersionFromBasename(mFile.filename),
          area: 'deliverables',
          spaceScope: 'project',
          isVirtualMasterDoc: true,
          latest: { file: mFile },
          versions: [{ file: mFile, versionLabel: mFile.version || '主文档' }],
        })
      }
      continue
    }
    if (fid === VIRTUAL_OPS_FILE_ID && hasLiveOpsSignalContext(state) && !findPrimaryPluginArtifact(state)) {
      if (!seenGroupKeys.has(VIRTUAL_OPS_FILE_ID)) {
        seenGroupKeys.add(VIRTUAL_OPS_FILE_ID)
        const vFile = buildVirtualOpsCanvasFile(state)
        openGroups.push({
          groupKey: VIRTUAL_OPS_FILE_ID,
          label: vFile.filename,
          shortLabel: stripVersionFromBasename(vFile.filename),
          area: vFile.area,
          spaceScope: 'project',
          latest: { file: vFile },
          versions: [{ file: vFile, versionLabel: '实时视图' }],
        })
      }
      continue
    }
    const g = state.catalog.fileIdToGroup.get(fid)
    if (g) {
      if (!seenGroupKeys.has(g.groupKey)) {
        seenGroupKeys.add(g.groupKey)
        openGroups.push(g)
      }
      continue
    }
    const known = fid === targetFile.id ? targetFile : findKnownFileById(state, fid)
    if (known && !seenGroupKeys.has(known.id)) {
      seenGroupKeys.add(known.id)
      const kScope = resolveFileSpaceScope(known)
      openGroups.push({
        groupKey: known.id,
        label: known.filename,
        shortLabel: stripVersionFromBasename(known.filename),
        area: known.area || kScope,
        spaceScope: kScope,
        latest: { file: known },
        versions: [{ file: known, versionLabel: fid === targetFile.id ? currentVersionLabel : null }],
      })
    }
  }

  return openGroups
}

export function buildOpenTabsStrip({ openGroups, targetFile, onSelectFile, onScrollTabs }) {
  const tabsStrip = document.createElement('div')
  tabsStrip.className = 'canvas-file-tabs'
  tabsStrip.setAttribute('role', 'tablist')
  tabsStrip.setAttribute('aria-label', '已打开文件切换')
  tabsStrip.addEventListener('scroll', () => onScrollTabs(tabsStrip), { passive: true })

  for (const g of openGroups) {
    const isSelected = g.versions.some((v) => v.file.id === targetFile.id)
    const gScope = g.spaceScope || resolveFileSpaceScope(g.latest.file)
    const tab = document.createElement('button')
    tab.type = 'button'
    tab.className = `canvas-file-tab${isSelected ? ' is-active' : ''}${
      gScope === 'shared_customer'
        ? ' is-shared-customer'
        : gScope === 'shared_studio'
          ? ' is-shared-studio'
          : g.area === 'deliverables'
            ? ' is-deliverable'
            : ''
    }`
    tab.setAttribute('role', 'tab')
    tab.setAttribute('aria-selected', String(isSelected))
    tab.title = g.latest.file.filename
    tab.dataset.fileId = isSelected ? targetFile.id : g.latest.file.id
    tab.dataset.spaceScope = gScope

    const dot = document.createElement('span')
    dot.className = 'canvas-tab-dot'
    dot.setAttribute('aria-hidden', 'true')

    const lbl = document.createElement('span')
    lbl.className = 'canvas-tab-label'
    lbl.textContent = g.latest.file.filename.replace(/\.(?:md|markdown)$/i, '')

    tab.append(dot, lbl)

    if (g.isVirtualMasterDoc || g.latest?.file?.isVirtualMasterDoc) {
      const mBadge = document.createElement('span')
      mBadge.className = 'canvas-tab-space-pill is-master-doc'
      mBadge.textContent = '主文档'
      tab.appendChild(mBadge)
    } else if (gScope === 'shared_customer') {
      const sBadge = document.createElement('span')
      sBadge.className = 'canvas-tab-space-pill is-shared-customer'
      sBadge.textContent = '共享'
      tab.appendChild(sBadge)
    } else if (gScope === 'shared_studio') {
      const sBadge = document.createElement('span')
      sBadge.className = 'canvas-tab-space-pill is-shared-studio'
      sBadge.textContent = '参考'
      tab.appendChild(sBadge)
    }

    tab.addEventListener('click', () => {
      if (!isSelected) {
        onSelectFile(g.latest.file)
      }
    })
    tabsStrip.appendChild(tab)
  }

  return tabsStrip
}

export function buildSingleFileTitleMeta(targetFile, targetScope, isSharedTarget) {
  const currentMeta = document.createElement('div')
  currentMeta.className = 'canvas-current-file-meta'

  if (isSharedTarget) {
    const spaceBadge = document.createElement('span')
    spaceBadge.className = `canvas-space-badge scope-${targetScope}`
    spaceBadge.textContent = targetScope === 'shared_customer' ? '共享空间' : '工作室参考'
    currentMeta.appendChild(spaceBadge)
  } else if (targetFile.isVirtualMasterDoc) {
    const mBadge = document.createElement('span')
    mBadge.className = 'canvas-tab-space-pill is-master-doc'
    mBadge.textContent = '主文档'
    currentMeta.appendChild(mBadge)
  }

  const titleEl = document.createElement('span')
  titleEl.className = 'canvas-current-file-name'
  titleEl.textContent = (targetFile.displayTitle || targetFile.filename || '').replace(/\.(?:md|markdown)$/i, '')
  titleEl.title = targetFile.filename || ''
  currentMeta.appendChild(titleEl)

  return currentMeta
}

export function buildVersionControls({ isSharedTarget, versions, targetFile, currentVersionLabel, onSelectVersion }) {
  if (!isSharedTarget && versions.length > 1) {
    const verSwitcher = document.createElement('div')
    verSwitcher.className = 'canvas-version-switcher'
    verSwitcher.setAttribute('role', 'group')
    verSwitcher.setAttribute('aria-label', '切换文档版本')

    for (const vEntry of versions) {
      const vBtn = document.createElement('button')
      vBtn.type = 'button'
      const activeVer = vEntry.file.id === targetFile.id
      vBtn.className = `canvas-ver-pill${activeVer ? ' is-active' : ''}${vEntry.isWorkingDraft ? ' is-draft' : ''}`
      vBtn.textContent = vEntry.versionLabel || 'v1.0'
      vBtn.dataset.versionFileId = vEntry.file.id
      vBtn.addEventListener('click', () => {
        if (!activeVer) onSelectVersion(vEntry.file)
      })
      verSwitcher.appendChild(vBtn)
    }
    return verSwitcher
  }
  if (currentVersionLabel) {
    const verBadge = document.createElement('span')
    verBadge.className = 'canvas-single-ver'
    verBadge.textContent = currentVersionLabel
    return verBadge
  }
  return null
}
