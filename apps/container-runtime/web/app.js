// Product 2 V1 Storefront & Private Atelier Workroom — Thin Coordinator Entry Module.
// Integrates Layer 1 Storefront (Hero TeamWork Motion + Cosmos Gallery) with Layer 2 Container Workroom
// over /api/container/v1/* HTTP & SSE, preserving 100% of container-runtime behavior + PR #7 usage quota hooks.

import * as api from './modules/api.js'
import {
  DEFAULT_MAX_FILE_BYTES,
  extractFilesFromDataTransfer,
  extractFilesFromInputFileList,
  formatUploadFailureSummary,
} from './modules/folder-drop.js'
import {
  describeSelectedFiles,
  renderAccountSection,
  renderProjectSwitcher,
  renderQuickUploadView,
  renderVaultContent,
} from './modules/account-drawer.js'
import { renderUnifiedBillingModal } from './modules/billing-modal.js'
import { renderInteractiveCard } from './modules/cards.js'
import { renderQuotaBanner, renderQuotaDrawerSection } from './modules/quota.js'
import {
  computeFrontdeskWaiting,
  deriveConsultTitleFromText,
  deriveStageDisplayLabel,
  formatBytes,
  formatTime,
  formatYuanShort,
  getActiveStagedAnnotations,
  getActiveStagedFiles,
  getUsageSummary,
  hasActiveMonthlyPass,
  hasPostStarterDeliverables,
  isBillingEnabled,
  isBlankProject,
  isManualReleaseProject,
  isNonChatEventKind,
  isPaygContainer,
  isProjectClosed,
  isProjectQuotaBlocked,
  isSubstantiveAgentReply,
  isUploadLocked,
  isZeroCostContainer,
  state,
} from './modules/state.js'
import {
  STARTER_TEMPLATES,
  buildStarterTemplateSeed,
  countTemplatePlaceholders,
  getStarterTemplateById,
} from './modules/templates.js'
import { createStorefrontController, selectReturningUserState } from './modules/storefront.js'
import {
  renderFrontdeskStatus,
  renderStudioProgressDrawer,
  renderStudioStrip,
} from './modules/studio-status.js'
import {
  deriveTeamState,
  renderCoordinatorReceiptCard,
  renderLiveOpsFeed,
  renderLiveTeamBar,
  resolveSpecialistDirectory,
  sanitizeCustomerText,
} from './modules/team-ops.js'
import {
  isVoiceAttachment,
  renderVoiceBubble,
  stopActiveVoicePlayback,
} from './modules/voice-bubble.js'
import { createVoiceRecorder } from './modules/voice-recorder.js'
import {
  attachGlobalSpaceDropController,
  countVisibleProjectFiles,
  createWorkspaceCanvasController,
  getFileExtension,
  isCanvasPreviewableFile,
  registerCanvasViewer,
} from './modules/workspace-canvas.js'
import { registerDocumentViewers } from './modules/viewers/doc-canvas-viewer.js'
import { registerOpsViewers } from './modules/viewers/ops-canvas-viewer.js'
import { registerSheetViewers } from './sheet-canvas-viewer.js'
import { createFinanceStorefrontAdapter } from './modules/finance-storefront.js'

const el = (id) => document.getElementById(id)

let voiceRecorder = null
let storefront = null
let financeStorefront = null
let workspaceCanvas = null
let globalDropController = null
let sendingMessage = false
let timelineFocusTimer = null
let fallbackPollTimer = null
let fallbackPollInFlight = false
let lastToastMessage = ''
let lastToastAt = 0
let spaceNoticeTimer = null
let topbarSpacePulseTimer = null
let seenTimelineProjectId = null
const seenTimelineEventKeys = new Set()
let dropIntakeFiles = []
let dropIntakeSubmitting = false
let dropIntakeScanning = false
let dropIntakeScanNoticeTimer = null
let pendingInviteCode = ''
let inlineRenaming = false
const LAST_PROJECT_STORAGE_KEY = 'ar_last_active_project_id'
const STAGED_FILES_STORAGE_KEY = 'ar_staged_files_v1'

function hydrateStagedFilesFromSession() {
  try {
    const raw = window.sessionStorage?.getItem(STAGED_FILES_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state.stagedFilesByProject = parsed
    }
  } catch {
    // ignore storage errors
  }
}

function persistStagedFilesToSession() {
  try {
    window.sessionStorage?.setItem(
      STAGED_FILES_STORAGE_KEY,
      JSON.stringify(state.stagedFilesByProject || {}),
    )
  } catch {
    // ignore storage errors
  }
}

function stageUploadedFilesForProject(projectId, uploadedFiles) {
  if (!projectId || !Array.isArray(uploadedFiles) || uploadedFiles.length === 0) return
  const existing = Array.isArray(state.stagedFilesByProject[projectId])
    ? [...state.stagedFilesByProject[projectId]]
    : []
  const seen = new Set(existing.map((f) => f.id))
  for (const f of uploadedFiles) {
    if (!f?.id || seen.has(f.id)) continue
    seen.add(f.id)
    existing.push({
      id: f.id,
      filename: f.filename || f.path || f.id,
      bytes: Number(f.bytes || 0),
      area: f.area || 'inputs',
    })
  }
  state.stagedFilesByProject[projectId] = existing
  persistStagedFilesToSession()
}

function clearStagedFilesForProject(projectId) {
  if (!projectId) return
  if (state.stagedFilesByProject && state.stagedFilesByProject[projectId]) {
    delete state.stagedFilesByProject[projectId]
    persistStagedFilesToSession()
  }
}

/**
 * Hide the staged-context chip row for this project.
 *
 * The composer `×` is LOCAL-ONLY ("收起待处理提示（不删除文件或标记）"): it must never touch the user's
 * annotations on the server. Only the explicit sheet-canvas 「清空」 passes `{ persist: true }`, which also
 * marks those row-flags `dismissed` server-side.
 */
async function dismissStagedContextForProject(projectId, opts = {}) {
  if (!projectId) return
  const persist = opts.persist === true
  clearStagedFilesForProject(projectId)
  const activeAnns = getActiveStagedAnnotations(projectId)
  if (activeAnns.length > 0) {
    const prev = Array.isArray(state.dismissedStagedAnnotationIdsByProject[projectId])
      ? state.dismissedStagedAnnotationIdsByProject[projectId]
      : []
    state.dismissedStagedAnnotationIdsByProject[projectId] = Array.from(
      new Set([...prev, ...activeAnns.map((a) => a.id)]),
    )
    if (persist) {
      for (const ann of activeAnns) {
        ann.status = 'dismissed'
      }
      workspaceCanvas?.setAnnotations(state.annotations)
      await Promise.allSettled(
        activeAnns.map((ann) => api.updateAnnotation(projectId, ann.id, { status: 'dismissed' })),
      )
    }
  }
  state.stagedPreviewOpen = false
  renderComposerStagedBar()
  if (state.viewMode === 'workroom') {
    renderTimeline()
  }
}

function renderComposerStagedBar() {
  const bar = el('composer-staged-bar')
  if (!bar) return
  const projectId = state.activeProjectId
  if (!projectId || state.viewMode !== 'workroom' || isProjectClosed(state.activeProject)) {
    bar.classList.add('hidden')
    bar.textContent = ''
    return
  }
  const stagedAnns = getActiveStagedAnnotations(projectId)
  const stagedFiles = getActiveStagedFiles(projectId)
  if (stagedAnns.length === 0 && stagedFiles.length === 0) {
    state.stagedPreviewOpen = false
    bar.classList.add('hidden')
    bar.textContent = ''
    return
  }

  bar.classList.remove('hidden')
  bar.textContent = ''

  const row = document.createElement('div')
  row.className = 'composer-staged-row'

  const left = document.createElement('div')
  left.className = 'composer-staged-left'

  const isSheetRecipe = state.definition?.canvasPluginId === 'sheet'

  if (!isSheetRecipe || stagedFiles.length > 0) {
    const label = document.createElement('span')
    label.className = 'composer-staged-label'
    const dot = document.createElement('span')
    dot.className = 'composer-staged-dot'
    dot.setAttribute('aria-hidden', 'true')
    const lblTxt = document.createElement('span')
    lblTxt.textContent = '待处理：'
    label.append(dot, lblTxt)
    left.appendChild(label)
  }

  if (stagedAnns.length > 0) {
    const annChip = document.createElement('button')
    annChip.type = 'button'
    annChip.id = 'btn-staged-annotations-chip'
    annChip.className = `composer-staged-chip${state.stagedPreviewOpen ? ' is-active' : ''}`
    annChip.textContent = isSheetRecipe
      ? `已暂存 ${stagedAnns.length} 条待核流水 · 随消息发送`
      : `${stagedAnns.length} 处文档标记`
    annChip.title = '点击展开或收起待处理标记详情'
    annChip.addEventListener('click', () => {
      state.stagedPreviewOpen = !state.stagedPreviewOpen
      renderComposerStagedBar()
    })
    left.appendChild(annChip)
  }

  if (stagedFiles.length > 0) {
    const fileChip = document.createElement('button')
    fileChip.type = 'button'
    fileChip.id = 'btn-staged-files-chip'
    fileChip.className = `composer-staged-chip${state.stagedPreviewOpen ? ' is-active' : ''}`
    fileChip.textContent = `${stagedFiles.length} 份新资料`
    fileChip.title = '点击展开或收起已暂存资料列表'
    fileChip.addEventListener('click', () => {
      state.stagedPreviewOpen = !state.stagedPreviewOpen
      renderComposerStagedBar()
    })
    left.appendChild(fileChip)
  }

  const actions = document.createElement('div')
  actions.className = 'composer-staged-actions'

  if (!isSheetRecipe || stagedFiles.length > 0) {
    const dispatchBtn = document.createElement('button')
    dispatchBtn.type = 'button'
    dispatchBtn.id = 'btn-staged-dispatch'
    dispatchBtn.className = 'composer-staged-dispatch-btn'
    dispatchBtn.textContent = isSheetRecipe ? '提交复核' : '一并交给团队'
    dispatchBtn.disabled = sendingMessage || isProjectQuotaBlocked(state.activeProject)
    dispatchBtn.addEventListener('click', () => {
      const draftText = el('chat-input')?.value || ''
      void handleSendTextMessage(draftText, { forceStagedDispatch: true })
    })
    actions.append(dispatchBtn)
  }

  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.id = 'btn-staged-clear'
  clearBtn.className = 'composer-staged-clear-btn'
  clearBtn.setAttribute('aria-label', '暂不附带这些待处理项')
  clearBtn.title = '收起待处理提示（不删除文件或标记）'
  clearBtn.textContent = '×'
  clearBtn.addEventListener('click', () => {
    void dismissStagedContextForProject(projectId, { persist: false })
  })

  actions.append(clearBtn)
  row.append(left, actions)
  bar.appendChild(row)

  if (state.stagedPreviewOpen) {
    const preview = document.createElement('div')
    preview.className = 'composer-staged-preview'
    const allItems = [
      ...stagedAnns.map((ann) => ({
        tag: ann.presetLabel || '标记',
        text: (() => {
          const snippet =
            ann.anchor?.locator?.exact ||
            ann.anchor?.locator?.sectionTitle ||
            (isSheetRecipe ? '待核流水' : '文档标记')
          return ann.comment ? `${snippet} — ${ann.comment}` : snippet
        })(),
      })),
      ...stagedFiles.map((f) => ({
        tag: '新资料',
        text: f.bytes ? `${f.filename} (${formatBytes(f.bytes)})` : f.filename,
      })),
    ]
    const maxVisible = 4
    for (const entry of allItems.slice(0, maxVisible)) {
      const item = document.createElement('div')
      item.className = 'composer-staged-preview-item'
      const tag = document.createElement('span')
      tag.className = 'composer-staged-preview-tag'
      tag.textContent = entry.tag
      const txt = document.createElement('span')
      txt.className = 'composer-staged-preview-text'
      txt.textContent = entry.text
      item.append(tag, txt)
      preview.appendChild(item)
    }
    if (allItems.length > maxVisible) {
      const more = document.createElement('div')
      more.className = 'composer-staged-preview-more'
      more.textContent = `另有 ${allItems.length - maxVisible} 项待处理（发送后将一并提交给团队）`
      preview.appendChild(more)
    }
    bar.appendChild(preview)
  }
}

function isAiGateOrCircuitBreakerError(err) {
  const code = err?.code
  return (
    code === 'AI_ACCESS_REQUIRES_INVITE' ||
    code === 'CONCURRENT_TURN_ACTIVE' ||
    code === 'RATE_LIMIT_EXCEEDED' ||
    code === 'DAILY_QUOTA_EXCEEDED' ||
    code === 'SITE_DAILY_BUDGET_REACHED'
  )
}

function isQuotaGateError(err) {
  const code = err?.code
  return (
    code === 'member_monthly_limit_reached' ||
    code === 'project_quota_hard_cap' ||
    code === 'insufficient_credits_for_quota' ||
    code === 'insufficient_credits_for_overage' ||
    code === 'insufficient_credits' ||
    code === 'member_disabled'
  )
}

function openAiGateModal(message = '') {
  const modal = el('ai-gate-modal')
  if (!modal) return
  const desc = el('ai-gate-desc')
  if (desc && message) {
    desc.textContent = message
  }
  const errEl = el('ai-gate-error')
  if (errEl) {
    errEl.textContent = ''
    errEl.classList.add('hidden')
  }
  modal.classList.remove('hidden')
  const codeInput = el('ai-gate-code-input')
  if (codeInput) {
    codeInput.value = pendingInviteCode || ''
    setTimeout(() => codeInput.focus(), 40)
  }
}

async function ensureAiAccessBeforeAction() {
  if (!state.me?.aiAccess || state.me.aiAccess.allowed !== false) {
    return true
  }
  if (pendingInviteCode) {
    try {
      await ensureGuestAuthenticated()
      const res = await api.redeemInviteCode(pendingInviteCode)
      if (state.me && res?.aiAccess) {
        state.me.aiAccess = res.aiAccess
      }
      pendingInviteCode = ''
      stripInviteQueryParam()
      el('drop-intake-invite-pill')?.classList.add('hidden')
      if (state.me?.aiAccess?.allowed !== false) {
        showToast('邀请码已自动生效，权限已解锁', 'ok', 3400)
        return true
      }
    } catch (err) {
      openAiGateModal(err?.message || 'URL 中的邀请码无效或已过期，请核对后重试')
      const errEl = el('ai-gate-error')
      if (errEl && err?.message) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
      return false
    }
  }
  openAiGateModal(
    state.me?.isGuest
      ? '当前工作空间仅向已登录授权账号或受邀用户开放协作，请先登录账号或输入邀请码。'
      : '当前账号尚未开通协作权限，请输入邀请码或完成账户充值后继续使用。',
  )
  return false
}

function stripInviteQueryParam() {
  if (typeof window === 'undefined' || !window.history?.replaceState) return
  try {
    const url = new URL(window.location.href)
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite')
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
    }
  } catch {
    // ignore
  }
}

function closeAiGateModal() {
  el('ai-gate-modal')?.classList.add('hidden')
}

const TIMELINE_ANNOTATION_STATUS_LABELS = {
  open: '待处理',
  triaged: '已受理',
  in_progress: '修订中',
  resolved: '已解决',
  dismissed: '已忽略',
}

function getAnnotationList() {
  if (!Array.isArray(state.annotations)) state.annotations = []
  return state.annotations
}

function upsertProjectAnnotation(annotation) {
  if (!annotation || !annotation.id) return
  const list = getAnnotationList()
  const idx = list.findIndex((a) => a.id === annotation.id)
  if (idx >= 0) {
    list[idx] = annotation
  } else {
    list.push(annotation)
  }
}

function resolveAnnotationPresetTone(presetId) {
  const presets = state.definition?.annotationPresets || []
  const hit = presets.find((p) => p.id === presetId)
  if (hit?.tone) return hit.tone
  if (presetId === 'verify' || presetId === 'verify_fact') return 'warn'
  if (presetId === 'flag_risk' || presetId === 'risk_flag') return 'danger'
  if (presetId === 'approve' || presetId === 'confirm_ok') return 'success'
  if (presetId === 'need_evidence') return 'neutral'
  return 'accent'
}

const timeline = {
  focusEvent(seq) {
    const targetSeq = Number(seq)
    if (!Number.isFinite(targetSeq) || targetSeq <= 0) return false
    if (window.innerWidth < 1024 && workspaceCanvas?.isOpen()) {
      workspaceCanvas.close()
    }
    const rowEl = document.querySelector(`#timeline [data-event-seq="${targetSeq}"]`)
    if (!rowEl) return false
    rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
    rowEl.classList.remove('is-timeline-focus')
    void rowEl.offsetWidth
    rowEl.classList.add('is-timeline-focus')
    if (timelineFocusTimer) clearTimeout(timelineFocusTimer)
    timelineFocusTimer = setTimeout(() => {
      rowEl.classList.remove('is-timeline-focus')
    }, 2000)
    return true
  },
}

function rememberActiveProjectId(projectId) {
  try {
    if (projectId) localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId)
    else localStorage.removeItem(LAST_PROJECT_STORAGE_KEY)
  } catch {
    // ignore storage errors in restricted WebViews
  }
}

function loadRememberedProjectId() {
  try {
    return localStorage.getItem(LAST_PROJECT_STORAGE_KEY) || null
  } catch {
    return null
  }
}

function syncBrowserUrl({
  layer = state.layer,
  viewMode = state.viewMode,
  projectId = state.activeProjectId,
} = {}) {
  if (typeof window === 'undefined' || !window.history?.replaceState) return
  try {
    const url = new URL(window.location.href)
    if (layer === 'workroom') {
      if (viewMode === 'workroom' && projectId) {
        url.searchParams.set('project', projectId)
        url.searchParams.delete('view')
        url.searchParams.delete('intake')
      } else if (viewMode === 'drop-intake') {
        url.searchParams.delete('project')
        url.searchParams.delete('view')
        url.searchParams.set('intake', 'drop')
      } else if (viewMode === 'welcome') {
        url.searchParams.delete('project')
        url.searchParams.delete('intake')
        url.searchParams.set('view', 'new')
      } else {
        url.searchParams.delete('project')
        url.searchParams.delete('intake')
        url.searchParams.set('view', 'workroom')
      }
      if (url.hash === '#workroom') url.hash = ''
    } else {
      url.searchParams.delete('project')
      url.searchParams.delete('view')
      url.searchParams.delete('intake')
      if (url.hash === '#workroom') url.hash = ''
    }
    const next = `${url.pathname}${url.search}${url.hash}`
    const current = `${window.location.pathname}${window.location.search}${window.location.hash}`
    if (next !== current) {
      window.history.replaceState({}, '', next)
    }
  } catch {
    // ignore history errors in restricted WebViews
  }
}

function showToast(message, tone = 'info', durationMs = 2800) {
  const toast = el('studio-toast')
  if (!toast || !message) return
  const now = Date.now()
  if (message === lastToastMessage && now - lastToastAt < 1800) {
    return
  }
  lastToastMessage = message
  lastToastAt = now
  if (state.toastTimer) {
    clearTimeout(state.toastTimer)
    state.toastTimer = null
  }
  toast.textContent = message
  toast.classList.remove('hidden', 'warn')
  if (tone === 'warn') toast.classList.add('warn')
  state.toastTimer = setTimeout(() => {
    toast.classList.add('hidden')
  }, durationMs)
}

function showBanner(message, tone = 'info') {
  const banner = el('workroom-banner')
  if (!banner) return
  if (!message) {
    banner.classList.add('hidden')
    banner.classList.remove('ok', 'error')
    banner.textContent = ''
    return
  }
  banner.textContent = message
  banner.classList.remove('hidden', 'ok', 'error')
  if (tone === 'ok') banner.classList.add('ok')
  else if (tone === 'error') banner.classList.add('error')
}

function syncSpaceDrawerTriggers(isOpen) {
  const topBtn = el('btn-studio-drawer')
  if (topBtn) {
    topBtn.classList.toggle('is-active', Boolean(isOpen))
    topBtn.setAttribute('aria-expanded', String(Boolean(isOpen)))
  }
  workspaceCanvas?.setSpaceDrawerOpen?.(Boolean(isOpen))
}

function updateSpaceTriggerBadges() {
  const count = state.viewMode === 'workroom' ? countVisibleProjectFiles(state.activeFiles) : 0
  const countEl = el('topbar-space-count')
  if (countEl) {
    if (count > 0) {
      countEl.textContent = String(count)
      countEl.classList.remove('hidden')
    } else {
      countEl.textContent = ''
      countEl.classList.add('hidden')
    }
  }
  workspaceCanvas?.syncSpaceCount?.()
}

function pulseSpaceTriggerBadges() {
  updateSpaceTriggerBadges()
  const topBtn = el('btn-studio-drawer')
  if (topBtn) {
    topBtn.classList.remove('is-just-dropped')
    void topBtn.offsetWidth
    topBtn.classList.add('is-just-dropped')
    if (topbarSpacePulseTimer) clearTimeout(topbarSpacePulseTimer)
    topbarSpacePulseTimer = setTimeout(() => {
      topBtn.classList.remove('is-just-dropped')
      topbarSpacePulseTimer = null
    }, 1700)
  }
  workspaceCanvas?.pulseSpaceBadge?.()
}

function showSpaceUploadNotice(message, { tone = 'ok', autoHideMs = 3400 } = {}) {
  const notice = el('space-upload-notice')
  if (!notice) return
  if (spaceNoticeTimer) {
    clearTimeout(spaceNoticeTimer)
    spaceNoticeTimer = null
  }
  if (!message) {
    notice.classList.add('hidden')
    notice.classList.remove('is-uploading', 'is-warn', 'is-ok')
    notice.textContent = ''
    return
  }
  notice.replaceChildren()
  const dot = document.createElement('span')
  dot.className = 'space-upload-notice-dot'
  dot.setAttribute('aria-hidden', 'true')
  const text = document.createElement('span')
  text.className = 'space-upload-notice-text'
  text.textContent = message
  notice.append(dot, text)
  notice.classList.remove('hidden', 'is-uploading', 'is-warn', 'is-ok')
  notice.classList.add(
    tone === 'warn' ? 'is-warn' : tone === 'uploading' ? 'is-uploading' : 'is-ok',
  )
  if (autoHideMs > 0) {
    spaceNoticeTimer = setTimeout(() => {
      notice.classList.add('hidden')
      spaceNoticeTimer = null
    }, autoHideMs)
  }
}

function isStudioDrawerOpen() {
  const drawer = el('drawer-studio')
  return Boolean(drawer && !drawer.classList.contains('hidden'))
}

function closeAllDrawers() {
  el('drawer-projects')?.classList.add('hidden')
  el('drawer-studio')?.classList.add('hidden')
  el('drawer-account')?.classList.add('hidden')
  el('drawer-backdrop')?.classList.add('hidden')
  syncSpaceDrawerTriggers(false)
}

function openDrawer(drawerId) {
  closeAllDrawers()
  el('studio-toast')?.classList.add('hidden')
  el(drawerId)?.classList.remove('hidden')
  el('drawer-backdrop')?.classList.remove('hidden')
  syncSpaceDrawerTriggers(drawerId === 'drawer-studio')
}

function renderStorefrontNavCta() {
  if (storefront?.updateReturningUserView) {
    const info = storefront.updateReturningUserView({
      me: state.me,
      projects: state.projects,
      rememberedProjectId: loadRememberedProjectId(),
      definition: state.definition,
    })
    financeStorefront?.syncReturningView(info)
    return
  }
  const btn = el('btn-nav-workroom')
  if (!btn) return
  const info = selectReturningUserState({
    me: state.me,
    projects: state.projects,
    rememberedProjectId: loadRememberedProjectId(),
  })
  btn.textContent = info.isReturningUser ? '进入工作台' : '进入工作间'
}

function setComposerMode(mode) {
  state.composerMode = mode === 'voice' ? 'voice' : 'text'
  const isVoice = state.composerMode === 'voice'
  el('composer-text-wrap')?.classList.toggle('hidden', isVoice)
  el('composer-voice-wrap')?.classList.toggle('hidden', !isVoice)
  const icon = el('composer-mode-icon')
  if (icon) {
    icon.dataset.mode = isVoice ? 'keyboard' : 'voice'
    icon.textContent = isVoice ? '键' : '语'
  }
  const toggleBtn = el('btn-composer-mode')
  if (toggleBtn) {
    toggleBtn.classList.toggle('is-voice-mode', isVoice)
    toggleBtn.setAttribute('aria-label', isVoice ? '切换为键盘输入' : '切换为语音说话')
    toggleBtn.title = isVoice ? '切换键盘输入' : '切换语音输入'
  }
}

function renderQuotaSurfaces() {
  if (!isBillingEnabled(state.definition)) {
    el('quota-banner')?.classList.add('hidden')
    el('studio-quota-section')?.classList.add('hidden')
    return
  }
  const activeProj = state.activeProject
  const usageSummary = activeProj ? getUsageSummary(activeProj) : null
  const suppressQuotaBanner = isManualReleaseProject(activeProj)
  renderQuotaBanner(el('quota-banner'), {
    project: state.viewMode === 'workroom' && !suppressQuotaBanner ? activeProj : null,
    usageSummary: state.viewMode === 'workroom' && !suppressQuotaBanner ? usageSummary : null,
    definition: state.definition,
    billing: state.billing,
    onOpenUsageDetails: () => openStudioProgressDrawer('project'),
    onOpenCredits: (tab) => openCreditsModal(tab || 'wallet'),
  })
  renderQuotaDrawerSection(el('studio-quota-section'), {
    project: activeProj,
    usageSummary,
    definition: state.definition,
    onOpenCredits: (tab) => {
      closeAllDrawers()
      openCreditsModal(tab || 'wallet')
    },
  })
  financeStorefront?.adaptWorkroomChrome({ project: activeProj, studioStatus: state.studioStatus })
  financeStorefront?.adaptDrawerDom({
    project: activeProj,
    studioStatus: state.studioStatus,
    usageSummary,
  })
}

function updateComposerLockAndDisabled() {
  const inWorkroom = state.viewMode === 'workroom'
  const inWelcome = state.viewMode === 'welcome'
  const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  const showComposer = inWorkroom || (inWelcome && storefrontEnabled)
  el('composer-dock')?.classList.toggle('hidden', !showComposer)

  const proj = state.activeProject
  const purged = Boolean(proj?.purgedAt)
  const closed = inWorkroom && isProjectClosed(proj)
  const quotaBlocked = inWorkroom && isProjectQuotaBlocked(proj)
  const operatorBlocked =
    isOperatorShared && (!state.me?.authenticated || Boolean(state.me?.isGuest) || !state.me?.isOperator)
  const composerDisabled = purged || closed || quotaBlocked || operatorBlocked
  const immediateUploadWelcome = isPaygContainer(state.definition) || hasActiveMonthlyPass(state.billing)
  const locked = inWelcome ? !immediateUploadWelcome : isUploadLocked(proj)

  const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
  const keepOpsAttachVisible = isOpsCanvas && !locked

  el('btn-composer-lock')?.classList.toggle('hidden', !locked || composerDisabled)
  const attachLbl = el('lbl-composer-attach')
  if (attachLbl) {
    attachLbl.classList.toggle('hidden', (locked || composerDisabled) && !keepOpsAttachVisible)
    attachLbl.classList.toggle('is-disabled', composerDisabled)
    attachLbl.setAttribute('aria-disabled', String(composerDisabled))
  }

  if (el('chat-input')) {
    el('chat-input').disabled = composerDisabled
    const qs = getUsageSummary(proj)?.quotaStatus
    el('chat-input').placeholder = quotaBlocked
      ? qs === 'blocked_member_limit'
        ? state.definition?.canvasPluginId === 'sheet'
          ? '个人限额已达上限，仍可导出'
          : '本月个人限额已达上限，暂无法发送新消息（历史与成稿下载不受影响）'
        : qs === 'blocked_insufficient_credits'
          ? '当前账户余额不足，请充值或开通月卡后继续（历史与成稿下载不受影响）'
          : '本项目当前额度已暂停，暂无法发送新消息（历史与成稿下载不受影响）'
      : '输入消息或补充要求…'
  }
  const hasDraft = Boolean(
    el('chat-input')?.value?.trim() ||
      (Array.isArray(state.composerPendingFiles) && state.composerPendingFiles.length > 0),
  )
  if (el('btn-chat-send')) {
    el('btn-chat-send').disabled = composerDisabled || sendingMessage || (isOpsCanvas && !hasDraft)
  }
  if (el('btn-composer-mode')) el('btn-composer-mode').disabled = composerDisabled
  if (el('btn-hold-talk')) el('btn-hold-talk').disabled = composerDisabled || sendingMessage
  if (el('composer-file-input')) el('composer-file-input').disabled = composerDisabled
}

