import { resolveSigninConfig } from './signin-interface.js'
// Zero-Flash Boot-Mode Gate, `?standalone=preview` Direct Fast-Path, Lazy Sheet CSS Loader,
// and State-Preserving `更新` Reload Snapshot Controller.
// Pure DOM builders only — zero raw HTML strings, pure solid porcelain surfaces, zero native dialogs.

import { createCanvasSkeletonEl, parseStandaloneParams } from '../features/v5-canvas/cache.js'
import {
  detectPreviewKind,
  el as makeCanvasEl,
  findBestMatchingFile,
  isGotenbergDocxEligible,
} from '../features/v5-canvas/dom-utils.js'
import { getChatProjectId, getPreviewProjectId, setActiveLeftTab, setActiveSpace } from './state.js'

export const RELOAD_RESTORE_STORAGE_KEY = 'xuzhang_v5_reload_restore_v1'
export const RELOAD_RESTORE_TTL_MS = 30_000

const CANVAS_SCROLL_SELECTORS = [
  '.v5-a4-desk',
  '.v5-pdf-desk',
  '.v5-sheet-scroll',
  '.v5-editorial-desk',
  '.v5-reader-desk',
  '.v5-img-desk',
  '.v5-ver-diff-scroll',
]

// ---- P0: Pure Boot-Mode Detection & Boot-Ready Reveal ----------------------------------------------------

