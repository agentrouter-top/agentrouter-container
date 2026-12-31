// Stage 1 Desktop Add-Ons Composer (`v6-shell/stage-addons.js`).
// Wires Whole-Chat-Area Drag & Drop Direct Intake and Right-Mid Personalization Drawer into `v6-shell`.

import { createChatDropIntakeController } from './chat-drop-intake.js'
import { createPersonalizationDrawerController } from './personalization-drawer.js'

export function createV6StageAddons({
  mountsEl = null,
  stageEl = null,
  doc = null,
  win = null,
  ctx = {},
  opts = {},
  getActiveView = () => 'chat',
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

  function mount() {
    chatDropIntake.mount()
    personalizationCtrl.mount()
  }

  function destroy() {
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
  }
}