function setViewMode(mode) {
  state.viewMode = mode
  const isWorkroom = mode === 'workroom'
  el('app')?.classList.toggle('is-workroom-active', isWorkroom)
  el('workroom-head-copy')?.classList.toggle('hidden', !isWorkroom)
  el('btn-studio-drawer')?.classList.toggle('hidden', !isWorkroom)
  el('view-drop-intake')?.classList.toggle('hidden', mode !== 'drop-intake')
  el('view-welcome')?.classList.toggle('hidden', mode !== 'welcome')
  el('view-workroom')?.classList.toggle('hidden', !isWorkroom)
  el('view-quick-upload')?.classList.toggle('hidden', mode !== 'quick-upload')
  el('view-oidc-gate')?.classList.toggle('hidden', mode !== 'oidc-gate')

  if (!isWorkroom) {
    stopActiveVoicePlayback()
    stopFallbackPolling()
    globalDropController?.hide?.()
    workspaceCanvas?.close({ skipFlush: true })
    clearComposerQuote()
    state.closeSse?.()
    state.closeSse = null
    state.sseStatus = 'idle'
    state.studioStatus = null
    state.usageSummary = null
    state.coordinatorReceiptState = null
    el('operator-control-bar')?.classList.add('hidden')
    el('concierge-manual-banner')?.classList.add('hidden')
    renderStudioStrip(el('studio-status-strip'), {
      project: null,
      definition: state.definition,
      studioStatus: null,
    })
    renderLiveTeamBar(el('live-team-bar'), { specialists: [] })
    renderLiveOpsFeed(el('live-ops-feed'), { opsFeed: [], subagentTree: null })
  }
  renderComposerRetryBar()
  renderComposerStagedBar()
  renderQuotaSurfaces()
  updateComposerLockAndDisabled()
  updateOpenCanvasButton()
  updateSpaceTriggerBadges()
}

function enterWorkroomLayer() {
  state.layer = 'workroom'
  storefront?.showWorkroom()
}

async function returnToStorefrontLayer() {
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }
  closeAllDrawers()
  globalDropController?.hide?.()
  workspaceCanvas?.close({ skipFlush: true })
  stopActiveVoicePlayback()
  state.layer = 'storefront'
  syncBrowserUrl({ layer: 'storefront', viewMode: state.viewMode, projectId: null })
  renderStorefrontNavCta()
  storefront?.showStorefront()
}

function renderComposerQuoteBar() {
  const bar = el('composer-quote-bar')
  if (!bar) return
  bar.replaceChildren()
  const q = state.activeQuote
  if (!q || !q.selectedText) {
    bar.classList.add('hidden')
    return
  }

  bar.classList.remove('hidden')

  const body = document.createElement('div')
  body.className = 'composer-quote-content'

  const metaLine = document.createElement('div')
  metaLine.className = 'composer-quote-meta'

  const badge = document.createElement('span')
  const isSharedQuote = q.spaceScope === 'shared_customer' || q.spaceScope === 'shared_studio'
  badge.className = `composer-quote-badge${isSharedQuote ? ' is-shared' : ''}`
  badge.textContent = isSharedQuote ? '引用共享空间' : '引用修订'

  const source = document.createElement('span')
  source.className = 'composer-quote-source'
  const cleanName = String(q.filename || '').replace(/\.[^.]+$/, '')
  // Collapse "名称 · 名称" when the section title merely repeats the filename stem
  const normalizeQuoteLabel = (value) =>
    String(value || '')
      .replace(/[\s_\-]*v\d+(?:\.\d+)*$/i, '')
      .replace(/[\s_\-·・.]+/g, '')
      .toLowerCase()
  const sectionTitle = String(q.sectionTitle || '').trim()
  const showSection = sectionTitle && normalizeQuoteLabel(sectionTitle) !== normalizeQuoteLabel(cleanName)
  source.textContent = showSection ? `${cleanName} · ${sectionTitle}` : q.filename
  source.title = source.textContent
  metaLine.append(badge, source)

  const excerpt = document.createElement('div')
  excerpt.className = 'composer-quote-excerpt'
  excerpt.textContent = `“${q.selectedText}”`

  body.append(metaLine, excerpt)

  const dismissBtn = document.createElement('button')
  dismissBtn.type = 'button'
  dismissBtn.className = 'composer-quote-dismiss'
  dismissBtn.setAttribute('aria-label', '取消引用')
  dismissBtn.title = '取消引用'
  dismissBtn.textContent = '×'
  dismissBtn.addEventListener('click', () => clearComposerQuote())

  bar.append(body, dismissBtn)
}

function setComposerQuote(quote) {
  if (!quote || !quote.selectedText) {
    clearComposerQuote()
    return
  }
  const spaceScope =
    quote.spaceScope === 'shared_customer' || quote.spaceScope === 'shared_studio'
      ? quote.spaceScope
      : 'project'
  state.activeQuote = {
    fileId: quote.fileId || '',
    filename: quote.filename || '交付文档',
    sectionTitle: quote.sectionTitle || '',
    selectedText: String(quote.selectedText).replace(/\s+/g, ' ').trim(),
    spaceScope,
  }
  renderComposerQuoteBar()
  if (state.composerMode === 'text') {
    const input = el('chat-input')
    if (input && !input.disabled) {
      input.focus()
    }
  }
}

function clearComposerQuote() {
  state.activeQuote = null
  window.dispatchEvent(new CustomEvent('ar:quote-cleared'))
  renderComposerQuoteBar()
}

function buildQuotedMessageBody(userText, quote, { isVoice = false } = {}) {
  if (!quote || !quote.selectedText) return userText
  const cleanSnippet = String(quote.selectedText).replace(/\s+/g, ' ').trim()
  const headerParts = [`文件：${quote.filename}`]
  if (quote.sectionTitle) {
    headerParts.push(`章节：${quote.sectionTitle}`)
  }
  const isSharedQuote = quote.spaceScope === 'shared_customer' || quote.spaceScope === 'shared_studio'
  const quoteTag = isSharedQuote ? '【引用共享空间】' : '【引用修订】'
  const quotePrefix = `> ${quoteTag}${headerParts.join('｜')}\n> 原文片段：“${cleanSnippet}”`
  if (isVoice) {
    return `${quotePrefix}\n\n${userText}`
  }
  return userText ? `${quotePrefix}\n\n用户修改意见：${userText}` : quotePrefix
}

function updateOpenCanvasButton() {
  const btn = el('btn-open-canvas')
  if (!btn) return
  const shouldShow = state.viewMode === 'workroom' && Boolean(state.activeProject)
  btn.classList.toggle('hidden', !shouldShow)
  btn.classList.toggle('is-active', Boolean(workspaceCanvas?.isOpen()))
}

function openFileInWorkspaceCanvas(fileOrId, options = {}) {
  if (!workspaceCanvas) return
  closeAllDrawers()
  void workspaceCanvas.openFile(fileOrId, options)
}

function applyBranding(def) {
  const storefrontEnabled = def?.canvasPolicy?.storefrontEnabled !== false
  const rawTitle = (def?.branding?.title || def?.name || '标书智能交付空间').trim()
  const fullTitle = storefrontEnabled
    ? (rawTitle.startsWith('序章') ? rawTitle : `序章 · ${rawTitle}`)
    : rawTitle
  document.title = fullTitle
  if (def?.branding?.locale) {
    document.documentElement.lang = def.branding.locale
  }
  if (typeof document !== 'undefined' && document.body) {
    document.body.dataset.canvasPlugin = def?.canvasPluginId || ''
    document.body.dataset.storefrontEnabled = String(storefrontEnabled)
    document.body.classList.toggle('recipe-sheet', def?.canvasPluginId === 'sheet')
  }

  el('btn-back-storefront')?.classList.toggle('hidden', !storefrontEnabled)
  const hideQuickUpload =
    !storefrontEnabled && Array.isArray(def?.intake?.fields) && def.intake.fields.length === 0
  el('btn-quick-upload')?.classList.toggle('hidden', hideQuickUpload)

  const sfWordmark = document.querySelector('.sf-brand-wordmark')
  if (sfWordmark) {
    sfWordmark.textContent = rawTitle.replace(/^序章\s*[·|]\s*/, '') || '标书智能交付空间'
  }

  const brandTitle = el('brand-title')
  if (brandTitle) brandTitle.textContent = fullTitle

  const billingEnabled = isBillingEnabled(def)
  const zeroCost = isZeroCostContainer(def) && !isPaygContainer(def)
  const lockBtn = el('btn-composer-lock')
  if (lockBtn) {
    const labelText = !billingEnabled
      ? '确认后可上传文件'
      : zeroCost
        ? '确认方案后可传文件'
        : '付款后可传文件'
    lockBtn.title = labelText
    lockBtn.setAttribute('aria-label', labelText)
  }
  financeStorefront?.applyDefinition(def)
}

function setAccountPillSplit(lbl, prefix, suffix) {
  lbl.textContent = ''
  const preEl = document.createElement('span')
  preEl.className = 'account-pill-prefix'
  preEl.textContent = `${prefix} · `
  const balEl = document.createElement('span')
  balEl.className = 'account-pill-balance'
  balEl.textContent = suffix
  lbl.append(preEl, balEl)
}

function renderTopbarAccountPill() {
  const lbl = el('account-pill-label')
  if (!lbl) return
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  if (!state.me?.authenticated) {
    lbl.textContent = isOperatorShared ? '操作员登录' : '登录 / 账户'
    return
  }
  if (!isBillingEnabled(state.definition)) {
    lbl.textContent = state.me.isGuest
      ? (isOperatorShared ? '受限访客' : '体验账户')
      : state.me.name || state.me.subject || '已登录操作员'
    return
  }
  const activeAcc = state.billing?.activeAccount
  const cpy = state.billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100
  if (activeAcc) {
    const sub = activeAcc.activeSubscription
    const hasPass = Boolean(sub && Number(sub.monthlyTokensRemaining || 0) > 0)
    const yuan = formatYuanShort(activeAcc.balanceCredits, cpy)
    if (activeAcc.type === 'organization') {
      const shortOrg = activeAcc.name.length > 6 ? `${activeAcc.name.slice(0, 6)}…` : activeAcc.name
      setAccountPillSplit(lbl, `企业·${shortOrg}`, hasPass ? '月卡' : yuan)
      return
    }
    const baseName = state.me.isGuest ? '体验账户' : state.me.name || '账户'
    setAccountPillSplit(lbl, baseName, hasPass ? '月卡' : yuan)
    return
  }
  if (isZeroCostContainer(state.definition) && !isPaygContainer(state.definition)) {
    lbl.textContent = state.me.isGuest ? '体验账户' : state.me.name || '我的账户'
    return
  }
  if (state.credits?.account) {
    const yuan = formatYuanShort(state.credits.account.balanceCredits, cpy)
    const baseName = state.me.isGuest ? '体验账户' : state.me.name || '账户'
    setAccountPillSplit(lbl, baseName, yuan)
    return
  }
  lbl.textContent = state.me.isGuest ? '体验账户' : state.me.name || '我的账户'
}

function refreshFrontdeskIndicator() {
  const waiting =
    computeFrontdeskWaiting(state.events, sendingMessage, state.activeProject) ||
    (!isManualReleaseProject(state.activeProject) && state.awaitingFrontdesk)
  renderFrontdeskStatus(el('frontdesk-status-pill'), {
    awaitingFrontdesk: waiting,
    project: state.activeProject,
    defaultManualMode: state.me?.deliveryReleaseMode === 'manual_release',
  })
}

function renderComposerAttachments() {
  const strip = el('composer-attachments-strip')
  if (!strip) return
  strip.textContent = ''
  if (state.composerPendingFiles.length === 0) {
    strip.classList.add('hidden')
    return
  }
  strip.classList.remove('hidden')
  state.composerPendingFiles.forEach((file, idx) => {
    const chip = document.createElement('span')
    chip.className = 'attachment-chip'
    chip.textContent = `${file.name} (${formatBytes(file.size)})`
    const rm = document.createElement('button')
    rm.type = 'button'
    rm.textContent = '×'
    rm.setAttribute('aria-label', '移除附件')
    rm.addEventListener('click', () => {
      state.composerPendingFiles.splice(idx, 1)
      renderComposerAttachments()
    })
    chip.appendChild(rm)
    strip.appendChild(chip)
  })
}

function syncDropIntakeFooterLinks() {
  const myBtn = el('btn-drop-my-projects')
  if (myBtn) {
    const cnt = Array.isArray(state.projects) ? state.projects.length : 0
    myBtn.classList.toggle('hidden', cnt === 0)
    myBtn.textContent = cnt > 0 ? `我的项目 (${cnt})` : '我的项目'
  }
  const inboxBtn = el('btn-drop-operator-inbox')
  if (inboxBtn) {
    const isOp = Boolean(state.me?.isExplicitOperator)
    const cnt = Array.isArray(state.operatorProjects) ? state.operatorProjects.length : 0
    inboxBtn.classList.toggle('hidden', !isOp)
    inboxBtn.textContent = cnt > 0 ? `打开客户收件箱 (${cnt})` : '打开客户收件箱'
  }
}

async function refreshOperatorInbox() {
  if (!state.me?.isExplicitOperator) {
    state.operatorProjects = []
    return []
  }
  try {
    const res = await api.listOperatorProjects(150)
    state.operatorProjects = Array.isArray(res?.projects) ? res.projects : []
  } catch {
    state.operatorProjects = []
  }
  syncDropIntakeFooterLinks()
  refreshAccountAndProjectDrawers()
  return state.operatorProjects
}

function refreshAccountAndProjectDrawers() {
  const sharedCount =
    (state.sharedSpaces?.studioFiles?.length || 0) +
    (state.sharedSpaces?.customerFiles?.length || 0)
  syncDropIntakeFooterLinks()
  renderProjectSwitcher(el('projects-drawer-body'), {
    projects: state.projects,
    operatorProjects: state.operatorProjects,
    activeProjectId: state.activeProjectId,
    me: state.me,
    activeTab: state.projectDrawerTab,
    searchQuery: state.projectDrawerSearch,
    statusFilter: state.projectDrawerStatusFilter,
    definition: state.definition,
    sharedCount,
    onSelectProject: (projectId) => {
      closeAllDrawers()
      void openProject(projectId)
    },
    onSelectDrawerTab: (nextTab) => {
      state.projectDrawerTab = nextTab === 'inbox' ? 'inbox' : 'mine'
      state.projectDrawerSearch = ''
      state.projectDrawerStatusFilter = 'all'
      refreshAccountAndProjectDrawers()
      if (state.projectDrawerTab === 'inbox') {
        void refreshOperatorInbox()
      }
    },
    onSearchChange: (q) => {
      state.projectDrawerSearch = q
    },
    onStatusFilterChange: (f) => {
      state.projectDrawerStatusFilter = f
    },
    onRefreshOperatorInbox: () => {
      void refreshOperatorInbox().then(() => showToast('客户收件箱已刷新'))
    },
    onNewConsult: () => {
      closeAllDrawers()
      if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
        void openDropIntakeView()
      } else {
        void startFreshConsultationView()
      }
    },
    onNewBlankProject: () => {
      closeAllDrawers()
      void startBlankProject()
    },
    onOpenQuickUpload: () => {
      closeAllDrawers()
      openQuickUploadView()
    },
    onOpenSharedSpace: () => {
      closeAllDrawers()
      openStudioProgressDrawer('shared')
    },
    onRefreshProjects: () => {
      void refreshProjectsOnly().then(() => {
        if (state.projects.length > 0 && !state.activeProjectId) {
          closeAllDrawers()
          void openProject(state.projects[0].id)
        }
      })
    },
  })

  renderAccountSection(el('account-drawer-section'), {
    me: state.me,
    definition: state.definition,
    projects: state.projects,
    credits: state.credits,
    billing: state.billing,
    onBindRegister: async (payload) => {
      await api.registerLocalAccount(payload)
      showToast(
        state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
          ? '操作员账号已注册并登录'
          : '账号绑定成功，您的历史记录与文件已保留',
      )
      await refreshSessionData()
      refreshAccountAndProjectDrawers()
      if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared') {
        closeAllDrawers()
        await enterWorkroomSmart()
      }
    },
    onLogin: async (payload) => {
      await api.loginLocalAccount(payload.username, payload.password)
      state.activeProjectId = null
      state.activeProject = null
      state.events = []
      state.annotations = []
      closeAllDrawers()
      await refreshSessionData()
      if (state.projects.length > 0) {
        await openProject(state.projects[0].id)
      } else {
        startFreshConsultationView()
      }
      showToast('已切换到您的账号')
    },
    onDevSession: async (payload) => {
      await api.createDevSession(payload.subject, payload.name)
      state.activeProjectId = null
      state.activeProject = null
      state.events = []
      state.annotations = []
      closeAllDrawers()
      await refreshSessionData()
      if (state.projects.length > 0) {
        await openProject(state.projects[0].id)
      } else {
        startFreshConsultationView()
      }
    },
    onLogout: async () => {
      await api.logout()
      state.activeProjectId = null
      state.activeProject = null
      state.events = []
      state.annotations = []
      state.projects = []
      state.operatorProjects = []
      state.projectDrawerTab = 'mine'
      state.credits = null
      state.billing = null
      state.orgUsage = null
      state.selectedOrgId = null
      state.vaultProfiles = []
      state.vaultItems = []
      state.sharedSpaces = { studioFiles: [], customerFiles: [] }
      workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
      closeAllDrawers()
      await refreshSessionData()
      if (state.me?.authMode === 'oidc' && !state.me?.authenticated) {
        setViewMode('oidc-gate')
      } else {
        startFreshConsultationView()
      }
    },
    onOpenCredits: (tab) => {
      closeAllDrawers()
      openCreditsModal(tab || 'wallet')
    },
  })

  const vaultSection = el('vault-drawer-section')
  if (vaultSection) {
    vaultSection.classList.toggle('hidden', !state.me?.authenticated)
    if (state.me?.authenticated) {
      const vaultLabel =
        state.definition?.vaultSchema?.profileLabel ||
        state.definition?.intake?.vaultMount?.label ||
        '企业资料库'
      const vt = el('vault-drawer-title')
      if (vt) vt.textContent = vaultLabel
      renderVaultContent({
        definition: state.definition,
        vaultProfiles: state.vaultProfiles,
        vaultItems: state.vaultItems,
        selectedVaultProfileId: state.selectedVaultProfileId,
        profileSelectEl: el('vault-profile-select'),
        itemsListEl: el('vault-items-list'),
        categorySelectEl: el('vault-item-category'),
        categoryTextEl: el('vault-item-category-text'),
      })
    }
  }
}

const WTG_CATEGORIES = [
  { key: 'all', label: '全部范本' },
  { key: 'gov', label: '政企技术标' },
  { key: 'medical', label: '医疗与信创' },
  { key: 'consult', label: '咨询与治理' },
  { key: 'industry', label: '工程与制造' },
]

function isDocStudioBlankProjectSupported() {
  return (
    state.definition?.canvasPolicy?.storefrontEnabled !== false &&
    state.definition?.canvasPluginId !== 'sheet'
  )
}

function renderWelcomeTemplateGallery() {
  if (financeStorefront?.renderWelcomeView()) {
    el('btn-wtg-new-blank')?.classList.add('hidden')
    return
  }
  const templateGalleryEl = document.querySelector('#view-welcome .welcome-template-gallery')
  const emptyQueueEl = el('welcome-empty-queue')
  const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'

  if (!storefrontEnabled) {
    templateGalleryEl?.classList.add('hidden')
    el('wtg-filters')?.classList.add('hidden')
    el('btn-wtg-new-blank')?.classList.add('hidden')
    el('wtg-grid')?.classList.add('hidden')
    emptyQueueEl?.classList.remove('hidden')
    const emptyCopy = el('ops-empty-copy')
    if (emptyCopy && state.definition?.branding?.welcomeCopy) {
      emptyCopy.textContent = state.definition.branding.welcomeCopy
    }
    const needsOperatorLogin =
      isOperatorShared && (!state.me?.authenticated || Boolean(state.me?.isGuest) || !state.me?.isOperator)
    el('btn-ops-open-login')?.classList.toggle('hidden', !needsOperatorLogin)
    el('btn-ops-refresh-queue')?.classList.toggle('hidden', needsOperatorLogin)
    return
  }

  templateGalleryEl?.classList.remove('hidden')
  el('wtg-filters')?.classList.remove('hidden')
  el('wtg-grid')?.classList.remove('hidden')
  emptyQueueEl?.classList.add('hidden')

  const blankSupported = isDocStudioBlankProjectSupported()
  const isCreatingBlank = state.launchingTemplateId === '__blank__'
  const isBusy = Boolean(state.launchingTemplateId)

  const headerBlankBtn = el('btn-wtg-new-blank')
  if (headerBlankBtn) {
    headerBlankBtn.classList.toggle('hidden', !blankSupported)
    headerBlankBtn.disabled = isBusy
    headerBlankBtn.classList.toggle('is-launching', isCreatingBlank)
    const labelSpan = headerBlankBtn.querySelector('span:last-child')
    if (labelSpan) {
      labelSpan.textContent = isCreatingBlank ? '正在创建空白项目…' : '新建空白项目'
    }
  }

  const filtersEl = el('wtg-filters')
  const gridEl = el('wtg-grid')
  if (!gridEl) return

  const activeCategory = state.welcomeCategory || 'all'

  if (filtersEl) {
    filtersEl.replaceChildren()
    for (const cat of WTG_CATEGORIES) {
      const btn = document.createElement('button')
      btn.type = 'button'
      const isSelected = activeCategory === cat.key
      btn.className = `wtg-filter-pill${isSelected ? ' is-active' : ''}`
      btn.dataset.wtgCategory = cat.key
      btn.setAttribute('aria-pressed', String(isSelected))
      btn.textContent = cat.label
      btn.addEventListener('click', () => {
        state.welcomeCategory = cat.key
        renderWelcomeTemplateGallery()
      })
      filtersEl.appendChild(btn)
    }
  }

  const items =
    activeCategory === 'all'
      ? STARTER_TEMPLATES
      : STARTER_TEMPLATES.filter((t) => t.categoryKey === activeCategory)

  gridEl.replaceChildren()

  if (blankSupported) {
    const blankCard = document.createElement('button')
    blankCard.type = 'button'
    blankCard.id = 'btn-wtg-card-blank'
    blankCard.className = `wtg-card wtg-card-blank${isCreatingBlank ? ' is-launching' : ''}`
    blankCard.setAttribute('role', 'listitem')
    blankCard.dataset.entry = 'blank_project'
    blankCard.disabled = isBusy

    const topRow = document.createElement('div')
    topRow.className = 'wtg-card-top'

    const badge = document.createElement('span')
    badge.className = 'wtg-card-category is-blank'
    badge.textContent = '从零开始'

    const plusMark = document.createElement('span')
    plusMark.className = 'wtg-blank-plus-mark'
    plusMark.setAttribute('aria-hidden', 'true')
    plusMark.textContent = '+'

    topRow.append(badge, plusMark)

    const title = document.createElement('h3')
    title.className = 'wtg-card-title'
    title.textContent = '新建空白项目'

    const hint = document.createElement('p')
    hint.className = 'wtg-card-hint'
    hint.textContent = '不套范本，立即进入专属工作台，支持拖入资料、调用共享空间或直接语音文字起步。'

    const footRow = document.createElement('div')
    footRow.className = 'wtg-card-foot'

    const cta = document.createElement('span')
    cta.className = 'wtg-card-cta is-blank'
    cta.textContent = isCreatingBlank ? '正在创建空白项目…' : '立即创建空白项目 →'

    footRow.appendChild(cta)
    blankCard.append(topRow, title, hint, footRow)
    blankCard.addEventListener('click', () => {
      void startBlankProject()
    })
    gridEl.appendChild(blankCard)
  }

  for (const tpl of items) {
    const isLaunching = state.launchingTemplateId === tpl.id
    const placeholderCount = countTemplatePlaceholders(tpl.contentMarkdown)

    const card = document.createElement('button')
    card.type = 'button'
    card.className = `wtg-card${isLaunching ? ' is-launching' : ''}`
    card.setAttribute('role', 'listitem')
    card.dataset.templateId = tpl.id
    card.disabled = isBusy

    const topRow = document.createElement('div')
    topRow.className = 'wtg-card-top'

    const catTag = document.createElement('span')
    catTag.className = 'wtg-card-category'
    catTag.textContent = tpl.category

    const slotMeta = document.createElement('span')
    slotMeta.className = 'wtg-card-slots'
    slotMeta.textContent = placeholderCount > 0 ? `${placeholderCount} 处待替换` : '完整范本'

    topRow.append(catTag, slotMeta)

    const title = document.createElement('h3')
    title.className = 'wtg-card-title'
    title.textContent = tpl.title

    const hint = document.createElement('p')
    hint.className = 'wtg-card-hint'
    hint.textContent = tpl.structureHint

    const footRow = document.createElement('div')
    footRow.className = 'wtg-card-foot'

    const cta = document.createElement('span')
    cta.className = 'wtg-card-cta'
    cta.textContent = isLaunching ? '正在展开范本…' : '以此范本开始 →'

    footRow.appendChild(cta)
    card.append(topRow, title, hint, footRow)
    card.addEventListener('click', () => {
      void startProjectFromTemplate(tpl)
    })
    gridEl.appendChild(card)
  }
}

async function openDropIntakeView() {
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }
  state.activeProjectId = null
  state.activeProject = null
  state.activeFiles = []
  state.events = []
  state.annotations = []
  state.lastSeq = 0
  state.composerPendingFiles = []
  state.awaitingFrontdesk = false
  state.usageSummary = null
  state.launchingTemplateId = null
  renderComposerAttachments()
  showBanner('')
  enterWorkroomLayer()
  setViewMode('drop-intake')
  syncBrowserUrl({ layer: 'workroom', viewMode: 'drop-intake', projectId: null })
  el('drop-intake-invite-pill')?.classList.toggle('hidden', !pendingInviteCode)
  renderDropIntakeFileList()
  syncDropIntakeSubmitState()
  syncDropIntakeFooterLinks()
  refreshFrontdeskIndicator()
  refreshAccountAndProjectDrawers()
}

