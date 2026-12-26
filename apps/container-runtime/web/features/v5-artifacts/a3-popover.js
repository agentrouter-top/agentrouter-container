// Locked A3-3 Floating Artifact Popover (580x440px ΔW=0, ΔH=0) & Topbar Entry Trigger.
// Pixel-faithful Misty Alabaster & Twilight Indigo parity with Craft Lab `A3-3` + SPEC.md Pillar 6:
//   - Topbar trigger `#v5-btn-artifacts-entry` mounted inside `#v5-shell-subbar-host` -> `.v5-canvas-ribbon-right`
//     immediately to the left of `#v5-subbar-ver-chip`; visible ONLY in Repo Space with active project.
//   - Popover `.v5-a3-popover` mounted directly inside `#v5-shell-center-island` (0px canvas squeeze!).
//   - Fixed 580x440px across all 5 categories (`全部制品`, `HTML 设计稿`, `正式正件`, `个人辅助`, `已分享`).
//   - Capture-phase `Esc` closes A3-3 popover BEFORE Canvas Fullscreen exit (and yields to open Share Modal).
//   - Pure DOM builders only — zero raw HTML strings, zero native blocking dialogs, solid porcelain only.

import { getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin, svgEl } from '../v5-extras/dom-utils.js'
import { fetchArtifactPackZip, resolveArtifactSubstrateConfig } from './api-artifacts.js'

function createZipDownloadSvg(doc) {
  return svgEl(
    'svg',
    {
      width: '12',
      height: '12',
      viewBox: '0 0 24 24',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.9',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }, [], doc),
      svgEl('path', { d: 'M7 10l5 5 5-5' }, [], doc),
      svgEl('path', { d: 'M12 15V3' }, [], doc),
    ],
    doc,
  )
}

export function deriveArtifactMonogram(artifact) {
  const kind = String(artifact?.previewKind || '').toLowerCase()
  const name = String(artifact?.filename || artifact?.title || '').toLowerCase()
  if (kind === 'html_draft' || /\.html?$/i.test(name)) return { code: 'HTML', cls: 'html' }
  if (/\.(?:pptx?|odp|dps)$/i.test(name)) return { code: 'PPT', cls: 'ppt' }
  if (kind === 'spreadsheet' || /\.(?:xlsx?|csv|tsv|ods|et)$/i.test(name)) return { code: 'XLS', cls: 'xls' }
  if (kind === 'pdf' || /\.pdf$/i.test(name)) return { code: 'PDF', cls: 'pdf' }
  if (kind === 'markdown' || /\.(?:md|markdown)$/i.test(name)) return { code: 'MD', cls: 'doc' }
  if (kind === 'a4_doc' || /\.(?:docx?|rtf|odt|wps)$/i.test(name)) return { code: 'DOC', cls: 'doc' }
  return { code: 'FILE', cls: 'neutral' }
}

export function computeArtifactCategoryCounts(artifacts = [], config = null) {
  const cfg = resolveArtifactSubstrateConfig(config)
  const list = Array.isArray(artifacts)
    ? artifacts.filter((a) => a && a.status === 'active' && a.fileState !== 'trashed' && a.fileState !== 'purged' && a.fileState !== 'hidden')
    : []
  const byKind = {}
  for (const cat of cfg.categories) {
    byKind[cat.id] = 0
  }
  let shared = 0
  let officialPackCount = 0
  const packDefaultKind = cfg.packPolicy?.defaultKind || 'official'

  for (const item of list) {
    const k = String(item.kind || 'official')
    byKind[k] = (byKind[k] || 0) + 1
    if (item.hasActiveShare || Number(item.activeShareCount || 0) > 0) shared += 1
    if (packDefaultKind === 'all' || item.includeInPack === true || (item.includeInPack === undefined && k === packDefaultKind)) {
      officialPackCount += 1
    }
  }
  return { all: list.length, byKind, shared, officialPackCount }
}