export function detectBootMode(loc = typeof window !== 'undefined' ? window.location : null) {
  if (!loc) return 'home'
  try {
    const pathname = String(loc.pathname || '/')
    const search = String(loc.search || '')
    const hash = String(loc.hash || '')
    if (/^\/share\/[^/?#]+/.test(pathname)) return 'share'
    const sp = new URLSearchParams(search)
    if (sp.get('standalone') === 'preview') return 'standalone'
    if (
      sp.get('project') ||
      sp.get('view') === 'workroom' ||
      sp.get('view') === 'new' ||
      sp.get('intake') === 'drop' ||
      sp.get('topupOrder') ||
      hash === '#workroom'
    ) {
      return 'workspace'
    }
    return 'home'
  } catch {
    return 'home'
  }
}

export function setBootModeAttribute(mode, doc = typeof document !== 'undefined' ? document : null) {
  const safeMode = ['home', 'workspace', 'standalone', 'share'].includes(mode) ? mode : 'home'
  doc?.documentElement?.setAttribute?.('data-boot-mode', safeMode)
  return safeMode
}

export function markBootReady(mode = null, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return false
  if (mode) setBootModeAttribute(mode, doc)
  doc.documentElement?.setAttribute?.('data-boot-ready', '1')
  const skel = doc.getElementById?.('boot-skeleton')
  if (skel) {
    skel.classList?.add?.('hidden')
    skel.setAttribute?.('aria-hidden', 'true')
  }
  return true
}

export function hydrateStorefrontCoverImages(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return 0
  const root = doc.getElementById?.('layer-storefront')
  if (!root || typeof root.querySelectorAll !== 'function') return 0
  let hydrated = 0
  for (const img of root.querySelectorAll('img[data-src]')) {
    const src = img.getAttribute?.('data-src') || img.dataset?.src || ''
    if (!src) continue
    if (!img.getAttribute?.('src')) {
      img.setAttribute?.('src', src)
      hydrated += 1
    }
  }
  return hydrated
}

// ---- P3: Lazy Sheet-Canvas Stylesheet Activation ---------------------------------------------------------

export function ensureSheetCanvasCssLoaded(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || !doc.head) return false
  if (doc.querySelector?.('link[data-sheet-canvas-css="loaded"]')) return true
  const existingDirect = doc.querySelector?.('link[rel="stylesheet"][href*="/sheet-canvas.css"]')
  if (existingDirect) {
    existingDirect.setAttribute?.('data-sheet-canvas-css', 'loaded')
    return true
  }
  const tpl = doc.getElementById?.('sheet-canvas-css-template')
  let href = '/sheet-canvas.css'
  if (tpl) {
    const tplLink =
      tpl.content?.querySelector?.('link[href]') ||
      tpl.querySelector?.('link[href]') ||
      null
    const tplHref = tplLink?.getAttribute?.('href')
    if (tplHref && tplHref.includes('/sheet-canvas.css')) {
      href = tplHref
    }
  }
  const link = doc.createElement?.('link')
  if (!link) return false
  link.setAttribute?.('rel', 'stylesheet')
  link.setAttribute?.('href', href)
  link.setAttribute?.('data-sheet-canvas-css', 'loaded')
  doc.head.appendChild?.(link)
  return true
}

// ---- P2: State-Preserving `更新` Reload Snapshot (Save / Peek / Consume / Restore) ------------------------

function resolveStorage(storage = undefined, win = typeof window !== 'undefined' ? window : null) {
  if (storage !== undefined) return storage
  try {
    return win?.sessionStorage || (typeof sessionStorage !== 'undefined' ? sessionStorage : null)
  } catch {
    return null
  }
}

export function findActiveCanvasScrollContainer(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return null
  const viewport = doc.getElementById?.('v5-canvas-viewport-mount') || doc.getElementById?.('v5-canvas-root')
  if (!viewport || typeof viewport.querySelector !== 'function') return null
  const activeSlot = viewport.querySelector('.v5-canvas-slot.is-active') || viewport
  for (const sel of CANVAS_SCROLL_SELECTORS) {
    const node = activeSlot.querySelector?.(sel)
    if (node) return node
  }
  return null
}

export function captureActiveCanvasScrollTop(doc = typeof document !== 'undefined' ? document : null) {
  const node = findActiveCanvasScrollContainer(doc)
  const val = Number(node?.scrollTop ?? 0)
  return Number.isFinite(val) && val > 0 ? Math.round(val) : 0
}

export function captureStreamScrollTop(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return 0
  const node =
    doc.getElementById?.('v5-s2d-stream-mount') ||
    doc.getElementById?.('timeline-scroll') ||
    null
  const val = Number(node?.scrollTop ?? 0)
  return Number.isFinite(val) && val > 0 ? Math.round(val) : 0
}

export function restoreActiveCanvasScrollTop(scrollTop, doc = typeof document !== 'undefined' ? document : null) {
  const target = Number(scrollTop)
  if (!Number.isFinite(target) || target <= 0) return false
  const node = findActiveCanvasScrollContainer(doc)
  if (!node) return false
  node.scrollTop = target
  return true
}

export function restoreStreamScrollTop(scrollTop, doc = typeof document !== 'undefined' ? document : null) {
  const target = Number(scrollTop)
  if (!Number.isFinite(target) || target <= 0) return false
  const node = doc?.getElementById?.('v5-s2d-stream-mount') || doc?.getElementById?.('timeline-scroll') || null
  if (!node) return false
  node.scrollTop = target
  return true
}

export function buildReloadRestoreSnapshot({
  state,
  doc = typeof document !== 'undefined' ? document : null,
  canvas = null,
  now = Date.now(),
} = {}) {
  const canvasState = canvas?.getState?.() || null
  const activeFile = canvasState?.file || state?.activePreviewFile || null
  const activeFileId = activeFile?.id || state?.activeCanvasFileId || null
  return {
    chatProjectId: getChatProjectId(state) || null,
    previewProjectId: getPreviewProjectId(state) || null,
    activeSpace: state?.activeSpace === 'personal' ? 'personal' : 'repo',
    activeLeftTab: String(state?.activeLeftTab || canvasState?.view || 'brief'),
    activeCanvasView: canvasState?.view ? String(canvasState.view) : null,
    activeFileId: activeFileId ? String(activeFileId) : null,
    activeFilePath: activeFile?.path ? String(activeFile.path) : null,
    activeFileName: activeFile?.filename ? String(activeFile.filename) : null,
    canvasScrollTop: captureActiveCanvasScrollTop(doc),
    streamScrollTop: captureStreamScrollTop(doc),
    timestamp: Number.isFinite(Number(now)) ? Number(now) : Date.now(),
  }
}

export function saveReloadRestoreSnapshot({
  state,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  storage = undefined,
  canvas = null,
  now = Date.now(),
} = {}) {
  const snapshot = buildReloadRestoreSnapshot({ state, doc, canvas, now })
  const store = resolveStorage(storage, win)
  try {
    store?.setItem?.(RELOAD_RESTORE_STORAGE_KEY, JSON.stringify(snapshot))
  } catch {
    // ignore storage quota/privacy mode errors
  }
  return snapshot
}

function normalizeAndValidateSnapshot(raw, now, ttlMs) {
  if (!raw || typeof raw !== 'string') return null
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null
    const ts = Number(parsed.timestamp)
    if (!Number.isFinite(ts) || now - ts > ttlMs || ts - now > 5_000) {
      return null
    }
    return {
      chatProjectId: typeof parsed.chatProjectId === 'string' && parsed.chatProjectId ? parsed.chatProjectId : null,
      previewProjectId:
        typeof parsed.previewProjectId === 'string' && parsed.previewProjectId ? parsed.previewProjectId : null,
      activeSpace: parsed.activeSpace === 'personal' ? 'personal' : 'repo',
      activeLeftTab: typeof parsed.activeLeftTab === 'string' && parsed.activeLeftTab ? parsed.activeLeftTab : 'brief',
      activeCanvasView:
        typeof parsed.activeCanvasView === 'string' && parsed.activeCanvasView ? parsed.activeCanvasView : null,
      activeFileId: typeof parsed.activeFileId === 'string' && parsed.activeFileId ? parsed.activeFileId : null,
      activeFilePath: typeof parsed.activeFilePath === 'string' && parsed.activeFilePath ? parsed.activeFilePath : null,
      activeFileName: typeof parsed.activeFileName === 'string' && parsed.activeFileName ? parsed.activeFileName : null,
      canvasScrollTop: Math.max(0, Number(parsed.canvasScrollTop) || 0),
      streamScrollTop: Math.max(0, Number(parsed.streamScrollTop) || 0),
      timestamp: ts,
    }
  } catch {
    return null
  }
}

