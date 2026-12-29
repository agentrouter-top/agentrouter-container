// Renderer for `deliverable_bundle` interactive cards: latest/superseded strip,
// 1-click bundle download, file cards, audit details, and inline revision form.

import {
  downloadLatestDeliverablesBundle,
  isLatestDeliverableBundleEvent,
} from '../../features/v5-shell/latest-bundle-helper.js'
import {
  computeNextRevisionInfo,
  formatCredits,
  formatYuanShort,
  isPaygContainer,
} from '../state.js'
import { renderDeliverableAuditDetails, renderDeliverableFileCards } from './deliverable-files.js'
import { localizeLabel, resolveDeliverablePlaceholderCount } from './helpers.js'

export function renderDeliverableBundle(
  box,
  cardId,
  card,
  locked,
  {
    eventSeq = null,
    project,
    definition,
    events,
    quotaBlocked = false,
    onRespondCard,
    onOpenCredits,
    onUploadFile,
    onOpenFileInCanvas,
  },
) {
  const revInfo = computeNextRevisionInfo(card, definition, events, project)
  const upperSeq = Number.isFinite(Number(eventSeq)) ? Number(eventSeq) : Infinity
  const hasPriorVersion =
    Number(card?.revisionNumber || 0) > 0 ||
    Boolean(project?.intakeData?.starterTemplateFileId && card?.version && card.version !== 'v0.1') ||
    (Array.isArray(events) &&
      events.some((evt) => {
        if (!evt || (evt.seq !== undefined && Number(evt.seq) >= upperSeq)) return false
        if (evt.payload?.kind === 'file_updated' && evt.payload.previousFileId) return true
        return (
          evt.payload?.kind === 'card' &&
          evt.payload.cardId !== cardId &&
          evt.payload.card?.type === 'deliverable_bundle'
        )
      }))

  const isLatestBundle = isLatestDeliverableBundleEvent(events, cardId, eventSeq)
  if (isLatestBundle) {
    box.classList.add('is-latest-deliverable-bundle')
    box.dataset.latestBundle = 'true'
  } else {
    box.classList.add('is-superseded-deliverable-bundle')
    box.dataset.supersededBundle = 'true'
  }

  const summaryBar = document.createElement('div')
  summaryBar.className = 'deliverable-summary-strip'

  const verGroup = document.createElement('div')
  verGroup.className = 'deliverable-version-group'

  const ver = document.createElement('span')
  ver.className = 'deliverable-version'
  ver.textContent = `版本 ${card.version}`
  verGroup.appendChild(ver)

  if (isLatestBundle) {
    const latestPill = document.createElement('span')
    latestPill.className = 'deliverable-latest-pill'
    latestPill.dataset.latestOfficial = 'true'
    latestPill.textContent = '最新定稿'
    verGroup.appendChild(latestPill)
  } else {
    const oldPill = document.createElement('span')
    oldPill.className = 'deliverable-superseded-pill'
    oldPill.textContent = '历史版本 · 已有更新定稿'
    verGroup.appendChild(oldPill)
  }
  summaryBar.appendChild(verGroup)

  const revHint = document.createElement('span')
  revHint.className = 'muted small'
  const isPayg = isPaygContainer(definition)
  revHint.textContent = revInfo.flatRevisionFeeWaived
    ? '按量计费阶段 · 免收固定修改费'
    : revInfo.remainingFree > 0
      ? `含免费修改剩余 ${revInfo.remainingFree} 次`
      : revInfo.nextFeeCredits === 0
        ? isPayg
          ? '按实际算力计费 · 无固定修改费'
          : '本次不另收修改费'
        : `下轮修改费 ${formatYuanShort(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}`
  summaryBar.appendChild(revHint)
  box.appendChild(summaryBar)

  if (project?.id && isLatestBundle) {
    const packRow = document.createElement('div')
    packRow.className = 'deliverable-pack-row'
    const packFeedback = document.createElement('span')
    packFeedback.className = 'deliverable-pack-feedback hidden'
    const packBtn = document.createElement('button')
    packBtn.type = 'button'
    packBtn.className = 'btn btn-primary btn-touch deliverable-latest-bundle-btn'
    packBtn.dataset.action = 'download-latest-bundle'
    packBtn.textContent = '一键打包下载最新送审包'
    let packing = false
    packBtn.addEventListener('click', () => {
      if (packing) return
      packing = true
      packBtn.disabled = true
      packBtn.textContent = '正在打包最新送审包…'
      packFeedback.classList.add('hidden')
      packFeedback.classList.remove('is-error')
      void downloadLatestDeliverablesBundle(project.id, {
        fallbackFilename: `${project.title || '项目交付'}-最新正式送审包.zip`,
        onShowToast: (msg, tone) => {
          packFeedback.textContent = msg
          packFeedback.classList.toggle('is-error', tone === 'warn')
          packFeedback.classList.remove('hidden')
        },
      })
        .catch(() => {})
        .finally(() => {
          packing = false
          packBtn.disabled = false
          packBtn.textContent = '一键打包下载最新送审包'
        })
    })
    packRow.append(packBtn, packFeedback)
    box.appendChild(packRow)
  }

  const cardPlaceholderCount = resolveDeliverablePlaceholderCount(card)
  if (cardPlaceholderCount > 0) {
    const notice = document.createElement('div')
    notice.className = 'deliverable-placeholder-notice'
    notice.textContent = `温馨提示：当前文稿仍有 ${cardPlaceholderCount} 处待完善项，建议在画布中补充完整后再导出正式稿。`
    box.appendChild(notice)
  }

  renderDeliverableFileCards(box, {
    card,
    project,
    definition,
    isLatestBundle,
    hasPriorVersion,
    onOpenFileInCanvas,
  })
  renderDeliverableAuditDetails(box, card)

  if (locked) return

  const actions = document.createElement('div')
  actions.className = 'card-actions-row'
  const errEl = document.createElement('p')
  errEl.className = 'error-text hidden'

  const reviseToggleBtn = document.createElement('button')
  reviseToggleBtn.type = 'button'
  reviseToggleBtn.className = 'btn btn-secondary btn-touch'
  reviseToggleBtn.textContent = localizeLabel(card.requestChangesLabel) || '提出修改意见'
  if (quotaBlocked) {
    reviseToggleBtn.disabled = true
    reviseToggleBtn.title = '额度暂停期间暂无法发起新修改，但可随时下载当前交付文件'
  }

  const revPanel = document.createElement('form')
  revPanel.className = 'revision-panel stack-sm hidden'

  const feePreview = document.createElement('div')
  feePreview.className = 'revision-fee-preview'
  feePreview.textContent = revInfo.flatRevisionFeeWaived
    ? '当前处于按量计费阶段，免收固定修改费（按实际处理算力计费）'
    : revInfo.nextFeeCredits === 0
      ? revInfo.remainingFree > 0
        ? `本次在免费修改额度内（当前剩余 ${revInfo.remainingFree} 次）`
        : isPayg
          ? '按实际处理算力计费，不另收固定修改费'
          : '本次修改不另收费'
      : `本次修改费用：${formatCredits(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}`
  revPanel.appendChild(feePreview)

  const commentField = document.createElement('label')
  commentField.className = 'field'
  const commentLbl = document.createElement('span')
  commentLbl.textContent = '需要修改的内容 *'
  const commentArea = document.createElement('textarea')
  commentArea.rows = 3
  commentArea.required = true
  commentArea.placeholder = '请直接告诉我们需要调整哪些部分…'
  commentField.append(commentLbl, commentArea)

  const fileField = document.createElement('label')
  fileField.className = 'field'
  const fileLbl = document.createElement('span')
  fileLbl.textContent = '补充参考附件（可选）'
  const fileInput = document.createElement('input')
  fileInput.type = 'file'
  fileInput.multiple = true
  fileField.append(fileLbl, fileInput)

  const revErr = document.createElement('p')
  revErr.className = 'error-text hidden'

  const revActions = document.createElement('div')
  revActions.className = 'card-actions-row'
  const submitRevBtn = document.createElement('button')
  submitRevBtn.type = 'submit'
  submitRevBtn.className = 'btn btn-primary btn-touch'
  submitRevBtn.textContent =
    revInfo.nextFeeCredits === 0
      ? '确认提交修改意见'
      : `确认提交（${formatYuanShort(revInfo.nextFeeCredits, revInfo.creditsPerYuan)}）`

  const cancelRevBtn = document.createElement('button')
  cancelRevBtn.type = 'button'
  cancelRevBtn.className = 'btn btn-ghost btn-touch'
  cancelRevBtn.textContent = '取消'
  revActions.append(submitRevBtn, cancelRevBtn)

  revPanel.append(commentField, fileField, revActions, revErr)

  reviseToggleBtn.addEventListener('click', () => {
    revPanel.classList.toggle('hidden')
    if (!revPanel.classList.contains('hidden')) {
      commentArea.focus()
    }
  })

  cancelRevBtn.addEventListener('click', () => {
    revPanel.classList.add('hidden')
    revErr.classList.add('hidden')
  })

  revPanel.addEventListener('submit', async (e) => {
    e.preventDefault()
    const comment = commentArea.value.trim()
    if (!comment) {
      revErr.textContent = '请先填写具体修改意见。'
      revErr.classList.remove('hidden')
      return
    }
    submitRevBtn.disabled = true
    revErr.classList.add('hidden')
    try {
      const attachmentFileIds = []
      const picked = Array.from(fileInput.files || [])
      for (const f of picked) {
        const up = await onUploadFile(project.id, f, `revision/${card.version}`)
        attachmentFileIds.push(up.file.id)
      }
      await onRespondCard(cardId, {
        action: 'request_changes',
        comment,
        attachmentFileIds: attachmentFileIds.length > 0 ? attachmentFileIds : undefined,
        expectedCredits: revInfo.nextFeeCredits,
      })
    } catch (err) {
      if (err.status === 402) {
        revErr.textContent = ''
        revErr.append(document.createTextNode('余额不足，'))
        const link = document.createElement('button')
        link.type = 'button'
        link.className = 'link-btn'
        link.textContent = '前往充值'
        link.addEventListener('click', () => onOpenCredits?.())
        revErr.appendChild(link)
      } else {
        revErr.textContent = err.message
      }
      revErr.classList.remove('hidden')
      submitRevBtn.disabled = false
    }
  })

  actions.append(reviseToggleBtn)
  box.append(actions, errEl, revPanel)
}
