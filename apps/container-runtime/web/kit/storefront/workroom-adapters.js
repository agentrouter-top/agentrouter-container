// Returning-user storefront resume bar, welcome panel, workroom chrome, and drawer DOM adapters.

import { buildDropzoneElement } from './dropzone.js'
import { selectReturningUserState } from './selectors.js'
import {
  applyTextReplacements,
  createEl,
  defaultIsProjectClosed,
  formatCompactCount,
  formatTemplate,
  getFileExtension,
  setNodeText,
  truncateProjectTitle,
} from './utils.js'

export function updateReturningUserViewDom({
  doc,
  state,
  formatters,
  callbacks,
  resumeListeners,
  listenOn,
  clearBucket,
  ensureLayer1StarterControls,
  me = null,
  projects = [],
  rememberedProjectId = null,
  definition = null,
}) {
  const isClosedFn = formatters.isProjectClosed || defaultIsProjectClosed
  const info = selectReturningUserState({
    me,
    projects,
    rememberedProjectId,
    maxRecent: 4,
    isClosed: isClosedFn,
  })
  state.lastReturningInfo = info
  state.latestResumeProjectId = info.latestProject?.id || null
  if (!doc) return info

  const cta = state.currentManifest.ctaActions
  const navEl = doc.querySelector('.sf-nav')
  const navWorkroomBtn = doc.querySelector('#btn-nav-workroom')
  const navNewBtn = doc.querySelector('#btn-nav-new-project')
  const heroPrimaryBtn = doc.querySelector('#btn-hero-start')
  const heroNewBtn = doc.querySelector('#btn-hero-new-project')
  const heroCasesBtn = doc.querySelector('#btn-hero-cases')
  const resumeSection = doc.querySelector('#sf-resume-section')
  const resumeGrid = doc.querySelector('#sf-resume-grid')

  navEl?.classList?.toggle('has-returning-user', info.isReturningUser)

  if (navWorkroomBtn) {
    navWorkroomBtn.textContent = info.isReturningUser
      ? cta.navWorkroomReturning
      : cta.navWorkroomNew
    navWorkroomBtn.classList?.toggle('is-returning-primary', info.isReturningUser)
  }
  // Keep topbar clean: hero already displays primary Resume CTA + secondary New Project CTA
  if (navNewBtn) {
    navNewBtn.classList?.add('hidden')
  }
  const resumeNewBtn = doc.querySelector('#btn-resume-new-project')
  const resumeWorkspaceBtn = doc.querySelector('#btn-resume-workspace')
  if (resumeNewBtn) resumeNewBtn.classList?.add('hidden')
  if (resumeWorkspaceBtn) resumeWorkspaceBtn.classList?.add('hidden')

  if (heroPrimaryBtn) {
    if (info.isReturningUser && info.latestProject) {
      const shortTitle = truncateProjectTitle(
        info.latestProject.title,
        16,
        cta.resumeFallbackTitle,
      )
      heroPrimaryBtn.textContent = `${cta.heroResumePrefix}${shortTitle}`
      heroPrimaryBtn.title = `${cta.heroResumePrefix}${info.latestProject.title}`
      if (heroPrimaryBtn.dataset) {
        heroPrimaryBtn.dataset.entryMode = 'resume'
        heroPrimaryBtn.dataset.resumeProjectId = info.latestProject.id
      }
    } else {
      heroPrimaryBtn.textContent = cta.heroStart
      heroPrimaryBtn.title = ''
      if (heroPrimaryBtn.dataset) {
        heroPrimaryBtn.dataset.entryMode = 'new'
        delete heroPrimaryBtn.dataset.resumeProjectId
      }
    }
  }

  if (heroNewBtn) heroNewBtn.classList?.toggle('hidden', !info.isReturningUser)
  if (heroCasesBtn) heroCasesBtn.classList?.toggle('hidden', info.isReturningUser)

  if (resumeSection && resumeGrid) {
    clearBucket(resumeListeners)
    if (!info.isReturningUser) {
      resumeSection.classList?.add('hidden')
      resumeGrid.replaceChildren()
    } else {
      resumeSection.classList?.remove('hidden')
      resumeGrid.replaceChildren()
      info.recentProjects.forEach((proj, idx) => {
        const card = createEl(doc, 'button', `sf-resume-card${idx === 0 ? ' is-latest' : ''}`)
        card.type = 'button'
        card.setAttribute('role', 'listitem')
        if (card.dataset) card.dataset.projectId = proj.id
        card.title = `${cta.resumeCardTitlePrefix}${proj.title}`

        const top = createEl(doc, 'div', 'sf-resume-card-top')
        const badges = createEl(doc, 'div', 'sf-resume-card-badges')
        if (idx === 0) {
          badges.append(createEl(doc, 'span', 'sf-resume-pill is-recent', cta.resumeCardLatestBadge))
        }
        const stageLabel =
          formatters.deriveStageLabel?.(definition || state.currentDefinition, proj) ||
          formatters.deriveStatusLabel?.(proj) ||
          String(proj.status || '')
        if (stageLabel) {
          badges.append(
            createEl(
              doc,
              'span',
              `sf-resume-pill${isClosedFn(proj) ? ' is-done' : ''}`,
              stageLabel,
            ),
          )
        }
        const verTag = proj.latestVersion || proj.intakeData?.starterTemplateVersion || null
        if (verTag) {
          badges.append(createEl(doc, 'span', 'sf-resume-ver mono', verTag))
        }
        top.append(badges)

        const titleEl = createEl(doc, 'h3', 'sf-resume-card-title', proj.title)
        const foot = createEl(doc, 'div', 'sf-resume-card-foot')
        const timeText = formatters.formatTime
          ? formatters.formatTime(proj.updatedAt || proj.createdAt)
          : String(proj.updatedAt || proj.createdAt || '')
        foot.append(
          createEl(doc, 'span', 'sf-resume-card-time', timeText),
          createEl(doc, 'span', 'sf-resume-card-cta', cta.resumeCardCta),
        )

        card.append(top, titleEl, foot)
        listenOn(resumeListeners, card, 'click', () => {
          if (typeof callbacks.onResumeProject === 'function') {
            callbacks.onResumeProject(proj.id)
          } else {
            callbacks.onEnterWorkroom?.()
          }
        })
        resumeGrid.append(card)
      })
    }
  }

  ensureLayer1StarterControls(info)
  return info
}

