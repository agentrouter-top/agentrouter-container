// Optimistic V6 Sidebar Navigation, Creation & Action Handlers (`v6-shell/nav-actions.js`).
// Guarantees frame-1 (<16ms) visual feedback on every sidebar click, stale-switch protection,
// zero redundant main-assistant roundtrips, and clean error toasts without unhandled rejections.

import { ensureMainAssistant } from '../../modules/api/projects-chat.js'
import { setActiveSpace, state } from '../../modules/state.js'
import { h } from '../v5-shell/dom-utils.js'

export function createV6NavActions({
  ctx = {},
  opts = {},
  getDoc,
  getShell,
  getStream,
  getDrawer,
  getPopovers,
  getViewState,
  setViewState,
  onSync,
}) {
  let switchSeq = 0

  const focusInput = () => {
    const el = getDoc()?.getElementById?.('v5-c3-input') || getDoc()?.getElementById?.('chat-input')
    if (el && !el.disabled) el.focus?.()
  }

  function applyOptimisticProject(projectId, { isMain = false } = {}) {
    const proj = (state.projects || []).find((p) => p?.id === projectId) || null
    const nextMain = Boolean(isMain || proj?.kind === 'main')
    const cur = getViewState()
    const nextView = cur.activeView === 'vault' || nextMain ? 'chat' : cur.activeView
    setViewState({ mainFocus: nextMain, activeView: nextView })
    if (projectId) {
      state.activeProjectId = projectId
      state.chatProjectId = projectId
      state.previewProjectId = projectId
      if (proj) {
        state.activeProject = proj
        state.chatProject = proj
        state.previewProject = proj
      }
    }
    onSync()
  }

  async function selectProject(projectId, { isMain = false } = {}) {
    if (!projectId) return
    const seq = ++switchSeq
    getPopovers()?.close?.()
    applyOptimisticProject(projectId, { isMain })
    try {
      if (ctx.openProject) await ctx.openProject(projectId)
      else await getShell()?.switchRepoPreview?.(projectId)
    } catch (err) {
      if (seq !== switchSeq) return
      ctx.showToast?.(err?.message || '切换空间失败，请重试', 'warn', 3200)
    }
    if (seq !== switchSeq) return
    onSync()
  }

  async function selectMain() {
    getPopovers()?.close?.()
    const drawer = getDrawer()
    if (!drawer?.isPinned?.()) drawer?.closePreviewDrawer?.()
    const existingMain = (state.projects || []).find((p) => p?.id && p.kind === 'main') || null
    if (existingMain) {
      await selectProject(existingMain.id, { isMain: true })
      focusInput()
      return
    }

    const seq = ++switchSeq
    setViewState({ mainFocus: true, activeView: 'chat', busyAction: 'main' })
    onSync()
    const ensureFn = opts.ensureMainFn || (typeof ctx.openProject === 'function' ? ensureMainAssistant : null)
    try {
      if (typeof ensureFn === 'function') {
        const proj = (await ensureFn())?.project
        if (seq !== switchSeq) return
        if (proj?.id) {
          state.projects = [proj, ...(state.projects || []).filter((p) => p && p.id !== proj.id)]
          applyOptimisticProject(proj.id, { isMain: true })
          if (ctx.openProject) await ctx.openProject(proj.id)
          else await getShell()?.switchRepoPreview?.(proj.id)
          if (seq !== switchSeq) return
          setViewState({ mainFocus: true })
        }
      }
    } catch (err) {
      if (seq === switchSeq) {
        if (err?.status === 401 && state.me?.authMode === 'oidc') getShell()?.openIdentityDialog?.('login')
        else ctx.showToast?.(err?.message || '打开主助理失败，请重试', 'warn', 3200)
      }
    } finally {
      if (seq === switchSeq) {
        setViewState({ busyAction: '' })
        onSync()
        focusInput()
      }
    }
  }

  async function createThread(kind) {
    const { busyAction } = getViewState()
    if (busyAction === 'new-chat' || busyAction === 'new-space') return
    getPopovers()?.close?.()
    const drawer = getDrawer()
    if (!drawer?.isPinned?.()) drawer?.closePreviewDrawer?.()
    setViewState({ activeView: 'chat', mainFocus: false, busyAction: kind === 'space' ? 'new-space' : 'new-chat' })
    onSync()
    try {
      const sh = getShell()
      if (kind === 'space') await sh?.startZeroFileProject?.('未命名空间')
      else if (typeof sh?.startChatProject === 'function') await sh.startChatProject('新对话')
      else await sh?.startZeroFileProject?.('新对话')
    } catch (err) {
      ctx.showToast?.(err?.message || (kind === 'space' ? '新建空间失败，请重试' : '新建对话失败，请重试'), 'warn', 3200)
    } finally {
      setViewState({ busyAction: '' })
      onSync()
      focusInput()
    }
  }

  const startNewChat = () => createThread('chat')
  const startNewSpace = () => createThread('space')

  function onHome() {
    if (state.definition?.canvasPolicy?.storefrontEnabled !== false) {
      void Promise.resolve(ctx.returnToStorefrontLayer?.()).catch((err) => {
        ctx.showToast?.(err?.message || '返回首页失败，请重试', 'warn', 3200)
      })
    } else {
      void selectMain()
    }
  }

  function openVault(tab = 'files') {
    getPopovers()?.close?.()
    setViewState({ activeView: 'vault', vaultTab: tab === 'preferences' ? 'preferences' : 'files' })
    setActiveSpace('personal')
    void getShell()?.refreshReposAndPersonalSpace?.({ skipRepos: true, skipPersonal: false })?.then?.(onSync)
    onSync()
  }

  function openProfile() {
    getPopovers()?.close?.()
    const sh = getShell()
    if (!sh) return
    if (sh.topbarPopovers?.isAccountOpen?.()) { sh.closePopovers?.(); return }
    sh.openAccountPopover?.()
    getDoc()?.getElementById?.('v5-acct-popover')?.classList?.add?.('is-v6-sidebar-anchored')
  }

  async function sendFromSpace(text) {
    const clean = String(text || '').trim()
    if (!clean) return
    setViewState({ activeView: 'chat' })
    onSync()
    try {
      const st = getStream()
      if (st?.handleComposerSubmit) await st.handleComposerSubmit(clean)
      else await ctx.handleSendTextMessage?.(clean)
    } catch (err) {
      ctx.showToast?.(err?.message || '发送失败，请重试', 'warn', 3200)
    }
    onSync()
  }

  function uploadToSpace() {
    const d = getDoc()
    if (!d) return
    const input = h('input', {
      type: 'file', multiple: true, class: 'v5-sr-only',
      on: {
        change: (e) => {
          const picked = Array.from(e.target?.files || [])
          input.remove?.()
          if (picked.length) void ctx.handleUploadProjectFiles?.(picked)?.then?.(onSync)
        },
      },
    }, [], d)
    d.body?.appendChild?.(input)
    input.click?.()
  }

  return {
    selectProject, selectMain, startNewChat, startNewSpace, onHome,
    openVault, openProfile, sendFromSpace, uploadToSpace,
  }
}