async function startFreshConsultationView() {
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }
  state.activeProjectId = null
  state.activeProject = null
  state.activeFiles = []
  state.events = []
  state.annotations = []
  state.lastSeq = 0
  state.composerPendingFiles = []
  state.awaitingFrontdesk = false
  state.usageSummary = null
  state.launchingTemplateId = null
  rememberActiveProjectId(null)
  renderComposerAttachments()
  showBanner('')
  enterWorkroomLayer()
  setViewMode('welcome')
  syncBrowserUrl({ layer: 'workroom', viewMode: 'welcome', projectId: null })
  renderWelcomeTemplateGallery()
  refreshFrontdeskIndicator()
  refreshAccountAndProjectDrawers()
}

async function startBlankProject(customTitle = '') {
  if (state.launchingTemplateId) return
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }

  state.launchingTemplateId = '__blank__'
  if (state.viewMode === 'welcome') {
    renderWelcomeTemplateGallery()
  }

  try {
    await ensureGuestAuthenticated()
    const cleanTitle = String(customTitle || '').trim() || '未命名空白项目'

    const created = await api.createProject({
      title: cleanTitle,
      workflowMode: 'direct',
      intakeData: { entry: 'blank_project' },
    })

    const project = created.project

    closeAllDrawers()
    state.closeSse?.()
    state.closeSse = null
    stopActiveVoicePlayback()
    workspaceCanvas?.close()

    state.activeProjectId = project.id
    seenTimelineProjectId = null
    seenTimelineEventKeys.clear()
    rememberActiveProjectId(project.id)
    state.activeProject = project
    state.activeFiles = []
    state.events = []
    state.annotations = []
    state.lastSeq = project.lastEventSeq || 0
    state.studioStatus = project.studioStatus || null
    state.usageSummary = project.usageSummary || null
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    state.liveOpsExpanded = false
    state.composerPendingFiles = []
    clearComposerQuote()
    renderComposerAttachments()
    showBanner('')

    workspaceCanvas?.setProjectContext({
      definition: state.definition,
      project: state.activeProject,
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: state.activeFiles,
      events: state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: state.annotations,
      annotationPresets: state.definition?.annotationPresets,
    })

    enterWorkroomLayer()
    setViewMode('workroom')
    syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: project.id })
    renderWorkroomChrome()
    renderComposerStagedBar()
    renderTimeline()
    connectWorkroomSse(project.id)

    setComposerMode('text')
    const input = el('chat-input')
    if (input && !input.disabled) {
      input.focus()
    }

    // Sync project list & billing asynchronously without blocking instant opening
    void Promise.all([refreshProjectsOnly(), refreshCreditsAndSync()]).catch(() => {})
  } catch (err) {
    showToast(err?.message || '新建空白项目失败，请重试', 'warn')
  } finally {
    state.launchingTemplateId = null
    if (state.viewMode === 'welcome') {
      renderWelcomeTemplateGallery()
    }
  }
}

async function startProjectFromTemplate(templateOrId) {
  const tpl =
    typeof templateOrId === 'string' ? getStarterTemplateById(templateOrId) : templateOrId
  if (!tpl || state.launchingTemplateId) return
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }

  state.launchingTemplateId = tpl.id
  renderWelcomeTemplateGallery()

  try {
    await ensureGuestAuthenticated()
    const starterTemplate = buildStarterTemplateSeed(tpl)

    const created = await api.createProject({
      title: tpl.title,
      workflowMode: 'direct',
      intakeData: { entry: 'template_first' },
      starterTemplate,
    })

    const project = created.project
    const starterFile = created.starterFile || null
    const openingEvent = created.openingEvent || null

    state.closeSse?.()
    state.closeSse = null
    stopActiveVoicePlayback()

    state.activeProjectId = project.id
    rememberActiveProjectId(project.id)
    state.activeProject = project
    state.activeFiles = starterFile ? [starterFile] : []
    state.events = openingEvent ? [openingEvent] : []
    state.annotations = []
    state.lastSeq = openingEvent?.seq || project.lastEventSeq || 0
    state.studioStatus = project.studioStatus || null
    state.usageSummary = project.usageSummary || null
    state.awaitingFrontdesk = false
    state.composerPendingFiles = []
    clearComposerQuote()
    renderComposerAttachments()
    showBanner('')

    workspaceCanvas?.setProjectContext({
      definition: state.definition,
      project: state.activeProject,
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: state.activeFiles,
      events: state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: state.annotations,
      annotationPresets: state.definition?.annotationPresets,
    })

    enterWorkroomLayer()
    setViewMode('workroom')
    syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: project.id })
    renderWorkroomChrome()
    renderTimeline()
    connectWorkroomSse(project.id)

    // Zero-cliff dual-pane: immediately open the real v0.1 starter template on desktop (>= 1024px)
    if (starterFile && window.innerWidth >= 1024) {
      void openFileInWorkspaceCanvas(starterFile)
    }

    // Sync project list & billing asynchronously without blocking instant opening
    void Promise.all([refreshProjectsOnly(), refreshCreditsAndSync()]).catch(() => {})
  } catch (err) {
    showToast(err?.message || '展开范本失败，请重试', 'warn')
  } finally {
    state.launchingTemplateId = null
    if (state.viewMode === 'welcome') {
      renderWelcomeTemplateGallery()
    }
  }
}

async function startFinanceStarterProject() {
  try {
    await ensureGuestAuthenticated()
    const created = await api.createProject({
      title: '2026年12月华东运营中心月度资金与报销对账',
      workflowMode: 'direct',
      intakeData: { entry: 'finance_starter' },
    })
    await openProject(created.project.id)
    void Promise.all([refreshProjectsOnly(), refreshCreditsAndSync()]).catch(() => {})
  } catch (err) {
    showToast(err?.message || '载入月度对账样例失败，请重试', 'warn')
  }
}

async function handleStorefrontFinanceUpload(pickedFiles) {
  const list = Array.from(pickedFiles || []).filter(Boolean)
  if (list.length === 0) return
  let createdProjectId = null
  let hasUploaded = false
  try {
    await ensureGuestAuthenticated()
    const baseName = String(list[0]?.name || '月度财务对账').replace(/\.[^.]+$/, '')
    const created = await api.createProject({
      title: baseName || '财务对账工作台',
      workflowMode: 'direct',
      intakeData: { entry: 'finance_upload' },
    })
    createdProjectId = created.project.id
    const uploadRes = await api.uploadProjectFiles(created.project.id, list, { prefix: null })
    if (!uploadRes?.uploaded?.length) {
      showToast(uploadRes?.errors?.[0]?.error?.message || '上传财务表格失败，请重试', 'warn')
      await discardEmptyStorefrontProject(createdProjectId)
      return
    }
    hasUploaded = true
    await openProject(created.project.id)
    const uploadedSheet = (uploadRes?.uploaded || []).find((f) =>
      ['.xlsx', '.xls', '.csv'].includes(getFileExtension(f?.filename)),
    )
    if (
      uploadedSheet &&
      window.innerWidth >= 1024 &&
      workspaceCanvas?.getActiveFile()?.id !== uploadedSheet.id
    ) {
      void openFileInWorkspaceCanvas(uploadedSheet)
    }
    void Promise.all([refreshProjectsOnly(), refreshCreditsAndSync()]).catch(() => {})
  } catch (err) {
    showToast(err?.message || '上传财务表格失败，请重试', 'warn')
    if (createdProjectId && !hasUploaded) {
      await discardEmptyStorefrontProject(createdProjectId)
    }
  }
}

/** Best-effort cleanup of a storefront project whose upload failed, so no empty project is left behind. */
async function discardEmptyStorefrontProject(projectId) {
  if (!projectId) return
  try {
    await api.purgeProject(projectId)
  } catch {
    // best effort: the project stays listed rather than failing the toast flow
  }
  void refreshProjectsOnly().catch(() => {})
}

function openQuickUploadView() {
  state.preQuickUploadView =
    state.viewMode === 'workroom' && state.activeProjectId && state.activeProject
      ? 'workroom'
      : 'welcome'
  enterWorkroomLayer()
  renderQuickUploadView({
    definition: state.definition,
    vaultProfiles: state.vaultProfiles,
    fieldsContainer: el('quick-optional-fields'),
    vaultContainer: el('quick-vault-container'),
  })
  el('quick-upload-error')?.classList.add('hidden')
  setViewMode('quick-upload')
  syncBrowserUrl({ layer: 'workroom', viewMode: 'quick-upload', projectId: null })
}

// ---- Session & Data Refresh ------------------------------------------------------------------------------

async function refreshSharedSpaces() {
  if (!state.me?.authenticated) {
    state.sharedSpaces = { studioFiles: [], customerFiles: [] }
    workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
    updateOpenCanvasButton()
    return state.sharedSpaces
  }
  try {
    const res = await api.getSharedSpaces()
    state.sharedSpaces = {
      studioFiles: Array.isArray(res?.studioFiles) ? res.studioFiles : [],
      customerFiles: Array.isArray(res?.customerFiles) ? res.customerFiles : [],
    }
  } catch {
    state.sharedSpaces = { studioFiles: [], customerFiles: [] }
  }
  workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
  updateOpenCanvasButton()
  renderCurrentStudioDrawer()
  refreshAccountAndProjectDrawers()
  return state.sharedSpaces
}

async function refreshSessionData() {
  state.me = await api.getMe()
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  const billingEnabled = isBillingEnabled(state.definition)
  if (!state.me.authenticated || (isOperatorShared && (state.me.isGuest || !state.me.isOperator))) {
    state.credits = null
    state.billing = null
    state.orgUsage = null
    state.selectedOrgId = null
    state.projects = []
    state.operatorProjects = []
    state.vaultProfiles = []
    state.vaultItems = []
    state.sharedSpaces = { studioFiles: [], customerFiles: [] }
    workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
    renderTopbarAccountPill()
    renderStorefrontNavCta()
    refreshAccountAndProjectDrawers()
    updateComposerLockAndDisabled()
    return
  }

  const vaultEnabled = Boolean(
    state.definition?.vaultSchema || state.definition?.intake?.vaultMount?.enabled,
  )
  const [creditsRes, billingRes, projectsRes, vaultRes, spacesRes, opProjectsRes] = await Promise.all([
    billingEnabled ? api.getCredits() : Promise.resolve(null),
    billingEnabled ? api.getBillingSummary().catch(() => null) : Promise.resolve(null),
    api.listProjects(),
    vaultEnabled ? api.listVaultProfiles() : Promise.resolve({ profiles: [] }),
    state.definition?.spacePolicy?.sharedSpaceEnabled !== false
      ? api.getSharedSpaces().catch(() => ({ studioFiles: [], customerFiles: [] }))
      : Promise.resolve({ studioFiles: [], customerFiles: [] }),
    state.me?.isExplicitOperator
      ? api.listOperatorProjects(150).catch(() => ({ projects: [] }))
      : Promise.resolve({ projects: [] }),
  ])
  state.credits = creditsRes
  state.billing = billingRes
  state.projects = projectsRes.projects || []
  state.operatorProjects = Array.isArray(opProjectsRes?.projects) ? opProjectsRes.projects : []
  state.vaultProfiles = vaultRes.profiles || []
  state.sharedSpaces = {
    studioFiles: Array.isArray(spacesRes?.studioFiles) ? spacesRes.studioFiles : [],
    customerFiles: Array.isArray(spacesRes?.customerFiles) ? spacesRes.customerFiles : [],
  }
  workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
  if (!state.selectedVaultProfileId && state.vaultProfiles.length > 0) {
    state.selectedVaultProfileId = state.vaultProfiles[0].id
  }
  if (state.selectedVaultProfileId) {
    try {
      const itemsRes = await api.listVaultItems(state.selectedVaultProfileId)
      state.vaultItems = itemsRes.items || []
    } catch {
      state.vaultItems = []
    }
  }

  renderTopbarAccountPill()
  renderStorefrontNavCta()
  refreshAccountAndProjectDrawers()
  updateOpenCanvasButton()
  updateComposerLockAndDisabled()
}

async function ensureGuestAuthenticated() {
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  if (isOperatorShared) {
    if (state.me?.authenticated && !state.me?.isGuest) return state.me
    if (state.me?.authMode === 'oidc') {
      enterWorkroomLayer()
      setViewMode('oidc-gate')
      throw new Error('请先完成统一身份认证登录')
    }
    openOperatorAuthModal()
    throw new Error('请先登录操作员账号')
  }
  if (state.me?.authenticated) return state.me
  if (state.me?.authMode === 'oidc') {
    enterWorkroomLayer()
    setViewMode('oidc-gate')
    throw new Error('请先完成统一身份认证登录')
  }
  await api.ensureGuestSession()
  await refreshSessionData()
  return state.me
}

async function createOrGetConsultProject(seedText, entry = 'atelier_consult') {
  await ensureGuestAuthenticated()
  if (state.activeProjectId && state.activeProject) {
    return { project: state.activeProject, isNewlyCreated: false }
  }

  const title = deriveConsultTitleFromText(seedText)
  const intakeData = { entry }
  const created = await api.createProject({
    title,
    workflowMode: 'direct',
    intakeData,
  })
  return { project: created.project, isNewlyCreated: true }
}

// ---- Project Opening, SSE, Fallback Poll & Timeline ------------------------------------------------------

function stopFallbackPolling() {
  if (fallbackPollTimer) {
    clearInterval(fallbackPollTimer)
    fallbackPollTimer = null
  }
  fallbackPollInFlight = false
}

function syncL1InlineStatusInPlace(teamState) {
  const tl = el('timeline')
  if (!tl) return
  const existing = el('coordinator-receipt-card')
  if (!teamState?.coordinatorReceipt) {
    if (existing) existing.remove()
    return
  }
  const nextEl = renderCoordinatorReceiptCard({
    receipt: teamState.coordinatorReceipt,
    onJumpToFile: (fileId) => openFileInWorkspaceCanvas(fileId),
  })
  if (!nextEl) {
    if (existing) existing.remove()
    return
  }
  if (existing) {
    existing.replaceWith(nextEl)
  } else {
    tl.appendChild(nextEl)
  }
}

function shouldPollFallback() {
  if (!state.activeProjectId || state.viewMode !== 'workroom') return false
  if (isProjectClosed(state.activeProject)) return false
  return Boolean(
    state.awaitingFrontdesk ||
      state.studioStatus?.state === 'running' ||
      state.sseStatus === 'reconnecting',
  )
}

async function runFallbackEventsPoll() {
  if (fallbackPollInFlight || !state.activeProjectId || state.viewMode !== 'workroom') return
  fallbackPollInFlight = true
  try {
    const res = await api.getProjectEvents(state.activeProjectId, state.lastSeq)
    const incoming = Array.isArray(res?.events) ? res.events : []
    if (incoming.length > 0) {
      let anyChatChange = false
      let anyFileUpdated = false
      for (const evt of incoming) {
        const resApply = applyIncomingProjectEvent(evt)
        if (resApply.added) {
          if (resApply.isFileUpdated) anyFileUpdated = true
          anyChatChange = true
        }
      }
      if (anyChatChange) {
        renderTeamOpsSurfaces()
        renderTimeline()
        refreshFrontdeskIndicator()
        if (!anyFileUpdated) {
          void refreshActiveProjectMeta()
        }
      }
    }
    ensureFallbackPolling()
  } catch {
    // Non-fatal; next interval or SSE will recover
  } finally {
    fallbackPollInFlight = false
  }
}

function ensureFallbackPolling() {
  if (!shouldPollFallback()) {
    stopFallbackPolling()
    return
  }
  if (!fallbackPollTimer) {
    fallbackPollTimer = setInterval(() => {
      void runFallbackEventsPoll()
    }, 2500)
  }
}

function applyIncomingProjectEvent(evt) {
  if (!evt || typeof evt.seq !== 'number') return { added: false }
  if (state.events.some((existing) => existing.seq === evt.seq)) {
    return { added: false }
  }
  state.events.push(evt)
  state.events.sort((a, b) => a.seq - b.seq)
  state.lastSeq = Math.max(state.lastSeq, evt.seq)
  state.closeSse?.updateCursor?.(state.lastSeq)

  const kind = evt.payload?.kind
  if (
    isSubstantiveAgentReply(evt) ||
    (evt.actor?.role === 'system' && evt.payload?.meta?.callbackStatus === 'sent')
  ) {
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
  } else if (kind === 'coordinator_receipt') {
    state.coordinatorReceiptState = {
      ...evt.payload,
      active: true,
      startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
    }
  } else if (kind === 'file_updated' && evt.payload?.fileId) {
    workspaceCanvas?.invalidateBufferCache?.([evt.payload.fileId, evt.payload.previousFileId])
    void refreshActiveProjectMeta({ syncEvents: true }).then(() => {
      workspaceCanvas?.notifyFileUpdated?.(evt.payload)
    })
  }

  return {
    added: true,
    isFileUpdated: kind === 'file_updated',
    isNonChat: isNonChatEventKind(kind),
  }
}

function connectWorkroomSse(projectId) {
  state.closeSse?.()
  state.sseStatus = 'connecting'
  state.closeSse = api.connectProjectSse(projectId, state.lastSeq, {
    onStatusChange: (nextStatus) => {
      state.sseStatus = nextStatus
      renderTeamOpsSurfaces()
      ensureFallbackPolling()
    },
    onError: () => {
      ensureFallbackPolling()
    },
    onEvent: (evt) => {
      const applied = applyIncomingProjectEvent(evt)
      if (!applied.added) return
      renderTeamOpsSurfaces()
      renderTimeline()
      refreshFrontdeskIndicator()
      ensureFallbackPolling()
      if (!applied.isFileUpdated) {
        void refreshActiveProjectMeta({ syncEvents: evt.payload?.kind === 'annotation_resolution' })
      }
    },
    onAnnotationEvent: (data) => {
      if (data && data.projectId === state.activeProjectId && data.annotation) {
        upsertProjectAnnotation(data.annotation)
        workspaceCanvas?.upsertAnnotation(data.annotation)
        renderComposerStagedBar()
        renderTimeline()
      }
    },
    onStudioStatus: (data) => {
      if (data && data.projectId === state.activeProjectId) {
        state.studioStatus = data.studioStatus || null
        if (state.activeProject) {
          state.activeProject.studioStatus = state.studioStatus
        }
        if (data.studioStatus?.coordinatorStage && state.awaitingFrontdesk) {
          state.coordinatorReceiptState = {
            ...(state.coordinatorReceiptState || {}),
            stage: data.studioStatus.coordinatorStage,
            active: true,
            startedAt: state.coordinatorReceiptState?.startedAt || new Date().toISOString(),
          }
        }
        const phaseEl = el('workroom-phase-text')
        if (phaseEl && state.activeProject) {
          phaseEl.textContent = deriveStageDisplayLabel(state.definition, state.activeProject, state.activeFiles)
        }
        renderStudioStrip(el('studio-status-strip'), {
          project: state.activeProject,
          definition: state.definition,
          studioStatus: state.studioStatus,
          onOpenProgress: () => openStudioProgressDrawer('project'),
        })
        financeStorefront?.adaptWorkroomChrome({
          project: state.activeProject,
          studioStatus: state.studioStatus,
        })
        const teamState = renderTeamOpsSurfaces()
        syncL1InlineStatusInPlace(teamState)
        renderCurrentStudioDrawer()
        ensureFallbackPolling()
      }
    },
    onUsageStatus: (data) => {
      if (data && data.projectId === state.activeProjectId && data.usageSummary) {
        const wasBlocked = isProjectQuotaBlocked(state.activeProject)
        state.usageSummary = data.usageSummary
        if (state.activeProject) {
          state.activeProject.usageSummary = data.usageSummary
        }
        const nowBlocked = isProjectQuotaBlocked(state.activeProject)
        renderWorkroomChrome()
        if (wasBlocked !== nowBlocked) {
          renderTimeline()
        }
      }
    },
  })
  ensureFallbackPolling()
}

async function openProject(projectId) {
  if (workspaceCanvas?.hasUnsavedChanges?.()) {
    await workspaceCanvas.flushUnsavedDraft()
  }
  cancelInlineProjectRename()
  state.closeSse?.()
  state.closeSse = null
  stopActiveVoicePlayback()

  state.activeProjectId = projectId
  seenTimelineProjectId = null
  seenTimelineEventKeys.clear()
  rememberActiveProjectId(projectId)
  state.composerPendingFiles = []
  clearComposerQuote()
  renderComposerAttachments()
  showBanner('')

  const detail = await api.getProjectDetail(projectId)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  state.events = detail.events || []
  state.annotations = Array.isArray(detail.annotations) ? detail.annotations : []
  state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), 0)
  state.studioStatus = detail.project?.studioStatus || null
  state.usageSummary = detail.project?.usageSummary || null
  state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, false, state.activeProject)
  state.coordinatorReceiptState = null
  state.liveOpsExpanded = false

  workspaceCanvas?.setProjectContext({
    definition: state.definition,
    project: state.activeProject,
    isExplicitOperator: Boolean(state.me?.isExplicitOperator),
    files: state.activeFiles,
    events: state.events,
    sharedSpaces: state.sharedSpaces,
    annotations: state.annotations,
    annotationPresets: state.definition?.annotationPresets,
  })

  enterWorkroomLayer()
  setViewMode('workroom')
  syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId })
  renderWorkroomChrome()
  renderComposerStagedBar()
  renderTimeline()
  refreshAccountAndProjectDrawers()
  connectWorkroomSse(projectId)

  // On desktop, auto-open the latest deliverable / starter template / primary plugin canvas so returning is zero-cliff
  if (window.innerWidth >= 1024 && !workspaceCanvas?.isOpen()) {
    const starterFileId = detail.project?.intakeData?.starterTemplateFileId
    const defaultTarget =
      workspaceCanvas?.getDefaultOpenFile() ||
      (starterFileId ? state.activeFiles.find((f) => f.id === starterFileId) : null)
    const primaryFilenames = state.definition?.canvasPolicy?.primaryArtifactFilenames || []
    const autoOpenPlugin =
      Boolean(state.definition?.canvasPolicy?.autoOpenOnDesktop) &&
      Boolean(state.definition?.canvasPluginId) &&
      state.definition?.canvasPluginId !== 'doc-canvas'
    if (
      defaultTarget &&
      (starterFileId ||
        defaultTarget.area === 'deliverables' ||
        primaryFilenames.includes(defaultTarget.filename) ||
        (autoOpenPlugin && (defaultTarget.area === 'inputs' || defaultTarget.isVirtualOpsCanvas)))
    ) {
      void openFileInWorkspaceCanvas(defaultTarget)
    }
  }
}

async function refreshActiveProjectMeta({ syncEvents = false } = {}) {
  if (!state.activeProjectId) return
  const prevUnlocked = Boolean(state.activeProject?.uploadUnlocked)
  const prevBlocked = isProjectQuotaBlocked(state.activeProject)
  const wasConsult = state.activeProject?.workflowMode === 'consult'

  const detail = await api.getProjectDetail(state.activeProjectId)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  if (Array.isArray(detail.annotations)) {
    state.annotations = detail.annotations
  }
  if (detail.project?.studioStatus) {
    state.studioStatus = detail.project.studioStatus
  }
  state.usageSummary = detail.project?.usageSummary || null
  const nowBlocked = isProjectQuotaBlocked(state.activeProject)

  const updatedFilePayloads = []
  if (syncEvents && Array.isArray(detail.events)) {
    let added = false
    for (const evt of detail.events) {
      if (!state.events.some((existing) => existing.seq === evt.seq)) {
        state.events.push(evt)
        added = true
        if (evt.payload?.kind === 'coordinator_receipt') {
          state.coordinatorReceiptState = {
            ...evt.payload,
            active: true,
            startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
          }
        } else if (evt.payload?.kind === 'file_updated' && evt.payload?.fileId) {
          workspaceCanvas?.invalidateBufferCache?.([
            evt.payload.fileId,
            evt.payload.previousFileId,
          ])
          updatedFilePayloads.push(evt.payload)
        }
      }
    }
    if (added) {
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), state.lastSeq)
      state.closeSse?.updateCursor?.(state.lastSeq)
      renderTimeline()
    }
    state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, sendingMessage, state.activeProject)
    if (!state.awaitingFrontdesk) {
      state.coordinatorReceiptState = null
    }
  }
  if (
    state.activeProject?.status === 'completed' ||
    state.activeProject?.status === 'cancelled'
  ) {
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
  }

  if (wasConsult && !prevUnlocked && detail.project?.uploadUnlocked) {
    showBanner('上传通道已开启，您现在可以随时上传项目文件或补充材料。', 'ok')
  }

  renderWorkroomChrome()
  for (const fp of updatedFilePayloads) {
    workspaceCanvas?.notifyFileUpdated?.(fp)
  }
  if (prevBlocked !== nowBlocked) {
    renderTimeline()
  }
  await Promise.all([refreshCreditsAndSync(), refreshProjectsOnly()])
}

async function refreshCreditsAndSync() {
  if (!state.me?.authenticated || !isBillingEnabled(state.definition)) return
  const [creditsRes, billingRes] = await Promise.all([
    api.getCredits(),
    api.getBillingSummary().catch(() => null),
  ])
  state.credits = creditsRes
  state.billing = billingRes
  const orgs = (billingRes?.accounts || []).filter((a) => a.type === 'organization')
  if (orgs.length > 0) {
    if (!state.selectedOrgId || !orgs.some((o) => o.id === state.selectedOrgId)) {
      state.selectedOrgId =
        billingRes?.activeAccount?.type === 'organization'
          ? billingRes.activeAccount.id
          : orgs[0].id
    }
    if (state.billingModalTab === 'team' || !el('credits-modal')?.classList.contains('hidden')) {
      try {
        state.orgUsage = await api.getOrganizationUsage(state.selectedOrgId)
      } catch {
        state.orgUsage = null
      }
    }
  } else {
    state.selectedOrgId = null
    state.orgUsage = null
  }
  renderTopbarAccountPill()
  refreshAccountAndProjectDrawers()
  renderQuotaSurfaces()
  updateComposerLockAndDisabled()
  if (!el('credits-modal')?.classList.contains('hidden')) {
    renderCreditsModal()
  }
}

async function refreshProjectsOnly() {
  if (!state.me?.authenticated) return
  const res = await api.listProjects()
  state.projects = res.projects || []
  renderStorefrontNavCta()
  refreshAccountAndProjectDrawers()
}