export function peekReloadRestoreSnapshot({
  storage = undefined, win = typeof window !== 'undefined' ? window : null, now = Date.now(), ttlMs = RELOAD_RESTORE_TTL_MS,
} = {}) {
  const store = resolveStorage(storage, win)
  if (!store?.getItem) return null
  try {
    const raw = store.getItem(RELOAD_RESTORE_STORAGE_KEY)
    const valid = normalizeAndValidateSnapshot(raw, now, ttlMs)
    if (!valid && raw) store.removeItem?.(RELOAD_RESTORE_STORAGE_KEY)
    return valid
  } catch {
    return null
  }
}

export function consumeReloadRestoreSnapshot({
  storage = undefined, win = typeof window !== 'undefined' ? window : null, now = Date.now(), ttlMs = RELOAD_RESTORE_TTL_MS,
} = {}) {
  const store = resolveStorage(storage, win)
  if (!store?.getItem) return null
  try {
    const raw = store.getItem(RELOAD_RESTORE_STORAGE_KEY)
    store.removeItem?.(RELOAD_RESTORE_STORAGE_KEY)
    return normalizeAndValidateSnapshot(raw, now, ttlMs)
  } catch {
    return null
  }
}

export function reloadPreservingWorkspaceState({
  state,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  storage = undefined,
  canvas = null,
  now = Date.now(),
} = {}) {
  const snapshot = saveReloadRestoreSnapshot({ state, doc, win, storage, canvas, now })
  try {
    if (snapshot.chatProjectId && win?.location?.href && win?.history?.replaceState) {
      const url = new URL(win.location.href)
      if (!url.searchParams.get('project') && url.searchParams.get('standalone') !== 'preview') {
        url.searchParams.set('project', snapshot.chatProjectId)
        url.searchParams.delete('view')
        url.searchParams.delete('intake')
        win.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
      }
    }
  } catch {
    // ignore history errors in restricted WebViews
  }
  win?.location?.reload?.()
  return snapshot
}

