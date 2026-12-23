// Warm Service Studio (Website 2) — Thin Coordinator Entry Module.
// Orchestrates modular UI components over /api/container/v1/* HTTP & SSE.

import * as api from './modules/api.js'
import {
  describeSelectedFiles,
  renderAccountSection,
  renderCreditsModalContent,
  renderProjectSwitcher,
  renderQuickUploadView,
  renderVaultContent,
} from './modules/account-drawer.js'
import { renderInteractiveCard } from './modules/cards.js'
import {
  computeFrontdeskWaiting,
  deriveConsultTitleFromText,
  deriveStageDisplayLabel,
  formatBytes,
  formatTime,
  formatYuan,
  formatYuanShort,
  getUsageSummary,
  isProjectClosed,
  isProjectQuotaBlocked,
  isUploadLocked,
  isZeroCostContainer,
  state,
} from './modules/state.js'
import {
  renderFrontdeskStatus,
  renderStudioProgressDrawer,
  renderStudioStrip,
} from './modules/studio-status.js'
import {
  isVoiceAttachment,
  renderVoiceBubble,
  stopActiveVoicePlayback,
} from './modules/voice-bubble.js'
import { createVoiceRecorder } from './modules/voice-recorder.js'

const el = (id) => document.getElementById(id)

let voiceRecorder = null
let sendingMessage = false
const LAST_PROJECT_STORAGE_KEY = 'ar_last_active_project_id'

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