function renderConciergeManualBanner() {
  const bannerEl = el('concierge-manual-banner')
  if (!bannerEl) return
  const proj = state.activeProject
  if (
    state.viewMode !== 'workroom' ||
    !proj ||
    !isManualReleaseProject(proj) ||
    isProjectClosed(proj)
  ) {
    bannerEl.classList.add('hidden')
    bannerEl.replaceChildren()
    return
  }

  const hasOfficialDeliverable =
    proj.status === 'delivered' || hasPostStarterDeliverables(state.activeFiles, proj)
  let hasFollowUpAfterDeliverable = false
  if (hasOfficialDeliverable) {
    let lastDeliverableSeq = 0
    let lastCustomerSeq = 0
    for (const evt of state.events || []) {
      if (evt?.payload?.kind === 'card' && evt.payload.card?.type === 'deliverable_bundle') {
        lastDeliverableSeq = Math.max(lastDeliverableSeq, Number(evt.seq || 0))
      }
      if (evt?.actor?.role === 'customer' && evt.payload?.kind === 'text') {
        lastCustomerSeq = Math.max(lastCustomerSeq, Number(evt.seq || 0))
      }
    }
    hasFollowUpAfterDeliverable = lastCustomerSeq > lastDeliverableSeq
  }

  const showPendingCopy = !hasOfficialDeliverable || hasFollowUpAfterDeliverable
  const inputCount = (state.activeFiles || []).filter(
    (f) => f && f.area === 'inputs' && !String(f.mimeType || '').startsWith('audio/'),
  ).length

  bannerEl.replaceChildren()
  const inner = document.createElement('div')
  inner.className = 'concierge-manual-inner'

  const dot = document.createElement('span')
  dot.className = 'concierge-manual-dot'
  dot.setAttribute('aria-hidden', 'true')

  const copy = document.createElement('div')
  copy.className = 'concierge-manual-copy'
  if (showPendingCopy) {
    const strong = document.createElement('strong')
    strong.textContent =
      inputCount > 0 && !hasOfficialDeliverable
        ? `已收到全部 ${inputCount} 份资料 · 已受理 · 专属交付团队正在定制打磨`
        : '已受理 · 专属交付团队正在定制打磨'
    copy.append(
      strong,
      document.createTextNode(' — 您可随时补充材料或留言，成稿审核完成后将第一时间推送至右侧画布'),
    )
  } else {
    const strong = document.createElement('strong')
    strong.textContent = '正式成稿已推送至右侧画布'
    copy.append(
      strong,
      document.createTextNode(' — 请查收并确认验收；如需微调可随时继续补充材料或留言'),
    )
  }

  inner.append(dot, copy)
  bannerEl.appendChild(inner)
  bannerEl.classList.remove('hidden')
}

function renderOperatorControlBar() {
  const barEl = el('operator-control-bar')
  if (!barEl) return
  const proj = state.activeProject
  if (
    !state.me?.isExplicitOperator ||
    state.viewMode !== 'workroom' ||
    !proj ||
    proj.purgedAt
  ) {
    barEl.classList.add('hidden')
    barEl.replaceChildren()
    return
  }

  const isManual = isManualReleaseProject(proj)
  const inboxEntry = (state.operatorProjects || []).find((p) => p.id === proj.id)
  const customerName = inboxEntry?.customerDisplayName || proj.subject
  const workingCount = (state.activeFiles || []).filter(
    (f) =>
      f &&
      f.area === 'working' &&
      !String(f.filename || '').startsWith('.ar-') &&
      !String(f.path || '').startsWith('specialists/'),
  ).length

  barEl.replaceChildren()
  const inner = document.createElement('div')
  inner.className = 'operator-control-inner'

  const left = document.createElement('div')
  left.className = 'operator-control-left'

  const eyebrow = document.createElement('span')
  eyebrow.className = 'operator-bar-eyebrow'
  eyebrow.textContent = '运营把关台'

  const modePill = document.createElement('span')
  modePill.id = 'operator-release-mode-badge'
  modePill.className = `operator-mode-pill ${isManual ? 'is-manual' : 'is-auto'}`
  modePill.textContent = isManual ? '人工把关' : '自动交付'

  left.append(eyebrow, modePill)

  if (proj.subject && proj.subject !== state.me.subject) {
    const cust = document.createElement('span')
    cust.className = 'operator-bar-customer'
    cust.textContent = `客户：${customerName}`
    cust.title = `${customerName} (${proj.subject})`
    left.appendChild(cust)
  }

  const actions = document.createElement('div')
  actions.className = 'operator-control-actions'

  const toggleBtn = document.createElement('button')
  toggleBtn.type = 'button'
  toggleBtn.id = 'btn-operator-toggle-mode'
  toggleBtn.className = 'operator-bar-btn'
  toggleBtn.textContent = isManual ? '切换为自动交付' : '切换为人工把关'
  toggleBtn.addEventListener('click', () => {
    void handleOperatorToggleReleaseMode(toggleBtn)
  })

  const uploadWorkingBtn = document.createElement('button')
  uploadWorkingBtn.type = 'button'
  uploadWorkingBtn.id = 'btn-operator-upload-working'
  uploadWorkingBtn.className = 'operator-bar-btn'
  uploadWorkingBtn.textContent = '+ 上传内部草稿'
  uploadWorkingBtn.addEventListener('click', () => {
    el('operator-working-file-input')?.click()
  })

  const publishBtn = document.createElement('button')
  publishBtn.type = 'button'
  publishBtn.id = 'btn-operator-publish-release'
  publishBtn.className = 'operator-bar-btn is-primary'
  publishBtn.textContent = workingCount > 0 ? `正式发布交付 (${workingCount})` : '正式发布交付'
  publishBtn.addEventListener('click', () => {
    openOperatorReleaseModal()
  })

  actions.append(toggleBtn, uploadWorkingBtn, publishBtn)
  inner.append(left, actions)
  barEl.appendChild(inner)
  barEl.classList.remove('hidden')
}

async function handleOperatorToggleReleaseMode(triggerBtn = null) {
  if (!state.activeProjectId || !state.activeProject || !state.me?.isExplicitOperator) return
  const nextMode = isManualReleaseProject(state.activeProject) ? 'auto' : 'manual_release'
  if (triggerBtn) triggerBtn.disabled = true
  try {
    const res = await api.updateProjectReleaseMode(state.activeProjectId, nextMode)
    if (res?.project) {
      state.activeProject = res.project
    }
    renderWorkroomChrome()
    void refreshOperatorInbox()
    showToast(
      nextMode === 'manual_release'
        ? '已切换为「人工把关」模式（暂停 AI 自动回复，客户不可见内部草稿）'
        : '已切换为「自动交付」模式',
      'ok',
      3600,
    )
  } catch (err) {
    showToast(err?.message || '切换交付模式失败', 'warn')
  } finally {
    if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false
  }
}

function getOperatorWorkingFiles() {
  return (state.activeFiles || []).filter(
    (f) =>
      f &&
      f.area === 'working' &&
      !String(f.filename || '').startsWith('.ar-') &&
      !String(f.path || '').startsWith('specialists/') &&
      !String(f.path || '').startsWith('working/specialists/'),
  )
}

function renderOperatorReleaseFileOptions() {
  const listEl = el('operator-release-file-list')
  if (!listEl) return
  listEl.replaceChildren()
  const workingFiles = getOperatorWorkingFiles()
  const confirmBtn = el('btn-operator-release-confirm')

  if (workingFiles.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'operator-release-empty'
    empty.textContent = '当前项目内部草稿区暂无文件，请先点击上方「+ 上传内部草稿」或在右侧画布保存草稿。'
    listEl.appendChild(empty)
    if (confirmBtn) confirmBtn.disabled = true
    return
  }

  if (confirmBtn) confirmBtn.disabled = false
  const ordered = [...workingFiles].reverse()
  ordered.forEach((f, idx) => {
    const row = document.createElement('label')
    row.className = 'operator-release-file-option'

    const cb = document.createElement('input')
    cb.type = 'checkbox'
    cb.name = 'workingFileId'
    cb.value = f.id
    cb.checked = idx === 0

    const meta = document.createElement('span')
    meta.className = 'operator-release-file-meta'
    const nameEl = document.createElement('span')
    nameEl.className = 'operator-release-file-name'
    nameEl.textContent = f.filename
    const subEl = document.createElement('span')
    subEl.className = 'operator-release-file-sub'
    subEl.textContent = `${f.path} · ${formatBytes(f.bytes)}`
    meta.append(nameEl, subEl)

    row.append(cb, meta)
    listEl.appendChild(row)
  })
}

function openOperatorReleaseModal() {
  if (!state.me?.isExplicitOperator || !state.activeProjectId) return
  const modal = el('operator-release-modal')
  if (!modal) return
  const errEl = el('operator-release-error')
  if (errEl) {
    errEl.textContent = ''
    errEl.classList.add('hidden')
  }
  const msgEl = el('operator-release-message')
  if (msgEl && !msgEl.value.trim()) {
    msgEl.value = ''
  }
  renderOperatorReleaseFileOptions()
  modal.classList.remove('hidden')
}

function closeOperatorReleaseModal() {
  el('operator-release-modal')?.classList.add('hidden')
}

async function handleOperatorUploadWorkingFiles(pickedFiles) {
  const list = Array.from(pickedFiles || []).filter(Boolean)
  if (!state.activeProjectId || !state.me?.isExplicitOperator || list.length === 0) return
  try {
    for (const file of list) {
      await api.uploadProjectFile(state.activeProjectId, file, null, { area: 'working' })
    }
    await refreshActiveProjectMeta()
    renderOperatorReleaseFileOptions()
    void refreshOperatorInbox()
    showToast(`已上传 ${list.length} 份内部草稿（客户不可见）`, 'ok', 3200)
  } catch (err) {
    showToast(err?.message || '上传内部草稿失败', 'warn')
  }
}

async function handleOperatorSubmitRelease(evt) {
  evt.preventDefault()
  if (!state.activeProjectId || !state.me?.isExplicitOperator) return
  const errEl = el('operator-release-error')
  const confirmBtn = el('btn-operator-release-confirm')
  errEl?.classList.add('hidden')

  const checkedIds = Array.from(
    document.querySelectorAll('#operator-release-file-list input[name="workingFileId"]:checked'),
  )
    .map((input) => input.value)
    .filter(Boolean)

  if (checkedIds.length === 0) {
    if (errEl) {
      errEl.textContent = '请至少勾选一份内部草稿文件再发布交付。'
      errEl.classList.remove('hidden')
    }
    return
  }

  const message = el('operator-release-message')?.value?.trim() || ''
  if (confirmBtn) {
    confirmBtn.disabled = true
    confirmBtn.textContent = '正在发布…'
  }
  try {
    const res = await api.publishOperatorRelease(state.activeProjectId, {
      workingFileIds: checkedIds,
      ...(message ? { message } : {}),
    })
    closeOperatorReleaseModal()
    if (el('operator-release-message')) el('operator-release-message').value = ''
    await refreshActiveProjectMeta({ syncEvents: true })
    void refreshOperatorInbox()
    const firstDelivered = Array.isArray(res?.deliveredFiles) ? res.deliveredFiles[0] : null
    if (firstDelivered && window.innerWidth >= 1024) {
      void openFileInWorkspaceCanvas(firstDelivered)
    }
    showToast(`已正式发布 ${res?.deliveredFiles?.length || checkedIds.length} 份交付成稿给客户`, 'ok', 3800)
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || '正式发布交付失败，请重试'
      errEl.classList.remove('hidden')
    }
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false
      confirmBtn.textContent = '正式交付给客户'
    }
  }
}

// ---- Inline Project Rename (`PATCH /api/container/v1/projects/:id`) ----

function cancelInlineProjectRename() {
  inlineRenaming = false
  el('workroom-title')?.classList.remove('hidden')
  el('workroom-title-input')?.classList.add('hidden')
  el('btn-rename-project')?.classList.remove('hidden')
}

function startInlineProjectRename() {
  const proj = state.activeProject
  if (!proj || proj.purgedAt || inlineRenaming) return
  const titleEl = el('workroom-title')
  const inputEl = el('workroom-title-input')
  const btnEl = el('btn-rename-project')
  if (!titleEl || !inputEl) return
  inlineRenaming = true
  inputEl.value = proj.title || ''
  titleEl.classList.add('hidden')
  btnEl?.classList.add('hidden')
  inputEl.classList.remove('hidden')
  inputEl.focus()
  inputEl.select()
}

async function commitInlineProjectRename() {
  if (!inlineRenaming) return
  const proj = state.activeProject
  const inputEl = el('workroom-title-input')
  const nextTitle = String(inputEl?.value || '').trim()
  cancelInlineProjectRename()
  if (!proj || !nextTitle || nextTitle === proj.title) return

  const prevTitle = proj.title
  proj.title = nextTitle
  if (el('workroom-title')) el('workroom-title').textContent = nextTitle
  try {
    const res = await api.renameProject(proj.id, nextTitle)
    const updatedProj = res?.project || { ...proj, title: nextTitle, updatedAt: new Date().toISOString() }
    if (res?.project) {
      state.activeProject = res.project
    }
    const sortByUpdatedDesc = (a, b) =>
      Date.parse(b?.updatedAt || b?.createdAt || 0) - Date.parse(a?.updatedAt || a?.createdAt || 0)
    if (Array.isArray(state.projects)) {
      let found = false
      state.projects = state.projects.map((item) => {
        if (item && item.id === proj.id) {
          found = true
          return { ...item, ...updatedProj, title: updatedProj.title || nextTitle }
        }
        return item
      })
      if (!found && updatedProj.subject === state.me?.subject) {
        state.projects.unshift(updatedProj)
      }
      state.projects.sort(sortByUpdatedDesc)
    }
    if (Array.isArray(state.operatorProjects) && state.operatorProjects.length > 0) {
      state.operatorProjects = state.operatorProjects
        .map((item) =>
          item && item.id === proj.id
            ? {
                ...item,
                title: updatedProj.title || nextTitle,
                updatedAt: updatedProj.updatedAt || new Date().toISOString(),
              }
            : item,
        )
        .sort(sortByUpdatedDesc)
    }
    if (el('workroom-title')) el('workroom-title').textContent = updatedProj.title || nextTitle
    renderStorefrontNavCta()
    refreshAccountAndProjectDrawers()
    showToast('项目名称已更新')
  } catch (err) {
    proj.title = prevTitle
    if (el('workroom-title')) el('workroom-title').textContent = prevTitle
    showToast(err?.message || '重命名失败，请重试', 'warn')
  }
}

function renderWorkroomChrome() {
  const proj = state.activeProject
  if (!proj) return

  const titleEl = el('workroom-title')
  if (titleEl && !inlineRenaming) titleEl.textContent = proj.title
  const renameBtn = el('btn-rename-project')
  if (renameBtn && !inlineRenaming) {
    renameBtn.classList.toggle('hidden', Boolean(proj.purgedAt))
  }

  const phaseEl = el('workroom-phase-text')
  if (phaseEl) phaseEl.textContent = deriveStageDisplayLabel(state.definition, proj, state.activeFiles)

  if (proj.purgedAt) {
    showBanner('此项目已清理，云端文件已删除。', 'info')
  } else if (proj.status === 'completed') {
    const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
    const hasOpsDecidedTimeline =
      isOpsCanvas &&
      (state.events || []).some(
        (e) =>
          e?.payload?.meta?.callbackStatus === 'sent' ||
          e?.payload?.kind === 'card_response',
      )
    if (proj.intakeData?.signalCase?.status === 'recovered_upstream') {
      showBanner('上游渠道探针已恢复正常，本工单关联门禁已自动失效归档。', 'ok')
    } else if (hasOpsDecidedTimeline) {
      showBanner('')
    } else if (!isBillingEnabled(state.definition)) {
      showBanner('此工单已完成审批并已回执。', 'ok')
    } else {
      showBanner('此项目已完成验收归档，感谢您的信任。', 'ok')
    }
  }

  renderOperatorControlBar()
  renderConciergeManualBanner()
  refreshFrontdeskIndicator()
  renderQuotaSurfaces()
  updateComposerLockAndDisabled()

  workspaceCanvas?.setProjectContext({
    definition: state.definition,
    project: proj,
    isExplicitOperator: Boolean(state.me?.isExplicitOperator),
    files: state.activeFiles,
    events: state.events,
    sharedSpaces: state.sharedSpaces,
    annotations: state.annotations,
    annotationPresets: state.definition?.annotationPresets,
  })
  updateOpenCanvasButton()
  updateSpaceTriggerBadges()

  renderStudioStrip(el('studio-status-strip'), {
    project: proj,
    definition: state.definition,
    studioStatus: state.studioStatus,
    onOpenProgress: () => openStudioProgressDrawer('project'),
  })
  financeStorefront?.adaptWorkroomChrome({
    project: proj,
    studioStatus: state.studioStatus,
  })

  const teamState = renderTeamOpsSurfaces()
  renderCurrentStudioDrawer()
  ensureFallbackPolling()
  return teamState
}

function renderTeamOpsSurfaces() {
  if (!state.activeProject || state.viewMode !== 'workroom') {
    renderLiveTeamBar(el('live-team-bar'), { specialists: [] })
    renderLiveOpsFeed(el('live-ops-feed'), { opsFeed: [], subagentTree: null })
    return {
      specialists: [],
      activeSpecialists: [],
      coordinatorReceipt: null,
      opsFeed: [],
      canvasActivities: [],
    }
  }

  const teamState = deriveTeamState({
    definition: state.definition,
    studioStatus: state.studioStatus,
    events: state.events,
    awaitingFrontdesk: isProjectClosed(state.activeProject) ? false : state.awaitingFrontdesk,
    coordinatorReceiptState: isProjectClosed(state.activeProject) ? null : state.coordinatorReceiptState,
  })
  state.canvasActivities = teamState.canvasActivities

  const handleJump = (fileOrId, item, opts = {}) => {
    if (!fileOrId) return
    if (item?.targetSection || (Array.isArray(item?.annotationIds) && item.annotationIds.length > 0)) {
      const firstAnnId = item.annotationIds?.[0] || null
      const matchedAnn = firstAnnId
        ? getAnnotationList().find((a) => a.id === firstAnnId)
        : null
      if (matchedAnn?.anchor) {
        void workspaceCanvas?.openAndFocus(fileOrId, { ...matchedAnn.anchor, annotationId: matchedAnn.id })
        return
      }
      if (item?.targetSection && !opts.diff) {
        void workspaceCanvas?.openAndFocus(fileOrId, {
          targetKind: 'file',
          targetId: fileOrId,
          locator: { kind: 'section', sectionTitle: item.targetSection },
        })
        return
      }
    }
    openFileInWorkspaceCanvas(fileOrId, opts)
  }

  renderLiveTeamBar(el('live-team-bar'), {
    specialists: teamState.specialists,
    studioStatus: state.studioStatus,
    opsFeed: teamState.opsFeed,
    subagentTree: teamState.subagentTree,
    sseStatus: state.sseStatus,
    opsCount: teamState.opsFeed.length,
    opsExpanded: state.liveOpsExpanded,
    onToggleOps: () => {
      state.liveOpsExpanded = !state.liveOpsExpanded
      renderTeamOpsSurfaces()
    },
    onJumpToFile: handleJump,
  })

  renderLiveOpsFeed(el('live-ops-feed'), {
    opsFeed: teamState.opsFeed,
    subagentTree: teamState.subagentTree,
    expanded: state.liveOpsExpanded,
    onToggleExpand: () => {
      state.liveOpsExpanded = !state.liveOpsExpanded
      renderTeamOpsSurfaces()
    },
    onJumpToFile: handleJump,
  })

  workspaceCanvas?.setCanvasActivity?.(teamState.canvasActivities)

  return teamState
}

function renderCurrentStudioDrawer() {
  renderStudioProgressDrawer(el('studio-drawer-body'), {
    tabsEl: el('studio-drawer-tabs'),
    quotaSectionEl: el('studio-quota-section'),
    activeTab: state.studioDrawerTab,
    activeFileId: state.activeCanvasFileId,
    project: state.activeProject,
    definition: state.definition,
    files: state.activeFiles,
    uploadingFiles: state.uploadingFiles,
    sharedSpaces: state.sharedSpaces,
    studioStatus: state.studioStatus,
    onSelectTab: (nextTab) => {
      state.studioDrawerTab = nextTab === 'shared' ? 'shared' : 'project'
      renderCurrentStudioDrawer()
      if (state.studioDrawerTab === 'shared' && state.me?.authenticated) {
        void refreshSharedSpaces()
      }
    },
    onPurge: handlePurgeActiveProject,
    onOpenFileInCanvas: openFileInWorkspaceCanvas,
    onPromoteProjectFile: handlePromoteProjectFile,
    onDeleteProjectFile: handleDeleteProjectFile,
    onImportSharedFile: handleImportSharedFileToProject,
    onUploadProjectFiles: handleUploadProjectFiles,
    onUploadSharedFiles: handleUploadSharedFiles,
    onDeleteSharedFile: handleDeleteSharedFile,
  })
  financeStorefront?.adaptDrawerDom({
    project: state.activeProject,
    studioStatus: state.studioStatus,
    usageSummary: state.activeProject ? getUsageSummary(state.activeProject) : null,
  })
}

function formatUploadBatchLabel(names = []) {
  const clean = names.filter(Boolean)
  if (clean.length === 0) return ''
  if (clean.length === 1) return clean[0]
  return `${clean[0]} 等 ${clean.length} 个文件`
}

function getMaxUploadFileBytes() {
  const configured = Number(state.definition?.bridgePolicy?.maxFileBytes)
  return Number.isFinite(configured) && configured > 0 ? configured : DEFAULT_MAX_FILE_BYTES
}

async function handleUploadProjectFiles(pickedFiles, dropMeta = null) {
  if (Array.isArray(dropMeta?.warnings) && dropMeta.warnings.length > 0) {
    showToast(dropMeta.warnings.join('；'), 'warn', 5500)
  }

  const list = Array.from(pickedFiles || []).filter(Boolean)
  if (list.length === 0) {
    if (dropMeta?.skippedJunkCount > 0) {
      showSpaceUploadNotice('文件夹中仅包含系统临时文件，未发现可上传资料', { tone: 'warn', autoHideMs: 3800 })
    } else if (dropMeta?.folderCount > 0) {
      showSpaceUploadNotice('拖入的文件夹为空，未发现可上传资料', { tone: 'warn', autoHideMs: 3800 })
    } else if (dropMeta?.warnings?.length > 0) {
      showSpaceUploadNotice(dropMeta.warnings[0], { tone: 'warn', autoHideMs: 4200 })
    } else {
      showSpaceUploadNotice('')
    }
    return
  }

  if (state.activeProject && isUploadLocked(state.activeProject)) {
    showSpaceUploadNotice('当前处于咨询阶段，确认方案后即可上传文件', { tone: 'warn', autoHideMs: 3600 })
    return
  }

  if (state.activeProject && isProjectClosed(state.activeProject)) {
    showSpaceUploadNotice('当前项目已归档或清理，无法继续上传文件', { tone: 'warn', autoHideMs: 3600 })
    return
  }

  let targetProjectId = state.activeProjectId
  let createdQuietly = false
  const batchIds = new Set()
  const maxFileBytes = getMaxUploadFileBytes()
  const batchLabel = formatUploadBatchLabel(list.map((f) => f.uploadName || f.name))
  showSpaceUploadNotice(
    list.length > 1 ? `正在上传 0 / ${list.length} 份资料…` : `正在放入「项目空间」：${batchLabel}…`,
    { tone: 'uploading', autoHideMs: 0 },
  )

  try {
    if (!targetProjectId) {
      const seedName = (list[0]?.uploadName || list[0]?.name || '').replace(/\.[^.]+$/, '') || '新项目资料'
      const created = await createOrGetConsultProject(seedName, 'space_drop')
      targetProjectId = created.project.id
      createdQuietly = created.isNewlyCreated
      state.activeProjectId = targetProjectId
      state.activeProject = created.project
      state.activeFiles = []
      state.events = []
      state.annotations = []
      state.lastSeq = 0
      rememberActiveProjectId(targetProjectId)
      enterWorkroomLayer()
      setViewMode('workroom')
      syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: targetProjectId })
      renderWorkroomChrome()
      renderTimeline()
      connectWorkroomSse(targetProjectId)
    }

    const activeUploads = new Map()
    const syncUploadingUi = () => {
      const others = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
        (u) => u && !batchIds.has(u.localId),
      )
      state.uploadingFiles = [...others, ...Array.from(activeUploads.values())]
      renderCurrentStudioDrawer()
    }

    const result = await api.uploadProjectFiles(targetProjectId, list, {
      prefix: null,
      maxFileBytes,
      onFileStatus: ({ localId, file, status, error, message }) => {
        batchIds.add(localId)
        activeUploads.set(localId, {
          localId,
          name: file.uploadName || file.name,
          bytes: file.size,
          status,
          area: 'inputs',
          errorMessage: message || error?.message || '',
        })
        syncUploadingUi()
      },
      onProgress: ({ completed, total }) => {
        if (total > 1) {
          showSpaceUploadNotice(`正在上传 ${completed} / ${total} 份资料…`, {
            tone: 'uploading',
            autoHideMs: 0,
          })
        }
      },
    })

    await refreshActiveProjectMeta({ syncEvents: createdQuietly })

    // Immediately drop completed items from this batch once persisted in activeFiles
    state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
      (u) => u && (!batchIds.has(u.localId) || u.status !== 'done'),
    )
    renderCurrentStudioDrawer()
    updateSpaceTriggerBadges()

    if (result.errors.length > 0 && result.uploaded.length === 0) {
      const summary = result.summary || formatUploadFailureSummary(result.uploaded, result.errors, maxFileBytes)
      showSpaceUploadNotice(summary || '文件上传失败，请重试', { tone: 'warn', autoHideMs: 5200 })
    } else if (result.errors.length > 0) {
      stageUploadedFilesForProject(targetProjectId, result.uploaded)
      renderComposerStagedBar()
      pulseSpaceTriggerBadges()
      const summary = result.summary || formatUploadFailureSummary(result.uploaded, result.errors, maxFileBytes)
      showSpaceUploadNotice(summary, { tone: 'warn', autoHideMs: 5600 })
    } else if (result.uploaded.length > 0) {
      stageUploadedFilesForProject(targetProjectId, result.uploaded)
      renderComposerStagedBar()
      if (state.events.length === 0 && isBlankProject(state.activeProject)) {
        renderTimeline()
      }
      pulseSpaceTriggerBadges()
      const uploadedLabel = formatUploadBatchLabel(result.uploaded.map((f) => f.filename))
      showSpaceUploadNotice(
        `已放入「项目空间」：${uploadedLabel}（已暂存，发消息或点「一并交给团队」后处理）`,
        { tone: 'ok', autoHideMs: 3800 },
      )
      if (state.definition?.canvasPluginId === 'sheet') {
        const uploadedSheet = result.uploaded.find((f) =>
          ['.xlsx', '.xls', '.csv'].includes(getFileExtension(f?.filename)),
        )
        if (uploadedSheet && (window.innerWidth >= 1024 || workspaceCanvas?.isOpen())) {
          void openFileInWorkspaceCanvas(uploadedSheet)
        }
      }
    }

    if ((state.uploadingFiles || []).some((u) => batchIds.has(u.localId))) {
      setTimeout(() => {
        state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
          (u) => u && !batchIds.has(u.localId),
        )
        renderCurrentStudioDrawer()
      }, 1600)
    }
  } catch (err) {
    state.uploadingFiles = (Array.isArray(state.uploadingFiles) ? state.uploadingFiles : []).filter(
      (u) => u && !batchIds.has(u.localId),
    )
    renderCurrentStudioDrawer()
    showSpaceUploadNotice(err?.message || '放入「项目空间」失败，请重试', { tone: 'warn', autoHideMs: 4000 })
  }
}

function openStudioProgressDrawer(tab = null) {
  if (tab === 'project' || tab === 'shared') {
    state.studioDrawerTab = tab
  } else if (!state.activeProject) {
    state.studioDrawerTab = 'shared'
  }
  showSpaceUploadNotice('')
  renderQuotaSurfaces()
  renderCurrentStudioDrawer()
  openDrawer('drawer-studio')
  if (state.me?.authenticated) {
    void refreshSharedSpaces()
  }
}