export async function applyReloadRestoreState({
  snapshot,
  ctx = {},
  state,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
} = {}) {
  if (!snapshot || typeof snapshot !== 'object') return false
  const canvas = ctx.workspaceCanvas?.getV5Canvas?.() || win?.__v5Canvas || null
  const integration = ctx.v5Integration || win?.__v5Integration || null
  const chatPid = getChatProjectId(state)

  if (snapshot.activeSpace === 'personal') {
    if (!Array.isArray(state.personalSpaceFiles) || state.personalSpaceFiles.length === 0) {
      await ctx.refreshPersonalSpaceFiles?.().catch(() => null)
    }
    setActiveSpace('personal', state)
    const targetPersonal = snapshot.activeFileId || snapshot.activeFilePath || snapshot.activeFileName
      ? findBestMatchingFile(state.personalSpaceFiles || [], {
          fileId: snapshot.activeFileId,
          path: snapshot.activeFilePath,
          basename: snapshot.activeFileName,
        })
      : null
    if (targetPersonal && canvas?.openFile) {
      integration?.setPersonalFilePreviewActive?.(true)
      await canvas.openFile(targetPersonal, { space: 'personal', projectId: chatPid })
    } else {
      integration?.setPersonalFilePreviewActive?.(false)
    }
    integration?.sync?.()
  } else {
    let targetRepoId = chatPid
    if (
      snapshot.previewProjectId &&
      snapshot.previewProjectId !== chatPid &&
      typeof ctx.switchPreviewProject === 'function'
    ) {
      try {
        const switched = await ctx.switchPreviewProject(snapshot.previewProjectId, {
          tab: snapshot.activeLeftTab || 'brief',
        })
        if (switched) targetRepoId = snapshot.previewProjectId
      } catch {
        // stay on chat project if detached preview repo no longer exists
      }
    }

    setActiveSpace('repo', state)
    const desiredTab = snapshot.activeLeftTab || 'brief'
    const repoFiles = Array.isArray(state.previewFiles) && state.previewFiles.length > 0
      ? state.previewFiles
      : Array.isArray(state.activeFiles)
        ? state.activeFiles
        : []
    const matchedFile =
      snapshot.activeFileId || snapshot.activeFilePath || snapshot.activeFileName
        ? findBestMatchingFile(repoFiles, {
            fileId: snapshot.activeFileId,
            path: snapshot.activeFilePath,
            basename: snapshot.activeFileName,
          })
        : null

    if (desiredTab === 'swarm') {
      setActiveLeftTab('swarm', state)
      integration?.sync?.()
    } else if (desiredTab === 'versions' && canvas?.openVersions) {
      setActiveLeftTab('versions', state)
      await canvas.openVersions(targetRepoId)
    } else if (matchedFile && canvas) {
      const previewKind = detectPreviewKind(matchedFile)
      const isA4Candidate = isGotenbergDocxEligible(matchedFile) || previewKind === 'markdown'
      const preferFileViewer =
        snapshot.activeCanvasView === 'file' ||
        desiredTab === 'file' ||
        (!isA4Candidate && typeof canvas.openFile === 'function')
      state.activePreviewFile = {
        id: matchedFile.id,
        path: matchedFile.path || matchedFile.filename,
        filename: matchedFile.filename,
        previewKind,
        space: 'repo',
      }
      setActiveLeftTab('doc', state)
      if (preferFileViewer && typeof canvas.openFile === 'function') {
        await canvas.openFile(matchedFile, { space: 'repo', projectId: targetRepoId })
      } else if (typeof canvas.openRigidA4Doc === 'function') {
        await canvas.openRigidA4Doc(matchedFile, { space: 'repo', projectId: targetRepoId })
      }
    } else if (desiredTab === 'doc' && canvas?.openRigidA4Doc) {
      setActiveLeftTab('doc', state)
      await canvas.openRigidA4Doc(null, { space: 'repo', projectId: targetRepoId })
    } else if (canvas?.openBrief) {
      setActiveLeftTab('brief', state)
      await canvas.openBrief(targetRepoId)
    }
    integration?.sync?.()
  }

  const restoreScrolls = () => {
    if (snapshot.canvasScrollTop > 0) restoreActiveCanvasScrollTop(snapshot.canvasScrollTop, doc)
    if (snapshot.streamScrollTop > 0) restoreStreamScrollTop(snapshot.streamScrollTop, doc)
  }
  restoreScrolls()
  if (typeof win?.requestAnimationFrame === 'function') {
    win.requestAnimationFrame(() => restoreScrolls())
  }
  return true
}