export function renderWelcomeViewDom({ doc, state, listen, listeners, callbacks, triggerStarterLoad }) {
  const wp = state.currentManifest.entryModes.welcomePanel
  if (!state.active || !doc || !wp) return false

  const gallery = doc.querySelector('#view-welcome .welcome-template-gallery')
  const emptyQueueEl = doc.getElementById?.('welcome-empty-queue')
  const filtersEl = doc.getElementById?.('wtg-filters')
  const gridEl = doc.getElementById?.('wtg-grid')
  if (!gallery) return false

  gallery.classList?.remove('hidden')
  emptyQueueEl?.classList?.add('hidden')
  if (filtersEl) {
    filtersEl.classList?.add('hidden')
    filtersEl.replaceChildren()
  }
  if (gridEl) {
    gridEl.classList?.add('hidden')
    gridEl.replaceChildren()
  }

  setNodeText(gallery, '.wtg-kicker span:last-child', wp.kicker)
  setNodeText(gallery, '.wtg-heading', wp.heading)
  const subtitle = doc.getElementById?.('welcome-copy')
  if (subtitle && wp.subtitle) subtitle.textContent = wp.subtitle

  let panel = doc.getElementById?.(wp.id)
  if (!panel) {
    panel = createEl(doc, 'div', wp.className)
    panel.id = wp.id

    if (wp.starterCard) {
      const sc = wp.starterCard
      const starterCard = createEl(doc, 'div', sc.className)
      starterCard.append(
        createEl(doc, 'span', sc.kickerClassName, sc.kicker),
        createEl(doc, 'h3', sc.titleClassName, sc.title),
        createEl(doc, 'p', sc.descClassName, sc.description),
      )
      const starterActions = createEl(doc, 'div', sc.actionsClassName)
      const starterBtn = createEl(doc, 'button', sc.buttonClassName, sc.buttonLabel)
      starterBtn.type = 'button'
      starterBtn.id = sc.buttonId
      listen(starterBtn, 'click', () => void triggerStarterLoad())
      starterActions.appendChild(starterBtn)
      starterCard.appendChild(starterActions)
      panel.append(starterCard)
    }

    if (wp.dropzone) {
      panel.append(
        buildDropzoneElement(doc, wp.dropzone, {
          listen,
          listeners,
          callbacks,
          getManifest: () => state.currentManifest,
        }),
      )
    }

    if (gridEl && gridEl.parentNode === gallery && typeof gridEl.after === 'function') {
      gridEl.after(panel)
    } else {
      gallery.appendChild(panel)
    }
  }

  const blankBtn = doc.getElementById?.('btn-welcome-blank')
  if (blankBtn && wp.blankButtonLabel) {
    blankBtn.textContent = wp.blankButtonLabel
  }
  return true
}

export function adaptWorkroomChromeDom({ doc, state, project, studioStatus }) {
  const wc = state.currentManifest.entryModes.workroomChrome
  if (!state.active || !doc || !wc) return

  if (Array.isArray(wc.stageTextReplacements) && wc.stageTextReplacements.length > 0) {
    const phaseEl = doc.getElementById?.('workroom-phase-text')
    if (phaseEl && phaseEl.textContent) {
      phaseEl.textContent = applyTextReplacements(phaseEl.textContent, wc.stageTextReplacements)
    }
    const stripTitle = doc.querySelector('#studio-status-strip .studio-strip-title')
    if (stripTitle && stripTitle.textContent) {
      stripTitle.textContent = applyTextReplacements(stripTitle.textContent, wc.stageTextReplacements)
    }
  }

  if (wc.runningDrawerButtonLabel) {
    const stripBtn = doc.getElementById?.('btn-open-studio-drawer')
    if (stripBtn && project && studioStatus?.state === 'running') {
      stripBtn.textContent = wc.runningDrawerButtonLabel
    }
  }

  if (wc.blockedQuota) {
    const quotaBanner = doc.getElementById?.('quota-banner')
    if (quotaBanner && quotaBanner.dataset?.state === 'blocked') {
      const qText = quotaBanner.querySelector('.quota-banner-text')
      if (qText && qText.textContent?.includes(wc.blockedQuota.matchSubstring)) {
        const titleEl = qText.querySelector('.quota-banner-title')
        const titleCopy = titleEl ? titleEl.textContent : wc.blockedQuota.defaultTitle
        const newTitle = createEl(doc, 'span', 'quota-banner-title', titleCopy)
        qText.replaceChildren(newTitle, doc.createTextNode(wc.blockedQuota.message))
      }
    }
  }
}