function toggleStudioProgressDrawer(tab = 'project') {
  if (isStudioDrawerOpen() && (!tab || state.studioDrawerTab === tab)) {
    closeAllDrawers()
    return
  }
  openStudioProgressDrawer(tab)
}

async function handlePromoteProjectFile(file) {
  if (!state.activeProjectId || !file?.id) return
  try {
    const res = await api.promoteProjectFileToShared(state.activeProjectId, file.id)
    await refreshSharedSpaces()
    showSpaceUploadNotice(
      res.deduplicated
        ? `共享空间中已有「${file.filename}」`
        : `已存入「共享空间」：${file.filename}`,
      { tone: 'ok', autoHideMs: 3200 },
    )
  } catch (err) {
    showSpaceUploadNotice(err.message || '存入共享空间失败', { tone: 'warn', autoHideMs: 3800 })
  }
}

async function handleDeleteProjectFile(file) {
  if (!state.activeProjectId || !file?.id) return
  const projectId = state.activeProjectId
  const wasCanvasFile = state.activeCanvasFileId === file.id
  try {
    await api.deleteProjectFile(projectId, file.id)
    if (Array.isArray(state.stagedFilesByProject[projectId])) {
      state.stagedFilesByProject[projectId] = state.stagedFilesByProject[projectId].filter(
        (item) => item && item.id !== file.id,
      )
      persistStagedFilesToSession()
    }
    workspaceCanvas?.invalidateBufferCache?.([file.id])
    await refreshActiveProjectMeta()
    renderComposerStagedBar()
    if (wasCanvasFile) {
      const nextTarget = workspaceCanvas?.getDefaultOpenFile()
      if (nextTarget) {
        void openFileInWorkspaceCanvas(nextTarget)
      } else {
        workspaceCanvas?.close({ skipFlush: true })
      }
    }
    showToast(`已从项目空间移除「${file.filename}」`)
  } catch (err) {
    showToast(err?.message || '移除项目文件失败', 'warn')
  }
}

async function handleImportSharedFileToProject(spaceFile) {
  if (!spaceFile?.id) return
  try {
    await ensureGuestAuthenticated()
    let targetProjectId = state.activeProjectId
    if (!targetProjectId) {
      const cleanName = String(spaceFile.filename || '').replace(/\.[^.]+$/, '').trim() || '共享资料项目'
      const created = await api.createProject({
        title: cleanName,
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
      })
      targetProjectId = created.project.id
      await openProject(targetProjectId)
      void refreshProjectsOnly().catch(() => {})
    }

    const res = await api.importSharedFileToProject(targetProjectId, spaceFile.id)
    if (res?.file) {
      stageUploadedFilesForProject(targetProjectId, [res.file])
    }
    await refreshActiveProjectMeta()
    renderComposerStagedBar()
    if (state.events.length === 0 && (isBlankProject(state.activeProject) || isManualReleaseProject(state.activeProject))) {
      renderTimeline()
    }
    pulseSpaceTriggerBadges()
    showToast(
      res?.deduplicated
        ? `项目空间中已有「${spaceFile.filename}」`
        : `已将「${spaceFile.filename}」引入当前项目`,
      'ok',
      3400,
    )
    if (state.definition?.canvasPluginId === 'sheet' && res?.file) {
      const ext = getFileExtension(res.file.filename)
      if (['.xlsx', '.xls', '.csv'].includes(ext) && (window.innerWidth >= 1024 || workspaceCanvas?.isOpen())) {
        void openFileInWorkspaceCanvas(res.file)
      }
    }
  } catch (err) {
    showToast(err?.message || '引入共享资料失败', 'warn')
  }
}

async function handleUploadSharedFiles(pickedFiles, dropMeta = null) {
  if (Array.isArray(dropMeta?.warnings) && dropMeta.warnings.length > 0) {
    showToast(dropMeta.warnings.join('；'), 'warn', 5500)
  }

  const list = Array.from(pickedFiles || []).filter(Boolean)
  if (list.length === 0) {
    if (dropMeta?.skippedJunkCount > 0) {
      showSpaceUploadNotice('文件夹中仅包含系统临时文件，未发现可上传资料', { tone: 'warn', autoHideMs: 3800 })
    } else if (dropMeta?.folderCount > 0) {
      showSpaceUploadNotice('拖入的文件夹为空，未发现可上传资料', { tone: 'warn', autoHideMs: 3800 })
    } else {
      showSpaceUploadNotice('')
    }
    return
  }

  const maxFileBytes = getMaxUploadFileBytes()
  const batchLabel = formatUploadBatchLabel(list.map((f) => f.uploadName || f.name))
  showSpaceUploadNotice(
    list.length > 1 ? `正在上传 0 / ${list.length} 份资料到「共享空间」…` : `正在放入「共享空间」：${batchLabel}…`,
    { tone: 'uploading', autoHideMs: 0 },
  )
  try {
    await ensureGuestAuthenticated()
    const result = await api.uploadSharedFiles(list, {
      maxFileBytes,
      onProgress: ({ completed, total }) => {
        if (total > 1) {
          showSpaceUploadNotice(`正在上传 ${completed} / ${total} 份资料到「共享空间」…`, {
            tone: 'uploading',
            autoHideMs: 0,
          })
        }
      },
    })
    await refreshSharedSpaces()
    if (result.errors.length > 0) {
      const summary = result.summary || formatUploadFailureSummary(result.uploaded, result.errors, maxFileBytes)
      showSpaceUploadNotice(summary, { tone: 'warn', autoHideMs: 5200 })
    } else {
      showSpaceUploadNotice(`已放入「共享空间」：${batchLabel}`, { tone: 'ok', autoHideMs: 3400 })
    }
  } catch (err) {
    showSpaceUploadNotice(err.message || '上传共享空间失败', { tone: 'warn', autoHideMs: 4000 })
  }
}

async function handleDeleteSharedFile(file) {
  if (!file?.id) return
  if (!window.confirm(`确认从我的共享空间移除「${file.filename}」？`)) {
    return
  }
  try {
    await api.deleteSharedFile(file.id)
    await refreshSharedSpaces()
    showToast('已从共享空间移除')
  } catch (err) {
    showToast(err.message || '移除共享空间文件失败', 'warn')
  }
}

function appendInlineFormattedTokens(targetEl, line) {
  const tokenRegex = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g
  let lastIndex = 0
  let match
  tokenRegex.lastIndex = 0
  while ((match = tokenRegex.exec(line)) !== null) {
    if (match.index > lastIndex) {
      targetEl.appendChild(document.createTextNode(line.slice(lastIndex, match.index)))
    }
    const token = match[0]
    if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
      const strong = document.createElement('strong')
      strong.textContent = token.slice(2, -2)
      targetEl.appendChild(strong)
    } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
      const code = document.createElement('code')
      code.textContent = token.slice(1, -1)
      targetEl.appendChild(code)
    } else {
      targetEl.appendChild(document.createTextNode(token))
    }
    lastIndex = match.index + token.length
  }
  if (lastIndex < line.length) {
    targetEl.appendChild(document.createTextNode(line.slice(lastIndex)))
  }
}

function renderFormattedText(containerEl, text) {
  if (!containerEl || !text) return
  const lines = String(text).split(/\r?\n/)
  let i = 0

  while (i < lines.length) {
    const line = lines[i]
    if (/^>\s?/.test(line)) {
      const quoteBlock = document.createElement('div')
      quoteBlock.className = 'msg-quote-block'
      let qIdx = 0
      while (i < lines.length && /^>\s?/.test(lines[i])) {
        const qLine = lines[i].replace(/^>\s?/, '')
        const p = document.createElement('div')
        p.className =
          qIdx === 0 && (qLine.includes('【引用修订】') || qLine.includes('【引用共享空间】'))
            ? 'msg-quote-head'
            : 'msg-quote-line'
        appendInlineFormattedTokens(p, qLine)
        quoteBlock.appendChild(p)
        qIdx += 1
        i += 1
      }
      containerEl.appendChild(quoteBlock)
      if (i < lines.length && lines[i].trim() === '') {
        i += 1
      }
      continue
    }

    if (/^\s*[-•]\s+/.test(line)) {
      const ul = document.createElement('ul')
      ul.className = 'msg-list'
      while (i < lines.length && /^\s*[-•]\s+/.test(lines[i])) {
        const li = document.createElement('li')
        appendInlineFormattedTokens(li, lines[i].replace(/^\s*[-•]\s+/, ''))
        ul.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ul)
      if (i < lines.length && lines[i].trim() === '') i += 1
      continue
    }

    if (/^\s*\d+\.\s+/.test(line)) {
      const ol = document.createElement('ol')
      ol.className = 'msg-list is-ordered'
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        const li = document.createElement('li')
        appendInlineFormattedTokens(li, lines[i].replace(/^\s*\d+\.\s+/, ''))
        ol.appendChild(li)
        i += 1
      }
      containerEl.appendChild(ol)
      if (i < lines.length && lines[i].trim() === '') i += 1
      continue
    }

    if (line.trim() === '') {
      i += 1
      continue
    }

    const para = document.createElement('div')
    para.className = 'msg-para'
    let firstInPara = true
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !/^>\s?/.test(lines[i]) &&
      !/^\s*[-•]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      if (!firstInPara) {
        para.appendChild(document.createElement('br'))
      }
      appendInlineFormattedTokens(para, lines[i])
      firstInPara = false
      i += 1
    }
    containerEl.appendChild(para)
  }
}