// ---- P1: Dedicated `?standalone=preview` Direct Fast-Path ------------------------------------------------

function renderStandaloneNoticeCard(viewportEl, { title, desc, returnHref, actionLabel = '', onAction = null }) {
  if (!viewportEl) return
  const actions = []
  if (actionLabel && typeof onAction === 'function') {
    actions.push(
      makeCanvasEl('button', {
        type: 'button',
        className: 'v5-canvas-action-btn v5-canvas-return-btn',
        text: actionLabel,
        on: { click: onAction },
      }),
    )
  }
  actions.push(
    makeCanvasEl('a', {
      className: 'v5-canvas-action-btn',
      href: returnHref,
      text: '← 返回完整工作台',
    }),
  )
  const card = makeCanvasEl(
    'div',
    { className: 'v5-standalone-notice-wrap' },
    makeCanvasEl(
      'div',
      { className: 'v5-standalone-notice-card', role: 'status' },
      makeCanvasEl('h2', { className: 'v5-standalone-notice-title', text: title }),
      makeCanvasEl('p', { className: 'v5-standalone-notice-desc', text: desc }),
      makeCanvasEl('div', { className: 'v5-standalone-notice-actions' }, ...actions),
    ),
  )
  viewportEl.replaceChildren(card)
}

export function registerWindowNavHooks(win, ctx, state, returnToStorefrontLayer) {
  if (!win) return
  win.__openDemoProject = async (projectId) => ctx.openProject(projectId || state.projects[0]?.id)
  win.__enterWorkroom = () => ctx.enterWorkroomSmart()
  win.__showStorefront = () => returnToStorefrontLayer()
  win.__openFileInCanvas = (fileOrId, opts) => ctx.workspaceCanvas?.openFile(fileOrId, opts)
  win.__openAndFocus = (fileId, anchor) => ctx.workspaceCanvas?.openAndFocus(fileId, anchor)
  win.__focusTimelineEvent = (seq) => ctx.timeline.focusEvent(seq)
  win.__closeCanvas = () => ctx.workspaceCanvas?.close()
  win.__openStudioDrawer = (tab) => ctx.openStudioProgressDrawer(tab)
  win.__refreshSharedSpaces = () => ctx.refreshSharedSpaces()
  win.__openBillingModal = (tab) => ctx.openCreditsModal(tab || 'wallet')
  win.__startFromTemplate = (templateId) => ctx.startProjectFromTemplate(templateId)
  win.__startBlankProject = (title) => ctx.startBlankProject(title)
  win.__openDropIntake = () => ctx.openDropIntakeView()
  win.__switchPreviewProject = (projectId, opts) => ctx.switchPreviewProject(projectId, opts)
  win.__switchPreviewSpace = (space, opts) => ctx.switchPreviewSpace(space, opts)
  win.__archiveProject = (projectId) => ctx.handleArchiveProject(projectId)
  win.__canvasRegistry = ctx.canvasRegistry
  win.__commerceKit = ctx.commerceKit
  win.__teamBoardKit = ctx.teamBoardKit
  win.__v5Integration = ctx.v5Integration
  win.__registerCanvasPlugin = (descriptor) => ctx.canvasRegistry.registerCanvasPlugin(descriptor)
}

export function startParallelBootPrefetch({ apiClient, params, pendingRestore = null } = {}) {
  const requestedProjectId = params?.get?.('project')?.trim() || ''
  const prefetchProjectId = requestedProjectId || pendingRestore?.chatProjectId || ''
  const promise = Promise.all([
    apiClient.getDefinition(),
    apiClient.getMe(),
    prefetchProjectId
      ? Promise.all([
          apiClient.getProjectDetail(prefetchProjectId).catch(() => null),
          apiClient.getProjectMasterDoc(prefetchProjectId).catch(() => null),
          apiClient.getProjectReadme(prefetchProjectId).catch(() => null),
        ]).then(([detail, masterDoc, readme]) => ({ detail, masterDoc, readme }))
      : Promise.resolve(null),
    pendingRestore?.activeSpace === 'personal'
      ? apiClient.listPersonalSpaceFiles().catch(() => null)
      : Promise.resolve(null),
  ])
  return { requestedProjectId, prefetchProjectId, promise }
}