export function createA3PopoverController({
  doc = null,
  win = null,
  fetchImpl = null,
  getArtifacts = () => state.previewArtifacts || [],
  getConfig = () => state.previewArtifactConfig || null,
  getBumpedArtifactIds = () => new Set(),
  isShareModalOpen = () => false,
  onOpenArtifact = null,
  onLocateFile = null,
  onOpenShareModal = null,
  onPackDownloaded = null,
  onShowToast = null,
  onOpenStateChange = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let activeCategory = 'all'
  let packingZip = false
  let triggerBtnEl = null
  let popoverEl = null
  let globalListenersBound = false
  let destroyed = false

  function isRepoContextActive() {
    const proj = getPreviewProject(state)
    return Boolean(state.activeSpace === 'repo' && (proj?.id || getPreviewProjectId(state)))
  }

  function getVisibleArtifacts() {
    const raw = getArtifacts()
    if (!Array.isArray(raw)) return []
    return raw.filter(
      (a) =>
        a &&
        a.status !== 'archived' &&
        a.status !== 'superseded' &&
        a.fileState !== 'trashed' &&
        a.fileState !== 'purged' &&
        a.fileState !== 'hidden',
    )
  }

  function getFilteredList(categoryId) {
    const list = getVisibleArtifacts()
    if (categoryId === 'all') return list
    if (categoryId === 'shared') {
      return list.filter((a) => a.hasActiveShare || Number(a.activeShareCount || 0) > 0)
    }
    return list.filter((a) => a.kind === categoryId)
  }

  function isOpen() {
    return Boolean(state.a3PopoverOpen && isRepoContextActive())
  }

  function setOpen(nextOpen) {
    const target = Boolean(nextOpen && isRepoContextActive())
    if (target) {
      state.artifactFreshDot = false
    }
    if (Boolean(state.a3PopoverOpen) === target) {
      renderTrigger()
      renderPopover()
      return target
    }
    state.a3PopoverOpen = target
    renderTrigger()
    renderPopover()
    onOpenStateChange?.(target)
    return target
  }

  function toggle() {
    return setOpen(!state.a3PopoverOpen)
  }

  function close() {
    return setOpen(false)
  }

  function onDocumentKeyDownCapture(e) {
    if (!isOpen() || !e || e.key !== 'Escape') return
    if (isShareModalOpen?.()) return
    e.preventDefault?.()
    e.stopImmediatePropagation?.()
    close()
  }

  function onDocumentPointerDown(e) {
    if (!isOpen() || isShareModalOpen?.()) return
    const t = e?.target
    if (!t) return
    if (popoverEl && (t === popoverEl || popoverEl.contains?.(t))) return
    if (triggerBtnEl && (t === triggerBtnEl || triggerBtnEl.contains?.(t))) return
    close()
  }

  function positionPopoverToIsland(centerIsland) {
    if (!popoverEl || !centerIsland || typeof centerIsland.getBoundingClientRect !== 'function') return
    const w = getWin()
    const vpW = Math.max(320, Number(w?.innerWidth) || 1440)
    const vpH = Math.max(320, Number(w?.innerHeight) || 900)
    const rect = centerIsland.getBoundingClientRect()
    if (!rect || (rect.width === 0 && rect.height === 0)) return
    const desiredTop = Math.round(rect.top + 44)
    const maxTop = Math.max(8, vpH - Math.min(440, vpH - 56) - 12)
    const topPx = Math.max(8, Math.min(desiredTop, maxTop))
    const rawRight = Math.round(vpW - rect.right + 12)
    const maxRight = Math.max(12, vpW - Math.min(580, vpW - 24) - 12)
    const rightPx = Math.max(12, Math.min(rawRight, maxRight))
    popoverEl.style.top = `${topPx}px`
    popoverEl.style.right = `${rightPx}px`
  }

  function onWindowResize() {
    if (!isOpen()) return
    const centerIsland = getDoc()?.getElementById?.('v5-shell-center-island') || null
    positionPopoverToIsland(centerIsland)
  }

  function bindGlobalListeners() {
    const d = getDoc()
    const w = getWin()
    if (globalListenersBound || !d || typeof d.addEventListener !== 'function') return
    d.addEventListener('keydown', onDocumentKeyDownCapture, { capture: true })
    d.addEventListener('mousedown', onDocumentPointerDown)
    w?.addEventListener?.('resize', onWindowResize)
    globalListenersBound = true
  }

  function unbindGlobalListeners() {
    const d = getDoc()
    const w = getWin()
    if (!globalListenersBound || !d || typeof d.removeEventListener !== 'function') return
    d.removeEventListener('keydown', onDocumentKeyDownCapture, { capture: true })
    d.removeEventListener('mousedown', onDocumentPointerDown)
    w?.removeEventListener?.('resize', onWindowResize)
    globalListenersBound = false
  }

  async function handlePackOfficialZip() {
    if (packingZip) return
    const pid = getPreviewProjectId(state) || getPreviewProject(state)?.id || ''
    if (!pid) return
    const cfg = resolveArtifactSubstrateConfig(getConfig())
    const packKind = cfg.packPolicy?.defaultKind || 'official'
    packingZip = true
    renderPopover()
    try {
      const { blob, filename, fileCount } = await fetchArtifactPackZip(pid, {
        kind: packKind,
        fetchImpl,
      })
      if (destroyed) return
      const d = getDoc()
      const w = getWin()
      const urlApi = w?.URL || (typeof URL !== 'undefined' ? URL : null)
      if (d && urlApi && typeof urlApi.createObjectURL === 'function') {
        const objectUrl = urlApi.createObjectURL(blob)
        const link = h(
          'a',
          { href: objectUrl, download: filename, rel: 'noopener noreferrer', class: 'hidden' },
          [],
          d,
        )
        d.body?.appendChild?.(link)
        link.click?.()
        link.remove?.()
        setTimeout(() => {
          try {
            urlApi.revokeObjectURL?.(objectUrl)
          } catch {
            // ignore
          }
        }, 1500)
      }
      const countText = fileCount > 0 ? `${fileCount} 份` : ''
      onShowToast?.(`已打包下载 ${countText}正式正件（${filename}）`, 'ok')
      onPackDownloaded?.({ projectId: pid, filename, fileCount, blob })
    } catch (err) {
      onShowToast?.(err?.message || '打包正件失败，请稍后重试', 'warn')
    } finally {
      packingZip = false
      if (!destroyed) renderPopover()
    }
  }

  function renderTrigger() {
    const d = getDoc()
    if (!d) return null
    const subbarHost = d.getElementById?.('v5-shell-subbar-host')
    const ribbonRight = subbarHost?.querySelector?.('.v5-canvas-ribbon-right') || null
    const activeRepo = isRepoContextActive()

    if (!ribbonRight || !activeRepo) {
      if (triggerBtnEl) {
        triggerBtnEl.remove?.()
        triggerBtnEl = null
      }
      return null
    }

    const counts = computeArtifactCategoryCounts(getVisibleArtifacts(), getConfig())
    const openNow = Boolean(state.a3PopoverOpen)
    const showFreshDot = Boolean(state.artifactFreshDot && !openNow)

    const existing = ribbonRight.querySelector?.('#v5-btn-artifacts-entry') || null
    if (existing && existing === triggerBtnEl) {
      existing.classList.toggle('is-open', openNow)
      existing.setAttribute('aria-expanded', String(openNow))
      const cntEl = existing.querySelector?.('#v5-a3-entry-count')
      if (cntEl) cntEl.textContent = String(counts.all)
      let dotEl = existing.querySelector?.('#v5-a3-fresh-dot')
      if (showFreshDot && !dotEl) {
        dotEl = h(
          'span',
          { id: 'v5-a3-fresh-dot', class: 'v5-a3-fresh-dot', title: '有新更新的制品' },
          [],
          d,
        )
        existing.appendChild(dotEl)
      } else if (!showFreshDot && dotEl) {
        dotEl.remove?.()
      }
      return existing
    }

    if (existing) existing.remove?.()
    triggerBtnEl = h(
      'button',
      {
        id: 'v5-btn-artifacts-entry',
        type: 'button',
        class: `v5-a3-entry-pill${openNow ? ' is-open' : ''}`,
        'aria-expanded': String(openNow),
        'aria-haspopup': 'dialog',
        title: '打开制品仓',
        on: {
          click: (e) => {
            e.stopPropagation?.()
            toggle()
          },
        },
      },
      [
        h('span', { class: 'v5-a3-star', 'aria-hidden': 'true', text: '✦' }, [], d),
        h('span', { text: '制品 ▾' }, [], d),
        h('span', { id: 'v5-a3-entry-count', class: 'v5-a3-entry-cnt', text: String(counts.all) }, [], d),
        showFreshDot
          ? h(
              'span',
              { id: 'v5-a3-fresh-dot', class: 'v5-a3-fresh-dot', title: '有新更新的制品' },
              [],
              d,
            )
          : null,
      ],
      d,
    )

    const verChip = ribbonRight.querySelector?.('#v5-subbar-ver-chip')
    if (verChip && verChip.parentNode === ribbonRight) {
      ribbonRight.insertBefore(triggerBtnEl, verChip)
    } else {
      ribbonRight.insertBefore(triggerBtnEl, ribbonRight.firstChild || null)
    }
    return triggerBtnEl
  }

  function renderPopover() {
    const d = getDoc()
    if (!d) return null
    const centerIsland = d.getElementById?.('v5-shell-center-island') || null
    if (!centerIsland) return null

    const openNow = isOpen()
    if (!openNow) {
      if (popoverEl) {
        popoverEl.classList.add('hidden')
        clearEl(popoverEl)
      }
      return null
    }

    if (!popoverEl || popoverEl.parentNode !== centerIsland) {
      popoverEl = centerIsland.querySelector?.('.v5-a3-popover') || null
      if (!popoverEl) {
        popoverEl = h(
          'div',
          {
            id: 'v5-a3-popover',
            class: 'v5-a3-popover',
            role: 'dialog',
            'aria-label': '制品悬浮收纳盒',
          },
          [],
          d,
        )
        centerIsland.appendChild(popoverEl)
      }
    }

    popoverEl.classList.remove('hidden')
    positionPopoverToIsland(centerIsland)
    clearEl(popoverEl)

    const cfg = resolveArtifactSubstrateConfig(getConfig())
    const visibleArtifacts = getVisibleArtifacts()
    const counts = computeArtifactCategoryCounts(visibleArtifacts, cfg)
    const bumpedSet = getBumpedArtifactIds() || new Set()
    const activeFileId = state.activePreviewFile?.id || state.activeCanvasFileId || ''

    const categories = [
      { id: 'all', label: '全部制品', count: counts.all },
      ...cfg.categories.map((cat) => ({
        id: cat.id,
        label: cat.label,
        count: counts.byKind[cat.id] || 0,
      })),
      { sep: true },
      { id: 'shared', label: '已分享', count: counts.shared, sharedDot: true },
    ]

    if (!categories.some((c) => !c.sep && c.id === activeCategory)) {
      activeCategory = 'all'
    }

    const railChildren = [h('div', { class: 'v5-a3-rail-title', text: '逻辑分类' }, [], d)]
    for (const c of categories) {
      if (c.sep) {
        railChildren.push(h('div', { class: 'v5-a3-rail-sep', 'aria-hidden': 'true' }, [], d))
        continue
      }
      railChildren.push(
        h(
          'button',
          {
            type: 'button',
            class: `v5-a3-cat-btn${activeCategory === c.id ? ' is-active' : ''}`,
            'aria-pressed': String(activeCategory === c.id),
            dataset: { artifactCat: c.id },
            on: {
              click: () => {
                activeCategory = c.id
                renderPopover()
              },
            },
          },
          [
            h(
              'span',
              { class: 'v5-a3-cat-l' },
              [
                c.sharedDot ? h('span', { class: 'v5-a3-shared-dot', 'aria-hidden': 'true' }, [], d) : null,
                h('span', { text: c.label }, [], d),
              ],
              d,
            ),
            h('span', { class: 'v5-a3-cat-cnt', text: String(c.count) }, [], d),
          ],
          d,
        ),
      )
    }
    railChildren.push(
      h(
        'div',
        { class: 'v5-a3-rail-note', text: '悬浮展开，底部文档画布保持 100% 原宽，零挤压重排。' },
        [],
        d,
      ),
    )

    const currentCat = categories.find((c) => !c.sep && c.id === activeCategory) || categories[0]
    const items = getFilteredList(activeCategory)
    const shareEnabled = cfg.sharePolicy?.enabled !== false
    const allowPackShare = shareEnabled && cfg.sharePolicy?.allowPackShare !== false

    const listEl = h('div', { class: 'v5-a3-list', role: 'list' }, [], d)
    if (items.length === 0) {
      listEl.appendChild(
        h(
          'div',
          { class: 'v5-a3-empty' },
          [
            h('p', { class: 'v5-a3-empty-title', text: `「${currentCat.label}」暂无制品` }, [], d),
            h(
              'p',
              {
                class: 'v5-a3-empty-sub',
                text:
                  activeCategory === 'shared'
                    ? '点击任意制品右侧的「分享」或底部「整套分享」生成只读外链。'
                    : '协作专家完成阶段成果后，将自动登记至此分类并实时同步最新版本。',
              },
              [],
              d,
            ),
          ],
          d,
        ),
      )
    } else {
      for (const art of items) {
        const mono = deriveArtifactMonogram(art)
        const isAct = Boolean(activeFileId && art.fileId && activeFileId === art.fileId)
        const isShared = Boolean(art.hasActiveShare || Number(art.activeShareCount || 0) > 0)
        const isBumped = Boolean(bumpedSet.has?.(art.id))
        const verLabel =
          art.versionLabel ||
          (Number(art.effectiveVersionNum || art.currentVersionNum) >= 1
            ? `v${art.effectiveVersionNum || art.currentVersionNum}`
            : 'v1')
        const canShareThis =
          shareEnabled &&
          !(art.previewKind === 'html_draft' && cfg.sharePolicy?.allowHtmlDraftShare === false)

        const openRow = () => {
          close()
          onOpenArtifact?.(art)
        }

        const row = h(
          'div',
          {
            class: `v5-a3-row${isAct ? ' is-active' : ''}`,
            role: 'listitem',
            tabindex: '0',
            dataset: { artifactId: art.id, fileId: art.fileId || '', kind: art.kind || '' },
            on: {
              click: openRow,
              keydown: (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault?.()
                  openRow()
                }
              },
            },
          },
          [
            h('span', { class: `v5-a3-mono ${mono.cls}`, text: mono.code }, [], d),
            h(
              'div',
              { class: 'v5-a3-row-info' },
              [
                h('div', { class: 'v5-a3-row-name', text: art.title || art.filename || '未命名制品', title: art.title || art.filename || '' }, [], d),
                h(
                  'div',
                  { class: 'v5-a3-row-desc', text: art.summary || art.path || '逻辑受控制品' },
                  [],
                  d,
                ),
              ],
              d,
            ),
            h(
              'div',
              { class: 'v5-a3-row-acts' },
              [
                h('span', { class: `v5-a3-ver${isBumped ? ' is-bumped' : ''}`, text: verLabel }, [], d),
                h(
                  'button',
                  {
                    type: 'button',
                    class: 'v5-a3-mini-btn',
                    dataset: { action: 'locate-artifact', fileId: art.fileId || '', artifactId: art.id },
                    text: '定位',
                    on: {
                      click: (e) => {
                        e.stopPropagation?.()
                        close()
                        onLocateFile?.(art)
                      },
                    },
                  },
                  [],
                  d,
                ),
                canShareThis
                  ? h(
                      'button',
                      {
                        type: 'button',
                        class: `v5-a3-mini-btn${isShared ? ' is-shared' : ''}`,
                        dataset: { action: 'share-artifact', artifactId: art.id },
                        text: isShared ? '已分享' : '分享',
                        on: {
                          click: (e) => {
                            e.stopPropagation?.()
                            onOpenShareModal?.({ scope: 'single_artifact', artifact: art })
                          },
                        },
                      },
                      [],
                      d,
                    )
                  : null,
              ],
              d,
            ),
          ],
          d,
        )
        listEl.appendChild(row)
      }
    }

    const rightCol = h(
      'div',
      { class: 'v5-a3-right' },
      [
        h(
          'div',
          { class: 'v5-a3-right-head' },
          [
            h('span', { class: 'v5-a3-right-title', text: `${currentCat.label} (${items.length})` }, [], d),
            h(
              'button',
              {
                type: 'button',
                class: 'v5-a3-close',
                title: '关闭悬浮盒',
                'aria-label': '关闭制品悬浮收纳盒',
                text: '×',
                on: { click: close },
              },
              [],
              d,
            ),
          ],
          d,
        ),
        listEl,
      ],
      d,
    )

    const footLeftText =
      counts.officialPackCount > 0
        ? `自动隔离过程文件 · ${counts.officialPackCount} 份正件就绪`
        : '自动隔离过程文件'

    const foot = h(
      'div',
      { class: 'v5-a3-foot' },
      [
        h('div', { class: 'v5-a3-foot-l', text: footLeftText }, [], d),
        h(
          'div',
          { class: 'v5-a3-foot-r' },
          [
            allowPackShare
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'v5-a3-foot-ghost',
                    dataset: { action: 'share-pack' },
                    text: '整套分享',
                    on: {
                      click: () =>
                        onOpenShareModal?.({
                          scope: 'pack',
                          packKind: cfg.packPolicy?.defaultKind || 'official',
                          officialCount: counts.officialPackCount,
                          totalCount: counts.all,
                        }),
                    },
                  },
                  [],
                  d,
                )
              : null,
            h(
              'button',
              {
                id: 'v5-a3-btn-pack-zip',
                type: 'button',
                class: 'v5-a3-foot-primary',
                disabled: packingZip || counts.officialPackCount === 0,
                dataset: { action: 'pack-zip' },
                on: { click: () => void handlePackOfficialZip() },
              },
              [
                createZipDownloadSvg(d),
                h(
                  'span',
                  {
                    text: packingZip
                      ? '正在打包…'
                      : `一键打包正件 .zip (${counts.officialPackCount})`,
                  },
                  [],
                  d,
                ),
              ],
              d,
            ),
          ],
          d,
        ),
      ],
      d,
    )

    popoverEl.appendChild(
      h('div', { class: 'v5-a3-main' }, [h('div', { class: 'v5-a3-rail' }, railChildren, d), rightCol], d),
    )
    popoverEl.appendChild(foot)
    return popoverEl
  }

  function sync() {
    if (destroyed) return
    if (!isRepoContextActive() && state.a3PopoverOpen) {
      state.a3PopoverOpen = false
    }
    renderTrigger()
    renderPopover()
  }

  function destroy() {
    destroyed = true
    unbindGlobalListeners()
    if (triggerBtnEl) {
      triggerBtnEl.remove?.()
      triggerBtnEl = null
    }
    if (popoverEl) {
      clearEl(popoverEl)
      popoverEl.remove?.()
      popoverEl = null
    }
  }

  bindGlobalListeners()

  return {
    sync,
    open: () => setOpen(true),
    close,
    toggle,
    isOpen,
    setCategory: (catId) => {
      activeCategory = String(catId || 'all')
      renderPopover()
    },
    getCategory: () => activeCategory,
    getTriggerEl: () => triggerBtnEl,
    getPopoverEl: () => popoverEl,
    destroy,
  }
}