function isAutoVoicePlaceholderBody(body, attachments) {
  if (!attachments?.some(isVoiceAttachment)) return false
  const trimmed = String(body || '').trim()
  return /^\[语音消息(?:\s+\d+["”']?)?\]$/.test(trimmed) || trimmed === ''
}

function getFailedMessagesForCurrentView() {
  const list = Array.isArray(state.failedMessages) ? state.failedMessages : []
  if (state.viewMode === 'workroom' && state.activeProjectId) {
    return list.filter((m) => !m.projectId || m.projectId === state.activeProjectId)
  }
  return list
}

function buildFailedMessageCard(entry, { compact = false } = {}) {
  const card = document.createElement('div')
  card.className = `failed-msg-card${compact ? ' is-compact' : ''}`
  card.dataset.failedLocalId = entry.localId

  const textWrap = document.createElement('div')
  textWrap.className = 'failed-msg-copy'

  const head = document.createElement('div')
  head.className = 'failed-msg-head'
  const badge = document.createElement('span')
  badge.className = 'failed-msg-badge'
  badge.textContent = '发送失败'
  const errNote = document.createElement('span')
  errNote.className = 'failed-msg-err'
  errNote.textContent = entry.errorMessage || '网络波动导致未能送达，草稿与附件已为您保留'
  head.append(badge, errNote)

  const preview = document.createElement('div')
  preview.className = 'failed-msg-preview'
  const attNote =
    entry.attachments?.length > 0
      ? `（含 ${entry.attachments.length} 个已上传附件）`
      : entry.pendingFiles?.length > 0
        ? `（含 ${entry.pendingFiles.length} 个待传附件）`
        : ''
  preview.textContent = `${entry.body || ''}${attNote}`.trim()

  textWrap.append(head, preview)

  const actions = document.createElement('div')
  actions.className = 'failed-msg-actions'

  const retryBtn = document.createElement('button')
  retryBtn.type = 'button'
  retryBtn.className = 'btn btn-primary btn-touch failed-retry-btn'
  retryBtn.disabled = Boolean(entry.retrying)
  retryBtn.textContent = entry.retrying ? '正在重发…' : '重新发送'
  retryBtn.addEventListener('click', () => {
    void retryFailedMessage(entry.localId)
  })

  const discardBtn = document.createElement('button')
  discardBtn.type = 'button'
  discardBtn.className = 'btn btn-ghost btn-touch failed-discard-btn'
  discardBtn.disabled = Boolean(entry.retrying)
  discardBtn.textContent = '放弃'
  discardBtn.addEventListener('click', () => {
    discardFailedMessage(entry.localId)
  })

  actions.append(retryBtn, discardBtn)
  card.append(textWrap, actions)
  return card
}

function renderComposerRetryBar() {
  const bar = el('composer-retry-bar')
  if (!bar) return
  bar.replaceChildren()
  const items = getFailedMessagesForCurrentView()
  // On welcome view, #timeline is hidden, so #composer-retry-bar is the primary persistent surface;
  // on workroom view, also show in #composer-retry-bar so even if scrolled up, retry stays visible.
  if (items.length === 0 || (state.viewMode !== 'welcome' && state.viewMode !== 'workroom')) {
    bar.classList.add('hidden')
    return
  }
  bar.classList.remove('hidden')
  for (const entry of items) {
    bar.appendChild(buildFailedMessageCard(entry, { compact: true }))
  }
}

function buildBlankProjectEmptyState() {
  const wrap = document.createElement('section')
  wrap.id = 'blank-workroom-empty'
  wrap.className = 'blank-workroom-empty'
  wrap.setAttribute('aria-label', '空白项目已就绪')

  const badge = document.createElement('div')
  badge.className = 'blank-workroom-badge'
  const dot = document.createElement('span')
  dot.className = 'blank-workroom-badge-dot'
  dot.setAttribute('aria-hidden', 'true')
  const badgeText = document.createElement('span')
  badgeText.textContent = '空白项目已就绪'
  badge.append(dot, badgeText)

  const title = document.createElement('h3')
  title.className = 'blank-workroom-title'
  title.textContent = '直接开始您的专属项目'

  const desc = document.createElement('p')
  desc.className = 'blank-workroom-desc'
  desc.textContent =
    '未加载范本，也不会自动发起对话。将参考资料拖入页面任意位置放入「项目空间」，或直接在下方打字与发语音启动协作。'

  wrap.append(badge, title, desc)

  const fileCount = Array.isArray(state.activeFiles) ? state.activeFiles.length : 0
  if (fileCount > 0) {
    const statusNote = document.createElement('div')
    statusNote.className = 'blank-workroom-file-status'
    statusNote.textContent = `项目空间已存入 ${fileCount} 份材料 · 发消息或点击下方「一并交给团队」即可启动处理`
    wrap.appendChild(statusNote)
  }

  const actions = document.createElement('div')
  actions.className = 'blank-workroom-actions'

  const makeTile = ({ id, tag, heading, sub, onClick }) => {
    const btn = document.createElement('button')
    btn.type = 'button'
    btn.id = id
    btn.className = 'blank-workroom-tile'
    btn.addEventListener('click', onClick)

    const tagEl = document.createElement('span')
    tagEl.className = 'blank-workroom-tile-tag'
    tagEl.textContent = tag

    const headEl = document.createElement('span')
    headEl.className = 'blank-workroom-tile-head'
    headEl.textContent = heading

    const subEl = document.createElement('span')
    subEl.className = 'blank-workroom-tile-sub'
    subEl.textContent = sub

    btn.append(tagEl, headEl, subEl)
    return btn
  }

  const spaceFileInput = document.createElement('input')
  spaceFileInput.type = 'file'
  spaceFileInput.id = 'blank-space-file-input'
  spaceFileInput.multiple = true
  spaceFileInput.hidden = true
  spaceFileInput.addEventListener('change', (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length > 0) {
      void handleUploadProjectFiles(picked)
    }
  })
  wrap.appendChild(spaceFileInput)

  actions.append(
    makeTile({
      id: 'btn-blank-empty-upload',
      tag: '项目空间',
      heading: '拖入或上传材料',
      sub: '支持 PDF、Word、Excel、图片等，静默暂存不消耗对话',
      onClick: () => {
        spaceFileInput.click()
      },
    }),
    makeTile({
      id: 'btn-blank-empty-shared',
      tag: '共享空间',
      heading: '复用已有资料',
      sub: '从企业通用资料与历史沉淀中一键引用或查阅',
      onClick: () => {
        openStudioProgressDrawer('shared')
      },
    }),
    makeTile({
      id: 'btn-blank-empty-chat',
      tag: '随时开聊',
      heading: '输入需求或发语音',
      sub: '发消息后专属顾问与交付团队将立即接手推进',
      onClick: () => {
        setComposerMode('text')
        const input = el('chat-input')
        if (input && !input.disabled) input.focus()
      },
    }),
  )

  wrap.appendChild(actions)
  return wrap
}

function buildConciergeReceiptCard() {
  const card = document.createElement('section')
  card.id = 'concierge-receipt-card'
  card.className = 'concierge-receipt-card'
  card.setAttribute('aria-label', '项目资料已受理')

  const inputFiles = (state.activeFiles || []).filter(
    (f) => f && f.area === 'inputs' && !String(f.mimeType || '').startsWith('audio/'),
  )

  const badge = document.createElement('div')
  badge.className = 'concierge-receipt-badge'
  const dot = document.createElement('span')
  dot.className = 'blank-workroom-badge-dot'
  dot.setAttribute('aria-hidden', 'true')
  const badgeText = document.createElement('span')
  badgeText.textContent = '人工把关 · 专属团队已受理'
  badge.append(dot, badgeText)

  const title = document.createElement('h3')
  title.className = 'concierge-receipt-title'
  title.textContent =
    inputFiles.length > 0
      ? `已收到全部 ${inputFiles.length} 份资料 · 专属团队正在为您整理打磨`
      : '项目已受理 · 专属交付团队已就位'

  const desc = document.createElement('p')
  desc.className = 'concierge-receipt-desc'
  desc.textContent =
    '您无需等待自动回复，可随时继续拖入补充文件或在下方留言。成稿经专属团队人工把关审核定稿后，将第一时间推送至右侧画布供您查收与导出 Word。'

  card.append(badge, title, desc)

  if (inputFiles.length > 0) {
    const list = document.createElement('div')
    list.className = 'concierge-receipt-files'
    for (const f of inputFiles) {
      const row = document.createElement('div')
      row.className = 'concierge-receipt-file-item'
      const name = document.createElement('span')
      name.className = 'concierge-receipt-file-name'
      name.textContent = f.filename
      const size = document.createElement('span')
      size.className = 'concierge-receipt-file-size'
      size.textContent = formatBytes(f.bytes)
      row.append(name, size)
      list.appendChild(row)
    }
    card.appendChild(list)
  }

  const actions = document.createElement('div')
  actions.className = 'concierge-receipt-actions'

  const extraInput = document.createElement('input')
  extraInput.type = 'file'
  extraInput.multiple = true
  extraInput.hidden = true
  extraInput.addEventListener('change', (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length > 0) void handleUploadProjectFiles(picked)
  })
  card.appendChild(extraInput)

  const addFileBtn = document.createElement('button')
  addFileBtn.type = 'button'
  addFileBtn.className = 'btn btn-secondary btn-touch'
  addFileBtn.textContent = '+ 继续补充材料'
  addFileBtn.addEventListener('click', () => extraInput.click())

  const focusChatBtn = document.createElement('button')
  focusChatBtn.type = 'button'
  focusChatBtn.className = 'btn btn-ghost btn-touch'
  focusChatBtn.textContent = '给团队补充留言'
  focusChatBtn.addEventListener('click', () => {
    setComposerMode('text')
    const input = el('chat-input')
    if (input && !input.disabled) input.focus()
  })

  actions.append(addFileBtn, focusChatBtn)
  card.appendChild(actions)
  return card
}

function renderTimeline() {
  const timeline = el('timeline')
  renderComposerRetryBar()
  if (!timeline) return
  const scrollBox = el('timeline-scroll')
  const wasNearBottom = scrollBox
    ? scrollBox.scrollHeight - scrollBox.scrollTop - scrollBox.clientHeight <= 140
    : true

  const teamState = renderTeamOpsSurfaces()
  const failedForTimeline = getFailedMessagesForCurrentView()
  const projectKey = state.activeProjectId || '__none__'
  const isInitialProjectRender = seenTimelineProjectId !== projectKey
  if (isInitialProjectRender) {
    seenTimelineProjectId = projectKey
    seenTimelineEventKeys.clear()
  }

  const fileNameMap = new Map()
  for (const f of state.activeFiles || []) {
    if (f?.id && f?.filename) fileNameMap.set(f.id, f.filename)
  }

  const respondedCardIds = new Set()
  for (const evt of state.events) {
    if (evt.payload?.kind === 'card_response') {
      respondedCardIds.add(evt.payload.cardId)
    }
  }

  const frag = document.createDocumentFragment()
  const isManualProject = isManualReleaseProject(state.activeProject)
  const hasPublishedDeliverable = (state.activeFiles || []).some((f) => f && f.area === 'deliverables')

  if (state.events.length === 0 && !teamState.coordinatorReceipt && failedForTimeline.length === 0) {
    if (isManualProject) {
      frag.appendChild(buildConciergeReceiptCard())
    } else if (isBlankProject(state.activeProject)) {
      frag.appendChild(buildBlankProjectEmptyState())
    } else {
      const empty = document.createElement('div')
      empty.className = 'milestone-pill'
      empty.textContent = '已进入专属交付空间，顾问正在为您查看需求…'
      frag.appendChild(empty)
    }
    timeline.replaceChildren(frag)
    return
  }

  // In manual_release mode before official delivery, show the serene receipt card at the top of the timeline
  // even when the customer also included a note or follow-up messages.
  if (isManualProject && !hasPublishedDeliverable && !state.activeProject?.purgedAt) {
    frag.appendChild(buildConciergeReceiptCard())
  }

  for (const evt of state.events) {
    const role = evt.actor?.role || 'system'
    const payload = evt.payload
    const lane = payload?.lane || (role === 'agent' ? 'frontdesk' : role)

    if (isNonChatEventKind(payload?.kind)) {
      continue
    }

    if (payload.kind === 'milestone') {
      // Fold routine progress milestones into stage truth / L2 trace instead of cluttering chat;
      // retain only terminal lifecycle milestones.
      if (payload.stageId !== 'project.purged' && payload.stageId !== 'project.completed') {
        continue
      }
      const pill = document.createElement('div')
      pill.className = 'milestone-pill'
      pill.dataset.eventSeq = String(evt.seq)
      const summary = payload.summary ? ` · ${sanitizeCustomerText(payload.summary, { fileMap: fileNameMap })}` : ''
      pill.textContent = `${payload.label}${summary}`
      frag.appendChild(pill)
      continue
    }

    if (payload.kind === 'card_response') {
      const pill = document.createElement('div')
      pill.className = 'card-response-pill'
      pill.dataset.eventSeq = String(evt.seq)
      const billingEnabled = isBillingEnabled(state.definition)
      const zeroCost = isZeroCostContainer(state.definition) && !isPaygContainer(state.definition)
      const actionLabels = {
        approve: !billingEnabled
          ? '已批准执行'
          : zeroCost || !(typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0)
            ? '已确认方案并开始'
            : '已确认方案并完成下单',
        request_revision: billingEnabled ? '已申请调整方案' : '已退回复核',
        reject: !billingEnabled ? '已驳回并维持现状' : '已取消本次委托',
        submit: '已提交补充信息',
        accept: '已确认验收成稿',
        request_changes: '已提交修改意见',
        commit_vault: '已存入企业资料库',
        dismiss: '已跳过资料库保存',
      }
      const isOpsCanvas = state.definition?.canvasPluginId === 'ops-canvas'
      const parts = [actionLabels[payload.action] || `已完成操作 (${payload.action})`]
      if (payload.comment && !isOpsCanvas) parts.push(`说明：${payload.comment}`)
      if (billingEnabled && typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0) {
        parts.push(`托管 ${formatYuanShort(payload.chargedCredits)}`)
      }
      pill.textContent = parts.join(' · ')
      frag.appendChild(pill)
      continue
    }

    const evtKey =
      evt.seq != null ? `seq:${evt.seq}` : evt.id ? `id:${evt.id}` : null
    const isNewRow = Boolean(evtKey && !isInitialProjectRender && !seenTimelineEventKeys.has(evtKey))
    if (evtKey) seenTimelineEventKeys.add(evtKey)

    const row = document.createElement('div')
    row.className = isNewRow ? `event-row role-${role} lane-${lane} is-new-event` : `event-row role-${role} lane-${lane}`
    row.dataset.eventSeq = String(evt.seq)

    const senderRow = document.createElement('div')
    senderRow.className = 'event-sender-row'
    const senderName = document.createElement('span')
    senderName.className = 'event-sender-name'
    if (role === 'customer') {
      senderName.textContent = '我'
    } else if (role === 'agent') {
      senderName.textContent = lane === 'worker' ? '协作团队' : '专属顾问'
    } else {
      senderName.textContent =
        evt.actor?.name ||
        (payload.kind === 'signal_received'
          ? '外部信号接入'
          : payload.meta?.callbackStatus
            ? '执行回执通知'
            : '工作室通知')
    }
    const timeSpan = document.createElement('span')
    timeSpan.textContent = formatTime(evt.createdAt)
    senderRow.append(senderName, timeSpan)
    row.appendChild(senderRow)

    if (payload.kind === 'text') {
      const attachments = payload.attachments || []
      const voiceAtts = attachments.filter(isVoiceAttachment)
      const fileAtts = attachments.filter((a) => !isVoiceAttachment(a))
      const suppressTextBubble = isAutoVoicePlaceholderBody(payload.body, attachments)
      let cleanBody =
        role === 'agent'
          ? sanitizeCustomerText(payload.body, {
              fileMap: fileNameMap,
              stripMdExt: true,
              definition: state.definition,
            })
              .replace(/槽位/g, '待完善项')
              .replace(/1\s*键/g, '一键')
          : payload.body
      if (
        state.definition?.canvasPluginId === 'ops-canvas' &&
        role === 'system' &&
        typeof cleanBody === 'string' &&
        (payload.meta?.callbackStatus || evt.actor?.name === '审批回执')
      ) {
        cleanBody = cleanBody.replace(/^已回执[：:]\s*/, '')
      }

      if (!suppressTextBubble || fileAtts.length > 0) {
        const bubble = document.createElement('div')
        bubble.className = 'msg-bubble'
        if (!suppressTextBubble && cleanBody) {
          renderFormattedText(bubble, cleanBody)
        }
        if (fileAtts.length > 0 && state.activeProjectId) {
          const attWrap = document.createElement('div')
          attWrap.className = 'msg-attachments'
          for (const att of fileAtts) {
            const canPreview = isCanvasPreviewableFile(att)
            const a = document.createElement('a')
            a.className = 'msg-file-link'
            a.href = api.buildFileDownloadUrl(state.activeProjectId, att.fileId)
            a.target = '_blank'
            a.rel = 'noopener'
            a.textContent = canPreview
              ? `${att.filename} (${formatBytes(att.bytes)}) · 在线查看`
              : `${att.filename} (${formatBytes(att.bytes)})`
            if (canPreview) {
              a.addEventListener('click', (e) => {
                e.preventDefault()
                openFileInWorkspaceCanvas(att)
              })
            }
            attWrap.appendChild(a)
          }
          bubble.appendChild(attWrap)
        }
        row.appendChild(bubble)
      }

      // Proactive Starter Template Quick-Open Card (prominent 1-tap open on mobile; quiet bar on desktop)
      const starterFileId =
        payload.meta?.starterFileId ||
        (evt.actor?.id === 'template_guide'
          ? state.activeProject?.intakeData?.starterTemplateFileId
          : null)
      if (role === 'agent' && starterFileId) {
        const starterFileObj =
          state.activeFiles.find((f) => f.id === starterFileId) ||
          state.activeFiles.find((f) => f.area === 'deliverables') ||
          null
        if (starterFileObj) {
          const verLabel = starterFileObj.version || payload.meta?.versionLabel || 'v0.1'
          const cardBtn = document.createElement('button')
          cardBtn.type = 'button'
          cardBtn.className = 'template-launch-card'
          cardBtn.dataset.starterFileId = starterFileObj.id

          const head = document.createElement('div')
          head.className = 'template-launch-card-head'

          const docIcon = document.createElement('span')
          docIcon.className = 'template-launch-icon'
          docIcon.setAttribute('aria-hidden', 'true')

          const nameWrap = document.createElement('div')
          nameWrap.className = 'template-launch-meta'
          const nameEl = document.createElement('div')
          nameEl.className = 'template-launch-filename'
          nameEl.textContent = starterFileObj.filename.replace(/\.(?:md|markdown)$/i, '')
          const subEl = document.createElement('div')
          subEl.className = 'template-launch-sub'
          const isSheetTimeline = state.definition?.canvasPluginId === 'sheet'
          subEl.textContent = isSheetTimeline
            ? `项目空间 · ${verLabel} 可编辑工作簿`
            : `项目空间 · ${verLabel} 可改范本`
          nameWrap.append(nameEl, subEl)

          head.append(docIcon, nameWrap)

          const actionRow = document.createElement('div')
          actionRow.className = 'template-launch-cta'
          actionRow.textContent = isSheetTimeline
            ? `打开对账工作簿（${verLabel}）→`
            : `打开范本正文（${verLabel}）→`

          cardBtn.append(head, actionRow)
          cardBtn.addEventListener('click', () => {
            openFileInWorkspaceCanvas(starterFileObj)
          })
          row.appendChild(cardBtn)
        }
      }

      for (const vAtt of voiceAtts) {
        if (state.activeProjectId) {
          row.appendChild(
            renderVoiceBubble({
              projectId: state.activeProjectId,
              attachment: vAtt,
              role,
            }),
          )
        }
      }
    } else if (payload.kind === 'annotation') {
      const liveAnn = getAnnotationList().find((a) => a.id === payload.annotationId) || null
      const status = liveAnn?.status || payload.status || 'open'
      if (state.definition?.canvasPluginId === 'sheet' && (status === 'open' || status === 'dismissed')) {
        continue
      }
      const anchor = liveAnn?.anchor || payload.anchor
      const locator = anchor?.locator || {}
      const tone = resolveAnnotationPresetTone(payload.presetId)

      const card = document.createElement('div')
      card.className = `annotation-timeline-card tone-${tone} status-${status}`
      card.dataset.annotationId = payload.annotationId

      const head = document.createElement('div')
      head.className = 'annotation-tl-head'
      const presetBadge = document.createElement('span')
      presetBadge.className = `annotation-status-chip tone-${tone}`
      presetBadge.textContent = payload.presetLabel || payload.presetId
      const statusPill = document.createElement('span')
      statusPill.className = `annotation-lifecycle-pill status-${status}`
      statusPill.textContent = TIMELINE_ANNOTATION_STATUS_LABELS[status] || status
      head.append(presetBadge, statusPill)

      if (locator.sectionTitle) {
        const secLabel = document.createElement('span')
        secLabel.className = 'annotation-tl-section'
        secLabel.textContent = locator.sectionTitle
        head.appendChild(secLabel)
      }
      card.appendChild(head)

      if (locator.exact) {
        const quoteEl = document.createElement('div')
        quoteEl.className = 'annotation-tl-quote'
        quoteEl.textContent = `“${locator.exact}”`
        card.appendChild(quoteEl)
      }

      const commentText = liveAnn?.comment ?? payload.comment
      if (commentText) {
        const noteEl = document.createElement('div')
        noteEl.className = 'annotation-tl-note'
        noteEl.textContent = commentText
        card.appendChild(noteEl)
      }

      if (liveAnn?.resolutionNote) {
        const resNote = document.createElement('div')
        resNote.className = 'annotation-tl-resolution'
        resNote.textContent = `处理说明：${sanitizeCustomerText(liveAnn.resolutionNote, { fileMap: fileNameMap, definition: state.definition })}`
        card.appendChild(resNote)
      }

      const foot = document.createElement('div')
      foot.className = 'annotation-tl-foot'
      if (anchor?.targetId) {
        const jumpBtn = document.createElement('button')
        jumpBtn.type = 'button'
        jumpBtn.className = 'annotation-tl-jump-btn'
        jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
        jumpBtn.addEventListener('click', () => {
          void workspaceCanvas?.openAndFocus(anchor.targetId, {
            ...anchor,
            annotationId: payload.annotationId,
          })
        })
        foot.appendChild(jumpBtn)
      }
      card.appendChild(foot)
      row.appendChild(card)
    } else if (payload.kind === 'annotation_batch') {
      const card = document.createElement('div')
      card.className = 'annotation-timeline-card is-batch'
      card.dataset.batchId = payload.batchId

      const head = document.createElement('div')
      head.className = 'annotation-tl-head'
      const badge = document.createElement('span')
      badge.className = 'annotation-status-chip tone-accent'
      badge.textContent = `批量批注 · ${payload.annotationIds?.length || 0} 处`
      head.appendChild(badge)
      if (payload.triageDecision) {
        const tri = document.createElement('span')
        tri.className = 'annotation-lifecycle-pill status-triaged'
        tri.textContent = payload.triageDecision
        head.appendChild(tri)
      }
      card.appendChild(head)

      if (payload.summary) {
        const sumEl = document.createElement('div')
        sumEl.className = 'annotation-tl-note'
        sumEl.textContent = sanitizeCustomerText(payload.summary, { fileMap: fileNameMap, definition: state.definition })
        card.appendChild(sumEl)
      }

      const firstAnn = getAnnotationList().find((a) => payload.annotationIds?.includes(a.id)) || null
      if (firstAnn?.anchor?.targetId) {
        const foot = document.createElement('div')
        foot.className = 'annotation-tl-foot'
        const jumpBtn = document.createElement('button')
        jumpBtn.type = 'button'
        jumpBtn.className = 'annotation-tl-jump-btn'
        jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
        jumpBtn.addEventListener('click', () => {
          void workspaceCanvas?.openAndFocus(firstAnn.anchor.targetId, {
            ...firstAnn.anchor,
            annotationId: firstAnn.id,
          })
        })
        foot.appendChild(jumpBtn)
        card.appendChild(foot)
      }
      row.appendChild(card)
    } else if (payload.kind === 'annotation_resolution') {
      const status = payload.status || 'resolved'
      const card = document.createElement('div')
      card.className = `annotation-timeline-card is-resolution status-${status}`

      const head = document.createElement('div')
      head.className = 'annotation-tl-head'
      const pill = document.createElement('span')
      pill.className = `annotation-lifecycle-pill status-${status}`
      pill.textContent = TIMELINE_ANNOTATION_STATUS_LABELS[status] || status
      const countLbl = document.createElement('span')
      countLbl.className = 'annotation-tl-section'
      countLbl.textContent = `处理 ${payload.annotationIds?.length || 0} 处批注`
      head.append(pill, countLbl)

      if (payload.specialistRole) {
        const specDir = resolveSpecialistDirectory(state.definition, state.studioStatus, state.events)
        const dirEntry = specDir.get(payload.specialistRole)
        const isCoord = payload.specialistRole === 'delivery_lead' || payload.specialistRole === 'coordinator'
        const resolvedRoleLabel =
          payload.specialistLabel ||
          dirEntry?.label ||
          (isCoord ? state.definition?.agentProfile?.coordinatorLabel || '项目统筹' : '协作专员')
        const roleTag = document.createElement('span')
        roleTag.className = 'annotation-tl-role'
        roleTag.textContent = resolvedRoleLabel
        head.appendChild(roleTag)
      }
      card.appendChild(head)

      if (payload.note) {
        const noteEl = document.createElement('div')
        noteEl.className = 'annotation-tl-resolution'
        noteEl.textContent = sanitizeCustomerText(payload.note, { fileMap: fileNameMap, definition: state.definition })
        card.appendChild(noteEl)
      }

      const firstAnn = getAnnotationList().find((a) => payload.annotationIds?.includes(a.id)) || null
      const jumpAnchor = payload.targetAnchor || firstAnn?.anchor || null
      if (jumpAnchor?.targetId) {
        const foot = document.createElement('div')
        foot.className = 'annotation-tl-foot'
        const jumpBtn = document.createElement('button')
        jumpBtn.type = 'button'
        jumpBtn.className = 'annotation-tl-jump-btn'
        jumpBtn.textContent = state.definition?.canvasPluginId === 'sheet' ? '定位到该行' : '定位到原文'
        jumpBtn.addEventListener('click', () => {
          void workspaceCanvas?.openAndFocus(jumpAnchor.targetId, {
            ...jumpAnchor,
            ...(firstAnn?.id ? { annotationId: firstAnn.id } : {}),
          })
        })
        foot.appendChild(jumpBtn)
        card.appendChild(foot)
      }
      row.appendChild(card)
    } else if (payload.kind === 'signal_received') {
      const sigCard = document.createElement('div')
      const sevKey = String(payload.severity || 'warn').toLowerCase()
      const sevLabels = {
        critical: '严重 · CRITICAL',
        warn: '告警 · WARN',
        info: '提示 · INFO',
      }
      sigCard.className = `signal-timeline-card severity-${sevKey}`
      sigCard.dataset.signalEventId = payload.eventId || ''

      const head = document.createElement('div')
      head.className = 'signal-tl-head'
      const sevBadge = document.createElement('span')
      sevBadge.className = `ops-severity-pill severity-${sevKey}`
      sevBadge.textContent = sevLabels[sevKey] || sevKey.toUpperCase()
      const typeEl = document.createElement('code')
      typeEl.className = 'signal-tl-type'
      typeEl.textContent = payload.eventType || 'signal'
      const coalBadge = document.createElement('span')
      coalBadge.className = `signal-tl-coalesce${payload.coalesced ? ' is-coalesced' : ''}`
      coalBadge.textContent = payload.coalesced ? '合单追加' : '首次建单'
      head.append(sevBadge, typeEl, coalBadge)
      if (payload.coalesced || Number(payload.occurrenceCount || 0) > 1) {
        const countPill = document.createElement('span')
        countPill.className = 'ops-occurrence-pill'
        countPill.textContent = `共 ${payload.occurrenceCount || 1} 次告警`
        head.appendChild(countPill)
      }
      sigCard.appendChild(head)

      const meta = document.createElement('div')
      meta.className = 'signal-tl-meta'
      meta.textContent = `对象：${payload.subject || '-'} · Trace：${payload.traceId || '-'}`
      sigCard.appendChild(meta)

      const foot = document.createElement('div')
      foot.className = 'signal-tl-foot'
      const focusBtn = document.createElement('button')
      focusBtn.type = 'button'
      focusBtn.className = 'signal-tl-open-btn'
      focusBtn.textContent = '在成果画布查看取证'
      focusBtn.addEventListener('click', () => {
        const target = workspaceCanvas?.getDefaultOpenFile()
        if (target) openFileInWorkspaceCanvas(target)
      })
      foot.appendChild(focusBtn)
      sigCard.appendChild(foot)

      row.appendChild(sigCard)
    } else if (payload.kind === 'card') {
      const isResponded = payload.status !== 'open' || respondedCardIds.has(payload.cardId)
      row.appendChild(
        renderInteractiveCard({
          cardId: payload.cardId,
          card: payload.card,
          isResponded,
          actor: evt.actor || null,
          eventSeq: evt.seq,
          project: state.activeProject,
          definition: state.definition,
          events: state.events,
          credits: state.credits,
          onRespondCard: handleRespondCard,
          onDevSimulatedCheckout: handleDevSimulatedCheckout,
          onEpayPayForCard: handleEpayPayForCard,
          onOpenCredits: openCreditsModal,
          onUploadFile: api.uploadProjectFile,
          onOpenFileInCanvas: openFileInWorkspaceCanvas,
          onFocusOpsApproval: async () => {
            const target = workspaceCanvas?.getDefaultOpenFile()
            if (target) {
              await workspaceCanvas.openFile(target)
              setTimeout(() => {
                document.querySelector('#ops-approval-panel')?.scrollIntoView({ behavior: 'smooth', block: 'end' })
              }, 80)
            }
          },
        }),
      )
    }

    frag.appendChild(row)
  }

  if (
    teamState.coordinatorReceipt &&
    !isProjectClosed(state.activeProject) &&
    !isManualReleaseProject(state.activeProject)
  ) {
    const receiptCard = renderCoordinatorReceiptCard({
      receipt: teamState.coordinatorReceipt,
      onJumpToFile: (fileId) => openFileInWorkspaceCanvas(fileId),
    })
    if (receiptCard) {
      frag.appendChild(receiptCard)
    }
  }

  for (const failed of failedForTimeline) {
    frag.appendChild(buildFailedMessageCard(failed))
  }

  // Single synchronous DOM swap -> zero blank-timeline flash!
  timeline.replaceChildren(frag)

  if (scrollBox) {
    if (state.events.length <= 1 && !teamState.coordinatorReceipt && failedForTimeline.length === 0) {
      scrollBox.scrollTop = 0
    } else if (wasNearBottom || Boolean(teamState.coordinatorReceipt) || failedForTimeline.length > 0) {
      scrollBox.scrollTop = scrollBox.scrollHeight
    }
  }
}

// ---- Actions: Chat, Voice, Persistent Retry, Cards, Payment, Quick Upload --------------------------------

function recordFailedMessage(entry) {
  if (!Array.isArray(state.failedMessages)) state.failedMessages = []
  const idx = state.failedMessages.findIndex((m) => m.localId === entry.localId)
  if (idx >= 0) {
    state.failedMessages[idx] = entry
  } else {
    state.failedMessages.push(entry)
  }
  renderComposerRetryBar()
  if (state.viewMode === 'workroom') {
    renderTimeline()
  }
}

function discardFailedMessage(localId) {
  if (!Array.isArray(state.failedMessages)) return
  state.failedMessages = state.failedMessages.filter((m) => m.localId !== localId)
  renderComposerRetryBar()
  if (state.viewMode === 'workroom') {
    renderTimeline()
  }
}

async function retryFailedMessage(localId) {
  const entry = (state.failedMessages || []).find((m) => m.localId === localId)
  if (!entry || entry.retrying || sendingMessage) return

  entry.retrying = true
  renderComposerRetryBar()
  if (state.viewMode === 'workroom') renderTimeline()

  sendingMessage = true
  updateComposerLockAndDisabled()
  refreshFrontdeskIndicator()
  const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()

  try {
    let targetProjectId = entry.projectId || state.activeProjectId
    let isNewlyCreated = false
    let res = null

    try {
      if (!targetProjectId) {
        const created = await createOrGetConsultProject(
          entry.body || entry.pendingFiles?.[0]?.name || (entry.isVoice ? '语音咨询需求' : '新项目委托'),
        )
        targetProjectId = created.project.id
        isNewlyCreated = created.isNewlyCreated
        entry.projectId = targetProjectId
      }

      const attachments = Array.isArray(entry.attachments) ? [...entry.attachments] : []
      if (entry.isVoice && entry.voiceBlob && attachments.length === 0) {
        const up = await api.uploadVoiceBlob(targetProjectId, entry.voiceBlob, entry.voiceMimeType)
        attachments.push({
          fileId: up.file.id,
          filename: up.file.filename,
          mimeType: up.file.mimeType,
          bytes: up.file.bytes,
          kind: 'voice',
          durationMs: entry.durationMs,
        })
        entry.attachments = attachments
      } else if (Array.isArray(entry.pendingFiles) && entry.pendingFiles.length > 0) {
        const remaining = []
        for (let i = 0; i < entry.pendingFiles.length; i += 1) {
          const f = entry.pendingFiles[i]
          try {
            const up = await api.uploadProjectFile(targetProjectId, f, null)
            attachments.push({
              fileId: up.file.id,
              filename: up.file.filename,
              mimeType: up.file.mimeType,
              bytes: up.file.bytes,
              kind: 'file',
            })
          } catch (uploadErr) {
            remaining.push(...entry.pendingFiles.slice(i))
            entry.attachments = attachments
            entry.pendingFiles = remaining
            throw uploadErr
          }
        }
        entry.attachments = attachments
        entry.pendingFiles = []
      }

      res = await api.postProjectMessage(targetProjectId, {
        body: entry.body,
        format: entry.format || 'plain',
        attachments,
        quote: entry.quote || undefined,
        idempotencyKey: entry.idempotencyKey,
      })
    } catch (sendErr) {
      entry.retrying = false
      entry.errorMessage = sendErr?.message || '重新发送失败，请稍后再试'
      renderComposerRetryBar()
      if (state.viewMode === 'workroom') renderTimeline()
      showToast(entry.errorMessage, 'warn')
      return
    }

    // Delivery succeeded: permanently clear failed draft before running best-effort UI/meta sync
    state.failedMessages = state.failedMessages.filter((m) => m.localId !== localId)
    renderComposerRetryBar()

    try {
      if (isNewlyCreated || state.activeProjectId !== targetProjectId) {
        await openProject(targetProjectId)
        await refreshSessionData()
      } else {
        if (res?.event) {
          applyIncomingProjectEvent(res.event)
        }
        const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
        state.awaitingFrontdesk = stillWaiting
        state.coordinatorReceiptState = stillWaiting
          ? {
              stage: state.coordinatorReceiptState?.stage || 'received',
              active: true,
              inFlight: false,
              startedAt: sendStartedAt,
            }
          : null
        renderTimeline()
        await refreshActiveProjectMeta({ syncEvents: true })
      }
      showToast('已重新发送')
    } catch {
      showToast('消息已送达，正在同步最新状态…')
    }
  } finally {
    sendingMessage = false
    renderComposerStagedBar()
    updateComposerLockAndDisabled()
    refreshFrontdeskIndicator()
    ensureFallbackPolling()
  }
}

async function handleSendTextMessage(rawText, { forceStagedDispatch = false } = {}) {
  const body = String(rawText || '').trim()
  const activeStagedAnns = state.activeProjectId
    ? getActiveStagedAnnotations(state.activeProjectId)
    : []
  const activeStagedFiles = state.activeProjectId
    ? getActiveStagedFiles(state.activeProjectId)
    : []
  const hasStaged = activeStagedAnns.length > 0 || activeStagedFiles.length > 0
  if (!body && state.composerPendingFiles.length === 0 && !(forceStagedDispatch && hasStaged)) {
    return
  }
  if (sendingMessage) return

  // Pre-check AI access gate BEFORE creating any project or uploading files (prevents orphan seq:0 zombies)
  const accessOk = await ensureAiAccessBeforeAction()
  if (!accessOk) return

  sendingMessage = true
  const sendBtn = el('btn-chat-send')
  if (sendBtn) sendBtn.disabled = true
  renderComposerStagedBar()
  refreshFrontdeskIndicator()

  const idempotencyKey = api.generateIdempotencyKey('msg')
  const localId = idempotencyKey
  const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
  const pending = [...state.composerPendingFiles]
  const stagedAnnotationIds = activeStagedAnns.map((a) => a.id)
  const stagedFileIds = activeStagedFiles.map((f) => f.id)
  let baseBody = body
  if (!baseBody) {
    if (pending.length > 0) {
      baseBody = `已上传 ${pending.length} 个材料文件。`
    } else if (hasStaged) {
      const parts = []
      if (stagedAnnotationIds.length > 0) parts.push(`${stagedAnnotationIds.length} 处文档标记`)
      if (stagedFileIds.length > 0) parts.push(`${stagedFileIds.length} 份新资料`)
      baseBody = `请一并处理已暂存的 ${parts.join('和')}。`
    }
  }
  const finalBody = activeQuote ? buildQuotedMessageBody(baseBody, activeQuote) : baseBody
  const format = activeQuote ? 'markdown' : 'plain'

  let targetProjectId = state.activeProjectId || null
  let isNewlyCreated = false
  const uploadedAttachments = []
  let remainingPending = [...pending]
  const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()

  if (targetProjectId && !isManualReleaseProject(state.activeProject)) {
    state.awaitingFrontdesk = true
    state.coordinatorReceiptState = {
      stage: 'received',
      active: true,
      inFlight: true,
      startedAt: sendStartedAt,
    }
    syncL1InlineStatusInPlace(
      deriveTeamState({
        definition: state.definition,
        studioStatus: state.studioStatus,
        events: state.events,
        awaitingFrontdesk: true,
        coordinatorReceiptState: state.coordinatorReceiptState,
      }),
    )
  }

  try {
    let res = null
    try {
      const createdOrExisting = await createOrGetConsultProject(body || pending[0]?.name)
      const project = createdOrExisting.project
      targetProjectId = project.id
      isNewlyCreated = createdOrExisting.isNewlyCreated

      for (let i = 0; i < pending.length; i += 1) {
        const f = pending[i]
        const up = await api.uploadProjectFile(project.id, f, null)
        uploadedAttachments.push({
          fileId: up.file.id,
          filename: up.file.filename,
          mimeType: up.file.mimeType,
          bytes: up.file.bytes,
          kind: 'file',
        })
        remainingPending = pending.slice(i + 1)
      }

      if (el('chat-input')) {
        el('chat-input').value = ''
        el('chat-input').style.height = 'auto'
      }
      state.composerPendingFiles = []
      renderComposerAttachments()
      clearComposerQuote()

      res = await api.postProjectMessage(project.id, {
        body: finalBody,
        format,
        attachments: uploadedAttachments,
        quote: activeQuote || undefined,
        stagedAnnotationIds,
        stagedFileIds,
        idempotencyKey,
      })
      clearStagedFilesForProject(project.id)
      state.stagedPreviewOpen = false
    } catch (sendErr) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
      if (isQuotaGateError(sendErr)) {
        if (el('chat-input') && body) {
          el('chat-input').value = body
        }
        if (activeQuote) {
          setComposerQuote(activeQuote)
        }
        if (pending.length > 0 && remainingPending.length > 0) {
          state.composerPendingFiles = remainingPending
          renderComposerAttachments()
        }
        if (targetProjectId) {
          if (isNewlyCreated && !state.activeProjectId) {
            state.activeProjectId = targetProjectId
            rememberActiveProjectId(targetProjectId)
          }
          if (uploadedAttachments.length > 0) {
            stageUploadedFilesForProject(
              targetProjectId,
              uploadedAttachments.map((a) => ({
                id: a.fileId,
                filename: a.filename,
                bytes: a.bytes,
                area: 'inputs',
              })),
            )
            renderComposerStagedBar()
          }
        }
        showToast(sendErr.message || '当前额度已受限，暂无法发送新消息', 'warn', 4500)
        if (targetProjectId) {
          await refreshActiveProjectMeta({ syncEvents: true }).catch(() => {})
          if (
            sendErr?.details?.quotaStatus &&
            state.usageSummary &&
            state.usageSummary.quotaStatus !== sendErr.details.quotaStatus
          ) {
            state.usageSummary = {
              ...state.usageSummary,
              quotaStatus: sendErr.details.quotaStatus,
              blocked: true,
              blockReason: sendErr.message,
            }
            if (state.activeProject) {
              state.activeProject.usageSummary = state.usageSummary
            }
            renderWorkroomChrome()
          }
        }
        return
      }
      if (isAiGateOrCircuitBreakerError(sendErr)) {
        if (el('chat-input') && body) {
          el('chat-input').value = body
        }
        if (activeQuote) {
          setComposerQuote(activeQuote)
        }
        if (remainingPending.length > 0) {
          state.composerPendingFiles = remainingPending
          renderComposerAttachments()
        }
        if (targetProjectId) {
          if (isNewlyCreated && !state.activeProjectId) {
            state.activeProjectId = targetProjectId
            rememberActiveProjectId(targetProjectId)
          }
          if (uploadedAttachments.length > 0) {
            stageUploadedFilesForProject(
              targetProjectId,
              uploadedAttachments.map((a) => ({
                id: a.fileId,
                filename: a.filename,
                bytes: a.bytes,
                area: 'inputs',
              })),
            )
            await refreshActiveProjectMeta().catch(() => {})
            renderComposerStagedBar()
          }
        }
        if (sendErr.code === 'AI_ACCESS_REQUIRES_INVITE') {
          openAiGateModal(sendErr.message)
        } else {
          showToast(sendErr.message || '当前暂无法发送，请稍后再试', 'warn', 4500)
        }
        return
      }
      if (el('chat-input')) {
        el('chat-input').value = ''
        el('chat-input').style.height = 'auto'
      }
      state.composerPendingFiles = []
      renderComposerAttachments()
      clearComposerQuote()
      recordFailedMessage({
        localId,
        projectId: targetProjectId,
        body: finalBody,
        format,
        attachments: uploadedAttachments,
        pendingFiles: remainingPending,
        quote: activeQuote,
        idempotencyKey,
        isVoice: false,
        errorMessage: sendErr?.message || '发送失败，请重试',
        retrying: false,
      })
      showToast(sendErr?.message || '发送失败，请点击重新发送', 'warn')
      return
    }

    // Delivery succeeded; post-send refresh errors must never record a false failed message
    try {
      if (isNewlyCreated) {
        await openProject(targetProjectId)
        await refreshSessionData()
      } else {
        if (res?.event) {
          applyIncomingProjectEvent(res.event)
        }
        const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
        state.awaitingFrontdesk = stillWaiting
        state.coordinatorReceiptState = stillWaiting
          ? {
              stage: state.coordinatorReceiptState?.stage || 'received',
              active: true,
              inFlight: false,
              startedAt: sendStartedAt,
            }
          : null
        renderTimeline()
        await refreshActiveProjectMeta({ syncEvents: true })
      }
    } catch {
      showToast('消息已送达，正在同步最新状态…')
    }
  } finally {
    sendingMessage = false
    renderComposerStagedBar()
    updateComposerLockAndDisabled()
    refreshFrontdeskIndicator()
    ensureFallbackPolling()
  }
}