function showToast(message, tone = 'info', durationMs = 3200) {
  const toast = el('studio-toast')
  if (!toast) return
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

function closeAllDrawers() {
  el('drawer-projects')?.classList.add('hidden')
  el('drawer-studio')?.classList.add('hidden')
  el('drawer-account')?.classList.add('hidden')
  el('drawer-backdrop')?.classList.add('hidden')
}

function openDrawer(drawerId) {
  closeAllDrawers()
  el(drawerId)?.classList.remove('hidden')
  el('drawer-backdrop')?.classList.remove('hidden')
}

function setComposerMode(mode) {
  state.composerMode = mode === 'voice' ? 'voice' : 'text'
  const isVoice = state.composerMode === 'voice'
  el('composer-text-wrap')?.classList.toggle('hidden', isVoice)
  el('composer-voice-wrap')?.classList.toggle('hidden', !isVoice)
  const icon = el('composer-mode-icon')
  if (icon) icon.textContent = isVoice ? '⌨️' : '🎙️'
  const toggleBtn = el('btn-composer-mode')
  if (toggleBtn) {
    toggleBtn.setAttribute('aria-label', isVoice ? '切换为键盘输入' : '切换为语音说话')
    toggleBtn.title = isVoice ? '切换键盘输入' : '切换语音输入'
  }
}

function renderQuotaBanner(project) {
  const banner = el('quota-banner')
  if (!banner) return
  banner.textContent = ''
  banner.classList.remove('is-warning', 'is-metered_overage', 'is-blocked')

  if (state.viewMode !== 'workroom' || !project || isProjectClosed(project)) {
    banner.classList.add('hidden')
    return
  }

  const usage = getUsageSummary(project)
  if (!usage || usage.quotaStatus === 'normal') {
    banner.classList.add('hidden')
    return
  }

  const inner = document.createElement('div')
  inner.className = 'quota-banner-inner'
  const textEl = document.createElement('div')
  textEl.className = 'quota-banner-text'

  if (usage.quotaStatus === 'warning') {
    banner.classList.add('is-warning')
    const modeHint =
      usage.overageMode === 'metered_overage'
        ? `超出后将自动切换按量计费（每 ${Number(usage.overageUnitTokens || 0).toLocaleString('zh-CN')} 计量单位 ${formatYuan(usage.overageCreditsPerUnit)}），并免收固定修改费。`
        : usage.overageMode === 'hard_stop'
          ? '用完后将暂停自动处理，您仍可随时查看历史并下载成果文件。'
          : ''
    textEl.textContent = `项目包含额度已使用 ${usage.usagePercent}%。${modeHint}`
    inner.appendChild(textEl)
  } else if (usage.quotaStatus === 'metered_overage') {
    banner.classList.add('is-metered_overage')
    const parts = [
      `已自动切换按量超额计费（每 ${Number(usage.overageUnitTokens || 0).toLocaleString('zh-CN')} 计量单位 ${formatYuan(usage.overageCreditsPerUnit)}）`,
    ]
    if (usage.flatRevisionFeeWaived) parts.push('免收固定修改费')
    if (usage.overageCreditsCharged > 0) {
      parts.push(`已计费 ${formatYuan(usage.overageCreditsCharged)}`)
    }
    textEl.textContent = parts.join(' · ')
    inner.appendChild(textEl)
  } else if (usage.quotaStatus === 'blocked_insufficient_credits') {
    banner.classList.add('is-blocked')
    textEl.textContent =
      usage.blockReason || '项目已进入按量超额阶段，账户余额不足已暂停自动处理，充值后自动恢复。'
    const topupBtn = document.createElement('button')
    topupBtn.type = 'button'
    topupBtn.className = 'quota-banner-action'
    topupBtn.textContent = '前往充值并恢复'
    topupBtn.addEventListener('click', () => openCreditsModal())
    inner.append(textEl, topupBtn)
  } else if (usage.quotaStatus === 'blocked_hard_cap') {
    banner.classList.add('is-blocked')
    textEl.textContent =
      usage.blockReason || '本项目额度已用完，已暂停自动处理。您仍可随时查看历史并下载已生成的成果文件。'
    inner.appendChild(textEl)
  }

  banner.appendChild(inner)
  banner.classList.remove('hidden')
}

function updateComposerLockAndDisabled() {
  const inWorkroom = state.viewMode === 'workroom'
  const inWelcome = state.viewMode === 'welcome'
  const showComposer = inWorkroom || inWelcome
  el('composer-dock')?.classList.toggle('hidden', !showComposer)

  const proj = state.activeProject
  const purged = Boolean(proj?.purgedAt)
  const closed = inWorkroom && isProjectClosed(proj)
  const quotaBlocked = inWorkroom && isProjectQuotaBlocked(proj)
  const composerDisabled = purged || closed || quotaBlocked
  const locked = inWelcome || isUploadLocked(proj)

  el('btn-composer-lock')?.classList.toggle('hidden', !locked || composerDisabled)
  el('lbl-composer-attach')?.classList.toggle('hidden', locked || composerDisabled)

  if (el('chat-input')) {
    el('chat-input').disabled = composerDisabled
    el('chat-input').placeholder = quotaBlocked
      ? '本项目当前额度已暂停，暂无法发送新消息（历史与成稿下载不受影响）'
      : '输入消息或补充要求…'
  }
  if (el('btn-chat-send')) el('btn-chat-send').disabled = composerDisabled
  if (el('btn-hold-talk')) el('btn-hold-talk').disabled = composerDisabled
  if (el('composer-file-input')) el('composer-file-input').disabled = composerDisabled
}

function setViewMode(mode) {
  state.viewMode = mode
  el('view-welcome')?.classList.toggle('hidden', mode !== 'welcome')
  el('view-workroom')?.classList.toggle('hidden', mode !== 'workroom')
  el('view-quick-upload')?.classList.toggle('hidden', mode !== 'quick-upload')
  el('view-oidc-gate')?.classList.toggle('hidden', mode !== 'oidc-gate')

  if (mode !== 'workroom') {
    stopActiveVoicePlayback()
    state.closeSse?.()
    state.closeSse = null
    state.studioStatus = null
    state.usageSummary = null
    renderQuotaBanner(null)
    renderStudioStrip(el('studio-status-strip'), {
      project: null,
      definition: state.definition,
      studioStatus: null,
    })
  }
  updateComposerLockAndDisabled()
}

function applyBranding(def) {
  const title = def?.branding?.title || def?.name || '服务交付工作室'
  document.title = title
  if (def?.branding?.locale) {
    document.documentElement.lang = def.branding.locale
  }
  const brandTitle = el('brand-title')
  if (brandTitle) brandTitle.textContent = title

  const welcomeCopyEl = el('welcome-copy')
  if (welcomeCopyEl && def?.branding?.welcomeCopy) {
    welcomeCopyEl.textContent = def.branding.welcomeCopy
  }

  const zeroCost = isZeroCostContainer(def)
  const roleEl = document.querySelector('.consultant-role')
  if (roleEl && zeroCost) {
    roleEl.textContent = '先聊需求 · 确认方案 · 上传文件直接开工（内测期 ¥0）'
  }
  const lockBtn = el('btn-composer-lock')
  if (lockBtn) {
    lockBtn.textContent = zeroCost ? '🔒 确认方案后可传文件' : '🔒 付款后可传文件'
    lockBtn.title = zeroCost ? '确认方案后即可上传文件' : '付款后即可上传文件'
  }
  if (zeroCost) {
    const firstChip = document.querySelector('#starter-chips .starter-chip')
    if (firstChip && firstChip.textContent?.includes('报价')) {
      firstChip.textContent = '我想做一份投标技术方案，先理一下核心要求和目录'
      firstChip.setAttribute(
        'data-starter-prompt',
        '我想做一份项目投标技术方案，预计下周截标，先帮我理一下核心要求和推进步骤',
      )
    }
  }
}

function renderTopbarAccountPill() {
  const lbl = el('account-pill-label')
  if (!lbl) return
  if (!state.me?.authenticated) {
    lbl.textContent = '登录 / 账户'
    return
  }
  if (isZeroCostContainer(state.definition)) {
    lbl.textContent = state.me.isGuest ? '访客账户' : state.me.name || '我的账户'
    return
  }
  if (state.credits?.account) {
    const cpy = state.credits.account.creditsPerYuan || 100
    const yuan = formatYuanShort(state.credits.account.balanceCredits, cpy)
    lbl.textContent = state.me.isGuest ? `访客 · ${yuan}` : `${state.me.name || '账户'} · ${yuan}`
    return
  }
  lbl.textContent = state.me.isGuest ? '访客账户' : state.me.name || '我的账户'
}

function refreshFrontdeskIndicator() {
  const waiting = computeFrontdeskWaiting(state.events, sendingMessage) || state.awaitingFrontdesk
  renderFrontdeskStatus(el('frontdesk-status-pill'), {
    awaitingFrontdesk: waiting,
    project: state.activeProject,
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

function refreshAccountAndProjectDrawers() {
  renderProjectSwitcher(el('projects-drawer-body'), {
    projects: state.projects,
    activeProjectId: state.activeProjectId,
    onSelectProject: (projectId) => {
      closeAllDrawers()
      void openProject(projectId)
    },
    onNewConsult: () => {
      closeAllDrawers()
      startFreshConsultationView()
    },
    onOpenQuickUpload: () => {
      closeAllDrawers()
      openQuickUploadView()
    },
  })

  renderAccountSection(el('account-drawer-section'), {
    me: state.me,
    projects: state.projects,
    credits: state.credits,
    onBindRegister: async (payload) => {
      await api.registerLocalAccount(payload)
      showToast('账号绑定成功，您的历史记录与文件已保留')
      await refreshSessionData()
      refreshAccountAndProjectDrawers()
    },
    onLogin: async (payload) => {
      await api.loginLocalAccount(payload.username, payload.password)
      state.activeProjectId = null
      state.activeProject = null
      state.events = []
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
      state.projects = []
      state.credits = null
      state.vaultProfiles = []
      state.vaultItems = []
      closeAllDrawers()
      await refreshSessionData()
      if (state.me?.authMode === 'oidc' && !state.me?.authenticated) {
        setViewMode('oidc-gate')
      } else {
        startFreshConsultationView()
      }
    },
    onOpenCredits: () => {
      closeAllDrawers()
      openCreditsModal()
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

function startFreshConsultationView() {
  state.activeProjectId = null
  state.activeProject = null
  state.activeFiles = []
  state.events = []
  state.lastSeq = 0
  state.composerPendingFiles = []
  state.awaitingFrontdesk = false
  rememberActiveProjectId(null)
  renderComposerAttachments()
  showBanner('')
  setViewMode('welcome')
  refreshFrontdeskIndicator()
  refreshAccountAndProjectDrawers()
}

function openQuickUploadView() {
  renderQuickUploadView({
    definition: state.definition,
    vaultProfiles: state.vaultProfiles,
    fieldsContainer: el('quick-optional-fields'),
    vaultContainer: el('quick-vault-container'),
  })
  el('quick-upload-error')?.classList.add('hidden')
  setViewMode('quick-upload')
}

// ---- Session & Data Refresh ------------------------------------------------------------------------------

async function refreshSessionData() {
  state.me = await api.getMe()
  if (!state.me.authenticated) {
    state.credits = null
    state.projects = []
    state.vaultProfiles = []
    state.vaultItems = []
    renderTopbarAccountPill()
    refreshAccountAndProjectDrawers()
    return
  }

  const [creditsRes, projectsRes, vaultRes] = await Promise.all([
    api.getCredits(),
    api.listProjects(),
    api.listVaultProfiles(),
  ])
  state.credits = creditsRes
  state.projects = projectsRes.projects || []
  state.vaultProfiles = vaultRes.profiles || []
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
  refreshAccountAndProjectDrawers()
}

async function ensureGuestAuthenticated() {
  if (state.me?.authenticated) return state.me
  if (state.me?.authMode === 'oidc') {
    setViewMode('oidc-gate')
    throw new Error('请先完成统一身份认证登录')
  }
  await api.ensureGuestSession()
  await refreshSessionData()
  return state.me
}

async function createOrGetConsultProject(seedText) {
  await ensureGuestAuthenticated()
  if (state.activeProjectId && state.activeProject) {
    return { project: state.activeProject, isNewlyCreated: false }
  }

  const title = deriveConsultTitleFromText(seedText)
  const created = await api.createProject({
    title,
    workflowMode: 'consult',
    intakeData: { entry: 'warm_consult_studio' },
  })
  return { project: created.project, isNewlyCreated: true }
}

// ---- Project Opening, SSE & Timeline ---------------------------------------------------------------------

async function openProject(projectId) {
  state.closeSse?.()
  state.closeSse = null
  stopActiveVoicePlayback()

  state.activeProjectId = projectId
  rememberActiveProjectId(projectId)
  state.composerPendingFiles = []
  renderComposerAttachments()
  showBanner('')

  const detail = await api.getProjectDetail(projectId)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  state.events = detail.events || []
  state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), 0)
  state.studioStatus = detail.project?.studioStatus || null
  state.usageSummary = detail.project?.usageSummary || null
  state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, false)

  setViewMode('workroom')
  renderWorkroomChrome()
  renderTimeline()
  refreshAccountAndProjectDrawers()

  state.closeSse = api.connectProjectSse(projectId, state.lastSeq, {
    onEvent: (evt) => {
      if (state.events.some((existing) => existing.seq === evt.seq)) return
      state.events.push(evt)
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = Math.max(state.lastSeq, evt.seq)
      if (evt.actor?.role === 'agent') {
        state.awaitingFrontdesk = false
      }
      renderTimeline()
      void refreshActiveProjectMeta()
    },
    onStudioStatus: (data) => {
      if (data && data.projectId === state.activeProjectId) {
        state.studioStatus = data.studioStatus || null
        if (state.activeProject) {
          state.activeProject.studioStatus = state.studioStatus
        }
        renderStudioStrip(el('studio-status-strip'), {
          project: state.activeProject,
          definition: state.definition,
          studioStatus: state.studioStatus,
          onOpenProgress: openStudioProgressDrawer,
        })
        renderStudioProgressDrawer(el('studio-drawer-body'), {
          project: state.activeProject,
          definition: state.definition,
          files: state.activeFiles,
          studioStatus: state.studioStatus,
          onPurge: handlePurgeActiveProject,
        })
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
}

async function refreshActiveProjectMeta({ syncEvents = false } = {}) {
  if (!state.activeProjectId) return
  const prevUnlocked = Boolean(state.activeProject?.uploadUnlocked)
  const prevBlocked = isProjectQuotaBlocked(state.activeProject)
  const wasConsult = state.activeProject?.workflowMode === 'consult'

  const detail = await api.getProjectDetail(state.activeProjectId)
  state.activeProject = detail.project
  state.activeFiles = detail.files || []
  if (detail.project?.studioStatus) {
    state.studioStatus = detail.project.studioStatus
  }
  state.usageSummary = detail.project?.usageSummary || null
  const nowBlocked = isProjectQuotaBlocked(state.activeProject)

  if (syncEvents && Array.isArray(detail.events)) {
    let added = false
    for (const evt of detail.events) {
      if (!state.events.some((existing) => existing.seq === evt.seq)) {
        state.events.push(evt)
        added = true
      }
    }
    if (added) {
      state.events.sort((a, b) => a.seq - b.seq)
      state.lastSeq = state.events.reduce((max, e) => Math.max(max, e.seq), state.lastSeq)
      state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, sendingMessage)
      renderTimeline()
    }
  }

  if (wasConsult && !prevUnlocked && detail.project?.uploadUnlocked) {
    showBanner('✨ 上传通道已开启！您现在可以随时上传项目文件或补充材料了。', 'ok')
  }

  renderWorkroomChrome()
  if (prevBlocked !== nowBlocked) {
    renderTimeline()
  }
  await Promise.all([refreshCreditsAndSync(), refreshProjectsOnly()])
}

async function refreshCreditsAndSync() {
  if (!state.me?.authenticated) return
  state.credits = await api.getCredits()
  renderTopbarAccountPill()
  if (!el('credits-modal')?.classList.contains('hidden')) {
    renderCreditsModal()
  }
}

async function refreshProjectsOnly() {
  if (!state.me?.authenticated) return
  const res = await api.listProjects()
  state.projects = res.projects || []
  refreshAccountAndProjectDrawers()
}

function renderWorkroomChrome() {
  const proj = state.activeProject
  if (!proj) return

  const titleEl = el('workroom-title')
  if (titleEl) titleEl.textContent = proj.title

  const phaseEl = el('workroom-phase-text')
  if (phaseEl) phaseEl.textContent = deriveStageDisplayLabel(state.definition, proj)

  if (proj.purgedAt) {
    showBanner('此项目已清理，云端文件已删除。', 'info')
  } else if (proj.status === 'completed') {
    showBanner('此项目已完成验收归档，感谢您的信任。', 'ok')
  }

  refreshFrontdeskIndicator()
  renderQuotaBanner(proj)
  updateComposerLockAndDisabled()

  renderStudioStrip(el('studio-status-strip'), {
    project: proj,
    definition: state.definition,
    studioStatus: state.studioStatus,
    onOpenProgress: openStudioProgressDrawer,
  })

  renderStudioProgressDrawer(el('studio-drawer-body'), {
    project: proj,
    definition: state.definition,
    files: state.activeFiles,
    studioStatus: state.studioStatus,
    onPurge: handlePurgeActiveProject,
  })
}

function openStudioProgressDrawer() {
  renderStudioProgressDrawer(el('studio-drawer-body'), {
    project: state.activeProject,
    definition: state.definition,
    files: state.activeFiles,
    studioStatus: state.studioStatus,
    onPurge: handlePurgeActiveProject,
  })
  openDrawer('drawer-studio')
}

function renderFormattedText(containerEl, text) {
  if (!containerEl || !text) return
  const lines = String(text).split(/\r?\n/)
  const tokenRegex = /(\*\*[^*\n]+\*\*|`[^`\n]+`)/g

  lines.forEach((line, lineIdx) => {
    if (lineIdx > 0) {
      containerEl.appendChild(document.createElement('br'))
    }
    let lastIndex = 0
    let match
    tokenRegex.lastIndex = 0
    while ((match = tokenRegex.exec(line)) !== null) {
      if (match.index > lastIndex) {
        containerEl.appendChild(document.createTextNode(line.slice(lastIndex, match.index)))
      }
      const token = match[0]
      if (token.startsWith('**') && token.endsWith('**') && token.length > 4) {
        const strong = document.createElement('strong')
        strong.textContent = token.slice(2, -2)
        containerEl.appendChild(strong)
      } else if (token.startsWith('`') && token.endsWith('`') && token.length > 2) {
        const code = document.createElement('code')
        code.textContent = token.slice(1, -1)
        containerEl.appendChild(code)
      } else {
        containerEl.appendChild(document.createTextNode(token))
      }
      lastIndex = match.index + token.length
    }
    if (lastIndex < line.length) {
      containerEl.appendChild(document.createTextNode(line.slice(lastIndex)))
    }
  })
}

function isAutoVoicePlaceholderBody(body, attachments) {
  if (!attachments?.some(isVoiceAttachment)) return false
  const trimmed = String(body || '').trim()
  return /^\[语音消息(?:\s+\d+["”']?)?\]$/.test(trimmed) || trimmed === ''
}

function renderTimeline() {
  const timeline = el('timeline')
  if (!timeline) return
  timeline.textContent = ''

  const respondedCardIds = new Set()
  for (const evt of state.events) {
    if (evt.payload?.kind === 'card_response') {
      respondedCardIds.add(evt.payload.cardId)
    }
  }

  if (state.events.length === 0) {
    const empty = document.createElement('div')
    empty.className = 'milestone-pill'
    empty.textContent = '已进入服务空间，顾问正在为您查看需求…'
    timeline.appendChild(empty)
    return
  }

  for (const evt of state.events) {
    const role = evt.actor?.role || 'system'
    const payload = evt.payload
    const lane = payload?.lane || (role === 'agent' ? 'frontdesk' : role)

    if (payload.kind === 'milestone') {
      const pill = document.createElement('div')
      pill.className = 'milestone-pill'
      const pct = typeof payload.progress === 'number' ? ` (${payload.progress}%)` : ''
      const summary = payload.summary ? ` · ${payload.summary}` : ''
      pill.textContent = `${payload.label}${pct}${summary}`
      timeline.appendChild(pill)
      continue
    }

    if (payload.kind === 'card_response') {
      const pill = document.createElement('div')
      pill.className = 'card-response-pill'
      const zeroCost = isZeroCostContainer(state.definition)
      const actionLabels = {
        approve:
          zeroCost || !(typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0)
            ? '已确认方案并开始'
            : '已确认方案并完成下单',
        request_revision: '已申请调整方案',
        reject: '已取消本次委托',
        submit: '已提交补充信息',
        accept: '已确认验收成稿',
        request_changes: '已提交修改意见',
        commit_vault: '已存入企业资料库',
        dismiss: '已跳过资料库保存',
      }
      const parts = [actionLabels[payload.action] || `已完成操作 (${payload.action})`]
      if (payload.comment) parts.push(`说明：${payload.comment}`)
      if (typeof payload.chargedCredits === 'number' && payload.chargedCredits > 0) {
        parts.push(`托管 ${formatYuanShort(payload.chargedCredits)}`)
      }
      pill.textContent = parts.join(' · ')
      timeline.appendChild(pill)
      continue
    }

    const row = document.createElement('div')
    row.className = `event-row role-${role} lane-${lane}`

    const senderRow = document.createElement('div')
    senderRow.className = 'event-sender-row'
    const senderName = document.createElement('span')
    senderName.className = 'event-sender-name'
    if (role === 'customer') {
      senderName.textContent = '我'
    } else if (role === 'agent') {
      senderName.textContent = lane === 'worker' ? '后台工作室' : '专属顾问'
    } else {
      senderName.textContent = '工作室通知'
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

      if (!suppressTextBubble || fileAtts.length > 0) {
        const bubble = document.createElement('div')
        bubble.className = 'msg-bubble'
        if (!suppressTextBubble && payload.body) {
          renderFormattedText(bubble, payload.body)
        }
        if (fileAtts.length > 0 && state.activeProjectId) {
          const attWrap = document.createElement('div')
          attWrap.className = 'msg-attachments'
          for (const att of fileAtts) {
            const a = document.createElement('a')
            a.className = 'msg-file-link'
            a.href = api.buildFileDownloadUrl(state.activeProjectId, att.fileId)
            a.target = '_blank'
            a.rel = 'noopener'
            a.textContent = `📎 ${att.filename} (${formatBytes(att.bytes)})`
            attWrap.appendChild(a)
          }
          bubble.appendChild(attWrap)
        }
        row.appendChild(bubble)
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
    } else if (payload.kind === 'card') {
      const isResponded = payload.status !== 'open' || respondedCardIds.has(payload.cardId)
      row.appendChild(
        renderInteractiveCard({
          cardId: payload.cardId,
          card: payload.card,
          isResponded,
          project: state.activeProject,
          definition: state.definition,
          events: state.events,
          credits: state.credits,
          onRespondCard: handleRespondCard,
          onDevSimulatedCheckout: handleDevSimulatedCheckout,
          onEpayPayForCard: handleEpayPayForCard,
          onOpenCredits: openCreditsModal,
          onUploadFile: api.uploadProjectFile,
        }),
      )
    }

    timeline.appendChild(row)
  }

  const scrollBox = el('timeline-scroll')
  if (scrollBox) {
    scrollBox.scrollTop = scrollBox.scrollHeight
  }
}

// ---- Actions: Chat, Voice, Cards, Payment, Quick Upload --------------------------------------------------

async function handleSendTextMessage(rawText) {
  const body = String(rawText || '').trim()
  if (!body && state.composerPendingFiles.length === 0) return
  if (sendingMessage) return

  sendingMessage = true
  const sendBtn = el('btn-chat-send')
  if (sendBtn) sendBtn.disabled = true
  refreshFrontdeskIndicator()

  try {
    const { project, isNewlyCreated } = await createOrGetConsultProject(
      body || state.composerPendingFiles[0]?.name,
    )

    const attachments = []
    const pending = [...state.composerPendingFiles]
    for (let i = 0; i < pending.length; i += 1) {
      const f = pending[i]
      if (pending.length > 1 || f.size >= 1024 * 1024) {
        showToast(`正在上传文件 (${i + 1}/${pending.length})：${f.name}…`, 'info', 20_000)
      }
      const up = await api.uploadProjectFile(project.id, f, null)
      attachments.push({
        fileId: up.file.id,
        filename: up.file.filename,
        mimeType: up.file.mimeType,
        bytes: up.file.bytes,
        kind: 'file',
      })
    }

    const finalBody = body || `已上传 ${attachments.length} 个材料文件。`
    if (el('chat-input')) {
      el('chat-input').value = ''
      el('chat-input').style.height = 'auto'
    }
    state.composerPendingFiles = []
    renderComposerAttachments()

    const res = await api.postProjectMessage(project.id, {
      body: finalBody,
      format: 'plain',
      attachments,
    })

    if (isNewlyCreated) {
      await openProject(project.id)
      await refreshSessionData()
    } else {
      state.awaitingFrontdesk = true
      if (res.event && !state.events.some((ev) => ev.seq === res.event.seq)) {
        state.events.push(res.event)
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = Math.max(state.lastSeq, res.event.seq)
        renderTimeline()
      }
      await refreshActiveProjectMeta()
    }
    if (attachments.length > 0) {
      showToast(`已上传 ${attachments.length} 个文件`)
    }
  } catch (err) {
    showToast(err.message, 'warn')
  } finally {
    sendingMessage = false
    if (sendBtn) sendBtn.disabled = Boolean(state.activeProject?.purgedAt)
    refreshFrontdeskIndicator()
  }
}

async function handleSendVoice({ blob, mimeType, durationMs }) {
  if (sendingMessage) return
  sendingMessage = true
  refreshFrontdeskIndicator()

  try {
    const sec = Math.max(1, Math.round(durationMs / 1000))
    const { project, isNewlyCreated } = await createOrGetConsultProject('语音咨询需求')
    const up = await api.uploadVoiceBlob(project.id, blob, mimeType)

    const res = await api.postProjectMessage(project.id, {
      body: `[语音消息 ${sec}"]`,
      format: 'plain',
      attachments: [
        {
          fileId: up.file.id,
          filename: up.file.filename,
          mimeType: up.file.mimeType,
          bytes: up.file.bytes,
          kind: 'voice',
          durationMs,
        },
      ],
    })

    if (isNewlyCreated) {
      await openProject(project.id)
      await refreshSessionData()
    } else {
      state.awaitingFrontdesk = true
      if (res.event && !state.events.some((ev) => ev.seq === res.event.seq)) {
        state.events.push(res.event)
        state.events.sort((a, b) => a.seq - b.seq)
        state.lastSeq = Math.max(state.lastSeq, res.event.seq)
        renderTimeline()
      }
      await refreshActiveProjectMeta()
    }
  } catch (err) {
    showToast(err.message || '语音发送失败，请重试', 'warn')
  } finally {
    sendingMessage = false
    refreshFrontdeskIndicator()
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
      showBanner('✨ 模拟付款成功！文件上传通道已解锁，您可以上传招标资料了。', 'ok')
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

async function handlePurgeActiveProject() {
  if (!state.activeProjectId) return
  const zeroCost = isZeroCostContainer(state.definition)
  const confirmMsg = zeroCost
    ? '确认删除此项目并清理云端文件？'
    : '确认销毁此项目并清理云端文件？未结算托管金额将自动退回账户。'
  if (!window.confirm(confirmMsg)) {
    return
  }
  try {
    await api.purgeProject(state.activeProjectId)
    closeAllDrawers()
    await openProject(state.activeProjectId)
    await refreshSessionData()
    showToast('项目与云端文件已安全清理')
  } catch (err) {
    showToast(err.message, 'warn')
  }
}

// ---- Credits Modal & Returning Epay Order Check ----------------------------------------------------------

function renderCreditsModal() {
  renderCreditsModalContent({
    credits: state.credits,
    definition: state.definition,
    balanceCardsEl: el('credits-balance-cards'),
    feeScheduleEl: el('credits-fee-schedule'),
    epaySectionEl: el('credits-epay-section'),
    devTopupSectionEl: el('credits-dev-topup-section'),
    ledgerListEl: el('credits-ledger-list'),
  })
}

function openCreditsModal() {
  el('credits-modal')?.classList.remove('hidden')
  if (state.credits) renderCreditsModal()
  void refreshCreditsAndSync().then(renderCreditsModal)
}

async function checkReturningTopupOrder() {
  if (!state.me?.authenticated) return
  const params = new URLSearchParams(window.location.search)
  const orderId = params.get('topupOrder')?.trim()
  if (!orderId) return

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
  el('btn-projects-drawer')?.addEventListener('click', () => {
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-projects')
  })
  el('btn-close-projects')?.addEventListener('click', closeAllDrawers)

  el('btn-studio-drawer')?.addEventListener('click', openStudioProgressDrawer)
  el('btn-close-studio')?.addEventListener('click', closeAllDrawers)

  el('btn-account-drawer')?.addEventListener('click', () => {
    refreshAccountAndProjectDrawers()
    openDrawer('drawer-account')
  })
  el('btn-close-account')?.addEventListener('click', closeAllDrawers)
  el('drawer-backdrop')?.addEventListener('click', closeAllDrawers)

  el('btn-quick-upload')?.addEventListener('click', openQuickUploadView)
  el('btn-welcome-quick-upload')?.addEventListener('click', openQuickUploadView)
  el('btn-quick-back')?.addEventListener('click', () => {
    if (state.activeProjectId && state.activeProject) {
      setViewMode('workroom')
    } else if (state.projects.length > 0 && !state.activeProjectId) {
      void openProject(state.projects[0].id)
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

  // Starter chips
  document.querySelectorAll('[data-starter-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const prompt = btn.getAttribute('data-starter-prompt')
      if (prompt) void handleSendTextMessage(prompt)
    })
  })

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

  // Mobile Safari / WeChat resume sync: catch up any events/status missed while tab was backgrounded
  const syncOnForeground = () => {
    if (document.hidden) return
    if (state.viewMode === 'workroom' && state.activeProjectId) {
      if (state.closeSse?.isClosed?.()) {
        void openProject(state.activeProjectId)
      } else {
        void refreshActiveProjectMeta({ syncEvents: true })
      }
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

  // Credits modal listeners
  el('btn-credits-close')?.addEventListener('click', () => {
    el('credits-modal')?.classList.add('hidden')
  })

  el('epay-topup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('epay-error')
    const btn = el('btn-epay-submit')
    errEl?.classList.add('hidden')
    btn.disabled = true
    try {
      const amountYuan = Number(el('epay-amount-yuan')?.value)
      const paymentType = el('epay-payment-type')?.value || 'wxpay'
      const res = await api.createTopUpOrder({ amountYuan, paymentType })
      if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
        throw new Error('支付网关返回了无效的跳转地址')
      }
      window.location.assign(res.checkoutUrl)
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
      btn.disabled = false
    }
  })

  el('dev-topup-form')?.addEventListener('submit', async (e) => {
    e.preventDefault()
    const errEl = el('dev-topup-error')
    const btn = el('btn-dev-topup')
    errEl?.classList.add('hidden')
    btn.disabled = true
    try {
      const amountCredits = Number(el('dev-topup-amount')?.value)
      await api.devSelfTopUp({ amountCredits })
      await refreshCreditsAndSync()
      renderCreditsModal()
      await refreshActiveProjectMeta({ syncEvents: true })
      showToast('积分充值成功')
    } catch (err) {
      if (errEl) {
        errEl.textContent = err.message
        errEl.classList.remove('hidden')
      }
    } finally {
      btn.disabled = false
    }
  })
}

async function init() {
  bindListeners()

  // Default mobile / touch viewports to WeChat hold-to-talk mode for effortless mobile voice use
  const preferVoice =
    window.innerWidth <= 768 ||
    (typeof window.matchMedia === 'function' && window.matchMedia('(pointer: coarse)').matches)
  setComposerMode(preferVoice ? 'voice' : 'text')

  const defRes = await api.getDefinition()
  state.definition = defRes.container
  applyBranding(state.definition)

  await refreshSessionData()

  if (!state.me?.authenticated && state.me?.authMode === 'oidc') {
    if (api.isSafeRedirectUrl(state.me.oidcLoginUrl)) {
      el('oidc-login-link')?.setAttribute('href', state.me.oidcLoginUrl)
    }
    setViewMode('oidc-gate')
  } else if (state.me?.authenticated && state.projects.length > 0) {
    const remembered = loadRememberedProjectId()
    const target =
      (remembered && state.projects.find((p) => p.id === remembered)) || state.projects[0]
    await openProject(target.id)
  } else {
    startFreshConsultationView()
  }

  await checkReturningTopupOrder()
}

init().catch((err) => {
  const main = document.querySelector('.studio-main')
  if (main) {
    main.textContent = `服务工作室初始化失败：${err.message}`
  }
})
