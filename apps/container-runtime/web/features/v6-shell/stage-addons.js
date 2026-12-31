// Stage 1 Desktop Add-Ons Composer (`v6-shell/stage-addons.js`).
// Wires Whole-Chat-Area Drag & Drop Direct Intake and Right-Mid Personalization Drawer into `v6-shell`.

import { createChatDropIntakeController } from './chat-drop-intake.js'
import { createPendingBellController } from './pending-bell.js'
import { createPersonalizationDrawerController } from './personalization-drawer.js'

export function createV6StageAddons({
  mountsEl = null,
  stageEl = null,
  doc = null,
  win = null,
  ctx = {},
  opts = {},
  getActiveView = () => 'chat',
  onSelectProject = null,
  onSetChatView = null,
  onSync = null,
} = {}) {
  const chatDropIntake = createChatDropIntakeController({
    hostEl: stageEl,
    stageEl,
    doc,
    win,
    ctx,
    isEnabled: () => getActiveView() === 'chat',
    ...(opts.chatDropOpts || {}),
    onLanded: (info) => {
      opts.chatDropOpts?.onLanded?.(info)
      onSync?.()
    },
  })

  const personalizationCtrl = createPersonalizationDrawerController({
    hostEl: mountsEl,
    doc,
    ctx,
    handleEscape: false,
    ...(opts.personalizationOpts || {}),
    onSaved: (view) => {
      opts.personalizationOpts?.onSaved?.(view)
      onSync?.()
    },
  })

  const hasRealDoc = !opts.doc || (typeof document !== 'undefined' && opts.doc === document)
  const hasRealWin = !opts.win || (typeof window !== 'undefined' && opts.win === window)
  const isBrowserRuntime =
    hasRealDoc && hasRealWin && typeof window !== 'undefined' && typeof fetch === 'function'
  const explicitAutoFetch =
    opts.autoFetchPendingDecisions !== undefined
      ? Boolean(opts.autoFetchPendingDecisions)
      : opts.autoFetchPending !== undefined
        ? Boolean(opts.autoFetchPending)
        : undefined
  const pendingBellCtrl = createPendingBellController({
    doc,
    win,
    fetchPendingFn: opts.fetchPendingDecisionsFn || null,
    allowDefaultFetch: isBrowserRuntime,
    autoFetch:
      explicitAutoFetch !== undefined
        ? explicitAutoFetch
        : Boolean(opts.fetchPendingDecisionsFn || isBrowserRuntime),
    onSelectProject,
    onSetChatView,
    onSync,
  })

  function mount() {
    chatDropIntake.mount()
    personalizationCtrl.mount()
    pendingBellCtrl.mount()
  }

  function destroy() {
    pendingBellCtrl.destroy()
    chatDropIntake.destroy()
    personalizationCtrl.destroy()
  }

  return {
    mount,
    destroy,
    openPersonalization: (e) => personalizationCtrl.openDrawer(e),
    closePersonalization: () => personalizationCtrl.closeDrawer(),
    getPersonalizationOpen: () => personalizationCtrl.isOpen(),
    getChatDropIntake: () => chatDropIntake,
    refreshPendingDecisions: (o) => pendingBellCtrl.refresh(o),
    isPendingDecisionsLoading: () => pendingBellCtrl.isLoading(),
    jumpToPendingDecision: (item) => pendingBellCtrl.jumpToDecision(item),
  }
}