async function handleSendVoice({ blob, mimeType, durationMs }) {
  if (sendingMessage) return
  const accessOk = await ensureAiAccessBeforeAction()
  if (!accessOk) return
  sendingMessage = true
  updateComposerLockAndDisabled()
  refreshFrontdeskIndicator()

  const sec = Math.max(1, Math.round(durationMs / 1000))
  const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
  const idempotencyKey = api.generateIdempotencyKey('voice')
  const localId = idempotencyKey
  const voiceBody = activeQuote
    ? buildQuotedMessageBody(`[语音修改意见 ${sec}"]`, activeQuote, { isVoice: true })
    : `[语音消息 ${sec}"]`
  const format = activeQuote ? 'markdown' : 'plain'

  let targetProjectId = state.activeProjectId || null
  let isNewlyCreated = false
  const uploadedAttachments = []
  const sendStartedAt = state.coordinatorReceiptState?.startedAt || new Date().toISOString()

  try {
    let res = null
    try {
      const createdOrExisting = await createOrGetConsultProject('语音咨询需求')
      const project = createdOrExisting.project
      targetProjectId = project.id
      isNewlyCreated = createdOrExisting.isNewlyCreated

      const up = await api.uploadVoiceBlob(project.id, blob, mimeType)
      uploadedAttachments.push({
        fileId: up.file.id,
        filename: up.file.filename,
        mimeType: up.file.mimeType,
        bytes: up.file.bytes,
        kind: 'voice',
        durationMs,
      })

      clearComposerQuote()

      res = await api.postProjectMessage(project.id, {
        body: voiceBody,
        format,
        quote: activeQuote || undefined,
        attachments: uploadedAttachments,
        idempotencyKey,
      })
    } catch (sendErr) {
      if (isQuotaGateError(sendErr)) {
        if (activeQuote) setComposerQuote(activeQuote)
        if (targetProjectId && isNewlyCreated && !state.activeProjectId) {
          state.activeProjectId = targetProjectId
          rememberActiveProjectId(targetProjectId)
        }
        showToast(sendErr.message || '当前额度已受限，暂无法发送语音消息', 'warn', 4500)
        if (targetProjectId) {
          await refreshActiveProjectMeta({ syncEvents: true }).catch(() => {})
        }
        return
      }
      if (isAiGateOrCircuitBreakerError(sendErr)) {
        if (activeQuote) setComposerQuote(activeQuote)
        if (targetProjectId && isNewlyCreated && !state.activeProjectId) {
          state.activeProjectId = targetProjectId
          rememberActiveProjectId(targetProjectId)
        }
        if (sendErr.code === 'AI_ACCESS_REQUIRES_INVITE') {
          openAiGateModal(sendErr.message)
        } else {
          showToast(sendErr.message || '当前暂无法发送，请稍后再试', 'warn', 4500)
        }
        return
      }
      clearComposerQuote()
      recordFailedMessage({
        localId,
        projectId: targetProjectId,
        body: voiceBody,
        format,
        attachments: uploadedAttachments,
        voiceBlob: uploadedAttachments.length === 0 ? blob : null,
        voiceMimeType: mimeType,
        durationMs,
        quote: activeQuote,
        idempotencyKey,
        isVoice: true,
        errorMessage: sendErr?.message || '语音发送失败，请重试',
        retrying: false,
      })
      showToast(sendErr?.message || '语音发送失败，请重试', 'warn')
      return
    }

    // Delivery succeeded; post-send refresh errors must never record a false failed message
    try {
      if (isNewlyCreated) {
        await openProject(targetProjectId)
        await refreshSessionData()
      } else {
        if (res?.event) {
          applyIncomingProjectEvent(res.event)
        }
        const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
        state.awaitingFrontdesk = stillWaiting
        state.coordinatorReceiptState = stillWaiting
          ? {
              stage: state.coordinatorReceiptState?.stage || 'received',
              active: true,
              inFlight: false,
              startedAt: sendStartedAt,
            }
          : null
        renderTimeline()
        await refreshActiveProjectMeta({ syncEvents: true })
      }
    } catch {
      showToast('语音已送达，正在同步最新状态…')
    }
  } finally {
    sendingMessage = false
    renderComposerStagedBar()
    updateComposerLockAndDisabled()
    refreshFrontdeskIndicator()
    ensureFallbackPolling()
  }
}

async function handleRespondCard(cardId, payload) {
  const res = await api.respondToCard(state.activeProjectId, cardId, payload)
  if (res.event && !state.events.some((e) => e.seq === res.event.seq)) {
    state.events.push(res.event)
    state.events.sort((a, b) => a.seq - b.seq)
    state.lastSeq = Math.max(state.lastSeq, res.event.seq)
  }
  if (payload.action === 'approve' || payload.action === 'submit' || payload.action === 'request_changes') {
    state.awaitingFrontdesk = true
  }
  renderTimeline()
  await refreshActiveProjectMeta()
  if (
    state.activeProject?.status === 'completed' ||
    state.activeProject?.status === 'cancelled'
  ) {
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    renderTimeline()
  }
  refreshFrontdeskIndicator()
  ensureFallbackPolling()
  if (payload.action === 'commit_vault') {
    const vaultRes = await api.listVaultProfiles()
    state.vaultProfiles = vaultRes.profiles || []
    refreshAccountAndProjectDrawers()
  }
  return res
}

async function handleDevSimulatedCheckout({ projectId, cardId, paymentMethod }) {
  const res = await api.devSimulatedCheckout({ projectId, cardId, paymentMethod })
  if (res.project) {
    const wasLocked = isUploadLocked(state.activeProject)
    state.activeProject = res.project
    if (wasLocked && res.project.uploadUnlocked) {
      showBanner('付款已确认，文件上传通道现已解锁。', 'ok')
    }
  }
  if (res.event && !state.events.some((e) => e.seq === res.event.seq)) {
    state.events.push(res.event)
    state.events.sort((a, b) => a.seq - b.seq)
    state.lastSeq = Math.max(state.lastSeq, res.event.seq)
  }
  state.awaitingFrontdesk = true
  renderTimeline()
  await refreshActiveProjectMeta()
  showToast('付款确认成功，上传通道已为您开启')
  return res
}

async function handleEpayPayForCard({ projectId, cardId, amountYuan, paymentType }) {
  const res = await api.createTopUpOrder({ amountYuan, paymentType })
  if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
    throw new Error('支付网关返回了无效的跳转地址')
  }
  try {
    sessionStorage.setItem(
      'ar_pending_card_approve',
      JSON.stringify({ projectId, cardId, createdAt: Date.now() }),
    )
  } catch {
    // ignore storage errors
  }
  window.location.assign(res.checkoutUrl)
}

async function handleQuickUploadSubmit(evt) {
  evt.preventDefault()
  const filesInput = el('quick-files-input')
  const pickedFiles = Array.from(filesInput?.files || [])
  const errEl = el('quick-upload-error')
  const statusEl = el('quick-upload-status')
  const submitBtn = el('btn-quick-submit')

  errEl?.classList.add('hidden')
  if (pickedFiles.length === 0) {
    if (errEl) {
      errEl.textContent = '请至少选择一份要交付的材料文件。'
      errEl.classList.remove('hidden')
    }
    return
  }

  submitBtn.disabled = true
  if (statusEl) statusEl.textContent = '正在准备项目空间…'

  try {
    await ensureGuestAuthenticated()

    const rawTitle = el('quick-title-input')?.value.trim() || ''
    const baseFilename = pickedFiles[0].name.replace(/\.[^.]+$/, '')
    const title = rawTitle || `${baseFilename || '快捷交付项目'}`
    const notes = el('quick-notes-input')?.value.trim() || ''

    const intakeData = { entry: 'returning_quick_upload' }
    if (notes) intakeData.special_notes = notes

    const optionalFields = el('quick-optional-fields')?.querySelectorAll('[data-quick-field-id]') || []
    for (const input of optionalFields) {
      const id = input.dataset.quickFieldId
      const type = input.dataset.quickFieldType
      if (type === 'boolean') {
        intakeData[id] = input.checked
      } else if (type === 'multiselect') {
        const vals = Array.from(input.selectedOptions).map((o) => o.value)
        if (vals.length > 0) intakeData[id] = vals
      } else if (type === 'number') {
        if (input.value !== '') intakeData[id] = Number(input.value)
      } else if (input.value !== '') {
        intakeData[id] = input.value
      }
    }

    const vaultSel = el('quick-vault-profile')
    const mountedVaultProfileId = vaultSel?.value || undefined

    const created = await api.createProject({
      title,
      workflowMode: 'direct',
      intakeData,
      mountedVaultProfileId,
    })
    const project = created.project

    for (let i = 0; i < pickedFiles.length; i += 1) {
      if (statusEl) statusEl.textContent = `正在上传文件 ${i + 1} / ${pickedFiles.length}…`
      await api.uploadProjectFile(project.id, pickedFiles[i], null)
    }

    if (notes) {
      await api.postProjectMessage(project.id, {
        body: notes,
        format: 'plain',
        attachments: [],
      })
    }

    el('quick-upload-form')?.reset()
    if (el('quick-files-preview')) {
      el('quick-files-preview').textContent = '支持 PDF、Word、Excel、ZIP 等常见格式'
    }

    await refreshSessionData()
    await openProject(project.id)
    showToast('材料已上传，工作室已为您启动交付')
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message
      errEl.classList.remove('hidden')
    }
  } finally {
    submitBtn.disabled = false
    if (statusEl) statusEl.textContent = ''
  }
}

function setDropIntakeScanStatus(text, { autoClearMs = 0 } = {}) {
  const statusEl = el('drop-intake-scan-status')
  if (dropIntakeScanNoticeTimer) {
    clearTimeout(dropIntakeScanNoticeTimer)
    dropIntakeScanNoticeTimer = null
  }
  if (!statusEl) return
  if (!text) {
    statusEl.textContent = ''
    statusEl.classList.add('hidden')
    return
  }
  statusEl.textContent = text
  statusEl.classList.remove('hidden')
  if (autoClearMs > 0) {
    dropIntakeScanNoticeTimer = setTimeout(() => {
      dropIntakeScanNoticeTimer = null
      if (!dropIntakeScanning) {
        statusEl.textContent = ''
        statusEl.classList.add('hidden')
      }
    }, autoClearMs)
  }
}

function renderDropIntakeFileList() {
  const listEl = el('drop-intake-file-list')
  if (!listEl) return
  listEl.replaceChildren()
  if (dropIntakeFiles.length === 0) {
    listEl.classList.add('hidden')
    return
  }
  listEl.classList.remove('hidden')

  const totalBytes = dropIntakeFiles.reduce((sum, f) => sum + (Number(f?.size) || 0), 0)
  const head = document.createElement('div')
  head.className = 'drop-intake-list-head'
  const summarySpan = document.createElement('span')
  summarySpan.textContent = `已选 ${dropIntakeFiles.length} 份资料 · 共 ${formatBytes(totalBytes)}`
  const clearBtn = document.createElement('button')
  clearBtn.type = 'button'
  clearBtn.className = 'link-btn'
  clearBtn.textContent = '清空'
  clearBtn.addEventListener('click', () => {
    dropIntakeFiles = []
    renderDropIntakeFileList()
    syncDropIntakeSubmitState()
  })
  head.append(summarySpan, clearBtn)
  listEl.appendChild(head)

  dropIntakeFiles.forEach((f, idx) => {
    const displayName = f.uploadName || f.name
    const displayPath = f.displayPath || f.relativePath || ''
    const folderPrefix = displayPath.includes('/')
      ? displayPath.slice(0, displayPath.lastIndexOf('/'))
      : ''

    const row = document.createElement('div')
    row.className = 'drop-intake-file-row'

    const info = document.createElement('div')
    info.className = 'drop-intake-file-info'
    const nameEl = document.createElement('span')
    nameEl.className = 'drop-intake-file-name'
    nameEl.textContent = displayName
    if (displayPath) nameEl.title = displayPath
    info.appendChild(nameEl)

    if (folderPrefix) {
      const pathEl = document.createElement('span')
      pathEl.className = 'drop-intake-file-path'
      pathEl.textContent = folderPrefix
      pathEl.title = displayPath
      info.appendChild(pathEl)
    }

    const sizeEl = document.createElement('span')
    sizeEl.className = 'drop-intake-file-size'
    sizeEl.textContent = formatBytes(f.size)
    info.appendChild(sizeEl)

    const rmBtn = document.createElement('button')
    rmBtn.type = 'button'
    rmBtn.className = 'drop-intake-file-remove'
    rmBtn.setAttribute('aria-label', `移除 ${displayName}`)
    rmBtn.title = `移除 ${displayName}`
    rmBtn.textContent = '×'
    rmBtn.addEventListener('click', () => {
      dropIntakeFiles.splice(idx, 1)
      renderDropIntakeFileList()
      syncDropIntakeSubmitState()
    })

    row.append(info, rmBtn)
    listEl.appendChild(row)
  })
}

function addDropIntakeFiles(fileList) {
  const incoming = Array.from(fileList || []).filter(Boolean)
  if (incoming.length === 0) return 0
  let added = 0
  for (const f of incoming) {
    const incomingIdentity = f.displayPath || f.relativePath || f.originalName || f.name
    const dup = dropIntakeFiles.some((existing) => {
      const existingIdentity =
        existing.displayPath || existing.relativePath || existing.originalName || existing.name
      return (
        existingIdentity === incomingIdentity &&
        existing.size === f.size &&
        existing.lastModified === f.lastModified
      )
    })
    if (!dup) {
      dropIntakeFiles.push(f)
      added += 1
    }
  }
  renderDropIntakeFileList()
  syncDropIntakeSubmitState()
  return added
}

function applyDropIntakeExtraction(extracted) {
  if (!extracted) return
  if (Array.isArray(extracted.warnings) && extracted.warnings.length > 0) {
    showToast(extracted.warnings.join('；'), 'warn', 5500)
  }
  if (!Array.isArray(extracted.files) || extracted.files.length === 0) {
    if (extracted.skippedJunkCount > 0) {
      showToast('文件夹中仅包含系统临时文件，未发现可上传资料', 'warn', 4200)
    } else if (extracted.folderCount > 0) {
      showToast('所选文件夹为空，未发现可上传资料', 'warn', 4200)
    }
    setDropIntakeScanStatus('')
    return
  }
  const added = addDropIntakeFiles(extracted.files)
  if (extracted.folderCount > 0 || extracted.skippedJunkCount > 0) {
    const skippedNote =
      extracted.skippedJunkCount > 0 ? `（已自动忽略 ${extracted.skippedJunkCount} 个系统临时文件）` : ''
    setDropIntakeScanStatus(`已读取 ${added} 份资料${skippedNote}`, { autoClearMs: 4200 })
  } else {
    setDropIntakeScanStatus('')
  }
}

function syncDropIntakeSubmitState() {
  const btn = el('btn-drop-intake-submit')
  if (!btn) return
  const notes = el('drop-intake-notes')?.value?.trim() || ''
  btn.disabled = dropIntakeSubmitting || dropIntakeScanning || (dropIntakeFiles.length === 0 && !notes)
}

async function handleDropIntakeSubmit(evt) {
  evt.preventDefault()
  if (dropIntakeSubmitting || dropIntakeScanning) return
  const notes = el('drop-intake-notes')?.value?.trim() || ''
  const customTitle = el('drop-intake-title')?.value?.trim() || ''
  const errEl = el('drop-intake-error')
  const statusEl = el('drop-intake-status')
  const submitBtn = el('btn-drop-intake-submit')

  errEl?.classList.add('hidden')
  if (dropIntakeFiles.length === 0 && !notes) return

  const accessOk = await ensureAiAccessBeforeAction()
  if (!accessOk) return

  dropIntakeSubmitting = true
  syncDropIntakeSubmitState()
  if (statusEl) statusEl.textContent = '正在准备专属交付空间…'

  try {
    await ensureGuestAuthenticated()
    const firstFileName = dropIntakeFiles[0]?.uploadName || dropIntakeFiles[0]?.name || ''
    const firstFileStem = firstFileName.replace(/\.[^.]+$/, '').trim()
    const title =
      customTitle ||
      firstFileStem ||
      (notes ? deriveConsultTitleFromText(notes) : `项目资料交付 ${new Date().toISOString().slice(0, 10)}`)

    const created = await api.createProject({
      title,
      workflowMode: 'direct',
      intakeData: { entry: 'concierge_drop' },
    })
    const project = created.project
    const maxFileBytes = getMaxUploadFileBytes()

    let uploadRes = { uploaded: [], errors: [], summary: '' }
    if (dropIntakeFiles.length > 0) {
      if (statusEl) {
        statusEl.textContent = `正在上传 0 / ${dropIntakeFiles.length} 份资料…`
      }
      uploadRes = await api.uploadProjectFiles(project.id, dropIntakeFiles, {
        prefix: null,
        maxFileBytes,
        onProgress: ({ completed, total }) => {
          if (statusEl) {
            statusEl.textContent = `正在上传 ${completed} / ${total} 份资料…`
          }
        },
      })
    }

    if (uploadRes.errors.length > 0 && uploadRes.uploaded.length === 0 && !notes) {
      try {
        await api.purgeProject(project.id)
      } catch {
        // best-effort cleanup of empty project
      }
      if (errEl) {
        errEl.textContent =
          uploadRes.summary || formatUploadFailureSummary(uploadRes.uploaded, uploadRes.errors, maxFileBytes)
        errEl.classList.remove('hidden')
      }
      return
    }

    if (notes) {
      if (statusEl) statusEl.textContent = '正在提交补充要求…'
      await api.postProjectMessage(project.id, {
        body: notes,
        format: 'plain',
        attachments: [],
      })
    }

    const totalUploaded = uploadRes.uploaded.length
    dropIntakeFiles = []
    el('drop-intake-form')?.reset()
    renderDropIntakeFileList()
    setDropIntakeScanStatus('')

    await refreshSessionData()
    await openProject(project.id)
    if (uploadRes.errors.length > 0) {
      showToast(
        uploadRes.summary || formatUploadFailureSummary(uploadRes.uploaded, uploadRes.errors, maxFileBytes),
        'warn',
        6000,
      )
    } else {
      showToast(
        totalUploaded > 0
          ? `已收到全部 ${totalUploaded} 份资料，专属团队正在为您整理打磨`
          : '需求已受理，专属团队正在为您整理打磨',
        'ok',
        4200,
      )
    }
  } catch (err) {
    if (errEl) {
      errEl.textContent = err?.message || '提交资料失败，请重试'
      errEl.classList.remove('hidden')
    }
  } finally {
    dropIntakeSubmitting = false
    if (statusEl) statusEl.textContent = ''
    if (submitBtn) syncDropIntakeSubmitState()
  }
}

async function handlePurgeActiveProject() {
  if (!state.activeProjectId) return
  const billingEnabled = isBillingEnabled(state.definition)
  const zeroCost = isZeroCostContainer(state.definition)
  const confirmMsg = !billingEnabled
    ? '确认清理此工单及关联文件？'
    : zeroCost
      ? '确认删除此项目并清理云端文件？'
      : '确认销毁此项目并清理云端文件？未结算托管金额将自动退回账户。'
  if (!window.confirm(confirmMsg)) {
    return
  }
  const purgedId = state.activeProjectId
  try {
    await api.purgeProject(purgedId)
    closeAllDrawers()
    state.closeSse?.()
    state.closeSse = null
    workspaceCanvas?.close({ skipFlush: true })
    state.activeProjectId = null
    state.activeProject = null
    state.activeFiles = []
    state.events = []
    state.annotations = []
    rememberActiveProjectId(null)
    await refreshSessionData()
    const nextProject = (state.projects || []).find((p) => p && p.id !== purgedId && !p.purgedAt)
    if (nextProject) {
      await openProject(nextProject.id)
    } else if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
      await openDropIntakeView()
    } else {
      await startFreshConsultationView()
    }
    showToast('项目与云端文件已安全清理')
  } catch (err) {
    showToast(err.message, 'warn')
  }
}

function openOperatorAuthModal() {
  const modal = el('operator-auth-modal')
  const body = el('operator-auth-body')
  if (!modal || !body) return
  renderAccountSection(body, {
    me: state.me,
    definition: state.definition,
    projects: state.projects,
    credits: state.credits,
    billing: state.billing,
    onBindRegister: async (payload) => {
      await api.registerLocalAccount(payload)
      await refreshSessionData()
      if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
        openOperatorAuthModal()
        throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
      }
      modal.classList.add('hidden')
      await enterWorkroomSmart()
      showToast('操作员账号已注册并登录')
    },
    onLogin: async (payload) => {
      await api.loginLocalAccount(payload.username, payload.password)
      state.activeProjectId = null
      state.activeProject = null
      state.events = []
      state.annotations = []
      await refreshSessionData()
      if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
        openOperatorAuthModal()
        throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
      }
      modal.classList.add('hidden')
      await enterWorkroomSmart()
      showToast('操作员已登录')
    },
    onDevSession: async (payload) => {
      await api.createDevSession(payload.subject, payload.name)
      await refreshSessionData()
      if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
        openOperatorAuthModal()
        throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
      }
      modal.classList.add('hidden')
      await enterWorkroomSmart()
    },
    onLogout: async () => {
      await api.logout()
      await refreshSessionData()
      openOperatorAuthModal()
    },
    onOpenCredits: () => {},
  })
  modal.classList.remove('hidden')
}

// ---- Unified Billing Modal & Returning Epay Order Check --------------------------------------------------

// Always land at the top of the modal body so the Payer Bar, Monthly Pass Hero and
// Org Pool Summary are never clipped above the fold after a tab switch or re-open.
function resetCreditsModalScroll() {
  const body = el('credits-modal-body')
  const card = el('credits-modal')?.querySelector('.studio-modal-card')
  if (body) body.scrollTop = 0
  if (card) card.scrollTop = 0
}

function renderCreditsModal() {
  renderUnifiedBillingModal({
    tabsEl: el('credits-modal-tabs'),
    bodyEl: el('credits-modal-body'),
    activeTab: state.billingModalTab,
    billing: state.billing,
    credits: state.credits,
    definition: state.definition,
    selectedOrgId: state.selectedOrgId,
    orgUsage: state.orgUsage,
    onSelectTab: async (nextTab) => {
      const tabChanged = state.billingModalTab !== nextTab
      state.billingModalTab = nextTab
      renderCreditsModal()
      resetCreditsModalScroll()
      if (nextTab === 'team' && state.selectedOrgId) {
        try {
          state.orgUsage = await api.getOrganizationUsage(state.selectedOrgId)
          renderCreditsModal()
          if (tabChanged) resetCreditsModalScroll()
        } catch {
          // ignore
        }
      }
    },
    onSwitchContext: async (billingAccountId) => {
      try {
        await api.switchBillingContext(billingAccountId)
        await refreshCreditsAndSync()
        showToast('已切换当前付费账户，新建项目将自动使用该账户结算')
      } catch (err) {
        showToast(err.message || '切换账户失败', 'warn')
      }
    },
    onSubscribePlan: async ({ planId, billingAccountId, simulated }) => {
      try {
        const res = await api.subscribeMonthlyPlan({ planId, billingAccountId, simulated })
        await refreshCreditsAndSync()
        await refreshActiveProjectMeta({ syncEvents: true })
        const unblockedCount = Array.isArray(res.unblockedProjects)
          ? res.unblockedProjects.filter((u) => u.unblocked).length
          : 0
        showToast(
          unblockedCount > 0
            ? `月卡已开通生效，并已自动恢复 ${unblockedCount} 个暂停项目`
            : '月卡已开通生效，算力池优先抵扣且免单次基础费',
        )
      } catch (err) {
        showToast(err.message || '开通月卡失败', 'warn')
      }
    },
    onQuickTopUp: async ({ amountCredits, billingAccountId, isOrg }) => {
      try {
        if (isOrg && billingAccountId) {
          await api.topUpOrganization(billingAccountId, { amountCredits, simulated: true })
        } else {
          await api.simulatedWalletTopUp({ amountCredits, billingAccountId })
        }
        await refreshCreditsAndSync()
        await refreshActiveProjectMeta({ syncEvents: true })
        showToast(`充值成功（+${formatYuanShort(amountCredits)}），余额已入账`)
      } catch (err) {
        showToast(err.message || '充值失败', 'warn')
      }
    },
    onEpayTopUp: async ({ amountYuan, paymentType }) => {
      const res = await api.createTopUpOrder({ amountYuan, paymentType })
      if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
        throw new Error('支付网关返回了无效的跳转地址')
      }
      window.location.assign(res.checkoutUrl)
    },
    onCreateOrg: async ({ name, switchContext }) => {
      const res = await api.createBillingOrganization({ name, switchContext })
      state.selectedOrgId = res.organization.id
      await refreshCreditsAndSync()
      state.orgUsage = await api.getOrganizationUsage(res.organization.id).catch(() => null)
      renderCreditsModal()
      showToast(`企业统一付费账户「${res.organization.name}」已创建并设为当前付费账户`)
    },
    onSelectOrg: async (orgId) => {
      state.selectedOrgId = orgId
      state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
      renderCreditsModal()
    },
    onAddMember: async (orgId, payload) => {
      await api.addOrganizationMember(orgId, payload)
      await refreshCreditsAndSync()
      state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
      renderCreditsModal()
      showToast(`已添加团队成员 ${payload.displayName || payload.subject}`)
    },
    onUpdateMemberLimit: async (orgId, memberSubject, monthlyTokenLimit) => {
      try {
        const res = await api.updateOrganizationMember(orgId, memberSubject, { monthlyTokenLimit })
        state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
        await refreshActiveProjectMeta({ syncEvents: true })
        renderCreditsModal()
        const restored = Array.isArray(res.unblockedProjects) ? res.unblockedProjects.length : 0
        showToast(
          monthlyTokenLimit === null
            ? restored > 0
              ? `已切换为全员共用池，并自动恢复 ${restored} 个项目`
              : '已切换为全员共用池'
            : restored > 0
              ? `月度限额已更新，并自动恢复 ${restored} 个项目`
              : '成员月度限额已保存',
        )
      } catch (err) {
        showToast(err.message || '更新限额失败', 'warn')
      }
    },
    onTopUpOrg: async (orgId, amountCredits) => {
      try {
        await api.topUpOrganization(orgId, { amountCredits, simulated: true })
        await refreshCreditsAndSync()
        state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
        await refreshActiveProjectMeta({ syncEvents: true })
        renderCreditsModal()
        showToast(`企业统一钱包充值成功（+${formatYuanShort(amountCredits)}）`)
      } catch (err) {
        showToast(err.message || '企业充值失败', 'warn')
      }
    },
  })
}

async function openCreditsModal(initialTab = 'wallet') {
  if (!isBillingEnabled(state.definition)) {
    return
  }
  state.billingModalTab =
    initialTab === 'team' || initialTab === 'pricing' ? initialTab : 'wallet'
  el('credits-modal')?.classList.remove('hidden')
  resetCreditsModalScroll()
  if (!state.me?.authenticated && state.me?.authMode !== 'oidc') {
    try {
      await ensureGuestAuthenticated()
    } catch {
      // fall through
    }
  }
  renderCreditsModal()
  resetCreditsModalScroll()
  await refreshCreditsAndSync()
  renderCreditsModal()
  // Content height grows once live billing arrives; pin to top again after layout settles.
  resetCreditsModalScroll()
  requestAnimationFrame(resetCreditsModalScroll)
}

async function checkReturningTopupOrder() {
  if (!state.me?.authenticated) return
  const params = new URLSearchParams(window.location.search)
  const orderId = params.get('topupOrder')?.trim()
  if (!orderId) return

  enterWorkroomLayer()
  openCreditsModal()
  const banner = el('topup-order-banner')
  if (banner) {
    banner.classList.remove('hidden', 'ok', 'error')
    banner.textContent = `正在确认支付结果（订单 ${orderId}）…`
  }

  for (let i = 0; i < 12; i += 1) {
    try {
      const res = await api.getTopUpOrder(orderId)
      const order = res.order || res
      if (order.status === 'paid') {
        if (banner) {
          banner.classList.add('ok')
          banner.textContent = '充值已成功到账！'
        }
        await refreshCreditsAndSync()
        renderCreditsModal()
        await refreshActiveProjectMeta({ syncEvents: true })
        params.delete('topupOrder')
        const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
        window.history.replaceState({}, '', nextUrl)

        // Check if returning from an approval_gate checkout
        try {
          const rawPending = sessionStorage.getItem('ar_pending_card_approve')
          if (rawPending) {
            sessionStorage.removeItem('ar_pending_card_approve')
            const pending = JSON.parse(rawPending)
            if (pending?.projectId && pending?.cardId) {
              el('credits-modal')?.classList.add('hidden')
              await openProject(pending.projectId)
              await handleRespondCard(pending.cardId, { action: 'approve' })
              showBanner('✨ 支付成功并已确认下单，文件上传通道已解锁！', 'ok')
            }
          }
        } catch {
          // ignore
        }
        return
      }
      if (order.status === 'failed' || order.status === 'cancelled' || order.status === 'expired') {
        if (banner) {
          banner.classList.add('error')
          banner.textContent = `订单状态为 ${order.status}，未入账。`
        }
        return
      }
    } catch (err) {
      if (banner) {
        banner.classList.add('error')
        banner.textContent = `查询订单失败：${err.message}`
      }
      return
    }
    await new Promise((r) => setTimeout(r, 2000))
  }
}