export async function routeInitialBootView({
  params,
  requestedProjectId,
  prefetchedProject,
  restoreSnap,
  ctx,
  state,
  apiClient,
  isDocStudioBlankProjectSupported,
  ensureStorefrontController,
  enterWorkroomLayer,
  setViewMode,
  renderStorefrontNavCta,
  el,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
} = {}) {
  const requestedIntake = params.get('intake')?.trim() || ''
  const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  const isManualDropDefault =
    storefrontEnabled &&
    isDocStudioBlankProjectSupported() &&
    state.me?.deliveryReleaseMode === 'manual_release'

  async function openProjectWithRestore(pid) {
    const matchesRestore = Boolean(restoreSnap && (!restoreSnap.chatProjectId || restoreSnap.chatProjectId === pid))
    const hasCustomRestore = Boolean(
      matchesRestore &&
        (restoreSnap.activeSpace === 'personal' ||
          restoreSnap.activeLeftTab !== 'brief' ||
          Boolean(restoreSnap.activeCanvasView && restoreSnap.activeCanvasView !== 'brief') ||
          Boolean(restoreSnap.activeFileId) ||
          (restoreSnap.previewProjectId && restoreSnap.previewProjectId !== pid)),
    )
    const prefetched = prefetchedProject?.detail?.project?.id === pid ? prefetchedProject : null
    await ctx.openProject(pid, { prefetched, suspendAutoCanvasLoad: hasCustomRestore })
    if (matchesRestore) {
      try {
        await applyReloadRestoreState({ snapshot: restoreSnap, ctx, state, doc, win })
      } finally {
        ctx.v5Integration?.setSuspendAutoCanvasLoad?.(false)
      }
    }
  }

  if (!storefrontEnabled) {
    if (isOperatorShared && (!state.me?.authenticated || state.me?.isGuest || !state.me?.isOperator)) {
      await ctx.enterWorkroomSmart()
    } else if (requestedProjectId && state.me?.authenticated) {
      try {
        await openProjectWithRestore(requestedProjectId)
      } catch {
        await ctx.enterWorkroomSmart()
      }
    } else {
      await ctx.enterWorkroomSmart()
    }
    markBootReady('workspace', doc)
  } else if (requestedIntake === 'drop') {
    await ctx.openDropIntakeView()
    markBootReady('workspace', doc)
  } else if (requestedProjectId) {
    if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
      if (apiClient.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
        el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
      }
      enterWorkroomLayer()
      setViewMode('oidc-gate')
      if (resolveSigninConfig(state.me).enabled) ctx.openIdentityDialog?.('login', { reason: '请登录后查看该项目' })
    } else if (state.me?.authenticated) {
      try {
        await openProjectWithRestore(requestedProjectId)
        await ctx.checkReturningTopupOrder()
      } catch {
        await ctx.enterWorkroomSmart()
      }
    } else {
      await ctx.enterWorkroomSmart()
    }
    markBootReady('workspace', doc)
  } else if (params.get('view') === 'new' && (state.me?.authenticated || state.me?.authMode !== 'oidc')) {
    await ctx.startFreshConsultationView()
    markBootReady('workspace', doc)
  } else if (
    (params.get('view') === 'workroom' || params.get('topupOrder') || win?.location?.hash === '#workroom') &&
    (state.me?.authenticated || state.me?.authMode !== 'oidc')
  ) {
    await ctx.enterWorkroomSmart()
    if (restoreSnap && state.activeProjectId) {
      await applyReloadRestoreState({ snapshot: restoreSnap, ctx, state, doc, win })
    }
    await ctx.checkReturningTopupOrder()
    markBootReady('workspace', doc)
  } else if (isManualDropDefault && (state.me?.authenticated || state.me?.authMode !== 'oidc')) {
    await ctx.openDropIntakeView()
    markBootReady('workspace', doc)
  } else {
    state.layer = 'storefront'
    const sf = ensureStorefrontController()
    renderStorefrontNavCta()
    sf.showStorefront({ preserveScroll: true })
    markBootReady('home', doc)
    if (!state.me?.authenticated && state.me?.authMode === 'oidc' && (params.get('view') === 'new' || params.get('view') === 'workroom' || params.get('topupOrder') || win?.location?.hash === '#workroom')) {
      ctx.openIdentityDialog?.('login')
    }
  }
}