export function adaptDrawerDomImpl({ doc, state, project, studioStatus, usageSummary }) {
  const dr = state.currentManifest.entryModes.drawer
  if (!state.active || !doc || !dr) return

  const drawerBody = doc.getElementById?.('studio-drawer-body')
  if (drawerBody) {
    if (dr.folderLabels && typeof dr.folderLabels === 'object') {
      for (const [folderId, label] of Object.entries(dr.folderLabels)) {
        const lblEl = drawerBody.querySelector(
          `.drawer-folder-group[data-folder-id="${folderId}"] .drawer-folder-label`,
        )
        if (lblEl) lblEl.textContent = String(label)
      }
    }

    if (Array.isArray(dr.fileBadgeOverrides) || dr.defaultVersionTag) {
      drawerBody.querySelectorAll('.drawer-finder-row').forEach((row) => {
        const fname = row.querySelector('.drawer-finder-name')?.textContent?.trim().toLowerCase() || ''
        const ext = getFileExtension(fname)
        const badge = row.querySelector('.space-file-type-tag')
        if (badge && Array.isArray(dr.fileBadgeOverrides)) {
          for (const rule of dr.fileBadgeOverrides) {
            if (
              badge.textContent === rule.fromBadge &&
              Array.isArray(rule.extensions) &&
              rule.extensions.includes(ext)
            ) {
              badge.textContent = rule.toBadge
              break
            }
          }
        }
        if (dr.defaultVersionTag) {
          const nameLine = row.querySelector('.drawer-finder-name-line')
          if (
            nameLine &&
            !nameLine.querySelector('.space-explorer-file-tag') &&
            !row.classList?.contains('is-uploading')
          ) {
            nameLine.appendChild(createEl(doc, 'span', 'space-explorer-file-tag', dr.defaultVersionTag))
          }
        }
      })
    }

    if (dr.hideStageDetailsWhenIdle) {
      const stageDetails = drawerBody.querySelector('.drawer-stage-details')
      if (stageDetails) {
        const isRunning = studioStatus?.state === 'running'
        const isDone = project?.status === 'completed'
        stageDetails.classList?.toggle('hidden', !isRunning && !isDone)
      }
    }
  }

  if (dr.quotaTerms) {
    const qt = dr.quotaTerms
    const quotaSection = doc.getElementById?.('studio-quota-section')
    if (quotaSection) {
      const meterTitle = quotaSection.querySelector('.quota-meter-title')
      if (meterTitle && meterTitle.textContent) {
        if (qt.projectTitleFrom && meterTitle.textContent === qt.projectTitleFrom) {
          meterTitle.textContent = qt.projectTitleTo
        } else if (qt.termFrom && meterTitle.textContent.includes(qt.termFrom)) {
          meterTitle.textContent = meterTitle.textContent.split(qt.termFrom).join(qt.termTo)
        }
      }
      const meterVal = quotaSection.querySelector('.quota-meter-value')
      if (meterVal && meterVal.textContent && qt.termFrom) {
        const cleaned = meterVal.textContent.replace(new RegExp(`\\s*${qt.termFrom}`, 'g'), ` ${qt.termTo}`)
        meterVal.textContent =
          qt.valuePrefix && !cleaned.startsWith(qt.valuePrefix)
            ? `${qt.valuePrefix} ${cleaned}`
            : cleaned
      }
      const meterCaption = quotaSection.querySelector('.quota-meter-caption')
      if (meterCaption && meterCaption.textContent) {
        const inc = Number(usageSummary?.effectiveIncludedTokens || usageSummary?.includedTokens || 0)
        if (qt.abundantFrom && meterCaption.textContent.includes(qt.abundantFrom) && inc > 0 && qt.remainingTemplate) {
          const used = Number(usageSummary?.billableTokens || 0)
          const rem = Math.max(0, inc - used)
          meterCaption.textContent = formatTemplate(qt.remainingTemplate, {
            remaining: formatCompactCount(rem),
          })
        } else {
          let nextText = meterCaption.textContent
          if (qt.abundantFrom && qt.abundantTo) {
            nextText = nextText.split(qt.abundantFrom).join(qt.abundantTo)
          }
          if (qt.termFrom && qt.termTo) {
            nextText = nextText.split(qt.termFrom).join(qt.termTo)
          }
          meterCaption.textContent = nextText
        }
      }
    }
  }
}