// ---- Listeners & Boot ------------------------------------------------------------------------------------

function bindListeners() {
  el('btn-back-storefront')?.addEventListener('click', () => {
    void returnToStorefrontLayer()
  })

  // Inline project rename bindings
  el('btn-rename-project')?.addEventListener('click', () => startInlineProjectRename())
  el('workroom-title')?.addEventListener('dblclick', () => startInlineProjectRename())
  el('workroom-title-input')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      void commitInlineProjectRename()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelInlineProjectRename()
    }
  })
  el('workroom-title-input')?.addEventListener('blur', () => {
    void commitInlineProjectRename()
  })

  // Operator Release Modal & Working Draft Upload bindings
  el('btn-operator-release-close')?.addEventListener('click', closeOperatorReleaseModal)
  el('btn-operator-release-cancel')?.addEventListener('click', closeOperatorReleaseModal)
  el('operator-release-modal')?.addEventListener('click', (e) => {
    if (e.target === el('operator-release-modal')) closeOperatorReleaseModal()
  })
  el('btn-release-upload-working')?.addEventListener('click', () => {
    el('operator-working-file-input')?.click()
  })
  el('operator-working-file-input')?.addEventListener('change', (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length > 0) void handleOperatorUploadWorkingFiles(picked)
  })
  el('operator-release-form')?.addEventListener('submit', (e) => void handleOperatorSubmitRelease(e))

  // Zero-Friction Drop Intake bindings (supports files + recursive folders)
  const dropSectionEl = el('view-drop-intake')
  const dropZoneEl = el('drop-intake-zone')
  const dropFileInput = el('drop-intake-file-input')
  const dropFolderInput = el('drop-intake-folder-input')

  const handleDropIntakeDataTransfer = (dataTransfer) => {
    const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
    // Snapshot DataTransfer synchronously BEFORE awaiting folder traversal
    const extractionPromise = extractFilesFromDataTransfer(dataTransfer, { existingNames })
    dropIntakeScanning = true
    syncDropIntakeSubmitState()
    setDropIntakeScanStatus('正在读取文件夹内容…')
    void extractionPromise
      .then((extracted) => {
        applyDropIntakeExtraction(extracted)
      })
      .catch(() => {
        setDropIntakeScanStatus('')
        showToast('读取文件夹内容失败，请重试或点击「选择文件夹」', 'warn', 4500)
      })
      .finally(() => {
        dropIntakeScanning = false
        syncDropIntakeSubmitState()
      })
  }

  el('btn-drop-intake-pick')?.addEventListener('click', (e) => {
    e.stopPropagation()
    dropFileInput?.click()
  })
  el('btn-drop-intake-pick-folder')?.addEventListener('click', (e) => {
    e.stopPropagation()
    dropFolderInput?.click()
  })
  dropZoneEl?.addEventListener('click', (e) => {
    if (e.target?.closest?.('button')) return
    dropFileInput?.click()
  })
  dropZoneEl?.addEventListener('keydown', (e) => {
    if (e.target?.closest?.('button')) return
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      dropFileInput?.click()
    }
  })
  dropZoneEl?.addEventListener('dragenter', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault()
    dropZoneEl.classList.add('is-drag-over')
  })
  dropZoneEl?.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    dropZoneEl.classList.add('is-drag-over')
  })
  dropZoneEl?.addEventListener('dragleave', (e) => {
    if (!dropZoneEl.contains(e.relatedTarget)) {
      dropZoneEl.classList.remove('is-drag-over')
    }
  })
  dropZoneEl?.addEventListener('drop', (e) => {
    dropZoneEl.classList.remove('is-drag-over')
    e.preventDefault()
    e.stopPropagation()
    handleDropIntakeDataTransfer(e.dataTransfer)
  })
  // Prevent accidental browser navigation when dropping near the dropzone on /?intake=drop
  dropSectionEl?.addEventListener('dragover', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    e.preventDefault()
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy'
    dropZoneEl?.classList.add('is-drag-over')
  })
  dropSectionEl?.addEventListener('dragleave', (e) => {
    if (!dropSectionEl.contains(e.relatedTarget)) {
      dropZoneEl?.classList.remove('is-drag-over')
    }
  })
  dropSectionEl?.addEventListener('drop', (e) => {
    if (!Array.from(e.dataTransfer?.types || []).includes('Files')) return
    dropZoneEl?.classList.remove('is-drag-over')
    e.preventDefault()
    e.stopPropagation()
    handleDropIntakeDataTransfer(e.dataTransfer)
  })
  dropFileInput?.addEventListener('change', (e) => {
    const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
    applyDropIntakeExtraction(extractFilesFromInputFileList(e.target.files, { existingNames }))
    e.target.value = ''
  })
  dropFolderInput?.addEventListener('change', (e) => {
    const existingNames = dropIntakeFiles.map((f) => f.uploadName || f.name)
    applyDropIntakeExtraction(extractFilesFromInputFileList(e.target.files, { existingNames }))
    e.target.value = ''
  })
  el('drop-intake-notes')?.addEventListener('input', syncDropIntakeSubmitState)
  el('drop-intake-form')?.addEventListener('submit', (e) => void handleDropIntakeSubmit(e))
  el('btn-drop-my-projects')?.addEventListener('click', () => {
    state.projectDrawerTab = 'mine'
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-projects')
  })
  el('btn-drop-operator-inbox')?.addEventListener('click', () => {
    state.projectDrawerTab = 'inbox'
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-projects')
    void refreshOperatorInbox()
  })
  el('btn-drop-full-workroom')?.addEventListener('click', () => {
    void startFreshConsultationView()
  })

  // Guard unsaved Tiptap edits on browser refresh / tab close
  window.addEventListener('beforeunload', (e) => {
    if (workspaceCanvas?.hasUnsavedChanges?.()) {
      void workspaceCanvas.flushUnsavedDraft()
      e.preventDefault()
      e.returnValue = ''
    }
  })

  el('btn-projects-drawer')?.addEventListener('click', () => {
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-projects')
  })
  el('btn-close-projects')?.addEventListener('click', closeAllDrawers)

  el('btn-studio-drawer')?.addEventListener('click', () => toggleStudioProgressDrawer('project'))
  el('btn-close-studio')?.addEventListener('click', closeAllDrawers)

  el('btn-open-canvas')?.addEventListener('click', () => {
    if (!workspaceCanvas) return
    if (workspaceCanvas.isOpen()) {
      workspaceCanvas.close()
    } else {
      const target = workspaceCanvas.getDefaultOpenFile()
      if (target) openFileInWorkspaceCanvas(target)
      else openStudioProgressDrawer('project')
    }
  })

  el('btn-account-drawer')?.addEventListener('click', () => {
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-account')
  })
  el('btn-close-account')?.addEventListener('click', closeAllDrawers)
  el('drawer-backdrop')?.addEventListener('click', closeAllDrawers)

  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return
    if (document.getElementById('export-guard-dialog')) return
    const opReleaseModal = el('operator-release-modal')
    if (opReleaseModal && !opReleaseModal.classList.contains('hidden')) {
      closeOperatorReleaseModal()
      e.preventDefault()
      return
    }
    const aiGateModal = el('ai-gate-modal')
    if (aiGateModal && !aiGateModal.classList.contains('hidden')) {
      closeAiGateModal()
      e.preventDefault()
      return
    }
    const opAuthModal = el('operator-auth-modal')
    if (opAuthModal && !opAuthModal.classList.contains('hidden')) {
      opAuthModal.classList.add('hidden')
      e.preventDefault()
      return
    }
    const creditsModal = el('credits-modal')
    if (creditsModal && !creditsModal.classList.contains('hidden')) {
      creditsModal.classList.add('hidden')
      e.preventDefault()
      return
    }
    const anyDrawerOpen =
      !el('drawer-studio')?.classList.contains('hidden') ||
      !el('drawer-projects')?.classList.contains('hidden') ||
      !el('drawer-account')?.classList.contains('hidden')
    if (anyDrawerOpen) {
      e.preventDefault()
      closeAllDrawers()
    }
  })

  el('btn-quick-upload')?.addEventListener('click', openQuickUploadView)
  el('btn-welcome-quick-upload')?.addEventListener('click', openQuickUploadView)
  el('btn-welcome-shared-space')?.addEventListener('click', () => {
    openStudioProgressDrawer('shared')
  })
  el('btn-wtg-new-blank')?.addEventListener('click', () => {
    void startBlankProject()
  })
  el('btn-welcome-blank')?.addEventListener('click', () => {
    if (financeStorefront?.isActive()) {
      setComposerMode('text')
      const input = el('chat-input')
      if (input && !input.disabled) {
        input.focus()
      }
      showToast('直接在下方输入对账说明或拖入表格，即可从零开始', 'info', 3400)
      return
    }
    void startBlankProject()
  })
  el('btn-quick-back')?.addEventListener('click', () => {
    if (
      state.preQuickUploadView === 'workroom' &&
      state.activeProjectId &&
      state.activeProject
    ) {
      setViewMode('workroom')
      syncBrowserUrl({ layer: 'workroom', viewMode: 'workroom', projectId: state.activeProjectId })
      renderWorkroomChrome()
      if (window.innerWidth >= 1024 && !workspaceCanvas?.isOpen()) {
        const defaultTarget = workspaceCanvas?.getDefaultOpenFile()
        if (defaultTarget) void openFileInWorkspaceCanvas(defaultTarget)
      }
    } else {
      startFreshConsultationView()
    }
  })

  el('quick-files-input')?.addEventListener('change', (e) => {
    const preview = el('quick-files-preview')
    if (!preview) return
    const text = describeSelectedFiles(e.target.files)
    preview.textContent = text || '支持 PDF、Word、Excel、ZIP 等常见格式'
  })
  el('quick-upload-form')?.addEventListener('submit', (e) => void handleQuickUploadSubmit(e))

  // Composer mode toggle (text vs hold-to-talk)
  el('btn-composer-mode')?.addEventListener('click', () => {
    setComposerMode(state.composerMode === 'voice' ? 'text' : 'voice')
    if (state.composerMode === 'text') {
      el('chat-input')?.focus()
    }
  })

  // Composer locked attachment guidance
  el('btn-composer-lock')?.addEventListener('click', () => {
    const zeroCost = isZeroCostContainer(state.definition)
    const openGate = document.querySelector('.card-type-approval_gate [data-card-id], .card-type-approval_gate')
    if (openGate && state.viewMode === 'workroom') {
      openGate.scrollIntoView({ behavior: 'smooth', block: 'center' })
      showToast(
        zeroCost
          ? '当前为沟通阶段，点击下方「确认并开始」后即可上传文件'
          : '当前为沟通阶段，确认下方报价并付款后即可上传文件',
        'info',
        4000,
      )
    } else {
      showToast(
        zeroCost
          ? '当前处于需求沟通阶段，确认方案后即可上传文档材料（已有材料也可点右上角「快捷上传」）'
          : '当前处于需求沟通阶段，确认方案并付款后即可上传文档材料（老客户可点右上角「快捷上传」）',
        'info',
        4200,
      )
    }
  })

  // Mobile Safari / WeChat resume & network recovery sync: catch up any events/status missed
  const syncOnForeground = () => {
    if (document.hidden) return
    if (state.layer === 'workroom' && state.viewMode === 'workroom' && state.activeProjectId) {
      if (state.closeSse?.isClosed?.()) {
        connectWorkroomSse(state.activeProjectId)
      } else if (state.sseStatus === 'reconnecting') {
        state.closeSse?.reconnectNow?.()
      }
      void refreshActiveProjectMeta({ syncEvents: true })
    }
  }
  document.addEventListener('visibilitychange', syncOnForeground)
  window.addEventListener('online', syncOnForeground)

  // Composer unlocked file picker
  el('composer-file-input')?.addEventListener('change', (e) => {
    const picked = Array.from(e.target.files || [])
    e.target.value = ''
    if (picked.length > 0) {
      state.composerPendingFiles.push(...picked)
      renderComposerAttachments()
    }
  })

  // Chat input auto-grow & Enter-to-send
  const chatInput = el('chat-input')
  chatInput?.addEventListener('input', () => {
    chatInput.style.height = 'auto'
    chatInput.style.height = `${Math.min(120, chatInput.scrollHeight)}px`
    if (state.definition?.canvasPluginId === 'ops-canvas') {
      updateComposerLockAndDisabled()
    }
  })
  chatInput?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault()
      void handleSendTextMessage(chatInput.value)
    }
  })

  el('chat-form')?.addEventListener('submit', (e) => {
    e.preventDefault()
    void handleSendTextMessage(el('chat-input')?.value || '')
  })

  // WeChat Hold-to-Talk Recorder
  voiceRecorder = createVoiceRecorder({
    holdButton: el('btn-hold-talk'),
    hudElement: el('voice-hud'),
    hudTimerEl: el('voice-hud-timer'),
    hudStatusEl: el('voice-hud-status'),
    hudHintEl: el('voice-hud-hint'),
    hudBarsContainer: el('voice-hud-bars'),
    canRecord: () =>
      !state.activeProject?.purgedAt &&
      !isProjectClosed(state.activeProject) &&
      !isProjectQuotaBlocked(state.activeProject) &&
      !sendingMessage,
    onSendVoice: handleSendVoice,
    onNotice: (msg, tone) => showToast(msg, tone || 'warn'),
    onUnsupportedFallback: (msg) => {
      setComposerMode('text')
      showToast(msg, 'warn', 4500)
    },
  })

  // Vault handlers
  el('vault-profile-select')?.addEventListener('change', async (e) => {
    state.selectedVaultProfileId = e.target.value
    if (state.selectedVaultProfileId) {
      const res = await api.listVaultItems(state.selectedVaultProfileId)
      state.vaultItems = res.items || []
    } else {
      state.vaultItems = []
    }
    refreshAccountAndProjectDrawers()
  })

  el('vault-create-profile-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const input = el('vault-new-profile-name')
    const name = input?.value.trim()
    if (!name) return
    await ensureGuestAuthenticated()
    const profileType = state.definition?.vaultSchema?.profileType || 'default'
    const res = await api.createVaultProfile({ name, profileType })
    if (input) input.value = ''
    state.selectedVaultProfileId = res.profile.id
    await refreshSessionData()
  })

  el('vault-create-item-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('vault-error')
    errEl?.classList.add('hidden')
    try {
      const hasCats = (state.definition?.vaultSchema?.categories || []).length > 0
      const category = hasCats
        ? el('vault-item-category')?.value
        : el('vault-item-category-text')?.value.trim() || 'general'
      const title = el('vault-item-title')?.value.trim()
      const summary = el('vault-item-summary')?.value.trim()
      const content = JSON.parse(el('vault-item-content')?.value.trim() || '{}')
      await api.createVaultItem({
        profileId: state.selectedVaultProfileId || undefined,
        category,
        title,
        summary,
        content,
      })
      if (el('vault-item-title')) el('vault-item-title').value = ''
      if (el('vault-item-summary')) el('vault-item-summary').value = ''
      if (el('vault-item-content')) el('vault-item-content').value = '{}'
      await refreshSessionData()
      showToast('已保存到企业资料库')
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
    }
  })

  // Credits modal close listener
  el('btn-credits-close')?.addEventListener('click', () => {
    el('credits-modal')?.classList.add('hidden')
  })
  el('credits-modal')?.addEventListener('click', (e) => {
    if (e.target === el('credits-modal')) {
      el('credits-modal')?.classList.add('hidden')
    }
  })

  // Operator auth modal & empty-queue actions
  el('btn-operator-auth-close')?.addEventListener('click', () => {
    el('operator-auth-modal')?.classList.add('hidden')
  })
  el('operator-auth-modal')?.addEventListener('click', (e) => {
    if (e.target === el('operator-auth-modal')) {
      el('operator-auth-modal')?.classList.add('hidden')
    }
  })
  el('btn-ops-open-login')?.addEventListener('click', () => {
    openOperatorAuthModal()
  })
  el('btn-ops-refresh-queue')?.addEventListener('click', () => {
    void refreshSessionData().then(() => enterWorkroomSmart())
  })

  // AI Access / Invite Gate Modal bindings
  el('btn-ai-gate-close')?.addEventListener('click', closeAiGateModal)
  el('ai-gate-modal')?.addEventListener('click', (e) => {
    if (e.target === el('ai-gate-modal')) {
      closeAiGateModal()
    }
  })
  el('ai-gate-invite-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const codeInput = el('ai-gate-code-input')
    const errEl = el('ai-gate-error')
    const redeemBtn = el('btn-ai-gate-redeem')
    const code = String(codeInput?.value || '').trim()
    if (!code) return
    if (errEl) {
      errEl.textContent = ''
      errEl.classList.add('hidden')
    }
    if (redeemBtn) redeemBtn.disabled = true
    try {
      await ensureGuestAuthenticated()
      const res = await api.redeemInviteCode(code)
      if (state.me && res?.aiAccess) {
        state.me.aiAccess = res.aiAccess
      }
      pendingInviteCode = ''
      stripInviteQueryParam()
      el('drop-intake-invite-pill')?.classList.add('hidden')
      closeAiGateModal()
      await refreshSessionData()
      showToast('邀请码已生效，AI 协同权限已解锁，现在可以发送消息', 'ok', 4200)
      const chatInput = el('chat-input')
      if (chatInput && !chatInput.disabled) {
        chatInput.focus()
      }
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || '邀请码兑换失败，请重试'
        errEl.classList.remove('hidden')
      }
    } finally {
      if (redeemBtn) redeemBtn.disabled = false
    }
  })
  el('btn-ai-gate-signin')?.addEventListener('click', () => {
    closeAiGateModal()
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-account')
  })
}

async function enterWorkroomSmart() {
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  if (isOperatorShared && (!state.me?.authenticated || state.me?.isGuest || !state.me?.isOperator)) {
    if (state.me?.authMode === 'oidc') {
      if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
        el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
      }
      enterWorkroomLayer()
      setViewMode('oidc-gate')
      return
    }
    await startFreshConsultationView()
    openOperatorAuthModal()
    return
  }
  if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
    if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
      el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
    }
    enterWorkroomLayer()
    setViewMode('oidc-gate')
    return
  }
  const returning = selectReturningUserState({
    me: state.me,
    projects: state.projects,
    rememberedProjectId: loadRememberedProjectId(),
  })
  if (returning.isReturningUser && returning.latestProject) {
    await openProject(returning.latestProject.id)
  } else if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
    await openDropIntakeView()
  } else {
    await startFreshConsultationView()
  }
}

async function init() {
  hydrateStagedFilesFromSession()
  registerDocumentViewers(registerCanvasViewer)
  registerOpsViewers(registerCanvasViewer)
  registerSheetViewers(registerCanvasViewer)
  workspaceCanvas = createWorkspaceCanvasController({
    appEl: el('app'),
    splitEl: el('workspace-split'),
    resizerEl: el('workspace-resizer'),
    paneEl: el('workspace-canvas-pane'),
    onQuoteToChat: setComposerQuote,
    onOpenStateChange: (open, file) => {
      state.canvasOpen = open
      state.activeCanvasFileId = file?.id || null
      updateOpenCanvasButton()
      if (isStudioDrawerOpen()) {
        renderCurrentStudioDrawer()
      }
    },
    onShowToast: showToast,
    onOpenSpaceDrawer: (tab) => toggleStudioProgressDrawer(tab || 'project'),
    onRespondCard: handleRespondCard,
    onUploadProjectFiles: handleUploadProjectFiles,
    onQuotaBlocked: () => {
      if (state.activeProjectId) {
        void refreshActiveProjectMeta({ syncEvents: true })
      }
    },
    onSubmitStaged: () => {
      if (sendingMessage || isProjectQuotaBlocked(state.activeProject)) return
      if (window.innerWidth < 1024 && workspaceCanvas?.isOpen()) {
        workspaceCanvas.close()
      }
      const draftText = el('chat-input')?.value || ''
      void handleSendTextMessage(draftText, { forceStagedDispatch: true })
    },
    onClearStaged: () => {
      if (state.activeProjectId) {
        void dismissStagedContextForProject(state.activeProjectId, {
          persist: state.definition?.canvasPluginId === 'sheet',
        })
      }
    },
    onAnnotationCreated: (res) => {
      if (res?.annotation) {
        upsertProjectAnnotation(res.annotation)
      }
      if (res?.event && !state.events.some((e) => e.seq === res.event.seq)) {
        state.events.push(res.event)
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = Math.max(state.lastSeq, res.event.seq)
      }
      const stillWaiting = computeFrontdeskWaiting(state.events, false, state.activeProject)
      state.awaitingFrontdesk = stillWaiting
      if (!stillWaiting) {
        state.coordinatorReceiptState = null
      }
      refreshFrontdeskIndicator()
      renderComposerStagedBar()
      renderTimeline()
    },
    onDraftSaved: (res) => {
      if (res?.file) {
        state.activeFiles = state.activeFiles.filter((f) => f.id !== res.file.id)
        state.activeFiles.push(res.file)
        updateSpaceTriggerBadges()
        renderCurrentStudioDrawer()
      }
    },
    onFocusTimelineEvent: (seq) => {
      timeline.focusEvent(seq)
    },
  })

  bindListeners()
  globalDropController = attachGlobalSpaceDropController({
    target: window,
    overlayEl: el('global-space-drop-overlay'),
    titleEl: el('global-drop-title'),
    subEl: el('global-drop-sub'),
    isEnabled: () => {
      if (state.layer !== 'workroom') return false
      if (state.viewMode !== 'workroom' && state.viewMode !== 'welcome') return false
      const creditsModal = el('credits-modal')
      if (creditsModal && !creditsModal.classList.contains('hidden')) return false
      if (document.getElementById('export-guard-dialog')) return false
      return true
    },
    resolveDropScope: (e) => {
      if (
        isStudioDrawerOpen() &&
        state.studioDrawerTab === 'shared' &&
        (e.target?.closest?.('#drawer-studio') || e.target?.closest?.('[data-drop-scope="shared_customer"]'))
      ) {
        return 'shared_customer'
      }
      return 'project'
    },
    extractFiles: (dt) => extractFilesFromDataTransfer(dt),
    onScanStart: () => {
      showSpaceUploadNotice('正在读取文件夹内容…', { tone: 'uploading', autoHideMs: 0 })
    },
    onDropProjectFiles: handleUploadProjectFiles,
    onDropSharedFiles: handleUploadSharedFiles,
  })

  storefront = createStorefrontController({
    onStartProject: () => {
      startFreshConsultationView()
    },
    onEnterWorkroom: () => {
      void enterWorkroomSmart()
    },
    onResumeProject: (projectId) => {
      if (projectId) {
        void openProject(projectId).catch(() => enterWorkroomSmart())
      } else {
        void enterWorkroomSmart()
      }
    },
    onUseCaseTemplate: (caseItem) => {
      void startProjectFromTemplate(caseItem)
    },
  })

  financeStorefront = createFinanceStorefrontAdapter({
    onLoadStarter: startFinanceStarterProject,
    onUploadFiles: handleStorefrontFinanceUpload,
    onShowToast: showToast,
  })

  // Default BOTH mobile and desktop composer to text mode (`setComposerMode('text')`)
  setComposerMode('text')

  const defRes = await api.getDefinition()
  state.definition = defRes.container
  applyBranding(state.definition)
  if (state.definition?.canvasPolicy?.storefrontEnabled === false) {
    enterWorkroomLayer()
  }

  await refreshSessionData()

  // Expose safe navigation hooks
  window.__openDemoProject = async (projectId) => {
    await openProject(projectId || state.projects[0]?.id)
  }
  window.__enterWorkroom = () => enterWorkroomSmart()
  window.__showStorefront = () => returnToStorefrontLayer()
  window.__openFileInCanvas = (fileOrId, opts) => workspaceCanvas?.openFile(fileOrId, opts)
  window.__openAndFocus = (fileId, anchor) => workspaceCanvas?.openAndFocus(fileId, anchor)
  window.__focusTimelineEvent = (seq) => timeline.focusEvent(seq)
  window.__closeCanvas = () => workspaceCanvas?.close()
  window.__openStudioDrawer = (tab) => openStudioProgressDrawer(tab)
  window.__refreshSharedSpaces = () => refreshSharedSpaces()
  window.__openBillingModal = (tab) => openCreditsModal(tab || 'wallet')
  window.__startFromTemplate = (templateId) => startProjectFromTemplate(templateId)
  window.__startBlankProject = (title) => startBlankProject(title)
  window.__openDropIntake = () => openDropIntakeView()

  window.addEventListener('hashchange', () => {
    if (window.location.hash === '#workroom' && state.layer !== 'workroom') {
      void enterWorkroomSmart()
    }
  })

  const params = new URLSearchParams(window.location.search)
  const urlInvite = params.get('invite')?.trim() || ''
  if (urlInvite) {
    pendingInviteCode = urlInvite
    if (state.me?.authenticated && state.me?.aiAccess?.allowed === false) {
      try {
        const redeemed = await api.redeemInviteCode(urlInvite)
        if (redeemed?.aiAccess) state.me.aiAccess = redeemed.aiAccess
        pendingInviteCode = ''
        stripInviteQueryParam()
        showToast('邀请码已自动生效', 'ok', 3200)
      } catch {
        // Keep pendingInviteCode pre-filled for the user to inspect/retry in modal
      }
    }
  }

  const requestedProjectId = params.get('project')?.trim() || ''
  const requestedIntake = params.get('intake')?.trim() || ''
  const storefrontEnabled = state.definition?.canvasPolicy?.storefrontEnabled !== false
  const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
  const isManualDropDefault =
    storefrontEnabled &&
    isDocStudioBlankProjectSupported() &&
    state.me?.deliveryReleaseMode === 'manual_release'

  if (!storefrontEnabled) {
    if (isOperatorShared && (!state.me?.authenticated || state.me?.isGuest || !state.me?.isOperator)) {
      await enterWorkroomSmart()
    } else if (requestedProjectId && state.me?.authenticated) {
      try {
        await openProject(requestedProjectId)
      } catch {
        await enterWorkroomSmart()
      }
    } else {
      await enterWorkroomSmart()
    }
  } else if (requestedIntake === 'drop') {
    await openDropIntakeView()
  } else if (requestedProjectId) {
    if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
      if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
        el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
      }
      enterWorkroomLayer()
      setViewMode('oidc-gate')
    } else if (state.me?.authenticated) {
      try {
        await openProject(requestedProjectId)
        await checkReturningTopupOrder()
      } catch {
        await enterWorkroomSmart()
      }
    } else {
      await enterWorkroomSmart()
    }
  } else if (params.get('view') === 'new') {
    await startFreshConsultationView()
  } else if (
    params.get('view') === 'workroom' ||
    params.get('topupOrder') ||
    window.location.hash === '#workroom'
  ) {
    await enterWorkroomSmart()
    await checkReturningTopupOrder()
  } else if (isManualDropDefault) {
    await openDropIntakeView()
  } else {
    state.layer = 'storefront'
    renderStorefrontNavCta()
    storefront.showStorefront({ preserveScroll: true })
  }
}

init().catch((err) => {
  const main = document.querySelector('.studio-main')
  if (main) {
    main.textContent = `服务空间初始化失败：${err.message}`
  }
})