export async function runStandalonePreviewFastPath({
  apiClient,
  state,
  doc = typeof document !== 'undefined' ? document : null,
  win = typeof window !== 'undefined' ? window : null,
  createCanvasController,
  createIdentityDialog = null,
} = {}) {
  const cfg = parseStandaloneParams()
  const returnHref = cfg.projectId ? `/?project=${encodeURIComponent(cfg.projectId)}` : '/?view=workroom'

  // 1. Immediate 0ms standalone DOM reveal — NEVER show Storefront, NEVER wait for workspace waves!
  const storefrontEl = doc?.getElementById?.('layer-storefront')
  const appEl = doc?.getElementById?.('app')
  const mountsEl = doc?.getElementById?.('v5-workroom-mounts')
  const canvasRoot = doc?.getElementById?.('v5-canvas-root')
  const subbarEl = doc?.getElementById?.('v5-canvas-subbar-mount')
  const viewportEl = doc?.getElementById?.('v5-canvas-viewport-mount')
  const toastEl = doc?.getElementById?.('v5-canvas-toast-mount')

  storefrontEl?.classList?.add?.('hidden')
  appEl?.classList?.remove?.('hidden')
  mountsEl?.classList?.remove?.('hidden')
  canvasRoot?.classList?.remove?.('hidden')
  canvasRoot?.classList?.add?.('is-canvas-fullscreen', 'v5-integrated-viewport-pane')
  doc?.body?.classList?.add?.('v5-canvas-fullscreen-mode', 'v5-canvas-standalone-mode')

  // Reparent identity dialog host onto body so 401 login sits cleanly above z-index: 950 fullscreen canvas
  const identityMount = doc?.getElementById?.('v5-shell-identity-dialog-mount')
  if (identityMount && doc?.body && identityMount.parentNode !== doc.body) {
    identityMount.classList?.add?.('v5-portal-mount')
    doc.body.appendChild?.(identityMount)
  }

  // Paint crisp solid-porcelain skeleton at 0ms; remove cleanly before v5Canvas mounts its slot
  let bootSkeletonEl = null
  const showBootSkeleton = (filename, metaLabel) => {
    if (!viewportEl) return
    bootSkeletonEl = createCanvasSkeletonEl({ filename, metaLabel, kind: 'doc' })
    bootSkeletonEl.setAttribute?.('data-boot-standalone-skeleton', '1')
    viewportEl.replaceChildren(bootSkeletonEl)
  }
  const clearBootSkeleton = () => {
    if (!bootSkeletonEl) return
    if (typeof bootSkeletonEl.remove === 'function') {
      bootSkeletonEl.remove()
    } else if (viewportEl && Array.isArray(viewportEl.childNodes)) {
      viewportEl.childNodes = viewportEl.childNodes.filter((n) => n !== bootSkeletonEl)
    }
    bootSkeletonEl = null
  }
  showBootSkeleton(
    cfg.fileId ? '正在载入独立预览…' : '文档预览',
    cfg.space === 'personal' ? '个人空间预览' : '文档独立预览',
  )
  markBootReady('standalone', doc)

  const v5Canvas =
    typeof createCanvasController === 'function'
      ? createCanvasController({
          rootEl: canvasRoot, subbarEl, viewportEl, toastEl, apiClient, skipAutoStandalone: true,
        })
      : null
  if (win && v5Canvas) win.__v5Canvas = v5Canvas
  let identityDialog = null

  async function loadTargetFile() {
    if (cfg.space === 'personal') {
      const res = await apiClient.listPersonalSpaceFiles()
      const files = Array.isArray(res?.files) ? res.files : []
      state.personalSpaceFiles = files
      setActiveSpace('personal', state)
      const hit = cfg.fileId
        ? findBestMatchingFile(files, { fileId: cfg.fileId, path: cfg.fileId, basename: cfg.fileId })
        : files[0] || null
      if (!hit) {
        bootSkeletonEl = null
        renderStandaloneNoticeCard(viewportEl, {
          title: '未找到目标个人空间文件',
          desc: '该文件可能已被移除或链接参数不完整，请返回工作台查看。',
          returnHref,
        })
        return { ok: false, reason: 'not_found' }
      }
      if (doc && hit.filename) doc.title = `${hit.filename} · 序章预览`
      clearBootSkeleton()
      await v5Canvas?.openFile?.(hit, { space: 'personal', projectId: cfg.projectId || null })
      return { ok: true, file: hit, space: 'personal' }
    }

    if (!cfg.projectId) {
      bootSkeletonEl = null
      renderStandaloneNoticeCard(viewportEl, {
        title: '缺少预览参数',
        desc: '当前独立预览链接未指定所属项目或文档，请从工作台重新打开。',
        returnHref,
      })
      return { ok: false, reason: 'missing_params' }
    }

    const res = await apiClient.listProjectFiles(cfg.projectId)
    const files = Array.isArray(res?.files) ? res.files : []
    state.activeProjectId = cfg.projectId
    state.chatProjectId = cfg.projectId
    state.previewProjectId = cfg.projectId
    state.previewFiles = files
    state.activeFiles = files
    setActiveSpace('repo', state)

    if (cfg.fileId) {
      const hit = findBestMatchingFile(files, { fileId: cfg.fileId, path: cfg.fileId, basename: cfg.fileId })
      if (!hit) {
        bootSkeletonEl = null
        renderStandaloneNoticeCard(viewportEl, {
          title: '未找到目标预览文档',
          desc: '该文件可能已更新或已被移除，请返回完整工作台查看最新文件列表。',
          returnHref,
        })
        return { ok: false, reason: 'not_found' }
      }
      if (doc && hit.filename) doc.title = `${hit.filename} · 序章预览`
      clearBootSkeleton()
      await v5Canvas?.openFile?.(hit, { space: 'repo', projectId: cfg.projectId })
      return { ok: true, file: hit, space: 'repo' }
    }

    clearBootSkeleton()
    await v5Canvas?.openBrief?.(cfg.projectId, { force: true })
    return { ok: true, file: null, space: 'repo' }
  }

  async function openCleanAuthPrompt() {
    try {
      state.me = await apiClient.getMe()
    } catch {
      state.me = { authenticated: false, authMode: 'local_account' }
    }
    const openDialog = () => {
      if (!identityDialog && typeof createIdentityDialog === 'function') {
        identityDialog = createIdentityDialog({
          mountEl: identityMount,
          doc,
          authApi: apiClient,
          onAuthSuccess: async () => {
            identityDialog?.close?.()
            showBootSkeleton('登录成功，正在载入文档…', '独立预览')
            try {
              await loadTargetFile()
            } catch (retryErr) {
              bootSkeletonEl = null
              renderStandaloneNoticeCard(viewportEl, {
                title: '文档加载失败',
                desc: retryErr?.message || '请稍后重试或返回工作台。',
                returnHref,
              })
            }
          },
        })
      }
      identityDialog?.open?.('login', { reason: '请登录后查看此独立预览文档' })
    }
    bootSkeletonEl = null
    renderStandaloneNoticeCard(viewportEl, {
      title: '需要登录以查看此文档',
      desc: '该文档属于受保护的工作空间，请完成登录后自动载入预览内容。',
      returnHref,
      actionLabel: '立即登录',
      onAction: openDialog,
    })
    openDialog()
  }

  try {
    return await loadTargetFile()
  } catch (err) {
    if (err?.status === 401) {
      await openCleanAuthPrompt()
      return { ok: false, reason: 'unauthorized' }
    }
    renderStandaloneNoticeCard(viewportEl, {
      title: '文档加载失败',
      desc: err?.message || '无法加载目标文档，请返回工作台重试。',
      returnHref,
    })
    return { ok: false, reason: 'error', error: err }
  }
}
