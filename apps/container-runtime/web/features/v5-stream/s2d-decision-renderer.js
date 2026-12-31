// S2-D Decision Strip, Deliverable Bundle, Q&A Stepper & IGA Comparison Renderer

import { createEl } from './dom-svg.js'
import {
  downloadLatestDeliverablesBundle,
  isArchivedOrSupersededDeliverablePath,
  isLatestDeliverableBundleEvent,
} from '../v5-shell/latest-bundle-helper.js'
import {
  createInitialIgaState,
  renderIgaComparisonCard,
  resolveIgaConfirmedLabel,
} from './iga-comparison-card.js'
import { clearQaDraft, loadQaDraft, saveQaDraft } from './qa-draft-store.js'
import {
  createInitialQaState,
  renderQaStepperElement,
  resolveQaConfirmedLabel,
} from './qa-stepper.js'
import { CIRCLED_NUMS, resolveConfirmedDecisionLabel } from './s2d-decision-specs.js'

export function createDecisionRenderer({
  doc,
  win,
  fetchImpl,
  storageOverride,
  onShowToast,
  onRespondCard,
  onQuickOptionSelect,
  sanitizeAgentText,
  getProjectId,
  onLocalMutation,
  onQaDraftMutation,
}) {
  const decisionNodesByKey = new Map() // decKey -> HTMLElement
  const qaStateByCardId = new Map() // cardId -> { currentIdx, layoutMode, answers, submitting, errorText }
  const igaStateByKey = new Map() // decKey -> IGA comparison card state
  const confirmSelectedByKey = new Map() // decKey -> selected item.id (confirmBeforeSubmit strips)
  const seenOpenCardIds = new Set() // cardId already revealed in viewport
  const localRespondedCards = new Map() // cardId -> chosenLabel
  const localSelectedQuickOpts = new Map() // decKey -> chosenLabel
  const pendingCardSubmissions = new Set() // cardId currently in-flight

  function renderIgaElement(seg, { isResponded, confirmedLabel }) {
    const spec = seg.spec
    const key = seg.key
    let igaState = igaStateByKey.get(key)
    if (!igaState) {
      igaState = createInitialIgaState(spec)
      igaStateByKey.set(key, igaState)
    }
    const existing = decisionNodesByKey.get(key) || null
    const submitLockKey = spec.cardId || key
    const rerenderSelf = () => {
      const localChosen =
        spec.source === 'card' && spec.cardId
          ? localRespondedCards.get(spec.cardId) || ''
          : localSelectedQuickOpts.get(key) || ''
      const nowResponded = Boolean(
        isResponded || igaState.settled || localChosen || spec.status !== 'open',
      )
      const nowLabel = nowResponded ? localChosen || igaState.settledLabel || confirmedLabel : ''
      renderIgaComparisonCard({
        doc,
        existingEl: decisionNodesByKey.get(key) || existing,
        spec,
        cardState: igaState,
        isResponded: nowResponded,
        confirmedLabel: nowLabel,
        onSubmitSelection: handleIgaSubmit,
        onRerender: rerenderSelf,
      })
    }
    const handleIgaSubmit = (selection) => {
      if (pendingCardSubmissions.has(submitLockKey)) return Promise.resolve()
      pendingCardSubmissions.add(submitLockKey)
      const runPromise =
        spec.source === 'card' && spec.cardId
          ? Promise.resolve(onRespondCard?.(spec.cardId, selection.cardPayload))
          : Promise.resolve(onQuickOptionSelect?.(selection.messageText))
      return runPromise
        .then(() => {
          if (spec.source === 'card' && spec.cardId) {
            localRespondedCards.set(spec.cardId, selection.confirmedLabel)
          } else {
            localSelectedQuickOpts.set(key, selection.confirmedLabel)
          }
          igaState.settled = true
          igaState.settledLabel = selection.confirmedLabel
          onLocalMutation?.()
        })
        .finally(() => {
          pendingCardSubmissions.delete(submitLockKey)
        })
    }
    const igaEl = renderIgaComparisonCard({
      doc,
      existingEl: existing,
      spec,
      cardState: igaState,
      isResponded: Boolean(isResponded || igaState.settled),
      confirmedLabel: confirmedLabel || igaState.settledLabel || '',
      onSubmitSelection: handleIgaSubmit,
      onRerender: rerenderSelf,
    })
    decisionNodesByKey.set(key, igaEl)
    return igaEl
  }

  function renderQaElement(seg, { isResponded, confirmedLabel }) {
    const spec = seg.spec
    const key = seg.key
    const projectId = getProjectId?.() || null
    if (isResponded) {
      clearQaDraft(projectId, spec.cardId, storageOverride)
    }
    let stepState = qaStateByCardId.get(spec.cardId)
    if (!stepState) {
      const savedDraft = isResponded ? null : loadQaDraft(projectId, spec.cardId, storageOverride)
      stepState = createInitialQaState(spec, savedDraft)
      qaStateByCardId.set(spec.cardId, stepState)
    }
    const existing = decisionNodesByKey.get(key) || null
    const handleDraftChange = (nextState) => {
      saveQaDraft(getProjectId?.() || projectId, spec.cardId, nextState, storageOverride)
      onQaDraftMutation?.({ projectId: getProjectId?.() || projectId, cardId: spec.cardId })
    }
    const rerenderSelf = () => {
      const localChosen = localRespondedCards.get(spec.cardId) || ''
      const nowResponded = Boolean(isResponded || localChosen || spec.status !== 'open')
      const nowLabel = nowResponded ? localChosen || confirmedLabel : ''
      renderQaStepperElement({
        doc,
        existingEl: decisionNodesByKey.get(key) || existing,
        spec,
        stepState,
        isResponded: nowResponded,
        confirmedLabel: nowLabel,
        onSubmitPayload: handleQaSubmit,
        onRerender: rerenderSelf,
        onDraftChange: handleDraftChange,
      })
    }
    const handleQaSubmit = (cardId, payload, nextConfirmed) => {
      if (pendingCardSubmissions.has(cardId)) return Promise.resolve()
      pendingCardSubmissions.add(cardId)
      return Promise.resolve(onRespondCard?.(cardId, payload))
        .then(() => {
          clearQaDraft(getProjectId?.() || projectId, cardId, storageOverride)
          onQaDraftMutation?.({ projectId: getProjectId?.() || projectId, cardId })
          localRespondedCards.set(cardId, nextConfirmed)
          stepState.submitting = false
          onLocalMutation?.()
          renderQaStepperElement({
            doc,
            existingEl: decisionNodesByKey.get(key),
            spec,
            stepState,
            isResponded: true,
            confirmedLabel: nextConfirmed,
            onSubmitPayload: handleQaSubmit,
            onRerender: rerenderSelf,
            onDraftChange: handleDraftChange,
          })
        })
        .finally(() => {
          pendingCardSubmissions.delete(cardId)
        })
    }
    const qaEl = renderQaStepperElement({
      doc,
      existingEl: existing,
      spec,
      stepState,
      isResponded,
      confirmedLabel,
      onSubmitPayload: handleQaSubmit,
      onRerender: rerenderSelf,
      onDraftChange: handleDraftChange,
    })
    decisionNodesByKey.set(key, qaEl)
    return qaEl
  }

  function renderDecisionElement(seg, { isResponded, confirmedLabel, isLatestBundle = true }) {
    const spec = seg.spec
    const key = seg.key
    if (spec.kind === 'design_comparison') {
      return renderIgaElement(seg, { isResponded, confirmedLabel })
    }
    if (spec.kind === 'qa_stepper') {
      return renderQaElement(seg, { isResponded, confirmedLabel })
    }

    const currentProjectId = getProjectId?.() || null
    const isDeliverableBundle = spec.cardType === 'deliverable_bundle'
    const isConfirmChoice = Boolean(spec.confirmBeforeSubmit)
    const selectedConfirmId = isConfirmChoice ? confirmSelectedByKey.get(key) || '' : ''
    const bundleFilesCount = Array.isArray(spec.bundleFiles) ? spec.bundleFiles.length : 0
    const desiredState = isResponded ? 'confirmed' : 'open'
    const headerLabel =
      spec.semanticHeader &&
      spec.semanticHeader !== spec.title &&
      !spec.title.includes(spec.semanticHeader)
        ? `${spec.semanticHeader} · ${spec.title}`
        : spec.title
    const stateSig = `${desiredState}:${confirmedLabel || ''}:${spec.items.length}:${headerLabel}:${isDeliverableBundle ? (isLatestBundle ? 'latest' : 'old') : ''}:${bundleFilesCount}:${currentProjectId || ''}:${isConfirmChoice ? `confirm:${selectedConfirmId}` : 'instant'}`
    const existing = decisionNodesByKey.get(key)
    if (existing && existing.dataset.decisionSig === stateSig) {
      return existing
    }

    const wrap = existing || createEl(doc, 'div', '')
    wrap.dataset.decisionSig = stateSig
    wrap.dataset.decisionState = desiredState
    if (spec.cardId) wrap.dataset.cardId = spec.cardId
    if (isDeliverableBundle) {
      wrap.dataset.latestBundle = isLatestBundle ? 'true' : 'false'
    }

    if (isResponded) {
      wrap.className = 'v5-decision-confirmed'
      const mark = createEl(doc, 'span', 'v5-dec-ok-mark', '✓')
      mark.setAttribute('aria-hidden', 'true')
      const txt = createEl(doc, 'span', 'v5-dec-ok-txt', `已确认：${confirmedLabel}`)
      wrap.replaceChildren(mark, txt)
      decisionNodesByKey.set(key, wrap)
      return wrap
    }

    wrap.className = `v5-decision-strip${isDeliverableBundle ? (isLatestBundle ? ' is-latest-deliverable-bundle' : ' is-superseded-deliverable-bundle') : ''}${isConfirmChoice ? ' is-confirm-mode' : ''}`
    wrap.dataset.choiceSemantics = isConfirmChoice ? 'confirm' : 'instant'
    const eyebrow = createEl(doc, 'div', 'v5-dec-eyebrow')
    const titleGroup = createEl(doc, 'span', 'v5-dec-title-grp')
    titleGroup.appendChild(createEl(doc, 'span', 'v5-dec-title', headerLabel))
    if (isDeliverableBundle) {
      if (isLatestBundle) {
        const latestPill = createEl(doc, 'span', 'v5-deliv-latest-pill', '最新定稿')
        latestPill.dataset.latestOfficial = 'true'
        titleGroup.appendChild(latestPill)
      } else {
        titleGroup.appendChild(createEl(doc, 'span', 'v5-deliv-superseded-pill', '历史版本 · 已有更新定稿'))
      }
    }
    eyebrow.append(titleGroup, createEl(doc, 'span', 'v5-dec-hint', spec.hint))

    const kids = [eyebrow]
    if (spec.desc) {
      kids.push(createEl(doc, 'div', 'v5-dec-desc', spec.desc))
    }

    if (isDeliverableBundle && (bundleFilesCount > 0 || currentProjectId)) {
      const delivBox = createEl(doc, 'div', 'v5-deliv-bundle-box')
      if (bundleFilesCount > 0) {
        const fileListEl = createEl(doc, 'div', 'v5-deliv-bundle-files')
        for (const f of spec.bundleFiles.slice(0, 6)) {
          if (!f || !f.filename) continue
          const isOldFile = isArchivedOrSupersededDeliverablePath(f.path || '', f.filename)
          const row = createEl(doc, 'div', `v5-deliv-bundle-file${isOldFile ? ' is-superseded-history' : ''}`)
          row.appendChild(createEl(doc, 'span', 'v5-deliv-bundle-fname', sanitizeAgentText(f.filename) || f.filename))
          if (isLatestBundle && !isOldFile) {
            row.appendChild(createEl(doc, 'span', 'v5-deliv-latest-pill is-compact', '最新定稿'))
          }
          fileListEl.appendChild(row)
        }
        delivBox.appendChild(fileListEl)
      }
      if (isLatestBundle && currentProjectId) {
        const packRow = createEl(doc, 'div', 'v5-deliv-bundle-pack-row')
        const packStatus = createEl(doc, 'span', 'v5-deliv-pack-status')
        const packBtn = createEl(doc, 'button', 'v5-deliv-zip-btn', '一键打包下载最新送审包')
        packBtn.type = 'button'
        packBtn.dataset.action = 'download-latest-bundle'
        packBtn.dataset.projectId = currentProjectId
        let packing = false
        packBtn.addEventListener('click', () => {
          const activeProjectId = getProjectId?.() || null
          if (packing || !activeProjectId) return
          packing = true
          packBtn.disabled = true
          packBtn.textContent = '正在打包最新送审包…'
          packStatus.textContent = ''
          packStatus.classList.remove('is-error')
          void downloadLatestDeliverablesBundle(activeProjectId, {
            fetchImpl,
            doc,
            win,
            onShowToast: (msg, tone) => {
              onShowToast?.(msg, tone)
              packStatus.textContent = msg
              packStatus.classList.toggle('is-error', tone === 'warn')
            },
          })
            .catch(() => {})
            .finally(() => {
              packing = false
              packBtn.disabled = false
              packBtn.textContent = '一键打包下载最新送审包'
            })
        })
        packRow.append(packBtn, packStatus)
        delivBox.appendChild(packRow)
      }
      kids.push(delivBox)
    }

    const executeItemChoice = (item) => {
      if (spec.source === 'card' && spec.cardId) {
        if (pendingCardSubmissions.has(spec.cardId)) return
        pendingCardSubmissions.add(spec.cardId)
        wrap.classList.add('is-submitting')
        for (const b of wrap.querySelectorAll('button')) b.disabled = true
        const payload = item.actionPayload || {
          action: 'submit',
          values: { selection: item.id },
          comment: item.label,
        }
        Promise.resolve(onRespondCard?.(spec.cardId, payload))
          .then(() => {
            confirmSelectedByKey.delete(key)
            localRespondedCards.set(spec.cardId, item.label)
            onLocalMutation?.()
            renderDecisionElement(seg, { isResponded: true, confirmedLabel: item.label })
          })
          .catch(() => {
            wrap.classList.remove('is-submitting')
            for (const b of wrap.querySelectorAll('button')) b.disabled = false
          })
          .finally(() => {
            pendingCardSubmissions.delete(spec.cardId)
          })
      } else {
        confirmSelectedByKey.delete(key)
        localSelectedQuickOpts.set(key, item.label)
        onLocalMutation?.()
        renderDecisionElement(seg, { isResponded: true, confirmedLabel: item.label })
        void onQuickOptionSelect?.(item.promptText || item.label)
      }
    }

    const listEl = createEl(doc, 'div', 'v5-dec-list')
    spec.items.forEach((item, idx) => {
      const isSelected = isConfirmChoice && selectedConfirmId === item.id
      const btn = createEl(
        doc,
        'button',
        `v5-dec-item${item.lead && !isConfirmChoice ? ' is-lead' : ''}${isConfirmChoice ? ' is-confirm-choice' : ''}${isSelected ? ' is-selected' : ''}`,
      )
      btn.type = 'button'
      btn.dataset.decisionOptionId = item.id
      if (spec.cardId) btn.dataset.cardId = spec.cardId
      if (isConfirmChoice) btn.setAttribute('aria-pressed', isSelected ? 'true' : 'false')

      const main = createEl(doc, 'span', 'v5-dec-item-main')
      const badge = createEl(doc, 'span', 'v5-dec-num', CIRCLED_NUMS[idx] || `${idx + 1}.`)
      badge.setAttribute('aria-hidden', 'true')
      const lbl = createEl(doc, 'span', 'v5-dec-label', item.label)
      main.append(badge, lbl)

      const right = createEl(doc, 'span', 'v5-dec-item-right')
      if (item.hint) {
        right.appendChild(createEl(doc, 'span', 'v5-dec-tag', item.hint))
      }
      if (isConfirmChoice) {
        const circle = createEl(
          doc,
          'span',
          `v5-dec-circle${isSelected ? ' is-selected' : ''}`,
          isSelected ? '✓' : '○',
        )
        circle.dataset.choiceIndicator = 'circle'
        circle.setAttribute('aria-hidden', 'true')
        right.appendChild(circle)
      } else {
        const arrow = createEl(doc, 'span', 'v5-dec-arrow', '→')
        arrow.dataset.choiceIndicator = 'arrow'
        arrow.setAttribute('aria-hidden', 'true')
        right.appendChild(arrow)
      }

      btn.append(main, right)
      btn.addEventListener('click', () => {
        if (isConfirmChoice) {
          confirmSelectedByKey.set(key, item.id)
          renderDecisionElement(seg, { isResponded: false, confirmedLabel: '', isLatestBundle })
          return
        }
        executeItemChoice(item)
      })
      listEl.appendChild(btn)
    })
    kids.push(listEl)

    if (isConfirmChoice) {
      const confirmFooter = createEl(doc, 'div', 'v5-dec-confirm-footer')
      const selectedItem = spec.items.find((it) => it.id === selectedConfirmId) || null
      const confirmBtn = createEl(doc, 'button', 'v5-dec-confirm-btn', '确认提交')
      confirmBtn.type = 'button'
      confirmBtn.disabled = !selectedItem
      confirmBtn.dataset.decisionAction = 'confirm-submit'
      confirmBtn.addEventListener('click', () => {
        const chosen = spec.items.find((it) => it.id === confirmSelectedByKey.get(key))
        if (!chosen) return
        executeItemChoice(chosen)
      })
      confirmFooter.appendChild(confirmBtn)
      kids.push(confirmFooter)
    }

    wrap.replaceChildren(...kids)
    decisionNodesByKey.set(key, wrap)
    return wrap
  }

  function resolveDecisionSegment(seg, { evList, cardResponsesByCardId, isLatestTurn }) {
    const spec = seg.spec
    if (spec.source === 'card') {
      const resp = cardResponsesByCardId.get(spec.cardId) || null
      const localChosen = localRespondedCards.get(spec.cardId) || ''
      const isResponded = Boolean(resp || localChosen || spec.status !== 'open')
      let isNewOpenCard = false
      if (!isResponded && !seenOpenCardIds.has(spec.cardId)) {
        seenOpenCardIds.add(spec.cardId)
        isNewOpenCard = true
      }
      const confirmedLabel = isResponded
        ? spec.kind === 'qa_stepper'
          ? resolveQaConfirmedLabel(spec, resp, localChosen)
          : spec.kind === 'design_comparison'
            ? resolveIgaConfirmedLabel(spec, resp, localChosen)
            : resolveConfirmedDecisionLabel(spec, resp, localChosen)
        : ''
      const isLatestBundle =
        spec.cardType === 'deliverable_bundle'
          ? isLatestDeliverableBundleEvent(evList, spec.cardId, seg.evt?.seq)
          : true
      return {
        el: renderDecisionElement(seg, { isResponded, confirmedLabel, isLatestBundle }),
        isNewOpenCard,
      }
    }
    if (spec.source === 'text_comparison') {
      const localChosen = localSelectedQuickOpts.get(seg.key) || ''
      const isResponded = Boolean(localChosen || spec.settled || spec.selectedOptionIds?.length > 0)
      const confirmedLabel = isResponded ? resolveIgaConfirmedLabel(spec, null, localChosen) : ''
      return {
        el: renderDecisionElement(seg, { isResponded, confirmedLabel }),
        isNewOpenCard: false,
      }
    }
    const localChosen = localSelectedQuickOpts.get(seg.key) || ''
    if (localChosen) {
      return {
        el: renderDecisionElement(seg, { isResponded: true, confirmedLabel: localChosen }),
        isNewOpenCard: false,
      }
    }
    if (isLatestTurn) {
      return {
        el: renderDecisionElement(seg, { isResponded: false, confirmedLabel: '' }),
        isNewOpenCard: false,
      }
    }
    return { el: null, isNewOpenCard: false }
  }

  function prune(activeDecisionKeys) {
    for (const key of Array.from(decisionNodesByKey.keys())) {
      if (!activeDecisionKeys.has(key)) decisionNodesByKey.delete(key)
    }
  }

  function reset() {
    decisionNodesByKey.clear()
    qaStateByCardId.clear()
    igaStateByKey.clear()
    confirmSelectedByKey.clear()
    seenOpenCardIds.clear()
    localRespondedCards.clear()
    localSelectedQuickOpts.clear()
    pendingCardSubmissions.clear()
  }

  return {
    renderDecisionElement,
    resolveDecisionSegment,
    prune,
    reset,
  }
}
