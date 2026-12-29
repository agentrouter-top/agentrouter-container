// C3 Composer, Chat-First Mode Control, Slash Palette & Draft Restore Wiring (`v5-stream`).

import { getChatProjectId } from '../../modules/state.js'
import { resolveEffectiveWorkMode, resolveRecipeWorkModes } from '../../modules/work-modes/model.js'
import { createWorkModeSwitcherController } from '../../modules/work-modes/ui.js'
import { createC3Composer } from './c3-composer.js'
import { COLLABORATION_MODE_AUTONOMOUS, createChatModeControl } from './chat-mode-control.js'
import { createSlashPalette } from './slash-palette.js'
import { dispatchXuZhangEvent } from './stream-turn-state.js'

export function createStreamComposerCluster({
  composerMount,
  doc,
  win,
  state,
  draftStore,
  submitCtrl,
  r1Rating,
  transcribeVoice,
  onVoiceNotice,
  onCaptureClick,
  onFilesPicked,
  onRemoveFile,
  onSelectWorkMode,
  isComposerDisabled,
  syncFromState,
}) {
  let c3Composer = null
  let slashPalette = null
  let chatModeControl = null
  let workModeSwitcher = null
  let lastComposerTone = 'project'

  function restoreDraftForProject(projectId) {
    if (!c3Composer || !projectId) return false
    const tone = c3Composer.getTone()
    return draftStore.restoreIfEmpty({
      projectId,
      tone,
      composer: c3Composer,
      disabled: isComposerDisabled(),
      legacyInputEl: doc.getElementById?.('chat-input') || null,
      onSynced: (draft) => slashPalette?.syncFromText(draft, { enabled: tone === 'project' }),
    })
  }

  const resolvedCaptureClick =
    onCaptureClick === false
      ? null
      : typeof onCaptureClick === 'function'
        ? onCaptureClick
        : submitCtrl.regionCapture
          ? () => submitCtrl.regionCapture.open()
          : null

  c3Composer = composerMount
    ? createC3Composer({
        mountEl: composerMount,
        doc,
        win,
        voiceEnabled: Boolean(state.me?.voiceTranscribeEnabled && getChatProjectId(state)),
        getVoiceProjectId: () => getChatProjectId(state),
        onTranscribeVoice: transcribeVoice,
        onVoiceNotice,
        onSubmit: submitCtrl.handleComposerSubmit,
        onStop: submitCtrl.handleStopRequest,
        onKeyDown: (e) => Boolean(slashPalette?.handleKeyDown(e)),
        onInputChange: (val) => {
          const tone = c3Composer?.getTone?.() || 'project'
          slashPalette?.syncFromText(val, { enabled: tone === 'project' })
          draftStore.scheduleSave(getChatProjectId(state), val, tone)
        },
        onToneChange: (nextTone) => {
          const pid = getChatProjectId(state)
          const currentTone = nextTone || c3Composer?.getTone?.() || 'project'
          if (currentTone !== lastComposerTone) {
            draftStore.flush()
            if (c3Composer && draftStore.matchesSaved(pid, lastComposerTone, c3Composer.getValue())) {
              c3Composer.setValue('')
              const legacyInput = doc.getElementById?.('chat-input')
              if (legacyInput) legacyInput.value = ''
            }
            draftStore.dismissWhisper()
            lastComposerTone = currentTone
            restoreDraftForProject(pid)
          }
          syncFromState()
        },
        onEscape: () => {
          if (workModeSwitcher?.isOpen?.()) {
            workModeSwitcher.close({ restoreFocus: true })
            return true
          }
          return Boolean(r1Rating?.handleEscape())
        },
        onCaptureClick: resolvedCaptureClick,
        onFilesPicked: (picked) => {
          onFilesPicked?.(picked)
          syncFromState()
        },
        onRemoveFile: (idx, file) => {
          onRemoveFile?.(idx, file)
          syncFromState()
        },
        onClearQuote: () => {
          state.activeQuote = null
          dispatchXuZhangEvent(win, 'ar:quote-cleared', {})
          syncFromState()
        },
      })
    : null
  lastComposerTone = c3Composer?.getTone?.() || 'project'

  chatModeControl = c3Composer
    ? createChatModeControl({
        bannerMountEl: c3Composer.chatModeBannerSlotEl,
        toggleMountEl: c3Composer.chatModeBarSlotEl,
        doc,
        mode: submitCtrl.getActiveCollaborationMode(),
        disabled: isComposerDisabled() || !getChatProjectId(state),
        saving: submitCtrl.isSavingCollaborationMode(),
        visible: Boolean(getChatProjectId(state)) && c3Composer.getTone() === 'project',
        onSelectMode: (nextMode) => submitCtrl.handleCollaborationModeChange(nextMode),
        onConfirmAlign: () =>
          submitCtrl.handleCollaborationModeChange(COLLABORATION_MODE_AUTONOMOUS, { sendConfirmCue: true }),
      })
    : null

  workModeSwitcher = c3Composer?.workModeBarSlotEl
    ? createWorkModeSwitcherController({
        hostEl: c3Composer.workModeBarSlotEl,
        doc,
        win,
        idPrefix: 'v5',
        getModes: () => {
          const pid = getChatProjectId(state)
          if (!pid || (c3Composer && c3Composer.getTone() !== 'project')) return []
          return resolveRecipeWorkModes(state.definition, state.me)
        },
        getActiveModeId: () => {
          const modes = resolveRecipeWorkModes(state.definition, state.me)
          return (
            resolveEffectiveWorkMode(modes, {
              activeProject: state.activeProject,
              selectedWorkModeId: state.selectedWorkModeId,
            })?.id || null
          )
        },
        isDisabled: () => isComposerDisabled() || !getChatProjectId(state),
        onSelectMode: (mode) => onSelectWorkMode?.(mode),
      })
    : null

  slashPalette = c3Composer
    ? createSlashPalette({
        anchorEl: c3Composer.anchorEl,
        whisperMountEl: c3Composer.whisperHostEl,
        doc,
        onSelectCommand: (item) => {
          const pid = getChatProjectId(state)
          const tone = c3Composer.getTone()
          if (item.localOnly) {
            c3Composer.setValue('', { focus: true })
            const legacyInput = doc.getElementById?.('chat-input')
            if (legacyInput) legacyInput.value = ''
            draftStore.clear(pid, tone)
            r1Rating?.trigger({ trigger: 'slash_feedback' })
            syncFromState()
            return
          }
          const current = String(c3Composer.getValue() || '')
          const rest = current.replace(/^\/[a-zA-Z0-9_:-]*\s*/, '')
          const nextValue = rest ? `${item.cmd} ${rest}` : `${item.cmd} `
          c3Composer.setValue(nextValue, { focus: true })
          const legacyInput = doc.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = nextValue
          draftStore.scheduleSave(pid, nextValue, tone)
        },
        onFeedbackAction: () => {
          c3Composer.setValue('', { focus: true })
          const legacyInput = doc.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = ''
          draftStore.clear(getChatProjectId(state), c3Composer.getTone())
          r1Rating?.trigger({ trigger: 'slash_feedback' })
          syncFromState()
        },
      })
    : null

  function handleProjectSwitchCleanup(prevProjectId) {
    const tone = c3Composer?.getTone?.() || 'project'
    draftStore.flush()
    if (c3Composer && prevProjectId && draftStore.matchesSaved(prevProjectId, tone, c3Composer.getValue())) {
      c3Composer.setValue('')
      const legacyInput = doc.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = ''
    }
    draftStore.dismissWhisper()
    c3Composer?.voiceDictation?.cancelActive?.()
  }

  return {
    c3Composer,
    chatModeControl,
    workModeSwitcher,
    slashPalette,
    restoreDraftForProject,
    handleProjectSwitchCleanup,
  }
}
